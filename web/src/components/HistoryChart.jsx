import React, { useEffect, useMemo, useState } from 'react';
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { api } from '../api.js';

const RANGES = ['6h', '24h', '7d'];

const SERIES = [
  { key: 'gemini_5h', name: 'Gemini 5h', color: 'var(--chart-1)', burnId: 'gemini-5h' },
  { key: 'gemini_weekly', name: 'Gemini Weekly', color: 'var(--chart-2)', burnId: 'gemini-weekly' },
  { key: 'claude_5h', name: 'Claude/GPT 5h', color: 'var(--chart-3)', burnId: '3p-5h' },
  { key: 'claude_weekly', name: 'Claude/GPT Weekly', color: 'var(--chart-4)', burnId: '3p-weekly' },
];

export const HistoryChart = React.memo(function HistoryChart({ account, latestSnapshotKey }) {
  const [range, setRange] = useState('24h');
  const [history, setHistory] = useState({ points: [], burnRates: {} });
  const [loading, setLoading] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    if (!account) return;
    let cancelled = false;
    setLoading(true);
    setHistoryError('');
    api
      .getHistory(account.id, range)
      .then((data) => {
        if (!cancelled) setHistory(data);
      })
      .catch((err) => {
        if (!cancelled) setHistoryError(err.message || 'Không tải được lịch sử');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [account?.id, range, latestSnapshotKey, retryCount]);

  const chartData = useMemo(
    () =>
      history.points.map((pt) => ({
        time: new Date(pt.polled_at).toLocaleTimeString('vi-VN', {
          hour: '2-digit',
          minute: '2-digit',
          ...(range === '7d' ? { day: '2-digit', month: '2-digit' } : {}),
        }),
        gemini_5h: pt.gemini_5h == null ? null : Math.round(pt.gemini_5h * 100),
        gemini_weekly: pt.gemini_weekly == null ? null : Math.round(pt.gemini_weekly * 100),
        claude_5h: pt.claude_5h == null ? null : Math.round(pt.claude_5h * 100),
        claude_weekly: pt.claude_weekly == null ? null : Math.round(pt.claude_weekly * 100),
      })),
    [history.points, range],
  );

  if (!account) return null;

  return (
    <section className="history-panel" aria-label={`Lịch sử và tốc độ tiêu thụ của ${account.name}`}>
      <div className="history-head">
        <h2>Lịch sử &amp; Tốc độ tiêu thụ — {account.name}</h2>
        <div className="range-tabs" role="tablist" aria-label="Khoảng thời gian biểu đồ">
          {RANGES.map((r) => (
            <button
              key={r}
              type="button"
              role="tab"
              aria-selected={range === r}
              className={range === r ? 'active' : ''}
              onClick={() => setRange(r)}
            >
              {r}
            </button>
          ))}
        </div>
      </div>

      {historyError ? (
        <div className="chart-state" role="alert">
          <div className="error-text error-banner">Không tải được lịch sử: {historyError}</div>
          <button type="button" className="btn btn-sm" onClick={() => setRetryCount((n) => n + 1)}>
            Thử lại
          </button>
        </div>
      ) : loading && chartData.length === 0 ? (
        <div className="chart-state">Đang tải biểu đồ...</div>
      ) : chartData.length === 0 ? (
        <div className="chart-state">Chưa có dữ liệu trong khoảng {range}.</div>
      ) : (
        <div className="chart-container">
          <ResponsiveContainer>
            <LineChart data={chartData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
              <CartesianGrid stroke="var(--chart-grid)" strokeDasharray="3 3" />
              <XAxis dataKey="time" stroke="var(--muted)" fontSize={11} minTickGap={24} />
              <YAxis width={42} domain={[0, 100]} stroke="var(--muted)" fontSize={11} unit="%" />
              <Tooltip
                contentStyle={{
                  background: 'var(--surface)',
                  border: '1px solid var(--border)',
                  borderRadius: 10,
                  color: 'var(--text)',
                }}
                formatter={(v) => `${v}%`}
              />
              <Legend wrapperStyle={{ fontSize: 12 }} />
              {SERIES.map((s) => (
                <Line
                  key={s.key}
                  type="monotone"
                  dataKey={s.key}
                  name={s.name}
                  stroke={s.color}
                  strokeWidth={2}
                  dot={chartData.length <= 24}
                  connectNulls
                />
              ))}
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}

      <div className="burn-grid">
        {SERIES.map((s, idx) => {
          const b = history.burnRates?.[s.burnId] ?? account.burnRates?.[s.burnId];
          return (
            <div key={s.key} className="burn-tile">
              <strong className={`burn-title burn-title-${idx}`}>{s.name}</strong>
              {b?.status === 'burning' ? (
                <div>
                  <div>Tốc độ: {(b.ratePerHour * 100).toFixed(1)}% / giờ</div>
                  <div className={`burn-detail-line ${b.willExhaustBeforeReset ? 'burn-warn' : ''}`}>
                    {b.willExhaustBeforeReset
                      ? `Dự kiến cạn lúc ${new Date(b.estimatedEmptyAt).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })} (trước giờ reset)`
                      : 'Đủ dùng tới giờ reset'}
                  </div>
                </div>
              ) : b?.status === 'reset' ? (
                <div className="burn-idle">Đã qua mốc reset</div>
              ) : (
                <div className="burn-idle">Đang nghỉ (0%/h)</div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
});

export default HistoryChart;
