import React from 'react';
import { ResetCountdown } from './LiveTime.jsx';

const BUCKET_DEFS = [
  { id: 'gemini-5h', label: 'Gemini 5h', fKey: 'gemini_5h', rKey: 'gemini_5h_reset' },
  { id: 'gemini-weekly', label: 'Gemini Weekly', fKey: 'gemini_weekly', rKey: 'gemini_weekly_reset' },
  { id: '3p-5h', label: 'Claude/GPT 5h', fKey: 'claude_5h', rKey: 'claude_5h_reset' },
  { id: '3p-weekly', label: 'Claude/GPT Weekly', fKey: 'claude_weekly', rKey: 'claude_weekly_reset' },
];

function formatDurationHours(hours) {
  if (hours == null || !Number.isFinite(hours)) return '';
  if (hours < 1) return `~${Math.max(1, Math.round(hours * 60))}m`;
  const h = Math.floor(hours);
  const m = Math.round((hours - h) * 60);
  return m > 0 ? `~${h}h ${m}m` : `~${h}h`;
}

function fillClass(fraction, threshold) {
  if (fraction < threshold) return 'fill-red';
  if (fraction < 0.4) return 'fill-amber';
  return 'fill-green';
}

export const AccountCard = React.memo(function AccountCard({
  account,
  selected,
  lowThreshold,
  deviceCount = 0,
  onSelect,
  onSetActive,
}) {
  const snap = account.latestSnapshot;

  return (
    <article className={`card ${selected ? 'selected' : ''} ${account.is_active ? 'is-active-account' : ''}`}>
      <div className="card-head">
        <div>
          <h3 className="card-title">
            <button
              type="button"
              className="card-select-btn"
              aria-pressed={selected}
              onClick={() => onSelect(account.id)}
            >
              {account.name}
            </button>
          </h3>
          {account.note && <div className="card-note">{account.note}</div>}
          {snap && (
            <div className="card-note">
              Cập nhật: {new Date(snap.polled_at).toLocaleString('vi-VN')}
            </div>
          )}
        </div>

        <div className="card-action-wrap card-badges">
          {account.activeDevices?.length > 0 ? (
            account.activeDevices.map((dev) => (
              <span key={dev.id} className="pill pill-ok">
                {dev.name}
              </span>
            ))
          ) : account.is_active ? (
            <span className="pill pill-ok">Đang hoạt động</span>
          ) : deviceCount <= 1 ? (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onSetActive(account.id)}
            >
              Đặt làm đang dùng
            </button>
          ) : null}
        </div>
      </div>

      {!snap ? (
        <div className="card-empty">
          Chưa có dữ liệu đồng bộ cho tài khoản này.
        </div>
      ) : (
        <div className="bucket-list">
          {BUCKET_DEFS.map((b) => {
            const rawFrac = snap[b.fKey];
            const resetIso = snap[b.rKey];
            const isElapsedInactive = Boolean(account.resetElapsed?.[b.id]);
            const displayFrac = isElapsedInactive ? 1 : rawFrac;
            const pct = displayFrac == null ? 0 : Math.round(displayFrac * 100);
            const burn = account.burnRates?.[b.id];

            return (
              <div key={b.id} className="bucket-row">
                <div className="bucket-top">
                  <span>{b.label}</span>
                  <span className="bucket-pct">{displayFrac == null ? '--' : `${pct}%`}</span>
                </div>

                <div
                  className="progress-track"
                  role="progressbar"
                  aria-label={`${account.name} ${b.label}`}
                  aria-valuenow={pct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className={`progress-fill ${fillClass(displayFrac ?? 0, lowThreshold)}`}
                    style={{ transform: `scaleX(${pct / 100})` }}
                  />
                </div>

                <div className="bucket-meta">
                  <span>
                    <ResetCountdown
                      resetIso={resetIso}
                      isActive={account.is_active}
                      fraction={rawFrac}
                    />
                  </span>

                  {account.is_active && burn?.status === 'burning' && !isElapsedInactive && (
                    <span className={burn.willExhaustBeforeReset ? 'burn-warn' : ''}>
                      -{(burn.ratePerHour * 100).toFixed(1)}%/h · cạn {formatDurationHours(burn.hoursToEmpty)}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </article>
  );
});
