// Independent double-entry accounting ledger for the mine.
import { randomUUID } from 'node:crypto';
// Amounts are integer Rials. Posted entries are immutable; corrections use reversals.
export function initializeAccounting(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS acc_fiscal_periods(
      id TEXT PRIMARY KEY, title TEXT NOT NULL, start_date TEXT NOT NULL, end_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed')), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS acc_accounts(
      code TEXT PRIMARY KEY, name TEXT NOT NULL, parent_code TEXT REFERENCES acc_accounts(code),
      account_type TEXT NOT NULL CHECK(account_type IN ('asset','liability','equity','income','expense')),
      normal_side TEXT NOT NULL CHECK(normal_side IN ('debit','credit')), active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS acc_parties(
      id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('customer','supplier','both','employee','other')),
      name TEXT NOT NULL, national_id TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '',
      opening_debit INTEGER NOT NULL DEFAULT 0, opening_credit INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS acc_cash_accounts(
      id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('cash','bank')),
      title TEXT NOT NULL, bank_name TEXT NOT NULL DEFAULT '', account_number TEXT NOT NULL DEFAULT '',
      opening_balance INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS acc_journals(
      id TEXT PRIMARY KEY, number TEXT NOT NULL UNIQUE, fiscal_period_id TEXT NOT NULL REFERENCES acc_fiscal_periods(id),
      entry_date TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','posted','reversed')),
      source_module TEXT NOT NULL DEFAULT 'manual', source_id TEXT NOT NULL DEFAULT '',
      created_by INTEGER NOT NULL REFERENCES users(id), posted_by INTEGER REFERENCES users(id),
      posted_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS acc_journal_lines(
      id INTEGER PRIMARY KEY AUTOINCREMENT, journal_id TEXT NOT NULL REFERENCES acc_journals(id),
      line_no INTEGER NOT NULL, account_code TEXT NOT NULL REFERENCES acc_accounts(code),
      party_id TEXT REFERENCES acc_parties(id), cash_account_id TEXT REFERENCES acc_cash_accounts(id),
      description TEXT NOT NULL DEFAULT '', debit INTEGER NOT NULL DEFAULT 0 CHECK(debit>=0),
      credit INTEGER NOT NULL DEFAULT 0 CHECK(credit>=0), UNIQUE(journal_id,line_no),
      CHECK((debit>0 AND credit=0) OR (credit>0 AND debit=0))
    );
    CREATE INDEX IF NOT EXISTS idx_acc_journals_date ON acc_journals(entry_date,status);
    CREATE INDEX IF NOT EXISTS idx_acc_lines_account ON acc_journal_lines(account_code,journal_id);
  `);
  const count=db.prepare('SELECT COUNT(*) n FROM acc_accounts').get().n;
  if(!count){
    const insert=db.prepare('INSERT INTO acc_accounts(code,name,parent_code,account_type,normal_side) VALUES(?,?,?,?,?)');
    const rows=[
      ['1','دارایی‌ها',null,'asset','debit'],['11','موجودی نقد و بانک','1','asset','debit'],['111','صندوق','11','asset','debit'],['112','بانک‌ها','11','asset','debit'],['12','حساب‌ها و اسناد دریافتنی','1','asset','debit'],['13','موجودی مواد و کالا','1','asset','debit'],['14','دارایی ثابت','1','asset','debit'],
      ['2','بدهی‌ها',null,'liability','credit'],['21','حساب‌ها و اسناد پرداختنی','2','liability','credit'],['22','تسهیلات و وام‌ها','2','liability','credit'],
      ['3','حقوق مالکانه',null,'equity','credit'],['31','سرمایه','3','equity','credit'],['32','سود و زیان انباشته','3','equity','credit'],
      ['4','درآمدها',null,'income','credit'],['41','درآمد فروش محصولات معدنی','4','income','credit'],['42','سایر درآمدها','4','income','credit'],
      ['5','هزینه‌ها',null,'expense','debit'],['51','هزینه خرید و تأمین','5','expense','debit'],['52','هزینه سوخت و انرژی','5','expense','debit'],['53','هزینه تعمیرات و نگهداری','5','expense','debit'],['54','هزینه حقوق و دستمزد','5','expense','debit'],['55','هزینه حمل و پیمانکاری','5','expense','debit'],['56','سایر هزینه‌های معدن','5','expense','debit']
    ];
    const tx=db.transaction(()=>rows.forEach(x=>insert.run(...x)));tx();
  }
}
export function registerAccountingRoutes(app,{db,auth,audit,isValidJalaliDate,normalizeJalaliDate}){
  const managerOrAccountant=(req,res)=>{if(!['manager','accountant'].includes(req.user.role)){res.status(403).json({error:'دسترسی حسابداری فقط برای مدیر و حسابدار مجاز است.'});return false;}return true;};
  app.get('/api/accounting/bootstrap',auth,(req,res)=>{
    if(!managerOrAccountant(req,res))return;
    res.json({
      accounts:db.prepare('SELECT * FROM acc_accounts WHERE active=1 ORDER BY code').all(),
      periods:db.prepare('SELECT * FROM acc_fiscal_periods ORDER BY start_date DESC').all(),
      parties:db.prepare('SELECT * FROM acc_parties ORDER BY name').all(),
      cashAccounts:db.prepare('SELECT * FROM acc_cash_accounts WHERE active=1 ORDER BY title').all()
    });
  });
  app.post('/api/accounting/periods',auth,(req,res)=>{
    if(!managerOrAccountant(req,res))return;
    const {id,title}=req.body||{};const startDate=normalizeJalaliDate(req.body?.startDate),endDate=normalizeJalaliDate(req.body?.endDate);
    if(!id||!title||!isValidJalaliDate(startDate)||!isValidJalaliDate(endDate)||startDate>endDate)return res.status(400).json({error:'عنوان و بازه معتبر شمسی دوره مالی لازم است.'});
    const collision=db.prepare("SELECT id FROM acc_fiscal_periods WHERE NOT(end_date<? OR start_date>?) LIMIT 1").get(startDate,endDate);
    if(collision)return res.status(409).json({error:'بازه این دوره با یک دوره مالی دیگر هم‌پوشانی دارد.'});
    try{db.prepare('INSERT INTO acc_fiscal_periods(id,title,start_date,end_date) VALUES(?,?,?,?)').run(String(id),String(title).trim(),startDate,endDate);audit(req.user,'create','accounting-periods',id,title);res.status(201).json({id,title,startDate,endDate,status:'open'});}catch(e){res.status(409).json({error:'دوره مالی تکراری یا نامعتبر است.'});}
  });
  app.post('/api/accounting/parties',auth,(req,res)=>{
    if(!managerOrAccountant(req,res))return;
    const p=req.body||{};if(!p.name?.trim()||!['customer','supplier','both','employee','other'].includes(p.kind))return res.status(400).json({error:'نوع و نام طرف حساب الزامی است.'});
    const id=String(p.id||randomUUID());const debit=0,credit=0;
    if(!Number.isSafeInteger(debit)||!Number.isSafeInteger(credit)||debit<0||credit<0||debit&&credit)return res.status(400).json({error:'مانده افتتاحیه باید عدد صحیح ریالی و فقط در یک سمت باشد.'});
    db.prepare('INSERT INTO acc_parties(id,kind,name,national_id,phone,opening_debit,opening_credit) VALUES(?,?,?,?,?,?,?)').run(id,p.kind,p.name.trim(),String(p.nationalId||''),String(p.phone||''),debit,credit);
    audit(req.user,'create','accounting-parties',id,p.name);res.status(201).json({id,...p});
  });
  app.post('/api/accounting/cash-accounts',auth,(req,res)=>{
    if(!managerOrAccountant(req,res))return;
    const p=req.body||{};if(!p.title?.trim()||!['cash','bank'].includes(p.kind))return res.status(400).json({error:'نوع و عنوان صندوق/بانک الزامی است.'});
    const balance=0;
    const id=String(p.id||randomUUID());db.prepare('INSERT INTO acc_cash_accounts(id,kind,title,bank_name,account_number,opening_balance) VALUES(?,?,?,?,?,?)').run(id,p.kind,p.title.trim(),String(p.bankName||''),String(p.accountNumber||''),balance);
    audit(req.user,'create','accounting-cash-accounts',id,p.title);res.status(201).json({id,...p});
  });
  app.get('/api/accounting/journals',auth,(req,res)=>{
    if(!managerOrAccountant(req,res))return;
    const status=String(req.query.status||'');const from=req.query.from?normalizeJalaliDate(req.query.from):'',to=req.query.to?normalizeJalaliDate(req.query.to):'';
    if((from&&!isValidJalaliDate(from))||(to&&!isValidJalaliDate(to)))return res.status(400).json({error:'تاریخ‌ها باید شمسی و معتبر باشند.'});
    const journals=db.prepare(`SELECT j.*,u.full_name creator,
      (SELECT COALESCE(SUM(debit),0) FROM acc_journal_lines l WHERE l.journal_id=j.id) total_debit,
      (SELECT COALESCE(SUM(credit),0) FROM acc_journal_lines l WHERE l.journal_id=j.id) total_credit
      FROM acc_journals j JOIN users u ON u.id=j.created_by
      WHERE (?='' OR j.entry_date>=?) AND (?='' OR j.entry_date<=?) AND (?='' OR j.status=?)
      ORDER BY j.entry_date DESC,j.number DESC LIMIT 500`).all(from,from,to,to,status,status);
    res.json(journals);
  });
  app.post('/api/accounting/journals',auth,(req,res)=>{
    if(!managerOrAccountant(req,res))return;
    const p=req.body||{},lines=Array.isArray(p.lines)?p.lines:[];const entryDate=normalizeJalaliDate(p.entryDate);
    if(!p.number||!p.description?.trim()||!isValidJalaliDate(entryDate)||!p.fiscalPeriodId||lines.length<2)return res.status(400).json({error:'شماره، تاریخ، شرح، دوره مالی و حداقل دو ردیف سند الزامی است.'});
    const period=db.prepare('SELECT * FROM acc_fiscal_periods WHERE id=? AND status=\'open\'').get(p.fiscalPeriodId);
    if(!period||entryDate<period.start_date||entryDate>period.end_date)return res.status(400).json({error:'تاریخ سند خارج از دوره مالی باز انتخاب‌شده است.'});
    let debit=0,credit=0;
    for(const line of lines){
      const account=db.prepare('SELECT code FROM acc_accounts WHERE code=? AND active=1').get(String(line.accountCode||''));
      const d=Number(line.debit||0),c=Number(line.credit||0);
      if(!account||!Number.isSafeInteger(d)||!Number.isSafeInteger(c)||d<0||c<0||(!d&&!c)||(d&&c))return res.status(400).json({error:'کد حساب یا مبلغ یکی از ردیف‌های سند نامعتبر است.'});
      if(line.partyId&&!db.prepare('SELECT id FROM acc_parties WHERE id=?').get(String(line.partyId)))return res.status(400).json({error:'طرف حساب انتخاب‌شده وجود ندارد.'});
      if(line.cashAccountId&&!db.prepare('SELECT id FROM acc_cash_accounts WHERE id=?').get(String(line.cashAccountId)))return res.status(400).json({error:'صندوق یا بانک انتخاب‌شده وجود ندارد.'});
      debit+=d;credit+=c;
    }
    if(!Number.isSafeInteger(debit)||debit!==credit||debit===0)return res.status(400).json({error:'سند تراز نیست؛ جمع بدهکار و بستانکار باید برابر و غیرصفر باشد.'});
    const id=String(p.id||randomUUID());
    try{
      const tx=db.transaction(()=>{
        db.prepare('INSERT INTO acc_journals(id,number,fiscal_period_id,entry_date,description,source_module,source_id,created_by) VALUES(?,?,?,?,?,?,?,?)').run(id,String(p.number),p.fiscalPeriodId,entryDate,p.description.trim(),String(p.sourceModule||'manual'),String(p.sourceId||''),req.user.id);
        const insert=db.prepare('INSERT INTO acc_journal_lines(journal_id,line_no,account_code,party_id,cash_account_id,description,debit,credit) VALUES(?,?,?,?,?,?,?,?)');
        lines.forEach((l,i)=>insert.run(id,i+1,String(l.accountCode),l.partyId||null,l.cashAccountId||null,String(l.description||''),Number(l.debit||0),Number(l.credit||0)));
      });tx();audit(req.user,'create','accounting-journals',id,p.number);res.status(201).json({id,number:p.number,status:'draft',totalDebit:debit,totalCredit:credit});
    }catch(e){res.status(409).json({error:'شماره سند تکراری یا اطلاعات ارجاعی نامعتبر است.'});}
  });
  app.get('/api/accounting/journals/:id',auth,(req,res)=>{
    if(!managerOrAccountant(req,res))return;
    const journal=db.prepare('SELECT * FROM acc_journals WHERE id=?').get(req.params.id);if(!journal)return res.status(404).json({error:'سند پیدا نشد.'});
    res.json({...journal,lines:db.prepare('SELECT * FROM acc_journal_lines WHERE journal_id=? ORDER BY line_no').all(journal.id)});
  });
  app.post('/api/accounting/journals/:id/post',auth,(req,res)=>{
    if(req.user.role!=='manager')return res.status(403).json({error:'ثبت قطعی اسناد فقط با تأیید مدیر معدن مجاز است.'});
    const result=db.transaction(()=>{
      const j=db.prepare('SELECT * FROM acc_journals WHERE id=?').get(req.params.id);if(!j||j.status!=='draft')return {error:'فقط سند پیش‌نویس قابل ثبت قطعی است.'};
      const sums=db.prepare('SELECT COALESCE(SUM(debit),0) debit,COALESCE(SUM(credit),0) credit,COUNT(*) n FROM acc_journal_lines WHERE journal_id=?').get(j.id);
      if(sums.n<2||sums.debit!==sums.credit||!sums.debit)return {error:'سند تراز نیست و قابل ثبت قطعی نیست.'};
      const period=db.prepare('SELECT status FROM acc_fiscal_periods WHERE id=?').get(j.fiscal_period_id);if(!period||period.status!=='open')return {error:'دوره مالی بسته است.'};
      db.prepare("UPDATE acc_journals SET status='posted',posted_by=?,posted_at=CURRENT_TIMESTAMP WHERE id=? AND status='draft'").run(req.user.id,j.id);return {ok:true};
    })();
    if(result.error)return res.status(409).json({error:result.error});audit(req.user,'post','accounting-journals',req.params.id);res.json({ok:true,status:'posted'});
  });
  // A posted journal is never edited or deleted. Reversal is a separate, auditable posted journal.
  app.post('/api/accounting/journals/:id/reverse',auth,(req,res)=>{
    if(req.user.role!=='manager')return res.status(403).json({error:'برگشت سند قطعی فقط با تأیید مدیر معدن مجاز است.'});
    const p=req.body||{},number=String(p.number||'').trim(),entryDate=normalizeJalaliDate(p.entryDate);
    if(!number||!isValidJalaliDate(entryDate))return res.status(400).json({error:'شماره سند برگشت و تاریخ شمسی معتبر الزامی است.'});
    let created;
    try{
      created=db.transaction(()=>{
        const original=db.prepare("SELECT * FROM acc_journals WHERE id=?").get(req.params.id);
        if(!original||original.status!=='posted')throw Object.assign(new Error('فقط سند قطعی و قابل برگشت است.'),{status:409});
        if(db.prepare("SELECT 1 FROM acc_journals WHERE source_module='journal-reversal' AND source_id=?").get(original.id))throw Object.assign(new Error('برای این سند قبلاً برگشت ثبت شده است.'),{status:409});
        const period=db.prepare("SELECT * FROM acc_fiscal_periods WHERE id=?").get(original.fiscal_period_id);
        if(!period||period.status!=='open'||entryDate<period.start_date||entryDate>period.end_date)throw Object.assign(new Error('تاریخ برگشت باید در همان دوره مالی باز باشد.'),{status:409});
        const originalLines=db.prepare('SELECT * FROM acc_journal_lines WHERE journal_id=? ORDER BY line_no').all(original.id);
        if(originalLines.length<2)throw Object.assign(new Error('سند اصلی ردیف کافی برای برگشت ندارد.'),{status:409});
        const id=randomUUID();
        db.prepare("INSERT INTO acc_journals(id,number,fiscal_period_id,entry_date,description,source_module,source_id,created_by,status,posted_by,posted_at) VALUES(?,?,?,?,?,'journal-reversal',?,?, 'posted',?,CURRENT_TIMESTAMP)")
          .run(id,number,period.id,entryDate,'برگشت سند '+original.number+' - '+String(p.description||'اصلاح سند'),original.id,req.user.id,req.user.id);
        const insert=db.prepare('INSERT INTO acc_journal_lines(journal_id,line_no,account_code,party_id,cash_account_id,description,debit,credit) VALUES(?,?,?,?,?,?,?,?)');
        originalLines.forEach((line,i)=>insert.run(id,i+1,line.account_code,line.party_id,line.cash_account_id,'برگشت: '+line.description,line.credit,line.debit));
        // Keep the original posted in the ledger; the posted inverse journal nets it to zero.
        return {id,number,originalId:original.id,status:'posted'};
      })();
    }catch(error){return res.status(error.status||409).json({error:error.message||'ثبت برگشت سند انجام نشد؛ شماره سند ممکن است تکراری باشد.'});}
    audit(req.user,'reverse','accounting-journals',created.id,'original='+created.originalId+'; number='+created.number);
    res.status(201).json(created);
  });

  app.get('/api/accounting/reports/trial-balance',auth,(req,res)=>{
    if(!managerOrAccountant(req,res))return;
    const from=req.query.from?normalizeJalaliDate(req.query.from):'',to=req.query.to?normalizeJalaliDate(req.query.to):'';if((from&&!isValidJalaliDate(from))||(to&&!isValidJalaliDate(to)))return res.status(400).json({error:'بازه تاریخ شمسی نامعتبر است.'});
    const rows=db.prepare(`SELECT a.code,a.name,a.account_type,
      COALESCE(SUM(CASE WHEN j.id IS NOT NULL THEN l.debit ELSE 0 END),0) debit,COALESCE(SUM(CASE WHEN j.id IS NOT NULL THEN l.credit ELSE 0 END),0) credit
      FROM acc_accounts a LEFT JOIN acc_journal_lines l ON l.account_code=a.code
      LEFT JOIN acc_journals j ON j.id=l.journal_id AND j.status='posted' AND (?='' OR j.entry_date>=?) AND (?='' OR j.entry_date<=?)
      WHERE a.active=1 GROUP BY a.code,a.name,a.account_type ORDER BY a.code`).all(from,from,to,to);
    res.json(rows.map(r=>({...r,balance:r.debit-r.credit})));
  });

  app.get('/api/accounting/reports/account-ledger',auth,(req,res)=>{
    if(!managerOrAccountant(req,res))return;
    const accountCode=String(req.query.accountCode||'');const from=req.query.from?normalizeJalaliDate(req.query.from):'',to=req.query.to?normalizeJalaliDate(req.query.to):'';
    if(!accountCode||!db.prepare('SELECT code FROM acc_accounts WHERE code=?').get(String(accountCode)))return res.status(400).json({error:'کد حساب معتبر انتخاب کنید.'});
    if((from&&!isValidJalaliDate(from))||(to&&!isValidJalaliDate(to)))return res.status(400).json({error:'بازه تاریخ شمسی نامعتبر است.'});
    const rows=db.prepare(`SELECT j.number,j.entry_date,j.description journal_description,l.line_no,l.description line_description,
      l.party_id,p.name party_name,l.cash_account_id,c.title cash_title,l.debit,l.credit
      FROM acc_journal_lines l JOIN acc_journals j ON j.id=l.journal_id
      LEFT JOIN acc_parties p ON p.id=l.party_id LEFT JOIN acc_cash_accounts c ON c.id=l.cash_account_id
      WHERE l.account_code=? AND j.status='posted' AND (?='' OR j.entry_date>=?) AND (?='' OR j.entry_date<=?)
      ORDER BY j.entry_date,j.number,l.line_no`).all(accountCode,from,from,to,to);
    let balance=0;res.json(rows.map(r=>{balance+=r.debit-r.credit;return {...r,runningBalance:balance};}));
  });
  app.get('/api/accounting/reports/party-ledger',auth,(req,res)=>{
    if(!managerOrAccountant(req,res))return;
    const partyId=String(req.query.partyId||'');const from=req.query.from?normalizeJalaliDate(req.query.from):'',to=req.query.to?normalizeJalaliDate(req.query.to):'';
    if(!partyId||!db.prepare('SELECT id FROM acc_parties WHERE id=?').get(String(partyId)))return res.status(400).json({error:'طرف‌حساب معتبر انتخاب کنید.'});
    if((from&&!isValidJalaliDate(from))||(to&&!isValidJalaliDate(to)))return res.status(400).json({error:'بازه تاریخ شمسی نامعتبر است.'});
    const rows=db.prepare(`SELECT j.number,j.entry_date,j.description,l.account_code,a.name account_name,l.description line_description,l.debit,l.credit
      FROM acc_journal_lines l JOIN acc_journals j ON j.id=l.journal_id JOIN acc_accounts a ON a.code=l.account_code
      WHERE l.party_id=? AND j.status='posted' AND (?='' OR j.entry_date>=?) AND (?='' OR j.entry_date<=?)
      ORDER BY j.entry_date,j.number,l.line_no`).all(partyId,from,from,to,to);
    let balance=0;res.json(rows.map(r=>{balance+=r.debit-r.credit;return {...r,runningBalance:balance};}));
  });
  app.get('/api/accounting/reports/income-statement',auth,(req,res)=>{
    if(!managerOrAccountant(req,res))return;
    const from=req.query.from?normalizeJalaliDate(req.query.from):'',to=req.query.to?normalizeJalaliDate(req.query.to):'';if((from&&!isValidJalaliDate(from))||(to&&!isValidJalaliDate(to)))return res.status(400).json({error:'بازه تاریخ شمسی نامعتبر است.'});
    const rows=db.prepare(`SELECT a.code,a.name,a.account_type,COALESCE(SUM(l.debit),0) debit,COALESCE(SUM(l.credit),0) credit
      FROM acc_accounts a JOIN acc_journal_lines l ON l.account_code=a.code JOIN acc_journals j ON j.id=l.journal_id
      WHERE a.account_type IN ('income','expense') AND j.status='posted' AND (?='' OR j.entry_date>=?) AND (?='' OR j.entry_date<=?)
      GROUP BY a.code,a.name,a.account_type ORDER BY a.code`).all(from,from,to,to);
    const income=rows.filter(x=>x.account_type==='income').reduce((n,x)=>n+x.credit-x.debit,0);
    const expense=rows.filter(x=>x.account_type==='expense').reduce((n,x)=>n+x.debit-x.credit,0);
    res.json({rows,income,expense,netIncome:income-expense});
  });
  app.get('/api/accounting/reports/balance-sheet',auth,(req,res)=>{
    if(!managerOrAccountant(req,res))return;
    const to=req.query.to?normalizeJalaliDate(req.query.to):'';if(to&&!isValidJalaliDate(to))return res.status(400).json({error:'تاریخ شمسی نامعتبر است.'});
    const rows=db.prepare(`SELECT a.code,a.name,a.account_type,COALESCE(SUM(CASE WHEN j.id IS NOT NULL THEN l.debit ELSE 0 END),0) debit,COALESCE(SUM(CASE WHEN j.id IS NOT NULL THEN l.credit ELSE 0 END),0) credit
      FROM acc_accounts a LEFT JOIN acc_journal_lines l ON l.account_code=a.code LEFT JOIN acc_journals j ON j.id=l.journal_id AND j.status='posted' AND (?='' OR j.entry_date<=?)
      WHERE a.account_type IN ('asset','liability','equity') AND a.active=1 GROUP BY a.code,a.name,a.account_type ORDER BY a.code`).all(to,to);
    res.json(rows.map(x=>({...x,balance:x.account_type==='asset'?x.debit-x.credit:x.credit-x.debit})));
  });
  app.post('/api/accounting/opening-balances',auth,(req,res)=>{
    if(req.user.role!=='manager')return res.status(403).json({error:'ثبت سند افتتاحیه فقط با تأیید مدیر معدن مجاز است.'});
    const p=req.body||{},lines=Array.isArray(p.lines)?p.lines:[];
    const entryDate=normalizeJalaliDate(p.entryDate);
    if(!p.fiscalPeriodId||!isValidJalaliDate(entryDate)||lines.length<1)return res.status(400).json({error:'دوره مالی، تاریخ شمسی و حداقل یک مانده لازم است.'});
    const period=db.prepare("SELECT * FROM acc_fiscal_periods WHERE id=? AND status='open'").get(p.fiscalPeriodId);
    if(!period||entryDate<period.start_date||entryDate>period.end_date)return res.status(400).json({error:'تاریخ افتتاحیه خارج از دوره مالی باز است.'});
    if(db.prepare("SELECT 1 FROM acc_journals WHERE fiscal_period_id=? AND source_module='opening-balance'").get(period.id))return res.status(409).json({error:'برای این دوره قبلاً سند افتتاحیه ثبت شده است.'});
    let debit=0,credit=0;
    const clean=[];
    for(const l of lines){
      const code=String(l.accountCode||''),d=Number(l.debit||0),cr=Number(l.credit||0);
      const account=db.prepare("SELECT code,account_type FROM acc_accounts WHERE code=? AND active=1").get(code);
      if(!account||!['asset','liability','equity'].includes(account.account_type)||!Number.isSafeInteger(d)||!Number.isSafeInteger(cr)||d<0||cr<0||(!d&&!cr)||(d&&cr))return res.status(400).json({error:'هر مانده باید حساب ترازنامه‌ای معتبر و مبلغ صحیح در یک سمت داشته باشد.'});
      if(l.partyId&&!db.prepare('SELECT id FROM acc_parties WHERE id=?').get(String(l.partyId)))return res.status(400).json({error:'طرف‌حساب نامعتبر است.'});
      if(l.cashAccountId&&!db.prepare('SELECT id FROM acc_cash_accounts WHERE id=?').get(String(l.cashAccountId)))return res.status(400).json({error:'صندوق یا بانک نامعتبر است.'});
      debit+=d;credit+=cr;clean.push({accountCode:code,debit:d,credit:cr,partyId:l.partyId||null,cashAccountId:l.cashAccountId||null,description:String(l.description||'مانده اول دوره')});
    }
    if(!Number.isSafeInteger(debit)||!Number.isSafeInteger(credit)||debit+credit===0)return res.status(400).json({error:'جمع مانده‌های افتتاحیه معتبر نیست.'});
    const openingEquity=db.prepare("SELECT code FROM acc_accounts WHERE code='32' AND account_type='equity' AND active=1").get();if(debit!==credit&&!openingEquity)return res.status(409).json({error:'حساب ۳۲ سود و زیان انباشته در کدینگ فعال نیست؛ ابتدا کدینگ را اصلاح کنید.'});
     if(debit>credit)clean.push({accountCode:'32',debit:0,credit:debit-credit,description:'طرف مقابل سند افتتاحیه'});
    if(credit>debit)clean.push({accountCode:'32',debit:credit-debit,credit:0,description:'طرف مقابل سند افتتاحیه'});
    const id=randomUUID(),number='OPEN-'+period.id;
    try{
      db.transaction(()=>{
        db.prepare("INSERT INTO acc_journals(id,number,fiscal_period_id,entry_date,description,source_module,source_id,created_by,status,posted_by,posted_at) VALUES(?,?,?,?,?,'opening-balance',?,?, 'posted',?,CURRENT_TIMESTAMP)")
          .run(id,number,period.id,entryDate,'سند مانده‌های افتتاحیه دوره '+period.title,period.id,req.user.id,req.user.id);
        const insert=db.prepare('INSERT INTO acc_journal_lines(journal_id,line_no,account_code,party_id,cash_account_id,description,debit,credit) VALUES(?,?,?,?,?,?,?,?)');
        clean.forEach((l,i)=>insert.run(id,i+1,l.accountCode,l.partyId,l.cashAccountId,l.description,l.debit,l.credit));
      })();
    }catch(e){return res.status(409).json({error:'ثبت سند افتتاحیه انجام نشد؛ احتمالاً شماره سند تکراری یا ارجاع نامعتبر است.'});}
    audit(req.user,'post','accounting-journals',id,number);
    res.status(201).json({id,number,status:'posted',totalDebit:Math.max(debit,credit),totalCredit:Math.max(debit,credit)});
  });
  // Create a traceable draft payable/inventory journal from an actual invoiced receipt.
  app.post('/api/accounting/source-documents/purchase-receipts/:id/draft',auth,(req,res)=>{
    if(!managerOrAccountant(req,res))return;
    const receipt=db.prepare(`SELECT r.*,o.supplier_id,o.number order_number,s.name supplier_name
      FROM purchase_receipts r JOIN purchase_orders o ON o.id=r.order_id
      JOIN suppliers s ON s.id=o.supplier_id WHERE r.id=?`).get(req.params.id);
    if(!receipt)return res.status(404).json({error:'رسید خرید پیدا نشد.'});
    if(!receipt.invoice_no||!receipt.invoice_date||!Number.isSafeInteger(Number(receipt.invoice_amount))||Number(receipt.invoice_amount)<=0)
      return res.status(409).json({error:'برای این رسید، فاکتور معتبر با مبلغ صحیح ریالی ثبت نشده است.'});
    const existing=db.prepare("SELECT id,number,status FROM acc_journals WHERE source_module='purchase-invoice' AND source_id=?").get(receipt.id);
    if(existing)return res.status(200).json({...existing,duplicate:true});
    const entryDate=normalizeJalaliDate(receipt.invoice_date);
    if(!isValidJalaliDate(entryDate))return res.status(409).json({error:'تاریخ فاکتور خرید معتبر نیست.'});
    const period=db.prepare("SELECT * FROM acc_fiscal_periods WHERE status='open' AND start_date<=? AND end_date>=?").get(entryDate,entryDate);
    if(!period)return res.status(409).json({error:'برای تاریخ فاکتور، دوره مالی باز تعریف نشده است.'});
    const inventory=db.prepare("SELECT code FROM acc_accounts WHERE code='13' AND account_type='asset' AND active=1").get();
    const payable=db.prepare("SELECT code FROM acc_accounts WHERE code='21' AND account_type='liability' AND active=1").get();
    if(!inventory||!payable)return res.status(409).json({error:'حساب موجودی کالا یا حساب پرداختنی در کدینگ فعال نیست.'});
    const partyId='supplier:'+receipt.supplier_id;
    db.prepare("INSERT OR IGNORE INTO acc_parties(id,kind,name) VALUES(?,'supplier',?)").run(partyId,receipt.supplier_name);
    const id=randomUUID(),number='PUR-'+String(receipt.receipt_no).replace(/[^A-Za-z0-9_-]/g,'').slice(0,30);
    try{
      db.transaction(()=>{
        db.prepare("INSERT INTO acc_journals(id,number,fiscal_period_id,entry_date,description,source_module,source_id,created_by) VALUES(?,?,?,?,?,'purchase-invoice',?,?)")
          .run(id,number,period.id,entryDate,'فاکتور خرید '+receipt.invoice_no+' - سفارش '+receipt.order_number,receipt.id,req.user.id);
        const amount=Number(receipt.invoice_amount);
        const line=db.prepare('INSERT INTO acc_journal_lines(journal_id,line_no,account_code,party_id,description,debit,credit) VALUES(?,?,?,?,?,?,?)');
        line.run(id,1,'13',null,'موجودی کالای خریداری‌شده',amount,0);
        line.run(id,2,'21',partyId,'بدهی به تأمین‌کننده '+receipt.supplier_name,0,amount);
      })();
    }catch(error){return res.status(409).json({error:'پیش‌نویس مالی ایجاد نشد؛ احتمالاً فاکتور قبلاً ثبت شده یا شماره سند تکراری است.'});}
    audit(req.user,'create','accounting-journals',id,'purchase-receipt='+receipt.id+'; invoice='+receipt.invoice_no);
    res.status(201).json({id,number,status:'draft',sourceModule:'purchase-invoice',sourceId:receipt.id,amount:Number(receipt.invoice_amount)});
  });

  // Repair invoices are imported as drafts only; payment account must match a configured cash/bank ledger.
  app.post('/api/accounting/source-documents/repair-receipts/:id/draft',auth,(req,res)=>{
    if(!managerOrAccountant(req,res))return;
    const receipt=db.prepare(`SELECT r.*,o.number repair_number,o.workshop_name
      FROM repair_receipts r JOIN repair_orders o ON o.id=r.repair_id WHERE r.id=?`).get(req.params.id);
    if(!receipt)return res.status(404).json({error:'رسید تعمیرات پیدا نشد.'});
    if(!Number.isSafeInteger(Number(receipt.repair_cost))||Number(receipt.repair_cost)<=0||!receipt.invoice_no||!receipt.invoice_date)
      return res.status(409).json({error:'این رسید هزینه فاکتورشده معتبر برای ثبت مالی ندارد.'});
    const existing=db.prepare("SELECT id,number,status FROM acc_journals WHERE source_module='repair-invoice' AND source_id=?").get(receipt.id);
    if(existing)return res.status(200).json({...existing,duplicate:true});
    const entryDate=normalizeJalaliDate(receipt.invoice_date);
    if(!isValidJalaliDate(entryDate))return res.status(409).json({error:'تاریخ فاکتور تعمیرات معتبر نیست.'});
    const period=db.prepare("SELECT * FROM acc_fiscal_periods WHERE status='open' AND start_date<=? AND end_date>=?").get(entryDate,entryDate);
    if(!period)return res.status(409).json({error:'برای تاریخ فاکتور تعمیرات، دوره مالی باز وجود ندارد.'});
    const expense=db.prepare("SELECT code FROM acc_accounts WHERE code='53' AND account_type='expense' AND active=1").get();
    const cashCode=receipt.payment_method==='cash'?'111':receipt.payment_method==='bank'?'112':'';
    const cash=db.prepare("SELECT code FROM acc_accounts WHERE code=? AND account_type='asset' AND active=1").get(cashCode);
    const cashAccount=db.prepare("SELECT id FROM acc_cash_accounts WHERE active=1 AND (title=? OR account_number=?)").get(receipt.payment_account,receipt.payment_account);
    if(!expense||!cash||!cashAccount)return res.status(409).json({error:'حساب هزینه تعمیرات یا صندوق/بانک متناظر با حساب پرداخت در کدینگ تعریف نشده است؛ ابتدا اطلاعات صندوق/بانک را دقیقاً تطبیق دهید.'});
    const partyId='repair-workshop:'+receipt.repair_id;
    if(receipt.workshop_name)db.prepare("INSERT OR IGNORE INTO acc_parties(id,kind,name) VALUES(?,'other',?)").run(partyId,receipt.workshop_name);
    const id=randomUUID(),number='REX-'+String(receipt.receipt_no).replace(/[^A-Za-z0-9_-]/g,'').slice(0,30);
    try{
      db.transaction(()=>{
        db.prepare("INSERT INTO acc_journals(id,number,fiscal_period_id,entry_date,description,source_module,source_id,created_by) VALUES(?,?,?,?,?,'repair-invoice',?,?)")
          .run(id,number,period.id,entryDate,'فاکتور تعمیرات '+receipt.invoice_no+' - پرونده '+receipt.repair_number,receipt.id,req.user.id);
        const amount=Number(receipt.repair_cost);
        const line=db.prepare('INSERT INTO acc_journal_lines(journal_id,line_no,account_code,party_id,cash_account_id,description,debit,credit) VALUES(?,?,?,?,?,?,?,?)');
        line.run(id,1,'53',receipt.workshop_name?partyId:null,null,'هزینه تعمیر و نگهداری',amount,0);
        line.run(id,2,cashCode,null,cashAccount.id,'پرداخت هزینه تعمیرات از '+receipt.payment_account,0,amount);
      })();
    }catch(error){return res.status(409).json({error:'پیش‌نویس هزینه تعمیرات ایجاد نشد؛ شماره سند احتمالاً تکراری است.'});}
    audit(req.user,'create','accounting-journals',id,'repair-receipt='+receipt.id+'; invoice='+receipt.invoice_no);
    res.status(201).json({id,number,status:'draft',sourceModule:'repair-invoice',sourceId:receipt.id,amount:Number(receipt.repair_cost)});
  });

  app.post('/api/accounting/periods/:id/close',auth,(req,res)=>{
    if(req.user.role!=='manager')return res.status(403).json({error:'بستن دوره مالی فقط با تأیید مدیر معدن مجاز است.'});
    const period=db.prepare('SELECT * FROM acc_fiscal_periods WHERE id=?').get(req.params.id);
    if(!period)return res.status(404).json({error:'دوره مالی پیدا نشد.'});
    if(period.status!=='open')return res.status(409).json({error:'این دوره مالی قبلاً بسته شده است.'});
    const drafts=db.prepare("SELECT COUNT(*) n FROM acc_journals WHERE fiscal_period_id=? AND status='draft'").get(period.id).n;
    if(drafts)return res.status(409).json({error:'تا تعیین تکلیف اسناد پیش‌نویس، دوره مالی بسته نمی‌شود.'});
    // Never label a period closed until year-end closing and next-period opening
    // journals are implemented and posted. A status-only close corrupts continuity.
    return res.status(409).json({error:'اختتامیه حساب‌ها، انتقال سود و زیان و سند افتتاحیه دوره بعد هنوز تکمیل نشده است؛ دوره باز باقی ماند و هیچ تغییری در حساب‌ها انجام نشد.'});
  });

}
