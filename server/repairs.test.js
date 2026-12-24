import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { initializeStockLedger, createStockTransaction, getStockBalances } from './stock-ledger.js';
import { initializeRepairs, createRepairOrder, approveRepairOrder, dispatchRepairOrder, receiveRepairOrder } from './repairs.js';

const W='انبار قطعات سنگ‌شکن';
const warehouses=[W,'انبار سوخت','انبار روغن و گریس و فیلتر','انبار ابزارآلات و برق و تأسیسات','انبار قطعات مستعمل'];
const items=[{code:'BRG-1',name:'بلبرینگ',unit:'عدد'}];
function setup(){
 const db=new Database(':memory:');
 db.exec(`CREATE TABLE users(id INTEGER PRIMARY KEY,username TEXT NOT NULL,full_name TEXT NOT NULL,phone TEXT NOT NULL DEFAULT '',role TEXT NOT NULL,password_hash TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1,must_change_password INTEGER NOT NULL DEFAULT 1,created_at TEXT DEFAULT CURRENT_TIMESTAMP,updated_at TEXT DEFAULT CURRENT_TIMESTAMP);`);
 db.prepare("INSERT INTO users(id,username,full_name,role,password_hash) VALUES(1,'store','انباردار','storekeeper','x'),(2,'manager','مدیر','manager','x')").run();
 initializeStockLedger(db);initializeRepairs(db);
 createStockTransaction(db,{sourceType:'opening_balance',sourceId:'open',documentNo:'OPEN',date:'1405/01/01',lines:[{itemCode:'BRG-1',itemName:'بلبرینگ',unit:'عدد',warehouse:W,direction:'IN',quantity:8,unitCost:500}]},2);
 return db;
}
function request(db){return createRepairOrder(db,{warehouse:W,date:'1405/01/02',assetName:'سنگ‌شکن شماره ۱',faultDescription:'صدای غیرعادی و خرابی بلبرینگ',requesterName:'اپراتور شیفت',workshopName:'تعمیرگاه مرکزی',lines:[{itemCode:'BRG-1',quantity:2}]},1,warehouses,items);}

test('repair case keeps a stable machine reference for its invoices and history',()=>{
 const db=setup(),machine={id:'M-REPAIR-1',name:'سنگ‌شکن شماره ۱'};
 const order=createRepairOrder(db,{warehouse:W,date:'1405/01/02',machineId:machine.id,faultDescription:'خرابی بلبرینگ',requesterName:'اپراتور',workshopName:'تعمیرگاه',lines:[{itemCode:'BRG-1',quantity:1}]},1,warehouses,items,[machine]);
 assert.equal(order.machine_id,machine.id);
 assert.equal(order.asset_name,machine.name);
 db.close();
});

test('repair request approval is separated from creation and dispatch reduces stock once',()=>{
 const db=setup(),order=request(db);
 assert.equal(order.status,'pending_approval');
 assert.throws(()=>approveRepairOrder(db,order.id,1),{status:403});
 approveRepairOrder(db,order.id,2);
 const sent=dispatchRepairOrder(db,order.id,{date:'1405/01/03'},1);
 assert.equal(sent.repair.status,'dispatched');
 assert.equal(getStockBalances(db,{itemCode:'BRG-1',warehouse:W})[0].balance,6);
 assert.throws(()=>dispatchRepairOrder(db,order.id,{date:'1405/01/03'},1),{status:409});
 db.close();
});

test('partial repair receipts return repaired quantity to stock and track unrepairable items separately',()=>{
 const db=setup(),order=request(db);approveRepairOrder(db,order.id,2);dispatchRepairOrder(db,order.id,{date:'1405/01/03'},1);
 const line=order.lines[0];
 const first=receiveRepairOrder(db,order.id,{receiptNo:'RR-1',date:'1405/01/05',repairCost:250000,invoiceNo:'INV-OLD-TEST',invoiceDate:'1405/01/04',paymentMethod:'cash',paymentAccount:'صندوق معدن',lines:[{lineId:line.id,quantity:1,condition:'repaired'}]},1);
 assert.equal(first.repair.status,'partially_returned');
 assert.equal(first.repair.lines[0].accepted_quantity,1);
 assert.equal(getStockBalances(db,{itemCode:'BRG-1',warehouse:W})[0].balance,7);
 const second=receiveRepairOrder(db,order.id,{receiptNo:'RR-2',date:'1405/01/06',lines:[{lineId:line.id,quantity:1,condition:'unrepairable'}]},1);
 assert.equal(second.repair.status,'completed');
 assert.equal(second.repair.lines[0].received_quantity,2);
 assert.equal(second.repair.lines[0].accepted_quantity,1);
 assert.equal(getStockBalances(db,{itemCode:'BRG-1',warehouse:W})[0].balance,7);
 db.close();
});

test('repair receipt rejects quantities beyond outstanding dispatch and duplicate receipt numbers',()=>{
 const db=setup(),order=request(db);approveRepairOrder(db,order.id,2);dispatchRepairOrder(db,order.id,{date:'1405/01/03'},1);
 const line=order.lines[0];
 assert.throws(()=>receiveRepairOrder(db,order.id,{receiptNo:'RR-X',date:'1405/01/05',lines:[{lineId:line.id,quantity:3,condition:'repaired'}]},1),{status:400});
 receiveRepairOrder(db,order.id,{receiptNo:'RR-X',date:'1405/01/05',lines:[{lineId:line.id,quantity:1,condition:'repaired'}]},1);
 assert.throws(()=>receiveRepairOrder(db,order.id,{receiptNo:'RR-X',date:'1405/01/06',lines:[{lineId:line.id,quantity:1,condition:'repaired'}]},1),{status:409});
 db.close();
});


test('paid repair invoice creates one balanced expense voucher atomically',()=>{
 const db=setup(),order=request(db);approveRepairOrder(db,order.id,2);dispatchRepairOrder(db,order.id,{date:'1405/01/03'},1);
 const line=order.lines[0];
 const result=receiveRepairOrder(db,order.id,{receiptNo:'RR-PAID',date:'1405/01/05',repairCost:250000,invoiceNo:'INV-77',invoiceDate:'1405/01/04',paymentMethod:'bank',paymentAccount:'بانک ملت - حساب جاری',lines:[{lineId:line.id,quantity:1,condition:'repaired'}]},1);
 const voucher=result.repair.receipts.find(x=>x.receipt_no==='RR-PAID').voucher;
 assert.ok(voucher);
 assert.equal(voucher.amount,250000);
 assert.equal(voucher.lines.length,2);
 assert.equal(voucher.lines.reduce((n,x)=>n+x.debit,0),250000);
 assert.equal(voucher.lines.reduce((n,x)=>n+x.credit,0),250000);
 assert.equal(voucher.lines[0].account_title,'هزینه تعمیر و نگهداری ماشین‌آلات');
 assert.equal(voucher.lines[1].account_title,'بانک - بانک ملت - حساب جاری');
 assert.throws(()=>receiveRepairOrder(db,order.id,{receiptNo:'RR-PAID-DUP',date:'1405/01/06',repairCost:250000,invoiceNo:'INV-77',invoiceDate:'1405/01/04',paymentMethod:'bank',paymentAccount:'بانک ملت - حساب جاری',lines:[{lineId:line.id,quantity:1,condition:'repaired'}]},1),{status:409});
 db.close();
});

test('positive repair cost requires invoice and payment details; zero cost creates no voucher',()=>{
 const db=setup(),order=request(db);approveRepairOrder(db,order.id,2);dispatchRepairOrder(db,order.id,{date:'1405/01/03'},1);
 const line=order.lines[0];
 assert.throws(()=>receiveRepairOrder(db,order.id,{receiptNo:'RR-MISSING',date:'1405/01/05',repairCost:1000,lines:[{lineId:line.id,quantity:1,condition:'repaired'}]},1),{status:400});
 const result=receiveRepairOrder(db,order.id,{receiptNo:'RR-FREE',date:'1405/01/05',repairCost:0,lines:[{lineId:line.id,quantity:1,condition:'repaired'}]},1);
 assert.equal(result.repair.receipts[0].voucher,null);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM repair_expense_vouchers').get().n,0);
 db.close();
});
