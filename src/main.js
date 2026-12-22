import './style.css'

const menu = [
  ['▦','داشبورد مدیریت',true],['▤','اطلاعات کالاها'],['▥','مدیریت انبارها'],
  ['⇧','رسید ورود کالا'],['⇩','حواله خروج کالا'],['⇄','انتقال بین انبارها'],
  ['☷','درخواست کالا'],['⚙','ماشین‌آلات و تجهیزات'],['◷','قطعات مستعمل'],
  ['▣','انبارگردانی'],['▥','گزارش‌ها و تحلیل‌ها'],['◈','ارزش موجودی'],
  ['♙','کاربران و دسترسی‌ها'],['◴','سوابق و تغییرات'],['⚙','تنظیمات']
]
const warehouses = [
  ['01','روغن، گریس و فیلتر','روغن موتور، هیدرولیک، فیلترها','۲۸۶','۱۸'],
  ['02','سوخت','گازوئیل و سوخت مصرفی','۴','۲'],
  ['03','ابزارآلات، برق و تأسیسات','ابزار، کابل و تجهیزات تأسیساتی','۴۵۸','۳۲'],
  ['04','قطعات سنگ‌شکن','قطعات خطوط خردایش و نوار نقاله','۱۹۴','۱۱'],
  ['05','قطعات مستعمل','قطعات برگشتی و تعمیرشدنی','۷۶','۹']
]
const rows = [
 ['1405/09/30','رسید','RC-1405-0286','روغن هیدرولیک ۶۸','انبار روغن','۱۲۰ لیتر','تأییدشده'],
 ['1405/09/30','حواله','IS-1405-0412','فیلتر روغن موتور','انبار روغن','۶ عدد','تأییدشده'],
 ['1405/09/29','انتقال','TR-1405-0068','الکتروموتور ۱۵ کیلووات','قطعات سنگ‌شکن','۱ دستگاه','در انتظار'],
 ['1405/09/29','رسید','RC-1405-0285','گریس نسوز','انبار روغن','۴۰ کیلوگرم','تأییدشده'],
 ['1405/09/28','حواله','IS-1405-0411','تسمه صنعتی','قطعات سنگ‌شکن','۳ عدد','تأییدشده']
]
document.querySelector('#app').innerHTML = `
<div class="shell">
  <aside class="sidebar">
    <div class="brand"><div class="brand-mark">ز</div><div><b>زرین ماسه</b><small>سامانه مدیریت انبار</small></div></div>
    <div class="side-caption">منوی اصلی</div>
    <nav>${menu.map(([ic,label,active])=>`<a class="${active?'active':''}" href="#"><span class="nav-ico">${ic}</span><span>${label}</span>${active?'<i></i>':''}</a>`).join('')}</nav>
    <div class="side-bottom"><span class="online-dot"></span> سامانه آماده به کار <small>نسخه نمایشی داشبورد</small></div>
  </aside>
  <main class="main">
    <header class="topbar"><div><div class="crumb">سامانه انبارداری <span>/</span> داشبورد</div><h1>داشبورد مدیریت انبار</h1></div><div class="top-actions"><div class="datebox"><small>امروز</small><b>چهارشنبه، ۳ دی ۱۴۰۵</b></div><button class="icon-btn" aria-label="اعلان‌ها">♧<em></em></button><div class="profile"><div class="avatar">م</div><div><b>مدیر سیستم</b><small>مدیر معدن</small></div><span>⌄</span></div></div></header>
    <section class="welcome"><div><div class="eyebrow">شرکت تعاونی و معدنی زرین ماسه</div><h2>نمای کلی وضعیت انبارها</h2><p>خلاصه وضعیت موجودی و گردش اسناد پنج انبار معدن</p></div><div class="welcome-meta"><span>● وضعیت سامانه: آماده</span><span>آخرین بروزرسانی: ۱۰:۴۲</span></div></section>
    <section class="stats">
      <article class="stat"><div class="stat-head"><span>تعداد اقلام فعال</span><b class="stat-icon">▤</b></div><strong>۱٬۲۸۶</strong><small>کالای تعریف‌شده در سامانه</small></article>
      <article class="stat"><div class="stat-head"><span>ارزش کل موجودی</span><b class="stat-icon">◈</b></div><strong>۱۲٫۸ <small>میلیارد ریال</small></strong><small>بر اساس بهای ثبت‌شده</small></article>
      <article class="stat warning"><div class="stat-head"><span>نیازمند تأمین</span><b class="stat-icon">⚑</b></div><strong>۲۴</strong><small>قلم پایین‌تر از حداقل موجودی</small></article>
      <article class="stat"><div class="stat-head"><span>اسناد در انتظار</span><b class="stat-icon">◷</b></div><strong>۰۷</strong><small>نیازمند بررسی و تأیید</small></article>
    </section>
    <section class="content-grid">
      <article class="panel warehouse-panel"><div class="panel-title"><div><h3>وضعیت انبارها</h3><p>نمای کلی موجودی به تفکیک محل نگهداری</p></div><button class="plain-btn">مشاهده همه ←</button></div>
        <table class="warehouse-table"><thead><tr><th>کد</th><th>عنوان انبار</th><th>تعداد اقلام</th><th>هشدار موجودی</th><th>وضعیت</th></tr></thead><tbody>
        ${warehouses.map(w=>`<tr><td class="code">${w[0]}</td><td><b>${w[1]}</b><small>${w[2]}</small></td><td>${w[3]}</td><td><span class="alert-num">${w[4]}</span></td><td><span class="status good">فعال</span></td></tr>`).join('')}
        </tbody></table>
      </article>
      <article class="panel chart-panel"><div class="panel-title"><div><h3>ترکیب موجودی انبارها</h3><p>سهم اقلام ثبت‌شده</p></div><button class="more">•••</button></div><div class="donut-wrap"><div class="donut"><div><b>۱٬۲۸۶</b><small>کل اقلام</small></div></div></div><div class="legend"><span><i class="c1"></i>روغن و فیلتر <b>۲۲٪</b></span><span><i class="c2"></i>سوخت <b>۱۲٪</b></span><span><i class="c3"></i>ابزار و تأسیسات <b>۳۱٪</b></span><span><i class="c4"></i>قطعات سنگ‌شکن <b>۲۴٪</b></span><span><i class="c5"></i>مستعمل <b>۱۱٪</b></span></div></article>
    </section>
    <section class="panel transactions"><div class="panel-title"><div><h3>آخرین گردش اسناد</h3><p>فهرست آخرین رویدادهای ثبت‌شده در انبارها</p></div><button class="plain-btn">نمایش آرشیو اسناد ←</button></div><div class="table-scroll"><table><thead><tr><th>تاریخ</th><th>نوع سند</th><th>شماره سند</th><th>شرح کالا</th><th>انبار</th><th>مقدار</th><th>وضعیت</th></tr></thead><tbody>${rows.map(r=>`<tr><td>${r[0]}</td><td><span class="type ${r[1]==='رسید'?'receipt':r[1]==='حواله'?'issue':'transfer'}">${r[1]}</span></td><td class="code">${r[2]}</td><td><b>${r[3]}</b></td><td>${r[4]}</td><td>${r[5]}</td><td><span class="status ${r[6]==='تأییدشده'?'good':'pending'}">${r[6]}</span></td></tr>`).join('')}</tbody></table></div></section>
    <footer><span>© شرکت تعاونی و معدنی زرین ماسه</span><span>داشبورد نمایشی · نسخه ۰.۱.۰</span><span>طراحی رابط کاربری دسکتاپ</span></footer>
  </main>
</div>`
