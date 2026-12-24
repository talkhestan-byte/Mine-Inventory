import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { listWorkflowEvents } from './workflow-access.js';

test('workflow events are restricted to the storekeeper assigned warehouses', () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE audit_logs(id INTEGER PRIMARY KEY,username TEXT,action TEXT,module TEXT,record_id TEXT,details TEXT,created_at TEXT);
    CREATE TABLE warehouse_documents(warehouse TEXT,document_type TEXT,document_id TEXT,data_json TEXT,updated_at TEXT,
      PRIMARY KEY(warehouse,document_type,document_id));
  `);
  const addEvent = db.prepare("INSERT INTO audit_logs(username,action,module,record_id,details,created_at) VALUES(?,?,?,?,?,?)");
  addEvent.run('manager','workflow_transition','receipt','r-a','انبار مجاز','2026-12-24');
  addEvent.run('manager','workflow_transition','receipt','r-b','انبار غیرمجاز','2026-12-24');
  addEvent.run('manager','workflow_transition','transfer','t-ab','انتقال مرتبط با انبار مجاز','2026-12-24');
  addEvent.run('manager','login','auth','u-1','رویداد امنیتی','2026-12-24');
  const addDoc = db.prepare('INSERT INTO warehouse_documents(warehouse,document_type,document_id,data_json) VALUES(?,?,?,?)');
  addDoc.run('انبار سوخت','receipt','r-a','{}');
  addDoc.run('انبار قطعات سنگ‌شکن','receipt','r-b','{}');
  addDoc.run('انبار سوخت','transfer','t-ab','{}');
  addDoc.run('انبار قطعات سنگ‌شکن','transfer','t-ab','{}');

  const scoped = listWorkflowEvents(db,{role:'storekeeper'},['انبار سوخت']);
  assert.deepEqual(scoped.map(row=>row.documentId),['t-ab','r-a']);
  assert.deepEqual(listWorkflowEvents(db,'storekeeper',[]),[]);
  assert.equal(listWorkflowEvents(db,'accountant',[]).length,3);
  assert.equal(listWorkflowEvents(db,'manager',[],1).length,1);
  db.close();
});
