import assert from 'node:assert/strict';
import test from 'node:test';
import { detectAnomaly, findFingerprintMatch, hasSameGeminiWeeklyReset } from '../src/anomaly.mjs';
import { computeBurnRate } from '../src/burn-rate.mjs';
import { createServerApp } from '../src/index.mjs';
import { createTelegramNotifier } from '../src/telegram.mjs';
import { ValidationError, parseUsagePayload, resolveBonusBucketIds } from '../src/usage-parser.mjs';

function makeUsageFixture({
  gemini5h = 0.85,
  gemini5hReset = '2026-12-13T05:00:00Z',
  geminiWeekly = 0.56,
  geminiWeeklyReset = '2026-12-18T06:46:59Z',
  claude5h = 1,
  claude5hReset = '1970-01-01T00:00:00Z',
  claudeWeekly = 1,
  claudeWeeklyReset = '1970-01-01T00:00:00Z',
} = {}) {
  return {
    conversation_id: '',
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-5h', remaining_fraction: gemini5h, reset_time: gemini5hReset },
              { id: 'gemini-weekly', remaining_fraction: geminiWeekly, reset_time: geminiWeeklyReset },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-5h', remaining_fraction: claude5h, reset_time: claude5hReset },
              { id: '3p-weekly', remaining_fraction: claudeWeekly, reset_time: claudeWeeklyReset },
            ],
          },
        ],
      },
    },
  };
}

test('usage-parser normalizes epoch and untouched 100% reset_time to null and rejects bad payloads', () => {
  const parsed = parseUsagePayload(makeUsageFixture());
  assert.equal(parsed.gemini_5h, 0.85);
  assert.equal(parsed.gemini_5h_reset, '2026-12-13T05:00:00.000Z');
  assert.equal(parsed.claude_5h, 1);
  assert.equal(parsed.claude_5h_reset, null);
  assert.equal(parsed.claude_weekly_reset, null);

  // Rolling future reset_time when remaining_fraction === 1 normalizes to null
  const untouchedRolling = parseUsagePayload(
    makeUsageFixture({
      gemini5h: 1,
      gemini5hReset: '2026-12-15T20:39:03Z',
      geminiWeekly: 1,
      geminiWeeklyReset: '2026-12-22T15:39:03Z',
    }),
  );
  assert.equal(untouchedRolling.gemini_5h_reset, null);
  assert.equal(untouchedRolling.gemini_weekly_reset, null);

  assert.throws(() => parseUsagePayload({ command: { name: 'other' } }), ValidationError);
  assert.throws(
    () => parseUsagePayload(makeUsageFixture({ gemini5h: 1.5 })),
    ValidationError,
  );
  assert.throws(
    () => parseUsagePayload(makeUsageFixture({ gemini5h: 1, gemini5hReset: 'not-a-date' })),
    ValidationError,
  );
});

function parseFixture(overrides) {
  return parseUsagePayload(makeUsageFixture(overrides));
}

test('anomaly detector compares only active Gemini Weekly reset_time and ignores 5h, Claude, and jitter', () => {
  const prev = parseFixture({
    gemini5h: 0.6,
    gemini5hReset: '2026-12-13T05:00:00Z',
    geminiWeekly: 0.8768,
    geminiWeeklyReset: '2026-12-18T06:46:59Z',
    claude5h: 0.7,
    claude5hReset: '2026-12-13T05:30:00Z',
    claudeWeekly: 0.8,
    claudeWeeklyReset: '2026-12-18T08:00:00Z',
  });

  // Normal drop, 5h/Claude shifts, and upward Gemini Weekly jitter (+2.5%) with same weekly reset -> no anomaly
  const noisySameAccount = parseFixture({
    gemini5h: 1,
    gemini5hReset: '2026-12-13T07:00:00Z',
    geminiWeekly: 0.9018,
    geminiWeeklyReset: '2026-12-18T06:46:59Z',
    claude5h: 1,
    claude5hReset: '2026-12-13T07:30:00Z',
    claudeWeekly: 0.95,
    claudeWeeklyReset: '2026-12-19T12:00:00Z',
  });
  assert.equal(detectAnomaly(prev, noisySameAccount, '2026-12-13T02:00:00Z').isAnomaly, false);

  // Legitimate new cycle after Gemini Weekly reset_time has passed -> no anomaly
  const postWeeklyReset = parseFixture({
    geminiWeekly: 1,
    geminiWeeklyReset: '1970-01-01T00:00:00Z',
  });
  assert.equal(detectAnomaly(prev, postWeeklyReset, '2026-12-18T06:47:00Z').isAnomaly, false);

  // Legacy untouched 100% snapshot with rolling reset_time -> never triggers anomaly or fingerprint match
  const legacyUntouchedA = {
    gemini_5h: 1,
    gemini_5h_reset: '2026-12-13T07:00:00.000Z',
    gemini_weekly: 1,
    gemini_weekly_reset: '2026-12-20T02:00:00.000Z',
  };
  const legacyUntouchedB = {
    gemini_5h: 1,
    gemini_5h_reset: '2026-12-13T07:05:00.000Z',
    gemini_weekly: 1,
    gemini_weekly_reset: '2026-12-20T02:01:00.000Z',
  };
  assert.equal(detectAnomaly(legacyUntouchedA, legacyUntouchedB, '2026-12-13T02:05:00Z').isAnomaly, false);
  assert.equal(hasSameGeminiWeeklyReset(legacyUntouchedA, legacyUntouchedB, '2026-12-13T02:05:00Z'), false);

  // Mid-week Gemini Weekly reset_time shift > 2m -> anomaly
  const shiftedWeekly = parseFixture({
    geminiWeekly: 0.7,
    geminiWeeklyReset: '2026-12-19T06:46:59Z',
  });
  const resShift = detectAnomaly(prev, shiftedWeekly, '2026-12-13T02:30:00Z');
  assert.equal(resShift.isAnomaly, true);
  assert.match(resShift.reasons[0], /Gemini Weekly reset_time shifted/);

  // Mid-week revert to untouched 100% -> anomaly
  const revertUntouched = parseFixture({
    geminiWeekly: 1,
    geminiWeeklyReset: '1970-01-01T00:00:00Z',
  });
  const resRevert = detectAnomaly(prev, revertUntouched, '2026-12-13T02:30:00Z');
  assert.equal(resRevert.isAnomaly, true);
  assert.match(resRevert.reasons[0], /Gemini Weekly reverted to untouched 100%/);
});

test('burn-rate ignores prior cycles, detects idle vs burning, and projects exhaustion', () => {
  const nowMs = Date.parse('2026-12-13T03:00:00Z');
  const rows = [
    // Prior cycle (should be ignored)
    { polled_at: '2026-12-13T01:00:00Z', gemini_5h: 0.1, gemini_5h_reset: '2026-12-13T01:30:00Z' },
    // Current cycle: dropped 0.20 in 30m => 0.40/h, remaining 0.40 => 1h to empty (04:00Z < 05:00Z reset)
    { polled_at: '2026-12-13T02:30:00Z', gemini_5h: 0.6, gemini_5h_reset: '2026-12-13T05:00:00Z' },
    { polled_at: '2026-12-13T03:00:00Z', gemini_5h: 0.4, gemini_5h_reset: '2026-12-13T05:00:00Z' },
  ];

  const burn = computeBurnRate(rows, 'gemini_5h', 'gemini_5h_reset', nowMs);
  assert.equal(burn.status, 'burning');
  assert.ok(Math.abs(burn.ratePerHour - 0.4) < 1e-6);
  assert.ok(Math.abs(burn.hoursToEmpty - 1.0) < 1e-6);
  assert.equal(burn.willExhaustBeforeReset, true);

  const idleRows = [
    { polled_at: '2026-12-13T02:30:00Z', gemini_5h: 0.6, gemini_5h_reset: '2026-12-13T05:00:00Z' },
    { polled_at: '2026-12-13T03:00:00Z', gemini_5h: 0.6, gemini_5h_reset: '2026-12-13T05:00:00Z' },
  ];
  assert.equal(computeBurnRate(idleRows, 'gemini_5h', 'gemini_5h_reset', nowMs).status, 'idle');

  // Slow drift <= 0.001/h (0.05 drop over 100h = 0.0005/h) should also be idle per spec
  const slowRows = [
    { polled_at: '2026-12-08T23:00:00Z', gemini_5h: 0.65, gemini_5h_reset: '2026-12-13T05:00:00Z' },
    { polled_at: '2026-12-13T03:00:00Z', gemini_5h: 0.6, gemini_5h_reset: '2026-12-13T05:00:00Z' },
  ];
  assert.equal(computeBurnRate(slowRows, 'gemini_5h', 'gemini_5h_reset', nowMs).status, 'idle');
});

test('HTTP + SQLite + Telegram integration flow', async () => {
  let fakeNowMs = Date.parse('2026-12-13T02:00:00Z');
  const sentCalls = [];
  const mockFetch = async (url, init) => {
    const method = url.split('/').pop();
    const body = JSON.parse(init.body);
    sentCalls.push({ method, body });
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  };

  const telegram = createTelegramNotifier({
    botToken: 'test-token',
    chatId: '12345',
    dashboardUrl: 'http://home:4789',
    fetchImpl: mockFetch,
  });

  const app = createServerApp({
    dbPath: ':memory:',
    apiKey: 'secret-key',
    telegram,
    nowFn: () => fakeNowMs,
    enableResetTimer: false,
    enableTelegramPolling: false,
  });

  const addr = await app.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Auth rejection
    const unauth = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'wrong' },
      body: JSON.stringify(makeUsageFixture()),
    });
    assert.equal(unauth.status, 401);

    // 2. First valid ingest auto-creates Account 1
    const first = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'secret-key' },
      body: JSON.stringify(makeUsageFixture({ gemini5h: 0.5 })),
    });
    assert.equal(first.status, 200);
    const firstJson = await first.json();
    assert.equal(firstJson.status, 'saved');
    assert.equal(firstJson.accountName, 'Account 1');

    // 3. Low quota (< 15%) fires Telegram once; repeated poll deduplicates
    fakeNowMs += 5 * 60 * 1000;
    const low1 = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'secret-key' },
      body: JSON.stringify(makeUsageFixture({ gemini5h: 0.1 })),
    });
    assert.equal(low1.status, 200);
    assert.equal(sentCalls.length, 1);
    assert.match(sentCalls[0].body.text, /\[Quota thấp\] Account 1/);

    fakeNowMs += 5 * 60 * 1000;
    const low2 = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'secret-key' },
      body: JSON.stringify(makeUsageFixture({ gemini5h: 0.08 })),
    });
    assert.equal(low2.status, 200);
    assert.equal(sentCalls.length, 1);

    // 4. Mid-week Gemini Weekly shift triggers Anomaly Guard -> 202 pending + 1 Telegram alert;
    //    repeated poll updates same pendingId in place without re-alerting
    fakeNowMs += 5 * 60 * 1000;
    const anomalyRes = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'secret-key' },
      body: JSON.stringify(
        makeUsageFixture({
          gemini5h: 0.92,
          gemini5hReset: '2026-12-13T07:00:00Z',
          geminiWeekly: 0.88,
          geminiWeeklyReset: '2026-12-19T08:00:00Z',
        }),
      ),
    });
    assert.equal(anomalyRes.status, 202);
    const anomalyJson = await anomalyRes.json();
    assert.equal(anomalyJson.status, 'pending');
    assert.equal(sentCalls.length, 2);
    assert.match(sentCalls[1].body.text, /\[Nghi đổi tài khoản\?\]/);
    assert.ok(sentCalls[1].body.reply_markup?.inline_keyboard?.length >= 2);

    fakeNowMs += 5 * 60 * 1000;
    const repeatAnomalyRes = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'secret-key' },
      body: JSON.stringify(
        makeUsageFixture({
          gemini5h: 0.9,
          gemini5hReset: '2026-12-13T07:00:00Z',
          geminiWeekly: 0.87,
          geminiWeeklyReset: '2026-12-19T08:00:00Z',
        }),
      ),
    });
    assert.equal(repeatAnomalyRes.status, 202);
    const repeatJson = await repeatAnomalyRes.json();
    assert.equal(repeatJson.pendingId, anomalyJson.pendingId);
    assert.equal(sentCalls.length, 2);

    // Verify Account 1 was NOT overwritten and pending has latest payload
    const state1 = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal(state1.pending.length, 1);
    assert.equal(state1.pending[0].payload.gemini_5h, 0.9);
    assert.equal(state1.accounts[0].latestSnapshot.gemini_5h, 0.08);

    // 5. Resolve pending by creating Account 2 (becomes active)
    const resolveRes = await fetch(`${baseUrl}/api/pending/${anomalyJson.pendingId}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'create', name: 'Account 2', note: 'Pro' }),
    });
    assert.equal(resolveRes.status, 200);

    const state2 = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal(state2.pending.length, 0);
    assert.equal(state2.accounts.length, 2);
    const acc1 = state2.accounts.find((a) => a.name === 'Account 1');
    const acc2 = state2.accounts.find((a) => a.name === 'Account 2');
    assert.equal(acc1.is_active, false);
    assert.equal(acc2.is_active, true);
    assert.equal(acc2.latestSnapshot.gemini_5h, 0.9);

    // 6. History endpoint
    const histRes = await fetch(`${baseUrl}/api/accounts/${acc1.id}/history?range=24h`);
    const histJson = await histRes.json();
    assert.equal(histJson.points.length, 3);

    // 7. Reset-ready check: inactive Account 1 (0.08 < 90%) fires at 05:05Z;
    // Account 2 at 0.92 (>= 90% on 5h) is suppressed at 07:05Z.
    fakeNowMs = Date.parse('2026-12-13T05:05:00Z');
    const fired1 = await app.telegram.checkResetReady(app.db, fakeNowMs);
    assert.equal(fired1.length, 1);
    assert.equal(sentCalls.length, 3);
    assert.match(sentCalls[2].body.text, /\[Đã Reset Quota\] Account 1/);

    const fired2 = await app.telegram.checkResetReady(app.db, fakeNowMs + 60_000);
    assert.equal(fired2.length, 0);
    assert.equal(sentCalls.length, 3);

    fakeNowMs = Date.parse('2026-12-13T07:05:00Z');
    const firedSuppressed = await app.telegram.checkResetReady(app.db, fakeNowMs);
    assert.equal(firedSuppressed.length, 0);
    assert.equal(sentCalls.length, 3);

    // When Account 2 drops < 90% (0.85, reset 08:00Z) and a post-reset ingest arrives at 08:01Z,
    // checkNaturalResetOnIngest fires immediately and checkResetReady does not duplicate it.
    fakeNowMs = Date.parse('2026-12-13T07:20:00Z');
    const prepIngest = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'secret-key' },
      body: JSON.stringify(
        makeUsageFixture({
          gemini5h: 0.85,
          gemini5hReset: '2026-12-13T08:00:00Z',
          geminiWeekly: 0.56,
          geminiWeeklyReset: '2026-12-19T08:00:00Z',
        }),
      ),
    });
    assert.equal(prepIngest.status, 200);

    fakeNowMs = Date.parse('2026-12-13T08:01:00Z');
    const postResetIngest = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'secret-key' },
      body: JSON.stringify(
        makeUsageFixture({
          gemini5h: 1.0,
          gemini5hReset: '1970-01-01T00:00:00Z',
          geminiWeekly: 0.52,
          geminiWeeklyReset: '2026-12-19T08:00:00Z',
        }),
      ),
    });
    assert.equal(postResetIngest.status, 200);
    assert.equal(sentCalls.length, 4);
    assert.match(sentCalls[3].body.text, /\[Đã Reset Quota\] Account 2 \((default|đang dùng)\) — Gemini 5h \(trước đó 85%\)/);

    const noDup = await app.telegram.checkResetReady(app.db, fakeNowMs + 60_000);
    assert.equal(noDup.length, 0);
    assert.equal(sentCalls.length, 4);

    // Weekly bucket at 52% (< 99%) still fires when its reset_time passes
    fakeNowMs = Date.parse('2026-12-19T08:05:00Z');
    const weeklyFired = await app.telegram.checkResetReady(app.db, fakeNowMs);
    assert.ok(weeklyFired.some((item) => item.accountId === acc2.id && item.bucketId === 'gemini-weekly'));
  } finally {
    await app.close();
  }
});

test('Telegram bot commands and inline keyboard callbacks', async () => {
  let fakeNowMs = Date.parse('2026-12-13T02:00:00Z');
  const botCalls = [];
  const mockFetch = async (url, init) => {
    const method = url.split('/').pop();
    const body = JSON.parse(init.body);
    botCalls.push({ method, body });
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  };

  const telegram = createTelegramNotifier({
    botToken: 'test-token',
    chatId: '999',
    dashboardUrl: 'http://home:4789',
    fetchImpl: mockFetch,
  });

  const app = createServerApp({
    dbPath: ':memory:',
    apiKey: 'secret-key',
    telegram,
    nowFn: () => fakeNowMs,
    enableResetTimer: false,
    enableTelegramPolling: false,
  });

  const ctx = {
    db: app.db,
    buildState: app.buildState,
    resolvePending: app.resolvePendingSnapshot,
    applyBonusReset: app.applyBonusReset,
    undoBonusReset: app.undoBonusReset,
    nowFn: () => fakeNowMs,
  };

  try {
    const acc1 = app.db.createAccount({ name: 'Main Gmail', isActive: true, createdAt: '2026-12-13T01:00:00Z' });
    const acc2 = app.db.createAccount({ name: 'Backup Gmail', isActive: false, createdAt: '2026-12-13T01:05:00Z' });
    app.db.insertSnapshot(acc1.id, '2026-12-13T01:55:00Z', parseFixture({ gemini5h: 0.72, gemini5hReset: '2026-12-13T05:00:00Z' }));
    app.db.insertSnapshot(acc2.id, '2026-12-13T01:30:00Z', parseFixture({ gemini5h: 0.40, gemini5hReset: '2026-12-13T04:00:00Z' }));

    // Unauthorized chat ID is ignored
    const unauth = await telegram.handleUpdate({ message: { chat: { id: 111 }, text: '/status' } }, ctx);
    assert.equal(unauth.handled, false);
    assert.equal(botCalls.length, 0);

    // /status replies with both accounts + inline keyboard
    await telegram.handleUpdate({ message: { chat: { id: 999 }, text: '/status' } }, ctx);
    assert.equal(botCalls.length, 1);
    assert.equal(botCalls[0].method, 'sendMessage');
    assert.match(botCalls[0].body.text, /Main Gmail \[ACTIVE\]/);
    assert.match(botCalls[0].body.text, /Backup Gmail/);
    assert.ok(botCalls[0].body.reply_markup.inline_keyboard.length > 0);

    // /reset replies with sorted reset schedule
    await telegram.handleUpdate({ message: { chat: { id: 999 }, text: '/reset' } }, ctx);
    assert.equal(botCalls.length, 2);
    assert.match(botCalls[1].body.text, /LỊCH RESET QUOTA/);
    assert.match(botCalls[1].body.text, /Backup Gmail/);

    // /alerts off + inline callbacks al:toggle and al:scope
    await telegram.handleUpdate({ message: { chat: { id: 999 }, text: '/alerts off' } }, ctx);
    assert.equal(app.db.getSetting('alerts_enabled'), 'false');
    assert.match(botCalls[2].body.text, /ĐANG TẮT/);

    await telegram.handleUpdate(
      { callback_query: { id: 'cb1', data: 'al:toggle', message: { message_id: 50, chat: { id: 999 } } } },
      ctx,
    );
    assert.equal(app.db.getSetting('alerts_enabled'), 'true');
    assert.equal(botCalls[3].method, 'editMessageText');
    assert.match(botCalls[3].body.text, /ĐANG BẬT/);
    assert.equal(botCalls[4].method, 'answerCallbackQuery');

    await telegram.handleUpdate(
      { callback_query: { id: 'cb2', data: 'al:scope', message: { message_id: 50, chat: { id: 999 } } } },
      ctx,
    );
    assert.equal(app.db.getSetting('reset_alert_scope'), 'inactive');
    assert.match(botCalls[5].body.text, /Chỉ tài khoản không active/);

    // Check reset_alert_scope='inactive' skips active acc1 even when elapsed
    fakeNowMs = Date.parse('2026-12-13T05:10:00Z');
    const firedOnlyInactive = await telegram.checkResetReady(app.db, fakeNowMs);
    assert.equal(firedOnlyInactive.length, 1);
    assert.equal(firedOnlyInactive[0].accountId, acc2.id);

    // Inline callback pa:<pendingId>:<accountId> resolves pending snapshot
    const pendingId = app.db.insertPending(
      '2026-12-13T05:10:00Z',
      'Gemini 5h jumped',
      parseFixture({ gemini5h: 0.99, gemini5hReset: '2026-12-13T10:00:00Z' }),
    );
    await telegram.handleUpdate(
      {
        callback_query: {
          id: 'cb3',
          data: `pa:${pendingId}:${acc2.id}`,
          message: { message_id: 60, chat: { id: 999 } },
        },
      },
      ctx,
    );
    assert.equal(app.db.listPending().length, 0);
    assert.equal(app.db.getActiveAccount().id, acc2.id);
    assert.equal(app.db.getLatestSnapshot(acc2.id).gemini_5h, 0.99);
  } finally {
    await app.close();
  }
});

test('manual bonus reset propagation, HTTP undo, and mid-week 100% revert holds in pending', async () => {
  let fakeNowMs = Date.parse('2026-12-13T02:00:00Z');
  const sentCalls = [];
  const mockFetch = async (url, init) => {
    const method = url.split('/').pop();
    const body = JSON.parse(init.body);
    sentCalls.push({ method, body });
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  };

  const telegram = createTelegramNotifier({
    botToken: 'test-token',
    chatId: '777',
    dashboardUrl: 'http://home:4789',
    fetchImpl: mockFetch,
  });

  const app = createServerApp({
    dbPath: ':memory:',
    apiKey: 'secret-key',
    telegram,
    nowFn: () => fakeNowMs,
    enableResetTimer: false,
    enableTelegramPolling: false,
  });

  const addr = await app.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const acc1 = app.db.createAccount({ name: 'Acc 1', isActive: true, createdAt: '2026-12-13T01:00:00Z' });
    const acc2 = app.db.createAccount({ name: 'Acc 2', isActive: false, createdAt: '2026-12-13T01:05:00Z' });
    app.db.insertSnapshot(
      acc1.id,
      '2026-12-13T02:10:00Z',
      parseFixture({
        gemini5h: 0.4,
        gemini5hReset: '2026-12-13T05:00:00Z',
        geminiWeekly: 0.5,
        geminiWeeklyReset: '2026-12-18T05:00:00Z',
        claude5h: 0.6,
        claude5hReset: '2026-12-13T06:00:00Z',
      }),
    );
    app.db.insertSnapshot(
      acc2.id,
      '2026-12-13T02:10:00Z',
      parseFixture({
        gemini5h: 0.4,
        gemini5hReset: '2026-12-13T05:00:00Z',
        geminiWeekly: 0.55,
        geminiWeeklyReset: '2026-12-19T05:00:00Z',
        claude5h: 0.5,
        claude5hReset: '2026-12-13T06:00:00Z',
      }),
    );

    // Mid-week revert to 100% goes to Pending (no auto bonus reset)
    fakeNowMs = Date.parse('2026-12-13T02:12:00Z');
    const revertRes = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'secret-key' },
      body: JSON.stringify(
        makeUsageFixture({
          gemini5h: 1.0,
          gemini5hReset: '1970-01-01T00:00:00Z',
          geminiWeekly: 1.0,
          geminiWeeklyReset: '2026-12-20T02:12:00Z',
        }),
      ),
    });
    assert.equal(revertRes.status, 202);
    const revertJson = await revertRes.json();
    assert.equal(revertJson.status, 'pending');
    assert.deepEqual(revertJson.bonusResetBuckets, []);
    assert.equal(sentCalls.length, 1);
    assert.match(sentCalls[0].body.text, /\[Nghi đổi tài khoản\?\]/);

    // Discard pending, then test Manual HTTP POST /api/bonus-resets (claude preset) + CSRF 415 + HTTP undo
    await fetch(`${baseUrl}/api/pending/${revertJson.pendingId}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'discard' }),
    });

    fakeNowMs = Date.parse('2026-12-13T02:15:00Z');
    const manualRes = await fetch(`${baseUrl}/api/bonus-resets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'claude' }),
    });
    assert.equal(manualRes.status, 200);
    const manualJson = await manualRes.json();
    assert.deepEqual(manualJson.buckets, ['3p-5h', '3p-weekly']);
    assert.equal(app.db.getLatestSnapshot(acc1.id).claude_5h, 1);
    assert.equal(app.db.getLatestSnapshot(acc2.id).claude_5h, 1);

    const csrfCheck = await fetch(`${baseUrl}/api/bonus-resets/${manualJson.eventId}/undo`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: '{}',
    });
    assert.equal(csrfCheck.status, 415);

    const undoHttpRes = await fetch(`${baseUrl}/api/bonus-resets/${manualJson.eventId}/undo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(undoHttpRes.status, 200);
    assert.equal(app.db.getLatestSnapshot(acc1.id).claude_5h, 0.6);
    assert.equal(app.db.getLatestSnapshot(acc2.id).claude_5h, 0.5);
  } finally {
    await app.close();
  }
});

test('multi-device parallel sync, Gemini Weekly fingerprint switch, pending coalescing, and auto-clear', async () => {
  let fakeNowMs = Date.parse('2026-12-13T02:00:00Z');
  const sentCalls = [];
  const mockFetch = async (url, init) => {
    const method = url.split('/').pop();
    const body = JSON.parse(init.body);
    sentCalls.push({ method, body });
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  };

  const telegram = createTelegramNotifier({
    botToken: 'test-token',
    chatId: '555',
    dashboardUrl: 'http://home:4789',
    fetchImpl: mockFetch,
  });

  const app = createServerApp({
    dbPath: ':memory:',
    apiKey: 'secret-key',
    telegram,
    nowFn: () => fakeNowMs,
    enableResetTimer: false,
    enableTelegramPolling: false,
  });

  const addr = await app.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. First device PC-Home auto-creates Account 1 and binds to it
    const p1 = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': 'secret-key',
        'X-Device-Name': encodeURIComponent('PC-Home'),
      },
      body: JSON.stringify(
        makeUsageFixture({
          gemini5h: 0.5,
          gemini5hReset: '2026-12-13T05:00:00Z',
          geminiWeekly: 0.6,
          geminiWeeklyReset: '2026-12-18T06:00:00Z',
        }),
      ),
    });
    assert.equal(p1.status, 200);
    assert.equal((await p1.json()).deviceName, 'PC-Home');

    // Create Account 2 and second device Laptop (brand new 100% -> goes to device-scoped Pending)
    const acc2 = app.db.createAccount({ name: 'Account 2', createdAt: '2026-12-13T02:01:00Z' });
    const l1 = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': 'secret-key',
        'X-Device-Name': encodeURIComponent('Laptop Cá Nhân'),
      },
      body: JSON.stringify(
        makeUsageFixture({
          gemini5h: 0.7,
          gemini5hReset: '2026-12-13T06:30:00Z',
          geminiWeekly: 0.8,
          geminiWeeklyReset: '2026-12-19T06:00:00Z',
        }),
      ),
    });
    assert.equal(l1.status, 202);
    const l1Json = await l1.json();
    assert.equal(l1Json.deviceName, 'Laptop Cá Nhân');
    assert.equal(sentCalls.length, 1);
    assert.match(sentCalls[0].body.text, /\[Laptop Cá Nhân\]/);

    // Assign pending to Account 2 -> only Laptop switches to Account 2, PC-Home stays on Account 1
    const resAssign = await fetch(`${baseUrl}/api/pending/${l1Json.pendingId}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'assign', accountId: acc2.id, setActive: true }),
    });
    assert.equal(resAssign.status, 200);

    const stateMid = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal(stateMid.devices.length, 2);
    const acc1State = stateMid.accounts.find((a) => a.name === 'Account 1');
    const acc2State = stateMid.accounts.find((a) => a.name === 'Account 2');
    assert.equal(acc1State.activeDevices[0].name, 'PC-Home');
    assert.equal(acc2State.activeDevices[0].name, 'Laptop Cá Nhân');

    // 2. Laptop silently switches to Account 1 (detected via shared reset_time fingerprint, 0 Telegram spam!)
    fakeNowMs += 5 * 60 * 1000;
    const silentSwitch = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': 'secret-key',
        'X-Device-Name': encodeURIComponent('Laptop Cá Nhân'),
      },
      body: JSON.stringify(
        makeUsageFixture({
          gemini5h: 0.45,
          gemini5hReset: '2026-12-13T05:00:00Z',
          geminiWeekly: 0.6,
          geminiWeeklyReset: '2026-12-18T06:00:00Z',
        }),
      ),
    });
    assert.equal(silentSwitch.status, 200);
    const switchJson = await silentSwitch.json();
    assert.equal(switchJson.status, 'switched');
    assert.equal(switchJson.accountName, 'Account 1');
    assert.equal(sentCalls.length, 1);

    // Both devices now share Account 1; switch Laptop back to Account 2 via /api/devices/:id
    const laptopDev = stateMid.devices.find((d) => d.name === 'Laptop Cá Nhân');
    const devPatch = await fetch(`${baseUrl}/api/devices/${laptopDev.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activeAccountId: acc2.id }),
    });
    assert.equal(devPatch.status, 200);

    // 3. Silent switch matches ONLY on Gemini Weekly reset_time (matching 5h reset alone is ignored and goes to Pending)
    fakeNowMs += 5 * 60 * 1000;
    const only5hMatch = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': 'secret-key',
        'X-Device-Name': encodeURIComponent('PC-Home'),
      },
      body: JSON.stringify(
        makeUsageFixture({
          gemini5h: 0.7,
          gemini5hReset: '2026-12-13T06:30:00Z',
          geminiWeekly: 0.5,
          geminiWeeklyReset: '2026-12-20T09:00:00Z',
        }),
      ),
    });
    assert.equal(only5hMatch.status, 202);
    const only5hJson = await only5hMatch.json();
    assert.equal(only5hJson.status, 'pending');
    assert.equal(sentCalls.length, 2);

    // 4. Legacy duplicate pending rows collapse to 1 on subsequent mismatch and auto-clear when clean poll arrives
    const pcHomeDev = stateMid.devices.find((d) => d.name === 'PC-Home');
    app.db.insertPending(
      '2026-12-13T02:09:00Z',
      'legacy duplicate',
      parseFixture({ geminiWeekly: 0.49, geminiWeeklyReset: '2026-12-20T09:00:00Z' }),
      [],
      pcHomeDev.id,
    );
    assert.equal(app.db.listPending().filter((p) => p.device_id === pcHomeDev.id).length, 2);

    fakeNowMs += 5 * 60 * 1000;
    const coalesced = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': 'secret-key',
        'X-Device-Name': encodeURIComponent('PC-Home'),
      },
      body: JSON.stringify(
        makeUsageFixture({
          gemini5h: 0.68,
          gemini5hReset: '2026-12-13T06:30:00Z',
          geminiWeekly: 0.48,
          geminiWeeklyReset: '2026-12-20T09:00:00Z',
        }),
      ),
    });
    assert.equal(coalesced.status, 202);
    assert.equal(app.db.listPending().filter((p) => p.device_id === pcHomeDev.id).length, 1);
    assert.equal(sentCalls.length, 2);

    // Clean poll matching Account 1 auto-clears PC-Home's pending row
    fakeNowMs += 5 * 60 * 1000;
    const cleanRecovery = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': 'secret-key',
        'X-Device-Name': encodeURIComponent('PC-Home'),
      },
      body: JSON.stringify(
        makeUsageFixture({
          gemini5h: 0.42,
          gemini5hReset: '2026-12-13T05:00:00Z',
          geminiWeekly: 0.59,
          geminiWeeklyReset: '2026-12-18T06:00:00Z',
        }),
      ),
    });
    assert.equal(cleanRecovery.status, 200);
    assert.equal((await cleanRecovery.json()).status, 'saved');
    assert.equal(app.db.listPending().filter((p) => p.device_id === pcHomeDev.id).length, 0);

    // 5. Switching device dropdown via PATCH /api/devices/:id auto-clears open pending for that device
    fakeNowMs += 5 * 60 * 1000;
    const pendingBeforeDropdown = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': 'secret-key',
        'X-Device-Name': encodeURIComponent('PC-Home'),
      },
      body: JSON.stringify(
        makeUsageFixture({
          geminiWeekly: 0.4,
          geminiWeeklyReset: '2026-12-21T09:00:00Z',
        }),
      ),
    });
    assert.equal(pendingBeforeDropdown.status, 202);
    assert.equal(app.db.listPending().filter((p) => p.device_id === pcHomeDev.id).length, 1);

    const dropdownSwitch = await fetch(`${baseUrl}/api/devices/${pcHomeDev.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activeAccountId: acc2.id }),
    });
    assert.equal(dropdownSwitch.status, 200);
    assert.equal(app.db.listPending().filter((p) => p.device_id === pcHomeDev.id).length, 0);
  } finally {
    await app.close();
  }
});

test('review regressions: untouched fingerprint switch, 98% bonus reset, validation, atomic pending/alerts, jitter, and last device delete', async () => {
  let fakeNowMs = Date.parse('2026-12-13T02:00:00Z');
  const sentCalls = [];
  let failSendMessage = false;

  const mockFetch = async (url, init) => {
    const method = url.split('/').pop();
    const body = JSON.parse(init.body);
    sentCalls.push({ method, body });
    if (method === 'sendMessage' && failSendMessage) {
      return new Response(JSON.stringify({ ok: false, description: 'simulated error' }), { status: 500 });
    }
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  };

  const telegram = createTelegramNotifier({
    botToken: 'test-token',
    chatId: '888',
    dashboardUrl: 'http://home:4789',
    fetchImpl: mockFetch,
  });

  const app = createServerApp({
    dbPath: ':memory:',
    apiKey: 'secret-key',
    telegram,
    nowFn: () => fakeNowMs,
    enableResetTimer: false,
    enableTelegramPolling: false,
  });

  const ctx = {
    db: app.db,
    buildState: app.buildState,
    resolvePending: app.resolvePendingSnapshot,
    applyBonusReset: app.applyBonusReset,
    undoBonusReset: app.undoBonusReset,
    nowFn: () => fakeNowMs,
  };

  const addr = await app.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. resolveBonusBucketIds({ buckets: [] }) throws ValidationError
    assert.throws(() => resolveBonusBucketIds({ buckets: [] }), ValidationError);

    // 2. Setup Acc 1 (untouched 1.0/null) & Acc 2 (active reset_time 06:00Z), PC-A bound to Acc 1
    const acc1 = app.db.createAccount({ name: 'Acc 1', isActive: true, createdAt: '2026-12-13T01:00:00Z' });
    const acc2 = app.db.createAccount({ name: 'Acc 2', isActive: false, createdAt: '2026-12-13T01:05:00Z' });
    app.db.insertSnapshot(acc1.id, '2026-12-13T01:55:00Z', parseFixture({ gemini5h: 1.0, gemini5hReset: '1970-01-01T00:00:00Z', geminiWeekly: 1.0, geminiWeeklyReset: '1970-01-01T00:00:00Z' }));
    app.db.insertSnapshot(acc2.id, '2026-12-13T01:55:00Z', parseFixture({ gemini5h: 0.65, gemini5hReset: '2026-12-13T06:00:00Z', geminiWeekly: 0.80, geminiWeeklyReset: '2026-12-18T06:00:00Z' }));

    // PC-A sends untouched Acc 1 once to register & bind PC-A -> Acc 1
    const regA = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': 'secret-key',
        'X-Device-Name': encodeURIComponent('PC-A\r\nHack'),
      },
      body: JSON.stringify(makeUsageFixture({ gemini5h: 1.0, gemini5hReset: '1970-01-01T00:00:00Z', geminiWeekly: 1.0, geminiWeeklyReset: '1970-01-01T00:00:00Z' })),
    });
    assert.equal(regA.status, 200);
    const regAJson = await regA.json();
    assert.equal(regAJson.deviceName, 'PC-A  Hack');

    // Now PC-A switches to Acc 2 -> MUST silently switch to Acc 2 instead of overwriting untouched Acc 1!
    fakeNowMs += 5 * 60 * 1000;
    const switchFromUntouched = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': 'secret-key',
        'X-Device-Name': encodeURIComponent('PC-A\r\nHack'),
      },
      body: JSON.stringify(makeUsageFixture({ gemini5h: 0.60, gemini5hReset: '2026-12-13T06:00:00Z', geminiWeekly: 0.80, geminiWeeklyReset: '2026-12-18T06:00:00Z' })),
    });
    assert.equal(switchFromUntouched.status, 200);
    const swJson = await switchFromUntouched.json();
    assert.equal(swJson.status, 'switched');
    assert.equal(swJson.accountName, 'Acc 2');
    assert.equal(app.db.getLatestSnapshot(acc1.id).gemini_5h, 1.0);

    // 4. PATCH /api/devices/:id with {} or boolean activeAccountId returns 400
    const devA = app.db.listDevices()[0];
    const badPatch = await fetch(`${baseUrl}/api/devices/${devA.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(badPatch.status, 400);

    const boolPatch = await fetch(`${baseUrl}/api/devices/${devA.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activeAccountId: true }),
    });
    assert.equal(boolPatch.status, 400);

    // 5. Unassigned new device Pending omits pc:<id> in Telegram keyboard, manual pc:<id> answers cleanly, pa: includes deviceName
    fakeNowMs += 5 * 60 * 1000;
    const devBRes = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': 'secret-key',
        'X-Device-Name': 'PC-B',
      },
      body: JSON.stringify(makeUsageFixture({ gemini5h: 0.77, gemini5hReset: '2026-12-13T07:30:00Z' })),
    });
    assert.equal(devBRes.status, 202);
    const devBPending = await devBRes.json();
    const anomalyMsg = sentCalls.find((c) => c.method === 'sendMessage');
    const allCbData = anomalyMsg.body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
    assert.ok(!allCbData.includes(`pc:${devBPending.pendingId}`));

    const beforePc = sentCalls.length;
    const manualPc = await telegram.handleUpdate(
      { callback_query: { id: 'cb-bad-pc', data: `pc:${devBPending.pendingId}`, message: { message_id: 1, chat: { id: 888 } } } },
      ctx,
    );
    assert.equal(manualPc.handled, true);
    assert.equal(sentCalls[beforePc].method, 'answerCallbackQuery');
    assert.match(sentCalls[beforePc].body.text, /No active account/i);

    // Concurrent resolvePendingSnapshot on same pendingId succeeds only once and inserts 1 snapshot
    const beforeCount = app.db.getSnapshotsSince(acc1.id, '2026-12-13T00:00:00Z').length;
    const [r1, r2] = await Promise.all([
      app.resolvePendingSnapshot(devBPending.pendingId, { action: 'assign', accountId: acc1.id }),
      app.resolvePendingSnapshot(devBPending.pendingId, { action: 'assign', accountId: acc1.id }),
    ]);
    const okCount = [r1, r2].filter((r) => r.ok).length;
    const notFoundCount = [r1, r2].filter((r) => r.notFound === 'pending').length;
    assert.equal(okCount, 1);
    assert.equal(notFoundCount, 1);
    const okRes = r1.ok ? r1 : r2;
    assert.equal(okRes.deviceName, 'PC-B');
    assert.equal(app.db.getSnapshotsSince(acc1.id, '2026-12-13T00:00:00Z').length, beforeCount + 1);

    // Trigger pa: reply format check on another pending
    const pExtraId = app.db.insertPending(
      '2026-12-13T02:15:00Z',
      'test',
      parseFixture({ gemini5h: 0.71, gemini5hReset: '2026-12-13T07:40:00Z' }),
      [],
      devA.id,
    );
    const beforePa = sentCalls.length;
    await telegram.handleUpdate(
      { callback_query: { id: 'cb-pa-dev', data: `pa:${pExtraId}:${acc2.id}`, message: { message_id: 2, chat: { id: 888 } } } },
      ctx,
    );
    assert.equal(sentCalls[beforePa].method, 'editMessageText');
    assert.match(sentCalls[beforePa].body.text, /trên PC-A  Hack/);

    // 6. Atomic alert dedup + failed send releases claim for retry
    const prevJitter = parseFixture({ gemini5h: 0.6, gemini5hReset: '2026-12-13T06:00:00Z' });
    const nextJitter = parseFixture({ gemini5h: 0.58, gemini5hReset: '2026-12-13T06:00:01Z' });
    const jitterFired = await telegram.checkNaturalResetOnIngest(
      app.db,
      acc2,
      prevJitter,
      nextJitter,
      Date.parse('2026-12-13T05:59:00Z'),
    );
    assert.equal(jitterFired.length, 0);

    // Simulate failed send releasing alert claim, then concurrent checkResetReady sending only once
    const accResetTest = app.db.createAccount({ name: 'Reset Test', createdAt: '2026-12-13T01:10:00Z' });
    app.db.insertSnapshot(
      accResetTest.id,
      '2026-12-13T02:00:00Z',
      parseFixture({ gemini5h: 0.4, gemini5hReset: '2026-12-13T05:00:00Z' }),
    );
    failSendMessage = true;
    await assert.rejects(() => telegram.checkResetReady(app.db, Date.parse('2026-12-13T05:05:00Z')));
    failSendMessage = false;

    const sendMsgsBefore = sentCalls.filter((c) => c.method === 'sendMessage').length;
    const [c1, c2] = await Promise.all([
      telegram.checkResetReady(app.db, Date.parse('2026-12-13T05:05:00Z')),
      telegram.checkResetReady(app.db, Date.parse('2026-12-13T05:05:00Z')),
    ]);
    const sendMsgsAfter = sentCalls.filter((c) => c.method === 'sendMessage').length;
    assert.equal(c1.length + c2.length, 1);
    assert.equal(sendMsgsAfter - sendMsgsBefore, 1);

    // 1-second reset_time jitter deduplicates in both checkLowQuota and checkResetReady
    const lowJitter1 = await telegram.checkLowQuota(
      app.db,
      accResetTest,
      parseFixture({ gemini5h: 0.1, gemini5hReset: '2026-12-13T05:00:00Z' }),
      0.15,
    );
    const lowJitter2 = await telegram.checkLowQuota(
      app.db,
      accResetTest,
      parseFixture({ gemini5h: 0.09, gemini5hReset: '2026-12-13T05:00:01Z' }),
      0.15,
    );
    assert.equal(lowJitter1.filter((r) => r.sent).length, 1);
    assert.equal(lowJitter2.filter((r) => r.sent).length, 0);

    app.db.insertSnapshot(
      accResetTest.id,
      '2026-12-13T02:01:00Z',
      parseFixture({ gemini5h: 0.4, gemini5hReset: '2026-12-13T05:00:01Z' }),
    );
    const resetJitter = await telegram.checkResetReady(app.db, Date.parse('2026-12-13T05:06:00Z'));
    assert.equal(resetJitter.length, 0);

    // Device-bound auto bonus reset undo message includes device_name
    const brAutoDev = await app.applyBonusReset({
      bucketIds: ['gemini-5h'],
      source: 'auto',
      activeAccount: acc2,
      activePayload: parseFixture({ gemini5h: 1.0, gemini5hReset: '1970-01-01T00:00:00Z' }),
      polledAt: '2026-12-13T02:20:00Z',
      skipTelegramNotify: true,
      deviceId: devA.id,
    });
    const beforeBu = sentCalls.length;
    await telegram.handleUpdate(
      { callback_query: { id: 'cb-bu-dev', data: `bu:${brAutoDev.event.id}`, message: { message_id: 3, chat: { id: 888 } } } },
      ctx,
    );
    assert.equal(sentCalls[beforeBu].method, 'editMessageText');
    assert.match(sentCalls[beforeBu].body.text, /trên PC-A  Hack/);

    // 7. Deleting devices preserves last device's active account in accounts.is_active
    const [d1, d2] = app.db.listDevices();
    // Ensure PC-B is currently on acc1, PC-A is on acc2
    app.db.deleteDevice(d1.id);
    app.db.deleteDevice(d2.id);
    assert.equal(app.db.listDevices().length, 0);
    const remainingActive = app.db.getActiveAccount();
    assert.equal(remainingActive.id, d2.active_account_id);
  } finally {
    await app.close();
  }
});
