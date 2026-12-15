import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Opens or initializes the SQLite database and returns query helpers.
 * Uses Node.js built-in node:sqlite (zero external dependencies).
 */
export function openDb(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const conn = new DatabaseSync(dbPath);
  conn.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      note TEXT DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      polled_at TEXT NOT NULL,
      gemini_5h REAL,
      gemini_5h_reset TEXT,
      gemini_weekly REAL,
      gemini_weekly_reset TEXT,
      claude_5h REAL,
      claude_5h_reset TEXT,
      claude_weekly REAL,
      claude_weekly_reset TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_snapshots_account_time ON snapshots(account_id, polled_at);

    CREATE TABLE IF NOT EXISTS devices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      active_account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
      last_seen_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pending_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      polled_at TEXT NOT NULL,
      reason TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      bonus_buckets_json TEXT,
      device_id INTEGER REFERENCES devices(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS bonus_reset_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      triggered_at TEXT NOT NULL,
      source TEXT NOT NULL,
      active_account_id INTEGER,
      device_id INTEGER REFERENCES devices(id) ON DELETE SET NULL,
      buckets_json TEXT NOT NULL,
      created_snapshot_ids_json TEXT NOT NULL,
      raw_payload_json TEXT,
      undone_at TEXT
    );

    CREATE TABLE IF NOT EXISTS alerts_sent (
      alert_key TEXT PRIMARY KEY,
      sent_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  const pendingCols = conn.prepare('PRAGMA table_info(pending_snapshots)').all();
  if (!pendingCols.some((c) => c.name === 'bonus_buckets_json')) {
    conn.exec('ALTER TABLE pending_snapshots ADD COLUMN bonus_buckets_json TEXT');
  }
  if (!pendingCols.some((c) => c.name === 'device_id')) {
    conn.exec('ALTER TABLE pending_snapshots ADD COLUMN device_id INTEGER REFERENCES devices(id) ON DELETE SET NULL');
  }

  const bonusCols = conn.prepare('PRAGMA table_info(bonus_reset_events)').all();
  if (!bonusCols.some((c) => c.name === 'device_id')) {
    conn.exec('ALTER TABLE bonus_reset_events ADD COLUMN device_id INTEGER REFERENCES devices(id) ON DELETE SET NULL');
  }

  const stmts = {
    listAccounts: conn.prepare(`
      SELECT a.id, a.name, a.note, a.is_active, a.created_at
      FROM accounts a
      ORDER BY EXISTS(SELECT 1 FROM devices d WHERE d.active_account_id = a.id) DESC, a.is_active DESC, a.id ASC
    `),
    getAccountById: conn.prepare('SELECT id, name, note, is_active, created_at FROM accounts WHERE id = ?'),
    getActiveAccount: conn.prepare('SELECT id, name, note, is_active, created_at FROM accounts WHERE is_active = 1 LIMIT 1'),
    countAccounts: conn.prepare('SELECT COUNT(*) AS cnt FROM accounts'),
    insertAccount: conn.prepare('INSERT INTO accounts (name, note, is_active, created_at) VALUES (?, ?, ?, ?)'),
    clearActive: conn.prepare('UPDATE accounts SET is_active = 0 WHERE is_active = 1'),
    setActive: conn.prepare('UPDATE accounts SET is_active = 1 WHERE id = ?'),
    updateAccountMeta: conn.prepare('UPDATE accounts SET name = ?, note = ? WHERE id = ?'),
    deleteAccount: conn.prepare('DELETE FROM accounts WHERE id = ?'),

    insertSnapshot: conn.prepare(`
      INSERT INTO snapshots (
        account_id, polled_at,
        gemini_5h, gemini_5h_reset,
        gemini_weekly, gemini_weekly_reset,
        claude_5h, claude_5h_reset,
        claude_weekly, claude_weekly_reset
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    getLatestSnapshot: conn.prepare(`
      SELECT * FROM snapshots WHERE account_id = ? ORDER BY polled_at DESC, id DESC LIMIT 1
    `),
    getSnapshotsSince: conn.prepare(`
      SELECT * FROM snapshots WHERE account_id = ? AND polled_at >= ? ORDER BY polled_at ASC, id ASC
    `),
    getLastIngestAt: conn.prepare(`
      SELECT MAX(t) AS last_ts FROM (
        SELECT MAX(polled_at) AS t FROM snapshots
        UNION ALL
        SELECT MAX(polled_at) AS t FROM pending_snapshots
      )
    `),

    insertPending: conn.prepare(
      'INSERT INTO pending_snapshots (polled_at, reason, payload_json, bonus_buckets_json, device_id) VALUES (?, ?, ?, ?, ?)',
    ),
    getLatestPendingByDevice: conn.prepare(
      'SELECT id FROM pending_snapshots WHERE device_id = ? ORDER BY id DESC LIMIT 1',
    ),
    updatePending: conn.prepare(
      'UPDATE pending_snapshots SET polled_at = ?, reason = ?, payload_json = ?, bonus_buckets_json = ? WHERE id = ?',
    ),
    deleteOtherPendingByDevice: conn.prepare(
      'DELETE FROM pending_snapshots WHERE device_id = ? AND id != ?',
    ),
    deletePendingByDevice: conn.prepare('DELETE FROM pending_snapshots WHERE device_id = ?'),
    listPending: conn.prepare(`
      SELECT p.id, p.polled_at, p.reason, p.payload_json, p.bonus_buckets_json, p.device_id,
             d.name AS device_name, d.active_account_id AS device_active_account_id
      FROM pending_snapshots p
      LEFT JOIN devices d ON d.id = p.device_id
      ORDER BY p.id DESC
    `),
    getPendingById: conn.prepare(`
      SELECT p.id, p.polled_at, p.reason, p.payload_json, p.bonus_buckets_json, p.device_id,
             d.name AS device_name, d.active_account_id AS device_active_account_id
      FROM pending_snapshots p
      LEFT JOIN devices d ON d.id = p.device_id
      WHERE p.id = ?
    `),
    deletePending: conn.prepare('DELETE FROM pending_snapshots WHERE id = ?'),
    deleteSnapshotById: conn.prepare('DELETE FROM snapshots WHERE id = ?'),

    listDevices: conn.prepare(`
      SELECT d.id, d.name, d.active_account_id, d.last_seen_at, a.name AS active_account_name
      FROM devices d
      LEFT JOIN accounts a ON a.id = d.active_account_id
      ORDER BY d.id ASC
    `),
    getDeviceById: conn.prepare(`
      SELECT d.id, d.name, d.active_account_id, d.last_seen_at, a.name AS active_account_name
      FROM devices d
      LEFT JOIN accounts a ON a.id = d.active_account_id
      WHERE d.id = ?
    `),
    getDeviceByName: conn.prepare('SELECT id FROM devices WHERE name = ?'),
    countDevices: conn.prepare('SELECT COUNT(*) AS cnt FROM devices'),
    insertDevice: conn.prepare('INSERT INTO devices (name, active_account_id, last_seen_at) VALUES (?, ?, ?)'),
    touchDevice: conn.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?'),
    setDeviceActiveAccount: conn.prepare('UPDATE devices SET active_account_id = ? WHERE id = ?'),
    deleteDevice: conn.prepare('DELETE FROM devices WHERE id = ?'),

    insertBonusEvent: conn.prepare(`
      INSERT INTO bonus_reset_events (
        triggered_at, source, active_account_id, device_id,
        buckets_json, created_snapshot_ids_json, raw_payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `),
    getBonusEventById: conn.prepare('SELECT * FROM bonus_reset_events WHERE id = ?'),
    listActiveBonusEvents: conn.prepare(`
      SELECT * FROM bonus_reset_events
      WHERE undone_at IS NULL AND triggered_at >= ?
      ORDER BY id DESC
      LIMIT 5
    `),
    markBonusEventUndone: conn.prepare('UPDATE bonus_reset_events SET undone_at = ? WHERE id = ?'),

    markAlert: conn.prepare('INSERT OR IGNORE INTO alerts_sent (alert_key, sent_at) VALUES (?, ?)'),
    deleteAlert: conn.prepare('DELETE FROM alerts_sent WHERE alert_key = ?'),

    getSetting: conn.prepare('SELECT value FROM settings WHERE key = ?'),
    setSetting: conn.prepare(`
      INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `),
  };

  let txDepth = 0;
  function runInTransaction(fn) {
    const outer = txDepth === 0;
    if (outer) conn.exec('BEGIN IMMEDIATE');
    txDepth += 1;
    try {
      const result = fn();
      if (outer) conn.exec('COMMIT');
      return result;
    } catch (err) {
      if (outer) {
        try {
          conn.exec('ROLLBACK');
        } catch {
          // ignore rollback failure if connection is already closed or not in tx
        }
      }
      throw err;
    } finally {
      txDepth -= 1;
    }
  }

  function parsePending(row) {
    if (!row) return null;
    return {
      id: row.id,
      polled_at: row.polled_at,
      reason: row.reason,
      payload: JSON.parse(row.payload_json),
      bonus_buckets: row.bonus_buckets_json ? JSON.parse(row.bonus_buckets_json) : [],
      device_id: row.device_id ?? null,
      device_name: row.device_name ?? null,
      device_active_account_id: row.device_active_account_id ?? null,
    };
  }

  return {
    close() {
      conn.close();
    },

    listAccounts() {
      return stmts.listAccounts.all();
    },

    getAccountById(id) {
      return stmts.getAccountById.get(id) ?? null;
    },

    getActiveAccount() {
      return stmts.getActiveAccount.get() ?? null;
    },

    createAccount({ name, note = '', isActive = false, createdAt = new Date().toISOString() }) {
      return runInTransaction(() => {
        const count = Number(stmts.countAccounts.get().cnt);
        const activeFlag = count === 0 || isActive ? 1 : 0;
        if (activeFlag === 1) {
          stmts.clearActive.run();
        }
        const res = stmts.insertAccount.run(name, note, activeFlag, createdAt);
        return this.getAccountById(Number(res.lastInsertRowid));
      });
    },

    updateAccount(id, { name, note, setActive }) {
      return runInTransaction(() => {
        const existing = this.getAccountById(id);
        if (!existing) return null;
        const nextName = name !== undefined ? name : existing.name;
        const nextNote = note !== undefined ? note : existing.note;
        stmts.updateAccountMeta.run(nextName, nextNote, id);
        if (setActive === true) {
          stmts.clearActive.run();
          stmts.setActive.run(id);
        }
        return this.getAccountById(id);
      });
    },

    deleteAccount(id) {
      return runInTransaction(() => {
        const existing = this.getAccountById(id);
        if (!existing) return false;
        stmts.deleteAccount.run(id);
        if (existing.is_active === 1) {
          const remaining = stmts.listAccounts.all();
          if (remaining.length > 0) {
            stmts.setActive.run(remaining[0].id);
          }
        }
        return true;
      });
    },

    insertSnapshot(accountId, polledAt, parsed) {
      const res = stmts.insertSnapshot.run(
        accountId,
        polledAt,
        parsed.gemini_5h,
        parsed.gemini_5h_reset,
        parsed.gemini_weekly,
        parsed.gemini_weekly_reset,
        parsed.claude_5h,
        parsed.claude_5h_reset,
        parsed.claude_weekly,
        parsed.claude_weekly_reset,
      );
      return Number(res.lastInsertRowid);
    },

    getLatestSnapshot(accountId) {
      return stmts.getLatestSnapshot.get(accountId) ?? null;
    },

    getSnapshotsSince(accountId, sinceIso) {
      return stmts.getSnapshotsSince.all(accountId, sinceIso);
    },

    getLastIngestAt() {
      return stmts.getLastIngestAt.get()?.last_ts ?? null;
    },

    listDevices() {
      return stmts.listDevices.all();
    },

    getDeviceById(id) {
      return stmts.getDeviceById.get(id) ?? null;
    },

    upsertDevice(name, lastSeenAt = new Date().toISOString()) {
      return runInTransaction(() => {
        const existing = stmts.getDeviceByName.get(name);
        if (existing) {
          stmts.touchDevice.run(lastSeenAt, existing.id);
          return this.getDeviceById(existing.id);
        }
        const deviceCount = Number(stmts.countDevices.get().cnt);
        const seedAccountId = deviceCount === 0 ? (this.getActiveAccount()?.id ?? null) : null;
        const res = stmts.insertDevice.run(name, seedAccountId, lastSeenAt);
        return this.getDeviceById(Number(res.lastInsertRowid));
      });
    },

    setDeviceActiveAccount(deviceId, accountId) {
      return runInTransaction(() => {
        const existing = this.getDeviceById(deviceId);
        if (!existing) return null;
        stmts.setDeviceActiveAccount.run(accountId, deviceId);
        if (accountId != null) {
          stmts.clearActive.run();
          stmts.setActive.run(accountId);
        }
        return this.getDeviceById(deviceId);
      });
    },

    deleteDevice(id) {
      return runInTransaction(() => {
        const existing = this.getDeviceById(id);
        if (!existing) return false;
        stmts.deleteDevice.run(id);
        const fallbackAccountId =
          stmts.listDevices.all().find((d) => d.active_account_id != null)?.active_account_id ??
          existing.active_account_id;
        if (fallbackAccountId != null) {
          stmts.clearActive.run();
          stmts.setActive.run(fallbackAccountId);
        }
        return true;
      });
    },

    insertPending(polledAt, reason, payload, bonusBuckets = null, deviceId = null) {
      const bonusJson = Array.isArray(bonusBuckets) && bonusBuckets.length > 0 ? JSON.stringify(bonusBuckets) : null;
      const res = stmts.insertPending.run(polledAt, reason, JSON.stringify(payload), bonusJson, deviceId);
      return Number(res.lastInsertRowid);
    },

    upsertPendingForDevice(deviceId, polledAt, reason, payload) {
      return runInTransaction(() => {
        const payloadJson = JSON.stringify(payload);
        if (deviceId != null) {
          const existing = stmts.getLatestPendingByDevice.get(deviceId);
          if (existing) {
            stmts.updatePending.run(polledAt, reason, payloadJson, null, existing.id);
            stmts.deleteOtherPendingByDevice.run(deviceId, existing.id);
            return { id: existing.id, created: false };
          }
        }
        const res = stmts.insertPending.run(polledAt, reason, payloadJson, null, deviceId);
        return { id: Number(res.lastInsertRowid), created: true };
      });
    },

    deletePendingByDevice(deviceId) {
      if (deviceId == null) return 0;
      return Number(stmts.deletePendingByDevice.run(deviceId).changes);
    },

    listPending() {
      return stmts.listPending.all().map(parsePending);
    },

    getPendingById(id) {
      return parsePending(stmts.getPendingById.get(id));
    },

    deletePending(id) {
      const res = stmts.deletePending.run(id);
      return Number(res.changes) > 0;
    },

    runInTransaction,

    insertBonusResetEvent({
      triggeredAt,
      source,
      activeAccountId,
      deviceId = null,
      buckets,
      createdSnapshotIds,
      rawPayload = null,
    }) {
      const res = stmts.insertBonusEvent.run(
        triggeredAt,
        source,
        activeAccountId,
        deviceId,
        JSON.stringify(buckets),
        JSON.stringify(createdSnapshotIds),
        rawPayload ? JSON.stringify(rawPayload) : null,
      );
      return this.getBonusResetEventById(Number(res.lastInsertRowid));
    },

    getBonusResetEventById(id) {
      const row = stmts.getBonusEventById.get(id);
      if (!row) return null;
      return {
        id: row.id,
        triggered_at: row.triggered_at,
        source: row.source,
        active_account_id: row.active_account_id,
        device_id: row.device_id ?? null,
        buckets: JSON.parse(row.buckets_json),
        created_snapshot_ids: JSON.parse(row.created_snapshot_ids_json),
        raw_payload: row.raw_payload_json ? JSON.parse(row.raw_payload_json) : null,
        undone_at: row.undone_at,
      };
    },

    listActiveBonusResets(sinceIso) {
      return stmts.listActiveBonusEvents.all(sinceIso).map((row) => ({
        id: row.id,
        triggered_at: row.triggered_at,
        source: row.source,
        active_account_id: row.active_account_id,
        buckets: JSON.parse(row.buckets_json),
        undone_at: row.undone_at,
      }));
    },

    undoBonusResetBatch(eventId, undoneAt, recreatePendingReason) {
      return runInTransaction(() => {
        const event = this.getBonusResetEventById(eventId);
        if (!event || event.undone_at !== null) return null;

        let restoredCount = 0;
        for (const snapId of event.created_snapshot_ids) {
          const del = stmts.deleteSnapshotById.run(snapId);
          restoredCount += Number(del.changes);
        }
        stmts.markBonusEventUndone.run(undoneAt, eventId);

        let pendingId = null;
        if (event.source === 'auto' && event.raw_payload) {
          pendingId = this.insertPending(
            event.triggered_at,
            recreatePendingReason,
            event.raw_payload,
            null,
            event.device_id ?? null,
          );
        }

        return {
          event: this.getBonusResetEventById(eventId),
          restoredCount,
          pendingId,
        };
      });
    },

    claimAlertSent(alertKey, sentAt = new Date().toISOString()) {
      return Number(stmts.markAlert.run(alertKey, sentAt).changes) > 0;
    },

    deleteAlertSent(alertKey) {
      stmts.deleteAlert.run(alertKey);
    },

    getSetting(key, fallback = null) {
      const row = stmts.getSetting.get(key);
      return row ? row.value : fallback;
    },

    setSetting(key, value) {
      stmts.setSetting.run(key, String(value));
    },
  };
}
