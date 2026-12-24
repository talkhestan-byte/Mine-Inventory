import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { initializeAccounting, registerAccountingRoutes } from './accounting.js';

function setup(){
  const db=new Database(':memory:');
  db.exec("CREATE TABLE users(id INTEGER PRIMARY KEY,full_name TEXT NOT NULL); INSERT INTO users VALUES(1,'Manager'),(2,'Accountant'),(3,'Storekeeper');");
  initializeAccounting(db);
  const routes=new Map(),app={get:(p,...h)=>routes.set('GET '+p,h.at(-1)),post:(p,...h)=>routes.set('POST '+p,h.at(-1))};
  registerAccountingRoutes(app,{db,auth:(req,res,next)=>next(),audit:()=>{},isValidJalaliDate:v=>String(v).length===10&&String(v)[4]==='/'&&String(v)[7]==='/',normalizeJalaliDate:v=>String(v||'').replace(/[۰-۹]/g,d=>'۰۱۲۳۴۵۶۷۸۹'.indexOf(d)).replace(/[٠-٩]/g,d=>'٠١٢٣٤٥٦٧٨٩'.indexOf(d))});
  async function call(method,path,{user=1,body={},query={},params={}}={}){
    const handler=routes.get(method+' '+path);assert.ok(handler,'route not found: '+method+' '+path);
    const res={code:200,data:null,status(n){this.code=n;return this;},json(v){this.data=v;return this;}};
    await handler({user:{id:user,role:user===1?'manager':user===2?'accountant':'storekeeper'},body,query,params},res);
    return res;
  }
  return {db,call};
}

test('rejects unbalanced manual journals',async()=>{
 const {db,call}=setup();
 await call('POST','/api/accounting/periods',{body:{id:'FY1405',title:'۱۴۰۵',startDate:'۱۴۰۵/۰۱/۰۱',endDate:'۱۴۰۵/۱۲/۲۹'}});
 const r=await call('POST','/api/accounting/journals',{body:{number:'J1',entryDate:'۱۴۰۵/۰۱/۰۱',fiscalPeriodId:'FY1405',description:'test',lines:[{accountCode:'111',debit:100,credit:0},{accountCode:'31',debit:0,credit:90}]}});
 assert.equal(r.code,400);db.close();
});

test('opening balances create one balanced posted journal and reject duplicates',async()=>{
 const {db,call}=setup();
 await call('POST','/api/accounting/periods',{body:{id:'FY1405',title:'۱۴۰۵',startDate:'۱۴۰۵/۰۱/۰۱',endDate:'۱۴۰۵/۱۲/۲۹'}});
 const payload={fiscalPeriodId:'FY1405',entryDate:'۱۴۰۵/۰۱/۰۱',lines:[{accountCode:'111',debit:5000,credit:0}]};
 const r=await call('POST','/api/accounting/opening-balances',{body:payload});
 assert.equal(r.code,201);assert.equal(r.data.totalDebit,r.data.totalCredit);
 const rows=db.prepare("SELECT status,source_module FROM acc_journals").all();
 assert.deepEqual(rows,[{status:'posted',source_module:'opening-balance'}]);
 const duplicate=await call('POST','/api/accounting/opening-balances',{body:payload});
 assert.equal(duplicate.code,409);db.close();
});

test('only manager can post a journal and drafts stay out of reports',async()=>{
 const {db,call}=setup();
 await call('POST','/api/accounting/periods',{body:{id:'FY1405',title:'۱۴۰۵',startDate:'۱۴۰۵/۰۱/۰۱',endDate:'۱۴۰۵/۱۲/۲۹'}});
 const created=await call('POST','/api/accounting/journals',{user:2,body:{number:'J2',entryDate:'۱۴۰۵/۰۱/۰۱',fiscalPeriodId:'FY1405',description:'test',lines:[{accountCode:'111',debit:100,credit:0},{accountCode:'31',debit:0,credit:100}]}});
 assert.equal(created.code,201);
 const draft=db.prepare("SELECT id FROM acc_journals WHERE number='J2'").get();
 const forbidden=await call('POST','/api/accounting/journals/:id/post',{user:2,params:{id:draft.id}});
 assert.equal(forbidden.code,403);
 const report=await call('GET','/api/accounting/reports/trial-balance');
 assert.equal(report.data.find(x=>x.code==='111').debit,0);
 const post=await call('POST','/api/accounting/journals/:id/post',{user:1,params:{id:draft.id}});
 assert.equal(post.code,200);
 db.close();
});

test('period cannot close while a draft journal remains',async()=>{
 const {db,call}=setup();
 await call('POST','/api/accounting/periods',{body:{id:'FY1405',title:'۱۴۰۵',startDate:'۱۴۰۵/۰۱/۰۱',endDate:'۱۴۰۵/۱۲/۲۹'}});
 const created=await call('POST','/api/accounting/journals',{user:2,body:{number:'J3',entryDate:'۱۴۰۵/۰۱/۰۱',fiscalPeriodId:'FY1405',description:'draft',lines:[{accountCode:'111',debit:200,credit:0},{accountCode:'31',debit:0,credit:200}]}});
 assert.equal(created.code,201);
 const closed=await call('POST','/api/accounting/periods/:id/close',{params:{id:'FY1405'}});
 assert.equal(closed.code,409);db.close();
});

test('only manager can create an opening balance journal',async()=>{
 const {db,call}=setup();
 await call('POST','/api/accounting/periods',{body:{id:'FY1405',title:'۱۴۰۵',startDate:'۱۴۰۵/۰۱/۰۱',endDate:'۱۴۰۵/۱۲/۲۹'}});
 const r=await call('POST','/api/accounting/opening-balances',{user:2,body:{fiscalPeriodId:'FY1405',entryDate:'۱۴۰۵/۰۱/۰۱',lines:[{accountCode:'111',debit:100,credit:0}]}});
 assert.equal(r.code,403);db.close();
});

test('posted journals can only be reversed once by manager and reversal is balanced',async()=>{
 const {db,call}=setup();
 await call('POST','/api/accounting/periods',{body:{id:'FY1405',title:'۱۴۰۵',startDate:'۱۴۰۵/۰۱/۰۱',endDate:'۱۴۰۵/۱۲/۲۹'}});
 const created=await call('POST','/api/accounting/journals',{body:{number:'J-REV-1',entryDate:'۱۴۰۵/۰۱/۰۱',fiscalPeriodId:'FY1405',description:'test',lines:[{accountCode:'111',debit:700,credit:0},{accountCode:'31',debit:0,credit:700}]}});
 const original=db.prepare("SELECT id FROM acc_journals WHERE number='J-REV-1'").get();
 await call('POST','/api/accounting/journals/:id/post',{params:{id:original.id}});
 const forbidden=await call('POST','/api/accounting/journals/:id/reverse',{user:2,params:{id:original.id},body:{number:'REV-1',entryDate:'۱۴۰۵/۰۱/۰۲'}});
 assert.equal(forbidden.code,403);
 const reversed=await call('POST','/api/accounting/journals/:id/reverse',{params:{id:original.id},body:{number:'REV-1',entryDate:'۱۴۰۵/۰۱/۰۲'}});
 assert.equal(reversed.code,201);
 assert.equal(db.prepare('SELECT status FROM acc_journals WHERE id=?').get(original.id).status,'posted');
 const totals=db.prepare('SELECT SUM(debit) debit,SUM(credit) credit FROM acc_journal_lines WHERE journal_id=?').get(reversed.data.id);
 assert.equal(totals.debit,700);assert.equal(totals.credit,700);
 const duplicate=await call('POST','/api/accounting/journals/:id/reverse',{params:{id:original.id},body:{number:'REV-2',entryDate:'۱۴۰۵/۰۱/۰۳'}});
 assert.equal(duplicate.code,409);
 db.close();
});

test('rejects overlapping fiscal periods',async()=>{
 const {db,call}=setup();
 const first=await call('POST','/api/accounting/periods',{body:{id:'FY1405',title:'۱۴۰۵',startDate:'۱۴۰۵/۰۱/۰۱',endDate:'۱۴۰۵/۱۲/۲۹'}});
 assert.equal(first.code,201);
 const overlap=await call('POST','/api/accounting/periods',{body:{id:'FY1405-2',title:'بازه هم‌پوشان',startDate:'۱۴۰۵/۰۶/۰۱',endDate:'۱۴۰۶/۰۵/۳۱'}});
 assert.equal(overlap.code,409);
 db.close();
});

test('invoiced purchase receipt creates one balanced draft payable journal',async()=>{
 const {db,call}=setup();
 db.exec(`
 CREATE TABLE suppliers(id TEXT PRIMARY KEY,name TEXT NOT NULL);
 CREATE TABLE purchase_orders(id TEXT PRIMARY KEY,number TEXT NOT NULL,supplier_id TEXT NOT NULL);
 CREATE TABLE purchase_receipts(id TEXT PRIMARY KEY,order_id TEXT NOT NULL,receipt_no TEXT NOT NULL,receipt_date TEXT NOT NULL,invoice_no TEXT NOT NULL,invoice_date TEXT NOT NULL,invoice_amount REAL NOT NULL);
 INSERT INTO suppliers VALUES('SUP-1','تأمین‌کننده آزمایشی');
 INSERT INTO purchase_orders VALUES('PO-1','PO-001','SUP-1');
 INSERT INTO purchase_receipts VALUES('REC-1','PO-1','REC-001','۱۴۰۵/۰۱/۰۲','INV-001','۱۴۰۵/۰۱/۰۲',125000);
 `);
 await call('POST','/api/accounting/periods',{body:{id:'FY1405',title:'۱۴۰۵',startDate:'۱۴۰۵/۰۱/۰۱',endDate:'۱۴۰۵/۱۲/۲۹'}});
 const first=await call('POST','/api/accounting/source-documents/purchase-receipts/:id/draft',{params:{id:'REC-1'}});
 assert.equal(first.code,201);assert.equal(first.data.status,'draft');
 const sums=db.prepare('SELECT SUM(debit) debit,SUM(credit) credit FROM acc_journal_lines WHERE journal_id=?').get(first.data.id);
 assert.equal(sums.debit,125000);assert.equal(sums.credit,125000);
 const duplicate=await call('POST','/api/accounting/source-documents/purchase-receipts/:id/draft',{params:{id:'REC-1'}});
 assert.equal(duplicate.code,200);assert.equal(duplicate.data.id,first.data.id);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM acc_journals WHERE source_module='purchase-invoice'").get().n,1);
 db.close();
});

test('repair invoice creates a balanced draft only when configured payment account matches',async()=>{
 const {db,call}=setup();
 db.exec(`
 CREATE TABLE repair_orders(id TEXT PRIMARY KEY,number TEXT NOT NULL,workshop_name TEXT NOT NULL);
 CREATE TABLE repair_receipts(id TEXT PRIMARY KEY,repair_id TEXT NOT NULL,receipt_no TEXT NOT NULL,repair_cost REAL NOT NULL,invoice_no TEXT NOT NULL,invoice_date TEXT NOT NULL,payment_method TEXT NOT NULL,payment_account TEXT NOT NULL);
 INSERT INTO repair_orders VALUES('REP-1','RP-001','تعمیرگاه نمونه');
 INSERT INTO repair_receipts VALUES('RREC-1','REP-1','RRC-001',85000,'INV-R1','۱۴۰۵/۰۱/۰۳','bank','بانک معدن');
 INSERT INTO acc_cash_accounts(id,kind,title,account_number) VALUES('BANK-1','bank','بانک معدن','123456');
 `);
 await call('POST','/api/accounting/periods',{body:{id:'FY1405',title:'۱۴۰۵',startDate:'۱۴۰۵/۰۱/۰۱',endDate:'۱۴۰۵/۱۲/۲۹'}});
 const created=await call('POST','/api/accounting/source-documents/repair-receipts/:id/draft',{params:{id:'RREC-1'}});
 assert.equal(created.code,201);assert.equal(created.data.status,'draft');
 const sums=db.prepare('SELECT SUM(debit) debit,SUM(credit) credit FROM acc_journal_lines WHERE journal_id=?').get(created.data.id);
 assert.equal(sums.debit,85000);assert.equal(sums.credit,85000);
 const duplicate=await call('POST','/api/accounting/source-documents/repair-receipts/:id/draft',{params:{id:'RREC-1'}});
 assert.equal(duplicate.code,200);assert.equal(duplicate.data.id,created.data.id);
 db.close();
});

test('does not close a period before real year-end closing and opening journals exist',async()=>{
 const {db,call}=setup();
 await call('POST','/api/accounting/periods',{body:{id:'FY1405',title:'۱۴۰۵',startDate:'۱۴۰۵/۰۱/۰۱',endDate:'۱۴۰۵/۱۲/۲۹'}});
 const closed=await call('POST','/api/accounting/periods/:id/close',{params:{id:'FY1405'}});
 assert.equal(closed.code,409);
 assert.match(closed.data.error,/اختتامیه/);
 assert.equal(db.prepare('SELECT status FROM acc_fiscal_periods WHERE id=?').get('FY1405').status,'open');
 assert.equal(db.prepare('SELECT COUNT(*) n FROM acc_journals').get().n,0);
 db.close();
});
