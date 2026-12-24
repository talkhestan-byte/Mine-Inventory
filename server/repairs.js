import { randomUUID } from 'node:crypto';
import { isValidJalaliDate } from './date-validation.js';
import { createStockTransaction } from './stock-ledger.js';

function clean(value, max = 500) { return String(value ?? '').trim().slice(0, max); }
function fail(message, status = 400) { const error = new Error(message); error.status = status; throw error; }
function positive(value) { const n = Number(String(value ?? '').replace(/[۰-۹]/g,d=>String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace(/[٠-٩]/g,d=>String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[٬,]/g,'')); return Number.isFinite(n) && n > 0 ? n : NaN; }

export function initializeRepairs(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS repair_orders (
      id TEXT PRIMARY KEY, number TEXT NOT NULL UNIQUE, warehouse TEXT NOT NULL,
      request_date TEXT NOT NULL, asset_name TEXT NOT NULL DEFAULT '', machine_id TEXT NOT NULL DEFAULT '',
      fault_description TEXT NOT NULL, workshop_name TEXT NOT NULL DEFAULT '',
      workshop_contact TEXT NOT NULL DEFAULT '', workshop_phone TEXT NOT NULL DEFAULT '',
      requester_name TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK(status IN ('pending_approval','approved','dispatched','partially_returned','completed','rejected')),
      created_by INTEGER NOT NULL REFERENCES users(id), approved_by INTEGER REFERENCES users(id),
      dispatched_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS repair_order_lines (
      id TEXT PRIMARY KEY, repair_id TEXT NOT NULL REFERENCES repair_orders(id),
      item_code TEXT NOT NULL, item_name TEXT NOT NULL, unit TEXT NOT NULL,
      quantity REAL NOT NULL CHECK(quantity > 0), dispatched_quantity REAL NOT NULL DEFAULT 0,
      received_quantity REAL NOT NULL DEFAULT 0, accepted_quantity REAL NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_repair_orders_warehouse_date ON repair_orders(warehouse,request_date DESC);
    CREATE INDEX IF NOT EXISTS idx_repair_lines_repair ON repair_order_lines(repair_id);
    CREATE TABLE IF NOT EXISTS repair_receipts (
      id TEXT PRIMARY KEY, repair_id TEXT NOT NULL REFERENCES repair_orders(id),
      receipt_no TEXT NOT NULL UNIQUE, receipt_date TEXT NOT NULL, repair_cost REAL NOT NULL DEFAULT 0,
      invoice_no TEXT NOT NULL DEFAULT '', invoice_date TEXT NOT NULL DEFAULT '',
      payment_method TEXT NOT NULL DEFAULT '', payment_account TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '', received_by INTEGER NOT NULL REFERENCES users(id),
      transaction_id TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS repair_receipt_lines (
      id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL REFERENCES repair_receipts(id),
      repair_line_id TEXT NOT NULL REFERENCES repair_order_lines(id),
      quantity REAL NOT NULL CHECK(quantity > 0),
      condition TEXT NOT NULL CHECK(condition IN ('repaired','unrepairable')),
      note TEXT NOT NULL DEFAULT ''
    );
  `);
  const orderColumns=new Set(db.prepare('PRAGMA table_info(repair_orders)').all().map(column=>column.name));
  if(!orderColumns.has('machine_id'))db.exec("ALTER TABLE repair_orders ADD COLUMN machine_id TEXT NOT NULL DEFAULT ''");
  const receiptColumns = new Set(db.prepare('PRAGMA table_info(repair_receipts)').all().map(column => column.name));
  for (const [name, definition] of [
    ['invoice_no', "TEXT NOT NULL DEFAULT ''"], ['invoice_date', "TEXT NOT NULL DEFAULT ''"],
    ['payment_method', "TEXT NOT NULL DEFAULT ''"], ['payment_account', "TEXT NOT NULL DEFAULT ''"]
  ]) if (!receiptColumns.has(name)) db.exec('ALTER TABLE repair_receipts ADD COLUMN ' + name + ' ' + definition);
  db.exec(`
    CREATE TABLE IF NOT EXISTS repair_expense_vouchers (
      id TEXT PRIMARY KEY, voucher_no TEXT NOT NULL UNIQUE,
      receipt_id TEXT NOT NULL UNIQUE REFERENCES repair_receipts(id),
      repair_id TEXT NOT NULL REFERENCES repair_orders(id),
      invoice_no TEXT NOT NULL, invoice_date TEXT NOT NULL, voucher_date TEXT NOT NULL,
      amount REAL NOT NULL CHECK(amount > 0),
      payment_method TEXT NOT NULL CHECK(payment_method IN ('cash','bank')),
      payment_account TEXT NOT NULL,
      created_by INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS repair_expense_voucher_lines (
      id TEXT PRIMARY KEY, voucher_id TEXT NOT NULL REFERENCES repair_expense_vouchers(id),
      account_title TEXT NOT NULL, debit REAL NOT NULL DEFAULT 0 CHECK(debit >= 0),
      credit REAL NOT NULL DEFAULT 0 CHECK(credit >= 0),
      CHECK((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0))
    );
    CREATE INDEX IF NOT EXISTS idx_repair_expense_vouchers_date ON repair_expense_vouchers(voucher_date DESC);
  `);
}

export function getRepairOrder(db, id) {
  const row = db.prepare('SELECT * FROM repair_orders WHERE id=?').get(String(id));
  if (!row) return null;
  row.lines = db.prepare('SELECT * FROM repair_order_lines WHERE repair_id=? ORDER BY rowid').all(row.id);
  row.receipts = db.prepare('SELECT * FROM repair_receipts WHERE repair_id=? ORDER BY created_at,rowid').all(row.id);
  for (const receipt of row.receipts) {
    receipt.lines = db.prepare('SELECT * FROM repair_receipt_lines WHERE receipt_id=? ORDER BY rowid').all(receipt.id);
    receipt.voucher = db.prepare('SELECT * FROM repair_expense_vouchers WHERE receipt_id=?').get(receipt.id) || null;
    if (receipt.voucher) receipt.voucher.lines = db.prepare('SELECT * FROM repair_expense_voucher_lines WHERE voucher_id=? ORDER BY rowid').all(receipt.voucher.id);
  }
  return row;
}
export function listRepairOrders(db, warehouses) {
  if (!Array.isArray(warehouses) || !warehouses.length) return [];
  return db.prepare('SELECT id FROM repair_orders WHERE warehouse IN ('+warehouses.map(()=>'?').join(',')+') ORDER BY created_at DESC').all(...warehouses).map(x=>getRepairOrder(db,x.id));
}

export function createRepairOrder(db, input, actorId, warehouseNames, masterItems, machines = []) {
  const warehouse=clean(input?.warehouse,150), date=clean(input?.date,20);
  const fault=clean(input?.faultDescription,2000), requester=clean(input?.requesterName,160);
  const lines=input?.lines, machineId=clean(input?.machineId,120), machine=machineId?machines.find(x=>String(x.id)===machineId):null;
  if(!machineId||!machine)fail('انتخاب دستگاه از شناسنامه ماشین‌آلات برای ثبت پرونده تعمیرات الزامی است.');
  if(!warehouseNames.includes(warehouse)||!isValidJalaliDate(date)||!fault||!requester||!Array.isArray(lines)||!lines.length||lines.length>100)
    fail('انبار، تاریخ شمسی، شرح خرابی، نام درخواست‌کننده و حداقل یک قلم کالا الزامی است.');
  const normalized=lines.map(line=>{
    const code=clean(line?.itemCode,100), item=(masterItems||[]).find(x=>String(x.code)===code), quantity=positive(line?.quantity);
    if(!item||!Number.isFinite(quantity))fail('یکی از کالاهای انتخاب‌شده معتبر نیست یا مقدار آن صحیح نیست.');
    return {id:randomUUID(),itemCode:item.code,itemName:item.name,unit:item.unit,quantity,note:clean(line?.note,500)};
  });
  if(new Set(normalized.map(x=>x.itemCode)).size!==normalized.length)fail('هر کالا را فقط یک‌بار در سند تعمیرات وارد کنید.');
  const id=randomUUID(), number=clean(input?.number,100)||'RP-'+id.slice(0,8).toUpperCase();
  db.transaction(()=>{
    db.prepare(`INSERT INTO repair_orders(id,number,warehouse,request_date,asset_name,machine_id,fault_description,workshop_name,workshop_contact,workshop_phone,requester_name,note,status,created_by)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'pending_approval',?)`).run(id,number,warehouse,date,clean(input.assetName,160)||machine?.name||'',machineId,fault,clean(input.workshopName,200),clean(input.workshopContact,160),clean(input.workshopPhone,50),requester,clean(input.note,1000),actorId);
    const add=db.prepare('INSERT INTO repair_order_lines(id,repair_id,item_code,item_name,unit,quantity,note) VALUES(?,?,?,?,?,?,?)');
    for(const line of normalized)add.run(line.id,id,line.itemCode,line.itemName,line.unit,line.quantity,line.note);
  })();
  return getRepairOrder(db,id);
}

export function approveRepairOrder(db,id,actorId) {
  const row=db.prepare('SELECT * FROM repair_orders WHERE id=?').get(String(id));
  if(!row)fail('درخواست تعمیرات پیدا نشد.',404);
  if(row.status!=='pending_approval')fail('فقط درخواست در انتظار تصویب قابل تأیید است.',409);
  if(Number(row.created_by)===Number(actorId))fail('ثبت‌کننده نمی‌تواند درخواست تعمیرات خود را تصویب کند.',403);
  db.prepare("UPDATE repair_orders SET status='approved',approved_by=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending_approval'").run(actorId,row.id);
  return getRepairOrder(db,row.id);
}

export function dispatchRepairOrder(db,id,input,actorId) {
  return db.transaction(()=>{
    const row=getRepairOrder(db,id);
    if(!row)fail('درخواست تعمیرات پیدا نشد.',404);
    if(row.status!=='approved')fail('فقط درخواست تصویب‌شده قابل ارسال برای تعمیر است.',409);
    const date=clean(input?.date,20);
    if(!isValidJalaliDate(date))fail('تاریخ ارسال شمسی معتبر نیست.');
    const transaction=createStockTransaction(db,{sourceType:'repair_dispatch',sourceId:row.id,documentNo:row.number,date,note:'ارسال کالا برای تعمیر - '+row.fault_description,
      lines:row.lines.map(line=>({itemCode:line.item_code,itemName:line.item_name,unit:line.unit,warehouse:row.warehouse,direction:'OUT',quantity:line.quantity,note:line.note}))},actorId);
    db.prepare("UPDATE repair_order_lines SET dispatched_quantity=quantity WHERE repair_id=?").run(row.id);
    db.prepare("UPDATE repair_orders SET status='dispatched',dispatched_by=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(actorId,row.id);
    return {repair:getRepairOrder(db,row.id),transaction};
  })();
}

export function receiveRepairOrder(db,id,input,actorId) {
  return db.transaction(()=>{
    const row=getRepairOrder(db,id);
    if(!row)fail('درخواست تعمیرات پیدا نشد.',404);
    if(!['dispatched','partially_returned'].includes(row.status))fail('این درخواست در وضعیت دریافت از تعمیرگاه نیست.',409);
    const date=clean(input?.date,20), receiptNo=clean(input?.receiptNo,100), repairCost=Number(input?.repairCost??0),
      invoiceNo=clean(input?.invoiceNo,100), invoiceDate=clean(input?.invoiceDate,20),
      paymentMethod=clean(input?.paymentMethod,20), paymentAccount=clean(input?.paymentAccount,160), lines=input?.lines;
    if(!isValidJalaliDate(date)||!receiptNo||!Number.isFinite(repairCost)||repairCost<0||!Array.isArray(lines)||!lines.length||lines.length>100)
      fail('شماره رسید، تاریخ شمسی، هزینه معتبر و حداقل یک ردیف دریافت الزامی است.');
    if(repairCost>0&&(!invoiceNo||!isValidJalaliDate(invoiceDate)||!['cash','bank'].includes(paymentMethod)||!paymentAccount))
      fail('برای هزینه تعمیر، شماره و تاریخ فاکتور، روش پرداخت و حساب پرداخت‌کننده الزامی است.');
    if(repairCost>0&&!Number.isSafeInteger(repairCost))fail('مبلغ فاکتور باید عدد صحیح ریال باشد.');
    if(db.prepare('SELECT 1 FROM repair_receipts WHERE receipt_no=?').get(receiptNo))fail('شماره رسید تعمیرات تکراری است.',409);
    if(repairCost>0&&db.prepare('SELECT 1 FROM repair_receipts WHERE repair_id=? AND invoice_no=?').get(row.id,invoiceNo))fail('این شماره فاکتور قبلاً در همین پرونده ثبت شده است.',409);
    const seen=new Set(), normalized=[];
    for(const raw of lines){
      const line=row.lines.find(x=>x.id===String(raw?.lineId||'')), quantity=positive(raw?.quantity), condition=clean(raw?.condition,30);
      if(!line||seen.has(line.id)||!Number.isFinite(quantity)||!['repaired','unrepairable'].includes(condition))fail('یکی از ردیف‌های دریافت تعمیرات نامعتبر است.');
      seen.add(line.id);
      const remaining=Number(line.dispatched_quantity)-Number(line.received_quantity);
      if(quantity>remaining+1e-8)fail('مقدار دریافت از مقدار ارسال‌نشده بیشتر است.');
      normalized.push({line,quantity,condition,note:clean(raw?.note,500)});
    }
    const accepted=normalized.filter(x=>x.condition==='repaired');
    const receiptId=randomUUID();
    let transaction=null;
    if(accepted.length) transaction=createStockTransaction(db,{sourceType:'repair_return',sourceId:receiptId,documentNo:receiptNo,date,note:'دریافت کالای تعمیرشده از تعمیرگاه',
      lines:accepted.map(x=>({itemCode:x.line.item_code,itemName:x.line.item_name,unit:x.line.unit,warehouse:row.warehouse,direction:'IN',quantity:x.quantity,note:x.note||'تعمیرشده'}))},actorId);
    db.prepare('INSERT INTO repair_receipts(id,repair_id,receipt_no,receipt_date,repair_cost,invoice_no,invoice_date,payment_method,payment_account,note,received_by,transaction_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(receiptId,row.id,receiptNo,date,repairCost,invoiceNo,invoiceDate,paymentMethod,paymentAccount,clean(input.note,1000),actorId,transaction?.id||null);
    const add=db.prepare('INSERT INTO repair_receipt_lines(id,receipt_id,repair_line_id,quantity,condition,note) VALUES(?,?,?,?,?,?)');
    const update=db.prepare('UPDATE repair_order_lines SET received_quantity=received_quantity+?,accepted_quantity=accepted_quantity+? WHERE id=?');
    for(const x of normalized){add.run(randomUUID(),receiptId,x.line.id,x.quantity,x.condition,x.note);update.run(x.quantity,x.condition==='repaired'?x.quantity:0,x.line.id);}
    if(repairCost>0){
      const voucherId=randomUUID(), voucherNo='REX-'+voucherId.slice(0,8).toUpperCase();
      db.prepare('INSERT INTO repair_expense_vouchers(id,voucher_no,receipt_id,repair_id,invoice_no,invoice_date,voucher_date,amount,payment_method,payment_account,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(voucherId,voucherNo,receiptId,row.id,invoiceNo,invoiceDate,date,repairCost,paymentMethod,paymentAccount,actorId);
      const addVoucherLine=db.prepare('INSERT INTO repair_expense_voucher_lines(id,voucher_id,account_title,debit,credit) VALUES(?,?,?,?,?)');
      addVoucherLine.run(randomUUID(),voucherId,'هزینه تعمیر و نگهداری ماشین‌آلات',repairCost,0);
      addVoucherLine.run(randomUUID(),voucherId,paymentMethod==='cash'?'صندوق - '+paymentAccount:'بانک - '+paymentAccount,0,repairCost);
    }
    const outstanding=db.prepare('SELECT COUNT(*) AS n FROM repair_order_lines WHERE repair_id=? AND received_quantity+0.0000001<dispatched_quantity').get(row.id).n;
    db.prepare("UPDATE repair_orders SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(outstanding?'partially_returned':'completed',row.id);
    return {repair:getRepairOrder(db,row.id),receipt:{id:receiptId,receiptNo,date,repairCost,transaction}};
  })();
}
