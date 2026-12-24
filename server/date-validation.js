export function normalizeJalaliDate(value) {
  return String(value ?? '')
    .replace(/[۰-۹]/g, digit => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(digit)))
    .replace(/[٠-٩]/g, digit => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit)))
    .replace(/[-.]/g, '/')
    .trim();
}
export function isValidJalaliDate(value) {
  const normalized=normalizeJalaliDate(value);
  const match=/^(13\\d{2}|14\\d{2}|1500)\\/(\\d{1,2})\\/(\\d{1,2})$/.exec(normalized);
  if(!match)return false;
  const month=Number(match[2]),day=Number(match[3]);
  if(month<1||month>12||day<1)return false;
  const max=month<=6?31:month<=11?30:30;
  return day<=max;
}
