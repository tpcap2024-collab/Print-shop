'use strict';
const http=require('node:http'), fs=require('node:fs/promises'), path=require('node:path'), crypto=require('node:crypto');
const prod=process.env.NODE_ENV==='production'||process.env.RENDER==='true';
const password=process.env.OWNER_PASSWORD||'', token=process.env.PROD_API_TOKEN||'', endpoint=process.env.APPS_SCRIPT_EXEC_URL||'';
const hex=(n)=>crypto.randomBytes(n).toString('hex'), hash=(v)=>crypto.createHash('sha256').update(v).digest('hex');
const equal=(x,y)=>crypto.timingSafeEqual(Buffer.from(hash(x)),Buffer.from(hash(y)));
const fail=(status,message)=>{throw Object.assign(Error(message),{status});};
const MAX=12*1024*1024;
const errors={not_found:[404,'ไม่พบข้อมูล'],invalid_payload:[400,'รายการหรือยอดไม่ถูกต้อง'],invalid_file:[400,'แนบ PDF, JPG หรือ PNG ไม่เกิน 8 MB (จำเป็นสำหรับงานปริ้น)'],invalid_state:[409,'สถานะออเดอร์เปลี่ยนแล้ว กรุณาโหลดใหม่'],pay_qr_required:[409,'ตั้งค่า QR รับเงินก่อนยืนยันยอด'],busy:[503,'ระบบจัดเก็บกำลังทำงาน กรุณาลองใหม่ภายหลัง']};
async function store(action,data={}){
 let r;const signal=AbortSignal.timeout(45000);
 try{
   r=await fetch(endpoint,{method:'POST',redirect:'manual',signal,headers:{'Content-Type':'application/json'},body:JSON.stringify({...data,action,token})});
   if([301,302,303].includes(r.status)){
     const next=new URL(r.headers.get('location')||'');if(next.origin!=='https://script.googleusercontent.com'||next.username||next.password)throw Error();
     r=await fetch(next,{method:'GET',redirect:'manual',signal});
   }
   if(!r.ok)throw Error();
   r=await r.json();
 }catch{fail(502,'เชื่อมต่อระบบจัดเก็บไม่สำเร็จ หากเพิ่งส่งออเดอร์ให้ร้านตรวจสอบก่อนส่งซ้ำ');}
 if(r?.ok!==true){const entry=typeof r?.error==='string'&&Object.hasOwn(errors,r.error)?errors[r.error]:null;if(entry)fail(...entry);fail(502,'ระบบจัดเก็บไม่พร้อม กรุณาติดต่อร้าน');}
 return r.data;
}
const sessions=new Map(), limits=new Map();let activeWrites=0;
function session(req){return /(?:^|;\s*)owner=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie||'')?.[1];}
function setCookie(r,v,age){r.setHeader('Set-Cookie','owner='+v+'; HttpOnly; SameSite=Strict; Path=/; Max-Age='+age+(prod?'; Secure':''));}
function sweep(m){const now=Date.now();for(const [k,v] of m)if((v.end||v)<=now)m.delete(k);}
function limit(req,key,max,ms,globalMax){
 sweep(limits);if(limits.size>10000)fail(429,'กรุณาลองใหม่ภายหลัง');
 const ip=(prod?String(req.headers['x-forwarded-for']||'').split(',').pop().trim():'')||req.socket.remoteAddress;
 for(const [k,n] of [[key+':'+ip,max],[key+':global',globalMax]]){const v=limits.get(k)||{end:Date.now()+ms,n:0};limits.set(k,v);if(++v.n>n)fail(429,'กรุณาลองใหม่ภายหลัง');}
}
async function body(req,max=20000){
 if(req.headers['x-shop-request']!=='1'||!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))fail(403,'คำขอไม่ถูกต้อง');
 if(Number(req.headers['content-length']||0)>max)fail(413,'ไฟล์หรือข้อมูลใหญ่เกินกำหนด');
 const chunks=[];let total=0;for await(const c of req.iterator({destroyOnReturn:false})){if((total+=c.length)>max){req.resume();fail(413,'ไฟล์หรือข้อมูลใหญ่เกินกำหนด');}chunks.push(c);}
 try{const x=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(!x||typeof x!=='object'||Array.isArray(x))throw Error();return x;}catch{fail(400,'ข้อมูลไม่ถูกต้อง');}
}
function json(res,data,status=200){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(data));}
const mime={'application/pdf':'pdf','image/jpeg':'jpg','image/png':'png'};
function file(res,f,id){if(!f||!Object.hasOwn(mime,f.mime)||typeof f.data!=='string')fail(502,'โหลดไฟล์ไม่สำเร็จ');const b=Buffer.from(f.data,'base64');if(!b.length||b.length>8*1024*1024||(!id&&f.mime==='application/pdf'))fail(502,'โหลดไฟล์ไม่สำเร็จ');if(id)res.setHeader('Content-Disposition',`attachment; filename="${id}.${mime[f.mime]}"`);res.writeHead(200,{'Content-Type':id?'application/octet-stream':f.mime,'Content-Length':b.length});res.end(b);}
const statics={'/':'index.html','/owner':'owner.html','/track':'track.html','/app.js':'app.js','/owner.js':'owner.js','/track.js':'track.js','/ui.js':'ui.js','/ui.css':'ui.css'};
async function handle(req,res){
 res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
 res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
 const u=new URL(req.url,'http://localhost'),p=u.pathname,m=req.method;
 if(m==='GET'&&Object.hasOwn(statics,p)){
   const f=statics[p], type=f.endsWith('.html')?'text/html':f.endsWith('.css')?'text/css':'text/javascript';let b;
   try{b=await fs.readFile(path.join(__dirname,'public',f));}catch(e){if(e.code==='ENOENT')fail(404,'ยังไม่ได้ติดตั้งไฟล์หน้าเว็บในโฟลเดอร์ public');throw e;}
   res.writeHead(200,{'Content-Type':type+'; charset=utf-8'});return res.end(b);
 }
 if(m==='GET'&&p==='/health')return json(res,{ok:true});
 if(m==='GET'&&p==='/api/shop'){limit(req,'read',180,60000,1500);return json(res,await store('shop'));}
 if(m==='GET'&&p==='/api/line-qr'){limit(req,'read',180,60000,1500);return file(res,await store('lineQR'));}
 if(m==='POST'&&p==='/api/login'){
   limit(req,'login',12,900000,120);const b=await body(req,4000);
   if(typeof b.password!=='string'||!equal(b.password,password))fail(401,'รหัสผ่านไม่ถูกต้อง');
   sweep(sessions);sessions.delete(session(req));const id=hex(32);sessions.set(id,Date.now()+28800000);setCookie(res,id,28800);return json(res,{ok:true});
 }
 if(m==='POST'&&p==='/api/orders'){
   limit(req,'orders',25,3600000,250);if(activeWrites>=4)fail(503,'มีรายการกำลังส่งอยู่ กรุณาลองใหม่');activeWrites++;
   try{const b=await body(req,MAX),id=hex(6),tracking=hex(24);
     if(!Array.isArray(b.items)||!b.items.length||b.items.length>30)fail(400,'เลือกบริการ 1 ถึง 30 รายการ');
     await store('create',{id,trackingHash:hash(tracking),items:b.items.map(x=>({service:x?.service,option:x?.option,qty:x?.qty,note:typeof x?.note==='string'?x.note.slice(0,250):''})),file:b.file?{name:typeof b.file.name==='string'?b.file.name.slice(0,120):'',data:b.file.data}:null});
     return json(res,{id,token:tracking},201);
   }finally{activeWrites--;}
 }
 const track=/^\/api\/track\/([a-f0-9]{12})(\/qr)?$/.exec(p);
 if(m==='GET'&&track){
   const t=req.headers['x-order-token'];if(typeof t!=='string'||!(/^[a-f0-9]{48}$/).test(t))fail(404,'ไม่พบออเดอร์');limit(req,'read',180,60000,1500);
   const item=await store(track[2]?'payQR':'track',{id:track[1],trackingHash:hash(t)});return track[2]?file(res,item):json(res,item);
 }
 if(p.startsWith('/api/owner/')){
   if((sessions.get(session(req))||0)<=Date.now())fail(401,'กรุณาเข้าสู่ระบบ');
   if(m==='POST'&&p==='/api/owner/logout'){await body(req);sessions.delete(session(req));setCookie(res,'',0);return json(res,{ok:true});}
   if(m==='GET'&&p==='/api/owner/orders')return json(res,await store('list',{page:Number(u.searchParams.get('page')||1)}));
   if(m==='GET'&&p==='/api/owner/settings')return json(res,await store('settings'));
   if(m==='POST'&&p==='/api/owner/settings'){const {line,lineQR,payQR}=await body(req,6*1024*1024);await store('saveSettings',{line,lineQR,payQR});return json(res,{ok:true});}
   const a=/^\/api\/owner\/orders\/([a-f0-9]{12})\/(file|confirm|paid)$/.exec(p);
   if(a){const [,id,action]=a;if(m==='GET'&&action==='file')return file(res,await store('file',{id}),id);if(m==='POST'&&action!=='file'){const {cents}=await body(req);await store(action,{id,cents});return json(res,{ok:true});}}
 }
 fail(404,'ไม่พบหน้านี้');
}
if(require.main===module){
 if(password.length<16||!/^[a-f0-9]{64}$/i.test(token)||!/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(endpoint))throw Error('Set OWNER_PASSWORD (16+ characters), PROD_API_TOKEN (64 hex), and APPS_SCRIPT_EXEC_URL (/exec).');
 const server=http.createServer((req,res)=>handle(req,res).catch(e=>{if(res.headersSent||res.destroyed)return res.end();const status=e.status||500;json(res,{error:status===500?'ระบบขัดข้อง กรุณาลองใหม่':e.message},status);}));
 server.requestTimeout=60000;server.listen(Number(process.env.PORT)||3000,'0.0.0.0');
}
module.exports={handle};
