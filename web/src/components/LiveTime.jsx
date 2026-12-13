import React, { useEffect, useState } from 'react';

function formatAgo(iso, nowMs) {
  if (!iso) return 'chưa có dữ liệu';
  const diffSec = Math.max(0, Math.floor((nowMs - Date.parse(iso)) / 1000));
  if (diffSec < 60) return `${diffSec}s trước`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} phút trước`;
  const hours = Math.floor(mins / 60);
  return `${hours} giờ ${mins % 60} phút trước`;
}

function formatCountdown(targetIso, nowMs) {
  if (!targetIso) return null;
  const diff = Date.parse(targetIso) - nowMs;
  if (diff <= 0) return 'Đã tới giờ reset';

  const totalSec = Math.floor(diff / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;

  if (days > 0) return `${days}d ${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h ${mins}m ${secs}s`;
  return `${mins}m ${secs}s`;
}

export function RelativeAgo({ iso }) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!iso) return undefined;
    const ageMs = Date.now() - Date.parse(iso);
    const intervalMs = ageMs < 60_000 ? 1000 : 15_000;
    const id = setInterval(() => setNowMs(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [iso, nowMs < (iso ? Date.parse(iso) + 60_000 : 0)]);

  const isStale = Boolean(iso && nowMs - Date.parse(iso) > 15 * 60 * 1000);
  return <span className={isStale ? 'sync-stale' : undefined}>Đồng bộ cuối: {formatAgo(iso, nowMs)}</span>;
}

export function ResetCountdown({ resetIso, isActive, fraction }) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  const targetMs = resetIso ? Date.parse(resetIso) : null;
  const isElapsed = Boolean(targetMs !== null && nowMs >= targetMs);
  const within24h = Boolean(targetMs !== null && !isElapsed && targetMs - nowMs < 86_400_000);

  useEffect(() => {
    if (targetMs === null || isElapsed) return undefined;
    const intervalMs = within24h ? 1000 : 30_000;
    const id = setInterval(() => setNowMs(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [targetMs, isElapsed, within24h]);

  if (resetIso === null) {
    return <span className="pill pill-info">Chưa kích hoạt (100%)</span>;
  }

  if (!isActive && fraction != null && fraction < 0.99 && isElapsed) {
    return <span className="pill pill-ok">Đã reset (ước tính 100%)</span>;
  }

  if (isElapsed) {
    return <span className="countdown-text">Đã tới giờ reset</span>;
  }

  return <span className="countdown-text">Reset sau: {formatCountdown(resetIso, nowMs)}</span>;
}
