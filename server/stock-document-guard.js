function fail(message) { const error = new Error(message); error.status = 409; throw error; }
const arr = value => Array.isArray(value) ? value : [];
const byId = rows => new Map(arr(rows).filter(x => x && x.id != null).map(x => [String(x.id), x]));
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const receiptFinal = d => d?.status === 'تأیید شده';
const issueFinal = d => ['آماده تحویل','تحویل‌شده','دریافت تأیید شد'].includes(d?.status);
const transferFinal = d => d?.status === 'completed';
const docCore = d => ({ no:d.no,date:d.date,type:d.type,store:d.store,party:d.party,ref:d.ref,desc:d.desc,lines:d.lines });
const transferCore = d => ({ no:d.no,date:d.date,requester:d.requester,source:d.source,destination:d.destination,lines:d.lines });
function validateStatusTransition(next, previous, allowed, label) {
  if (!previous || next.status === previous.status) return;
  const choices = allowed[previous.status] || [];
  if (!choices.includes(next.status))
    fail('تغییر وضعیت سند ' + label + ' از «' + previous.status + '» به «' + next.status + '» مجاز نیست.');
}
const receiptTransitions = {
  'پیش‌نویس':['در انتظار تأیید'],
  'در انتظار تأیید':['تأیید شده']
};
const issueTransitions = {
  'پیش‌نویس':['در انتظار تأیید'],
  'در انتظار تأیید':['آماده تحویل'],
  'آماده تحویل':['تحویل‌شده'],
  'تحویل‌شده':['دریافت تأیید شد']
};
const transferTransitions = {
  pending:['approved','rejected'],
  approved:['dispatched'],
  dispatched:['completed']
};
function validateHistoryAppendOnly(next, previous, label) {
  const oldHistory = arr(previous?.history);
  const nextHistory = arr(next?.history);
  if (nextHistory.length < oldHistory.length || !same(nextHistory.slice(0, oldHistory.length), oldHistory))
    fail('تاریخچه سند ' + label + ' قابل حذف یا ویرایش نیست؛ رویداد جدید باید به انتهای تاریخچه افزوده شود.');
}
export function validateStockDocumentTransitions(incoming, current, hasTransaction) {
  const nextDocs = incoming?.inventoryDocState || {};
  const oldDocs = current?.inventoryDocState || {};
  for (const kind of ['receipt','issue']) {
    const next = byId(nextDocs[kind]), old = byId(oldDocs[kind]);
    for (const [id, doc] of next) {
      const previous = old.get(id);
      if (previous) {
        validateHistoryAppendOnly(doc, previous, doc.no || id);
        validateStatusTransition(doc, previous, kind === 'receipt' ? receiptTransitions : issueTransitions, doc.no || id);
        if (hasTransaction(kind, id) && !same(docCore(doc), docCore(previous)))
          fail('مشخصات و اقلام سند دارای گردش ' + (doc.no || id) + ' قابل تغییر نیست؛ برای اصلاح باید سند برگشت ثبت شود.');
      }
      const isFinal = kind === 'receipt' ? receiptFinal(doc) : issueFinal(doc);
      const wasFinal = kind === 'receipt' ? receiptFinal(previous) : issueFinal(previous);
      if (previous && wasFinal && !isFinal)
        fail('وضعیت سند نهایی ' + doc.no + ' قابل بازگردانی نیست؛ برای اصلاح باید سند برگشت ثبت شود.');
      if (previous && wasFinal && !same(docCore(doc), docCore(previous)))
        fail('اقلام و مشخصات اصلی سند نهایی ' + doc.no + ' قابل تغییر نیست؛ برای اصلاح باید سند برگشت ثبت شود.');
      if (isFinal && (!previous || !wasFinal) && !hasTransaction(kind, id))
        fail('تأیید سند ' + doc.no + ' بدون ثبت گردش متناظر در دفتر موجودی مجاز نیست.');
    }
    for (const [id, previous] of old) {
      const wasFinal = kind === 'receipt' ? receiptFinal(previous) : issueFinal(previous);
      if (!next.has(id) && (wasFinal || hasTransaction(kind, id)))
        fail('حذف سند قطعی یا دارای گردش ' + previous.no + ' مجاز نیست.');
    }
  }
  const nextTransfers = byId(nextDocs.transferState?.records || incoming?.transferState?.records);
  const oldTransfers = byId(current?.transferState?.records);
  for (const [id, doc] of nextTransfers) {
    const previous = oldTransfers.get(id);
    if (previous) {
      validateHistoryAppendOnly(doc, previous, doc.no || id);
      validateStatusTransition(doc, previous, transferTransitions, doc.no || id);
      if (hasTransaction('transfer', id) && !same(transferCore(doc), transferCore(previous)))
        fail('مشخصات و اقلام انتقال دارای گردش ' + (doc.no || id) + ' قابل تغییر نیست.');
    }
    if (previous && transferFinal(previous) && !transferFinal(doc))
      fail('وضعیت انتقال تکمیل‌شده ' + doc.no + ' قابل بازگردانی نیست.');
    if (previous && transferFinal(previous) && !same(transferCore(doc), transferCore(previous)))
      fail('اقلام و مشخصات اصلی انتقال نهایی ' + doc.no + ' قابل تغییر نیست.');
    if (transferFinal(doc) && (!previous || !transferFinal(previous)) && !hasTransaction('transfer', id))
      fail('تکمیل انتقال ' + doc.no + ' بدون گردش متناظر دو انبار مجاز نیست.');
  }
  for (const [id, previous] of oldTransfers) {
    if (!nextTransfers.has(id) && (transferFinal(previous) || hasTransaction('transfer', id)))
      fail('حذف انتقال قطعی یا دارای گردش ' + previous.no + ' مجاز نیست.');
  }
  const nextUsage = byId(incoming?.machineState?.usage);
  const oldUsage = byId(current?.machineState?.usage);
  for (const [id, record] of nextUsage) {
    const previous = oldUsage.get(id);
    if (previous) validateHistoryAppendOnly(record, previous, record.no || id);
    if (!previous && !hasTransaction('machine_usage', id))
      fail('ثبت مصرف قطعه بدون گردش متناظر در دفتر موجودی مجاز نیست.');
  }
  for (const [id, previous] of oldUsage) if (!nextUsage.has(id) && hasTransaction('machine_usage', id))
    fail('حذف سابقه مصرف قطعه دارای گردش موجودی مجاز نیست.');
  const nextFuel = byId(incoming?.fuelOilState?.records);
  const oldFuel = byId(current?.fuelOilState?.records);
  for (const [id, record] of nextFuel) {
    const previous = oldFuel.get(id);
    if (previous) validateHistoryAppendOnly(record, previous, record.no || id);
    if (!previous && !hasTransaction('fuel_usage', id))
      fail('ثبت تحویل سوخت و روغن بدون گردش متناظر در دفتر موجودی مجاز نیست.');
  }
  for (const [id, previous] of oldFuel) if (!nextFuel.has(id) && hasTransaction('fuel_usage', id))
    fail('حذف سابقه تحویل سوخت و روغن دارای گردش موجودی مجاز نیست.');
  const nextSessions = byId(incoming?.stocktakeState?.sessions);
  const oldSessions = byId(current?.stocktakeState?.sessions);
  for (const [id, session] of nextSessions) {
    const previous = oldSessions.get(id);
    if (previous) validateHistoryAppendOnly(session, previous, session.no || id);
    const oldApplied = new Set(arr(previous?.lines).filter(x => x.applied).map(x => String(x.itemCode || x.code)));
    const newlyApplied = arr(session.lines).some(x => x.applied && !oldApplied.has(String(x.itemCode || x.code)));
    if (newlyApplied && !hasTransaction('stocktake', id))
      fail('اعمال انبارگردانی ' + session.no + ' بدون ثبت اصلاح در دفتر موجودی مجاز نیست.');
  }
  for (const [id, previous] of oldSessions) if (!nextSessions.has(id) && hasTransaction('stocktake', id))
    fail('حذف سابقه انبارگردانی دارای گردش موجودی مجاز نیست.');
  return true;
}
