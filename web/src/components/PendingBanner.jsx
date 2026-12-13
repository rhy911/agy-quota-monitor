import React, { useEffect, useState } from 'react';
import { api } from '../api.js';

function pct(v) {
  return v == null ? '--' : `${Math.round(v * 100)}%`;
}

function PendingItem({ item, accounts, onResolved }) {
  const fallbackId = String(accounts.find((a) => !a.is_active)?.id ?? accounts[0]?.id ?? '');
  const [selectedAccountId, setSelectedAccountId] = useState(fallbackId);
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!accounts.some((a) => String(a.id) === selectedAccountId)) {
      setSelectedAccountId(fallbackId);
    }
  }, [accounts, fallbackId, selectedAccountId]);

  async function resolve(body) {
    setBusy(true);
    setError('');
    try {
      await api.resolvePending(item.id, body);
      setNewName('');
      onResolved?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const p = item.payload;
  const hasBonusBuckets = Array.isArray(item.bonus_buckets) && item.bonus_buckets.length > 0;
  const canConfirmActive = Boolean(
    item.device_id ? item.device_active_account_id : accounts.some((a) => a.is_active),
  );

  return (
    <div className="pending-item">
      <div className="pending-reason">
        <strong>Lý do:</strong> {item.reason}
      </div>
      <div className="pending-time">
        {item.device_name ? `Thiết bị: ${item.device_name} · ` : ''}
        Nhận lúc: {new Date(item.polled_at).toLocaleString('vi-VN')}
      </div>

      <div className="pending-pills">
        <span className="pill">Gemini 5h: {pct(p.gemini_5h)}</span>
        <span className="pill">Gemini Weekly: {pct(p.gemini_weekly)}</span>
        <span className="pill">Claude/GPT 5h: {pct(p.claude_5h)}</span>
        <span className="pill">Claude/GPT Weekly: {pct(p.claude_weekly)}</span>
      </div>

      {error && (
        <div className="error-text error-banner" role="alert">
          {error}
        </div>
      )}

      <div className="pending-controls">
        {hasBonusBuckets && (
          <div className="pending-group">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy}
              onClick={() => resolve({ action: 'bonus_reset', buckets: item.bonus_buckets })}
            >
              Quà Reset (áp dụng cả Pool)
            </button>
          </div>
        )}

        {accounts.length > 0 && (
          <div className="pending-group">
            <select
              className="select pending-input"
              aria-label="Chọn tài khoản để gán snapshot"
              value={selectedAccountId}
              onChange={(e) => setSelectedAccountId(e.target.value)}
              disabled={busy}
            >
              {accounts.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {acc.name} {acc.is_active ? '(đang dùng)' : ''}
                </option>
              ))}
            </select>
            <button
              type="button"
              className={`btn btn-sm ${hasBonusBuckets ? '' : 'btn-primary'}`}
              disabled={busy || !selectedAccountId}
              onClick={() => resolve({ action: 'assign', accountId: Number(selectedAccountId) })}
            >
              Gán &amp; dùng ngay
            </button>
          </div>
        )}

        <div className="pending-group">
          <input
            className="input pending-input"
            aria-label="Tên tài khoản mới"
            placeholder="Tên tài khoản mới..."
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            disabled={busy}
          />
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy || !newName.trim()}
            onClick={() => resolve({ action: 'create', name: newName.trim() })}
          >
            Tạo tài khoản mới
          </button>
        </div>

        <div className="pending-actions-secondary">
          {canConfirmActive && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy}
              onClick={() => resolve({ action: 'confirm_active' })}
            >
              Giữ tài khoản đang dùng
            </button>
          )}

          <button
            type="button"
            className="btn btn-danger btn-sm"
            disabled={busy}
            onClick={() => resolve({ action: 'discard' })}
          >
            Bỏ qua
          </button>
        </div>
      </div>
    </div>
  );
}

export const PendingBanner = React.memo(function PendingBanner({ pending, accounts, onResolved }) {
  if (!pending || pending.length === 0) return null;

  return (
    <section className="banner-pending" aria-label="Xác nhận đổi tài khoản Google">
      <h2>Phát hiện nghi vấn đổi tài khoản Google ({pending.length})</h2>
      <div className="pending-lead">
        Quota tăng bất thường trước giờ reset nên hệ thống tạm giữ snapshot để tránh ghi đè nhầm tài khoản cũ.
      </div>

      {pending.map((item) => (
        <PendingItem key={item.id} item={item} accounts={accounts} onResolved={onResolved} />
      ))}
    </section>
  );
});
