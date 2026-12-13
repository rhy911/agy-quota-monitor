import { BUCKETS, BUCKET_BY_ID } from './usage-parser.mjs';

const RESET_TOLERANCE_MS = 2 * 60 * 1000;
const UPWARD_FRACTION_TOLERANCE = 0.02;
const BONUS_RESET_MIN_FRACTION = 0.99;

/**
 * Detects mid-cycle jumps or reset-time shifts that indicate either a switched
 * Google account or a provider-wide bonus reset gift back to >= 99%.
 */
export function detectAnomaly(prevSnapshot, nextSnapshot, nowIso = new Date().toISOString()) {
  if (!prevSnapshot) {
    return { isAnomaly: false, reasons: [], bonusResetBuckets: [], nonBonusAnomaly: false };
  }

  const nowMs = Date.parse(nowIso);
  const reasons = [];
  const bonusResetBuckets = [];
  let nonBonusAnomaly = false;

  for (const bucket of BUCKETS) {
    const prevFrac = prevSnapshot[bucket.fractionKey];
    const nextFrac = nextSnapshot[bucket.fractionKey];
    const prevReset = prevSnapshot[bucket.resetKey];
    const nextReset = nextSnapshot[bucket.resetKey];

    if (prevFrac == null || nextFrac == null) continue;

    // Starting from an untouched 100% cycle (epoch/null) is always valid.
    if (prevReset === null) continue;

    const prevResetMs = Date.parse(prevReset);
    // Once the previous cycle's reset_time has elapsed, a jump/new reset is expected.
    if (nowMs >= prevResetMs - RESET_TOLERANCE_MS) continue;

    let reason = null;
    if (nextFrac > prevFrac + UPWARD_FRACTION_TOLERANCE) {
      reason = `${bucket.label} jumped ${Math.round(prevFrac * 100)}% → ${Math.round(nextFrac * 100)}% before reset`;
    } else if (nextReset === null && prevFrac < BONUS_RESET_MIN_FRACTION) {
      reason = `${bucket.label} reverted to untouched 100% before reset`;
    } else if (nextReset !== null && Math.abs(Date.parse(nextReset) - prevResetMs) > RESET_TOLERANCE_MS) {
      reason = `${bucket.label} reset_time shifted mid-cycle`;
    }

    if (reason) {
      reasons.push(reason);
      const jumpedToFull =
        nextFrac >= BONUS_RESET_MIN_FRACTION &&
        (nextReset === null || nextFrac > prevFrac + UPWARD_FRACTION_TOLERANCE);
      if (jumpedToFull) {
        bonusResetBuckets.push(bucket.id);
      } else {
        nonBonusAnomaly = true;
      }
    }
  }

  return {
    isAnomaly: reasons.length > 0,
    reasons,
    bonusResetBuckets,
    nonBonusAnomaly,
  };
}

/**
 * Returns true if two snapshots share at least one non-null reset_time within tolerance.
 */
export function sharesNonNullResetTime(snapA, snapB) {
  if (!snapA || !snapB) return false;
  return BUCKETS.some((bucket) => {
    const a = snapA[bucket.resetKey];
    const b = snapB[bucket.resetKey];
    if (!a || !b) return false;
    return Math.abs(Date.parse(a) - Date.parse(b)) <= RESET_TOLERANCE_MS;
  });
}

/**
 * Returns the unique other account whose latest snapshot shares at least one
 * active reset_time fingerprint and accepts the incoming snapshot without anomaly.
 */
export function findFingerprintMatch(otherAccounts, incomingSnapshot, nowIso = new Date().toISOString()) {
  const matches = otherAccounts.filter(
    ({ latestSnapshot }) =>
      latestSnapshot &&
      sharesNonNullResetTime(latestSnapshot, incomingSnapshot) &&
      !detectAnomaly(latestSnapshot, incomingSnapshot, nowIso).isAnomaly,
  );
  return matches.length === 1 ? matches[0].account : null;
}

/**
 * Returns other accounts in the pool that could plausibly explain a mid-cycle
 * jump to >= 99% on all `bonusResetBuckets` (so we avoid misclassifying an
 * account switch as a provider-wide bonus reset).
 */
export function findExplainingAccounts(otherAccounts, bonusResetBuckets, nowMs = Date.now()) {
  if (!Array.isArray(bonusResetBuckets) || bonusResetBuckets.length === 0) {
    return [];
  }

  return otherAccounts
    .filter(({ latestSnapshot }) => {
      if (!latestSnapshot) return true;
      return bonusResetBuckets.every((bucketId) => {
        const def = BUCKET_BY_ID.get(bucketId);
        if (!def) return false;
        const frac = latestSnapshot[def.fractionKey];
        const reset = latestSnapshot[def.resetKey];
        if (frac == null || frac >= BONUS_RESET_MIN_FRACTION || reset === null) return true;
        return nowMs >= Date.parse(reset) - RESET_TOLERANCE_MS;
      });
    })
    .map(({ account }) => account);
}
