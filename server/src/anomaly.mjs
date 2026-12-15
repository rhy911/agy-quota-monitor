const RESET_TOLERANCE_MS = 2 * 60 * 1000;

function getActiveGeminiWeeklyResetMs(snapshot, nowMs) {
  if (!snapshot || snapshot.gemini_weekly == null || snapshot.gemini_weekly >= 1) {
    return null;
  }
  if (snapshot.gemini_weekly_reset == null) {
    return null;
  }
  const resetMs = Date.parse(snapshot.gemini_weekly_reset);
  return nowMs < resetMs - RESET_TOLERANCE_MS ? resetMs : null;
}

/**
 * Returns true if two snapshots share an active (< 100%, non-expired)
 * Gemini Weekly reset_time within tolerance.
 */
export function hasSameGeminiWeeklyReset(snapA, snapB, nowIso = new Date().toISOString()) {
  const nowMs = Date.parse(nowIso);
  const a = getActiveGeminiWeeklyResetMs(snapA, nowMs);
  const b = getActiveGeminiWeeklyResetMs(snapB, nowMs);
  return a !== null && b !== null && Math.abs(a - b) <= RESET_TOLERANCE_MS;
}

/**
 * Detects an account switch by comparing only the active Gemini Weekly reset_time.
 */
export function detectAnomaly(prevSnapshot, nextSnapshot, nowIso = new Date().toISOString()) {
  if (!prevSnapshot) {
    return { isAnomaly: false, reasons: [] };
  }

  const nowMs = Date.parse(nowIso);
  const prevResetMs = getActiveGeminiWeeklyResetMs(prevSnapshot, nowMs);
  if (prevResetMs === null) {
    return { isAnomaly: false, reasons: [] };
  }

  const nextFrac = nextSnapshot.gemini_weekly;
  const nextReset = nextSnapshot.gemini_weekly_reset;
  if (nextFrac == null) {
    return { isAnomaly: false, reasons: [] };
  }

  if (nextFrac >= 1 || nextReset === null) {
    return {
      isAnomaly: true,
      reasons: ['Gemini Weekly reverted to untouched 100% before reset'],
    };
  }

  if (Math.abs(Date.parse(nextReset) - prevResetMs) > RESET_TOLERANCE_MS) {
    return {
      isAnomaly: true,
      reasons: ['Gemini Weekly reset_time shifted mid-cycle'],
    };
  }

  return { isAnomaly: false, reasons: [] };
}

/**
 * Returns the unique other account whose latest snapshot shares an active
 * Gemini Weekly reset_time within tolerance.
 */
export function findFingerprintMatch(otherAccounts, incomingSnapshot, nowIso = new Date().toISOString()) {
  const matches = otherAccounts.filter(
    ({ latestSnapshot }) =>
      latestSnapshot && hasSameGeminiWeeklyReset(latestSnapshot, incomingSnapshot, nowIso),
  );
  return matches.length === 1 ? matches[0].account : null;
}
