import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { initializeStockLedger, createStockTransaction, getStockBalances } from './stock-ledger.js';
import {
  initializeProcurement, createSupplier, createPurchaseOrder, getPurchaseOrder, approvePurchaseOrder,
  receivePurchaseOrder, createStockReservation, closeStockReservation,
  validateUnreservedOutflow, createStockReturn, approveStockReturn, postStockReturn, listStockReservations
} from './procurement.js';

const W = 'انبار سوخت';
const warehouses = [W,'انبار روغن و گریس و فیلتر','انبار ابزارآلات و برق و تأسیسات','انبار قطعات سنگ‌شکن','انبار قطعات مستعمل'];
const items = [{code:'D1',name:'گازوئیل',unit:'لیتر'}];

function setup(quantity=10) {
  const db=new Database(':memory:');
  db.exec(`CREATE TABLE users(id INTEGER PRIMARY KEY,username TEXT NOT NULL,full_name TEXT NOT NULL,phone TEXT NOT NULL DEFAULT '',role TEXT NOT NULL,password_hash TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1,must_change_password INTEGER NOT NULL DEFAULT 1,created_at TEXT DEFAULT CURRENT_TIMESTAMP,updated_at TEXT DEFAULT CURRENT_TIMESTAMP);`);
  db.prepare("INSERT INTO users(id,username,full_name,role,password_hash) VALUES(1,'store-a','انباردار','storekeeper','x'),(2,'manager','مدیر','manager','x')").run();
  initializeStockLedger(db); initializeProcurement(db);
  if(quantity>0)createStockTransaction(db,{sourceType:'opening_balance',sourceId:'opening',documentNo:'OPEN',date:'1405/01/01',lines:[{itemCode:'D1',itemName:'گازوئیل',unit:'لیتر',warehouse:W,direction:'IN',quantity,unitCost:100}]},2);
  return db;
}

test('purchase order requires approval by a different user and receives stock through ledger', () => {
  const db=setup(0);
  const supplier=createSupplier(db,{code:'SUP-1',name:'تأمین‌کننده اول',phone:'021000'},2);
  const order=createPurchaseOrder(db,{supplierId:supplier.id,warehouse:W,orderDate:'1405/01/02',expectedDate:'1405/01/05',lines:[{itemCode:'D1',quantity:10,unitCost:120}]},1,warehouses,items);
  assert.equal(order.status,'pending_approval');
  assert.throws(()=>approvePurchaseOrder(db,order.id,1),{status:403});
  approvePurchaseOrder(db,order.id,2);
  const line=order.lines[0];
  const first=receivePurchaseOrder(db,order.id,{receiptNo:'PR-1',date:'1405/01/05',lines:[{lineId:line.id,quantity:4}]},2);
  assert.equal(first.status,'partially_received');
  assert.equal(getStockBalances(db,{itemCode:'D1',warehouse:W})[0].balance,4);
  const second=receivePurchaseOrder(db,order.id,{receiptNo:'PR-2',date:'1405/01/06',lines:[{lineId:line.id,quantity:6}]},2);
  assert.equal(second.status,'received');
  assert.equal(getStockBalances(db,{itemCode:'D1',warehouse:W})[0].balance,10);
  db.close();
});

test('machine-linked purchase invoice is stored with its stock receipt and machine allocation', () => {
  const db=setup(0);
  const supplier=createSupplier(db,{code:'SUP-M1',name:'قطعه‌فروش ماشین'},2);
  const machines=[{id:'M-001',name:'لودر شماره ۱'}];
  const order=createPurchaseOrder(db,{supplierId:supplier.id,warehouse:W,orderDate:'1405/01/02',lines:[{itemCode:'D1',quantity:2,unitCost:150,machineId:'M-001'}]},1,warehouses,items,machines);
  assert.equal(order.lines[0].machine_id,'M-001');
  approvePurchaseOrder(db,order.id,2);
  const received=receivePurchaseOrder(db,order.id,{receiptNo:'PR-M1',date:'1405/01/05',invoiceNo:'INV-M1',invoiceDate:'1405/01/04',invoiceAmount:350,lines:[{lineId:order.lines[0].id,quantity:2}]},2);
  assert.equal(received.invoiceNo,'INV-M1');
  const saved=getPurchaseOrder(db,order.id);
  assert.equal(saved.receipts[0].invoice_no,'INV-M1');
  assert.equal(saved.receipts[0].invoice_date,'1405/01/04');
  assert.equal(saved.receipts[0].invoice_amount,350);
  assert.equal(saved.receipts[0].lines[0].machine_id,'M-001');
  assert.throws(()=>receivePurchaseOrder(db,order.id,{receiptNo:'PR-M2',date:'1405/01/06',invoiceNo:'INV-M2',invoiceDate:'1405/01/05',invoiceAmount:0,lines:[{lineId:order.lines[0].id,quantity:1}]},2),{status:400});
  db.close();
});

test('reservations are atomic and prevent two users from reserving the same available stock', () => {
  const db=setup(10);
  const first=createStockReservation(db,{sourceType:'requisition',sourceId:'REQ-1',itemCode:'D1',warehouse:W,quantity:6},1,warehouses);
  assert.equal(first.status,'active');
  assert.throws(()=>createStockReservation(db,{sourceType:'requisition',sourceId:'REQ-2',itemCode:'D1',warehouse:W,quantity:5},2,warehouses),{status:409});
  assert.equal(listStockReservations(db,[W]).length,1);
  assert.throws(()=>validateUnreservedOutflow(db,[{itemCode:'D1',warehouse:W,direction:'OUT',quantity:5}],'issue','ISS-1'),{status:409});
  closeStockReservation(db,first.id,2,'released');
  assert.doesNotThrow(()=>validateUnreservedOutflow(db,[{itemCode:'D1',warehouse:W,direction:'OUT',quantity:10}],'issue','ISS-1'));
  db.close();
});

test('stock returns create auditable IN/OUT ledger transactions', () => {
  const db=setup(10);
  const returned=createStockReturn(db,{returnType:'from_consumer',warehouse:W,date:'1405/01/03',referenceNo:'ISS-OLD',lines:[{itemCode:'D1',quantity:2}]},1,warehouses,items);
  assert.throws(()=>postStockReturn(db,returned.id,1),{status:409});
  assert.throws(()=>approveStockReturn(db,returned.id,1),{status:403});
  approveStockReturn(db,returned.id,2);
  const posted=postStockReturn(db,returned.id,2);
  assert.equal(posted.return.status,'posted');
  assert.equal(getStockBalances(db,{itemCode:'D1',warehouse:W})[0].balance,12);
  const toSupplier=createStockReturn(db,{returnType:'to_supplier',warehouse:W,date:'1405/01/04',referenceNo:'SUP-RETURN-1',lines:[{itemCode:'D1',quantity:3}]},1,warehouses,items);
  approveStockReturn(db,toSupplier.id,2);
  postStockReturn(db,toSupplier.id,2);
  assert.equal(getStockBalances(db,{itemCode:'D1',warehouse:W})[0].balance,9);
  db.close();
});

test('purchase order rejects unknown warehouses, invalid Jalali dates and duplicate item lines', () => {
  const db=setup(0);
  const supplier=createSupplier(db,{code:'SUP-2',name:'تأمین‌کننده دوم'},2);
  assert.throws(()=>createPurchaseOrder(db,{supplierId:supplier.id,warehouse:'انبار نامعتبر',orderDate:'1405/01/01',lines:[{itemCode:'D1',quantity:1,unitCost:1}]},1,warehouses,items));
  assert.throws(()=>createPurchaseOrder(db,{supplierId:supplier.id,warehouse:W,orderDate:'1405/12/30',lines:[{itemCode:'D1',quantity:1,unitCost:1}]},1,warehouses,items));
  assert.throws(()=>createPurchaseOrder(db,{supplierId:supplier.id,warehouse:W,orderDate:'1405/01/01',lines:[{itemCode:'D1',quantity:1,unitCost:1},{itemCode:'D1',quantity:2,unitCost:1}]},1,warehouses,items));
  db.close();
});
