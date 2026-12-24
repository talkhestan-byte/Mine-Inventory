import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRolePermissions, permissionModules, permissionActions } from './role-policy.js';

test('manager permissions are immutable and always complete', () => {
  const policy = normalizeRolePermissions('manager', { reports: [] });
  assert.deepEqual(policy.reports, permissionActions);
  assert.deepEqual(policy['app-state'], permissionActions);
  assert.equal(Object.keys(policy).length, permissionModules.length);
});
test('accountant can only read and can load central app state', () => {
  const policy = normalizeRolePermissions('accountant', { reports:['read','delete'], items:['create'] });
  assert.deepEqual(policy.reports, ['read']);
  assert.deepEqual(policy.items, []);
  assert.deepEqual(policy['app-state'], ['read']);
});
test('storekeeper cannot lose required snapshot update access', () => {
  const policy = normalizeRolePermissions('storekeeper', { receipts:['read'] });
  assert.deepEqual(policy.receipts, ['read']);
  assert.deepEqual(policy['app-state'], ['read','update']);
  assert.deepEqual(policy.settings, []);
});
