import {
  getHoursBetweenHourKeys,
  getMadridDateKey,
  getMadridHourKey,
  getMadridHourKeyFromUtcHourKey,
  getUtcHourKey,
} from './time.js';
import type { Band, BandRules, DerivedState } from './types.js';

export function classifyBand(
  priceEurKwh: number,
  cheapThresholdEurKwh: number,
  expensiveThresholdEurKwh: number,
): Band {
  if (priceEurKwh <= cheapThresholdEurKwh) {
    return 'cheap';
  }

  if (priceEurKwh >= expensiveThresholdEurKwh) {
    return 'expensive';
  }

  return 'normal';
}

/**
 * Assigns a band to every hour. In absolute mode each price is compared with fixed thresholds;
 * in relative mode each price is ranked against the other hours of its own Madrid calendar day,
 * so the cheapest/most expensive N hours of every day get a band whatever the price level.
 * Hours tied with the Nth price share its band, so a day may have slightly more than N.
 */
export function classifyHourlyPrices(
  hourlyPrices: Record<string, number>,
  rules: BandRules,
): Map<string, Band> {
  const entries = Object.entries(hourlyPrices)
    .filter(([hourKey, price]) => Number.isFinite(Date.parse(hourKey)) && Number.isFinite(price));

  if (rules.mode === 'absolute') {
    return new Map(entries.map(([hourKey, price]) => [
      hourKey,
      classifyBand(price, rules.cheapThresholdEurKwh, rules.expensiveThresholdEurKwh),
    ]));
  }

  const entriesByDay = new Map<string, Array<[string, number]>>();
  for (const entry of entries) {
    const dateKey = getMadridDateKey(new Date(entry[0]));
    const dayEntries = entriesByDay.get(dateKey) ?? [];
    dayEntries.push(entry);
    entriesByDay.set(dateKey, dayEntries);
  }

  const bands = new Map<string, Band>();
  for (const dayEntries of entriesByDay.values()) {
    const sortedPrices = dayEntries.map(([, price]) => price).sort((left, right) => left - right);
    const cheapCount = Math.min(rules.cheapHoursPerDay, sortedPrices.length);
    const expensiveCount = Math.min(rules.expensiveHoursPerDay, sortedPrices.length);
    const cheapCutoff = cheapCount > 0 ? sortedPrices[cheapCount - 1] : Number.NEGATIVE_INFINITY;
    const expensiveCutoff = expensiveCount > 0
      ? sortedPrices[sortedPrices.length - expensiveCount]
      : Number.POSITIVE_INFINITY;

    for (const [hourKey, price] of dayEntries) {
      bands.set(hourKey, classifyBand(price, cheapCutoff, expensiveCutoff));
    }
  }

  return bands;
}

export function computeDerivedState(
  hourlyPrices: Record<string, number>,
  now: Date,
  rules: BandRules,
  updateIntervalMinutes: number,
  lastSuccessfulFetchAt?: Date,
): DerivedState {
  const currentUtcHourKey = getUtcHourKey(now);
  const currentHourKey = getMadridHourKey(now);
  const sortedEntries = Object.entries(hourlyPrices)
    .filter(([hourKey, price]) => Number.isFinite(Date.parse(hourKey)) && Number.isFinite(price))
    .sort(([left], [right]) => left.localeCompare(right));
  const latestHourKey = sortedEntries.length > 0
    ? getMadridHourKeyFromUtcHourKey(sortedEntries[sortedEntries.length - 1][0])
    : null;
  const currentPriceCandidate = hourlyPrices[currentUtcHourKey];
  const currentPrice = typeof currentPriceCandidate === 'number' && Number.isFinite(currentPriceCandidate)
    ? currentPriceCandidate
    : null;
  const bands = classifyHourlyPrices(hourlyPrices, rules);
  const currentBand = currentPrice === null ? null : bands.get(currentUtcHourKey) ?? null;
  const currentPriceCentsKwh = currentPrice === null ? null : roundTo(currentPrice * 100, 2);
  const next24hEntries = sortedEntries.filter(([hourKey]) => {
    const diff = getHoursBetweenHourKeys(currentUtcHourKey, hourKey);
    return diff >= 0 && diff < 24;
  });
  const nextCheapEntry = next24hEntries.find(([hourKey]) => bands.get(hourKey) === 'cheap') ?? null;

  const staleThresholdMinutes = Math.max(updateIntervalMinutes * 3, 60);
  const staleByAge = lastSuccessfulFetchAt === undefined
    ? true
    : ((now.getTime() - lastSuccessfulFetchAt.getTime()) / 60000) > staleThresholdMinutes;
  const staleByMissingCurrentHour = currentPrice === null;
  const stale = staleByAge || staleByMissingCurrentHour;

  let staleReason: string | null = null;
  if (staleByMissingCurrentHour) {
    staleReason = 'missing_current_hour';
  } else if (staleByAge) {
    staleReason = 'refresh_too_old';
  }

  return {
    currentHourKey,
    currentPrice,
    currentPriceCentsKwh,
    currentBand,
    isCheapNow: currentBand === 'cheap',
    isExpensiveNow: currentBand === 'expensive',
    nextCheapStart: nextCheapEntry === null ? null : getMadridHourKeyFromUtcHourKey(nextCheapEntry[0]),
    stale,
    staleReason,
    latestHourKey,
  };
}

function roundTo(value: number, decimals: number): number {
  const precision = 10 ** decimals;
  return Math.round(value * precision) / precision;
}
