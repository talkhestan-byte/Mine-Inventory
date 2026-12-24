export function normalizeJalaliDate(value) {
  const normalized = String(value ?? '')
    .replace(/[۰-۹]/g, digit => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(digit)))
    .replace(/[٠-٩]/g, digit => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit)))
    .replace(/[-.]/g, '/')
    .trim();
  const match = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(normalized);
  return match ? match[1] + '/' + match[2].padStart(2, '0') + '/' + match[3].padStart(2, '0') : normalized;
}

function persianYearStart(year) {
  const formatter = new Intl.DateTimeFormat('en-US-u-ca-persian-nu-latn', {
    year: 'numeric', month: 'numeric', day: 'numeric', timeZone: 'UTC'
  });
  const gregorianYear = year + 621;
  for (const [month, first, last] of [[2, 18, 31], [3, 1, 6]]) {
    for (let day = first; day <= last; day++) {
      const date = new Date(Date.UTC(gregorianYear, month, day));
      const parts = Object.fromEntries(formatter.formatToParts(date).map(part => [part.type, part.value]));
      if (Number(parts.year) === year && Number(parts.month) === 1 && Number(parts.day) === 1) return date;
    }
  }
  return null;
}

function isLeapJalaliYear(year) {
  const start = persianYearStart(year);
  const next = persianYearStart(year + 1);
  return Boolean(start && next && (next - start) / 86400000 === 366);
}

export function isValidJalaliDate(value) {
  const normalized = normalizeJalaliDate(value);
  const match = /^(13\d{2}|14\d{2}|1500)\/(\d{2})\/(\d{2})$/.exec(normalized);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const max = month <= 6 ? 31 : month <= 11 ? 30 : (isLeapJalaliYear(year) ? 30 : 29);
  return day <= max;
}
