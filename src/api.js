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
  approveStocktakeNoVariance: (id,data) => request('/stocktake/'+encodeURIComponent(id)+'/approve-no-variance', {method:'POST',body:JSON.stringify(data)}),
  suppliers: () => request('/procurement/suppliers'),
  createSupplier: data => request('/procurement/suppliers', {method:'POST',body:JSON.stringify(data)}),
  purchaseOrders: () => request('/procurement/orders'),
  purchaseOrder: id => request('/procurement/orders/'+encodeURIComponent(id)),
  createPurchaseOrder: data => request('/procurement/orders', {method:'POST',body:JSON.stringify(data)}),
  approvePurchaseOrder: id => request('/procurement/orders/'+encodeURIComponent(id)+'/approve', {method:'POST',body:'{}'}),
  receivePurchaseOrder: (id,data) => request('/procurement/orders/'+encodeURIComponent(id)+'/receive', {method:'POST',body:JSON.stringify(data)}),
  stockReservations: () => request('/stock-reservations'),
  reserveStock: data => request('/stock-reservations', {method:'POST',body:JSON.stringify(data)}),
  releaseStockReservation: id => request('/stock-reservations/'+encodeURIComponent(id)+'/release', {method:'POST',body:'{}'}),
  repairs: () => request('/repairs'),
  createRepair: data => request('/repairs', {method:'POST',body:JSON.stringify(data)}),
  approveRepair: id => request('/repairs/'+encodeURIComponent(id)+'/approve', {method:'POST',body:'{}'}),
  dispatchRepair: (id,data) => request('/repairs/'+encodeURIComponent(id)+'/dispatch', {method:'POST',body:JSON.stringify(data)}),
  receiveRepair: (id,data) => request('/repairs/'+encodeURIComponent(id)+'/receive', {method:'POST',body:JSON.stringify(data)}),
  stockReturns: () => request('/stock-returns'),
  createStockReturn: data => request('/stock-returns', {method:'POST',body:JSON.stringify(data)}),
  approveStockReturn: id => request('/stock-returns/'+encodeURIComponent(id)+'/approve', {method:'POST',body:'{}'}),
  postStockReturn: id => request('/stock-returns/'+encodeURIComponent(id)+'/post', {method:'POST',body:'{}'}),
  createQrUploadTicket: () => request('/qr-upload-tickets',{method:'POST',body:'{}'}),\n  uploadAttachment: file => fetch(API_BASE + '/attachments', {method:'POST',credentials:'same-origin',headers:{'Content-Type':file.type},body:file}).then(async response=>{const data=await response.json().catch(()=>({}));if(!response.ok)throw new Error(data.error||'بارگذاری پیوست ناموفق بود.');return data;}),
  workflowInbox: () => request('/workflow/inbox'),
  workflowEvents: () => request('/workflow/events?limit=500'),
  backups: () => request('/backups'),
  createBackup: () => request('/backups', {method:'POST',body:'{}'}),
  downloadBackup: filename => { window.location.href = API_BASE + '/backups/' + encodeURIComponent(filename); },
  accountingAccounts: () => request('/accounting/accounts'),
  accountingDocuments: () => request('/accounting/documents'),
  accountingSummary: () => request('/accounting/summary'),
  accountingCreate: data => request('/accounting/documents',{method:'POST',body:JSON.stringify(data)}),
  accountingApprove: id => request('/accounting/documents/'+encodeURIComponent(id)+'/approve',{method:'POST',body:'{}'}),
  accountingMarkExported: id => request('/accounting/documents/'+encodeURIComponent(id)+'/exported',{method:'POST',body:'{}'}),
  accountingOpening: () => request('/accounting/opening'),
  accountingCreateOpening: data => request('/accounting/opening',{method:'POST',body:JSON.stringify(data)}),
  audit: () => request('/audit')
};
