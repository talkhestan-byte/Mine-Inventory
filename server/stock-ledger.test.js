import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { initializeStockLedger, migrateSnapshotOpeningBalances, createStockTransaction, getStockBalances, getStockValuation, listStockMovements } from './stock-ledger.js';
import { validateSnapshotStockBalances } from './stock-snapshot-guard.js';

function setup() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE users(id INTEGER PRIMARY KEY,username TEXT,role TEXT,active INTEGER);
    CREATE TABLE records(id TEXT PRIMARY KEY,module TEXT,data_json TEXT);
    INSERT INTO users(id,username,role,active) VALUES(1,'manager','manager',1);
  `);
  initializeStockLedger(db);
  return db;
}

test('migrates existing snapshot balances once without changing source records', () => {
  const db = setup();
  const snapshot = { snapshot: { masterState: { items: [
    { code:'A-1', name:'فیلتر', unit:'عدد', stockByStore:{ 'انبار مرکزی':12, 'انبار ابزار':3 } },
    { code:'B-2', name:'روغن', unit:'لیتر', stockByStore:{ 'انبار سوخت':0 } }
  ] } } };
  db.prepare('INSERT INTO records(id,module,data_json) VALUES(?,?,?)').run('singleton','app-state',JSON.stringify(snapshot));
  const before = db.prepare('SELECT data_json FROM records WHERE id=?').get('singleton').data_json;
  const first = migrateSnapshotOpeningBalances(db);
  const second = migrateSnapshotOpeningBalances(db);
  assert.equal(first.migrated,true);
  assert.equal(first.lines,2);
  assert.equal(second.alreadyMigrated,true);
  assert.equal(db.prepare('SELECT data_json FROM records WHERE id=?').get('singleton').data_json,before);
  assert.equal(getStockBalances(db).reduce((sum,row)=>sum+row.balance,0),15);
  db.close();
});

test('records an atomic receipt and blocks an issue beyond available stock', () => {
  const db = setup();
  createStockTransaction(db,{sourceType:'opening_balance',sourceId:'initial',date:'1405/01/01',lines:[
    {itemCode:'A',itemName:'فیلتر',unit:'عدد',warehouse:'انبار مرکزی',direction:'IN',quantity:10}
  ]},1);
  createStockTransaction(db,{sourceType:'receipt',sourceId:'RC-1',documentNo:'RC-1',date:'1405/01/02',lines:[
    {itemCode:'A',itemName:'فیلتر',unit:'عدد',warehouse:'انبار مرکزی',direction:'IN',quantity:5}
  ]},1);
  assert.throws(()=>createStockTransaction(db,{sourceType:'issue',sourceId:'IS-1',date:'1405/01/03',lines:[
    {itemCode:'A',itemName:'فیلتر',unit:'عدد',warehouse:'انبار مرکزی',direction:'OUT',quantity:16}
  ]},1),{status:409});
  assert.equal(getStockBalances(db)[0].balance,15);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM stock_transactions').get().n,2);
  db.close();
});

test('prevents duplicate document posting', () => {
  const db = setup();
  const input={sourceType:'receipt',sourceId:'RC-unique',date:'1405/01/02',lines:[
    {itemCode:'A',itemName:'فیلتر',unit:'عدد',warehouse:'انبار مرکزی',direction:'IN',quantity:2}
  ]};
  createStockTransaction(db,input,1);
  const retry = createStockTransaction(db,input,1);
  assert.equal(retry.duplicate,true);
  assert.throws(()=>createStockTransaction(db,{...input,documentNo:'تغییر یافته'},1),{status:409});
  assert.equal(getStockBalances(db)[0].balance,2);
  db.close();
});

test('rejects direct snapshot stock edits that do not match the central ledger', () => {
  const ledger = [{itemCode:'A',warehouse:'انبار مرکزی',balance:7}];
  assert.equal(validateSnapshotStockBalances({masterState:{items:[{code:'A',stockByStore:{'انبار مرکزی':7}}]}},ledger),true);
  assert.throws(()=>validateSnapshotStockBalances({masterState:{items:[{code:'A',stockByStore:{'انبار مرکزی':8}}]}},ledger),{status:409});
  assert.throws(()=>validateSnapshotStockBalances({masterState:{items:[]}},ledger),{status:409});
});

test('warehouse filters constrain balances, valuation and movements to assigned locations', () => {
  const db=setup();
  createStockTransaction(db,{sourceType:'receipt',sourceId:'scope-a',date:'1405/01/01',lines:[
    {itemCode:'A',itemName:'فیلتر',unit:'عدد',warehouse:'انبار مجاز',direction:'IN',quantity:4,unitCost:10}
  ]},1);
  createStockTransaction(db,{sourceType:'receipt',sourceId:'scope-b',date:'1405/01/02',lines:[
    {itemCode:'A',itemName:'فیلتر',unit:'عدد',warehouse:'انبار غیرمجاز',direction:'IN',quantity:9,unitCost:20}
  ]},1);
  const scope={warehouses:['انبار مجاز']};
  assert.deepEqual(getStockBalances(db,scope).map(x=>x.warehouse),['انبار مجاز']);
  assert.deepEqual(getStockValuation(db,scope).map(x=>x.warehouse),['انبار مجاز']);
  assert.deepEqual(listStockMovements(db,scope).map(x=>x.warehouse),['انبار مجاز']);
  assert.equal(getStockBalances(db,{warehouses:[]}).length,0);
  db.close();
});

test('moving-average valuation follows receipts, issues and inter-warehouse transfers', () => {
  const db = setup();
  createStockTransaction(db,{sourceType:'receipt',sourceId:'cost-r1',date:'1405/01/01',lines:[
    {itemCode:'A',itemName:'فیلتر',unit:'عدد',warehouse:'انبار مبدأ',direction:'IN',quantity:10,unitCost:100}
  ]},1);
  createStockTransaction(db,{sourceType:'receipt',sourceId:'cost-r2',date:'1405/01/02',lines:[
    {itemCode:'A',itemName:'فیلتر',unit:'عدد',warehouse:'انبار مبدأ',direction:'IN',quantity:10,unitCost:200}
  ]},1);
  const issue={sourceType:'issue',sourceId:'cost-i1',date:'1405/01/03',lines:[
    {itemCode:'A',itemName:'فیلتر',unit:'عدد',warehouse:'انبار مبدأ',direction:'OUT',quantity:5}
  ]};
  createStockTransaction(db,issue,1);
  assert.equal(db.prepare("SELECT unit_cost FROM stock_movements WHERE transaction_id=(SELECT id FROM stock_transactions WHERE source_id='cost-i1')").get().unit_cost,150);
  assert.equal(createStockTransaction(db,issue,1).duplicate,true);
  createStockTransaction(db,{sourceType:'transfer',sourceId:'cost-t1',date:'1405/01/04',lines:[
    {itemCode:'A',itemName:'فیلتر',unit:'عدد',warehouse:'انبار مبدأ',direction:'OUT',quantity:5},
    {itemCode:'A',itemName:'فیلتر',unit:'عدد',warehouse:'انبار مقصد',direction:'IN',quantity:5}
  ]},1);
  const values=getStockValuation(db);
  const source=values.find(x=>x.warehouse==='انبار مبدأ');
  const destination=values.find(x=>x.warehouse==='انبار مقصد');
  assert.equal(source.balance,10);
  assert.equal(source.averageUnitCost,150);
  assert.equal(source.inventoryValue,1500);
  assert.equal(destination.balance,5);
  assert.equal(destination.averageUnitCost,150);
  assert.equal(destination.inventoryValue,750);
  db.close();
});

test('rejects backdated movements that would invalidate moving-average cost history', () => {
  const db = setup();
  createStockTransaction(db,{sourceType:'receipt',sourceId:'chron-r2',date:'1405/01/02',lines:[
    {itemCode:'A',itemName:'فیلتر',unit:'عدد',warehouse:'انبار مرکزی',direction:'IN',quantity:10,unitCost:200}
  ]},1);
  assert.throws(()=>createStockTransaction(db,{sourceType:'receipt',sourceId:'chron-r1',date:'1405/01/01',lines:[
    {itemCode:'A',itemName:'فیلتر',unit:'عدد',warehouse:'انبار مرکزی',direction:'IN',quantity:10,unitCost:100}
  ]},1),{status:409});
  assert.equal(getStockBalances(db)[0].balance,10);
  assert.equal(getStockValuation(db)[0].averageUnitCost,200);
  db.close();
});

test('accepts same-day postings and canonicalizes single-digit Jalali dates', () => {
  const db = setup();
  createStockTransaction(db,{sourceType:'receipt',sourceId:'same-day-1',date:'1405/1/2',lines:[
    {itemCode:'A',itemName:'فیلتر',unit:'عدد',warehouse:'انبار مرکزی',direction:'IN',quantity:2,unitCost:100}
  ]},1);
  createStockTransaction(db,{sourceType:'receipt',sourceId:'same-day-2',date:'1405/01/02',lines:[
    {itemCode:'A',itemName:'فیلتر',unit:'عدد',warehouse:'انبار مرکزی',direction:'IN',quantity:2,unitCost:200}
  ]},1);
  assert.equal(getStockBalances(db)[0].balance,4);
  assert.equal(getStockValuation(db)[0].averageUnitCost,150);
  db.close();
});

test('opening balance can only initialize an empty ledger once', () => {
  const db = setup();
  createStockTransaction(db,{sourceType:'opening_balance',sourceId:'opening-first',date:'1405/01/01',lines:[
    {itemCode:'A',itemName:'فیلتر',unit:'عدد',warehouse:'انبار مرکزی',direction:'IN',quantity:5}
  ]},1);
  assert.throws(()=>createStockTransaction(db,{sourceType:'opening_balance',sourceId:'opening-second',date:'1405/01/01',lines:[
    {itemCode:'A',itemName:'فیلتر',unit:'عدد',warehouse:'انبار مرکزی',direction:'IN',quantity:3}
  ]},1),{status:409});
  assert.equal(getStockBalances(db)[0].balance,5);
  assert.throws(()=>createStockTransaction(db,{sourceType:'reversal',sourceId:'manual-reversal',date:'1405/01/02',lines:[
    {itemCode:'A',itemName:'فیلتر',unit:'عدد',warehouse:'انبار مرکزی',direction:'IN',quantity:3}
  ]},1),{status:400});
  db.close();
});

test('chronological checks normalize legacy Persian-digit ledger dates', () => {
  const db = setup();
  createStockTransaction(db,{sourceType:'opening_balance',sourceId:'legacy-digit-opening',date:'1405/01/01',lines:[
    {itemCode:'A',itemName:'فیلتر',unit:'عدد',warehouse:'انبار مرکزی',direction:'IN',quantity:5}
  ]},1);
  db.prepare("UPDATE stock_transactions SET movement_date='۱۴۰۵/۰۱/۰۱' WHERE source_id='legacy-digit-opening'").run();
  assert.doesNotThrow(()=>createStockTransaction(db,{sourceType:'receipt',sourceId:'after-legacy-date',date:'1405/01/02',lines:[
    {itemCode:'A',itemName:'فیلتر',unit:'عدد',warehouse:'انبار مرکزی',direction:'IN',quantity:2}
  ]},1));
  assert.equal(getStockBalances(db)[0].balance,7);
  db.close();
});
