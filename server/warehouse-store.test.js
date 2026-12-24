import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { initializeWarehouseStore, syncWarehouseStore, loadWarehouseStore } from './warehouse-store.js';

const A = 'انبار سوخت';
const B = 'انبار قطعات سنگ‌شکن';

function fixture() {
  const db = new Database(':memory:');
  const snapshot = {
    inventoryDocState: { receipt: [{ id: 'r-a', store: A }, { id: 'r-b', store: B }], issue: [{ id: 'i-a', store: A }, { id: 'i-b', store: B }] },
    stockRequestState: [{ id: 'q-a', store: A }, { id: 'q-b', store: B }],
    machineState: { machines: [{ id: 'm1' }], usage: [{ id: 'u-a', store: A }, { id: 'u-b', store: B }] },
    fuelOilState: { records: [{ id: 'f-a', store: A }, { id: 'f-b', store: B }] },
    stocktakeState: { sessions: [{ id: 's-a', store: A }, { id: 's-b', store: B }] },
    transferState: { records: [{ id: 't1', source: A, destination: B }, { id: 't2', source: B, destination: B }] }
  };
  initializeWarehouseStore(db, snapshot);
  return { db, snapshot };
}

test('warehouse documents are persisted as separate rows per authorized warehouse', () => {
  const { db } = fixture();
  const rows = db.prepare('SELECT warehouse,document_type,document_id FROM warehouse_documents ORDER BY document_type,warehouse,document_id').all();
  assert.ok(rows.some(x => x.warehouse === A && x.document_id === 'r-a'));
  assert.ok(rows.some(x => x.warehouse === B && x.document_id === 'r-b'));
  assert.equal(rows.filter(x => x.document_type === 'transfer' && x.document_id === 't1').length, 2);
  db.close();
});

test('warehouse reads use SQL warehouse filters and deduplicate transfers', () => {
  const { db, snapshot } = fixture();
  const view = loadWarehouseStore(db, snapshot, [A]);
  assert.deepEqual(view.inventoryDocState.receipt.map(x => x.id), ['r-a']);
  assert.deepEqual(view.inventoryDocState.issue.map(x => x.id), ['i-a']);
  assert.deepEqual(view.stockRequestState.map(x => x.id), ['q-a']);
  assert.deepEqual(view.machineState.usage.map(x => x.id), ['u-a']);
  assert.deepEqual(view.fuelOilState.records.map(x => x.id), ['f-a']);
  assert.deepEqual(view.stocktakeState.sessions.map(x => x.id), ['s-a']);
  assert.deepEqual(view.transferState.records.map(x => x.id), ['t1']);
  db.close();
});

test('warehouse store synchronization is idempotent and removes deleted documents transactionally', () => {
  const { db, snapshot } = fixture();
  snapshot.inventoryDocState.receipt = snapshot.inventoryDocState.receipt.filter(x => x.id !== 'r-a');
  const sync = db.transaction(() => syncWarehouseStore(db, snapshot));
  sync(); sync();
  assert.equal(db.prepare('SELECT COUNT(*) n FROM warehouse_documents WHERE document_type=? AND document_id=?').get('receipt','r-a').n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM warehouse_documents WHERE document_type=?').get('receipt').n, 1);
  db.close();
});
