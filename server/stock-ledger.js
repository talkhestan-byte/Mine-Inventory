import { normalizeJalaliDate, isValidJalaliDate } from './date-validation.js';
import { randomUUID } from 'node:crypto';

function normalizeQuantity(value) {
  const digits = String(value ?? '').replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[٬,]/g, '').trim();
  return Number(digits);
}

export function initializeStockLedger(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS stock_transactions (
      id TEXT PRIMARY KEY,
      source_type TEXT NOT NULL,
      source_id TEXT NOT NULL,
      document_no TEXT NOT NULL DEFAULT '',
      movement_date TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_by INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(source_type, source_id)
    );
    CREATE TABLE IF NOT EXISTS stock_movements (
      id TEXT PRIMARY KEY,
      transaction_id TEXT NOT NULL REFERENCES stock_transactions(id),
      line_no INTEGER NOT NULL,
      item_code TEXT NOT NULL,
      item_name TEXT NOT NULL,
      unit TEXT NOT NULL,
      warehouse TEXT NOT NULL,
      direction TEXT NOT NULL CHECK(direction IN ('IN','OUT')),
      quantity REAL NOT NULL CHECK(quantity > 0),
      unit_cost REAL,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(transaction_id, line_no)
    );
    CREATE INDEX IF NOT EXISTS idx_stock_movements_item_store
      ON stock_movements(item_code, warehouse, id);
    CREATE INDEX IF NOT EXISTS idx_stock_movements_transaction
      ON stock_movements(transaction_id, line_no);
    CREATE INDEX IF NOT EXISTS idx_stock_transactions_date
      ON stock_transactions(movement_date, id);
  `);
}

export function migrateSnapshotOpeningBalances(db) {
  const existing = db.prepare(
    "SELECT id FROM stock_transactions WHERE source_type='opening_balance' AND source_id='legacy-snapshot-v1'"
  ).get();
  if (existing) return { migrated: false, alreadyMigrated: true, lines: 0 };

  const row = db.prepare(
    "SELECT data_json FROM records WHERE module='app-state' AND id='singleton'"
  ).get();
  if (!row) return { migrated: false, reason: 'snapshot-not-found', lines: 0 };

  let snapshot;
  try { snapshot = JSON.parse(row.data_json)?.snapshot; }
  catch { return { migrated: false, reason: 'snapshot-invalid', lines: 0 }; }

  const items = snapshot?.masterState?.items;
  if (!Array.isArray(items)) return { migrated: false, reason: 'items-not-found', lines: 0 };
  const actor = db.prepare("SELECT id FROM users WHERE role='manager' AND active=1 ORDER BY id LIMIT 1").get()
    || db.prepare("SELECT id FROM users WHERE active=1 ORDER BY id LIMIT 1").get();
  if (!actor) return { migrated: false, reason: 'user-not-found', lines: 0 };

  const lines = [];
  for (const item of items) {
    const code = String(item?.code ?? '').trim();
    const name = String(item?.name ?? '').trim();
    const unit = String(item?.unit ?? '').trim();
    if (!code || !name || !unit || !item?.stockByStore || typeof item.stockByStore !== 'object') continue;
    for (const [warehouse, rawQty] of Object.entries(item.stockByStore)) {
      const qty = normalizeQuantity(rawQty);
      if (!warehouse.trim() || !Number.isFinite(qty) || qty === 0) continue;
      lines.push({
        itemCode: code, itemName: name, unit, warehouse: warehouse.trim(),
        direction: qty > 0 ? 'IN' : 'OUT', quantity: Math.abs(qty),
        note: 'مانده انتقالی از snapshot پیشین؛ بدون بازسازی گردش تاریخی'
      });
    }
  }

  if (!lines.length) return { migrated: false, reason: 'no-opening-balances', lines: 0 };
  const insert = db.transaction(() => {
    db.prepare(`INSERT INTO stock_transactions
      (id,source_type,source_id,document_no,movement_date,note,created_by)
      VALUES(?,?,?,?,?,?,?)`).run(
        'opening-legacy-snapshot-v1', 'opening_balance', 'legacy-snapshot-v1',
        'مانده انتقالی اولیه', new Intl.DateTimeFormat('fa-IR-u-ca-persian', { year:'numeric', month:'2-digit', day:'2-digit' }).format(new Date()),
        'مانده فعلی در لحظه ایجاد دفتر گردش؛ اسناد قدیمی برای جلوگیری از دوباره‌شماری بازپخش نشده‌اند.',
        actor.id
      );
    const add = db.prepare(`INSERT INTO stock_movements
      (id,transaction_id,line_no,item_code,item_name,unit,warehouse,direction,quantity,note)
      VALUES(?,?,?,?,?,?,?,?,?,?)`);
    lines.forEach((line, index) => add.run(
      'opening-legacy-' + (index + 1), 'opening-legacy-snapshot-v1', index + 1,
      line.itemCode, line.itemName, line.unit, line.warehouse, line.direction,
      line.quantity, line.note
    ));
  });
  insert();
  return { migrated: true, alreadyMigrated: false, lines: lines.length };
}

function movingAverageBefore(db, itemCode, warehouse) {
  const rows=db.prepare(`SELECT m.direction,m.quantity,m.unit_cost AS unitCost
    FROM stock_movements m JOIN stock_transactions t ON t.id=m.transaction_id
    WHERE m.item_code=? AND m.warehouse=? ORDER BY t.rowid,m.line_no`).all(itemCode,warehouse);
  let quantity=0,value=0;
  for(const row of rows){
    const qty=Number(row.quantity)||0;
    if(row.direction==='IN'){
      const cost=row.unitCost==null?(quantity>0?value/quantity:0):Number(row.unitCost);
      quantity+=qty;value+=qty*cost;
    }else{
      const average=quantity>0?value/quantity:0;
      const cost=row.unitCost==null?average:Number(row.unitCost);
      quantity-=qty;value-=qty*cost;
      if(Math.abs(quantity)<1e-8){quantity=0;value=0;}
    }
  }
  return quantity>0?Math.max(0,value/quantity):0;
}

export function getStockValuation(db, filters = {}) {
  const clauses=[],params=[];
  if(filters.itemCode){clauses.push('m.item_code=?');params.push(String(filters.itemCode));}
  if(filters.warehouse){clauses.push('m.warehouse=?');params.push(String(filters.warehouse));}
  if(Array.isArray(filters.warehouses)){if(!filters.warehouses.length)clauses.push('1=0');else{clauses.push('m.warehouse IN ('+filters.warehouses.map(()=>'?').join(',')+')');params.push(...filters.warehouses);}}
  const where=clauses.length?'WHERE '+clauses.join(' AND '):'';
  const rows=db.prepare(`SELECT m.item_code AS itemCode,m.item_name AS itemName,m.unit,m.warehouse,
    m.direction,m.quantity,m.unit_cost AS unitCost
    FROM stock_movements m JOIN stock_transactions t ON t.id=m.transaction_id
    ${where} ORDER BY t.rowid,m.line_no`).all(...params);
  const state=new Map();
  for(const row of rows){
    const key=row.itemCode+'\\u0000'+row.warehouse;
    const current=state.get(key)||{itemCode:row.itemCode,itemName:row.itemName,unit:row.unit,warehouse:row.warehouse,balance:0,value:0};
    const qty=Number(row.quantity)||0;
    if(row.direction==='IN'){
      const cost=row.unitCost==null?(current.balance>0?current.value/current.balance:0):Number(row.unitCost);
      current.balance+=qty;current.value+=qty*cost;
    }else{
      const average=current.balance>0?current.value/current.balance:0;
      const cost=row.unitCost==null?average:Number(row.unitCost);
      current.balance-=qty;current.value-=qty*cost;
      if(Math.abs(current.balance)<1e-8){current.balance=0;current.value=0;}
    }
    state.set(key,current);
  }
  return [...state.values()].map(row=>({...row,averageUnitCost:row.balance>0?row.value/row.balance:0,inventoryValue:Math.max(0,row.value)}));
}

export function createStockTransaction(db, input, actorId) {
  const sourceType = String(input?.sourceType ?? '').trim();
  const sourceId = String(input?.sourceId ?? '').trim();
  const movementDate = normalizeJalaliDate(input?.date);
  const documentNo = String(input?.documentNo ?? '').trim().slice(0,100);
  const note = String(input?.note ?? '').trim().slice(0,1000);
  const lines = input?.lines;
  if (!['receipt','issue','transfer','stocktake','machine_usage','fuel_usage','opening_balance','purchase_receipt','return_in','return_out','repair_dispatch','repair_return'].includes(sourceType) ||
      !sourceId || sourceId.length > 120 || !isValidJalaliDate(movementDate) ||
      !Array.isArray(lines) || lines.length < 1 || lines.length > 500) {
    const error = new Error('اطلاعات تراکنش انبار معتبر نیست.'); error.status = 400; throw error;
  }
  const normalized = lines.map((line, index) => {
    const itemCode = String(line?.itemCode ?? '').trim();
    const itemName = String(line?.itemName ?? '').trim();
    const unit = String(line?.unit ?? '').trim();
    const warehouse = String(line?.warehouse ?? '').trim();
    const direction = String(line?.direction ?? '').toUpperCase();
    const quantity = normalizeQuantity(line?.quantity);
    const rawUnitCost = line?.unitCost === null || line?.unitCost === undefined ? '' : String(line.unitCost).trim();
    const parsedUnitCost = rawUnitCost === '' ? null : normalizeQuantity(rawUnitCost);
    const unitCost = parsedUnitCost === null || !Number.isFinite(parsedUnitCost) ? null : parsedUnitCost;
    if (!itemCode || itemCode.length > 100 || !itemName || itemName.length > 200 ||
        !unit || unit.length > 40 || !warehouse || warehouse.length > 150 ||
        !['IN','OUT'].includes(direction) || !Number.isFinite(quantity) || quantity <= 0 ||
        (unitCost !== null && (!Number.isFinite(unitCost) || unitCost < 0))) {
      const error = new Error('یکی از ردیف‌های گردش موجودی اطلاعات نامعتبر دارد.'); error.status = 400; throw error;
    }
    return { lineNo: index + 1, itemCode, itemName, unit, warehouse, direction, quantity, unitCost,
      note: String(line?.note ?? '').slice(0,500) };
  });

  const run = db.transaction(() => {
    const existing = db.prepare('SELECT * FROM stock_transactions WHERE source_type=? AND source_id=?').get(sourceType, sourceId);
    if (existing) {
      const oldLines = db.prepare('SELECT item_code,item_name,unit,warehouse,direction,quantity,unit_cost FROM stock_movements WHERE transaction_id=? ORDER BY line_no').all(existing.id);
      const same = existing.document_no === documentNo && existing.movement_date === movementDate &&
        existing.note === note && oldLines.length === normalized.length && oldLines.every((old, index) => {
        const next = normalized[index];
        return old.item_code === next.itemCode && old.item_name === next.itemName && old.unit === next.unit &&
          old.warehouse === next.warehouse && old.direction === next.direction &&
          Math.abs(old.quantity - next.quantity) < 0.0000001 && (next.unitCost === null || old.unit_cost === next.unitCost);
      });
      if (!same) { const error = new Error('شماره سند قبلاً با ردیف‌های متفاوت در دفتر گردش ثبت شده است.'); error.status = 409; throw error; }
      return { id: existing.id, sourceType, sourceId, documentNo: existing.document_no, date: existing.movement_date,
        lineCount: oldLines.length, duplicate: true };
    }
    // Moving-average valuation is chronological. Reject a late posting that would
    // rewrite the historical cost sequence; use a dated reversal/correction workflow instead.
    if (sourceType === 'opening_balance' &&
        db.prepare('SELECT 1 FROM stock_transactions LIMIT 1').get()) {
      const error = new Error('مانده افتتاحیه فقط یک‌بار و پیش از نخستین گردش انبار قابل ثبت است؛ اصلاح موجودی پس از شروع کار باید از مسیر انبارگردانی انجام شود.');
      error.status = 409;
      throw error;
    }
    for (const line of normalized) {
      const latest = db.prepare(`SELECT t.movement_date AS movementDate
        FROM stock_movements m JOIN stock_transactions t ON t.id=m.transaction_id
        WHERE m.item_code=? AND m.warehouse=?`).all(line.itemCode, line.warehouse).map(row => normalizeJalaliDate(row.movementDate)).sort().at(-1);
      if (latest && movementDate < latest) {
        const error = new Error('ثبت گردش با تاریخ قدیمی‌تر از آخرین گردش این کالا در انبار مجاز نیست؛ برای اصلاح سوابق، از فرایند سند اصلاحی با تأیید مدیر استفاده کنید.');
        error.status = 409;
        throw error;
      }
    }
    for (const line of normalized) {
      if (line.unitCost === null) {
        if (line.direction === 'OUT') line.unitCost = movingAverageBefore(db,line.itemCode,line.warehouse);
        else if (sourceType === 'transfer') {
          const paired = normalized.find(candidate => candidate.direction === 'OUT' && candidate.itemCode === line.itemCode &&
            candidate.quantity === line.quantity && candidate.warehouse !== line.warehouse);
          if (paired) line.unitCost = paired.unitCost === null ? movingAverageBefore(db,paired.itemCode,paired.warehouse) : paired.unitCost;
        } else {
          line.unitCost = movingAverageBefore(db,line.itemCode,line.warehouse);
        }
      }
    }
    const deltas = new Map();
    for (const line of normalized) {
      const key = line.itemCode + '\u0000' + line.warehouse;
      deltas.set(key, (deltas.get(key) || 0) + (line.direction === 'IN' ? line.quantity : -line.quantity));
    }
    for (const [key, delta] of deltas) {
      const [itemCode, warehouse] = key.split('\u0000');
      const current = db.prepare(`SELECT COALESCE(SUM(CASE direction WHEN 'IN' THEN quantity ELSE -quantity END),0) AS balance
        FROM stock_movements WHERE item_code=? AND warehouse=?`).get(itemCode, warehouse).balance;
      if (current + delta < -0.0000001) {
        const error = new Error('موجودی انبار برای کالا ' + itemCode + ' کافی نیست. مانده دفتر: ' + current); error.status = 409; throw error;
      }
    }
    const transactionId = randomUUID();
    db.prepare(`INSERT INTO stock_transactions
      (id,source_type,source_id,document_no,movement_date,note,created_by)
      VALUES(?,?,?,?,?,?,?)`).run(transactionId, sourceType, sourceId, documentNo, movementDate, note, actorId);
    const add = db.prepare(`INSERT INTO stock_movements
      (id,transaction_id,line_no,item_code,item_name,unit,warehouse,direction,quantity,unit_cost,note)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
    for (const line of normalized) add.run(
      randomUUID(), transactionId, line.lineNo, line.itemCode, line.itemName, line.unit,
      line.warehouse, line.direction, line.quantity, line.unitCost, line.note
    );
    return { id: transactionId, sourceType, sourceId, documentNo, date: movementDate, lineCount: normalized.length };
  });
  return run();
}

export function getStockBalances(db, filters = {}) {
  const clauses = [], params = [];
  if (filters.itemCode) { clauses.push('item_code=?'); params.push(String(filters.itemCode)); }
  if (filters.warehouse) { clauses.push('warehouse=?'); params.push(String(filters.warehouse)); }
  if (Array.isArray(filters.warehouses)) { if (!filters.warehouses.length) clauses.push('1=0'); else { clauses.push('warehouse IN ('+filters.warehouses.map(()=>'?').join(',')+')'); params.push(...filters.warehouses); } }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  return db.prepare(`SELECT item_code AS itemCode,item_name AS itemName,unit,warehouse,
    SUM(CASE direction WHEN 'IN' THEN quantity ELSE -quantity END) AS balance
    FROM stock_movements ${where}
    GROUP BY item_code,item_name,unit,warehouse ORDER BY warehouse,item_name`).all(...params);
}

export function listStockMovements(db, filters = {}) {
  const clauses = [], params = [];
  if (filters.itemCode) { clauses.push('m.item_code=?'); params.push(String(filters.itemCode)); }
  if (filters.warehouse) { clauses.push('m.warehouse=?'); params.push(String(filters.warehouse)); }
  if (Array.isArray(filters.warehouses)) { if (!filters.warehouses.length) clauses.push('1=0'); else { clauses.push('m.warehouse IN ('+filters.warehouses.map(()=>'?').join(',')+')'); params.push(...filters.warehouses); } }
  if (filters.from) { clauses.push('t.movement_date>=?'); params.push(normalizeJalaliDate(filters.from)); }
  if (filters.to) { clauses.push('t.movement_date<=?'); params.push(normalizeJalaliDate(filters.to)); }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  const limit = Math.max(1, Math.min(10000, Number(filters.limit) || 200));
  const offset = Math.max(0, Math.min(10000000, Number(filters.offset) || 0));
  return db.prepare(`SELECT t.id AS transactionId,t.source_type AS sourceType,t.source_id AS sourceId,
    t.document_no AS documentNo,t.movement_date AS date,t.note AS transactionNote,
    m.line_no AS lineNo,m.item_code AS itemCode,m.item_name AS itemName,m.unit,m.warehouse,
    m.direction,m.quantity,m.unit_cost AS unitCost,m.note,m.created_at AS createdAt
    FROM stock_movements m JOIN stock_transactions t ON t.id=m.transaction_id
    ${where} ORDER BY t.rowid DESC,m.line_no LIMIT ? OFFSET ?`).all(...params, limit, offset);
}
