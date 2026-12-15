/**
 * Canonical quota buckets emitted by `agy -p "/usage" --output-format json`.
 */
export const BUCKETS = [
  {
    id: 'gemini-5h',
    label: 'Gemini 5h',
    fractionKey: 'gemini_5h',
    resetKey: 'gemini_5h_reset',
  },
  {
    id: 'gemini-weekly',
    label: 'Gemini Weekly',
    fractionKey: 'gemini_weekly',
    resetKey: 'gemini_weekly_reset',
  },
  {
    id: '3p-5h',
    label: 'Claude/GPT 5h',
    fractionKey: 'claude_5h',
    resetKey: 'claude_5h_reset',
  },
  {
    id: '3p-weekly',
    label: 'Claude/GPT Weekly',
    fractionKey: 'claude_weekly',
    resetKey: 'claude_weekly_reset',
  },
];

export const BUCKET_BY_ID = new Map(BUCKETS.map((b) => [b.id, b]));

export const BONUS_PRESETS = {
  all: ['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly'],
  gemini: ['gemini-5h', 'gemini-weekly'],
  claude: ['3p-5h', '3p-weekly'],
  '5h': ['gemini-5h', '3p-5h'],
  weekly: ['gemini-weekly', '3p-weekly'],
};

export function resolveBonusBucketIds({ buckets, preset } = {}) {
  if (buckets !== undefined) {
    if (!Array.isArray(buckets) || buckets.length === 0) {
      throw new ValidationError('Invalid bucket IDs for bonus reset');
    }
    const unique = [...new Set(buckets.filter((id) => BUCKET_BY_ID.has(id)))];
    if (unique.length !== buckets.length) {
      throw new ValidationError('Invalid bucket IDs for bonus reset');
    }
    return unique;
  }
  const key = typeof preset === 'string' ? preset.trim().toLowerCase() : 'all';
  const resolved = BONUS_PRESETS[key];
  if (!resolved) {
    throw new ValidationError(`Invalid bonus reset preset: ${preset}`);
  }
  return [...resolved];
}

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
  }
}

function normalizeResetTime(rawReset) {
  if (!rawReset) return null;
  if (typeof rawReset !== 'string') {
    throw new ValidationError('Invalid reset_time type');
  }
  const ms = Date.parse(rawReset);
  if (Number.isNaN(ms)) {
    throw new ValidationError(`Invalid reset_time timestamp: ${rawReset}`);
  }
  // Epoch zero (1970-01-01T00:00:00Z) means the quota cycle has not started yet.
  if (ms <= 0) return null;
  return new Date(ms).toISOString();
}

/**
 * Extracts and validates the 4 quota buckets from `agy -p "/usage" --output-format json`.
 */
export function parseUsagePayload(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new ValidationError('Payload must be a JSON object');
  }
  if (raw.command?.name !== 'usage' || !Array.isArray(raw.command?.data?.groups)) {
    throw new ValidationError('Expected agy /usage JSON payload with command.data.groups');
  }

  const bucketById = new Map();
  for (const group of raw.command.data.groups) {
    if (!Array.isArray(group?.buckets)) continue;
    for (const bucket of group.buckets) {
      if (bucket?.id) {
        bucketById.set(bucket.id, bucket);
      }
    }
  }

  const result = Object.fromEntries(BUCKETS.flatMap((b) => [[b.fractionKey, null], [b.resetKey, null]]));

  let matchedCount = 0;
  for (const def of BUCKETS) {
    const rawBucket = bucketById.get(def.id);
    if (!rawBucket) continue;

    const frac = rawBucket.remaining_fraction;
    if (typeof frac !== 'number' || !Number.isFinite(frac) || frac < 0 || frac > 1) {
      throw new ValidationError(`Invalid remaining_fraction for bucket ${def.id}`);
    }

    const normalizedReset = normalizeResetTime(rawBucket.reset_time);
    result[def.fractionKey] = frac;
    result[def.resetKey] = frac >= 1 ? null : normalizedReset;
    matchedCount += 1;
  }

  if (matchedCount === 0) {
    throw new ValidationError('No recognized quota buckets found in payload');
  }

  return result;
}
