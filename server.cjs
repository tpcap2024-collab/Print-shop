'use strict';
// Print shop API for Render. Forwards orders to Google Apps Script (create_order).
// Env: APPS_SCRIPT_EXEC_URL, TEST_API_TOKEN, ALLOWED_ORIGIN (Static Site URL), ENABLE_TEST_PAGE=1 (optional)
const http = require('node:http');
const { randomUUID, randomBytes, createHash, timingSafeEqual } = require('node:crypto');
const fs = require('node:fs');
const nodePath = require('node:path');

const MAX_BODY = 28 * 1024 * 1024; // up to 20 MB of files (base64) + items
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const KNOWN = ['invalid_payload', 'invalid_a4_item', 'print_file_required', 'invalid_file',
  'busy_retry_same_request_id', 'orders_storage_not_configured', 'save_failed_retry_same_request_id', 'invalid_customer'];

async function callAppsScript(env, send, payload) {
  const signal = AbortSignal.timeout(60000);
  let r = await send(env.APPS_SCRIPT_EXEC_URL, { method: 'POST', redirect: 'manual', signal,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  if ([301, 302, 303].includes(r.status)) {
    const next = new URL(r.headers.get('location') || '');
    if (next.origin !== 'https://script.googleusercontent.com') throw new Error('bad_redirect');
    r = await send(next.href, { method: 'GET', redirect: 'manual', signal });
  }
  if (!r.ok) throw new Error('apps_script_http_' + r.status);
  return r.json();
}

function createApp(env = process.env, send = fetch) {
  const url = (env.APPS_SCRIPT_EXEC_URL || '').trim();
  const token = (env.TEST_API_TOKEN || '').trim();
  if (!/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(url)) throw new Error('Set APPS_SCRIPT_EXEC_URL (/exec).');
  if (!/^[a-f0-9]{64}$/i.test(token)) throw new Error('Set TEST_API_TOKEN.');
  const origin = (env.ALLOWED_ORIGIN || '').trim().replace(/\/$/, '');
  const hits = new Map();
  const trackHits = new Map();
  const qrFile = ['pay-qr.png', 'pay-qr.jpg'].map(f => nodePath.join(__dirname, f)).find(f => fs.existsSync(f));
  const ownerPass = env.OWNER_PASSWORD || '';
  const sessions = new Map(), loginFails = new Map();
  const sid = req => (/(?:^|;\s*)owner=([a-f0-9]{64})/.exec(req.headers.cookie || '') || [])[1];
  const isOwner = req => { const t = sid(req), e = t && sessions.get(t); if (!e || e < Date.now()) { if (t) sessions.delete(t); return false; } return true; };
  const passOk = p => typeof p === 'string' && ownerPass.length >= 12 &&
    timingSafeEqual(createHash('sha256').update(p).digest(), createHash('sha256').update(ownerPass).digest());
  async function readJson(req, max) {
    let size = 0; const chunks = [];
    for await (const c of req) { size += c.length; if (size > max) throw new Error('too_large'); chunks.push(c); }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  function limited(ip) {
    const now = Date.now(), h = hits.get(ip) || { n: 0, end: now + 3600000 };
    if (h.end < now) { h.n = 0; h.end = now + 3600000; }
    h.n++; hits.set(ip, h);
    if (hits.size > 5000) for (const [k, v] of hits) if (v.end < now) hits.delete(k);
    return h.n > 20;
  }

  return http.createServer(async (req, res) => {
    const path = (req.url || '').split('?')[0];
    const json = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };
    if (origin && req.headers.origin === origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS' && path === '/api/orders') {
      res.setHeader('Access-Control-Allow-Methods', 'POST');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Max-Age', '600');
      res.writeHead(204); return res.end();
    }
    if (req.method === 'GET' && path === '/health') return json(200, { ok: true });
    if (req.method === 'GET' && path === '/test-order' && env.ENABLE_TEST_PAGE === '1') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(TEST_PAGE);
    }
    if (req.method === 'GET' && path === '/track') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
      return res.end(TRACK_PAGE);
    }
    if (req.method === 'GET' && path === '/pay-qr') {
      if (!qrFile) return json(404, { ok: false, error: 'qr_not_set' });
      res.writeHead(200, { 'Content-Type': qrFile.endsWith('.png') ? 'image/png' : 'image/jpeg', 'Cache-Control': 'public, max-age=300' });
      return fs.createReadStream(qrFile).pipe(res);
    }
    if (req.method === 'POST' && path === '/api/track') {
      const ip1 = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      const now = Date.now(), h = trackHits.get(ip1) || { n: 0, end: now + 3600000 };
      if (h.end < now) { h.n = 0; h.end = now + 3600000; }
      h.n++; trackHits.set(ip1, h);
      if (trackHits.size > 5000) for (const [k, v] of trackHits) if (v.end < now) trackHits.delete(k);
      if (h.n > 120) return json(429, { ok: false, error: 'too_many_requests' });
      let b; try { b = await readJson(req, 1000); } catch { return json(400, { ok: false, error: 'invalid_request' }); }
      const orderId = String(b && b.orderId || '').trim();
      if (!/^ORD-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(orderId)) return json(404, { ok: false, error: 'order_not_found' });
      try {
        const r = await callAppsScript({ APPS_SCRIPT_EXEC_URL: url }, send, { token, action: 'get_order', orderId });
        if (!r || r.ok !== true) return json(404, { ok: false, error: 'order_not_found' });
        return json(200, { ok: true, orderId: r.orderId, createdAt: r.createdAt, status: r.status, estimateThb: r.estimateThb,
          confirmedThb: r.confirmedThb, items: r.items, qr: r.status === 'confirmed' && !!qrFile });
      } catch (e) { console.error('Track call failed:', e.message); return json(502, { ok: false, error: 'storage_unavailable_retry' }); }
    }
    if (req.method === 'GET' && path === '/owner') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' });
      return res.end(OWNER_PAGE);
    }
    if (path.startsWith('/api/owner/')) {
      const ip0 = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      if (req.method !== 'POST' || req.headers['x-owner'] !== '1' || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) return json(403, { ok: false, error: 'forbidden' });
      let b; try { b = await readJson(req, 4000); } catch { return json(400, { ok: false, error: 'invalid_request' }); }
      if (path === '/api/owner/login') {
        const f = loginFails.get(ip0) || { n: 0, end: Date.now() + 900000 };
        if (f.end < Date.now()) { f.n = 0; f.end = Date.now() + 900000; }
        if (f.n >= 10) return json(429, { ok: false, error: 'too_many_attempts' });
        if (!passOk(b && b.password)) { f.n++; loginFails.set(ip0, f); return json(401, { ok: false, error: 'wrong_password' }); }
        loginFails.delete(ip0);
        const t = randomBytes(32).toString('hex'); sessions.set(t, Date.now() + 8 * 3600000);
        res.setHeader('Set-Cookie', 'owner=' + t + '; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=28800');
        return json(200, { ok: true });
      }
      if (!isOwner(req)) return json(401, { ok: false, error: 'login_required' });
      if (path === '/api/owner/logout') { sessions.delete(sid(req)); res.setHeader('Set-Cookie', 'owner=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0'); return json(200, { ok: true }); }
      const map = { '/api/owner/orders': 'list_orders', '/api/owner/confirm': 'confirm_order', '/api/owner/paid': 'mark_paid' };
      if (!map[path]) return json(404, { ok: false, error: 'not_found' });
      const payload = { token, action: map[path] };
      if (map[path] !== 'list_orders') payload.orderId = String(b && b.orderId || '');
      if (map[path] === 'confirm_order') payload.confirmedThb = Number(b && b.confirmedThb);
      try { const r = await callAppsScript({ APPS_SCRIPT_EXEC_URL: url }, send, payload); return json(r && r.ok ? 200 : 400, r || { ok: false, error: 'unexpected' }); }
      catch (e) { console.error('Owner call failed:', e.message); return json(502, { ok: false, error: 'storage_unavailable_retry' }); }
    }
    if (req.method !== 'POST' || path !== '/api/orders') return json(404, { ok: false, error: 'not_found' });

    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (limited(ip)) return json(429, { ok: false, error: 'too_many_requests' });
    if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) return json(415, { ok: false, error: 'json_required' });
    let size = 0; const chunks = [];
    try {
      for await (const c of req) { size += c.length; if (size > MAX_BODY) return json(413, { ok: false, error: 'file_too_large' }); chunks.push(c); }
    } catch { return json(400, { ok: false, error: 'invalid_request' }); }
    let b;
    try { b = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return json(400, { ok: false, error: 'invalid_json' }); }
    if (!b || !Array.isArray(b.items) || !b.items.length || b.items.length > 30) return json(400, { ok: false, error: 'invalid_payload' });
    const requestId = typeof b.requestId === 'string' && UUID.test(b.requestId) ? b.requestId.toLowerCase() : randomUUID();
    const items = b.items.map(x => ({ service: x?.service, size: 'A4', option: x?.option, qty: x?.qty,
      ...(x?.file && typeof x.file.data === 'string' ? { file: { data: x.file.data } } : {}),
      ...(x?.laminate !== undefined ? { laminate: x.laminate } : {}),
      ...(typeof x?.note === 'string' && x.note.trim() ? { note: x.note.trim().slice(0, 250) } : {}) }));
    const custName = typeof b.customer?.name === 'string' ? b.customer.name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 60) : '';
    const custPhone = typeof b.customer?.phone === 'string' ? b.customer.phone.replace(/[\s-]/g, '') : '';
    if (!custName || !/^0\d{8,9}$/.test(custPhone)) return json(400, { ok: false, error: 'invalid_customer' });
    const customer = { name: custName, phone: custPhone };
    const file = b.file && typeof b.file.data === 'string' ? { data: b.file.data } : undefined;
    try {
      const r = await callAppsScript({ APPS_SCRIPT_EXEC_URL: url }, send, { token, action: 'create_order', requestId, customer, items, ...(file ? { file } : {}) });
      if (r && r.ok === true) return json(201, { ok: true, orderId: r.orderId, estimateThb: r.estimateThb, requestId });
      const err = KNOWN.includes(r?.error) ? r.error : 'order_failed';
      return json(err.startsWith('busy') || err.startsWith('save_failed') ? 503 : 400, { ok: false, error: err, requestId });
    } catch (e) {
      console.error('Apps Script call failed:', e.name === 'TimeoutError' ? 'timeout' : e.message);
      return json(502, { ok: false, error: 'storage_unavailable_retry', requestId });
    }
  });
}

const TRACK_PAGE = `<!doctype html><html lang="th"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ติดตามออเดอร์</title>
<style>body{margin:0;background:#f7f8f2;color:#12332a;font:16px/1.55 system-ui,sans-serif}main{max-width:560px;margin:auto;padding:16px}
section,form{background:#fff;border:1px solid #c9ded3;border-radius:14px;padding:16px;margin:12px 0}h1{font-size:1.4rem}
button,.btn{font:inherit;font-weight:700;background:#00664c;color:#fff;border:0;border-radius:8px;min-height:44px;padding:8px 14px;cursor:pointer;display:inline-block;text-decoration:none}
input{font:inherit;width:100%;box-sizing:border-box;padding:8px;border:1px solid #789488;border-radius:8px;margin:4px 0 10px}
.badge{display:inline-block;padding:3px 12px;border-radius:20px;font-weight:700}.pending{background:#fff2cc}.confirmed{background:#dbeafe}.paid{background:#d1fae5}
.amount{font-size:1.6rem;font-weight:800;color:#00664c}.qr{display:block;width:min(100%,280px);margin:12px auto;border-radius:8px}ul{padding-left:20px}[hidden]{display:none!important}</style>
<main><h1>ติดตามออเดอร์</h1>
<form id="f"><label for="id">เลขออเดอร์</label><input id="id" placeholder="ORD-..." autocomplete="off" required><button>ดูสถานะ</button></form>
<p id="msg" role="status"></p><section id="box" hidden></section></main>
<script>
const $=id=>document.getElementById(id);const el=(t,x,c)=>{const e=document.createElement(t);if(x!=null)e.textContent=x;if(c)e.className=c;return e;};
const T={pending:['รอร้านตรวจไฟล์และยืนยันยอด','ยังไม่ต้องชำระเงิน ร้านจะยืนยันยอดให้ก่อน กลับมาดูหน้านี้อีกครั้งภายหลัง'],confirmed:['รอชำระเงิน','สแกน QR แล้วโอนตามยอดด้านล่าง ร้านจะตรวจยอดเงินเข้าแล้วเริ่มงาน'],paid:['ชำระแล้ว','ร้านได้รับเงินแล้ว ขอบคุณที่ใช้บริการ']};
async function show(id){$('msg').textContent='กำลังโหลด...';$('box').hidden=true;
try{const r=await fetch('/api/track',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({orderId:id})});const o=await r.json();
if(!o.ok){$('msg').textContent=o.error==='order_not_found'?'ไม่พบเลขออเดอร์นี้ ตรวจว่าคัดลอกมาครบ':'ระบบไม่ว่าง ลองใหม่อีกครั้ง';return;}
history.replaceState(null,'','#'+o.orderId);const b=$('box'),t=T[o.status]||[o.status,''];b.replaceChildren();
const h=el('h2');h.append(el('span',t[0],'badge '+o.status));b.append(h,el('p',t[1]),el('p','เลขออเดอร์ '+o.orderId));
const ul=el('ul');for(const i of o.items)ul.append(el('li',i.label+' A4 / '+i.option+' / '+i.qty+' = '+i.amount+' บาท'));b.append(ul);
if(o.confirmedThb!=null){b.append(el('p','ยอดที่ต้องชำระ'),el('p',o.confirmedThb.toLocaleString('th-TH',{minimumFractionDigits:2})+' บาท','amount'));}
else b.append(el('p','ยอดเบื้องต้น '+o.estimateThb+' บาท'));
if(o.status==='confirmed'){if(o.qr){const img=el('img');img.src='/pay-qr';img.alt='QR รับเงินของร้าน';img.className='qr';const a=el('a','บันทึกรูป QR','btn');a.href='/pay-qr';a.download='pay-qr';b.append(img,a,el('p','กรอกยอดเองในแอปธนาคารให้ตรงกับยอดด้านบน และตรวจชื่อผู้รับก่อนโอน'));}else b.append(el('p','ร้านยังไม่ได้ตั้งค่า QR กรุณาติดต่อร้านทาง LINE'));}
b.hidden=false;$('msg').textContent='';}catch{$('msg').textContent='เชื่อมต่อไม่ได้ ลองใหม่อีกครั้ง';}}
$('f').addEventListener('submit',e=>{e.preventDefault();show($('id').value.trim());});
const h=decodeURIComponent(location.hash.slice(1));if(h){$('id').value=h;show(h);}
</script></html>`;

const OWNER_PAGE = `<!doctype html><html lang="th"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>เจ้าของร้าน</title>
<style>body{margin:0;background:#f7f8f2;color:#12332a;font:16px/1.55 system-ui,sans-serif}main{max-width:720px;margin:auto;padding:16px}
h1{font-size:1.4rem}article,form.card{background:#fff;border:1px solid #c9ded3;border-radius:14px;padding:14px;margin:10px 0}
button{font:inherit;font-weight:700;background:#00664c;color:#fff;border:0;border-radius:8px;min-height:44px;padding:8px 14px;cursor:pointer}
button.light{background:#e8f4ee;color:#124c3b}button:disabled{opacity:.5}input{font:inherit;width:100%;box-sizing:border-box;padding:8px;border:1px solid #789488;border-radius:8px;margin:4px 0 10px}
.tabs{display:flex;gap:6px;flex-wrap:wrap;margin:10px 0}.tabs button[aria-pressed=true]{background:#083d32}.badge{display:inline-block;padding:2px 10px;border-radius:20px;font-size:.85rem;font-weight:700}
.pending{background:#fff2cc}.confirmed{background:#dbeafe}.paid{background:#d1fae5}ul{padding-left:20px}a{color:#00664c;font-weight:700}[hidden]{display:none!important}</style>
<main><h1>เมนูเจ้าของร้าน</h1><p id="msg" role="status"></p>
<form id="login" class="card" hidden><label for="pw">รหัสผ่านเจ้าของร้าน</label><input id="pw" type="password" autocomplete="current-password" required><button>เข้าสู่ระบบ</button></form>
<div id="dash" hidden><div class="tabs"><button type="button" data-f="pending" aria-pressed="true">รอยืนยัน</button><button type="button" data-f="confirmed" aria-pressed="false">รอชำระ</button><button type="button" data-f="paid" aria-pressed="false">ชำระแล้ว</button><button type="button" class="light" id="reload">โหลดใหม่</button><button type="button" class="light" id="out">ออกจากระบบ</button></div><div id="list"></div></div></main>
<script>
const $=id=>document.getElementById(id);let filter='pending',orders=[];
const T={pending:'รอยืนยัน',confirmed:'รอชำระ',paid:'ชำระแล้ว'};
const el=(t,x,c)=>{const e=document.createElement(t);if(x!=null)e.textContent=x;if(c)e.className=c;return e;};
async function api(p,b){const r=await fetch(p,{method:'POST',headers:{'Content-Type':'application/json','X-Owner':'1'},body:JSON.stringify(b||{})});let j={};try{j=await r.json();}catch{}if(r.status===401&&p!=='/api/owner/login'){showLogin();}if(!j.ok)throw Error(j.error||'error');return j;}
function showLogin(){$('dash').hidden=true;$('login').hidden=false;}
function draw(){const L=$('list');L.replaceChildren();const show=orders.filter(o=>o.status===filter);if(!show.length){L.append(el('p','ไม่มีรายการ'));return;}
for(const o of show){const a=el('article');const h=el('h3',o.orderId.slice(0,12)+'… ');h.append(el('span',T[o.status]||o.status,'badge '+o.status));a.append(h,el('p',new Date(o.createdAt).toLocaleString('th-TH',{timeZone:'Asia/Bangkok'})));
if(o.customerName||o.customerPhone){const c=el('p');c.append(el('strong',o.customerName||'-'));if(o.customerPhone){c.append(' · ');const t=el('a',o.customerPhone);t.href='tel:'+o.customerPhone.replace(/[^0-9]/g,'');c.append(t);}a.append(c);}
const ul=el('ul');for(const i of o.items){const li=el('li',i.label+' A4 / '+i.option+' / '+i.qty+' = '+i.amount+' บาท'+(i.note?' / '+i.note:''));if(i.fileId&&/^[A-Za-z0-9_-]+$/.test(i.fileId)){const f=el('a',' 📄 เปิดไฟล์');f.href='https://drive.google.com/file/d/'+i.fileId+'/view';f.target='_blank';f.rel='noopener noreferrer';li.append(f);}ul.append(li);}a.append(ul,el('p','ยอดเบื้องต้น '+o.estimateThb+' บาท'+(o.confirmedThb!=null?' · ยืนยัน '+o.confirmedThb+' บาท':'')));
if(o.fileUrl&&!o.items.some(i=>i.fileId)){const f=el('a','เปิดไฟล์งาน (Google Drive)');f.href=o.fileUrl;f.target='_blank';f.rel='noopener noreferrer';a.append(f);}
if(o.status==='pending'){const inp=el('input');inp.type='number';inp.min='0.01';inp.step='0.01';inp.value=o.estimateThb;inp.setAttribute('aria-label','ยอดที่ยืนยัน (บาท)');const b=el('button','ยืนยันยอด');b.type='button';
b.onclick=async()=>{const v=inp.valueAsNumber;if(!(v>0)){$('msg').textContent='ใส่ยอดให้ถูกต้อง';return;}if(!confirm('ยืนยันยอด '+v+' บาท?'))return;b.disabled=true;try{await api('/api/owner/confirm',{orderId:o.orderId,confirmedThb:v});$('msg').textContent='ยืนยันยอดแล้ว';await load();}catch(e){$('msg').textContent='ไม่สำเร็จ: '+e.message;b.disabled=false;}};
a.append(el('p','ยอดที่ยืนยัน (บาท)'),inp,b);}
if(o.status==='confirmed'){const b=el('button','ตรวจเงินเข้าแล้ว → ชำระแล้ว');b.type='button';b.onclick=async()=>{if(!confirm('ตรวจยอดเงินเข้าบัญชีแล้วใช่ไหม?'))return;b.disabled=true;try{await api('/api/owner/paid',{orderId:o.orderId});$('msg').textContent='บันทึกชำระแล้ว';await load();}catch(e){$('msg').textContent='ไม่สำเร็จ: '+e.message;b.disabled=false;}};a.append(b);}
L.append(a);}}
async function load(){$('msg').textContent='กำลังโหลด...';const j=await api('/api/owner/orders');orders=j.orders;$('login').hidden=true;$('dash').hidden=false;$('msg').textContent='';draw();}
$('login').onsubmit=async e=>{e.preventDefault();try{await api('/api/owner/login',{password:$('pw').value});$('pw').value='';await load();}catch(x){$('msg').textContent=x.message==='wrong_password'?'รหัสผ่านไม่ถูกต้อง':'เข้าสู่ระบบไม่สำเร็จ: '+x.message;}};
document.querySelectorAll('[data-f]').forEach(b=>b.onclick=()=>{filter=b.dataset.f;document.querySelectorAll('[data-f]').forEach(x=>x.setAttribute('aria-pressed',x===b));draw();});
$('reload').onclick=()=>load().catch(e=>$('msg').textContent=e.message);$('out').onclick=async()=>{try{await api('/api/owner/logout');}catch{}showLogin();};
load().catch(()=>showLogin());
</script></html>`;

const TEST_PAGE = `<!doctype html><html lang="th"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ทดสอบส่งออเดอร์</title><body style="font:16px system-ui;max-width:480px;margin:20px auto;padding:0 16px">
<h1>ทดสอบส่งออเดอร์</h1><p>ปริ้นสี A4 5 หน้า (40 บาท) + ไฟล์ PDF/JPG/PNG ไม่เกิน 8 MB</p>
<form id="f"><input id="file" type="file" accept=".pdf,.jpg,.jpeg,.png" required><br><br><button>ส่งออเดอร์ทดสอบ</button></form>
<p id="out" role="status"></p><script>
const rid=crypto.randomUUID();
document.getElementById('f').addEventListener('submit',async e=>{e.preventDefault();const out=document.getElementById('out'),f=document.getElementById('file').files[0];
if(!f)return;if(f.size>8*1024*1024){out.textContent='ไฟล์ใหญ่เกิน 8 MB';return;}out.textContent='กำลังส่ง...';
const data=await new Promise(r=>{const x=new FileReader();x.onload=()=>r(String(x.result).split(',')[1]);x.readAsDataURL(f);});
try{const r=await fetch('/api/orders',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({requestId:rid,items:[{service:1,option:'สี',qty:5,note:'ทดสอบระบบ ลบได้'}],file:{data}})});
const j=await r.json();out.textContent=j.ok?'สำเร็จ: '+j.orderId+' | '+j.estimateThb+' บาท':'ไม่สำเร็จ: '+j.error;}catch{out.textContent='เชื่อมต่อไม่ได้ ลองใหม่';}});
</script></body></html>`;

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  createApp().listen(port, '0.0.0.0', () => console.log('Print shop API listening on ' + port));
}
module.exports = { createApp };
