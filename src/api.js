const API_BASE = '/api';

async function request(path, options = {}) {
  const response = await fetch(API_BASE + path, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error || `خطای سرور (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return payload;
}

export const api = {
  health: () => request('/health'),
  login: (username, password) => request('/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) }),
  logout: () => request('/auth/logout', { method: 'POST', body: '{}' }),
  me: () => request('/auth/me'),
  changePassword: (currentPassword, newPassword) => request('/auth/change-password', { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) }),
  users: () => request('/users'),
  nextDocumentNumber: type => request('/numbering/' + encodeURIComponent(type), {method:'POST',body:'{}'}),
  permissions: () => request('/permissions'),
  savePermissions: roles => request('/permissions', { method:'PUT', body:JSON.stringify({roles}) }),
  createUser: data => request('/users', { method: 'POST', body: JSON.stringify(data) }),
  updateUser: (id, data) => request('/users/' + encodeURIComponent(id), { method: 'PATCH', body: JSON.stringify(data) }),
  userWarehouses: id => request('/users/' + encodeURIComponent(id) + '/warehouses'),
  saveUserWarehouses: (id, warehouses) => request('/users/' + encodeURIComponent(id) + '/warehouses', {method:'PUT',body:JSON.stringify({warehouses})}),
  list: module => request('/data/' + encodeURIComponent(module)),
  create: (module, id, data) => request('/data/' + encodeURIComponent(module), { method: 'POST', body: JSON.stringify({ id, data }) }),
  update: (module, id, data, expectedVersion) => request('/data/' + encodeURIComponent(module) + '/' + encodeURIComponent(id), { method: 'PUT', body: JSON.stringify({ data, ...(Number.isInteger(expectedVersion) ? { expectedVersion } : {}) }) }),
  remove: (module, id) => request('/data/' + encodeURIComponent(module) + '/' + encodeURIComponent(id), { method: 'DELETE' }),
  stockValuation: filters => request('/stock-ledger/valuation' + (filters ? '?' + new URLSearchParams(filters) : '')),
  stockBalances: filters => request('/stock-ledger/balances' + (filters ? '?' + new URLSearchParams(filters) : '')),
  stockMovements: filters => request('/stock-ledger/movements' + (filters ? '?' + new URLSearchParams(filters) : '')),
  postStockTransaction: data => request('/stock-ledger/transactions', { method:'POST', body:JSON.stringify(data) }),
  uploadAttachment: file => fetch(API_BASE + '/attachments', {method:'POST',credentials:'same-origin',headers:{'Content-Type':file.type},body:file}).then(async response=>{const data=await response.json().catch(()=>({}));if(!response.ok)throw new Error(data.error||'بارگذاری پیوست ناموفق بود.');return data;}),
  workflowInbox: () => request('/workflow/inbox'),
  workflowEvents: () => request('/workflow/events?limit=500'),
  backups: () => request('/backups'),
  createBackup: () => request('/backups', {method:'POST',body:'{}'}),
  downloadBackup: filename => { window.location.href = API_BASE + '/backups/' + encodeURIComponent(filename); },
  audit: () => request('/audit')
};
