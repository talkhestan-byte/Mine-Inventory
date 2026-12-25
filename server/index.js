import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import Database from 'better-sqlite3';
import { rateLimit } from 'express-rate-limit';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { initializeStockLedger, migrateSnapshotOpeningBalances, createStockTransaction, getStockBalances, listStockMovements, getStockValuation } from './stock-ledger.js';
import { migrateLegacyStockDocuments } from './document-store.js';
import { validateSnapshotStockBalances } from './stock-snapshot-guard.js';
import { validateStockDocumentTransitions } from './stock-document-guard.js';
import { collectWorkflowTransitions } from './workflow-audit.js';
import { listWorkflowEvents } from './workflow-access.js';
import { defaultRolePermissions, normalizeRolePermissions } from './role-policy.js';
import { isValidJalaliDate } from './date-validation.js';
import { createDatabaseBackup, listDatabaseBackups } from './backup-manager.js';
import { projectSnapshotForUser, mergeSnapshotForUser } from './warehouse-scope.js';
import { applyStockCommandToSnapshot } from './stock-command.js';
import { validateNoVarianceStocktake } from './stocktake-approval.js';
import { initializeWarehouseStore, syncWarehouseStore, loadWarehouseStore } from './warehouse-store.js';
import { initializeRepairs, createRepairOrder, listRepairOrders, getRepairOrder, approveRepairOrder, dispatchRepairOrder, receiveRepairOrder } from './repairs.js';
import { initializeAccounting, registerAccountingRoutes } from './accounting.js';
import { initializeProcurement, createSupplier, listSuppliers, createPurchaseOrder, getPurchaseOrder, listPurchaseOrders, approvePurchaseOrder, receivePurchaseOrder, createStockReservation, closeStockReservation, listStockReservations, getReservedQuantity, validateUnreservedOutflow, consumeReservationsForSource, createStockReturn, getStockReturn, listStockReturns, approveStockReturn, postStockReturn } from './procurement.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const dataDir = path.resolve(process.env.DATA_DIR || path.join(root, 'data'));
fs.mkdirSync(dataDir, { recursive: true });

const required = ['JWT_SECRET', 'BOOTSTRAP_ADMIN_USERNAME', 'BOOTSTRAP_ADMIN_PASSWORD'];
for (const key of required) {
  if (!process.env[key] || process.env[key].length < (key === 'BOOTSTRAP_ADMIN_PASSWORD' ? 12 : 1)) {
    throw new Error(`Missing or too short environment variable: ${key}`);
  }
}
if (process.env.JWT_SECRET.length < 32) throw new Error('JWT_SECRET must contain at least 32 characters.');

const db = new Database(path.join(dataDir, 'mine-inventory.sqlite'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL CHECK(role IN ('manager','accountant','storekeeper')),
  password_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  must_change_password INTEGER NOT NULL DEFAULT 1 CHECK(must_change_password IN (0,1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS records (
  id TEXT PRIMARY KEY,
  module TEXT NOT NULL,
  data_json TEXT NOT NULL,
  created_by INTEGER NOT NULL REFERENCES users(id),
  updated_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_records_module_updated ON records(module, updated_at DESC);
CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id),
  username TEXT NOT NULL,
  action TEXT NOT NULL,
  module TEXT NOT NULL,
  record_id TEXT,
  details TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);
CREATE TABLE IF NOT EXISTS issued_document_numbers (
  number TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  day TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  issued_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS document_sequences (
  type TEXT NOT NULL,
  day TEXT NOT NULL,
  last_number INTEGER NOT NULL,
  PRIMARY KEY(type,day)
);
CREATE TABLE IF NOT EXISTS role_permissions (
  role TEXT PRIMARY KEY CHECK(role IN ('manager','accountant','storekeeper')),
  permissions_json TEXT NOT NULL,
  updated_by INTEGER REFERENCES users(id),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS user_warehouse_access (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  warehouse TEXT NOT NULL,
  assigned_by INTEGER NOT NULL REFERENCES users(id),
  assigned_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(user_id, warehouse)
);
CREATE INDEX IF NOT EXISTS idx_user_warehouse_access_warehouse ON user_warehouse_access(warehouse);
`);

initializeStockLedger(db);

const recordColumns = db.prepare("PRAGMA table_info(records)").all().map(column => column.name);
if (!recordColumns.includes('version')) db.exec('ALTER TABLE records ADD COLUMN version INTEGER NOT NULL DEFAULT 1');

const userCount = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
if (userCount === 0) {
  const hash = bcrypt.hashSync(process.env.BOOTSTRAP_ADMIN_PASSWORD, 12);
  db.prepare('INSERT INTO users(username,full_name,role,password_hash,must_change_password) VALUES(?,?,\'manager\',?,1)')
    .run(process.env.BOOTSTRAP_ADMIN_USERNAME, 'مدیر معدن', hash);
  console.log('Initial manager account created. Change its password after first login.');
}

const legacyLedgerMigration = migrateSnapshotOpeningBalances(db);
const legacyDocumentMigration = migrateLegacyStockDocuments(db);
if (legacyDocumentMigration.migrated) console.log('Legacy stock documents copied to isolated document store:', legacyDocumentMigration.imported);
if (legacyLedgerMigration.migrated) console.log('Legacy opening balances imported into stock ledger:', legacyLedgerMigration.lines);

const app = express();
app.disable('x-powered-by');
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
app.use(express.json({ limit: '20mb' }));
app.use(cookieParser());

const PORT = Number(process.env.PORT || 8091);
const HOST = process.env.HOST || '0.0.0.0';
const COOKIE = 'mine_inventory_session';
const tokenOptions = { httpOnly: true, sameSite: 'strict', secure: process.env.COOKIE_SECURE === 'true', path: '/' };
const modules = ['users','dashboard','items','warehouses','receipts','issues','transfers','requisitions','procurement','repairs','machines','fuel-oil','stocktake','reports','settings','app-state'];
const warehouseNames = [
  'انبار روغن و گریس و فیلتر',
  'انبار سوخت',
  'انبار ابزارآلات و برق و تأسیسات',
  'انبار قطعات سنگ‌شکن',
  'انبار قطعات مستعمل'
];
const initialWarehouseSnapshotRow=db.prepare("SELECT data_json FROM records WHERE module='app-state' AND id='singleton'").get();
initializeWarehouseStore(db,initialWarehouseSnapshotRow?JSON.parse(initialWarehouseSnapshotRow.data_json).snapshot||{}:null);
initializeProcurement(db);
initializeRepairs(db);
initializeAccounting(db);
const allActions = ['read','create','update','delete','approve'];
const policy = {
  manager: Object.fromEntries(modules.map(m => [m, allActions])),
  accountant: Object.fromEntries(modules.map(m => [m, ['read']])),
  storekeeper: Object.fromEntries(modules.filter(m => !['settings'].includes(m)).map(m => [m, ['read','create','update','delete','approve']]))
};
policy.accountant.users = ['read'];
policy.storekeeper.users = ['read'];

for (const role of ['accountant','storekeeper']) {
  const saved = db.prepare('SELECT permissions_json FROM role_permissions WHERE role=?').get(role);
  const permissions = normalizeRolePermissions(role, saved ? JSON.parse(saved.permissions_json) : defaultRolePermissions[role]);
  policy[role] = permissions;
  if (!saved) db.prepare('INSERT INTO role_permissions(role,permissions_json) VALUES(?,?)').run(role, JSON.stringify(permissions));
}
policy.manager = normalizeRolePermissions('manager', {});


function sameJson(a,b){return JSON.stringify(a)===JSON.stringify(b);}
function validateStockDocumentWrite(req,res,next){
  if(req.params.module!=='app-state')return next();
  const incoming=req.body?.data?.snapshot;
  if(!incoming||typeof incoming!=='object')return res.status(400).json({error:'ساختار اطلاعات اصلی سامانه نامعتبر است.'});
  const currentRow=db.prepare("SELECT data_json FROM records WHERE module='app-state' AND id='singleton'").get();
  const current=currentRow?JSON.parse(currentRow.data_json).snapshot||{}:{};
  if(req.user.role==='manager'&&currentRow){
    const sameExcept=(next,old,mutable)=>{
      if(!next||!old||typeof next!=='object'||typeof old!=='object')return false;
      const a={...next},b={...old};for(const key of mutable){delete a[key];delete b[key];}
      return sameJson(a,b);
    };
    for(const key of ['masterState','inventorySettings','machineState','fuelOilState','stocktakeState'])
      if(!sameJson(incoming[key],current[key]))return res.status(403).json({error:'مدیر معدن از مسیر مخزن عمومی اجازه تغییر مستقیم اطلاعات پایه، مصرف یا شمارش انبار را ندارد؛ از عملیات اختصاصی استفاده کنید.'});
    const checkManagerRows=(nextRows,oldRows,label,mutable)=>{
      const next=Array.isArray(nextRows)?nextRows:[],old=Array.isArray(oldRows)?oldRows:[];
      if(next.length!==old.length)return label;
      const oldById=new Map(old.map(row=>[String(row.id),row]));
      for(const row of next){const prior=oldById.get(String(row.id));if(!prior||!sameExcept(row,prior,mutable))return label;}
      return '';
    };
    let blocked=checkManagerRows(incoming.stockRequestState,current.stockRequestState,'درخواست کالا',['status','reviewNote','history']);
    if(blocked)return res.status(403).json({error:'مدیر فقط مجاز به تصمیم‌گیری و درج نظر روی درخواست‌های موجود است؛ ایجاد، حذف یا تغییر مشخصات درخواست از این مسیر مجاز نیست.'});
    for(const [type,label] of [['receipt','رسید'],['issue','حواله']]){
      blocked=checkManagerRows(incoming.inventoryDocState?.[type],current.inventoryDocState?.[type],'سند '+label,['status','history']);
      if(blocked)return res.status(403).json({error:'مدیر فقط مجاز به تأیید وضعیت اسناد موجود است؛ ایجاد، حذف یا تغییر اقلام سند از این مسیر مجاز نیست.'});
    }
    blocked=checkManagerRows(incoming.transferState?.records,current.transferState?.records,'انتقال',['status','history']);
    if(blocked)return res.status(403).json({error:'مدیر فقط مجاز به تصمیم‌گیری روی انتقال‌های موجود است؛ ایجاد، حذف یا تغییر اقلام انتقال از این مسیر مجاز نیست.'});
  }
  const groups=[
    ['receipt','receipt',incoming?.inventoryDocState?.receipt,current?.inventoryDocState?.receipt],
    ['issue','issue',incoming?.inventoryDocState?.issue,current?.inventoryDocState?.issue],
    ['transfer','transfer',incoming?.transferState?.records,current?.transferState?.records],
    ['request','requisition',incoming?.stockRequestState,current?.stockRequestState]
  ];
  for(const [type,kind,nextRows,oldRows] of groups){
    for(const doc of Array.isArray(nextRows)?nextRows:[]){
      const old=(Array.isArray(oldRows)?oldRows:[]).find(item=>String(item?.id)===String(doc?.id));
      if((!old||String(old.date||'')!==String(doc.date||''))&&!isValidJalaliDate(doc.date))
        return res.status(400).json({error:'تاریخ سند باید معتبر و به تقویم شمسی با قالب سال/ماه/روز باشد.'});
    }
    const previous=new Map((Array.isArray(oldRows)?oldRows:[]).filter(x=>x?.id!=null).map(x=>[String(x.id),x]));
    for(const doc of Array.isArray(nextRows)?nextRows:[]){
      const old=previous.get(String(doc.id));
      if(old&&String(old.no||'')!==String(doc.no||''))return res.status(409).json({error:'شماره سند پس از ثبت قابل تغییر نیست.'});
      if(old&&old.status!==doc.status){
        const transitions={
          receipt:{'پیش‌نویس':'storekeeper','در انتظار تأیید':'manager'},
          issue:{'پیش‌نویس':'storekeeper','در انتظار تأیید':'manager','آماده تحویل':'storekeeper','تحویل‌شده':'storekeeper'},
          transfer:{pending:'manager',approved:'storekeeper',dispatched:'storekeeper'},
          request:{'در انتظار بررسی':'manager'}
        };
        const requiredRole=transitions[type]?.[old.status];
        if(!requiredRole||req.user.role!==requiredRole&&!(requiredRole==='storekeeper'&&req.user.role==='manager'))
          return res.status(403).json({error:'تغییر وضعیت این سند برای نقش کاربری شما مجاز نیست.'});
        const oldHistory=Array.isArray(old.history)?old.history:[];
        const newHistory=Array.isArray(doc.history)?doc.history:[];
        const actor=req.user.fullName||req.user.username;
        const priorActor=oldHistory.at(-1)?.user||'';
        const author=oldHistory[0]?.user||'';
        if(!newHistory.length||![actor,req.user.username,'انباردار'].includes(newHistory.at(-1)?.user))
          return res.status(403).json({error:'تغییر وضعیت باید با هویت کاربر واردشده در تاریخچه سند ثبت شود.'});
        if(['تأیید شده','آماده تحویل','approved','تأیید شده'].includes(doc.status)&&author===actor)
          return res.status(403).json({error:'ثبت‌کننده سند مجاز به تأیید همان سند نیست.'});
        if(['تحویل‌شده','دریافت تأیید شد','dispatched','completed'].includes(doc.status)&&priorActor===actor)
          return res.status(403).json({error:'تحویل‌دهنده و تأییدکننده/مرحله قبلی سند باید دو کاربر متفاوت باشند.'});
      }
      if(!old){
        const issued=db.prepare('SELECT type FROM issued_document_numbers WHERE number=?').get(String(doc.no||''));
        if(!issued||issued.type!==type)return res.status(409).json({error:'شماره سند باید از شماره‌گذار یکتای سرور دریافت شود.'});
      }
    }
  }
  for(const [rows,oldRows] of [
    [incoming?.machineState?.usage,current?.machineState?.usage],
    [incoming?.fuelOilState?.records,current?.fuelOilState?.records],
    [incoming?.stocktakeState?.sessions,current?.stocktakeState?.sessions]
  ]){
    const oldMap=new Map((Array.isArray(oldRows)?oldRows:[]).map(item=>[String(item.id),item]));
    for(const doc of Array.isArray(rows)?rows:[]){
      const old=oldMap.get(String(doc.id));
      if((!old||String(old.date||'')!==String(doc.date||''))&&!isValidJalaliDate(doc.date))
        return res.status(400).json({error:'تاریخ عملیات باید معتبر و به تقویم شمسی با قالب سال/ماه/روز باشد.'});
    }
  }
    const hasTransaction=(sourceType,sourceId)=>{
    if(db.prepare('SELECT 1 FROM stock_transactions WHERE source_type=? AND source_id=?').get(sourceType,String(sourceId)))return true;
    if(sourceType==='stocktake'){
      const session=(incoming.stocktakeState?.sessions||[]).find(item=>String(item.id)===String(sourceId));
      const previousSession=(current.stocktakeState?.sessions||[]).find(item=>String(item.id)===String(sourceId));
      if(!session)return false;
      const oldApplied=new Set((previousSession?.lines||[]).filter(line=>line.applied).map(line=>String(line.itemCode||line.code)));
      const pending=(session.lines||[]).filter(line=>line.applied&&line.actual!==null&&!oldApplied.has(String(line.itemCode||line.code)));
      const balances=getStockBalances(db);
      return pending.length>0&&pending.every(line=>Math.abs(Number(line.actual)-Number(balances.find(item=>item.itemCode===String(line.itemCode||line.code)&&item.warehouse===session.store)?.balance||0))<1e-7);
    }
    return false;
  };
  try{validateStockDocumentTransitions(incoming,current,hasTransaction);}
  catch(error){return res.status(error.status||409).json({error:error.message});}
  next();
}
function validateLedgerSnapshotWrite(req,res,next){
  if(req.params.module!=='app-state')return next();
  const snapshot=req.body?.data?.snapshot;
  if(!snapshot||typeof snapshot!=='object')return res.status(400).json({error:'ساختار اطلاعات اصلی سامانه نامعتبر است.'});
  try{validateSnapshotStockBalances(snapshot,getStockBalances(db));}
  catch(error){return res.status(error.status||409).json({error:error.message});}
  next();
}
function scopeAppStateWrite(req,res,next){
  if(req.params.module!=='app-state'||req.user.role!=='storekeeper')return next();
  const incoming=req.body?.data?.snapshot;
  if(!incoming||typeof incoming!=='object')return res.status(400).json({error:'ساختار اطلاعات انبار نامعتبر است.'});
  const currentRow=db.prepare("SELECT data_json FROM records WHERE module='app-state' AND id='singleton'").get();
  if(!currentRow)return res.status(404).json({error:'مخزن اصلی اطلاعات پیدا نشد.'});
  try{
    const current=JSON.parse(currentRow.data_json).snapshot||{};
    req.body.data.snapshot=mergeSnapshotForUser(current,incoming,req.user,assignedWarehouses(req.user.id));
    next();
  }catch(error){return res.status(error.status||400).json({error:error.message});}
}
function validateAppStateWrite(req,res,next){
  if(req.params.module!=='app-state')return next();
  const incoming=req.body?.data?.snapshot;
  if(!incoming||typeof incoming!=='object')return res.status(400).json({error:'ساختار اطلاعات انبار نامعتبر است.'});
  const currentRow=db.prepare("SELECT data_json FROM records WHERE module='app-state' AND id='singleton'").get();
  const current=currentRow?JSON.parse(currentRow.data_json).snapshot||{}:{};
  if(req.user.role==='storekeeper'&&!currentRow)return res.status(403).json({error:'ایجاد اطلاعات پایه سامانه فقط در اختیار مدیر معدن است.'});
  if(req.user.role==='storekeeper'&&!sameJson(incoming.inventorySettings,current.inventorySettings))
    return res.status(403).json({error:'تغییر تنظیمات سامانه فقط در اختیار مدیر معدن است.'});
  const oldRequests=new Map((current.stockRequestState||[]).map(item=>[String(item.id),item]));
  const nextRequests=Array.isArray(incoming.stockRequestState)?incoming.stockRequestState:[];
  for(const item of nextRequests){
    const id=String(item.id||''),old=oldRequests.get(id);
    const history=Array.isArray(item.history)?item.history:[];
    const oldHistory=Array.isArray(old?.history)?old.history:[];
    if(!old){
      if(req.user.role!=='storekeeper'||item.status!=='در انتظار بررسی'||
         item.purchaseStatus!=='در انتظار تصمیم مدیر'||history.length!==1||
         !Array.isArray(item.images)||!item.images.some(url=>/^\/api\/attachments\/[0-9a-f-]{36}$/i.test(String(url)))||
         history.some(event=>event.user!==req.user.fullName&&event.user!==req.user.username&&event.user!=='انباردار'))
        return res.status(403).json({error:'ثبت درخواست جدید فقط توسط انباردار و همراه تصویر فرم فیزیکی معتبر مجاز است.'});
      continue;
    }
    const immutableFields=['no','date','person','unit','itemCode','itemName','itemUnit','qty','store','priority','needed','reason','images'];
    if(immutableFields.some(key=>!sameJson(item[key],old[key])))
      return res.status(403).json({error:'مشخصات اصلی درخواست ثبت‌شده قابل تغییر نیست؛ برای اصلاح، درخواست جدید ثبت کنید.'});
    if(history.length<oldHistory.length||!sameJson(history.slice(0,oldHistory.length),oldHistory))
      return res.status(403).json({error:'تاریخچه درخواست قابل حذف یا ویرایش نیست.'});
    if(history.slice(oldHistory.length).some(event=>event.user!==req.user.fullName&&event.user!==req.user.username&&event.user!=='انباردار'))
      return res.status(403).json({error:'هویت ثبت‌کننده رویداد جدید با کاربر واردشده مطابقت ندارد.'});
    if(item.status!==old.status){
      if(req.user.role!=='manager'||old.status!=='در انتظار بررسی'||!['تأیید شده','نیازمند اصلاح','رد شده'].includes(item.status))
        return res.status(403).json({error:'تغییر وضعیت درخواست فقط در مرحله و اختیار مجاز امکان‌پذیر است.'});
      const author=oldHistory[0]?.user||'';
      const actor=req.user.fullName||req.user.username;
      if(item.status==='تأیید شده'&&[actor,req.user.username].includes(author))
        return res.status(403).json({error:'ثبت‌کننده درخواست مجاز به تأیید درخواست خودش نیست.'});
      if(item.status==='تأیید شده'&&!item.reviewNote?.trim())
        return res.status(400).json({error:'ثبت نظر مدیر هنگام تأیید درخواست الزامی است.'});
    }
    if(item.reviewNote!==old.reviewNote&&req.user.role!=='manager')
      return res.status(403).json({error:'ثبت نظر بررسی فقط در اختیار مدیر معدن است.'});
    if(item.purchaseStatus!==old.purchaseStatus){
      const transitions={
        'در انتظار تصمیم مدیر':['در حال خرید توسط انباردار','ارجاع دستی به مسئول خرید'],
        'در حال خرید توسط انباردار':['خرید انجام‌شده؛ در انتظار ثبت رسید انبار'],
        'ارجاع دستی به مسئول خرید':['خرید انجام‌شده؛ در انتظار ثبت رسید انبار']
      };
      if(req.user.role!=='storekeeper'||old.status!=='تأیید شده'||!(transitions[old.purchaseStatus]||[]).includes(item.purchaseStatus))
        return res.status(403).json({error:'شروع یا تکمیل خرید فقط توسط انباردار و پس از تأیید مدیر درخواست مجاز است.'});
    }
  }
  for(const old of current.stockRequestState||[]){
    if(!nextRequests.some(item=>String(item.id)===String(old.id)))
      return res.status(403).json({error:'حذف درخواست ثبت‌شده مجاز نیست.'});
  }
  next();
}

function audit(user, action, module, recordId = null, details = '') {
  db.prepare('INSERT INTO audit_logs(user_id,username,action,module,record_id,details) VALUES(?,?,?,?,?,?)')
    .run(user?.id ?? null, user?.username ?? 'system', action, module, recordId, String(details).slice(0, 1000));
}
function safeUser(row) {
  return { id: row.id, username: row.username, fullName: row.full_name, phone: row.phone, role: row.role,
    active: Boolean(row.active), mustChangePassword: Boolean(row.must_change_password) };
}
function auth(req, res, next) {
  const token = req.cookies[COOKIE];
  if (!token) return res.status(401).json({ error: 'ورود به سامانه لازم است.' });
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    const user = db.prepare('SELECT * FROM users WHERE id=? AND active=1').get(payload.sub);
    if (!user) return res.status(401).json({ error: 'حساب کاربری فعال نیست.' });
    req.user = safeUser(user);
    next();
  } catch {
    res.clearCookie(COOKIE, tokenOptions);
    return res.status(401).json({ error: 'نشست ورود معتبر نیست؛ دوباره وارد شوید.' });
  }
}
function permit(module, action) {
  return (req, res, next) => {
    if (!(policy[req.user.role]?.[module] || []).includes(action)) {
      return res.status(403).json({ error: 'برای این عملیات دسترسی ندارید.' });
    }
    next();
  };
}
function assignedWarehouses(userId) {
  return db.prepare('SELECT warehouse FROM user_warehouse_access WHERE user_id=? ORDER BY warehouse').all(userId).map(row=>row.warehouse);
}
function canUseWarehouse(user, warehouse) {
  return user.role==='manager' || assignedWarehouses(user.id).includes(String(warehouse||''));
}
app.use('/api', (req, res, next) => {
  const origin = req.get('origin');
  if (origin) {
    const expected = process.env.APP_ORIGIN || `${req.protocol}://${req.get('host')}`;
    if (origin !== expected) return res.status(403).json({ error: 'درخواست از مبدأ نامعتبر رد شد.' });
  }
  next();
});
app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'mine-inventory', database: 'connected' }));
registerAccountingRoutes(app,{db,auth,audit});

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'تعداد تلاش‌های ورود بیش از حد است؛ کمی بعد دوباره تلاش کنید.' } });
app.post('/api/auth/login', loginLimiter, (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string' || username.length > 80 || password.length > 200) {
    return res.status(400).json({ error: 'نام کاربری یا رمز عبور نامعتبر است.' });
  }
  const row = db.prepare('SELECT * FROM users WHERE username=? AND active=1').get(username.trim());
  if (!row || !bcrypt.compareSync(password, row.password_hash)) {
    audit(null, 'login_failed', 'auth', null, username.trim());
    return res.status(401).json({ error: 'نام کاربری یا رمز عبور اشتباه است.' });
  }
  const token = jwt.sign({ sub: row.id, role: row.role }, process.env.JWT_SECRET, { expiresIn: '8h', issuer: 'mine-inventory' });
  res.cookie(COOKIE, token, { ...tokenOptions, maxAge: 8 * 60 * 60 * 1000 });
  audit(safeUser(row), 'login', 'auth');
  res.json({ user: safeUser(row), permissions: policy[row.role] });
});
app.post('/api/auth/logout', auth, (req, res) => {
  audit(req.user, 'logout', 'auth');
  res.clearCookie(COOKIE, tokenOptions);
  res.json({ ok: true });
});
app.get('/api/auth/me', auth, (req, res) => res.json({ user: req.user, permissions: policy[req.user.role] }));
app.post('/api/auth/change-password', auth, (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string' || newPassword.length < 12 || newPassword.length > 200) {
    return res.status(400).json({ error: 'رمز جدید باید حداقل ۱۲ نویسه داشته باشد.' });
  }
  const row = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
  if (!bcrypt.compareSync(currentPassword, row.password_hash)) return res.status(400).json({ error: 'رمز فعلی صحیح نیست.' });
  db.prepare('UPDATE users SET password_hash=?,must_change_password=0,updated_at=CURRENT_TIMESTAMP WHERE id=?')
    .run(bcrypt.hashSync(newPassword, 12), req.user.id);
  audit(req.user, 'change_password', 'users');
  res.clearCookie(COOKIE, tokenOptions);
  res.json({ ok: true, message: 'رمز تغییر کرد؛ دوباره وارد شوید.' });
});

app.post('/api/numbering/:type', auth, (req,res) => {
  if(!['manager','storekeeper'].includes(req.user.role))return res.status(403).json({error:'شماره‌گذاری اسناد برای این نقش مجاز نیست.'});
  const type=String(req.params.type||'');
  const prefixes={receipt:'RC',issue:'IS',transfer:'TR',request:'RQ'};
  if(!prefixes[type])return res.status(400).json({error:'نوع سند برای شماره‌گذاری معتبر نیست.'});
  const dateParts=new Intl.DateTimeFormat('en-US-u-ca-persian',{year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date());
  const datePart=type=>dateParts.find(part=>part.type===type)?.value||'';
  const day=datePart('year')+datePart('month')+datePart('day');
  const allocate=db.transaction(()=>{
    const current=db.prepare('SELECT last_number FROM document_sequences WHERE type=? AND day=?').get(type,day);
    const sequence=(current?.last_number||0)+1;
    db.prepare('INSERT INTO document_sequences(type,day,last_number) VALUES(?,?,?) ON CONFLICT(type,day) DO UPDATE SET last_number=excluded.last_number').run(type,day,sequence);
    const number=prefixes[type]+'-'+day+'-'+String(sequence).padStart(6,'0');
    db.prepare('INSERT INTO issued_document_numbers(number,type,day,sequence,issued_by) VALUES(?,?,?,?,?)').run(number,type,day,sequence,req.user.id);
    return {number,sequence};
  });
  const {number,sequence}=allocate();
  audit(req.user,'allocate_document_number',type,number);
  res.status(201).json({number,sequence,day});
});

app.get('/api/permissions', auth, (req,res) => {
  if (req.user.role !== 'manager') return res.status(403).json({error:'فقط مدیر معدن می‌تواند مجوز نقش‌ها را مشاهده کند.'});
  const rows = db.prepare('SELECT role,permissions_json,updated_at FROM role_permissions ORDER BY role').all();
  res.json({roles:Object.fromEntries(rows.map(row=>[row.role,JSON.parse(row.permissions_json)])),updatedAt:rows.map(row=>({role:row.role,updatedAt:row.updated_at}))});
});
app.put('/api/permissions', auth, (req,res) => {
  if (req.user.role !== 'manager') return res.status(403).json({error:'فقط مدیر معدن می‌تواند مجوز نقش‌ها را تغییر دهد.'});
  const incoming=req.body?.roles;
  if (!incoming || typeof incoming!=='object' || Array.isArray(incoming)) return res.status(400).json({error:'ساختار مجوزها نامعتبر است.'});
  const save=db.transaction(()=>{
    const result={};
    for (const role of ['accountant','storekeeper']) {
      const permissions=normalizeRolePermissions(role,incoming[role]);
      db.prepare('INSERT INTO role_permissions(role,permissions_json,updated_by,updated_at) VALUES(?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(role) DO UPDATE SET permissions_json=excluded.permissions_json,updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP')
        .run(role,JSON.stringify(permissions),req.user.id);
      policy[role]=permissions;
      result[role]=permissions;
    }
    policy.manager=normalizeRolePermissions('manager',{});
    audit(req.user,'update_role_permissions','users',null,'accountant and storekeeper');
    return result;
  });
  res.json({roles:save()});
});

app.get('/api/users', auth, permit('users','read'), (_req, res) => {
  const rows = db.prepare('SELECT * FROM users ORDER BY id').all();
  res.json(rows.map(safeUser));
});
app.post('/api/users', auth, permit('users','create'), (req, res) => {
  const { username, fullName, phone = '', role, password } = req.body || {};
  if (![username,fullName,password].every(x => typeof x === 'string' && x.trim()) ||
      !['manager','accountant','storekeeper'].includes(role) || password.length < 12) {
    return res.status(400).json({ error: 'اطلاعات کاربر یا رمز عبور معتبر نیست.' });
  }
  try {
    const result = db.prepare('INSERT INTO users(username,full_name,phone,role,password_hash) VALUES(?,?,?,?,?)')
      .run(username.trim(), fullName.trim(), String(phone).slice(0,40), role, bcrypt.hashSync(password,12));
    audit(req.user,'create_user','users',String(result.lastInsertRowid),username.trim());
    res.status(201).json(safeUser(db.prepare('SELECT * FROM users WHERE id=?').get(result.lastInsertRowid)));
  } catch (e) {
    if (String(e.code).includes('CONSTRAINT')) return res.status(409).json({ error: 'این نام کاربری قبلاً ثبت شده است.' });
    throw e;
  }
});
app.patch('/api/users/:id', auth, permit('users','update'), (req, res) => {
  const id = Number(req.params.id), current = db.prepare('SELECT * FROM users WHERE id=?').get(id);
  if (!current) return res.status(404).json({ error: 'کاربر پیدا نشد.' });
  const { fullName = current.full_name, phone = current.phone, role = current.role, active = Boolean(current.active) } = req.body || {};
  if (!['manager','accountant','storekeeper'].includes(role) || typeof fullName !== 'string' || typeof active !== 'boolean') return res.status(400).json({ error: 'اطلاعات نامعتبر است.' });
  if (id === req.user.id && (!active || role !== 'manager')) return res.status(400).json({ error: 'نمی‌توانید دسترسی حساب مدیر خودتان را حذف کنید.' });
  if (current.role === 'manager' && (role !== 'manager' || !active) && db.prepare("SELECT COUNT(*) n FROM users WHERE role='manager' AND active=1").get().n < 2)
    return res.status(400).json({ error: 'حداقل یک مدیر فعال باید باقی بماند.' });
  db.prepare('UPDATE users SET full_name=?,phone=?,role=?,active=?,updated_at=CURRENT_TIMESTAMP WHERE id=?')
    .run(fullName.trim(),String(phone).slice(0,40),role,active?1:0,id);
  audit(req.user,'update_user','users',String(id),`role=${role};active=${active}`);
  res.json(safeUser(db.prepare('SELECT * FROM users WHERE id=?').get(id)));
});

app.get('/api/users/:id/warehouses', auth, (req,res) => {
  if(req.user.role!=='manager')return res.status(403).json({error:'فقط مدیر معدن می‌تواند انبارهای مجاز کاربران را مشاهده کند.'});
  const id=Number(req.params.id);
  if(!Number.isSafeInteger(id)||!db.prepare('SELECT 1 FROM users WHERE id=?').get(id))return res.status(404).json({error:'کاربر پیدا نشد.'});
  res.json(assignedWarehouses(id));
});
app.put('/api/users/:id/warehouses', auth, (req,res) => {
  if(req.user.role!=='manager')return res.status(403).json({error:'فقط مدیر معدن می‌تواند انبارهای مجاز کاربران را تعیین کند.'});
  const id=Number(req.params.id);
  if(!Number.isSafeInteger(id)||!db.prepare('SELECT 1 FROM users WHERE id=?').get(id))return res.status(404).json({error:'کاربر پیدا نشد.'});
  const warehouses=req.body?.warehouses;
  if(!Array.isArray(warehouses)||warehouses.length>warehouseNames.length||warehouses.some(x=>typeof x!=='string'||!warehouseNames.includes(x.trim()))||new Set(warehouses).size!==warehouses.length)
    return res.status(400).json({error:'فهرست انبارهای مجاز نامعتبر است.'});
  const save=db.transaction(()=>{
    db.prepare('DELETE FROM user_warehouse_access WHERE user_id=?').run(id);
    const insert=db.prepare('INSERT INTO user_warehouse_access(user_id,warehouse,assigned_by) VALUES(?,?,?)');
    for(const warehouse of warehouses)insert.run(id,warehouse.trim(),req.user.id);
  });
  save();
  audit(req.user,'assign_warehouses','users',String(id),warehouses.join(' | '));
  res.json({userId:id,warehouses:assignedWarehouses(id)});
});

app.get('/api/data/:module', auth, (req, res, next) => {
  if (!modules.includes(req.params.module)) return res.status(404).json({ error: 'بخش موردنظر پیدا نشد.' });
  return permit(req.params.module,'read')(req,res,() => {
    const rows = db.prepare('SELECT id,data_json,created_at,updated_at,version FROM records WHERE module=? ORDER BY updated_at DESC').all(req.params.module);
    const warehouses=req.user.role==='storekeeper'?assignedWarehouses(req.user.id):undefined;
    try{
      res.json(rows.map(row => {
        const data=JSON.parse(row.data_json);
        if(req.params.module==='app-state'&&req.user.role==='storekeeper'&&data.snapshot){
          const scoped=loadWarehouseStore(db,data.snapshot,warehouses);
          data.snapshot=projectSnapshotForUser(scoped,req.user,warehouses);
        }
        return { id: row.id, ...data, _createdAt: row.created_at, _updatedAt: row.updated_at, _version: row.version };
      }));
    }catch(error){return res.status(error.status||400).json({error:error.message});}
  });
});
app.post('/api/data/:module', auth, (req, res, next) => {
  if (!modules.includes(req.params.module)) return res.status(404).json({ error: 'بخش موردنظر پیدا نشد.' });
  if (req.params.module === 'app-state' && req.user.role !== 'manager') return res.status(403).json({ error: 'ایجاد مخزن اصلی اطلاعات فقط در اختیار مدیر معدن است.' });
  permit(req.params.module,'create')(req,res,() => validateStockDocumentWrite(req,res,() => validateLedgerSnapshotWrite(req,res,() => {
    const data = req.body?.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return res.status(400).json({ error: 'ساختار اطلاعات نامعتبر است.' });
    const id = String(req.body.id || randomUUID());
    if (id.length > 100) return res.status(400).json({ error: 'شناسه نامعتبر است.' });
    const create=db.transaction(()=>{
      db.prepare('INSERT INTO records(id,module,data_json,created_by,updated_by) VALUES(?,?,?,?,?)')
        .run(id,req.params.module,JSON.stringify(data),req.user.id,req.user.id);
      if(req.params.module==='app-state')syncWarehouseStore(db,data.snapshot||{});
      audit(req.user,'create',req.params.module,id);
    });
    create();
    res.status(201).json({ id, ...data });
  })));
});
app.put('/api/data/:module/:id', auth, (req, res, next) => {
  if (!modules.includes(req.params.module)) return res.status(404).json({ error: 'بخش موردنظر پیدا نشد.' });
  permit(req.params.module,'update')(req,res,() => scopeAppStateWrite(req,res,() => validateAppStateWrite(req,res,() => validateStockDocumentWrite(req,res,() => validateLedgerSnapshotWrite(req,res,() => {
    const data = req.body?.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return res.status(400).json({ error: 'ساختار اطلاعات نامعتبر است.' });
    const current = db.prepare('SELECT version,data_json FROM records WHERE module=? AND id=?').get(req.params.module,req.params.id);
    if (!current) return res.status(404).json({ error: 'رکورد پیدا نشد.' });
    if (Number.isInteger(req.body?.expectedVersion) && req.body.expectedVersion !== current.version)
      return res.status(409).json({ error: 'این اطلاعات در دستگاه دیگری تغییر کرده است. برای جلوگیری از حذف تغییرات، صفحه را تازه‌سازی و اطلاعات جدید را دریافت کنید.' });
    const save=db.transaction(()=>{
      const result = db.prepare('UPDATE records SET data_json=?,updated_by=?,updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE module=? AND id=? AND version=?')
        .run(JSON.stringify(data),req.user.id,req.params.module,req.params.id,current.version);
      if(!result.changes)return false;
      if(req.params.module==='app-state'){
        syncWarehouseStore(db,data.snapshot||{});
        const previousSnapshot=JSON.parse(current.data_json).snapshot||{};
        const nextSnapshot=data.snapshot||{};
        for(const event of collectWorkflowTransitions(previousSnapshot,nextSnapshot)){
          audit(req.user,'workflow_transition',event.kind,event.id,`${event.number} | ${event.fromStatus||'ایجاد'} → ${event.toStatus} | ${event.note}`);
        }
      }
      audit(req.user,'update',req.params.module,req.params.id);
      return true;
    });
    if(!save())return res.status(409).json({ error: 'هم‌زمان اطلاعات تغییر کرده است؛ صفحه را تازه‌سازی کنید.' });
    res.json({ id:req.params.id, ...data, _version:current.version+1 });
  })))));
});
app.delete('/api/data/:module/:id', auth, (req, res, next) => {
  if (!modules.includes(req.params.module)) return res.status(404).json({ error: 'بخش موردنظر پیدا نشد.' });
  if (req.params.module === 'app-state') return res.status(409).json({ error: 'حذف مخزن اصلی اطلاعات مجاز نیست؛ برای حفظ سوابق و دفتر گردش، اطلاعات پایه فقط باید از مسیرهای مدیریتی اصلاح شوند.' });
  permit(req.params.module,'delete')(req,res,() => {
    const result = db.prepare('DELETE FROM records WHERE module=? AND id=?').run(req.params.module,req.params.id);
    if (!result.changes) return res.status(404).json({ error: 'رکورد پیدا نشد.' });
    audit(req.user,'delete',req.params.module,req.params.id);
    res.json({ ok:true });
  });
});

app.post('/api/stocktake/:id/approve-no-variance', auth, (req,res) => {
  if(req.user.role!=='manager')return res.status(403).json({error:'تأیید نهایی انبارگردانی فقط در اختیار مدیر معدن است.'});
  const approver=String(req.body?.approver||'').trim();
  const reason=String(req.body?.reason||'').trim();
  if(!approver||!reason)return res.status(400).json({error:'نام تأییدکننده و توضیح تأیید الزامی است.'});
  if(approver.length>120||reason.length>1000)return res.status(400).json({error:'طول نام یا توضیح تأیید بیش از حد مجاز است.'});
  try{
    const result=db.transaction(()=>{
      const row=db.prepare("SELECT version,data_json FROM records WHERE module='app-state' AND id='singleton'").get();
      if(!row){const error=new Error('مخزن اطلاعات انبار پیدا نشد.');error.status=404;throw error;}
      const data=JSON.parse(row.data_json),snapshot=data.snapshot||{};
      const session=(snapshot.stocktakeState?.sessions||[]).find(item=>String(item.id)===String(req.params.id));
      if(!session){const error=new Error('برگه انبارگردانی پیدا نشد.');error.status=404;throw error;}
      const checked=validateNoVarianceStocktake(session,getStockBalances(db));
      const now=new Date().toISOString();
      session.status='تأیید شد بدون مغایرت';session.approver=approver;session.approvalReason=reason;session.approvedAt=now;
      session.history=Array.isArray(session.history)?session.history:[];
      session.history.push({action:'تأیید شمارش بدون مغایرت',user:req.user.fullName||req.user.username,time:now,details:reason});
      const saved=db.prepare("UPDATE records SET data_json=?,updated_by=?,updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE module='app-state' AND id='singleton' AND version=?")
        .run(JSON.stringify(data),req.user.id,row.version);
      if(!saved.changes){const error=new Error('اطلاعات هم‌زمان تغییر کرده است؛ صفحه را تازه‌سازی کنید.');error.status=409;throw error;}
      audit(req.user,'approve_stocktake_no_variance','stocktake',session.id,session.no+' | '+reason);
      return {ok:true,sessionId:session.id,status:session.status,lineCount:checked.lineCount,approvedAt:now,snapshotVersion:row.version+1};
    })();
    res.json(result);
  }catch(error){res.status(error.status||409).json({error:error.message});}
});

app.get('/api/stock-ledger/balances', auth, (req,res) => {
  if (!['manager','accountant','storekeeper'].includes(req.user.role)) return res.status(403).json({error:'دسترسی مشاهده دفتر موجودی ندارید.'});
  const warehouses=req.user.role==='storekeeper'?assignedWarehouses(req.user.id):undefined;
  if(req.user.role==='storekeeper'&&req.query.warehouse&&!warehouses.includes(String(req.query.warehouse)))return res.status(403).json({error:'به این انبار دسترسی ندارید.'});
  if(req.user.role==='storekeeper'&&!warehouses.length)return res.status(403).json({error:'هنوز هیچ انباری برای حساب شما مجاز نشده است.'});
  res.json(getStockBalances(db, { itemCode:req.query.itemCode, warehouse:req.query.warehouse, warehouses }).map(row=>{const reservedQuantity=getReservedQuantity(db,row.itemCode,row.warehouse);return {...row,reservedQuantity,availableQuantity:Math.max(0,row.balance-reservedQuantity)};}));
});
app.get('/api/stock-ledger/valuation', auth, (req,res) => {
  if (!['manager','accountant','storekeeper'].includes(req.user.role)) return res.status(403).json({error:'دسترسی مشاهده ارزش موجودی ندارید.'});
  const warehouses=req.user.role==='storekeeper'?assignedWarehouses(req.user.id):undefined;
  if(req.user.role==='storekeeper'&&req.query.warehouse&&!warehouses.includes(String(req.query.warehouse)))return res.status(403).json({error:'به این انبار دسترسی ندارید.'});
  if(req.user.role==='storekeeper'&&!warehouses.length)return res.status(403).json({error:'هنوز هیچ انباری برای حساب شما مجاز نشده است.'});
  res.json(getStockValuation(db, {itemCode:req.query.itemCode,warehouse:req.query.warehouse,warehouses}).map(row=>{const reservedQuantity=getReservedQuantity(db,row.itemCode,row.warehouse);return {...row,reservedQuantity,availableQuantity:Math.max(0,row.balance-reservedQuantity)};}));
});
app.get('/api/stock-ledger/movements', auth, (req,res) => {
  if (!['manager','accountant','storekeeper'].includes(req.user.role)) return res.status(403).json({error:'دسترسی مشاهده گردش موجودی ندارید.'});
  const warehouses=req.user.role==='storekeeper'?assignedWarehouses(req.user.id):undefined;
  if(req.user.role==='storekeeper'&&req.query.warehouse&&!warehouses.includes(String(req.query.warehouse)))return res.status(403).json({error:'به این انبار دسترسی ندارید.'});
  if(req.user.role==='storekeeper'&&!warehouses.length)return res.status(403).json({error:'هنوز هیچ انباری برای حساب شما مجاز نشده است.'});
  res.json(listStockMovements(db, { itemCode:req.query.itemCode, warehouse:req.query.warehouse, warehouses, from:req.query.from, to:req.query.to, limit:req.query.limit, offset:req.query.offset }));
});
app.post('/api/stock-ledger/transactions', auth, (req,res) => {
  if (!['manager','storekeeper'].includes(req.user.role)) return res.status(403).json({error:'ثبت گردش موجودی فقط در اختیار مدیر معدن و انباردار است.'});
  const allowedSources = ['receipt','issue','transfer','stocktake','machine_usage','fuel_usage','opening_balance'];
  if (!allowedSources.includes(req.body?.sourceType)) return res.status(400).json({error:'نوع گردش موجودی مجاز نیست.'});
  if (['opening_balance','reversal','stocktake'].includes(req.body.sourceType) && req.user.role !== 'manager')
    return res.status(403).json({error:'ثبت مانده افتتاحیه، سند اصلاحی و اعمال انبارگردانی فقط در اختیار مدیر معدن است.'});
  if (['machine_usage','fuel_usage'].includes(req.body.sourceType) && req.user.role !== 'storekeeper')
    return res.status(403).json({error:'ثبت مصرف قطعات، سوخت و روغن فقط در اختیار انباردار است.'});
  const masterRow=db.prepare("SELECT data_json FROM records WHERE module='app-state' AND id='singleton'").get();
  const masterSnapshot=masterRow?JSON.parse(masterRow.data_json).snapshot||{}:{};
  const masterItems=Array.isArray(masterSnapshot.masterState?.items)?masterSnapshot.masterState.items:[];
  const submittedLines=Array.isArray(req.body?.lines)?req.body.lines:[];
  if(!masterRow||!submittedLines.length)return res.status(409).json({error:'فهرست پایه کالاها و انبارها در سرور آماده نیست.'});
  for(const line of submittedLines){
    const item=masterItems.find(row=>String(row?.code||'')===String(line?.itemCode||''));
    if(!item)return res.status(409).json({error:'کالای ثبت‌شده در دفتر گردش در فهرست رسمی کالاهای معدن وجود ندارد.'});
    if(String(item.name||'').trim()!==String(line.itemName||'').trim()||String(item.unit||'').trim()!==String(line.unit||'').trim())
      return res.status(409).json({error:'نام یا واحد کالا با شناسنامه رسمی کالا مطابقت ندارد.'});
    if(!warehouseNames.includes(String(line.warehouse||'')))
      return res.status(400).json({error:'انبار انتخاب‌شده در ساختار رسمی پنج‌گانه انبار معدن تعریف نشده است.'});
  }
  if(req.user.role==='storekeeper'){
    const allowed=assignedWarehouses(req.user.id);
    if(!allowed.length)return res.status(403).json({error:'هنوز هیچ انباری برای حساب شما مجاز نشده است.'});
    const requested=(Array.isArray(req.body?.lines)?req.body.lines:[]).map(line=>String(line?.warehouse||''));
    if(!requested.length||requested.some(warehouse=>!allowed.includes(warehouse)))return res.status(403).json({error:'ثبت گردش در یکی از انبارهای این سند برای حساب شما مجاز نیست.'});
  }
  if(req.body.sourceType==='stocktake'){
    const row=db.prepare("SELECT data_json FROM records WHERE module='app-state' AND id='singleton'").get();
    const snapshot=row?JSON.parse(row.data_json).snapshot||{}:{};
    const session=(snapshot.stocktakeState?.sessions||[]).find(item=>String(item.id)===String(req.body.sourceId));
    const alreadyPosted=Boolean(db.prepare('SELECT 1 FROM stock_transactions WHERE source_type=? AND source_id=?').get('stocktake',String(req.body.sourceId)));
    if(!session||(session.status==='اصلاح‌شده'&&!alreadyPosted)||String(session.no||'')!==String(req.body.documentNo||'')||String(session.date||'')!==String(req.body.date||''))
      return res.status(409).json({error:'برگه انبارگردانی معتبر یا در وضعیت قابل اعمال نیست.'});
    if(!alreadyPosted){
    const balances=getStockBalances(db);
    const expected=(session.lines||[]).filter(line=>!line.applied&&line.actual!==null&&line.actual!==undefined).flatMap(line=>{
      const current=Number(balances.find(item=>item.itemCode===line.itemCode&&item.warehouse===session.store)?.balance||0);
      const delta=Number(line.actual)-current;
      return Math.abs(delta)<1e-7?[]:[{itemCode:line.itemCode,itemName:line.name,unit:line.unit,warehouse:session.store,direction:delta>0?'IN':'OUT',quantity:Math.abs(delta)}];
    });
    const actual=Array.isArray(req.body.lines)?req.body.lines:[];
    const matches=expected.length===actual.length&&expected.every((line,index)=>{
      const candidate=actual[index]||{};
      return String(candidate.itemCode)===String(line.itemCode)&&String(candidate.itemName)===String(line.itemName)&&
        String(candidate.unit)===String(line.unit)&&String(candidate.warehouse)===String(line.warehouse)&&
        String(candidate.direction).toUpperCase()===line.direction&&Math.abs(Number(candidate.quantity)-line.quantity)<1e-8;
    });
    if(!matches)return res.status(409).json({error:'مقادیر اصلاح انبارگردانی با اختلاف واقعی دفتر گردش مطابقت ندارند.'});
    }
  }
  if(['receipt','issue','transfer'].includes(req.body.sourceType)){
    const row=db.prepare("SELECT data_json FROM records WHERE module='app-state' AND id='singleton'").get();
    const snapshot=row?JSON.parse(row.data_json).snapshot||{}:{};
    const type=req.body.sourceType;
    const docs=type==='transfer'?(snapshot.transferState?.records||[]):(snapshot.inventoryDocState?.[type]||[]);
    const doc=docs.find(item=>String(item.id)===String(req.body.sourceId));
    if(!doc)return res.status(409).json({error:'سند مرجع برای ثبت گردش در سامانه پیدا نشد.'});
    if(type!=='transfer'&&req.user.role!=='manager')return res.status(403).json({error:'ثبت گردش رسید و حواله فقط پس از تأیید مدیر معدن مجاز است.'});
    const expectedStatus=type==='transfer'?'dispatched':'در انتظار تأیید';
    const targetStatus=type==='receipt'?'تأیید شده':type==='issue'?'آماده تحویل':'completed';
    const alreadyPosted=Boolean(db.prepare('SELECT 1 FROM stock_transactions WHERE source_type=? AND source_id=?').get(type,String(req.body.sourceId)));
    if(doc.status!==expectedStatus&&!(alreadyPosted&&doc.status===targetStatus))return res.status(409).json({error:'وضعیت سند برای ثبت این گردش معتبر نیست.'});
    if(String(doc.no||'')!==String(req.body.documentNo||'')||String(doc.date||'')!==String(req.body.date||''))return res.status(409).json({error:'شماره یا تاریخ تراکنش با سند مرجع مطابقت ندارد.'});
    const expected=type==='transfer'?(doc.lines||[]).flatMap(line=>[
      {itemCode:line.code,itemName:line.name,unit:line.unit,warehouse:doc.source,direction:'OUT',quantity:Number(line.qty)},
      {itemCode:line.code,itemName:line.name,unit:line.unit,warehouse:doc.destination,direction:'IN',quantity:Number(line.qty)}
    ]):(doc.lines||[]).map(line=>({itemCode:line.code,itemName:line.name,unit:line.unit,warehouse:doc.store,direction:type==='receipt'?'IN':'OUT',quantity:Number(line.qty)}));
    const actual=Array.isArray(req.body.lines)?req.body.lines:[];
    const matches=expected.length===actual.length&&expected.every((line,index)=>{
      const candidate=actual[index]||{};
      return String(candidate.itemCode)===String(line.itemCode)&&String(candidate.itemName)===String(line.itemName)&&
        String(candidate.unit)===String(line.unit)&&String(candidate.warehouse)===String(line.warehouse)&&
        String(candidate.direction).toUpperCase()===line.direction&&Math.abs(Number(candidate.quantity)-line.quantity)<1e-8;
    });
    if(!matches)return res.status(409).json({error:'اقلام و مقادیر گردش با سند مرجع مطابقت ندارند.'});
    if(type==='transfer'&&!alreadyPosted){
      const lastActor=(doc.history||[]).at(-1)?.user;
      if(lastActor&&(lastActor===req.user.fullName||lastActor===req.user.username))return res.status(403).json({error:'تحویل‌گیرنده مقصد باید با تحویل‌دهنده مبدأ متفاوت باشد.'});
    }
  }
  try {
    const commit = db.transaction(() => {
      const stateRow=db.prepare("SELECT data_json,version FROM records WHERE module='app-state' AND id='singleton'").get();
      if(!stateRow)throw Object.assign(new Error('مخزن اصلی اطلاعات برای ثبت عملیات موجود نیست.'),{status:409});
      const stateData=JSON.parse(stateRow.data_json);
      const snapshot=stateData.snapshot||{};
      validateUnreservedOutflow(db,req.body.lines,req.body.sourceType,String(req.body.sourceId||''));
      const result=createStockTransaction(db,req.body,req.user.id);
      consumeReservationsForSource(db,req.body.sourceType,String(req.body.sourceId||''),req.user.id);
      applyStockCommandToSnapshot(snapshot,req.body,req.user);
      const balances=getStockBalances(db);
      const balanceMap=new Map(balances.map(row=>[String(row.itemCode)+'\\u0000'+String(row.warehouse),Number(row.balance)]));
      for(const item of snapshot.masterState?.items||[]){
        item.stockByStore=Object.fromEntries(warehouseNames.map(warehouse=>[warehouse,balanceMap.get(String(item.code)+'\\u0000'+warehouse)||0]));
      }
      snapshot.savedAt=new Date().toISOString();
      stateData.snapshot=snapshot;
      syncWarehouseStore(db,snapshot);
      const update=db.prepare("UPDATE records SET data_json=?,updated_by=?,updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE module='app-state' AND id='singleton' AND version=?")
        .run(JSON.stringify(stateData),req.user.id,stateRow.version);
      if(!update.changes)throw Object.assign(new Error('اطلاعات مرکزی هم‌زمان تغییر کرده است؛ عملیات ثبت نشد.'),{status:409});
      audit(req.user,'post_stock_transaction','stock-ledger',result.id,result.sourceType+':'+result.sourceId);
      return {...result,snapshotVersion:stateRow.version+1};
    });
    const result=commit();
    res.status(201).json(result);
  } catch(error) {
    if (error.status) return res.status(error.status).json({error:error.message});
    if (String(error.code || '').includes('CONSTRAINT')) return res.status(409).json({error:'سند گردش موجودی تکراری یا نامعتبر است.'});
    throw error;
  }
});

function refreshSnapshotLedgerMirror(actor){
  const row=db.prepare("SELECT data_json,version FROM records WHERE module='app-state' AND id='singleton'").get();
  if(!row)throw Object.assign(new Error('مخزن اصلی اطلاعات برای همگام‌سازی موجودی موجود نیست.'),{status:409});
  const data=JSON.parse(row.data_json),snapshot=data.snapshot||{};
  const balances=getStockBalances(db);
  const balanceMap=new Map(balances.map(item=>[String(item.itemCode)+'\\u0000'+String(item.warehouse),Number(item.balance)]));
  for(const item of snapshot.masterState?.items||[])
    item.stockByStore=Object.fromEntries(warehouseNames.map(warehouse=>[warehouse,balanceMap.get(String(item.code)+'\\u0000'+warehouse)||0]));
  snapshot.savedAt=new Date().toISOString();
  data.snapshot=snapshot;
  syncWarehouseStore(db,snapshot);
  const updated=db.prepare("UPDATE records SET data_json=?,updated_by=?,updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE module='app-state' AND id='singleton' AND version=?")
    .run(JSON.stringify(data),actor.id,row.version);
  if(!updated.changes)throw Object.assign(new Error('هم‌زمان اطلاعات مرکزی تغییر کرده است؛ عملیات لغو شد.'),{status:409});
  return row.version+1;
}

app.get('/api/procurement/suppliers',auth,permit('procurement','read'),(req,res)=>{
  if(!['manager','accountant','storekeeper'].includes(req.user.role))return res.status(403).json({error:'دسترسی مشاهده تأمین‌کنندگان ندارید.'});
  res.json(listSuppliers(db));
});
app.post('/api/procurement/suppliers',auth,permit('procurement','create'),(req,res)=>{
  if(req.user.role!=='manager')return res.status(403).json({error:'تعریف تأمین‌کننده فقط در اختیار مدیر معدن است.'});
  try{const supplier=createSupplier(db,req.body||{},req.user.id);audit(req.user,'create_supplier','procurement',supplier.id,supplier.code);res.status(201).json(supplier);}
  catch(error){if(String(error.code||'').includes('CONSTRAINT'))return res.status(409).json({error:'کد تأمین‌کننده تکراری است.'});if(error.status)return res.status(error.status).json({error:error.message});throw error;}
});
app.get('/api/procurement/orders',auth,permit('procurement','read'),(req,res)=>{
  if(!['manager','accountant','storekeeper'].includes(req.user.role))return res.status(403).json({error:'دسترسی مشاهده سفارش‌های خرید ندارید.'});
  const warehouses=req.user.role==='storekeeper'?assignedWarehouses(req.user.id):warehouseNames;
  if(!warehouses.length)return res.status(403).json({error:'برای حساب شما انباری مجاز نشده است.'});
  res.json(listPurchaseOrders(db,warehouses));
});
app.get('/api/procurement/orders/:id',auth,permit('procurement','read'),(req,res)=>{
  if(!['manager','accountant','storekeeper'].includes(req.user.role))return res.status(403).json({error:'دسترسی مشاهده سفارش خرید ندارید.'});
  const order=getPurchaseOrder(db,String(req.params.id));
  if(!order)return res.status(404).json({error:'سفارش خرید پیدا نشد.'});
  if(!canUseWarehouse(req.user,order.warehouse))return res.status(403).json({error:'به انبار این سفارش دسترسی ندارید.'});
  res.json(order);
});
app.post('/api/procurement/orders',auth,permit('procurement','create'),(req,res)=>{
  if(req.user.role!=='storekeeper')return res.status(403).json({error:'ثبت سفارش خرید فقط توسط انباردار مجاز است.'});
  const warehouse=String(req.body?.warehouse||'');
  if(!canUseWarehouse(req.user,warehouse))return res.status(403).json({error:'به انبار انتخاب‌شده برای سفارش خرید دسترسی ندارید.'});
  const masterRow=db.prepare("SELECT data_json FROM records WHERE module='app-state' AND id='singleton'").get();
  const snapshot=masterRow?JSON.parse(masterRow.data_json).snapshot||{}:{};
  const items=snapshot.masterState?.items||[], machines=snapshot.machineState?.machines||[];
  try{const order=createPurchaseOrder(db,req.body||{},req.user.id,warehouseNames,items,machines);audit(req.user,'create_purchase_order','procurement',order.id,order.number);res.status(201).json(order);}
  catch(error){if(String(error.code||'').includes('CONSTRAINT'))return res.status(409).json({error:'شماره سفارش یا ترکیب اقلام تکراری است.'});if(error.status)return res.status(error.status).json({error:error.message});throw error;}
});
app.post('/api/procurement/orders/:id/approve',auth,permit('procurement','approve'),(req,res)=>{
  if(req.user.role!=='manager')return res.status(403).json({error:'تصویب سفارش خرید فقط در اختیار مدیر معدن است.'});
  try{const order=approvePurchaseOrder(db,String(req.params.id),req.user.id);audit(req.user,'approve_purchase_order','procurement',order.id,order.number);res.json(order);}
  catch(error){if(error.status)return res.status(error.status).json({error:error.message});throw error;}
});
app.post('/api/procurement/orders/:id/receive',auth,permit('procurement','update'),(req,res)=>{
  if(req.user.role!=='storekeeper')return res.status(403).json({error:'ثبت رسید خرید فقط توسط انباردار مجاز است.'});
  const order=getPurchaseOrder(db,String(req.params.id));
  if(!order)return res.status(404).json({error:'سفارش خرید پیدا نشد.'});
  if(!canUseWarehouse(req.user,order.warehouse))return res.status(403).json({error:'به انبار این سفارش دسترسی ندارید.'});
  try{
    const commit=db.transaction(()=>{
      const result=receivePurchaseOrder(db,order.id,req.body||{},req.user.id);
      const snapshotVersion=refreshSnapshotLedgerMirror(req.user);
      audit(req.user,'receive_purchase_order','procurement',order.id,result.receiptNo);
      return {...result,snapshotVersion};
    });
    res.status(201).json(commit());
  }catch(error){if(String(error.code||'').includes('CONSTRAINT'))return res.status(409).json({error:'شماره رسید خرید تکراری است.'});if(error.status)return res.status(error.status).json({error:error.message});throw error;}
});

app.get('/api/repairs',auth,permit('repairs','read'),(req,res)=>{
  if(!['manager','accountant','storekeeper'].includes(req.user.role))return res.status(403).json({error:'دسترسی مشاهده پرونده‌های تعمیرات ندارید.'});
  const warehouses=req.user.role==='storekeeper'?assignedWarehouses(req.user.id):warehouseNames;
  if(!warehouses.length)return res.status(403).json({error:'برای حساب شما انباری مجاز نشده است.'});
  res.json(listRepairOrders(db,warehouses));
});
app.post('/api/repairs',auth,permit('repairs','create'),(req,res)=>{
  if(req.user.role!=='storekeeper')return res.status(403).json({error:'ثبت درخواست تعمیرات فقط توسط انباردار مجاز است.'});
  const warehouse=String(req.body?.warehouse||'');
  if(!canUseWarehouse(req.user,warehouse))return res.status(403).json({error:'به انبار انتخاب‌شده برای تعمیرات دسترسی ندارید.'});
  const masterRow=db.prepare("SELECT data_json FROM records WHERE module='app-state' AND id='singleton'").get();
  const snapshot=masterRow?JSON.parse(masterRow.data_json).snapshot||{}:{};
  const items=snapshot.masterState?.items||[], machines=snapshot.machineState?.machines||[];
  try{const row=createRepairOrder(db,req.body||{},req.user.id,warehouseNames,items,machines);audit(req.user,'create_repair_order','repairs',row.id,row.number);res.status(201).json(row);}
  catch(error){if(String(error.code||'').includes('CONSTRAINT'))return res.status(409).json({error:'شماره درخواست تعمیرات تکراری است.'});if(error.status)return res.status(error.status).json({error:error.message});throw error;}
});
app.post('/api/repairs/:id/approve',auth,permit('repairs','approve'),(req,res)=>{
  if(req.user.role!=='manager')return res.status(403).json({error:'تصویب درخواست تعمیرات فقط در اختیار مدیر معدن است.'});
  try{const row=approveRepairOrder(db,String(req.params.id),req.user.id);audit(req.user,'approve_repair_order','repairs',row.id,row.number);res.json(row);}
  catch(error){if(error.status)return res.status(error.status).json({error:error.message});throw error;}
});
app.post('/api/repairs/:id/dispatch',auth,permit('repairs','update'),(req,res)=>{
  if(req.user.role!=='storekeeper')return res.status(403).json({error:'ارسال کالا برای تعمیر فقط توسط انباردار مجاز است.'});
  const current=getRepairOrder(db,String(req.params.id));
  if(!current)return res.status(404).json({error:'درخواست تعمیرات پیدا نشد.'});
  if(!canUseWarehouse(req.user,current.warehouse))return res.status(403).json({error:'به انبار این درخواست تعمیرات دسترسی ندارید.'});
  try{
    const result=db.transaction(()=>{
      const posted=dispatchRepairOrder(db,current.id,req.body||{},req.user.id);
      const snapshotVersion=refreshSnapshotLedgerMirror(req.user);
      audit(req.user,'dispatch_repair_order','repairs',current.id,current.number);
      return {...posted,snapshotVersion};
    })();
    res.status(201).json(result);
  }catch(error){if(error.status)return res.status(error.status).json({error:error.message});throw error;}
});
app.post('/api/repairs/:id/receive',auth,permit('repairs','update'),(req,res)=>{
  if(req.user.role!=='storekeeper')return res.status(403).json({error:'دریافت کالای تعمیرشده فقط توسط انباردار مجاز است.'});
  const current=getRepairOrder(db,String(req.params.id));
  if(!current)return res.status(404).json({error:'درخواست تعمیرات پیدا نشد.'});
  if(!canUseWarehouse(req.user,current.warehouse))return res.status(403).json({error:'به انبار این درخواست تعمیرات دسترسی ندارید.'});
  try{
    const result=db.transaction(()=>{
      const received=receiveRepairOrder(db,current.id,req.body||{},req.user.id);
      const snapshotVersion=refreshSnapshotLedgerMirror(req.user);
      audit(req.user,'receive_repair_order','repairs',current.id,received.receipt.receiptNo);
      return {...received,snapshotVersion};
    })();
    res.status(201).json(result);
  }catch(error){if(String(error.code||'').includes('CONSTRAINT'))return res.status(409).json({error:'شماره رسید تعمیرات تکراری است.'});if(error.status)return res.status(error.status).json({error:error.message});throw error;}
});

app.get('/api/stock-reservations',auth,permit('procurement','read'),(req,res)=>{
  if(!['manager','accountant','storekeeper'].includes(req.user.role))return res.status(403).json({error:'دسترسی مشاهده رزروهای موجودی ندارید.'});
  const warehouses=req.user.role==='storekeeper'?assignedWarehouses(req.user.id):warehouseNames;
  if(!warehouses.length)return res.status(403).json({error:'برای حساب شما انباری مجاز نشده است.'});
  res.json(listStockReservations(db,warehouses));
});
app.post('/api/stock-reservations',auth,permit('procurement','create'),(req,res)=>{
  if(req.user.role!=='storekeeper')return res.status(403).json({error:'رزرو موجودی فقط توسط انباردار مجاز است.'});
  const warehouse=String(req.body?.warehouse||'');
  if(!canUseWarehouse(req.user,warehouse))return res.status(403).json({error:'به انبار انتخاب‌شده دسترسی ندارید.'});
  const masterRow=db.prepare("SELECT data_json FROM records WHERE module='app-state' AND id='singleton'").get();
  const items=masterRow?JSON.parse(masterRow.data_json).snapshot?.masterState?.items||[]:[];
  if(!items.some(item=>String(item.code)===String(req.body?.itemCode)))return res.status(409).json({error:'کالای رزرو در شناسنامه رسمی معدن وجود ندارد.'});
  try{const reservation=createStockReservation(db,req.body||{},req.user.id,warehouseNames);audit(req.user,'reserve_stock','stock-reservations',reservation.id,reservation.item_code+' | '+reservation.quantity);res.status(201).json(reservation);}
  catch(error){if(String(error.code||'').includes('CONSTRAINT'))return res.status(409).json({error:'برای این سند و کالا قبلاً رزرو فعال ثبت شده است.'});if(error.status)return res.status(error.status).json({error:error.message});throw error;}
});
app.post('/api/stock-reservations/:id/release',auth,permit('procurement','update'),(req,res)=>{
  if(req.user.role!=='storekeeper')return res.status(403).json({error:'آزادسازی رزرو فقط توسط انباردار مجاز است.'});
  const current=db.prepare('SELECT * FROM stock_reservations WHERE id=?').get(String(req.params.id));
  if(!current)return res.status(404).json({error:'رزرو موجودی پیدا نشد.'});
  if(!canUseWarehouse(req.user,current.warehouse))return res.status(403).json({error:'به انبار این رزرو دسترسی ندارید.'});
  try{const row=closeStockReservation(db,current.id,req.user.id,'released');audit(req.user,'release_stock_reservation','stock-reservations',row.id);res.json(row);}
  catch(error){if(error.status)return res.status(error.status).json({error:error.message});throw error;}
});

app.get('/api/stock-returns',auth,permit('procurement','read'),(req,res)=>{
  if(!['manager','accountant','storekeeper'].includes(req.user.role))return res.status(403).json({error:'دسترسی مشاهده برگشت کالا ندارید.'});
  const warehouses=req.user.role==='storekeeper'?assignedWarehouses(req.user.id):warehouseNames;
  if(!warehouses.length)return res.status(403).json({error:'برای حساب شما انباری مجاز نشده است.'});
  res.json(listStockReturns(db,warehouses));
});
app.post('/api/stock-returns',auth,permit('procurement','create'),(req,res)=>{
  if(req.user.role!=='storekeeper')return res.status(403).json({error:'ثبت برگشت کالا فقط توسط انباردار مجاز است.'});
  const warehouse=String(req.body?.warehouse||'');
  if(!canUseWarehouse(req.user,warehouse))return res.status(403).json({error:'به انبار انتخاب‌شده دسترسی ندارید.'});
  const masterRow=db.prepare("SELECT data_json FROM records WHERE module='app-state' AND id='singleton'").get();
  const items=masterRow?JSON.parse(masterRow.data_json).snapshot?.masterState?.items||[]:[];
  try{const record=createStockReturn(db,req.body||{},req.user.id,warehouseNames,items);audit(req.user,'create_stock_return','stock-returns',record.id,record.return_no);res.status(201).json(record);}
  catch(error){if(String(error.code||'').includes('CONSTRAINT'))return res.status(409).json({error:'شماره برگشت کالا تکراری است.'});if(error.status)return res.status(error.status).json({error:error.message});throw error;}
});
app.post('/api/stock-returns/:id/approve',auth,permit('procurement','approve'),(req,res)=>{
  if(req.user.role!=='manager')return res.status(403).json({error:'تصویب برگشت کالا فقط در اختیار مدیر معدن است.'});
  try{const row=approveStockReturn(db,String(req.params.id),req.user.id);audit(req.user,'approve_stock_return','stock-returns',row.id,row.return_no);res.json(row);}
  catch(error){if(error.status)return res.status(error.status).json({error:error.message});throw error;}
});
app.post('/api/stock-returns/:id/post',auth,permit('procurement','update'),(req,res)=>{
  if(req.user.role!=='storekeeper')return res.status(403).json({error:'ثبت نهایی برگشت کالا فقط توسط انباردار مجاز است.'});
  const current=getStockReturn(db,String(req.params.id));
  if(!current)return res.status(404).json({error:'سند برگشت کالا پیدا نشد.'});
  if(!canUseWarehouse(req.user,current.warehouse))return res.status(403).json({error:'به انبار این برگشت کالا دسترسی ندارید.'});
  try{
    const commit=db.transaction(()=>{
      if(current.return_type==='to_supplier')validateUnreservedOutflow(db,current.lines.map(line=>({itemCode:line.item_code,warehouse:current.warehouse,direction:'OUT',quantity:line.quantity})),'return_out',current.id);
      const result=postStockReturn(db,current.id,req.user.id);
      if(current.return_type==='to_supplier')consumeReservationsForSource(db,'return_out',current.id,req.user.id);
      const snapshotVersion=refreshSnapshotLedgerMirror(req.user);
      audit(req.user,'post_stock_return','stock-returns',current.id,current.return_no);
      return {...result,snapshotVersion};
    });
    res.status(201).json(commit());
  }catch(error){if(error.status)return res.status(error.status).json({error:error.message});throw error;}
});

const qrUploadTickets = new Map();
const qrUploadTicketTtlMs = 10 * 60 * 1000;
function issueQrUploadTicket(user) {
  const now=Date.now();
  for(const [key,value] of qrUploadTickets)if(value.expiresAt<=now||value.remaining<=0)qrUploadTickets.delete(key);
  const jti=randomUUID(),expiresAt=now+qrUploadTicketTtlMs;
  const token=jwt.sign({typ:'mine-inventory-mobile-upload',sub:String(user.id),role:'storekeeper',jti},process.env.JWT_SECRET,{expiresIn:'10m',issuer:'mine-inventory',audience:'attachment-upload'});
  qrUploadTickets.set(jti,{userId:user.id,expiresAt,remaining:8});
  return {token,expiresAt:new Date(expiresAt).toISOString(),maxFiles:8};
}
function consumeQrUploadTicket(req) {
  const header=String(req.headers.authorization||'');
  if(!header.startsWith('Bearer '))return null;
  let payload;
  try{payload=jwt.verify(header.slice(7),process.env.JWT_SECRET,{issuer:'mine-inventory',audience:'attachment-upload'});}catch{return null;}
  if(payload.typ!=='mine-inventory-mobile-upload'||payload.role!=='storekeeper'||!payload.jti)return null;
  const entry=qrUploadTickets.get(payload.jti);
  if(!entry||entry.expiresAt<=Date.now()||entry.remaining<=0||String(entry.userId)!==String(payload.sub))return null;
  entry.remaining-=1;
  if(entry.remaining<=0)qrUploadTickets.delete(payload.jti);
  return db.prepare("SELECT * FROM users WHERE id=? AND active=1 AND role='storekeeper'").get(entry.userId)||null;
}
app.post('/api/qr-upload-tickets',auth,(req,res)=>{
  if(req.user.role!=='storekeeper')return res.status(403).json({error:'صدور مجوز بارگذاری QR فقط برای انباردار مجاز است.'});
  const ticket=issueQrUploadTicket(req.user);
  audit(req.user,'issue_qr_upload_ticket','attachments',null,'mobile upload ticket; maxFiles='+ticket.maxFiles);
  res.status(201).json(ticket);
});

const attachmentDir = path.join(dataDir,'attachments');
const attachmentTypes = {'image/jpeg':'jpg','image/png':'png','image/webp':'webp','application/pdf':'pdf'};
app.post('/api/attachments', (req,res,next) => {\n  const bearer=String(req.headers.authorization||'');\n  if(bearer.startsWith('Bearer ')){const user=consumeQrUploadTicket(req);if(!user)return res.status(401).json({error:'مجوز موقت QR نامعتبر، منقضی یا مصرف‌شده است.'});req.user=safeUser(user);return next();}\n  return auth(req,res,next);\n}, (req,res) => {
  if(!['manager','storekeeper'].includes(req.user.role))return res.status(403).json({error:'بارگذاری پیوست برای این نقش مجاز نیست.'});
  express.raw({type:()=>true,limit:'8mb'})(req,res,error=>{
    if(error)return res.status(error.status===413?413:400).json({error:'فایل پیوست نامعتبر یا بزرگ‌تر از ۸ مگابایت است.'});
    const mime=String(req.headers['content-type']||'').split(';')[0].toLowerCase();
    const extension=attachmentTypes[mime];
    const buffer=req.body;
    const signatures={
      'image/jpeg':b=>b.length>=3&&b[0]===0xff&&b[1]===0xd8&&b[2]===0xff,
      'image/png':b=>b.length>=8&&b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])),
      'image/webp':b=>b.length>=12&&b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP',
      'application/pdf':b=>b.length>=5&&b.toString('ascii',0,5)==='%PDF-'
    };
    if(!extension||!Buffer.isBuffer(buffer)||buffer.length===0||!signatures[mime](buffer))return res.status(400).json({error:'محتوای فایل با نوع اعلام‌شده سازگار نیست؛ فقط تصویر معتبر JPG/PNG/WEBP یا PDF مجاز است.'});
    fs.mkdirSync(attachmentDir,{recursive:true});
    const id=randomUUID(),filename=id+'.'+extension;
    fs.writeFileSync(path.join(attachmentDir,filename),req.body,{flag:'wx'});
    audit(req.user,'upload_attachment','attachments',id,mime+':'+req.body.length);
    res.status(201).json({id,mime,size:req.body.length,url:'/api/attachments/'+id});
  });
});
app.get('/api/attachments/:id', auth, (req,res) => {
  const id=String(req.params.id||'');
  if(!/^[0-9a-f-]{36}$/i.test(id))return res.status(400).json({error:'شناسه پیوست نامعتبر است.'});
  const found=Object.entries(attachmentTypes).map(([mime,ext])=>({mime,filename:id+'.'+ext})).find(item=>fs.existsSync(path.join(attachmentDir,item.filename)));
  if(!found)return res.status(404).json({error:'فایل پیوست پیدا نشد.'});
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Content-Security-Policy',"default-src 'none'; sandbox");
  res.type(found.mime).sendFile(path.join(attachmentDir,found.filename));
});
app.delete('/api/attachments/:id', auth, (req,res) => {
  if(req.user.role!=='manager')return res.status(403).json({error:'حذف پیوست فقط در اختیار مدیر معدن است.'});
  const id=String(req.params.id||'');
  if(!/^[0-9a-f-]{36}$/i.test(id))return res.status(400).json({error:'شناسه پیوست نامعتبر است.'});
  let removed=false;
  for(const ext of Object.values(attachmentTypes)){const file=path.join(attachmentDir,id+'.'+ext);if(fs.existsSync(file)){fs.unlinkSync(file);removed=true;}}
  if(!removed)return res.status(404).json({error:'فایل پیوست پیدا نشد.'});
  audit(req.user,'delete_attachment','attachments',id);
  res.json({ok:true});
});

const backupDir = path.resolve(process.env.BACKUP_DIR || path.join(dataDir,'backups'));
app.get('/api/backups', auth, (req,res) => {
  if(req.user.role!=='manager')return res.status(403).json({error:'فقط مدیر معدن می‌تواند نسخه‌های پشتیبان را مشاهده کند.'});
  listDatabaseBackups(backupDir).then(rows=>res.json(rows)).catch(error=>{console.error(error);res.status(500).json({error:'خواندن فهرست پشتیبان‌ها انجام نشد.'});});
});
app.post('/api/backups', auth, async (req,res) => {
  if(req.user.role!=='manager')return res.status(403).json({error:'فقط مدیر معدن می‌تواند پشتیبان تهیه کند.'});
  try {
    const backup=await createDatabaseBackup(db,backupDir,{keep:14,attachmentsDir});
    audit(req.user,'create_backup','settings',backup.filename, String(backup.size));
    res.status(201).json(backup);
  } catch(error) {
    console.error(error);
    res.status(500).json({error:'تهیه نسخه پشتیبان ناموفق بود.'});
  }
});
app.get('/api/backups/:filename', auth, async (req,res) => {
  if(req.user.role!=='manager')return res.status(403).json({error:'دریافت نسخه پشتیبان فقط در اختیار مدیر معدن است.'});
  const filename=String(req.params.filename||'');
  if(!/^mine-inventory-[0-9TZ-]+\\.sqlite$/.test(filename))return res.status(400).json({error:'نام فایل پشتیبان نامعتبر است.'});
  const available=await listDatabaseBackups(backupDir);
  if(!available.some(item=>item.filename===filename))return res.status(404).json({error:'نسخه پشتیبان پیدا نشد.'});
  res.download(path.join(backupDir,filename),filename);
});

app.get('/api/workflow/inbox', auth, permit('app-state','read'), (req,res) => {
  const row=db.prepare("SELECT data_json FROM records WHERE module='app-state' AND id='singleton'").get();
  let snapshot=row?JSON.parse(row.data_json).snapshot||{}:{};
  const role=req.user.role;
  if(role==='storekeeper'){
    const warehouses=assignedWarehouses(req.user.id);
    if(!warehouses.length)return res.status(403).json({error:'هنوز هیچ انباری برای حساب شما مجاز نشده است.'});
    snapshot=projectSnapshotForUser(loadWarehouseStore(db,snapshot,warehouses),req.user,warehouses);
  }
  const items=[];
  const add=(kind,rows,predicate,action)=>{for(const doc of Array.isArray(rows)?rows:[])if(predicate(doc))items.push({kind,id:String(doc.id||''),number:String(doc.no||doc.number||doc.id||''),date:String(doc.date||''),status:String(doc.status||''),title:String(doc.title||doc.party||doc.requester||''),action});};
  if(role==='manager'||role==='accountant'){
    add('receipt',snapshot.inventoryDocState?.receipt,d=>d.status==='در انتظار تأیید','تأیید رسید');
    add('issue',snapshot.inventoryDocState?.issue,d=>d.status==='در انتظار تأیید','تأیید حواله');
    add('transfer',snapshot.transferState?.records,d=>d.status==='pending','بررسی درخواست انتقال');
    add('requisition',snapshot.stockRequestState,d=>d.status==='در انتظار بررسی','بررسی درخواست کالا');
  }
  if(role==='storekeeper'||role==='accountant'){
    add('issue',snapshot.inventoryDocState?.issue,d=>d.status==='آماده تحویل','ثبت تحویل');
    add('transfer',snapshot.transferState?.records,d=>['approved','dispatched'].includes(d.status),'ارسال یا تأیید دریافت انتقال');
    add('requisition',snapshot.stockRequestState,d=>['تأیید شد','در انتظار خرید','خریداری شد'].includes(d.status),'پیگیری درخواست کالا');
  }
  res.json(items.sort((a,b)=>a.date.localeCompare(b.date)));
});

app.get('/api/workflow/events', auth, permit('app-state','read'), (req,res) => {
  const limit=Math.max(1,Math.min(1000,Number(req.query.limit)||200));
  const warehouses=req.user.role==='storekeeper'?assignedWarehouses(req.user.id):[];
  if(req.user.role==='storekeeper'&&!warehouses.length)return res.status(403).json({error:'هنوز هیچ انباری برای حساب شما مجاز نشده است.'});
  res.json(listWorkflowEvents(db,req.user,warehouses,limit));
});

app.get('/api/audit', auth, (req,res) => {
  if(req.user.role!=='manager')return res.status(403).json({error:'گزارش رویدادهای امنیتی فقط در اختیار مدیر معدن است.'});
  const rows = db.prepare('SELECT username,action,module,record_id,details,created_at FROM audit_logs ORDER BY id DESC LIMIT 500').all();
  res.json(rows);
});

const dist = path.join(root,'dist');
if (fs.existsSync(dist)) {
  app.use('/Mine-Inventory', express.static(dist));
  app.get('/Mine-Inventory/{*splat}', (_req,res) => res.sendFile(path.join(dist,'index.html')));
  app.get('/', (_req,res) => res.redirect('/Mine-Inventory/'));
}
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: 'خطای داخلی سرور رخ داد.' });
});
app.listen(PORT,HOST,() => {
  console.log(`Mine Inventory server listening on http://${HOST}:${PORT}`);
  let backupRunning = false;
  const automaticBackup = async () => {
    if (backupRunning) return;
    backupRunning = true;
    try {
      const result = await createDatabaseBackup(db, backupDir, { keep: 14, attachmentsDir });
      audit(null, 'automatic_backup', 'settings', result.filename, String(result.size));
      console.log('Automatic database backup created:', result.filename);
    } catch (error) {
      console.error('Automatic database backup failed:', error);
    } finally {
      backupRunning = false;
    }
  };
  automaticBackup();
  const backupTimer = setInterval(automaticBackup, 24 * 60 * 60 * 1000);
  backupTimer.unref();
});
