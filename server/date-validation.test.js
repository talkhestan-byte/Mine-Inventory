import test from 'node:test';
import assert from 'node:assert/strict';
import { isValidJalaliDate, normalizeJalaliDate } from './date-validation.js';

test('normalizes and validates Jalali dates with Persian and Arabic numerals',()=>{
  assert.equal(isValidJalaliDate('۱۴۰۵/۰۱/۳۱'),true);
  assert.equal(isValidJalaliDate('١٤٠٥/١٠/٣٠'),true);
  assert.equal(normalizeJalaliDate('۱۴۰۵-۲-۱'),'1405/02/01');
  assert.equal(normalizeJalaliDate('1405.1.9'),'1405/01/09');
  assert.equal(isValidJalaliDate('۱۴۰۵/۰۷/۳۱'),false);
  assert.equal(isValidJalaliDate('۱۴۰۵/۱۳/۰۱'),false);
  assert.equal(isValidJalaliDate('2026-12-24'),false);
});

test('validates Esfand 30 only in actual leap years',()=>{
  assert.equal(isValidJalaliDate('1403/12/30'),true);
  assert.equal(isValidJalaliDate('1404/12/30'),false);
  assert.equal(isValidJalaliDate('1404/12/29'),true);
});
