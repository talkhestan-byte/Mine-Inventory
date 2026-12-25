import 'dotenv/config';
import express from 'express';
import QRCode from 'qrcode';
import { randomUUID } from 'node:crypto';

const app=express();
app.disable('x-powered-by');
app.use(express.json({limit:'32kb'}));
const HOST=process.env.QR_BRIDGE_HOST||'192.168.50.1';
const PORT=Number(process.env.QR_BRIDGE_PORT||8787);
const CENTRAL_API=(process.env.CENTRAL_SERVER_URL||'http://192.168.1.166:8091').replace(/\/$/,'')+'/api';
const ALLOWED_ORIGIN=process.env.QR_BRIDGE_APP_ORIGIN||'http://192.168.1.166:8091';
const sessions=new Map(),TTL=10*60*1000;
app.use((req,res,next)=>{
 const origin=req.get('origin');
 if(origin&&origin!==ALLOWED_ORIGIN)return res.status(403).json({error:'مبدأ درخواست مجاز نیست.'});
 if(origin){res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Vary','Origin');res.setHeader('Access-Control-Allow-Headers','Content-Type');res.setHeader('Access-Control-Allow-Methods','GET,POST,OPTIONS');}
 if(req.method==='OPTIONS')return res.sendStatus(204);next();
});
function cleanup(){for(const [id,s] of sessions)if(s.expiresAt<=Date.now())sessions.delete(id);}
app.post('/api/session',async(req,res)=>{
 cleanup();const ticket=String(req.body?.ticket||'');
 if(ticket.length<40||ticket.length>4096)return res.status(400).json({error:'مجوز موقت سرور ارسال نشده است.'});
 const id=randomUUID(),expiresAt=Date.now()+TTL,mobileUrl='http://'+HOST+':'+PORT+'/u/'+id;
 try{const qr=await QRCode.toDataURL(mobileUrl,{errorCorrectionLevel:'M',margin:2,width:280});sessions.set(id,{ticket,expiresAt,uploads:[],barcodes:[],busy:false});res.status(201).json({id,qr,mobileUrl,expiresAt:new Date(expiresAt).toISOString()});}
 catch{res.status(500).json({error:'ساخت QR انجام نشد.'});}
});
app.get('/api/session/:id/status',(req,res)=>{cleanup();const s=sessions.get(req.params.id);if(!s)return res.status(404).json({error:'جلسه QR منقضی شده است.'});res.json({uploads:s.uploads,barcodes:s.barcodes,expiresAt:new Date(s.expiresAt).toISOString()});});
app.post('/u/:id/barcode',(req,res)=>{cleanup();const s=sessions.get(req.params.id);if(!s)return res.status(410).json({error:'مهلت QR تمام شده است.'});const value=String(req.body?.value||'').trim();if(!value||value.length>128)return res.status(400).json({error:'کد بارکد معتبر نیست.'});const entry={id:randomUUID(),value,receivedAt:new Date().toISOString()};s.barcodes.push(entry);res.status(201).json({ok:true,id:entry.id});});
app.post('/u/:id/upload',express.raw({type:()=>true,limit:'8mb'}),async(req,res)=>{
 cleanup();const s=sessions.get(req.params.id);if(!s)return res.status(410).json({error:'مهلت این QR تمام شده است؛ QR جدید بگیرید.'});
 const mime=String(req.headers['content-type']||'').split(';')[0].toLowerCase();
 if(!['image/jpeg','image/png','image/webp','application/pdf'].includes(mime)||!Buffer.isBuffer(req.body)||!req.body.length)return res.status(400).json({error:'فقط تصویر JPG/PNG/WEBP یا PDF معتبر پذیرفته می‌شود.'});
 if(s.busy)return res.status(429).json({error:'بارگذاری دیگری در حال انجام است؛ کمی صبر کنید.'});s.busy=true;
 try{const response=await fetch(CENTRAL_API+'/attachments',{method:'POST',headers:{'Authorization':'Bearer '+s.ticket,'Content-Type':mime},body:req.body});const result=await response.json().catch(()=>({}));if(!response.ok)throw new Error(result.error||'انتقال فایل به سرور مرکزی ناموفق بود.');s.uploads.push({id:result.id,url:result.url,mime:result.mime,size:result.size,receivedAt:new Date().toISOString()});res.status(201).json({ok:true,id:result.id});}
 catch(error){res.status(502).json({error:error.message});}finally{s.busy=false;}
});
app.get('/u/:id',(req,res)=>{cleanup();if(!sessions.has(req.params.id))return res.status(410).send('مهلت QR تمام شده است.');res.type('html').send(mobilePage(req.params.id));});
function mobilePage(id){return String.raw`<!doctype html><html lang="fa" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ارسال مدارک معدن</title><style>body{font-family:Tahoma,Arial;background:#f2f5f2;color:#20382d;margin:0;padding:20px}.card{max-width:480px;margin:20px auto;background:white;border:1px solid #d5dfd6;border-radius:14px;padding:20px;box-shadow:0 8px 25px #0001}h2{font-size:19px;color:#174b3b}p{font-size:13px;line-height:2;color:#64736a}input,button{box-sizing:border-box;width:100%;padding:13px;margin:8px 0;border-radius:8px;font:inherit}button{background:#15513f;color:white;border:0}button:disabled{opacity:.5}.scan{background:#f7f3e7;color:#614b16;border:1px solid #dfcf9c}</style><main class="card"><h2>ارسال تصویر و مدرک به انبار</h2><p>این اتصال فقط برای ارسال فایل به سند انتخاب‌شده توسط انباردار است. فایل‌ها پس از انتقال در سرور معدن ذخیره می‌شوند.</p><label>انتخاب یا گرفتن عکس (امکان انتخاب چند فایل)</label><input id="files" type="file" accept="image/*,application/pdf" capture="environment" multiple><button id="send">ارسال فایل‌ها</button><button id="scan" class="scan">اسکن بارکد کالا</button><div style="display:flex;gap:6px"><input id="barcode-value" inputmode="numeric" maxlength="128" placeholder="یا کد بارکد را دستی وارد کنید"><button id="barcode-send" type="button" style="width:auto;white-space:nowrap">ثبت کد</button></div><div id="status">آماده دریافت فایل. این صفحه را تا پایان انتقال نبندید.</div><video id="video" playsinline style="display:none;width:100%;border-radius:8px"></video><div id="barcode"></div></main><script>
const id=${JSON.stringify(id)},status=document.querySelector('#status'),send=document.querySelector('#send'),files=document.querySelector('#files');
async function submitBarcode(value){const code=String(value||'').trim();if(!code){document.querySelector('#barcode').textContent='کد بارکد را وارد کنید.';return;}try{const r=await fetch('/u/'+id+'/barcode',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({value:code})});const d=await r.json();if(!r.ok)throw new Error(d.error||'ثبت بارکد ناموفق بود.');document.querySelector('#barcode').textContent='کد '+code+' به کامپیوتر انباردار ارسال شد.';document.querySelector('#barcode-value').value='';}catch(e){document.querySelector('#barcode').textContent=e.message;}}
document.querySelector('#barcode-send').onclick=()=>submitBarcode(document.querySelector('#barcode-value').value);
send.onclick=async()=>{const chosen=[...files.files];if(!chosen.length){status.textContent='ابتدا یک یا چند فایل انتخاب کنید.';return;}send.disabled=true;let done=0;for(const file of chosen){try{const r=await fetch('/u/'+id+'/upload',{method:'POST',headers:{'Content-Type':file.type},body:file});const d=await r.json();if(!r.ok)throw new Error(d.error||'خطا');done++;status.textContent='انتقال '+done+' از '+chosen.length+' فایل انجام شد.';}catch(e){status.textContent='خطا: '+e.message;break;}}if(done===chosen.length)status.textContent='همه فایل‌ها با موفقیت ارسال شدند. می‌توانید این صفحه را ببندید.';send.disabled=false;};
document.querySelector('#scan').onclick=async()=>{const video=document.querySelector('#video');if(!('BarcodeDetector'in window)){document.querySelector('#barcode').textContent='مرورگر این موبایل اسکن مستقیم بارکد را پشتیبانی نمی‌کند؛ کد کالا را در کامپیوتر انباردار انتخاب کنید.';return;}try{const detector=new BarcodeDetector({formats:['qr_code','code_128','ean_13','ean_8']});const stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:'environment'}});video.srcObject=stream;video.style.display='block';await video.play();const scan=async()=>{try{const codes=await detector.detect(video);if(codes.length){await submitBarcode(codes[0].rawValue);stream.getTracks().forEach(t=>t.stop());video.style.display='none';return;}}catch{}requestAnimationFrame(scan);};scan();}catch(e){document.querySelector('#barcode').textContent='دسترسی به دوربین ممکن نشد: '+e.message;}};
</script></html>`;}
app.listen(PORT,HOST,()=>console.log('QR upload bridge listening on http://'+HOST+':'+PORT));
