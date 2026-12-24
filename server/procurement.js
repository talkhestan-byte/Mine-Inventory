import { randomUUID } from 'node:crypto';
import { isValidJalaliDate } from './date-validation.js';
import { createStockTransaction, getStockBalances } from './stock-ledger.js';

function fail(message, status = 400) { const error = new Error(message); error.status = status; throw error; }
const positive = value => Number.isFinite(Number(value)) && Number(value) > 0;
const clean = value => String(value ?? '').trim();

export function initializeProcurement(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS suppliers (
      id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      contact_name TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '',
      national_id TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
      created_by INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS purchase_orders (
      id TEXT PRIMARY KEY, number TEXT NOT NULL UNIQUE,
      supplier_id TEXT NOT NULL REFERENCES suppliers(id),
      warehouse TEXT NOT NULL, order_date TEXT NOT NULL, expected_date TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK(status IN ('pending_approval','approved','partially_received','received','cancelled')),
      note TEXT NOT NULL DEFAULT '', created_by INTEGER NOT NULL, approved_by INTEGER,
      approved_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS purchase_order_lines (
      id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES purchase_orders(id),
      item_code TEXT NOT NULL, item_name TEXT NOT NULL, unit TEXT NOT NULL,
      quantity REAL NOT NULL CHECK(quantity > 0), unit_cost REAL NOT NULL CHECK(unit_cost >= 0),
      machine_id TEXT NOT NULL DEFAULT '', received_quantity REAL NOT NULL DEFAULT 0 CHECK(received_quantity >= 0),
      UNIQUE(order_id,item_code)
    );
    CREATE TABLE IF NOT EXISTS purchase_receipts (
      id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES purchase_orders(id),
      receipt_no TEXT NOT NULL UNIQUE, receipt_date TEXT NOT NULL,
      invoice_no TEXT NOT NULL DEFAULT '', invoice_date TEXT NOT NULL DEFAULT '', invoice_amount REAL NOT NULL DEFAULT 0 CHECK(invoice_amount >= 0),
      transaction_id TEXT NOT NULL, created_by INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS purchase_receipt_lines (
      id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL REFERENCES purchase_receipts(id),
      order_line_id TEXT NOT NULL REFERENCES purchase_order_lines(id),
      quantity REAL NOT NULL CHECK(quantity > 0)
    );
    CREATE TABLE IF NOT EXISTS stock_reservations (
      id TEXT PRIMARY KEY, source_type TEXT NOT NULL, source_id TEXT NOT NULL,
      item_code TEXT NOT NULL, warehouse TEXT NOT NULL, quantity REAL NOT NULL CHECK(quantity > 0),
      status TEXT NOT NULL CHECK(status IN ('active','released','consumed')),
      created_by INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      closed_by INTEGER, closed_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_stock_reservations_active_source
      ON stock_reservations(source_type,source_id,item_code,warehouse) WHERE status='active';
    CREATE INDEX IF NOT EXISTS idx_stock_reservations_active
      ON stock_reservations(item_code,warehouse,status);
    CREATE TABLE IF NOT EXISTS stock_returns (
      id TEXT PRIMARY KEY, return_no TEXT NOT NULL UNIQUE,
      return_type TEXT NOT NULL CHECK(return_type IN ('to_supplier','from_consumer')),
      warehouse TEXT NOT NULL, return_date TEXT NOT NULL,
      reference_no TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK(status IN ('pending_approval','approved','posted')),
      transaction_id TEXT, created_by INTEGER NOT NULL, approved_by INTEGER, approved_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, posted_at TEXT
    );
    CREATE TABLE IF NOT EXISTS stock_return_lines (
      id TEXT PRIMARY KEY, return_id TEXT NOT NULL REFERENCES stock_returns(id),
      item_code TEXT NOT NULL, item_name TEXT NOT NULL, unit TEXT NOT NULL,
      quantity REAL NOT NULL CHECK(quantity > 0), note TEXT NOT NULL DEFAULT ''
    );
  `);
  const lineColumns=new Set(db.prepare('PRAGMA table_info(purchase_order_lines)').all().map(column=>column.name));
  if(!lineColumns.has('machine_id'))db.exec("ALTER TABLE purchase_order_lines ADD COLUMN machine_id TEXT NOT NULL DEFAULT ''");
  const receiptColumns=new Set(db.prepare('PRAGMA table_info(purchase_receipts)').all().map(column=>column.name));
  for(const [name,definition] of [['invoice_no',"TEXT NOT NULL DEFAULT ''"],['invoice_date',"TEXT NOT NULL DEFAULT ''"],['invoice_amount','REAL NOT NULL DEFAULT 0']])
    if(!receiptColumns.has(name))db.exec('ALTER TABLE purchase_receipts ADD COLUMN '+name+' '+definition);
}

export function createSupplier(db, input, actorId) {
  const name = clean(input?.name), code = clean(input?.code);
  if (!name || !code) fail('نام و کد یکتای تأمین‌کننده الزامی است.');
  const id = randomUUID();
  db.prepare(`INSERT INTO suppliers(id,code,name,contact_name,phone,national_id,address,created_by)
    VALUES(?,?,?,?,?,?,?,?)`).run(id,code,name,clean(input.contactName),clean(input.phone),clean(input.nationalId),clean(input.address),actorId);
  return db.prepare('SELECT * FROM suppliers WHERE id=?').get(id);
}

export function listSuppliers(db, includeInactive = false) {
  return db.prepare('SELECT * FROM suppliers ' + (includeInactive ? '' : 'WHERE active=1 ') + 'ORDER BY name').all();
}

export function createPurchaseOrder(db, input, actorId, warehouseNames, masterItems, machines = []) {
  const supplierId = clean(input?.supplierId), warehouse = clean(input?.warehouse);
  const orderDate = clean(input?.orderDate), expectedDate = clean(input?.expectedDate);
  const lines = input?.lines;
  if (!db.prepare('SELECT 1 FROM suppliers WHERE id=? AND active=1').get(supplierId)) fail('تأمین‌کننده فعال انتخاب نشده است.');
  if (!warehouseNames.includes(warehouse)) fail('انبار سفارش خرید در ساختار رسمی معدن وجود ندارد.');
  if (!isValidJalaliDate(orderDate) || expectedDate && !isValidJalaliDate(expectedDate)) fail('تاریخ سفارش یا موعد تحویل باید معتبر و شمسی باشد.');
  if (!Array.isArray(lines) || !lines.length || lines.length > 300) fail('اقلام سفارش خرید معتبر نیست.');
  const master = new Map((masterItems || []).map(item => [String(item.code), item]));
  const normalized = lines.map(line => {
    const item = master.get(clean(line.itemCode));
    const quantity = Number(line.quantity), unitCost = Number(line.unitCost);
    if (!item || clean(item.name) !== clean(line.itemName || item.name) || clean(item.unit) !== clean(line.unit || item.unit))
      fail('کالای سفارش با شناسنامه رسمی کالا مطابقت ندارد.');
    if (!positive(quantity) || !Number.isFinite(unitCost) || unitCost < 0) fail('مقدار یا قیمت واحد سفارش خرید معتبر نیست.');
    const machineId=clean(line.machineId);
    if(machineId&&!machines.some(machine=>String(machine.id)===machineId))fail('دستگاه انتخاب‌شده برای قلم خرید معتبر نیست.');
    return { id: randomUUID(), itemCode: String(item.code), itemName: String(item.name), unit: String(item.unit), quantity, unitCost, machineId };
  });
  if (new Set(normalized.map(x => x.itemCode)).size !== normalized.length) fail('هر کالا باید فقط یک‌بار در سفارش خرید درج شود.');
  const id = randomUUID(), number = clean(input.number) || 'PO-' + id.slice(0,8).toUpperCase();
  const create = db.transaction(() => {
    db.prepare(`INSERT INTO purchase_orders(id,number,supplier_id,warehouse,order_date,expected_date,status,note,created_by)
      VALUES(?,?,?,?,?,?,'pending_approval',?,?)`).run(id,number,supplierId,warehouse,orderDate,expectedDate,clean(input.note),actorId);
    const add = db.prepare(`INSERT INTO purchase_order_lines(id,order_id,item_code,item_name,unit,quantity,unit_cost,machine_id)
      VALUES(?,?,?,?,?,?,?,?)`);
    for (const line of normalized) add.run(line.id,id,line.itemCode,line.itemName,line.unit,line.quantity,line.unitCost,line.machineId);
  });
  create();
  return getPurchaseOrder(db,id);
}

export function getPurchaseOrder(db, id) {
  const order = db.prepare(`SELECT p.*,s.code AS supplier_code,s.name AS supplier_name
    FROM purchase_orders p JOIN suppliers s ON s.id=p.supplier_id WHERE p.id=?`).get(id);
  if (!order) return null;
  order.lines = db.prepare('SELECT * FROM purchase_order_lines WHERE order_id=? ORDER BY rowid').all(id);
  order.receipts = db.prepare('SELECT * FROM purchase_receipts WHERE order_id=? ORDER BY created_at,rowid').all(id);
  for(const receipt of order.receipts)receipt.lines=db.prepare(`SELECT prl.*,pol.item_code,pol.item_name,pol.unit,pol.machine_id,pol.unit_cost
    FROM purchase_receipt_lines prl JOIN purchase_order_lines pol ON pol.id=prl.order_line_id WHERE prl.receipt_id=? ORDER BY prl.rowid`).all(receipt.id);
  return order;
}

export function listPurchaseOrders(db, warehouses) {
  const allowed = Array.isArray(warehouses) ? warehouses : [];
  if (!allowed.length) return [];
  const rows = db.prepare('SELECT id FROM purchase_orders WHERE warehouse IN ('+allowed.map(()=>'?').join(',')+') ORDER BY created_at DESC').all(...allowed);
  return rows.map(row => getPurchaseOrder(db,row.id));
}

export function approvePurchaseOrder(db, id, actorId) {
  const order = db.prepare('SELECT * FROM purchase_orders WHERE id=?').get(id);
  if (!order) fail('سفارش خرید پیدا نشد.',404);
  if (order.status !== 'pending_approval') fail('فقط سفارش در انتظار تأیید قابل تصویب است.',409);
  if (order.created_by === actorId) fail('تأییدکننده سفارش خرید باید با ثبت‌کننده آن متفاوت باشد.',403);
  db.prepare(`UPDATE purchase_orders SET status='approved',approved_by=?,approved_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(actorId,id);
  return getPurchaseOrder(db,id);
}

export function receivePurchaseOrder(db, id, input, actorId) {
  const receiptId = clean(input?.receiptId) || randomUUID();
  const receiptNo = clean(input?.receiptNo) || 'PR-' + receiptId.slice(0,8).toUpperCase();
  const date = clean(input?.date), invoiceNo=clean(input?.invoiceNo), invoiceDate=clean(input?.invoiceDate), invoiceAmount=Number(input?.invoiceAmount||0);
  const received = input?.lines;
  if (!isValidJalaliDate(date) || !Array.isArray(received) || !received.length) fail('تاریخ و اقلام رسید خرید معتبر نیستند.');
  if((invoiceNo||invoiceDate||invoiceAmount>0)&&(!invoiceNo||!isValidJalaliDate(invoiceDate)||!Number.isSafeInteger(invoiceAmount)||invoiceAmount<=0))fail('برای ثبت فاکتور خرید، شماره، تاریخ شمسی و مبلغ صحیح و مثبت را کامل وارد کنید.');
  if(!Number.isSafeInteger(invoiceAmount)||invoiceAmount<0)fail('مبلغ فاکتور باید عدد صحیح ریال و نامنفی باشد.');
  const result = db.transaction(() => {
    const order = db.prepare('SELECT * FROM purchase_orders WHERE id=?').get(id);
    if (!order) fail('سفارش خرید پیدا نشد.',404);
    const previousReceipt=db.prepare('SELECT * FROM purchase_receipts WHERE id=? OR receipt_no=?').get(receiptId,receiptNo);
    if(previousReceipt){
      if(previousReceipt.order_id!==id||previousReceipt.receipt_no!==receiptNo||previousReceipt.receipt_date!==date||previousReceipt.invoice_no!==invoiceNo||previousReceipt.invoice_date!==invoiceDate||Number(previousReceipt.invoice_amount)!==invoiceAmount)
        fail('شناسه یا شماره رسید قبلاً برای سند دیگری استفاده شده است.',409);
      return {receiptId,receiptNo,transaction:{id:previousReceipt.transaction_id,duplicate:true},status:order.status,duplicate:true};
    }
    if (!['approved','partially_received'].includes(order.status)) fail('سفارش خرید هنوز تصویب نشده یا قبلاً تکمیل شده است.',409);
    const linesById = new Map(db.prepare('SELECT * FROM purchase_order_lines WHERE order_id=?').all(id).map(line => [line.id,line]));
    const movements = [], updates = [], seenLines = new Set();
    for (const row of received) {
      const line = linesById.get(clean(row.lineId)), quantity = Number(row.quantity);
      if (!line || seenLines.has(line.id) || !positive(quantity) || quantity > line.quantity-line.received_quantity+1e-8) fail('مقدار دریافتی از باقیمانده سفارش بیشتر یا نامعتبر است یا قلم تکراری است.');
      seenLines.add(line.id);
      movements.push({itemCode:line.item_code,itemName:line.item_name,unit:line.unit,warehouse:order.warehouse,direction:'IN',quantity,unitCost:line.unit_cost});
      updates.push({id:line.id,quantity});
    }
    const transaction = createStockTransaction(db,{sourceType:'purchase_receipt',sourceId:receiptId,documentNo:receiptNo,date,note:'رسید خرید سفارش '+order.number,lines:movements},actorId);
    db.prepare('INSERT INTO purchase_receipts(id,order_id,receipt_no,receipt_date,invoice_no,invoice_date,invoice_amount,transaction_id,created_by) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(receiptId,id,receiptNo,date,invoiceNo,invoiceDate,invoiceAmount,transaction.id,actorId);
    const updateLine = db.prepare('UPDATE purchase_order_lines SET received_quantity=received_quantity+? WHERE id=?');
    const addReceiptLine = db.prepare('INSERT INTO purchase_receipt_lines(id,receipt_id,order_line_id,quantity) VALUES(?,?,?,?)');
    for (const line of updates) { updateLine.run(line.quantity,line.id); addReceiptLine.run(randomUUID(),receiptId,line.id,line.quantity); }
    const remaining = db.prepare('SELECT COUNT(*) AS n FROM purchase_order_lines WHERE order_id=? AND received_quantity<quantity-0.0000001').get(id).n;
    const status = remaining ? 'partially_received' : 'received';
    db.prepare('UPDATE purchase_orders SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(status,id);
    return { receiptId,receiptNo,invoiceNo,invoiceDate,invoiceAmount,transaction,status };
  });
  return result();
}

export function getReservedQuantity(db, itemCode, warehouse, excludeSource = null) {
  const row = excludeSource
    ? db.prepare(`SELECT COALESCE(SUM(quantity),0) AS quantity FROM stock_reservations
        WHERE item_code=? AND warehouse=? AND status='active' AND NOT(source_type=? AND source_id=?)`).get(itemCode,warehouse,excludeSource.type,excludeSource.id)
    : db.prepare("SELECT COALESCE(SUM(quantity),0) AS quantity FROM stock_reservations WHERE item_code=? AND warehouse=? AND status='active'").get(itemCode,warehouse);
  return Number(row.quantity)||0;
}

export function createStockReservation(db, input, actorId, warehouseNames) {
  const sourceType=clean(input?.sourceType),sourceId=clean(input?.sourceId),itemCode=clean(input?.itemCode),warehouse=clean(input?.warehouse),quantity=Number(input?.quantity);
  if(!['requisition','issue','transfer','machine_usage','fuel_usage'].includes(sourceType)||!sourceId||sourceId.length>120||!itemCode||!warehouseNames.includes(warehouse)||!positive(quantity))fail('اطلاعات رزرو موجودی معتبر نیست.');
  const id=randomUUID();
  const reserve=db.transaction(()=>{
    const balance=Number(getStockBalances(db,{itemCode,warehouse})[0]?.balance||0);
    const reserved=getReservedQuantity(db,itemCode,warehouse);
    if(quantity>balance-reserved+1e-8)fail('موجودی قابل رزرو کافی نیست؛ بخشی از موجودی قبلاً رزرو شده است.',409);
    db.prepare(`INSERT INTO stock_reservations(id,source_type,source_id,item_code,warehouse,quantity,status,created_by)
      VALUES(?,?,?,?,?,?,'active',?)`).run(id,sourceType,sourceId,itemCode,warehouse,quantity,actorId);
  });
  reserve();
  return db.prepare('SELECT * FROM stock_reservations WHERE id=?').get(id);
}

export function closeStockReservation(db, id, actorId, status = 'released') {
  if(!['released','consumed'].includes(status))fail('وضعیت نهایی رزرو معتبر نیست.');
  const row=db.prepare('SELECT * FROM stock_reservations WHERE id=?').get(id);
  if(!row)fail('رزرو موجودی پیدا نشد.',404);
  if(row.status!=='active')fail('رزرو قبلاً بسته شده است.',409);
  db.prepare('UPDATE stock_reservations SET status=?,closed_by=?,closed_at=CURRENT_TIMESTAMP WHERE id=?').run(status,actorId,id);
  return db.prepare('SELECT * FROM stock_reservations WHERE id=?').get(id);
}

export function listStockReservations(db, warehouses) {
  if(!Array.isArray(warehouses)||!warehouses.length)return [];
  return db.prepare('SELECT * FROM stock_reservations WHERE warehouse IN ('+warehouses.map(()=>'?').join(',')+') ORDER BY created_at DESC').all(...warehouses);
}

export function validateUnreservedOutflow(db, lines, sourceType, sourceId) {
  const totals=new Map();
  for(const line of lines||[])if(String(line.direction).toUpperCase()==='OUT'){
    const key=String(line.itemCode)+'\\u0000'+String(line.warehouse);
    totals.set(key,(totals.get(key)||0)+Number(line.quantity));
  }
  for(const [key,quantity] of totals){
    const [itemCode,warehouse]=key.split('\\u0000');
    const balance=Number(getStockBalances(db,{itemCode,warehouse})[0]?.balance||0);
    const reserved=getReservedQuantity(db,itemCode,warehouse,{type:sourceType,id:sourceId});
    if(quantity>balance-reserved+1e-8)fail('موجودی قابل برداشت پس از کسر رزروهای فعال کافی نیست: '+itemCode,409);
  }
  return true;
}

export function createStockReturn(db, input, actorId, warehouseNames, masterItems) {
  const returnType=clean(input?.returnType),warehouse=clean(input?.warehouse),date=clean(input?.date),lines=input?.lines;
  if(!['to_supplier','from_consumer'].includes(returnType)||!warehouseNames.includes(warehouse)||!isValidJalaliDate(date)||!clean(input.referenceNo))fail('نوع، انبار، تاریخ و سند مرجع برگشت کالا الزامی است.');
  if(!Array.isArray(lines)||!lines.length||lines.length>300)fail('اقلام برگشت کالا معتبر نیست.');
  const master=new Map((masterItems||[]).map(item=>[String(item.code),item]));
  const normalized=lines.map(line=>{
    const item=master.get(clean(line.itemCode)),quantity=Number(line.quantity);
    if(!item||!positive(quantity))fail('کالا یا مقدار برگشت معتبر نیست.');
    return {itemCode:item.code,itemName:item.name,unit:item.unit,quantity,note:clean(line.note)};
  });
  const id=randomUUID(),number=clean(input.returnNo)||'RT-'+id.slice(0,8).toUpperCase();
  const create=db.transaction(()=>{
    db.prepare(`INSERT INTO stock_returns(id,return_no,return_type,warehouse,return_date,reference_no,note,status,created_by)
      VALUES(?,?,?,?,?,?,?,'pending_approval',?)`).run(id,number,returnType,warehouse,date,clean(input.referenceNo),clean(input.note),actorId);
    const add=db.prepare('INSERT INTO stock_return_lines(id,return_id,item_code,item_name,unit,quantity,note) VALUES(?,?,?,?,?,?,?)');
    for(const line of normalized)add.run(randomUUID(),id,line.itemCode,line.itemName,line.unit,line.quantity,line.note);
  });
  create();
  return getStockReturn(db,id);
}

export function getStockReturn(db,id) {
  const row=db.prepare('SELECT * FROM stock_returns WHERE id=?').get(id);
  if(!row)return null;
  row.lines=db.prepare('SELECT * FROM stock_return_lines WHERE return_id=?').all(id);
  return row;
}

export function listStockReturns(db,warehouses) {
  if(!Array.isArray(warehouses)||!warehouses.length)return [];
  return db.prepare('SELECT id FROM stock_returns WHERE warehouse IN ('+warehouses.map(()=>'?').join(',')+') ORDER BY created_at DESC').all(...warehouses).map(x=>getStockReturn(db,x.id));
}

export function approveStockReturn(db,id,actorId) {
  const row=db.prepare('SELECT * FROM stock_returns WHERE id=?').get(id);
  if(!row)fail('سند برگشت کالا پیدا نشد.',404);
  if(row.status!=='pending_approval')fail('فقط برگشت در انتظار تأیید قابل تصویب است.',409);
  if(row.created_by===actorId)fail('تأییدکننده برگشت کالا باید با ثبت‌کننده آن متفاوت باشد.',403);
  db.prepare("UPDATE stock_returns SET status='approved',approved_by=?,approved_at=CURRENT_TIMESTAMP WHERE id=?").run(actorId,id);
  return getStockReturn(db,id);
}

export function postStockReturn(db,id,actorId) {
  return db.transaction(()=>{
    const row=db.prepare('SELECT * FROM stock_returns WHERE id=?').get(id);
    if(!row)fail('سند برگشت کالا پیدا نشد.',404);
    if(row.status!=='approved')fail('برگشت کالا باید ابتدا توسط مدیر معدن تصویب شود.',409);
    const lines=db.prepare('SELECT * FROM stock_return_lines WHERE return_id=?').all(id).map(line=>({
      itemCode:line.item_code,itemName:line.item_name,unit:line.unit,warehouse:row.warehouse,
      direction:row.return_type==='from_consumer'?'IN':'OUT',quantity:line.quantity,note:line.note
    }));
    const sourceType=row.return_type==='from_consumer'?'return_in':'return_out';
    const transaction=createStockTransaction(db,{sourceType,sourceId:id,documentNo:row.return_no,date:row.return_date,note:row.note,lines},actorId);
    db.prepare("UPDATE stock_returns SET status='posted',transaction_id=?,posted_at=CURRENT_TIMESTAMP WHERE id=?").run(transaction.id,id);
    return {return:getStockReturn(db,id),transaction};
  })();
}

export function consumeReservationsForSource(db, sourceType, sourceId, actorId) {
  return db.prepare(`UPDATE stock_reservations SET status='consumed',closed_by=?,closed_at=CURRENT_TIMESTAMP
    WHERE source_type=? AND source_id=? AND status='active'`).run(actorId,sourceType,sourceId).changes;
}
