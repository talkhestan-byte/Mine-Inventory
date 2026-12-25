import { randomUUID } from 'node:crypto';
import { normalizeJalaliDate, isValidJalaliDate } from './date-validation.js';

const digits = value => String(value ?? '').replace(/[۰-۹]/g,d=>String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace(/[٠-٩]/g,d=>String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[٬,]/g,'').trim();
const amount = value => Number(digits(value));
const clean = (value,max=500) => String(value ?? '').trim().slice(0,max);

export function initializeAccounting(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS finance_accounts (
      id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
      category TEXT NOT NULL CHECK(category IN ('asset','liability','equity','income','expense')),
      parent_code TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS finance_documents (
      id TEXT PRIMARY KEY, number TEXT NOT NULL UNIQUE, date TEXT NOT NULL,
      kind TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      counterparty TEXT NOT NULL DEFAULT '', reference TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK(status IN ('draft','approved','exported')),
      created_by INTEGER NOT NULL REFERENCES users(id),
      approved_by INTEGER REFERENCES users(id),
      approved_at TEXT, exported_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS finance_document_lines (
      id TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES finance_documents(id),
      line_no INTEGER NOT NULL, account_code TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '', debit INTEGER NOT NULL DEFAULT 0,
      credit INTEGER NOT NULL DEFAULT 0,
      UNIQUE(document_id,line_no),
      CHECK(debit >= 0 AND credit >= 0 AND NOT (debit > 0 AND credit > 0))
    );
    CREATE TABLE IF NOT EXISTS finance_opening_period (
      id TEXT PRIMARY KEY, fiscal_year TEXT NOT NULL UNIQUE,
      start_date TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
      created_by INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_finance_docs_date ON finance_documents(date,number);
    CREATE INDEX IF NOT EXISTS idx_finance_lines_account ON finance_document_lines(account_code,document_id);
  `);
  const count=db.prepare('SELECT COUNT(*) n FROM finance_accounts').get().n;
  if(!count){
    const rows=[
      ['1100','صندوق','asset'],['1110','بانک','asset'],['1200','حساب‌های دریافتنی','asset'],
      ['1300','موجودی و ملزومات','asset'],['2100','حساب‌های پرداختنی','liability'],
      ['2200','بدهی‌های جاری','liability'],['3100','سرمایه و مانده اول دوره','equity'],
      ['4100','درآمد فروش','income'],['5100','هزینه سوخت','expense'],
      ['5110','هزینه تعمیر و نگهداری','expense'],['5120','هزینه حقوق و دستمزد','expense'],
      ['5130','هزینه آب و برق','expense'],['5190','سایر هزینه‌های معدن','expense']
    ];
    const add=db.prepare('INSERT INTO finance_accounts(id,code,title,category) VALUES(?,?,?,?)');
    db.transaction(()=>rows.forEach(([code,title,category])=>add.run(randomUUID(),code,title,category)))();
  }
}

export function registerAccountingRoutes(app,{db,auth,audit}) {
  const role=(req,res,write=false)=>{
    if(!['manager','accountant'].includes(req.user.role)){res.status(403).json({error:'دسترسی به زیرسیستم مالی ندارید.'});return false;}
    if(write&&req.user.role!=='manager'&&req.user.role!=='accountant'){res.status(403).json({error:'دسترسی ثبت مالی ندارید.'});return false;}
    return true;
  };
  const docLines=id=>db.prepare('SELECT line_no AS lineNo,account_code AS accountCode,description,debit,credit FROM finance_document_lines WHERE document_id=? ORDER BY line_no').all(id);
  const docById=id=>{const d=db.prepare('SELECT * FROM finance_documents WHERE id=?').get(id);return d?{...d,lines:docLines(id)}:null;};
  app.get('/api/accounting/accounts',auth,(req,res)=>{if(!role(req,res))return;res.json(db.prepare('SELECT code,title,category,parent_code AS parentCode,active FROM finance_accounts ORDER BY code').all());});
  app.get('/api/accounting/documents',auth,(req,res)=>{if(!role(req,res))return;const rows=db.prepare('SELECT id FROM finance_documents ORDER BY date DESC,created_at DESC').all();res.json(rows.map(x=>docById(x.id)));});
  app.post('/api/accounting/documents',auth,(req,res)=>{
    if(!role(req,res,true))return;
    const b=req.body||{},date=normalizeJalaliDate(clean(b.date,10)),kind=clean(b.kind,40),description=clean(b.description,1000),counterparty=clean(b.counterparty,200),reference=clean(b.reference,100),lines=b.lines;
    if(!isValidJalaliDate(date)||!date.startsWith('1405/'))return res.status(400).json({error:'تاریخ سند باید شمسی و از ابتدای سال ۱۴۰۵ باشد.'});
    if(!['opening','expense','income','receipt','payment','journal'].includes(kind)||!Array.isArray(lines)||lines.length<2||lines.length>100)return res.status(400).json({error:'نوع سند یا ردیف‌های آن معتبر نیست.'});
    const accounts=new Map(db.prepare('SELECT code,title FROM finance_accounts WHERE active=1').all().map(a=>[a.code,a.title]));
    const normalized=[];let debit=0,credit=0;
    for(const [i,l] of lines.entries()){
      const accountCode=clean(l.accountCode,20),d=amount(l.debit||0),c=amount(l.credit||0);
      if(!accounts.has(accountCode)||!Number.isSafeInteger(d)||!Number.isSafeInteger(c)||d<0||c<0||((d>0)===(c>0))||d+c===0)return res.status(400).json({error:'حساب یا مبلغ یکی از ردیف‌ها معتبر نیست.'});
      debit+=d;credit+=c;normalized.push({lineNo:i+1,accountCode,description:clean(l.description,500),debit:d,credit:c});
    }
    if(debit!==credit||debit<=0)return res.status(400).json({error:'جمع بدهکار و بستانکار سند باید برابر و بیشتر از صفر باشد.'});
    const id=randomUUID(),number='FIN-'+date.replace(/\D/g,'')+'-'+id.slice(0,6).toUpperCase();
    const save=db.transaction(()=>{
      db.prepare('INSERT INTO finance_documents(id,number,date,kind,description,counterparty,reference,status,created_by) VALUES(?,?,?,?,?,?,?,\'draft\',?)').run(id,number,date,kind,description,counterparty,reference,req.user.id);
      const add=db.prepare('INSERT INTO finance_document_lines(id,document_id,line_no,account_code,description,debit,credit) VALUES(?,?,?,?,?,?,?)');
      normalized.forEach(l=>add.run(randomUUID(),id,l.lineNo,l.accountCode,l.description,l.debit,l.credit));
      audit(req.user,'create','accounting',id,number);
    });
    save();res.status(201).json(docById(id));
  });
  app.post('/api/accounting/documents/:id/approve',auth,(req,res)=>{
    if(req.user.role!=='manager')return res.status(403).json({error:'تأیید اسناد مالی فقط در اختیار مدیر معدن است.'});
    const d=docById(req.params.id);if(!d)return res.status(404).json({error:'سند پیدا نشد.'});
    if(d.status!=='draft')return res.status(409).json({error:'فقط سند پیش‌نویس قابل تأیید است.'});
    const sums=d.lines.reduce((a,l)=>({debit:a.debit+l.debit,credit:a.credit+l.credit}),{debit:0,credit:0});
    if(!sums.debit||sums.debit!==sums.credit)return res.status(409).json({error:'تراز سند معتبر نیست.'});
    db.prepare("UPDATE finance_documents SET status='approved',approved_by=?,approved_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='draft'").run(req.user.id,d.id);
    audit(req.user,'approve','accounting',d.id,d.number);res.json(docById(d.id));
  });
  app.post('/api/accounting/documents/:id/exported',auth,(req,res)=>{
    if(req.user.role!=='manager')return res.status(403).json({error:'ثبت انتقال به سپیدار فقط در اختیار مدیر معدن است.'});
    const d=docById(req.params.id);if(!d)return res.status(404).json({error:'سند پیدا نشد.'});
    if(d.status!=='approved')return res.status(409).json({error:'فقط اسناد تأییدشده قابل علامت‌گذاری به‌عنوان منتقل‌شده هستند.'});
    db.prepare("UPDATE finance_documents SET status='exported',exported_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(d.id);
    audit(req.user,'exported','accounting',d.id,d.number);res.json(docById(d.id));
  });
  app.get('/api/accounting/opening',auth,(req,res)=>{if(!role(req,res))return;res.json(db.prepare('SELECT * FROM finance_opening_period ORDER BY fiscal_year').all());});
  app.post('/api/accounting/opening',auth,(req,res)=>{
    if(req.user.role!=='manager')return res.status(403).json({error:'ثبت مانده افتتاحیه فقط در اختیار مدیر معدن است.'});
    const fiscalYear=clean(req.body?.fiscalYear,4),startDate=normalizeJalaliDate(clean(req.body?.startDate,10)),note=clean(req.body?.note,1000);
    if(!/^1405$/.test(fiscalYear)||startDate!=='1405/01/01'||!isValidJalaliDate(startDate))return res.status(400).json({error:'دوره افتتاحیه باید از ۱۴۰۵/۰۱/۰۱ آغاز شود.'});
    const existing=db.prepare('SELECT id FROM finance_opening_period WHERE fiscal_year=?').get(fiscalYear);
    if(existing)return res.status(409).json({error:'مانده‌های افتتاحیه سال ۱۴۰۵ قبلاً ثبت شده‌اند.'});
    const lines=req.body?.lines;if(!Array.isArray(lines)||!lines.length)return res.status(400).json({error:'حداقل یک مانده افتتاحیه لازم است.'});
    const accounts=new Set(db.prepare('SELECT code FROM finance_accounts WHERE active=1').all().map(x=>x.code));
    let debit=0,credit=0;const normalized=[];
    for(const l of lines){const code=clean(l.accountCode,20),d=amount(l.debit||0),c=amount(l.credit||0);if(!accounts.has(code)||!Number.isSafeInteger(d)||!Number.isSafeInteger(c)||d<0||c<0||((d>0)===(c>0))||!d&&!c)return res.status(400).json({error:'ردیف مانده افتتاحیه نامعتبر است.'});debit+=d;credit+=c;normalized.push({accountCode:code,debit:d,credit:c,description:clean(l.description,500)});}
    if(debit!==credit)return res.status(400).json({error:'جمع مانده بدهکار و بستانکار افتتاحیه باید برابر باشد.'});
    const id=randomUUID(),number='OPEN-1405';
    const save=db.transaction(()=>{db.prepare('INSERT INTO finance_opening_period(id,fiscal_year,start_date,note,created_by) VALUES(?,?,?,?,?)').run(id,fiscalYear,startDate,note,req.user.id);db.prepare("INSERT INTO finance_documents(id,number,date,kind,description,status,created_by,approved_by,approved_at) VALUES(?,?,?,'opening',?,'approved',?,?,CURRENT_TIMESTAMP)").run(id,number,startDate,'مانده افتتاحیه سال ۱۴۰۵',req.user.id,req.user.id);const add=db.prepare('INSERT INTO finance_document_lines(id,document_id,line_no,account_code,description,debit,credit) VALUES(?,?,?,?,?,?,?)');normalized.forEach((l,i)=>add.run(randomUUID(),id,i+1,l.accountCode,l.description,l.debit,l.credit));audit(req.user,'opening_balance','accounting',id,note);});
    save();res.status(201).json(docById(id));
  });
  app.get('/api/accounting/summary',auth,(req,res)=>{
    if(!role(req,res))return;
    const rows=db.prepare(`SELECT a.code,a.title,a.category,
      COALESCE(SUM(CASE WHEN d.id IS NOT NULL THEN l.debit ELSE 0 END),0) AS debit,COALESCE(SUM(CASE WHEN d.id IS NOT NULL THEN l.credit ELSE 0 END),0) AS credit
      FROM finance_accounts a LEFT JOIN finance_document_lines l ON l.account_code=a.code
      LEFT JOIN finance_documents d ON d.id=l.document_id AND d.status IN ('approved','exported')
      WHERE a.active=1 GROUP BY a.code,a.title,a.category ORDER BY a.code`).all();
    res.json(rows.map(x=>({...x,debit:Number(x.debit),credit:Number(x.credit),balance:Number(x.debit)-Number(x.credit)})));
  });
  app.get('/api/accounting/export.csv',auth,(req,res)=>{
    if(!role(req,res))return;
    const rows=db.prepare("SELECT d.number,d.date,d.kind,d.description,d.counterparty,d.reference,d.status,l.line_no,l.account_code,a.title,l.description AS line_description,l.debit,l.credit FROM finance_documents d JOIN finance_document_lines l ON l.document_id=d.id JOIN finance_accounts a ON a.code=l.account_code WHERE d.status IN ('approved','exported') ORDER BY d.date,d.number,l.line_no").all();
    const esc=v=>'"'+String(v??'').replace(/"/g,'""')+'"';
    const csv=['شماره سند,تاریخ شمسی,نوع سند,شرح سند,طرف حساب,مرجع,وضعیت,ردیف,کد حساب,عنوان حساب,شرح ردیف,بدهکار ریال,بستانکار ریال',...rows.map(r=>[r.number,r.date,r.kind,r.description,r.counterparty,r.reference,r.status,r.line_no,r.account_code,r.title,r.line_description,r.debit,r.credit].map(esc).join(','))].join('\r\n');
    res.setHeader('Content-Type','text/csv; charset=utf-8');res.setHeader('Content-Disposition','attachment; filename="mine-inventory-sepidar-export.csv"');res.send('\uFEFF'+csv);
  });
}
