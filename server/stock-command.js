function fail(message, status = 409) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

function appendHistory(document, action, actor, supplied) {
  const history = Array.isArray(document.history) ? document.history : [];
  const last = history.at(-1);
  if (last?.action === action && last?.user === actor) return;
  if (supplied) {
    if (supplied.action !== action || supplied.user !== actor || typeof supplied.time !== 'string' && typeof supplied.at !== 'string')
      fail('رویداد تاریخچه باید با هویت و عملیات کاربر واردشده مطابقت داشته باشد.', 403);
    document.history = [...history, supplied];
  } else document.history = [...history, { action, time: new Date().toISOString(), user: actor }];
}

function findById(rows, id) {
  return (Array.isArray(rows) ? rows : []).find(row => String(row?.id ?? '') === String(id));
}

export function applyStockCommandToSnapshot(snapshot, input, actor) {
  const sourceType = String(input?.sourceType || '');
  const sourceId = String(input?.sourceId || '');
  const actorName = String(actor?.fullName || actor?.username || 'کاربر سامانه');
  if (!snapshot || typeof snapshot !== 'object') fail('مخزن اطلاعات سند موجود نیست.', 400);

  if (sourceType === 'receipt' || sourceType === 'issue') {
    const doc = findById(snapshot.inventoryDocState?.[sourceType], sourceId);
    if (!doc) fail('سند مرجع برای ثبت گردش پیدا نشد.');
    const expected = 'در انتظار تأیید';
    const target = sourceType === 'receipt' ? 'تأیید شده' : 'آماده تحویل';
    if (doc.status === target) return false;
    if (doc.status !== expected) fail('وضعیت سند برای ثبت گردش معتبر نیست.');
    if (String(doc.no || '') !== String(input.documentNo || '') || String(doc.date || '') !== String(input.date || ''))
      fail('شماره یا تاریخ تراکنش با سند مرجع مطابقت ندارد.');
    doc.status = target;
    appendHistory(doc, sourceType === 'receipt' ? 'تأیید نهایی رسید و ثبت گردش موجودی' : 'تأیید حواله و آماده‌سازی تحویل', actorName, input.historyEvent);
    return true;
  }

  if (sourceType === 'transfer') {
    const doc = findById(snapshot.transferState?.records, sourceId);
    if (!doc) fail('سند انتقال مرجع پیدا نشد.');
    if (doc.status === 'completed') return false;
    if (doc.status !== 'dispatched') fail('انتقال تا زمان ثبت تحویل از مبدأ قابل نهایی‌سازی نیست.');
    if (String(doc.no || '') !== String(input.documentNo || '') || String(doc.date || '') !== String(input.date || ''))
      fail('شماره یا تاریخ تراکنش با سند انتقال مطابقت ندارد.');
    const completion = input.completion || {};
    if (!String(completion.receiver || '').trim() || !String(completion.receiveTime || '').trim())
      fail('نام دریافت‌کننده و زمان دریافت برای تکمیل انتقال الزامی است.', 400);
    for (const line of doc.lines || []) line.receivedQty = Number(line.qty);
    doc.receiver = String(completion.receiver).trim();
    doc.receiveTime = String(completion.receiveTime).trim();
    doc.receiveNote = String(completion.receiveNote || '');
    doc.status = 'completed';
    doc.completedAt = new Date().toISOString();
    appendHistory(doc, 'تأیید دریافت کامل همه اقلام و ثبت انتقال در کاردکس دو انبار', actorName, input.historyEvent);
    return true;
  }

  if (sourceType === 'machine_usage') {
    const record = input.record;
    if (!record || String(record.id || '') !== sourceId || !String(record.store || '') || !String(record.itemCode || ''))
      fail('اطلاعات سند مصرف ماشین‌آلات برای ثبت اتمیک کامل نیست.', 400);
    const line = Array.isArray(input.lines) && input.lines.length === 1 ? input.lines[0] : null;
    if (!line || !Number.isFinite(Number(record.qty)) || Number(record.qty) <= 0 || String(line.itemCode) !== String(record.itemCode) ||
        String(line.unit) !== String(record.unit) || String(line.warehouse) !== String(record.store) ||
        String(line.direction).toUpperCase() !== 'OUT' || Math.abs(Number(line.quantity) - Number(record.qty)) > 1e-8)
      fail('ردیف خروج دفتر موجودی با سند مصرف ماشین‌آلات مطابقت ندارد.');
    snapshot.machineState ||= { machines: [], usage: [] };
    snapshot.machineState.usage ||= [];
    const existing = findById(snapshot.machineState.usage, sourceId);
    if (existing) return false;
    snapshot.machineState.usage.push(record);
    return true;
  }

  if (sourceType === 'fuel_usage') {
    const record = input.record;
    const usageRecord = input.usageRecord;
    if (!record || String(record.id || '') !== sourceId || !usageRecord || String(usageRecord.id || '') !== sourceId ||
        !String(record.store || '') || !String(record.itemCode || ''))
      fail('اطلاعات سند تحویل سوخت و روغن برای ثبت اتمیک کامل نیست.', 400);
    const line = Array.isArray(input.lines) && input.lines.length === 1 ? input.lines[0] : null;
    if (!line || !Number.isFinite(Number(record.qty)) || Number(record.qty) <= 0 || String(line.itemCode) !== String(record.itemCode) ||
        String(line.unit) !== String(record.unit) || String(line.warehouse) !== String(record.store) ||
        String(line.direction).toUpperCase() !== 'OUT' || Math.abs(Number(line.quantity) - Number(record.qty)) > 1e-8)
      fail('ردیف خروج دفتر موجودی با سند تحویل سوخت و روغن مطابقت ندارد.');
    snapshot.fuelOilState ||= { records: [] };
    snapshot.fuelOilState.records ||= [];
    snapshot.machineState ||= { machines: [], usage: [] };
    snapshot.machineState.usage ||= [];
    if (!findById(snapshot.fuelOilState.records, sourceId)) snapshot.fuelOilState.records.push(record);
    if (!findById(snapshot.machineState.usage, sourceId)) snapshot.machineState.usage.push(usageRecord);
    return true;
  }

  if (sourceType === 'stocktake') {
    const session = findById(snapshot.stocktakeState?.sessions, sourceId);
    if (!session) fail('برگه انبارگردانی مرجع پیدا نشد.');
    if (session.status === 'اصلاح‌شده') return false;
    const completion = input.completion || {};
    const approver = String(completion.approver || '').trim();
    const reason = String(completion.reason || '').trim();
    if (!approver || !reason) fail('نام تأییدکننده و علت اصلاح انبارگردانی الزامی است.', 400);
    for (const line of session.lines || []) {
      if (line.applied || line.actual === null || line.actual === undefined) continue;
      line.applied = true;
      line.approvedBy = approver;
      line.approvalReason = reason;
      line.appliedAt = new Date().toISOString();
    }
    session.approver = approver;
    session.approvalReason = reason;
    session.status = 'اصلاح‌شده';
    return true;
  }

  return false;
}
