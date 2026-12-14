import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { classifyBand, classifyHourlyPrices, computeDerivedState } from '../src/pvpc-state.js';
import { PLUGIN_VERSION } from '../src/settings.js';
import { getMadridHourKey, getTomorrowRefreshDelayMs } from '../src/time.js';
import type { BandRules } from '../src/types.js';

const ABSOLUTE_RULES: BandRules = { mode: 'absolute', cheapThresholdEurKwh: 0.10, expensiveThresholdEurKwh: 0.15 };

// Real PCB prices for 2026-12-13 (EUR/kWh), Madrid hours 00..23 (UTC+1).
const DEC_13_PRICES = [
  0.22815, 0.21641, 0.20584, 0.19654, 0.19344, 0.20241, 0.20904, 0.22183,
  0.23918, 0.19763, 0.16787, 0.15508, 0.15454, 0.14439, 0.14268, 0.15827,
  0.19795, 0.24360, 0.25523, 0.26028, 0.25756, 0.24817, 0.24491, 0.22735,
];

function madridDayPrices(prices: number[], firstUtcHour: string): Record<string, number> {
  const start = Date.parse(firstUtcHour);
  return Object.fromEntries(prices.map((price, index) => [
    new Date(start + (index * 3600000)).toISOString(),
    price,
  ]));
}

test('getMadridHourKey selects current hour in Europe/Madrid timezone', () => {
  const winterUtc = new Date('2026-01-15T10:45:00.000Z');
  const summerUtc = new Date('2026-06-22T10:45:00.000Z');

  assert.equal(getMadridHourKey(winterUtc), '2026-01-15T11:00');
  assert.equal(getMadridHourKey(summerUtc), '2026-06-22T12:00');
});

test('classifyBand applies cheap, normal, and expensive thresholds', () => {
  assert.equal(classifyBand(0.09, 0.10, 0.15), 'cheap');
  assert.equal(classifyBand(0.12, 0.10, 0.15), 'normal');
  assert.equal(classifyBand(0.16, 0.10, 0.15), 'expensive');
});

test('computeDerivedState finds the next cheap hour', () => {
  const now = new Date('2026-06-22T08:15:00.000Z');
  const hourlyPrices = {
    '2026-06-22T08:00:00.000Z': 0.18,
    '2026-06-22T09:00:00.000Z': 0.16,
    '2026-06-22T10:00:00.000Z': 0.13,
    '2026-06-22T11:00:00.000Z': 0.09,
    '2026-06-22T12:00:00.000Z': 0.08,
    '2026-06-22T13:00:00.000Z': 0.11,
    '2026-06-22T14:00:00.000Z': 0.21,
    '2026-06-23T07:00:00.000Z': 0.07,
  };

  const state = computeDerivedState(
    hourlyPrices,
    now,
    ABSOLUTE_RULES,
    15,
    new Date('2026-06-22T08:10:00.000Z'),
  );

  assert.equal(state.currentHourKey, '2026-06-22T10:00');
  assert.equal(state.currentPrice, 0.18);
  assert.equal(state.currentBand, 'expensive');
  assert.equal(state.isCheapNow, false);
  assert.equal(state.isExpensiveNow, true);
  assert.equal(state.nextCheapStart, '2026-06-22T13:00');
  assert.equal(state.stale, false);
});

test('computeDerivedState marks data stale when current hour is missing', () => {
  const state = computeDerivedState(
    {
      '2026-06-22T07:00:00.000Z': 0.11,
    },
    new Date('2026-06-22T08:15:00.000Z'),
    ABSOLUTE_RULES,
    15,
    new Date('2026-06-22T08:10:00.000Z'),
  );

  assert.equal(state.currentHourKey, '2026-06-22T10:00');
  assert.equal(state.currentPrice, null);
  assert.equal(state.stale, true);
  assert.equal(state.staleReason, 'missing_current_hour');
});

test('computeDerivedState treats invalid current hour values as stale', () => {
  const state = computeDerivedState(
    {
      '2026-06-22T08:00:00.000Z': Number.NaN,
      '2026-06-22T09:00:00.000Z': 0.11,
    },
    new Date('2026-06-22T08:15:00.000Z'),
    ABSOLUTE_RULES,
    15,
    new Date('2026-06-22T08:10:00.000Z'),
  );

  assert.equal(state.currentPrice, null);
  assert.equal(state.currentBand, null);
  assert.equal(state.stale, true);
});

test('absolute bands never mark a winter day cheap', () => {
  const bands = classifyHourlyPrices(madridDayPrices(DEC_13_PRICES, '2026-12-12T23:00:00.000Z'), ABSOLUTE_RULES);
  const values = [...bands.values()];

  assert.equal(values.filter(band => band === 'cheap').length, 0);
  assert.equal(values.filter(band => band === 'expensive').length, 22);
});

test('relative bands mark the cheapest and most expensive hours of each day', () => {
  const hourlyPrices = madridDayPrices(DEC_13_PRICES, '2026-12-12T23:00:00.000Z');
  const bands = classifyHourlyPrices(hourlyPrices, { mode: 'relative', cheapHoursPerDay: 4, expensiveHoursPerDay: 3 });

  const hoursWithBand = (band: string) => [...bands.entries()]
    .filter(([, value]) => value === band)
    .map(([hourKey]) => getMadridHourKey(new Date(hourKey)).slice(11, 13))
    .sort();

  assert.deepEqual(hoursWithBand('cheap'), ['11', '12', '13', '14']);
  assert.deepEqual(hoursWithBand('expensive'), ['18', '19', '20']);
  assert.equal(hoursWithBand('normal').length, 17);
});

test('relative bands rank each Madrid day on its own', () => {
  const today = madridDayPrices(Array.from({ length: 24 }, (_, hour) => 0.20 + (hour / 1000)), '2026-12-12T23:00:00.000Z');
  const tomorrow = madridDayPrices(Array.from({ length: 24 }, (_, hour) => 0.10 + (hour / 1000)), '2026-12-13T23:00:00.000Z');
  const bands = classifyHourlyPrices({ ...today, ...tomorrow }, { mode: 'relative', cheapHoursPerDay: 2, expensiveHoursPerDay: 0 });

  assert.equal(bands.get('2026-12-12T23:00:00.000Z'), 'cheap');
  assert.equal(bands.get('2026-12-13T00:00:00.000Z'), 'cheap');
  assert.equal(bands.get('2026-12-13T01:00:00.000Z'), 'normal');
  assert.equal(bands.get('2026-12-13T23:00:00.000Z'), 'cheap');
  assert.equal([...bands.values()].filter(band => band === 'expensive').length, 0);
});

test('relative bands keep tied prices together and let cheap win overlaps', () => {
  const hourlyPrices = madridDayPrices([0.2, 0.1, 0.1, 0.3], '2026-12-12T23:00:00.000Z');

  const tied = classifyHourlyPrices(hourlyPrices, { mode: 'relative', cheapHoursPerDay: 1, expensiveHoursPerDay: 1 });
  assert.deepEqual([...tied.values()], ['normal', 'cheap', 'cheap', 'expensive']);

  const overlapping = classifyHourlyPrices(hourlyPrices, { mode: 'relative', cheapHoursPerDay: 24, expensiveHoursPerDay: 24 });
  assert.deepEqual([...overlapping.values()], ['cheap', 'cheap', 'cheap', 'cheap']);
});

test('computeDerivedState uses relative bands for current state and next cheap hour', () => {
  const state = computeDerivedState(
    madridDayPrices(DEC_13_PRICES, '2026-12-12T23:00:00.000Z'),
    new Date('2026-12-13T07:30:00.000Z'),
    { mode: 'relative', cheapHoursPerDay: 4, expensiveHoursPerDay: 6 },
    15,
    new Date('2026-12-13T07:25:00.000Z'),
  );

  assert.equal(state.currentHourKey, '2026-12-13T08:00');
  assert.equal(state.currentBand, 'normal');
  assert.equal(state.isCheapNow, false);
  assert.equal(state.isExpensiveNow, false);
  assert.equal(state.nextCheapStart, '2026-12-13T11:00');
});

test('getTomorrowRefreshDelayMs schedules next-day refresh after cutoff', () => {
  const beforeCutoff = getTomorrowRefreshDelayMs(new Date('2026-06-22T18:29:00.000Z'));
  const afterCutoff = getTomorrowRefreshDelayMs(new Date('2026-06-22T18:31:00.000Z'));

  assert.equal(beforeCutoff, 120000);
  assert.ok(afterCutoff > 23 * 3600000);
  assert.ok(afterCutoff < 25 * 3600000);
});

test('package metadata stays aligned with build output', async () => {
  const packageJson = JSON.parse(
    await readFile(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { main: string; version: string };
  const tsconfig = JSON.parse(
    await readFile(new URL('../tsconfig.json', import.meta.url), 'utf8'),
  ) as { compilerOptions: { rootDir: string; outDir: string } };

  assert.equal(packageJson.main, 'dist/index.js');
  assert.equal(PLUGIN_VERSION, packageJson.version);
  assert.equal(tsconfig.compilerOptions.rootDir, 'src');
  assert.equal(tsconfig.compilerOptions.outDir, 'dist');
});
