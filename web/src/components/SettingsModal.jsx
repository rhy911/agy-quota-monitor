import React, { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';

export function SettingsModal({ open, onClose, accounts, devices = [], settings, onChanged }) {
  const dialogRef = useRef(null);
  const [thresholdPct, setThresholdPct] = useState(() =>
    Math.round((settings?.lowQuotaThreshold ?? 0.15) * 100),
  );
  const [newName, setNewName] = useState('');
  const [newNote, setNewNote] = useState('');
  const [bonusPreset, setBonusPreset] = useState('all');
  const [editing, setEditing] = useState({});
  const [statusMsg, setStatusMsg] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      setThresholdPct(Math.round((settings?.lowQuotaThreshold ?? 0.15) * 100));
      if (!dialog.open) {
        dialog.showModal();
      }
    } else {
      if (dialog.open) {
        dialog.close();
      }
      setEditing({});
      setError('');
      setStatusMsg('');
    }
  }, [open, settings?.lowQuotaThreshold]);

  async function runAction(fn, okMsg, refresh = true) {
    setError('');
    setStatusMsg('');
    try {
      const msg = await fn();
      setStatusMsg(msg ?? okMsg);
      if (refresh) onChanged?.();
    } catch (err) {
      setError(err.message);
    }
  }

  function saveThreshold(e) {
    e.preventDefault();
    runAction(
      () => api.updateSettings({ lowQuotaThreshold: Number(thresholdPct) / 100 }),
      'Đã lưu ngưỡng cảnh báo.',
    );
  }

  function addAccount(e) {
    e.preventDefault();
    if (!newName.trim()) return;
    runAction(async () => {
      await api.createAccount({ name: newName.trim(), note: newNote.trim() });
      setNewName('');
      setNewNote('');
    }, 'Đã thêm tài khoản.');
  }

  function saveAccount(acc) {
    const draft = editing[acc.id];
    if (!draft) return;
    runAction(async () => {
      await api.updateAccount(acc.id, { name: draft.name, note: draft.note });
      setEditing((prev) => {
        const next = { ...prev };
        delete next[acc.id];
        return next;
      });
      return `Đã cập nhật ${draft.name}.`;
    });
  }

  function removeAccount(acc) {
    if (!window.confirm(`Xóa tài khoản "${acc.name}" và toàn bộ lịch sử?`)) return;
    runAction(() => api.deleteAccount(acc.id), `Đã xóa ${acc.name}.`);
  }

  function removeDevice(dev) {
    if (!window.confirm(`Gỡ thiết bị "${dev.name}" khỏi danh sách?`)) return;
    runAction(() => api.deleteDevice(dev.id), `Đã gỡ thiết bị ${dev.name}.`);
  }

  function testTelegram() {
    runAction(() => api.sendTestTelegram(), 'Đã gửi tin nhắn kiểm tra qua Telegram!', false);
  }

  function triggerBonusReset(e) {
    e.preventDefault();
    runAction(async () => {
      const res = await api.triggerBonusReset({ preset: bonusPreset });
      return `Đã áp dụng Quà Reset cho ${res.affectedAccounts?.length ?? 0} tài khoản.`;
    });
  }

  return (
    <dialog
      ref={dialogRef}
      className="modal"
      aria-labelledby="settings-modal-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <div className="modal-head">
        <h2 id="settings-modal-title">Cài đặt &amp; Tài khoản</h2>
        <button type="button" className="btn btn-sm" onClick={onClose}>
          Đóng
        </button>
      </div>

      <div className="form-stack">
        {error && (
          <div className="error-text" role="alert">
            {error}
          </div>
        )}
        {statusMsg && (
          <div className="ok-text" aria-live="polite">
            {statusMsg}
          </div>
        )}

        <form onSubmit={saveThreshold} className="field-row">
          <label htmlFor="threshold-input">Ngưỡng cảnh báo Telegram khi quota thấp (%)</label>
          <div className="field-inline">
            <input
              id="threshold-input"
              type="number"
              min={1}
              max={90}
              className="input threshold-input"
              value={thresholdPct}
              onChange={(e) => setThresholdPct(e.target.value)}
            />
            <button type="submit" className="btn btn-primary btn-sm">
              Lưu ngưỡng
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={testTelegram}
              disabled={!settings?.telegramConfigured}
              title={
                settings?.telegramConfigured
                  ? ''
                  : 'Chưa cấu hình TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID trong .env'
              }
            >
              Kiểm tra Telegram
            </button>
          </div>
          {!settings?.telegramConfigured && (
            <span className="hint-text">
              Chưa cấu hình Telegram trong file <code>.env</code> của server.
            </span>
          )}
        </form>

        <hr className="modal-divider" />

        <form onSubmit={triggerBonusReset} className="field-row">
          <label htmlFor="bonus-preset-select">Kích hoạt Quà tặng Reset cho cả Pool</label>
          <div className="field-inline">
            <select
              id="bonus-preset-select"
              className="select account-field-name"
              value={bonusPreset}
              onChange={(e) => setBonusPreset(e.target.value)}
            >
              <option value="all">Tất cả 4 bucket (100%)</option>
              <option value="gemini">Chỉ Gemini (5h + Weekly)</option>
              <option value="claude">Chỉ Claude/GPT (5h + Weekly)</option>
              <option value="5h">Chỉ 5h (Gemini + Claude/GPT)</option>
              <option value="weekly">Chỉ Weekly (Gemini + Claude/GPT)</option>
            </select>
            <button type="submit" className="btn btn-sm">
              Áp dụng cả Pool
            </button>
          </div>
          <span className="hint-text">
            Dùng khi nhà cung cấp tặng reset giữa chu kỳ trong lúc máy Windows đang tắt. Có thể Hoàn tác ngay trên màn hình chính.
          </span>
        </form>

        <hr className="modal-divider" />

        <form onSubmit={addAccount} className="field-row">
          <label htmlFor="new-acc-name">Thêm tài khoản Google vào Pool</label>
          <div className="field-inline">
            <input
              id="new-acc-name"
              className="input account-field-name"
              placeholder="Tên (vd: Gmail Chính)"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
            <input
              id="new-acc-note"
              className="input account-field-note"
              aria-label="Ghi chú gói tài khoản mới"
              placeholder="Ghi chú (vd: AI Pro)"
              value={newNote}
              onChange={(e) => setNewNote(e.target.value)}
            />
            <button type="submit" className="btn btn-primary btn-sm">
              + Thêm
            </button>
          </div>
        </form>

        <div className="field-row">
          <span>Danh sách tài khoản ({accounts.length})</span>
          {accounts.map((acc) => {
            const draft = editing[acc.id] ?? { name: acc.name, note: acc.note ?? '' };
            return (
              <div key={acc.id} className="account-manage-row">
                <input
                  className="input account-field-name"
                  aria-label={`Tên tài khoản ${acc.name}`}
                  value={draft.name}
                  onChange={(e) =>
                    setEditing((prev) => ({ ...prev, [acc.id]: { ...draft, name: e.target.value } }))
                  }
                />
                <input
                  className="input account-field-note"
                  aria-label={`Ghi chú tài khoản ${acc.name}`}
                  value={draft.note}
                  placeholder="Ghi chú"
                  onChange={(e) =>
                    setEditing((prev) => ({ ...prev, [acc.id]: { ...draft, note: e.target.value } }))
                  }
                />
                <div className="account-manage-actions">
                  <button type="button" className="btn btn-sm" onClick={() => saveAccount(acc)}>
                    Lưu
                  </button>
                  <button type="button" className="btn btn-danger btn-sm" onClick={() => removeAccount(acc)}>
                    Xóa
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        {devices.length > 0 && (
          <>
            <hr className="modal-divider" />
            <div className="field-row">
              <span>Thiết bị đã kết nối ({devices.length})</span>
              {devices.map((dev) => (
                <div key={dev.id} className="account-manage-row">
                  <div className="account-field-name">
                    <strong>{dev.name}</strong>
                    <div className="hint-text">
                      {dev.active_account_name ? `Đang dùng: ${dev.active_account_name}` : 'Chưa gắn tài khoản'}
                    </div>
                  </div>
                  <button type="button" className="btn btn-danger btn-sm" onClick={() => removeDevice(dev)}>
                    Gỡ
                  </button>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </dialog>
  );
}
