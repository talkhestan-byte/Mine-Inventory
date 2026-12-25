import { api } from './api.js';

const BRIDGE_URL=(import.meta.env.VITE_QR_BRIDGE_URL||'http://192.168.50.1:8787').replace(/\/$/,'');
let activePoll=null;
function esc(value){return String(value??'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));}
export async function openQrUpload({title='بارگذاری تصویر و مدرک',onComplete=()=>{},onBarcode=()=>{}}={}){
 if(activePoll)clearInterval(activePoll);
 document.querySelector('#qr-upload-layer')?.remove();
 const layer=document.createElement('div');layer.id='qr-upload-layer';
 layer.style='position:fixed;inset:0;z-index:100000;background:#10251fdd;display:grid;place-items:center;padding:16px;direction:rtl';
 layer.innerHTML='<section style="width:min(430px,100%);background:#fff;border:1px solid #c7ad68;border-radius:14px;padding:20px;text-align:center;color:#243b32;font-family:Tahoma;box-shadow:0 18px 60px #0006"><h3 style="margin:0 0 8px;color:#174b3b">'+esc(title)+'</h3><p style="font-size:12px;line-height:1.9;color:#65756b">موبایل را به Wi-Fi مستقل دانگل وصل کنید و این QR را اسکن کنید. مجوز فقط ۱۰ دقیقه و حداکثر برای ۸ فایل معتبر است.</p><div id="qr-upload-content" style="min-height:180px;display:grid;place-items:center">در حال ایجاد ارتباط امن...</div><p id="qr-upload-status" style="font-size:12px;color:#245a42">در انتظار اتصال موبایل</p><button id="qr-upload-close" style="padding:10px 18px;border:0;border-radius:7px;background:#174b3b;color:white;cursor:pointer">بستن</button></section>';
 document.body.appendChild(layer);
 const close=()=>{if(activePoll)clearInterval(activePoll);activePoll=null;layer.remove();};
 layer.querySelector('#qr-upload-close').onclick=close;
 try{
  const ticket=await api.createQrUploadTicket();
  const response=await fetch(BRIDGE_URL+'/api/session',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ticket:ticket.token})});
  const session=await response.json().catch(()=>({}));
  if(!response.ok)throw new Error(session.error||'ارتباط با واسط Wi-Fi برقرار نشد.');
  layer.querySelector('#qr-upload-content').innerHTML='<img alt="QR بارگذاری" src="'+session.qr+'" style="width:260px;max-width:100%;height:auto"><div style="font-size:11px;direction:ltr;word-break:break-all">'+esc(session.mobileUrl)+'</div>';
  const seen=new Set(),seenBarcodes=new Set();
  activePoll=setInterval(async()=>{
   try{
    const r=await fetch(BRIDGE_URL+'/api/session/'+encodeURIComponent(session.id)+'/status');
    const data=await r.json();if(!r.ok)throw new Error(data.error||'جلسه QR پایان یافت.');
    const fresh=(data.uploads||[]).filter(item=>!seen.has(item.id));
    if(fresh.length){fresh.forEach(item=>seen.add(item.id));await onComplete(fresh);layer.querySelector('#qr-upload-status').textContent=seen.size+' فایل با موفقیت به سرور منتقل شد.';}
    const newCodes=(data.barcodes||[]).filter(item=>!seenBarcodes.has(item.id));
    if(newCodes.length){newCodes.forEach(item=>seenBarcodes.add(item.id));await onBarcode(newCodes);layer.querySelector('#qr-upload-status').textContent='کد بارکد دریافت شد: '+newCodes.at(-1).value;}
    if(Date.now()>=Date.parse(session.expiresAt)){clearInterval(activePoll);activePoll=null;layer.querySelector('#qr-upload-status').textContent='مهلت QR پایان یافت.';}
   }catch(error){clearInterval(activePoll);activePoll=null;layer.querySelector('#qr-upload-status').textContent=error.message;}
  },1800);
 }catch(error){layer.querySelector('#qr-upload-content').textContent=error.message;layer.querySelector('#qr-upload-status').textContent='اتصال برقرار نشد. تنظیمات شبکه دانگل و اجرای واسط را بررسی کنید.';}
}
