import { BUCKETS } from './usage-parser.mjs';

const CYCLE_MATCH_TOLERANCE_MS = 2 * 60 * 1000;
const WINDOW_MS = 60 * 60 * 1000;
const MIN_RATE_PER_HOUR = 0.001;

const IDLE_RESULT = {
  status: 'idle',
  ratePerHour: 0,
  hoursToEmpty: null,
  estimatedEmptyAt: null,
  willExhaustBeforeReset: false,
};

/**
 * Computes per-hour quota burn rate and exhaustion forecast for one bucket,
 * restricted to snapshots belonging to the current active reset cycle.
 */
export function computeBurnRate(rows, fractionKey, resetKey, nowMs = Date.now()) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return { ...IDLE_RESULT };
  }

  const latest = rows[rows.length - 1];
  const latestFrac = latest[fractionKey];
  const latestReset = latest[resetKey];

  if (latestFrac == null || latestReset == null) {
    return { ...IDLE_RESULT };
  }

  const latestResetMs = Date.parse(latestReset);
  if (nowMs >= latestResetMs) {
    return { ...IDLE_RESULT, status: 'reset' };
  }

  const sameCycleRows = rows.filter((row) => {
    if (row[fractionKey] == null || row[resetKey] == null) return false;
    return Math.abs(Date.parse(row[resetKey]) - latestResetMs) <= CYCLE_MATCH_TOLERANCE_MS;
  });

  if (sameCycleRows.length < 2) {
    return { ...IDLE_RESULT };
  }

  const latestPolledMs = Date.parse(latest.polled_at);
  const recentRows = sameCycleRows.filter((row) => latestPolledMs - Date.parse(row.polled_at) <= WINDOW_MS);
  const sample = recentRows.length >= 2 ? recentRows : sameCycleRows;

  const start = sample[0];
  const end = sample[sample.length - 1];
  const elapsedHours = (Date.parse(end.polled_at) - Date.parse(start.polled_at)) / WINDOW_MS;
  const delta = start[fractionKey] - end[fractionKey];

  if (elapsedHours <= 0 || delta <= 0) {
    return { ...IDLE_RESULT };
  }

  const ratePerHour = delta / elapsedHours;
  if (ratePerHour <= MIN_RATE_PER_HOUR) {
    return { ...IDLE_RESULT };
  }
  const hoursToEmpty = end[fractionKey] / ratePerHour;
  const estimatedEmptyMs = Date.parse(end.polled_at) + hoursToEmpty * WINDOW_MS;

  return {
    status: 'burning',
    ratePerHour,
    hoursToEmpty,
    estimatedEmptyAt: new Date(estimatedEmptyMs).toISOString(),
    willExhaustBeforeReset: estimatedEmptyMs < latestResetMs,
  };
}

export function computeAccountBurnRates(rows, nowMs = Date.now()) {
  const result = {};
  for (const bucket of BUCKETS) {
    result[bucket.id] = computeBurnRate(rows, bucket.fractionKey, bucket.resetKey, nowMs);
  }
  return result;
}
