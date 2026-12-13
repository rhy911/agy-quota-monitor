import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { detectAnomaly, findExplainingAccounts, findFingerprintMatch, sharesNonNullResetTime } from './anomaly.mjs';
import { computeAccountBurnRates } from './burn-rate.mjs';
import { openDb } from './db.mjs';
import { createTelegramNotifier } from './telegram.mjs';
import {
  BUCKETS,
  BUCKET_BY_ID,
  ValidationError,
  parseUsagePayload,
  resolveBonusBucketIds,
} from './usage-parser.mjs';

dns.setDefaultResultOrder('ipv4first');
net.setDefaultAutoSelectFamilyAttemptTimeout?.(1500);

const MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_LOW_THRESHOLD = 0.15;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

const RANGE_MS = {
  '6h': 6 * 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': SEVEN_DAYS_MS,
};

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function verifyApiKey(provided, expected) {
  if (typeof provided !== 'string' || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw new ValidationError('Request body too large');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new ValidationError('Invalid JSON body');
  }
}

function parseDeviceName(req) {
  const raw = typeof req.headers['x-device-name'] === 'string' ? req.headers['x-device-name'] : '';
  if (!raw.trim()) return 'default';
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // keep raw string if malformed percent-encoding
  }
  return decoded.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 64) || 'default';
}

function enrichAccount(db, account, nowMs, allDevices = db.listDevices()) {
  const latest = db.getLatestSnapshot(account.id);
  const sinceIso = new Date(nowMs - SEVEN_DAYS_MS).toISOString();
  const rows = db.getSnapshotsSince(account.id, sinceIso);
  const burnRates = computeAccountBurnRates(rows, nowMs);

  const activeDevices = allDevices
    .filter((d) => d.active_account_id === account.id)
    .map(({ id, name, last_seen_at }) => ({ id, name, last_seen_at }));
  const isActive = activeDevices.length > 0 || (allDevices.length === 0 && Boolean(account.is_active));

  const resetElapsed = {};
  if (latest) {
    for (const bucket of BUCKETS) {
      const resetTime = latest[bucket.resetKey];
      const frac = latest[bucket.fractionKey];
      resetElapsed[bucket.id] = Boolean(
        !isActive && resetTime && frac != null && frac < 0.99 && nowMs >= Date.parse(resetTime),
      );
    }
  }

  return {
    ...account,
    is_active: isActive,
    activeDevices,
    latestSnapshot: latest,
    burnRates,
    resetElapsed,
  };
}

/**
 * Creates the HTTP server and SQLite backend without automatically binding a port,
 * making it straightforward to test with ephemeral ports.
 */
export function createServerApp(options = {}) {
  const rootDir = path.resolve(import.meta.dirname, '..', '..');
  const dataDir = options.dataDir ?? process.env.DATA_DIR ?? path.join(rootDir, 'data');
  const dbPath = options.dbPath ?? path.join(dataDir, 'quota.db');
  const webDistDir = options.webDistDir ?? process.env.WEB_DIST_DIR ?? path.join(rootDir, 'web', 'dist');
  const apiKey = options.apiKey ?? process.env.INGEST_API_KEY ?? '';
  const defaultLowThreshold = Number(options.defaultLowThreshold ?? process.env.LOW_QUOTA_THRESHOLD ?? DEFAULT_LOW_THRESHOLD);
  const nowFn = options.nowFn ?? (() => Date.now());

  const telegram =
    options.telegram ??
    createTelegramNotifier({
      botToken: process.env.TELEGRAM_BOT_TOKEN ?? '',
      chatId: process.env.TELEGRAM_CHAT_ID ?? '',
      dashboardUrl: process.env.DASHBOARD_URL ?? '',
    });

  const db = openDb(dbPath);
  const sseClients = new Set();

  function getLowThreshold() {
    const raw = db.getSetting('low_quota_threshold');
    const parsed = raw !== null ? Number(raw) : defaultLowThreshold;
    return Number.isFinite(parsed) && parsed > 0 && parsed < 1 ? parsed : DEFAULT_LOW_THRESHOLD;
  }

  function buildState() {
    const nowMs = nowFn();
    const devices = db.listDevices();
    const accounts = db.listAccounts().map((acc) => enrichAccount(db, acc, nowMs, devices));
    const since24h = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
    return {
      accounts,
      devices,
      pending: db.listPending(),
      recentBonusResets: db.listActiveBonusResets(since24h),
      settings: {
        lowQuotaThreshold: getLowThreshold(),
        telegramConfigured: telegram.isConfigured(),
      },
      lastIngestAt: db.getLastIngestAt(),
      serverTime: new Date(nowMs).toISOString(),
    };
  }

  function broadcastState() {
    if (sseClients.size === 0) return;
    const frame = `event: state\ndata: ${JSON.stringify(buildState())}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function syncSingleDevice(accountId) {
    const allDevices = db.listDevices();
    if (allDevices.length === 1) {
      db.setDeviceActiveAccount(allDevices[0].id, accountId);
    }
  }

  async function saveAndRespond(res, device, account, prevSnap, polledAt, parsed, status = 'saved') {
    const snapshotId = db.insertSnapshot(account.id, polledAt, parsed);
    if (prevSnap) {
      try {
        await telegram.checkNaturalResetOnIngest(db, account, prevSnap, parsed, nowFn());
      } catch (err) {
        console.error('[telegram] ingest reset check failed:', err.message);
      }
    }
    try {
      await telegram.checkLowQuota(db, account, parsed, getLowThreshold());
    } catch (err) {
      console.error('[telegram] low-quota check failed:', err.message);
    }
    broadcastState();
    return sendJson(res, 200, {
      status,
      deviceName: device.name,
      accountId: account.id,
      accountName: account.name,
      snapshotId,
    });
  }

  async function applyBonusReset({
    bucketIds,
    source,
    activeAccount = null,
    activePayload = null,
    polledAt = new Date(nowFn()).toISOString(),
    skipTelegramNotify = false,
    deletePendingId = null,
    deviceId = null,
  }) {
    const validIds = resolveBonusBucketIds({ buckets: bucketIds });
    const targetSet = new Set(validIds);
    const nowMs = nowFn();

    const txResult = db.runInTransaction(() => {
      if (deletePendingId != null && !db.deletePending(deletePendingId)) {
        return { notFound: true };
      }

      const ids = [];
      const names = [];

      if (activeAccount && activePayload) {
        ids.push(db.insertSnapshot(activeAccount.id, polledAt, activePayload));
        names.push(activeAccount.name);
      }

      for (const acc of db.listAccounts()) {
        if (activeAccount && activePayload && acc.id === activeAccount.id) continue;
        const latest = db.getLatestSnapshot(acc.id);
        if (!latest) continue;

        const needsReset = validIds.some((id) => {
          const def = BUCKET_BY_ID.get(id);
          const frac = latest[def.fractionKey];
          const reset = latest[def.resetKey];
          return (frac != null && frac < 0.99) || (reset !== null && nowMs < Date.parse(reset));
        });
        if (!needsReset) continue;

        const nextSnap = {};
        for (const def of BUCKETS) {
          if (targetSet.has(def.id)) {
            nextSnap[def.fractionKey] = 1;
            nextSnap[def.resetKey] = null;
          } else {
            nextSnap[def.fractionKey] = latest[def.fractionKey];
            nextSnap[def.resetKey] = latest[def.resetKey];
          }
        }

        ids.push(db.insertSnapshot(acc.id, polledAt, nextSnap));
        names.push(acc.name);
      }

      const savedEvent = db.insertBonusResetEvent({
        triggeredAt: polledAt,
        source,
        activeAccountId: activeAccount?.id ?? null,
        deviceId,
        buckets: validIds,
        createdSnapshotIds: ids,
        rawPayload: activePayload,
      });

      return { event: savedEvent, affectedAccounts: names, createdSnapshotIds: ids };
    });

    if (txResult.notFound) {
      return { notFound: true };
    }

    const { event, affectedAccounts, createdSnapshotIds } = txResult;

    if (activeAccount && activePayload) {
      try {
        await telegram.checkLowQuota(db, activeAccount, activePayload, getLowThreshold());
      } catch (err) {
        console.error('[telegram] low-quota check failed:', err.message);
      }
    }

    if (!skipTelegramNotify) {
      try {
        await telegram.notifyBonusReset(db, event, affectedAccounts);
      } catch (err) {
        console.error('[telegram] bonus-reset notify failed:', err.message);
      }
    }

    broadcastState();
    return { event, affectedAccounts, createdSnapshotIds };
  }

  async function undoBonusReset(eventId) {
    const res = db.undoBonusResetBatch(
      eventId,
      new Date(nowFn()).toISOString(),
      'Hoàn tác Quà Reset — vui lòng chọn đúng tài khoản cho snapshot này',
    );
    if (!res) return { notFound: true };
    broadcastState();
    return { ok: true, ...res };
  }

  async function resolvePendingSnapshot(pendingId, body = {}) {
    const pending = db.getPendingById(pendingId);
    if (!pending) return { notFound: 'pending' };

    const action = body.action;
    if (action === 'discard') {
      if (!db.deletePending(pendingId)) return { notFound: 'pending' };
      broadcastState();
      return { ok: true, action };
    }

    if (action === 'bonus_reset') {
      const fallbackBuckets = pending.bonus_buckets?.length ? pending.bonus_buckets : BUCKETS.map((b) => b.id);
      const bucketIds = resolveBonusBucketIds({ buckets: body.buckets ?? fallbackBuckets });
      const active = pending.device_id
        ? (pending.device_active_account_id ? db.getAccountById(pending.device_active_account_id) : null)
        : db.getActiveAccount();
      const br = await applyBonusReset({
        bucketIds,
        source: 'pending',
        activeAccount: active,
        activePayload: pending.payload,
        polledAt: pending.polled_at,
        skipTelegramNotify: Boolean(body.skipTelegramNotify),
        deletePendingId: pendingId,
        deviceId: pending.device_id ?? null,
      });
      if (br.notFound) return { notFound: 'pending' };
      return {
        ok: true,
        action,
        eventId: br.event.id,
        buckets: bucketIds,
        affectedAccounts: br.affectedAccounts,
      };
    }

    const tx = db.runInTransaction(() => {
      const row = db.getPendingById(pendingId);
      if (!row) return { notFound: 'pending' };

      let targetAccount = null;
      if (action === 'assign') {
        targetAccount = db.getAccountById(Number(body.accountId));
        if (!targetAccount) return { notFound: 'account' };
      } else if (action === 'create') {
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        if (!name) throw new ValidationError('New account name is required');
        const note = typeof body.note === 'string' ? body.note.trim() : '';
        targetAccount = db.createAccount({
          name,
          note,
          isActive: !row.device_id,
          createdAt: new Date(nowFn()).toISOString(),
        });
      } else if (action === 'confirm_active') {
        targetAccount = row.device_id
          ? (row.device_active_account_id ? db.getAccountById(row.device_active_account_id) : null)
          : db.getActiveAccount();
        if (!targetAccount) throw new ValidationError('No active account exists for this device');
      } else {
        throw new ValidationError('Invalid resolve action');
      }

      if (action === 'assign' || action === 'create') {
        if (row.device_id) {
          db.setDeviceActiveAccount(row.device_id, targetAccount.id);
        } else {
          if (action === 'assign') {
            targetAccount = db.updateAccount(targetAccount.id, { setActive: true });
          }
          syncSingleDevice(targetAccount.id);
        }
      }

      if (!db.deletePending(pendingId)) return { notFound: 'pending' };
      const snapshotId = db.insertSnapshot(targetAccount.id, row.polled_at, row.payload);
      return {
        targetAccount,
        snapshotId,
        payload: row.payload,
        deviceName: row.device_name ?? null,
      };
    });

    if (tx.notFound) return { notFound: tx.notFound };

    try {
      await telegram.checkLowQuota(db, tx.targetAccount, tx.payload, getLowThreshold());
    } catch (err) {
      console.error('[telegram] low-quota check failed:', err.message);
    }
    broadcastState();
    return {
      ok: true,
      action,
      accountId: tx.targetAccount.id,
      accountName: tx.targetAccount.name,
      deviceName: tx.deviceName,
      snapshotId: tx.snapshotId,
    };
  }

  function serveStatic(req, res, pathname) {
    if (!fs.existsSync(webDistDir)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Frontend build not found. Run `npm run build` inside web/.');
      return;
    }

    const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const candidate = path.resolve(webDistDir, relPath);
    const resolvedRoot = path.resolve(webDistDir);

    const inside = candidate === resolvedRoot || candidate.startsWith(resolvedRoot + path.sep);
    let targetFile = candidate;
    if (!inside || !fs.existsSync(candidate) || fs.statSync(candidate).isDirectory()) {
      targetFile = path.join(resolvedRoot, 'index.html');
    }

    if (!fs.existsSync(targetFile)) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }

    const ext = path.extname(targetFile);
    const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': contentType });
    const stream = fs.createReadStream(targetFile);
    stream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(500);
        res.end('Read error');
      } else {
        res.end();
      }
    });
    stream.pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const pathname = url.pathname;
      const method = req.method ?? 'GET';

      if (
        pathname.startsWith('/api/') &&
        pathname !== '/api/ingest' &&
        (method === 'POST' || method === 'PATCH' || method === 'DELETE')
      ) {
        const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
        if (!contentType.includes('application/json')) {
          return sendJson(res, 415, { error: 'Content-Type must be application/json' });
        }
      }
      if (method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`event: state\ndata: ${JSON.stringify(buildState())}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (method === 'GET' && pathname === '/api/state') {
        return sendJson(res, 200, buildState());
      }

      if (method === 'POST' && pathname === '/api/ingest') {
        if (!apiKey) {
          return sendJson(res, 503, { error: 'INGEST_API_KEY is not configured on server' });
        }
        if (!verifyApiKey(req.headers['x-api-key'], apiKey)) {
          return sendJson(res, 401, { error: 'Unauthorized' });
        }

        const rawBody = await readJsonBody(req);
        const parsed = parseUsagePayload(rawBody);
        const polledAt = new Date(nowFn()).toISOString();
        const deviceName = parseDeviceName(req);
        const device = db.upsertDevice(deviceName, polledAt);

        if (db.listAccounts().length === 0) {
          const created = db.createAccount({ name: 'Account 1', isActive: true, createdAt: polledAt });
          db.setDeviceActiveAccount(device.id, created.id);
          return saveAndRespond(res, device, created, null, polledAt, parsed, 'saved');
        }

        const assignedAccount = device.active_account_id ? db.getAccountById(device.active_account_id) : null;
        const prev = assignedAccount ? db.getLatestSnapshot(assignedAccount.id) : null;
        const anomaly = assignedAccount ? detectAnomaly(prev, parsed, polledAt) : null;

        // Fast path: assigned account confirmed by shared non-null reset_time and no anomaly
        if (assignedAccount && !anomaly.isAnomaly && sharesNonNullResetTime(prev, parsed)) {
          return saveAndRespond(res, device, assignedAccount, prev, polledAt, parsed, 'saved');
        }

        const otherAccounts = db
          .listAccounts()
          .filter((a) => a.id !== assignedAccount?.id)
          .map((account) => ({ account, latestSnapshot: db.getLatestSnapshot(account.id) }));

        // 1. Silent reset_time fingerprint match across other accounts (even when assignedAccount is untouched/post-bonus-reset)
        const matched = findFingerprintMatch(otherAccounts, parsed, polledAt);
        if (matched) {
          db.setDeviceActiveAccount(device.id, matched.id);
          return saveAndRespond(res, device, matched, db.getLatestSnapshot(matched.id), polledAt, parsed, 'switched');
        }

        // 2. No fingerprint match elsewhere & assigned account accepts snapshot normally
        if (assignedAccount && !anomaly.isAnomaly) {
          return saveAndRespond(res, device, assignedAccount, prev, polledAt, parsed, 'saved');
        }

        // 3. Smart Bonus Reset (including partial reset confirmed by shared reset_time on other buckets)
        if (assignedAccount && anomaly?.bonusResetBuckets.length > 0 && !anomaly.nonBonusAnomaly) {
          const sameAccountConfirmed = sharesNonNullResetTime(prev, parsed);
          const explainers = sameAccountConfirmed
            ? []
            : findExplainingAccounts(otherAccounts, anomaly.bonusResetBuckets, nowFn());

          if (explainers.length === 0) {
            const br = await applyBonusReset({
              bucketIds: anomaly.bonusResetBuckets,
              source: 'auto',
              activeAccount: assignedAccount,
              activePayload: parsed,
              polledAt,
              deviceId: device.id,
            });
            return sendJson(res, 200, {
              status: 'bonus_reset',
              deviceName: device.name,
              eventId: br.event.id,
              buckets: anomaly.bonusResetBuckets,
              affectedAccounts: br.affectedAccounts,
            });
          }
        }

        // 4. Device-scoped Pending
        const bonusBuckets = !assignedAccount || anomaly?.nonBonusAnomaly ? [] : (anomaly?.bonusResetBuckets ?? []);
        const reasons = assignedAccount ? anomaly.reasons : [`Thiết bị mới "${device.name}" chưa gắn tài khoản`];
        const reasonText = reasons.join('; ');
        const pendingId = db.insertPending(polledAt, reasonText, parsed, bonusBuckets, device.id);
        try {
          await telegram.notifyAnomaly(db, {
            pendingId,
            activeAccountName: assignedAccount?.name ?? '(chưa gắn)',
            reasons,
            accounts: db.listAccounts(),
            bonusBuckets,
            deviceName: device.name,
            canConfirmActive: Boolean(assignedAccount),
          });
        } catch (err) {
          console.error('[telegram] anomaly notify failed:', err.message);
        }
        broadcastState();
        return sendJson(res, 202, {
          status: 'pending',
          deviceName: device.name,
          pendingId,
          reasons,
          bonusResetBuckets: bonusBuckets,
        });
      }

      if (method === 'POST' && pathname === '/api/accounts') {
        const body = await readJsonBody(req);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        if (!name) throw new ValidationError('Account name is required');
        const note = typeof body.note === 'string' ? body.note.trim() : '';
        const created = db.createAccount({
          name,
          note,
          isActive: Boolean(body.isActive),
          createdAt: new Date(nowFn()).toISOString(),
        });
        broadcastState();
        return sendJson(res, 201, { account: enrichAccount(db, created, nowFn()) });
      }

      const historyMatch = method === 'GET' ? pathname.match(/^\/api\/accounts\/(\d+)\/history$/) : null;
      if (historyMatch) {
        const accountId = Number(historyMatch[1]);
        const account = db.getAccountById(accountId);
        if (!account) return sendJson(res, 404, { error: 'Account not found' });

        const range = url.searchParams.get('range') ?? '24h';
        const windowMs = RANGE_MS[range] ?? RANGE_MS['24h'];
        const sinceIso = new Date(nowFn() - windowMs).toISOString();
        const points = db.getSnapshotsSince(accountId, sinceIso);
        return sendJson(res, 200, { accountId, range, points });
      }

      const accountMatch = pathname.match(/^\/api\/accounts\/(\d+)$/);
      if (accountMatch) {
        const accountId = Number(accountMatch[1]);
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          if (body.name !== undefined && typeof body.name !== 'string') {
            throw new ValidationError('Account name must be a string');
          }
          if (body.note !== undefined && typeof body.note !== 'string') {
            throw new ValidationError('Account note must be a string');
          }
          const name = body.name !== undefined ? body.name.trim() : undefined;
          if (name !== undefined && !name) throw new ValidationError('Account name cannot be empty');
          const note = body.note !== undefined ? body.note.trim() : undefined;
          const updated = db.updateAccount(accountId, {
            name,
            note,
            setActive: body.setActive === true,
          });
          if (!updated) return sendJson(res, 404, { error: 'Account not found' });
          if (body.setActive === true) {
            syncSingleDevice(accountId);
          }
          broadcastState();
          return sendJson(res, 200, { account: enrichAccount(db, updated, nowFn()) });
        }
        if (method === 'DELETE') {
          const deleted = db.deleteAccount(accountId);
          if (!deleted) return sendJson(res, 404, { error: 'Account not found' });
          broadcastState();
          return sendJson(res, 200, { ok: true });
        }
      }

      const deviceMatch = pathname.match(/^\/api\/devices\/(\d+)$/);
      if (deviceMatch) {
        const deviceId = Number(deviceMatch[1]);
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          if (body.activeAccountId === undefined) {
            throw new ValidationError('activeAccountId is required');
          }
          let nextAccountId = null;
          if (body.activeAccountId !== null) {
            if (typeof body.activeAccountId === 'boolean') {
              throw new ValidationError('activeAccountId must be an integer or null');
            }
            nextAccountId = Number(body.activeAccountId);
            if (!Number.isInteger(nextAccountId) || nextAccountId <= 0) {
              throw new ValidationError('activeAccountId must be a positive integer or null');
            }
            if (!db.getAccountById(nextAccountId)) {
              return sendJson(res, 404, { error: 'Account not found' });
            }
          }
          const updated = db.setDeviceActiveAccount(deviceId, nextAccountId);
          if (!updated) return sendJson(res, 404, { error: 'Device not found' });
          broadcastState();
          return sendJson(res, 200, { device: updated });
        }
        if (method === 'DELETE') {
          const deleted = db.deleteDevice(deviceId);
          if (!deleted) return sendJson(res, 404, { error: 'Device not found' });
          broadcastState();
          return sendJson(res, 200, { ok: true });
        }
      }

      const pendingMatch = method === 'POST' ? pathname.match(/^\/api\/pending\/(\d+)\/resolve$/) : null;
      if (pendingMatch) {
        const pendingId = Number(pendingMatch[1]);
        const body = await readJsonBody(req);
        const result = await resolvePendingSnapshot(pendingId, body);
        if (result.notFound === 'pending') return sendJson(res, 404, { error: 'Pending snapshot not found' });
        if (result.notFound === 'account') return sendJson(res, 404, { error: 'Target account not found' });
        return sendJson(res, 200, result);
      }

      if (method === 'POST' && pathname === '/api/bonus-resets') {
        const body = await readJsonBody(req);
        const bucketIds = resolveBonusBucketIds({ buckets: body.buckets, preset: body.preset ?? 'all' });
        const br = await applyBonusReset({ bucketIds, source: 'manual' });
        return sendJson(res, 200, {
          ok: true,
          eventId: br.event.id,
          buckets: bucketIds,
          affectedAccounts: br.affectedAccounts,
        });
      }

      const undoBonusMatch = method === 'POST' ? pathname.match(/^\/api\/bonus-resets\/(\d+)\/undo$/) : null;
      if (undoBonusMatch) {
        const resUndo = await undoBonusReset(Number(undoBonusMatch[1]));
        if (resUndo.notFound) return sendJson(res, 404, { error: 'Bonus reset event not found or already undone' });
        return sendJson(res, 200, resUndo);
      }

      if (method === 'PATCH' && pathname === '/api/settings') {
        const body = await readJsonBody(req);
        const threshold = Number(body.lowQuotaThreshold);
        if (!Number.isFinite(threshold) || threshold < 0.01 || threshold > 0.9) {
          throw new ValidationError('lowQuotaThreshold must be between 0.01 and 0.90');
        }
        db.setSetting('low_quota_threshold', String(threshold));
        broadcastState();
        return sendJson(res, 200, { lowQuotaThreshold: threshold });
      }

      if (method === 'POST' && pathname === '/api/alerts/test') {
        if (!telegram.isConfigured()) {
          return sendJson(res, 400, { error: 'TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are not set on server' });
        }
        await telegram.sendTest();
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'GET' && !pathname.startsWith('/api/')) {
        return serveStatic(req, res, pathname);
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof ValidationError) {
        return sendJson(res, 400, { error: err.message });
      }
      if (String(err?.message ?? '').includes('UNIQUE constraint failed')) {
        return sendJson(res, 409, { error: 'An account with that name already exists' });
      }
      console.error('[server]', err);
      return sendJson(res, 500, { error: 'Internal server error' });
    }
  });

  const heartbeatTimer = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(': ping\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 25_000);
  heartbeatTimer.unref();

  let resetTimer = null;
  if (options.enableResetTimer !== false) {
    resetTimer = setInterval(async () => {
      try {
        const fired = await telegram.checkResetReady(db, nowFn());
        if (fired.length > 0) {
          broadcastState();
        }
      } catch (err) {
        console.error('[telegram] reset-ready check failed:', err.message);
      }
    }, 60_000);
    resetTimer.unref();
  }

  let telegramPoller = null;
  if (options.enableTelegramPolling !== false && telegram.isConfigured()) {
    telegramPoller = telegram.startPolling({
      db,
      buildState,
      resolvePending: resolvePendingSnapshot,
      applyBonusReset,
      undoBonusReset,
      nowFn,
    });
  }

  return {
    db,
    telegram,
    buildState,
    resolvePendingSnapshot,
    applyBonusReset,
    undoBonusReset,
    async listen(port = Number(process.env.PORT ?? 4789), host = process.env.HOST ?? '0.0.0.0') {
      await new Promise((resolve) => server.listen(port, host, resolve));
      return server.address();
    },
    async close() {
      clearInterval(heartbeatTimer);
      if (resetTimer) clearInterval(resetTimer);
      telegramPoller?.stop();
      for (const res of sseClients) {
        res.end();
      }
      sseClients.clear();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      db.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rootEnv = path.resolve(import.meta.dirname, '..', '..', '.env');
  if (fs.existsSync(rootEnv)) {
    process.loadEnvFile(rootEnv);
  }
  const app = createServerApp();
  const addr = await app.listen();
  console.log(`Antigravity Quota Monitor listening on http://${addr.address}:${addr.port}`);

  const shutdown = async (signal) => {
    console.log(`Received ${signal}, shutting down gracefully...`);
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}
