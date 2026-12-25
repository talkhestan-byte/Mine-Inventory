export function validateNoVarianceStocktake(session, balances) {
  const fail = (message, status = 409) => { const error = new Error(message); error.status = status; throw error; };
  if (!session || session.status !== 'شمارش ثبت شده') fail('برگه باید ابتدا کامل ثبت و برای تأیید آماده شده باشد.');
  const lines = Array.isArray(session.lines) ? session.lines : [];
  if (!lines.length) fail('برگه خالی قابل تأیید نیست.');
  const seen = new Set();
  for (const line of lines) {
    const code = String(line.itemCode || line.code || '');
    if (!code || seen.has(code)) fail('فهرست اقلام برگه معتبر نیست.');
    seen.add(code);
    if (line.actual === null || line.actual === undefined || !Number.isFinite(Number(line.actual))) fail('همه اقلام باید شمارش و مقدار واقعی ثبت شده باشد.', 400);
    if (line.applied) fail('این برگه قبلاً وارد مرحله اصلاح شده است.');
    const balance = Number(balances.find(row => String(row.itemCode) === code && String(row.warehouse) === String(session.store))?.balance || 0);
    if (Math.abs(Number(line.book) - balance) > 1e-7 || Math.abs(Number(line.actual) - balance) > 1e-7)
      fail('مغایرت یا تغییر موجودی پس از شروع شمارش وجود دارد؛ تأیید بدون مغایرت امکان‌پذیر نیست.');
  }
  return { lineCount: lines.length };
}
