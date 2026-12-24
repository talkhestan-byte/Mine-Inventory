export function validateSnapshotStockBalances(snapshot, ledgerBalances) {
  const items = snapshot?.masterState?.items;
  if (!Array.isArray(items)) {
    const error = new Error('ساختار فهرست کالاها برای کنترل موجودی معتبر نیست.'); error.status = 400; throw error;
  }
  const expected = new Map();
  for (const row of ledgerBalances) {
    expected.set(String(row.itemCode) + '\u0000' + String(row.warehouse), Number(row.balance));
  }
  const seen = new Set();
  for (const item of items) {
    const code = String(item?.code ?? '');
    if (!code) continue;
    for (const [warehouse, raw] of Object.entries(item.stockByStore || {})) {
      const key = code + '\u0000' + warehouse;
      const value = Number(raw || 0);
      if (!Number.isFinite(value)) {
        const error = new Error('مانده ثبت‌شده برای کالا ' + code + ' معتبر نیست.'); error.status = 409; throw error;
      }
      const ledger = expected.get(key) || 0;
      if (Math.abs(value - ledger) > 0.0000001) {
        const error = new Error('تغییر مستقیم موجودی کالا ' + code + ' در انبار ' + warehouse + ' مجاز نیست؛ موجودی باید از دفتر گردش ثبت شود.'); error.status = 409; throw error;
      }
      seen.add(key);
    }
  }
  for (const [key, balance] of expected) {
    if (Math.abs(balance) <= 0.0000001) continue;
    if (!seen.has(key)) {
      const [code, warehouse] = key.split('\u0000');
      const error = new Error('مانده دفتر گردش برای کالا ' + code + ' در انبار ' + warehouse + ' در فهرست موجودی منعکس نشده است.'); error.status = 409; throw error;
    }
  }
  return true;
}
