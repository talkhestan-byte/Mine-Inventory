import test from 'node:test';
import assert from 'node:assert/strict';
import { projectSnapshotForUser, mergeSnapshotForUser } from './warehouse-scope.js';

const A = 'انبار سوخت';
const B = 'انبار قطعات سنگ‌شکن';
const user = { role: 'storekeeper' };
const base = {
  schemaVersion: 1,
  masterState: { items: [
    { code: 'F1', name: 'گازوئیل', unit: 'لیتر', stockByStore: { [A]: 50, [B]: 70 } },
    { code: 'P1', name: 'بلبرینگ', unit: 'عدد', stockByStore: { [A]: 2, [B]: 8 } }
  ], groups: ['مواد'], locations: ['محوطه'] },
  inventorySettings: { company: 'زرین ماسه' },
  inventoryDocState: {
    receipt: [{ id: 'r-a', store: A }, { id: 'r-b', store: B }],
    issue: [{ id: 'i-a', store: A }, { id: 'i-b', store: B }]
  },
  stockRequestState: [{ id: 'q-a', store: A }, { id: 'q-b', store: B }],
  machineState: { machines: [{ id: 'm1', name: 'لودر' }], usage: [{ id: 'mu-a', store: A }, { id: 'mu-b', store: B }] },
  fuelOilState: { records: [{ id: 'f-a', store: A }, { id: 'f-b', store: B }] },
  stocktakeState: { activeId: 's-b', sessions: [{ id: 's-a', store: A }, { id: 's-b', store: B }] },
  transferState: { records: [{ id: 't-a', source: A, destination: B }, { id: 't-b', source: B, destination: A }, { id: 't-x', source: B, destination: B }] }
};

test('storekeeper projection hides other warehouses but retains shared catalog and cross-warehouse transfers touching their warehouse', () => {
  const view = projectSnapshotForUser(base, user, [A]);
  assert.deepEqual(view.inventoryDocState.receipt.map(x => x.id), ['r-a']);
  assert.deepEqual(view.inventoryDocState.issue.map(x => x.id), ['i-a']);
  assert.deepEqual(view.stockRequestState.map(x => x.id), ['q-a']);
  assert.deepEqual(view.machineState.usage.map(x => x.id), ['mu-a']);
  assert.deepEqual(view.fuelOilState.records.map(x => x.id), ['f-a']);
  assert.deepEqual(view.stocktakeState.sessions.map(x => x.id), ['s-a']);
  assert.deepEqual(view.transferState.records.map(x => x.id), ['t-a', 't-b']);
  assert.deepEqual(view.masterState.items[0].stockByStore, { [A]: 50 });
  assert.equal(view.masterState.items.length, 2);
});

test('scoped update merges visible rows without deleting records from other warehouses', () => {
  const view = projectSnapshotForUser(base, user, [A]);
  view.inventoryDocState.receipt[0].note = 'اصلاح مجاز';
  view.fuelOilState.records[0].note = 'تحویل';
  view.masterState.items[0].stockByStore[A] = 45;
  const merged = mergeSnapshotForUser(base, view, user, [A]);
  assert.equal(merged.inventoryDocState.receipt.find(x => x.id === 'r-a').note, 'اصلاح مجاز');
  assert.ok(merged.inventoryDocState.receipt.some(x => x.id === 'r-b'));
  assert.ok(merged.fuelOilState.records.some(x => x.id === 'f-b'));
  assert.equal(merged.masterState.items[0].stockByStore[B], 70);
  assert.equal(merged.masterState.items[0].stockByStore[A], 45);
  assert.deepEqual(merged.inventorySettings, base.inventorySettings);
  assert.deepEqual(merged.machineState.machines, base.machineState.machines);
});

test('storekeeper cannot inject a document for an unassigned warehouse', () => {
  const view = projectSnapshotForUser(base, user, [A]);
  view.inventoryDocState.receipt.push({ id: 'evil', store: B });
  assert.throws(() => mergeSnapshotForUser(base, view, user, [A]), { status: 403 });
});

test('storekeeper cannot edit shared item master data or global settings', () => {
  const view = projectSnapshotForUser(base, user, [A]);
  view.masterState.items[0].name = 'نام دستکاری‌شده';
  assert.throws(() => mergeSnapshotForUser(base, view, user, [A]), { status: 403 });
});

test('storekeeper without assigned warehouses is denied instead of receiving an unfiltered snapshot', () => {
  assert.throws(() => projectSnapshotForUser(base, user, []), { status: 403 });
});

test('storekeeper cannot create a new transfer involving an unassigned warehouse', () => {
  const view = projectSnapshotForUser(base, user, [A]);
  view.transferState.records.push({ id: 't-new', source: A, destination: B });
  assert.throws(() => mergeSnapshotForUser(base, view, user, [A]), { status: 403 });
});

test('storekeeper cannot overwrite server-owned nested state outside scoped collections', () => {
  const snapshot = structuredClone(base);
  snapshot.machineState.maintenance = [{ id: 'maint-1', note: 'manager-only' }];
  const view = projectSnapshotForUser(snapshot, user, [A]);
  view.machineState.maintenance = [];
  view.stocktakeState.activeId = 'forged';
  const merged = mergeSnapshotForUser(snapshot, view, user, [A]);
  assert.deepEqual(merged.machineState.maintenance, [{ id: 'maint-1', note: 'manager-only' }]);
  assert.equal(merged.stocktakeState.activeId, 's-b');
});
