import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { initializeDocumentStore, migrateLegacyStockDocuments } from './document-store.js';

function setup() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE records(id TEXT PRIMARY KEY,module TEXT NOT NULL,data_json TEXT NOT NULL);
    INSERT INTO records(id,module,data_json) VALUES
      ('singleton','app-state','{"snapshot":{"inventoryDocState":{"receipt":[{"id":"r1","no":"R-1","date":"1405/01/01","status":"تأیید شده","store":"انبار مرکزی","lines":[{"code":"A","qty":2}]}],"issue":[{"id":"i1","no":"I-1","store":"انبار مرکزی"}]},"transferState":{"records":[{"id":"t1","no":"T-1","source":"مرکزی","destination":"کارگاه","status":"completed"}]},"machineState":{"usage":[{"id":"m1","no":"M-1"}]},"fuelOilState":{"records":[{"id":"f1","no":"F-1"}]},"stocktakeState":{"sessions":[{"id":"s1","no":"S-1"}]}}}');
  `);
  initializeDocumentStore(db);
  return db;
}

test('legacy documents migrate once without modifying the source snapshot', () => {
  const db = setup();
  const before = db.prepare("SELECT data_json FROM records WHERE id='singleton'").get().data_json;
  const first = migrateLegacyStockDocuments(db);
  const second = migrateLegacyStockDocuments(db);
  assert.deepEqual(first, { migrated:true, imported:6 });
  assert.deepEqual(second, { migrated:false, imported:0 });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM stock_documents').get().n, 6);
  assert.equal(db.prepare("SELECT warehouse FROM stock_documents WHERE document_type='receipt' AND document_id='r1'").get().warehouse, 'انبار مرکزی');
  assert.equal(db.prepare("SELECT data_json FROM records WHERE id='singleton'").get().data_json, before);
  db.close();
});

test('migration skips malformed rows and tolerates a missing legacy singleton', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE records(id TEXT PRIMARY KEY,module TEXT NOT NULL,data_json TEXT NOT NULL)');
  const result = migrateLegacyStockDocuments(db);
  assert.deepEqual(result, { migrated:true, imported:0 });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM stock_documents').get().n, 0);
  db.close();
});
