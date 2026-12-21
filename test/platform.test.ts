import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { API, Logging } from 'homebridge';
// The real Homebridge API (not a stub), so HomeKit reads and writes behave as they do in production.
import { HomebridgeAPI } from 'homebridge/lib/api.js';

import { PVPCCostPlatform } from '../src/platform.js';
import type { AccessoryKind } from '../src/types.js';

// 10:00 UTC is expensive and 11:00 UTC is cheap with the default thresholds.
const HOURLY_PRICES = {
  '2026-12-21T10:00:00.000Z': 0.20,
  '2026-12-21T11:00:00.000Z': 0.05,
};

interface PlatformOptions {
  now: string;
  storagePath?: string;
  mockDataFile?: string;
}

async function startPlatform(t: TestContext, options: PlatformOptions) {
  const directory = await mkdtemp(path.join(tmpdir(), 'pvpc-platform-'));
  const defaultMockFile = path.join(directory, 'prices.json');
  await writeFile(defaultMockFile, JSON.stringify({ hourlyPrices: HOURLY_PRICES }));

  const previousMockFile = process.env.PVPC_MOCK_DATA_FILE;
  process.env.PVPC_MOCK_DATA_FILE = options.mockDataFile ?? defaultMockFile;
  t.after(() => {
    if (previousMockFile === undefined) {
      delete process.env.PVPC_MOCK_DATA_FILE;
    } else {
      process.env.PVPC_MOCK_DATA_FILE = previousMockFile;
    }
  });

  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.parse(options.now) });

  const warnings: string[] = [];
  const log = {
    info: () => {},
    debug: () => {},
    warn: (message: string) => warnings.push(message),
  } as unknown as Logging;

  const homebridge = new HomebridgeAPI();
  Object.defineProperty(homebridge, 'user', { value: { storagePath: () => options.storagePath ?? directory } });
  const api = homebridge as unknown as API;
  const platform = new PVPCCostPlatform(log, { platform: 'PVPCCost', updateIntervalMinutes: 180 }, api);

  // Also stops a failed test from leaving timers that keep the process alive.
  t.after(() => homebridge.signalShutdown());
  homebridge.signalFinished();
  await waitForStartup(platform);

  const { Service, Characteristic } = api.hap;
  const characteristic = (kind: AccessoryKind) => {
    const accessory = [...platform.accessories.values()].find(candidate => candidate.context.kind === kind);
    assert.ok(accessory, `accessory ${kind} is registered`);
    if (kind === 'current-price') {
      return accessory.getService(Service.LightSensor)!.getCharacteristic(Characteristic.CurrentAmbientLightLevel);
    }
    return kind.startsWith('band-')
      ? accessory.getService(Service.Switch)!.getCharacteristic(Characteristic.On)
      : accessory.getService(Service.ContactSensor)!.getCharacteristic(Characteristic.ContactSensorState);
  };

  return { homebridge, warnings, characteristic, closed: Characteristic.ContactSensorState.CONTACT_DETECTED };
}

/** HAP rounds to steps counted from the 0.0001 lux minimum, so 20 c€/kWh reads as 20.0001. */
function assertPrice(actual: unknown, expectedCents: number): void {
  assert.equal(Number(actual).toFixed(2), expectedCents.toFixed(2));
}

/** Waits for startup to finish: the polling timer is set last. Uses real time, since setImmediate is not mocked. */
async function waitForStartup(platform: PVPCCostPlatform): Promise<void> {
  const deadline = process.hrtime.bigint() + 10_000_000_000n;
  while ((platform as unknown as { refreshTimer?: unknown }).refreshTimer === undefined) {
    assert.ok(process.hrtime.bigint() < deadline, 'platform did not finish starting');
    await new Promise(resolve => setImmediate(resolve));
  }
}

test('accessories move to the new price when the hour starts, without waiting for a poll', async (t) => {
  const { characteristic, closed } = await startPlatform(t, { now: '2026-12-21T10:59:00.000Z' });
  assertPrice(characteristic('current-price').value, 20);
  assert.equal(characteristic('expensive-now').value, closed);
  assert.equal(characteristic('band-expensive').value, true);

  t.mock.timers.tick(61_000);

  assertPrice(characteristic('current-price').value, 5);
  assert.equal(characteristic('cheap-now').value, closed);
  assert.notEqual(characteristic('expensive-now').value, closed);
  assert.equal(characteristic('band-cheap').value, true);
  assert.equal(characteristic('band-expensive').value, false);
});

test('reading an accessory right after the hour changes returns the new price', async (t) => {
  const { characteristic, closed } = await startPlatform(t, { now: '2026-12-21T10:59:00.000Z' });

  // Move the clock without firing timers, as when the host has just woken from sleep.
  t.mock.timers.setTime(Date.parse('2026-12-21T11:00:00.000Z'));

  assertPrice(await characteristic('current-price').handleGetRequest(), 5);
  assert.equal(await characteristic('cheap-now').handleGetRequest(), closed);
  assert.equal(await characteristic('band-cheap').handleGetRequest(), true);
});

test('manual writes to band switches are reverted', async (t) => {
  const { characteristic } = await startPlatform(t, { now: '2026-12-21T10:10:00.000Z' });
  const cheapSwitch = characteristic('band-cheap');

  await cheapSwitch.handleSetRequest(true);
  assert.equal(cheapSwitch.value, true);

  t.mock.timers.tick(100);
  assert.equal(cheapSwitch.value, false);
});

test('an unusable cache folder is reported without failing the refresh', async (t) => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), 'pvpc-no-cache-')), 'not-a-folder');
  await writeFile(file, '');
  const { characteristic, warnings } = await startPlatform(t, { now: '2026-12-21T10:10:00.000Z', storagePath: file });

  assertPrice(characteristic('current-price').value, 20);
  assert.equal(warnings.filter(message => message.includes('Could not save the PVPC cache')).length, 1);
  assert.equal(warnings.some(message => message.includes('refresh failed')), false);
});

test('a missing mock data file is reported instead of crashing', async (t) => {
  const mockDataFile = path.join(tmpdir(), 'pvpc-does-not-exist', 'prices.json');
  const { characteristic, closed, warnings } = await startPlatform(t, { now: '2026-12-21T10:10:00.000Z', mockDataFile });

  assert.ok(warnings.some(message => message.includes(`Using mock PVPC data from ${mockDataFile}`)));
  assert.ok(warnings.some(message => message.includes('PVPC refresh failed during startup')));
  assert.equal(characteristic('data-stale').value, closed);
});

test('timers stop when Homebridge shuts down', async (t) => {
  const { homebridge, characteristic } = await startPlatform(t, { now: '2026-12-21T10:59:00.000Z' });

  homebridge.signalShutdown();
  t.mock.timers.tick(61_000);

  assertPrice(characteristic('current-price').value, 20);
});
