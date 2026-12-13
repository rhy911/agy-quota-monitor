import React, { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import { api } from './api.js';
import { AccountCard } from './components/AccountCard.jsx';
import { RelativeAgo } from './components/LiveTime.jsx';
import { PendingBanner } from './components/PendingBanner.jsx';
import { SettingsModal } from './components/SettingsModal.jsx';

const HistoryChart = lazy(() => import('./components/HistoryChart.jsx'));

const BUCKET_LABELS = {
  'gemini-5h': 'Gemini 5h',
  'gemini-weekly': 'Gemini Weekly',
  '3p-5h': 'Claude/GPT 5h',
  '3p-weekly': 'Claude/GPT Weekly',
};

const SOURCE_LABELS = {
  auto: 'Tự động phát hiện',
  pending: 'Xác nhận từ Pending',
  manual: 'Kích hoạt thủ công',
};

export function App() {
  const [state, setState] = useState(null);
  const [selectedId, setSelectedId] = useState(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [undoingId, setUndoingId] = useState(null);
  const [error, setError] = useState('');

  const loadState = useCallback(async () => {
    try {
      const data = await api.getState();
      setState(data);
      setError('');
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => {
    let receivedInitial = false;
    const es = new EventSource('/api/events');
    es.addEventListener('state', (ev) => {
      try {
        const next = JSON.parse(ev.data);
        receivedInitial = true;
        setState(next);
        setSseConnected(true);
        setError('');
      } catch {
        // ignore malformed event
      }
    });
    es.onopen = () => setSseConnected(true);
    es.onerror = () => setSseConnected(false);

    // Fallback fetch only if SSE doesn't deliver initial state promptly
    const fallbackTimer = setTimeout(() => {
      if (!receivedInitial) loadState();
    }, 1500);

    return () => {
      clearTimeout(fallbackTimer);
      es.close();
    };
  }, [loadState]);

  const accounts = state?.accounts ?? [];
  const devices = state?.devices ?? [];
  const selectedAccount =
    accounts.find((a) => a.id === selectedId) ?? accounts.find((a) => a.is_active) ?? accounts[0] ?? null;

  const handleSetActive = useCallback(
    async (accountId) => {
      try {
        await api.updateAccount(accountId, { setActive: true });
        setSelectedId(accountId);
        await loadState();
      } catch (err) {
        setError(err.message);
      }
    },
    [loadState],
  );

  async function handleDeviceSwitch(deviceId, nextValue) {
    try {
      await api.updateDevice(deviceId, { activeAccountId: nextValue ? Number(nextValue) : null });
      if (nextValue) setSelectedId(Number(nextValue));
      await loadState();
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleUndoBonus(eventId) {
    setUndoingId(eventId);
    setError('');
    try {
      await api.undoBonusReset(eventId);
      await loadState();
    } catch (err) {
      setError(err.message);
    } finally {
      setUndoingId(null);
    }
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <h1>Antigravity Quota Pool</h1>
          <div className="status-row">
            <span>
              <span className={`dot ${sseConnected ? 'live' : 'warn'}`} aria-hidden="true" />
              {sseConnected ? 'Kết nối trực tiếp' : 'Đang kết nối lại...'}
            </span>
            <span aria-hidden="true">·</span>
            <RelativeAgo iso={state?.lastIngestAt} />
          </div>
        </div>

        <div className="topbar-actions">
          <button type="button" className="btn" onClick={loadState}>
            Làm mới
          </button>
          <button type="button" className="btn btn-primary" onClick={() => setSettingsOpen(true)}>
            Cài đặt &amp; Tài khoản
          </button>
        </div>
      </header>

      <main className="main-content">
        {error && (
          <div className="error-text error-banner" role="alert">
            Lỗi tải dữ liệu: {error}
          </div>
        )}

        <PendingBanner pending={state?.pending} accounts={accounts} onResolved={loadState} />

        {state?.recentBonusResets?.length > 0 && (
          <section className="banner-bonus" aria-label="Đợt quà tặng reset gần đây">
            <h2>Đợt Quà tặng Reset gần đây ({state.recentBonusResets.length})</h2>
            {state.recentBonusResets.map((ev) => (
              <div key={ev.id} className="bonus-row">
                <div className="bonus-meta">
                  <strong>{ev.buckets.map((b) => BUCKET_LABELS[b] ?? b).join(', ')}</strong>
                  <span className="hint-text">
                    {SOURCE_LABELS[ev.source] ?? ev.source} · {new Date(ev.triggered_at).toLocaleString('vi-VN')}
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={undoingId === ev.id}
                  onClick={() => handleUndoBonus(ev.id)}
                >
                  {undoingId === ev.id ? 'Đang hoàn tác...' : 'Hoàn tác'}
                </button>
              </div>
            ))}
          </section>
        )}

        {devices.length > 0 && accounts.length > 0 && (
          <section className="devices-bar" aria-label="Thiết bị đang đồng bộ">
            {devices.map((dev) => (
              <div key={dev.id} className="device-chip">
                <div className="device-info">
                  <strong>{dev.name}</strong>
                  <RelativeAgo iso={dev.last_seen_at} />
                </div>
                <select
                  className="select device-select"
                  aria-label={`Tài khoản đang dùng trên ${dev.name}`}
                  value={dev.active_account_id ? String(dev.active_account_id) : ''}
                  onChange={(e) => handleDeviceSwitch(dev.id, e.target.value)}
                >
                  {!dev.active_account_id && <option value="">(Chưa gắn tài khoản)</option>}
                  {accounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {acc.name}
                    </option>
                  ))}
                </select>
              </div>
            ))}
          </section>
        )}

        {accounts.length === 0 ? (
          <div className="empty-state">
            <p className="empty-title">Chưa có dữ liệu quota nào trong Pool</p>
            <p className="empty-desc">
              Chạy <code>agent\push-now.bat</code> trên máy Windows (hoặc thêm tài khoản trong Cài đặt) để bắt đầu.
            </p>
          </div>
        ) : (
          <>
            <h2 className="sr-only">Danh sách tài khoản</h2>
            <div className="cards-grid">
              {accounts.map((acc) => (
                <AccountCard
                  key={acc.id}
                  account={acc}
                  selected={selectedAccount?.id === acc.id}
                  lowThreshold={state?.settings?.lowQuotaThreshold ?? 0.15}
                  deviceCount={devices.length}
                  onSelect={setSelectedId}
                  onSetActive={handleSetActive}
                />
              ))}
            </div>

            <Suspense fallback={<section className="history-panel chart-state">Đang tải biểu đồ lịch sử...</section>}>
              <HistoryChart
                account={selectedAccount}
                latestSnapshotKey={selectedAccount?.latestSnapshot?.id ?? null}
              />
            </Suspense>
          </>
        )}
      </main>

      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        accounts={accounts}
        devices={devices}
        settings={state?.settings}
        onChanged={loadState}
      />
    </div>
  );
}
