'use strict';
// Run only with: node server-a4-test.cjs --test-apps-script
if (process.argv[2] === '--test-apps-script') {
  runAppsScriptSmokeTest().catch(error => {
    console.error('Apps Script test failed: ' + error.message);
    process.exitCode = 1;
  });
  return;
}

async function runAppsScriptSmokeTest() {
  const {createHash} = require('node:crypto');
  const url = (process.env.APPS_SCRIPT_EXEC_URL || '').trim();
  const token = (process.env.TEST_API_TOKEN || '').trim();
  if (!/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(url)) {
    throw new Error('APPS_SCRIPT_EXEC_URL must be the Google Web App /exec URL.');
  }
  if (!/^[a-f0-9]{64}$/i.test(token)) throw new Error('Set TEST_API_TOKEN from Script Properties.');
  // Stable per deployment, distinct from the test request sent from Code.gs.
  const key = createHash('sha256').update('print-shop-node-a4-smoke-v1:' + url).digest('hex').slice(0, 32);
  const requestId = [key.slice(0, 8), key.slice(8, 12), key.slice(12, 16), key.slice(16, 20), key.slice(20)].join('-');
  const signal = AbortSignal.timeout(45000);
  let response;
  try {
    response = await fetch(url, {
      method: 'POST', redirect: 'manual', signal,
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({token, action: 'create_test_a4_order', requestId,
        items: [{service: 1, size: 'A4', option: '\u0e2a\u0e35', qty: 5}, {service: 2, size: 'A4', option: '\u0e2b\u0e19\u0e32', qty: 2}],
        file: {data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uQAAAAASUVORK5CYII='}})
    });
  } catch { throw new Error('Could not reach the Web App (network or timeout).'); }
  if ([301, 302, 303].includes(response.status)) {
    let next;
    try { next = new URL(response.headers.get('location') || ''); }
    catch { throw new Error('Google returned an invalid redirect.'); }
    if (next.origin !== 'https://script.googleusercontent.com' || next.username || next.password) {
      throw new Error('Unexpected redirect. Check the Web App access setting.');
    }
    // Fetch the generated reply without forwarding the token or request body.
    try { response = await fetch(next, {method: 'GET', redirect: 'manual', signal}); }
    catch { throw new Error('Could not read the Apps Script response (network or timeout).'); }
  }
  if (!response.ok) throw new Error('Web App returned HTTP ' + response.status + '.');
  let data;
  try { data = await response.json(); } catch { throw new Error('Expected JSON. Check Web App access and deployed version.'); }
  if (!data || data.ok !== true) {
    const known = ['invalid_request','invalid_json','not_configured','unauthorized','invalid_payload','invalid_a4_item','print_file_required','invalid_test_file','busy_retry_same_request_id','missing_test_sheet','test_headers_mismatch','invalid_test_folder','save_failed_retry_same_request_id'];
    throw new Error(known.includes(data?.error) ? data.error : 'Unexpected Apps Script response.');
  }
  if (data.orderId !== 'TEST-A4-' + requestId || data.estimateThb !== 70 || typeof data.duplicate !== 'boolean') {
    throw new Error('Order ID or expected estimate (70 THB) does not match.');
  }
  console.log((data.duplicate ? 'ALREADY EXISTS' : 'PASS') + ': ' + data.orderId + ' | 70 THB');
}

const http=require('node:http'), fs=require('node:fs'), path=require('node:path'), crypto=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const prod=process.env.NODE_ENV==='production'||process.env.RENDER==='true';
const secret=process.env.OWNER_PASSWORD||'';
if(secret.length<16)throw Error('Set OWNER_PASSWORD (16+ characters).');
if(prod&&!process.env.DATA_DIR)throw Error('Set DATA_DIR to the persistent disk mount.');
const dir=process.env.DATA_DIR||path.join(__dirname,'data');fs.mkdirSync(dir,{recursive:true,mode:0o700});
const db=new DatabaseSync(path.join(dir,'shop.sqlite'));db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY, token TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL, cents INTEGER, qr TEXT, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY REFERENCES orders(id), name TEXT NOT NULL, mime TEXT NOT NULL, bytes BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS assets(id TEXT PRIMARY KEY, mime TEXT NOT NULL, bytes BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);`);
const get=k=>db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value||'';
const put=(k,v)=>db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run(k,v);
const tx=f=>{db.exec('BEGIN IMMEDIATE');try{const x=f();db.exec('COMMIT');return x;}catch(e){db.exec('ROLLBACK');throw e;}};
const hash=x=>crypto.createHash('sha256').update(x).digest('hex'), rand=n=>crypto.randomBytes(n).toString('hex');
const sessions=new Map(), limits=new Map();const H=3600000, maxFile=8*1024*1024;
setInterval(()=>{const now=Date.now();for(const m of [sessions,limits])for(const [k,v] of m)if((v.end||v)<now)m.delete(k);},60000).unref();
const fail=(code,message)=>{throw Object.assign(Error(message),{code});};
function limit(k,n,ms){let v=limits.get(k);if(!v||v.end<Date.now()){v={end:Date.now()+ms,n:0};limits.set(k,v);}if(++v.n>n)fail(429,'ลองใหม่ภายหลัง');}
function json(res,data,code=200){res.writeHead(code,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(data));}
function cookie(req){return /(?:^|;\s*)owner=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie||'')?.[1];}
function owner(req){return (sessions.get(cookie(req))||0)>Date.now();}
function setCookie(res,v,age){res.setHeader('Set-Cookie',`owner=${v}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}${prod?'; Secure':''}`);}
async function body(req,max=20000){if(req.headers['x-shop-request']!=='1'||!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))fail(403,'คำขอไม่ถูกต้อง');let n=0,a=[];for await(const b of req){n+=b.length;if(n>max)fail(413,'ไฟล์หรือข้อมูลใหญ่เกินกำหนด');a.push(b);}try{const x=JSON.parse(Buffer.concat(a));if(!x||typeof x!=='object'||Array.isArray(x))throw Error();return x;}catch{fail(400,'ข้อมูลไม่ถูกต้อง');}}
function upload(x,max,imagesOnly=false){if(!x||typeof x.data!=='string'||x.data.length>Math.ceil(max/3)*4||!(/^[A-Za-z0-9+/]+={0,2}$/).test(x.data))fail(400,'ไฟล์ไม่ถูกต้องหรือใหญ่เกินกำหนด');const b=Buffer.from(x.data,'base64');if(!b.length||b.length>max)fail(400,'ไฟล์ใหญ่เกินกำหนด');const type=b.subarray(0,8).toString('hex').startsWith('89504e470d0a1a0a')?'image/png':b.subarray(0,3).toString('hex')==='ffd8ff'?'image/jpeg':!imagesOnly&&b.subarray(0,5).toString()==='%PDF-'?'application/pdf':null;if(!type)fail(400,'รองรับเฉพาะ '+(imagesOnly?'PNG หรือ JPG':'PDF, PNG หรือ JPG'));return {b,type,name:String(x.name||'document').slice(0,120).replace(/[\x00-\x1f\x7f]/g,'')};}
const rates=[{'ขาวดำ':1,'สี':4},{'ขาวดำ':2,'สี':8},{'บาง':10,'หนา':15}];const labels=['ถ่ายเอกสาร','ปริ้นงานจากไฟล์','เคลือบเอกสาร'];
function view(o){return {id:o.id,state:o.state,cents:o.cents,created:o.created,...JSON.parse(o.payload)};}
function order(id){const o=db.prepare('SELECT * FROM orders WHERE id=?').get(id);if(!o)fail(404,'ไม่พบออเดอร์');return o;}
function tracked(req,id){const t=req.headers['x-order-token'];if(typeof t!=='string'||!(/^[a-f0-9]{48}$/).test(t))fail(404,'ไม่พบออเดอร์');const o=order(id);if(hash(t)!==o.token)fail(404,'ไม่พบออเดอร์');return o;}
function binary(res,mime,bytes,attachment){res.writeHead(200,{'Content-Type':mime,'Content-Length':bytes.length,...(attachment?{'Content-Disposition':attachment}:{})});res.end(bytes);}
const asset=id=>db.prepare('SELECT mime,bytes FROM assets WHERE id=?').get(id);
const routes={'/':'index.html','/owner':'owner.html','/track':'track.html','/app.js':'app.js','/owner.js':'owner.js','/track.js':'track.js','/ui.js':'ui.js','/ui.css':'ui.css'};
const server=http.createServer(async(req,res)=>{
 res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Frame-Options','DENY');res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
 try{
 const p=new URL(req.url,'http://localhost').pathname,m=req.method;
 if(m==='GET'&&Object.hasOwn(routes,p)){const f=routes[p];return binary(res,f.endsWith('.html')?'text/html; charset=utf-8':f.endsWith('.css')?'text/css; charset=utf-8':'text/javascript; charset=utf-8',fs.readFileSync(path.join(__dirname,'public',f)));}
 if(m==='GET'&&p==='/health')return json(res,{ok:true});
 if(m==='GET'&&p==='/api/shop')return json(res,{line:get('line'),lineQR:!!get('lineQR')});
 if(m==='GET'&&p==='/api/line-qr'){const a=asset(get('lineQR'));if(!a)fail(404,'ยังไม่ได้ตั้งค่า');return binary(res,a.mime,a.bytes);}
 if(m==='POST'&&p==='/api/login'){
   limit('login:'+req.socket.remoteAddress,12,15*60000);const b=await body(req,4000);
   if(typeof b.password!=='string'||!crypto.timingSafeEqual(Buffer.from(hash(b.password)),Buffer.from(hash(secret))))fail(401,'รหัสผ่านไม่ถูกต้อง');
   sessions.delete(cookie(req));const t=rand(32);sessions.set(t,Date.now()+8*H);setCookie(res,t,8*3600);return json(res,{ok:true});
 }
 if(m==='POST'&&p==='/api/orders'){
   limit('orders:'+req.socket.remoteAddress,30,H);const b=await body(req,12*1024*1024);
   if(!Array.isArray(b.items)||!b.items.length||b.items.length>30)fail(400,'เลือกบริการ 1 ถึง 30 รายการ');
   const items=b.items.map(x=>{if(!x||!Number.isInteger(x.service)||!rates[x.service]||typeof x.option!=='string'||!Object.hasOwn(rates[x.service],x.option)||!Number.isInteger(x.qty)||x.qty<1||x.qty>100000)fail(400,'รายการหรือจำนวนไม่ถูกต้อง');return {service:x.service,label:labels[x.service],option:x.option,qty:x.qty,note:String(x.note||'').slice(0,250),amount:rates[x.service][x.option]*x.qty};});
   const f=b.file?upload(b.file,maxFile):null;if(items.some(x=>x.service===1)&&!f)fail(400,'กรุณาแนบไฟล์งานปริ้น');
   const id=rand(6),t=rand(24),payload={items,estimate:items.reduce((a,x)=>a+x.amount,0),fileName:f?.name||''};
   tx(()=>{db.prepare('INSERT INTO orders VALUES (?,?,?,?,?,?,?)').run(id,hash(t),JSON.stringify(payload),'pending',null,null,new Date().toISOString());if(f)db.prepare('INSERT INTO files VALUES (?,?,?,?)').run(id,f.name,f.type,f.b);});return json(res,{id,token:t},201);
 }
 const track=/^\/api\/track\/([a-f0-9]{12})(\/qr)?$/.exec(p);
 if(m==='GET'&&track){const o=tracked(req,track[1]);if(!track[2])return json(res,view(o));if(o.state!=='confirmed'||!o.qr)fail(404,'ยังไม่พร้อมชำระ');const a=asset(o.qr);return binary(res,a.mime,a.bytes);}
 if(p.startsWith('/api/owner/')){
   if(!owner(req))fail(401,'กรุณาเข้าสู่ระบบ');
   if(m==='POST'&&p==='/api/owner/logout'){await body(req);sessions.delete(cookie(req));setCookie(res,'',0);return json(res,{ok:true});}
   if(m==='GET'&&p==='/api/owner/settings')return json(res,{line:get('line'),lineQR:!!get('lineQR'),payQR:!!get('payQR')});
   if(m==='POST'&&p==='/api/owner/settings'){
     const b=await body(req,6*1024*1024),line=String(b.line||'').trim();
     if(line){let u;try{u=new URL(line);}catch{fail(400,'ลิงก์ LINE ไม่ถูกต้อง');}if(u.protocol!=='https:'||!['line.me','lin.ee'].includes(u.hostname)||u.username||u.password||u.port)fail(400,'ใช้ลิงก์ https ของ LINE ร้าน');}
     const uploads=['lineQR','payQR'].filter(k=>b[k]).map(k=>[k,upload(b[k],2*1024*1024,true)]);
     tx(()=>{put('line',line);for(const [k,f] of uploads){const id=hash(f.b);db.prepare('INSERT OR IGNORE INTO assets VALUES (?,?,?)').run(id,f.type,f.b);put(k,id);}});return json(res,{ok:true});
   }
   if(m==='GET'&&p==='/api/owner/orders'){const raw=new URL(req.url,'http://localhost').searchParams.get('page')||'1';const page=Math.max(1,Math.min(100000,Number(raw)||1));if(!Number.isInteger(page))fail(400,'เลขหน้าไม่ถูกต้อง');return json(res,{orders:db.prepare('SELECT * FROM orders ORDER BY created DESC,id DESC LIMIT 26 OFFSET ?').all((page-1)*25).map(view)});}
   const match=/^\/api\/owner\/orders\/([a-f0-9]{12})\/(file|confirm|paid)$/.exec(p);
   if(match){const [,id,action]=match;
     if(m==='GET'&&action==='file'){const f=db.prepare('SELECT * FROM files WHERE id=?').get(id);if(!f)fail(404,'ไม่พบไฟล์');const ext={'application/pdf':'pdf','image/png':'png','image/jpeg':'jpg'}[f.mime];return binary(res,'application/octet-stream',f.bytes,`attachment; filename="${id}.${ext}"`);}
     if(m==='POST'&&action!=='file'){const b=await body(req);const o=order(id);if(action==='confirm'){
       if(o.state!=='pending')fail(409,'ออเดอร์นี้ยืนยันไปแล้ว');const qr=get('payQR');if(!qr)fail(409,'ตั้งค่า QR รับเงินของร้านก่อนยืนยัน');if(!Number.isSafeInteger(b.cents)||b.cents<1||b.cents>1000000000)fail(400,'ยอดไม่ถูกต้อง');db.prepare("UPDATE orders SET state='confirmed',cents=?,qr=? WHERE id=?").run(b.cents,qr,id);
     }else{if(o.state!=='confirmed')fail(409,'ต้องยืนยันยอดก่อน');db.prepare("UPDATE orders SET state='paid' WHERE id=?").run(id);}return json(res,{ok:true});}
   }
 }
 fail(404,'ไม่พบหน้านี้');
 }catch(e){if(res.headersSent){res.end();return;}const code=Number.isInteger(e.code)?e.code:500;if(code===500)console.error('Request failed:',e.code||e.name);json(res,{error:code===500?'ระบบขัดข้อง กรุณาลองใหม่':e.message},code);}
});
server.requestTimeout=60000;server.listen(Number(process.env.PORT)||3000,prod?'0.0.0.0':'127.0.0.1');
