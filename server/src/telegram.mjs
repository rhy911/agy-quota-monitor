import { setTimeout as delay } from 'node:timers/promises';
import { BUCKETS, BUCKET_BY_ID, resolveBonusBucketIds } from './usage-parser.mjs';

function formatBucketNames(bucketIds = []) {
  return bucketIds.map((id) => BUCKET_BY_ID.get(id)?.label ?? id).join(', ');
}

function pct(fraction) {
  return fraction == null ? '--' : `${Math.round(fraction * 100)}%`;
}

function formatVnTime(iso) {
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: process.env.TZ_DISPLAY || 'Asia/Ho_Chi_Minh',
    hour: '2-digit',
    minute: '2-digit',
    day: '2-digit',
    month: '2-digit',
  }).format(new Date(iso));
}

function formatCountdown(targetIso, nowMs) {
  const diff = Date.parse(targetIso) - nowMs;
  if (diff <= 0) return 'Đã qua giờ reset';
  const totalMins = Math.floor(diff / 60_000);
  const days = Math.floor(totalMins / 1440);
  const hours = Math.floor((totalMins % 1440) / 60);
  const mins = totalMins % 60;
  if (days > 0) return `${days}d ${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function formatAgo(iso, nowMs) {
  if (!iso) return 'chưa có dữ liệu';
  const diffSec = Math.max(0, Math.floor((nowMs - Date.parse(iso)) / 1000));
  if (diffSec < 60) return `${diffSec}s trước`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} phút trước`;
  const hours = Math.floor(mins / 60);
  return `${hours}h ${mins % 60}m trước`;
}

function mainKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '🔄 Làm mới', callback_data: 'cmd:status' },
        { text: '⏰ Lịch reset', callback_data: 'cmd:reset' },
      ],
      [
        { text: '🔔 Thông báo', callback_data: 'cmd:alerts' },
        { text: '⚠️ Chờ duyệt', callback_data: 'cmd:pending' },
      ],
    ],
  };
}

function alertsKeyboard(enabled, scope) {
  return {
    inline_keyboard: [
      [{ text: enabled ? '🔕 Tắt thông báo tự động' : '🔔 Bật thông báo tự động', callback_data: 'al:toggle' }],
      [
        {
          text: scope === 'all' ? '🔁 Đổi: Chỉ báo Inactive' : '🔁 Đổi: Báo tất cả (Active + Inactive)',
          callback_data: 'al:scope',
        },
      ],
      [
        { text: '📊 Usage', callback_data: 'cmd:status' },
        { text: '⏰ Lịch reset', callback_data: 'cmd:reset' },
      ],
    ],
  };
}

function pendingKeyboard(pendingId, accounts = [], bonusBuckets = [], canConfirmActive = true) {
  const rows = [];
  if (Array.isArray(bonusBuckets) && bonusBuckets.length > 0) {
    rows.push([{ text: '🎁 Quà Reset (áp dụng cả Pool)', callback_data: `pb:${pendingId}` }]);
  }
  const targets = accounts.slice(0, 8);
  for (let i = 0; i < targets.length; i += 2) {
    rows.push(
      targets.slice(i, i + 2).map((acc) => ({
        text: `✅ Gán → ${acc.name.slice(0, 18)}`,
        callback_data: `pa:${pendingId}:${acc.id}`,
      })),
    );
  }
  const bottomRow = [];
  if (canConfirmActive) {
    bottomRow.push({ text: '📌 Giữ Active', callback_data: `pc:${pendingId}` });
  }
  bottomRow.push({ text: '🗑️ Bỏ qua', callback_data: `pd:${pendingId}` });
  rows.push(bottomRow);
  return { inline_keyboard: rows };
}

function bonusUndoKeyboard(eventId) {
  return {
    inline_keyboard: [
      [{ text: '↩️ Hoàn tác (tôi vừa đổi acc)', callback_data: `bu:${eventId}` }],
      [
        { text: '📊 Usage', callback_data: 'cmd:status' },
        { text: '⏰ Lịch reset', callback_data: 'cmd:reset' },
      ],
    ],
  };
}

function bonusPresetKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '🎁 Tất cả 4 bucket', callback_data: 'br:all' }],
      [
        { text: 'Gemini (5h + Weekly)', callback_data: 'br:gemini' },
        { text: 'Claude/GPT (5h + Weekly)', callback_data: 'br:claude' },
      ],
      [
        { text: 'Chỉ 5h', callback_data: 'br:5h' },
        { text: 'Chỉ Weekly', callback_data: 'br:weekly' },
      ],
    ],
  };
}

function isAlertsEnabled(db) {
  return db.getSetting('alerts_enabled', 'true') !== 'false';
}

function getResetAlertScope(db) {
  return db.getSetting('reset_alert_scope', 'all') === 'inactive' ? 'inactive' : 'all';
}

function renderStatus(state, nowMs, filter = '') {
  const query = filter.trim().toLowerCase();
  const accounts = query
    ? state.accounts.filter((a) => a.name.toLowerCase().includes(query))
    : state.accounts;

  if (state.accounts.length === 0) {
    return '📭 Pool chưa có tài khoản nào. Chạy push-now.bat trên Windows để đồng bộ lần đầu.';
  }
  if (accounts.length === 0) {
    return `Không tìm thấy tài khoản nào khớp "${filter}".`;
  }

  const lines = [`📊 TÌNH TRẠNG QUOTA (${formatVnTime(new Date(nowMs).toISOString())})`];
  lines.push(`Đồng bộ cuối: ${formatAgo(state.lastIngestAt, nowMs)}`);

  if (state.devices?.length > 1) {
    const devSummary = state.devices
      .map((d) => `${d.name}${d.active_account_name ? `→${d.active_account_name}` : ''} (${formatAgo(d.last_seen_at, nowMs)})`)
      .join(', ');
    lines.push(`🖥️ Thiết bị: ${devSummary}`);
  }

  if (state.pending.length > 0) {
    lines.push(`⚠️ Đang có ${state.pending.length} snapshot nghi đổi account chờ duyệt (/pending).`);
  }

  for (const acc of accounts) {
    const icon = acc.is_active ? '🟢' : '⚪';
    const tag = acc.activeDevices?.length
      ? ` [${acc.activeDevices.map((d) => d.name).join(', ')}]`
      : acc.is_active
        ? ' [ACTIVE]'
        : '';
    const note = acc.note ? ` (${acc.note})` : '';
    lines.push('', `${icon} ${acc.name}${tag}${note}`);

    const snap = acc.latestSnapshot;
    if (!snap) {
      lines.push('  Chưa có dữ liệu snapshot');
      continue;
    }

    for (const b of BUCKETS) {
      const rawFrac = snap[b.fractionKey];
      const resetTime = snap[b.resetKey];
      const elapsed = Boolean(acc.resetElapsed?.[b.id]);
      const displayFrac = elapsed ? 1 : rawFrac;

      let detail;
      if (resetTime === null) {
        detail = 'chưa kích hoạt';
      } else if (elapsed) {
        detail = 'đã reset (ước tính 100%)';
      } else if (nowMs >= Date.parse(resetTime)) {
        detail = 'đã tới mốc reset';
      } else {
        detail = `reset ${formatVnTime(resetTime)} (còn ${formatCountdown(resetTime, nowMs)})`;
      }

      const burn = acc.burnRates?.[b.id];
      const burnText =
        burn?.status === 'burning' && !elapsed ? ` · -${(burn.ratePerHour * 100).toFixed(1)}%/h` : '';
      lines.push(`  • ${b.label}: ${pct(displayFrac)} — ${detail}${burnText}`);
    }
  }

  return lines.join('\n');
}

function renderResetSchedule(state, nowMs) {
  if (state.accounts.length === 0) {
    return '📭 Pool chưa có tài khoản nào.';
  }

  const upcoming = [];
  let untouchedCount = 0;

  for (const acc of state.accounts) {
    const snap = acc.latestSnapshot;
    if (!snap) continue;
    for (const b of BUCKETS) {
      const resetTime = snap[b.resetKey];
      if (!resetTime) {
        untouchedCount += 1;
        continue;
      }
      upcoming.push({
        accountName: acc.name,
        isActive: acc.is_active,
        label: b.label,
        frac: snap[b.fractionKey],
        resetTime,
        resetMs: Date.parse(resetTime),
      });
    }
  }

  upcoming.sort((a, b) => a.resetMs - b.resetMs);

  const lines = ['⏰ LỊCH RESET QUOTA'];
  if (upcoming.length === 0) {
    lines.push('Tất cả bucket đang ở trạng thái 100% chưa kích hoạt chu kỳ.');
    return lines.join('\n');
  }

  for (const item of upcoming) {
    const icon = item.isActive ? '🟢' : '⚪';
    const elapsed = nowMs >= item.resetMs;
    const status = elapsed
      ? 'Đã qua mốc reset (ước tính 100%)'
      : `${formatVnTime(item.resetTime)} (còn ${formatCountdown(item.resetTime, nowMs)})`;
    lines.push(`${icon} ${item.accountName} — ${item.label} (${pct(item.frac)}): ${status}`);
  }

  if (untouchedCount > 0) {
    lines.push('', `ℹ️ Còn ${untouchedCount} bucket đang 100% chưa kích hoạt.`);
  }

  return lines.join('\n');
}

function renderAlerts(db, state) {
  const enabled = isAlertsEnabled(db);
  const scope = getResetAlertScope(db);
  const thresholdPct = Math.round((state.settings?.lowQuotaThreshold ?? 0.15) * 100);
  const scopeLabel =
    scope === 'all' ? 'Tất cả tài khoản (Active + Inactive)' : 'Chỉ tài khoản không active (Inactive)';

  return [
    '🔔 CÀI ĐẶT THÔNG BÁO TELEGRAM',
    `• Trạng thái: ${enabled ? 'ĐANG BẬT' : 'ĐANG TẮT'}`,
    `• Báo khi reset xong: ${scopeLabel}`,
    '• Điều kiện báo reset 5h: khi trước reset < 90%',
    `• Ngưỡng báo quota thấp: ${thresholdPct}%`,
    '',
    'Mẹo: dùng /alerts on | off | all | inactive hoặc bấm nút bên dưới.',
  ].join('\n');
}

function canConfirmPending(item, accounts) {
  return Boolean(item?.device_id ? item.device_active_account_id : accounts.some((a) => a.is_active));
}

function resetKeySlot(resetTime) {
  return Math.round(Date.parse(resetTime) / 600_000);
}

function renderPending(state, dashboardUrl) {
  if (!state.pending || state.pending.length === 0) {
    return {
      text: '✅ Không có snapshot nghi đổi account nào đang chờ duyệt.',
      reply_markup: mainKeyboard(),
    };
  }

  const item = state.pending[0];
  const p = item.payload;
  const lines = [
    `⚠️ SNAPSHOT CHỜ DUYỆT (${state.pending.length})`,
    ...(item.device_name ? [`🖥️ Thiết bị: ${item.device_name}`] : []),
    `Lý do: ${item.reason}`,
    `Nhận lúc: ${formatVnTime(item.polled_at)}`,
    `• Gemini 5h: ${pct(p.gemini_5h)} | Weekly: ${pct(p.gemini_weekly)}`,
    `• Claude/GPT 5h: ${pct(p.claude_5h)} | Weekly: ${pct(p.claude_weekly)}`,
  ];
  if (dashboardUrl) lines.push(`Dashboard: ${dashboardUrl}`);

  return {
    text: lines.join('\n'),
    reply_markup: pendingKeyboard(
      item.id,
      state.accounts,
      item.bonus_buckets,
      canConfirmPending(item, state.accounts),
    ),
  };
}

function renderHelp() {
  return [
    '🤖 LỆNH BOT QUOTA MONITOR',
    '/status (hoặc /usage [tên]) — Xem % quota & tốc độ đốt hiện tại',
    '/reset — Xem ngày giờ & đếm ngược reset của mọi tài khoản',
    '/bonusreset [all|gemini|claude|5h|weekly] — Áp dụng quà tặng reset cho cả pool',
    '/alerts [on|off|all|inactive] — Bật/tắt & chọn phạm vi báo reset',
    '/pending — Xem và xử lý snapshot nghi đổi account',
    '/help — Hiển thị hướng dẫn này',
  ].join('\n');
}

function formatErr(err) {
  const cause = err?.cause;
  if (!cause) return err?.message || String(err);
  const detail = cause.code || cause.errors?.[0]?.code || cause.message || String(cause);
  return `${err.message} (${detail})`;
}

/**
 * Zero-dependency Telegram Bot API client with deduplicated alerts,
 * interactive slash commands, and inline quick-action buttons via Long Polling.
 */
export function createTelegramNotifier({ botToken = '', chatId = '', dashboardUrl = '', fetchImpl = fetch } = {}) {
  function isConfigured() {
    return Boolean(botToken && chatId);
  }

  async function callApi(method, payload, timeoutMs = 15_000, signal = undefined) {
    if (!isConfigured()) {
      throw new Error('TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is not configured');
    }

    const url = `https://api.telegram.org/bot${botToken}/${method}`;
    const maxAttempts = method === 'getUpdates' ? 1 : 2;
    let res;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: combinedSignal,
        });
        break;
      } catch (err) {
        if (attempt >= maxAttempts || signal?.aborted) throw err;
        await delay(500, null, { signal }).catch(() => {});
      }
    }

    const bodyText = await res.text().catch(() => '');
    let data = null;
    try {
      data = bodyText ? JSON.parse(bodyText) : null;
    } catch {
      // non-JSON response handled below
    }

    if (!res.ok || data?.ok === false) {
      throw new Error(`Telegram API ${method} ${res.status}: ${data?.description || bodyText}`);
    }
    return data?.result ?? data;
  }

  async function sendRaw(text, extra = {}) {
    return callApi('sendMessage', {
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
      ...extra,
    });
  }

  async function editMessage(messageId, text, replyMarkup) {
    try {
      await callApi('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text,
        disable_web_page_preview: true,
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
    } catch (err) {
      if (!String(err?.message ?? '').includes('message is not modified')) {
        throw err;
      }
    }
  }

  async function answerCallback(callbackQueryId, text = '') {
    try {
      await callApi('answerCallbackQuery', {
        callback_query_id: callbackQueryId,
        ...(text ? { text } : {}),
      });
    } catch {
      // ignore expired callback query errors
    }
  }

  async function sendOnce(db, alertKey, text, extra = {}) {
    if (!isConfigured()) {
      return { sent: false, skipped: 'unconfigured' };
    }
    if (!db.claimAlertSent(alertKey)) {
      return { sent: false, skipped: 'duplicate' };
    }

    try {
      await sendRaw(text, extra);
      return { sent: true };
    } catch (err) {
      db.deleteAlertSent(alertKey);
      throw err;
    }
  }

  function isAccountActive(devices, account) {
    return devices.length > 0 ? devices.some((d) => d.active_account_id === account.id) : account.is_active === 1;
  }

  function resetThresholdForBucket(bucket) {
    return bucket.id.endsWith('-5h') ? 0.9 : 0.99;
  }

  async function sendResetAlert(db, account, bucket, resetTime, prevFrac, devices) {
    const alertKey = `reset:${account.id}:${bucket.id}:${resetKeySlot(resetTime)}`;
    const devNames = devices.filter((d) => d.active_account_id === account.id).map((d) => d.name);
    const activeTag =
      devNames.length > 0 ? ` (${devNames.join(', ')})` : isAccountActive(devices, account) ? ' (đang dùng)' : '';
    const prevText = prevFrac != null ? ` (trước đó ${pct(prevFrac)})` : '';
    const linkLine = dashboardUrl ? `\nDashboard: ${dashboardUrl}` : '';
    const text = `✅ [Đã Reset Quota] ${account.name}${activeTag} — ${bucket.label}${prevText} đã qua mốc reset (${formatVnTime(resetTime)}), sẵn sàng sử dụng.${linkLine}`;
    return sendOnce(db, alertKey, text, { reply_markup: mainKeyboard() });
  }

  async function registerCommands() {
    if (!isConfigured()) return;
    await callApi('setMyCommands', {
      commands: [
        { command: 'status', description: 'Xem tình trạng quota hiện tại' },
        { command: 'reset', description: 'Xem ngày giờ reset của tất cả tài khoản' },
        { command: 'bonusreset', description: 'Đánh dấu quà tặng reset cho cả pool' },
        { command: 'alerts', description: 'Bật/tắt thông báo & phạm vi báo reset' },
        { command: 'pending', description: 'Xem snapshot nghi đổi account chờ duyệt' },
        { command: 'help', description: 'Xem danh sách lệnh' },
      ],
    });
  }

  async function handleUpdate(
    update,
    { db, buildState, resolvePending, applyBonusReset, undoBonusReset, nowFn = () => Date.now() },
  ) {
    if (!isConfigured()) return { handled: false, reason: 'unconfigured' };

    const msg = update?.message;
    const cb = update?.callback_query;
    const incomingChatId = msg?.chat?.id ?? cb?.message?.chat?.id;
    if (incomingChatId == null || String(incomingChatId) !== String(chatId)) {
      return { handled: false, reason: 'unauthorized' };
    }

    const nowMs = nowFn();

    async function runBonusPreset(preset) {
      const bucketIds = resolveBonusBucketIds({ preset });
      const br = await applyBonusReset({ bucketIds, source: 'manual', skipTelegramNotify: true });
      const namesText = br.affectedAccounts.length ? br.affectedAccounts.join(', ') : 'không có tài khoản nào cần reset';
      return {
        text: `🎁 Đã kích hoạt Quà Reset (${formatBucketNames(bucketIds)}) cho: ${namesText}.`,
        replyMarkup: bonusUndoKeyboard(br.event.id),
      };
    }

    if (cb) {
      const data = String(cb.data ?? '');
      const messageId = cb.message?.message_id;

      async function reply(text, markup, toast = '') {
        await editMessage(messageId, text, markup);
        await answerCallback(cb.id, toast);
        return { handled: true, type: 'callback', data };
      }

      async function notFound(toast) {
        await answerCallback(cb.id, toast);
        return { handled: true, type: 'callback', data, notFound: true };
      }

      try {
        if (data === 'cmd:status') {
          return await reply(renderStatus(buildState(), nowMs), mainKeyboard(), 'Đã cập nhật');
        }

        if (data === 'cmd:reset') {
          return await reply(renderResetSchedule(buildState(), nowMs), mainKeyboard(), 'Đã tải lịch reset');
        }

        if (data === 'cmd:alerts') {
          const state = buildState();
          return await reply(renderAlerts(db, state), alertsKeyboard(isAlertsEnabled(db), getResetAlertScope(db)));
        }

        if (data === 'cmd:pending') {
          const view = renderPending(buildState(), dashboardUrl);
          return await reply(view.text, view.reply_markup);
        }

        const bonusPendingMatch = data.match(/^pb:(\d+)$/);
        if (bonusPendingMatch) {
          const pendingId = Number(bonusPendingMatch[1]);
          const res = await resolvePending(pendingId, { action: 'bonus_reset', skipTelegramNotify: true });
          if (res.notFound) return notFound('Snapshot này đã được xử lý trước đó.');
          const namesText = res.affectedAccounts?.length ? res.affectedAccounts.join(', ') : 'Pool';
          return await reply(
            `🎁 Đã áp dụng Quà Reset (${formatBucketNames(res.buckets)}) cho: ${namesText}.`,
            bonusUndoKeyboard(res.eventId),
            'Đã reset cả pool',
          );
        }

        const undoMatch = data.match(/^bu:(\d+)$/);
        if (undoMatch) {
          const eventId = Number(undoMatch[1]);
          const res = await undoBonusReset(eventId);
          if (res.notFound) return notFound('Đợt reset này đã được hoàn tác trước đó.');
          if (res.pendingId) {
            const state = buildState();
            const recreated = db.getPendingById(res.pendingId);
            const devSuffix = recreated?.device_name ? ` trên ${recreated.device_name}` : '';
            return await reply(
              `↩️ Đã hoàn tác Quà Reset #${eventId} (${res.restoredCount} snapshot).\nSnapshot gốc${devSuffix} đã chuyển về Chờ duyệt — chọn đúng tài khoản bên dưới:`,
              pendingKeyboard(res.pendingId, state.accounts, [], canConfirmPending(recreated, state.accounts)),
              'Đã hoàn tác',
            );
          }
          return await reply(
            `↩️ Đã hoàn tác Quà Reset #${eventId} (khôi phục ${res.restoredCount} snapshot).`,
            mainKeyboard(),
            'Đã hoàn tác',
          );
        }

        const presetMatch = data.match(/^br:([a-z0-9]+)$/);
        if (presetMatch) {
          const out = await runBonusPreset(presetMatch[1]);
          return await reply(out.text, out.replyMarkup, 'Đã áp dụng');
        }

        if (data === 'al:toggle') {
          const next = !isAlertsEnabled(db);
          db.setSetting('alerts_enabled', String(next));
          return await reply(
            renderAlerts(db, buildState()),
            alertsKeyboard(next, getResetAlertScope(db)),
            next ? 'Đã bật thông báo' : 'Đã tắt thông báo',
          );
        }

        if (data === 'al:scope') {
          const nextScope = getResetAlertScope(db) === 'all' ? 'inactive' : 'all';
          db.setSetting('reset_alert_scope', nextScope);
          return await reply(
            renderAlerts(db, buildState()),
            alertsKeyboard(isAlertsEnabled(db), nextScope),
            nextScope === 'all' ? 'Báo tất cả tài khoản' : 'Chỉ báo tài khoản inactive',
          );
        }

        const assignMatch = data.match(/^pa:(\d+):(\d+)$/);
        if (assignMatch) {
          const pendingId = Number(assignMatch[1]);
          const accountId = Number(assignMatch[2]);
          const res = await resolvePending(pendingId, { action: 'assign', accountId });
          if (res.notFound) return notFound('Snapshot hoặc tài khoản không còn tồn tại.');
          const devSuffix = res.deviceName ? ` trên ${res.deviceName}` : '';
          return await reply(
            `✅ Đã gán snapshot #${pendingId} cho "${res.accountName}" và đặt làm tài khoản đang dùng${devSuffix}.`,
            mainKeyboard(),
            `Đã gán cho ${res.accountName}`,
          );
        }

        const confirmMatch = data.match(/^pc:(\d+)$/);
        if (confirmMatch) {
          const pendingId = Number(confirmMatch[1]);
          const res = await resolvePending(pendingId, { action: 'confirm_active' });
          if (res.notFound) return notFound('Snapshot đã được xử lý trước đó.');
          const devSuffix = res.deviceName ? ` (${res.deviceName})` : '';
          return await reply(
            `📌 Đã lưu snapshot #${pendingId} vào tài khoản đang dùng "${res.accountName}"${devSuffix}.`,
            mainKeyboard(),
            'Đã xác nhận',
          );
        }

        const discardMatch = data.match(/^pd:(\d+)$/);
        if (discardMatch) {
          const pendingId = Number(discardMatch[1]);
          const res = await resolvePending(pendingId, { action: 'discard' });
          if (res.notFound) return notFound('Snapshot đã được xử lý trước đó.');
          return await reply(`🗑️ Đã bỏ qua snapshot #${pendingId}.`, mainKeyboard(), 'Đã bỏ qua');
        }

        await answerCallback(cb.id);
        return { handled: false, reason: 'unknown_callback' };
      } catch (err) {
        await answerCallback(cb.id, (err?.message || 'Lỗi xử lý').slice(0, 180));
        return { handled: true, type: 'callback', data, error: err?.message || String(err) };
      }
    }

    const rawText = typeof msg?.text === 'string' ? msg.text.trim() : '';
    if (!rawText) return { handled: false, reason: 'empty' };

    const parts = rawText.split(/\s+/);
    const cmd = parts[0].split('@')[0].toLowerCase();
    const arg = parts.slice(1).join(' ').trim();

    if (cmd === '/start' || cmd === '/help') {
      await sendRaw(renderHelp(), { reply_markup: mainKeyboard() });
      return { handled: true, command: cmd };
    }

    if (cmd === '/status' || cmd === '/usage') {
      await sendRaw(renderStatus(buildState(), nowMs, arg), { reply_markup: mainKeyboard() });
      return { handled: true, command: cmd };
    }

    if (cmd === '/reset') {
      await sendRaw(renderResetSchedule(buildState(), nowMs), { reply_markup: mainKeyboard() });
      return { handled: true, command: cmd };
    }

    if (cmd === '/pending') {
      const view = renderPending(buildState(), dashboardUrl);
      await sendRaw(view.text, { reply_markup: view.reply_markup });
      return { handled: true, command: cmd };
    }

    if (cmd === '/bonusreset') {
      if (!arg) {
        await sendRaw('🎁 Chọn nhóm bucket để đánh dấu Quà Reset cho cả pool:', {
          reply_markup: bonusPresetKeyboard(),
        });
        return { handled: true, command: cmd };
      }
      try {
        const out = await runBonusPreset(arg);
        await sendRaw(out.text, { reply_markup: out.replyMarkup });
      } catch {
        await sendRaw('Preset không hợp lệ. Chọn nút bên dưới hoặc dùng: /bonusreset all|gemini|claude|5h|weekly', {
          reply_markup: bonusPresetKeyboard(),
        });
      }
      return { handled: true, command: cmd };
    }

    if (cmd === '/alerts') {
      const lower = arg.toLowerCase();
      if (lower === 'on') db.setSetting('alerts_enabled', 'true');
      else if (lower === 'off') db.setSetting('alerts_enabled', 'false');
      else if (lower === 'all' || lower === 'reset all') db.setSetting('reset_alert_scope', 'all');
      else if (lower === 'inactive' || lower === 'reset inactive') db.setSetting('reset_alert_scope', 'inactive');

      const state = buildState();
      await sendRaw(renderAlerts(db, state), {
        reply_markup: alertsKeyboard(isAlertsEnabled(db), getResetAlertScope(db)),
      });
      return { handled: true, command: cmd };
    }

    await sendRaw(`Không nhận diện được lệnh "${parts[0]}".\n\n${renderHelp()}`, {
      reply_markup: mainKeyboard(),
    });
    return { handled: true, command: 'unknown' };
  }

  return {
    isConfigured,
    handleUpdate,

    async sendTest() {
      const linkLine = dashboardUrl ? `\nDashboard: ${dashboardUrl}` : '';
      await sendRaw(`✅ Antigravity Quota Monitor: Kết nối Telegram hoạt động bình thường.${linkLine}`, {
        reply_markup: mainKeyboard(),
      });
    },

    async checkLowQuota(db, account, snapshot, threshold) {
      if (!isAlertsEnabled(db)) return [];
      const results = [];
      for (const bucket of BUCKETS) {
        const frac = snapshot[bucket.fractionKey];
        const resetTime = snapshot[bucket.resetKey];
        if (frac == null || resetTime == null || frac >= threshold) continue;

        const alertKey = `low:${account.id}:${bucket.id}:${resetKeySlot(resetTime)}`;
        const linkLine = dashboardUrl ? `\nDashboard: ${dashboardUrl}` : '';
        const text = `⚠️ [Quota thấp] ${account.name} — ${bucket.label}: còn ${pct(frac)} (reset lúc ${formatVnTime(resetTime)}).${linkLine}`;
        results.push(await sendOnce(db, alertKey, text, { reply_markup: mainKeyboard() }));
      }
      return results;
    },

    async notifyAnomaly(
      db,
      {
        pendingId,
        activeAccountName,
        reasons,
        accounts = [],
        bonusBuckets = [],
        deviceName = null,
        canConfirmActive = true,
      },
    ) {
      if (!isAlertsEnabled(db)) return { sent: false, skipped: 'disabled' };
      const alertKey = `anomaly:${pendingId}`;
      const linkLine = dashboardUrl ? `\nHoặc mở Dashboard: ${dashboardUrl}` : '';
      const devPrefix = deviceName ? `[${deviceName}] ` : '';
      const hasBonus = Array.isArray(bonusBuckets) && bonusBuckets.length > 0;
      const header = hasBonus
        ? `🎁⚠️ ${devPrefix}[Quà Reset hay Đổi tài khoản?] Tài khoản "${activeAccountName}" nhảy về 100% trước hạn:`
        : `⚠️ ${devPrefix}[Nghi đổi tài khoản?] Tài khoản "${activeAccountName}" có biến động bất thường:`;
      const actionHint = hasBonus
        ? '\n\nNếu Google vừa tặng reset hãy bấm "Quà Reset", hoặc chọn tài khoản vừa đổi bên dưới:'
        : '\n\nChọn tài khoản để gán ngay bên dưới:';
      const text = `${header}\n- ${reasons.join('\n- ')}${actionHint}${linkLine}`;
      return sendOnce(db, alertKey, text, {
        reply_markup: pendingKeyboard(pendingId, accounts, bonusBuckets, canConfirmActive),
      });
    },

    async notifyBonusReset(db, event, affectedNames = []) {
      if (!isAlertsEnabled(db)) return { sent: false, skipped: 'disabled' };
      const alertKey = `bonus:${event.id}`;
      const sourceLabel =
        { auto: 'Tự động phát hiện', pending: 'Xác nhận từ Pending', manual: 'Kích hoạt thủ công' }[event.source] ??
        event.source;
      const bucketText = formatBucketNames(event.buckets);
      const accText = affectedNames.length ? affectedNames.join(', ') : 'không có tài khoản nào cần cập nhật';
      const linkLine = dashboardUrl ? `\nDashboard: ${dashboardUrl}` : '';
      const text = `🎁 [Quà Reset toàn Pool — ${sourceLabel}]\n• Bucket đã reset 100%: ${bucketText}\n• Tài khoản cập nhật: ${accText}\n\nNếu thực chất bạn vừa đổi sang một tài khoản mới, bấm Hoàn tác bên dưới:${linkLine}`;
      return sendOnce(db, alertKey, text, { reply_markup: bonusUndoKeyboard(event.id) });
    },

    async checkResetReady(db, nowMs = Date.now()) {
      if (!isAlertsEnabled(db)) return [];
      const scope = getResetAlertScope(db);
      const devices = db.listDevices();
      const accounts = db.listAccounts();
      const fired = [];

      for (const account of accounts) {
        if (scope === 'inactive' && isAccountActive(devices, account)) continue;
        const latest = db.getLatestSnapshot(account.id);
        if (!latest) continue;

        for (const bucket of BUCKETS) {
          const frac = latest[bucket.fractionKey];
          const resetTime = latest[bucket.resetKey];
          const maxFrac = resetThresholdForBucket(bucket);
          if (frac == null || resetTime == null || frac >= maxFrac) continue;
          if (nowMs < Date.parse(resetTime)) continue;

          const res = await sendResetAlert(db, account, bucket, resetTime, frac, devices);
          if (res.sent) {
            fired.push({ accountId: account.id, bucketId: bucket.id });
          }
        }
      }

      return fired;
    },

    async checkNaturalResetOnIngest(db, account, prevSnapshot, nextSnapshot, nowMs = Date.now()) {
      if (!prevSnapshot || !isAlertsEnabled(db)) return [];
      const devices = db.listDevices();
      if (getResetAlertScope(db) === 'inactive' && isAccountActive(devices, account)) return [];

      const fired = [];
      for (const bucket of BUCKETS) {
        const prevFrac = prevSnapshot[bucket.fractionKey];
        const prevReset = prevSnapshot[bucket.resetKey];
        const nextFrac = nextSnapshot[bucket.fractionKey];
        const nextReset = nextSnapshot[bucket.resetKey];
        const maxFrac = resetThresholdForBucket(bucket);

        if (prevFrac == null || prevReset == null || prevFrac >= maxFrac) continue;
        if (nowMs < Date.parse(prevReset) - 2 * 60 * 1000) continue;

        const resetShifted = nextReset === null || Math.abs(Date.parse(nextReset) - Date.parse(prevReset)) > 2 * 60 * 1000;
        const resetOccurred = (nextFrac != null && nextFrac >= 0.99) || resetShifted;
        if (!resetOccurred) continue;

        const res = await sendResetAlert(db, account, bucket, prevReset, prevFrac, devices);
        if (res.sent) {
          fired.push({ accountId: account.id, bucketId: bucket.id });
        }
      }

      return fired;
    },

    startPolling(ctx) {
      if (!isConfigured()) return { stop() {} };
      const controller = new AbortController();
      let offset = 0;

      (async () => {
        try {
          await registerCommands();
        } catch (err) {
          console.error('[telegram] setMyCommands failed:', formatErr(err));
        }

        while (!controller.signal.aborted) {
          try {
            const updates = await callApi(
              'getUpdates',
              {
                offset,
                timeout: 15,
                allowed_updates: ['message', 'callback_query'],
              },
              25_000,
              controller.signal,
            );

            if (Array.isArray(updates)) {
              for (const upd of updates) {
                if (typeof upd.update_id === 'number') {
                  offset = Math.max(offset, upd.update_id + 1);
                }
                try {
                  await handleUpdate(upd, ctx);
                } catch (err) {
                  console.error('[telegram] handleUpdate error:', formatErr(err));
                }
              }
            }
          } catch (err) {
            if (controller.signal.aborted) break;
            console.error('[telegram] polling error:', formatErr(err));
            await delay(2_000, null, { signal: controller.signal }).catch(() => {});
          }
        }
      })();

      return {
        stop() {
          controller.abort();
        },
      };
    },
  };
}
