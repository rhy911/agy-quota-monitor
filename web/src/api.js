async function request(path, init = {}) {
  const res = await fetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json' },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

export const api = {
  getState: () => request('/api/state'),
  getHistory: (accountId, range) => request(`/api/accounts/${accountId}/history?range=${encodeURIComponent(range)}`),
  createAccount: (payload) => request('/api/accounts', { method: 'POST', body: JSON.stringify(payload) }),
  updateAccount: (id, payload) => request(`/api/accounts/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  deleteAccount: (id) => request(`/api/accounts/${id}`, { method: 'DELETE' }),
  updateDevice: (id, payload) => request(`/api/devices/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  deleteDevice: (id) => request(`/api/devices/${id}`, { method: 'DELETE' }),
  resolvePending: (id, payload) => request(`/api/pending/${id}/resolve`, { method: 'POST', body: JSON.stringify(payload) }),
  triggerBonusReset: (payload) => request('/api/bonus-resets', { method: 'POST', body: JSON.stringify(payload) }),
  undoBonusReset: (id) => request(`/api/bonus-resets/${id}/undo`, { method: 'POST', body: '{}' }),
  updateSettings: (payload) => request('/api/settings', { method: 'PATCH', body: JSON.stringify(payload) }),
  sendTestTelegram: () => request('/api/alerts/test', { method: 'POST', body: '{}' }),
};
