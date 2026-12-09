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
  'busy_retry_same_request_id', 'orders_storage_not_configured', 'save_failed_retry_same_request_id', 'invalid_customer', 'shop_closed'];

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
  const passOk = p => typeof p === 'string' && ownerPass.length >= 6 &&
    timingSafeEqual(createHash('sha256').update(p).digest(), createHash('sha256').update(ownerPass).digest());
  async function readJson(req, max) {
    let size = 0; const chunks = [];
    for await (const c of req) { size += c.length; if (size > max) throw new Error('too_large'); chunks.push(c); }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  let hoursCache = { at: 0, hours: null };
  async function getHours(force) {
    if (!force && Date.now() - hoursCache.at < 60000) return hoursCache.hours;
    const r = await callAppsScript({ APPS_SCRIPT_EXEC_URL: url }, send, { token, action: 'get_hours' });
    if (!r || r.ok !== true) throw new Error('hours_unavailable');
    hoursCache = { at: Date.now(), hours: r.hours || null };
    return hoursCache.hours;
  }
  function openNow(h, date = new Date()) {
    if (!h) return true;
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' }).formatToParts(date).map(x => [x.type, x.value]));
    const key = p.year + '-' + p.month + '-' + p.day, hm = p.hour + ':' + p.minute;
    if ((h.holidays || []).some(x => x.date === key)) return false;
    const w = h.week[['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday)];
    return !!(w && w.open && hm >= w.from && hm < w.to);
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
    if (req.method === 'GET' && (path === '/favicon.png' || path === '/favicon.ico')) {
      const icon = nodePath.join(__dirname, 'favicon.png');
      if (!fs.existsSync(icon)) return json(404, { ok: false, error: 'favicon_not_found' });
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
      return fs.createReadStream(icon).pipe(res);
    }
    if (req.method === 'GET' && path === '/health') return json(200, { ok: true });
    if (req.method === 'GET' && path === '/api/hours') {
      try { const h = await getHours(); return h ? json(200, { ok: true, ...h }) : json(200, { ok: false, error: 'hours_not_set' }); }
      catch (e) { console.error('Hours call failed:', e.message); return json(502, { ok: false, error: 'storage_unavailable_retry' }); }
    }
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
      let b; try { b = await readJson(req, 20000); } catch { return json(400, { ok: false, error: 'invalid_request' }); }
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
      if (path === '/api/owner/hours') {
        try { const h = await getHours(true); return json(200, { ok: true, hours: h }); }
        catch (e) { console.error('Hours call failed:', e.message); return json(502, { ok: false, error: 'storage_unavailable_retry' }); }
      }
      if (path === '/api/owner/hours/save') {
        try {
          const r = await callAppsScript({ APPS_SCRIPT_EXEC_URL: url }, send, { token, action: 'save_hours', hours: b && b.hours });
          if (r && r.ok) hoursCache = { at: Date.now(), hours: r.hours };
          return json(r && r.ok ? 200 : 400, r || { ok: false, error: 'unexpected' });
        } catch (e) { console.error('Hours save failed:', e.message); return json(502, { ok: false, error: 'storage_unavailable_retry' }); }
      }
      const map = { '/api/owner/orders': 'list_orders', '/api/owner/confirm': 'confirm_order', '/api/owner/paid': 'mark_paid', '/api/owner/start': 'start_work', '/api/owner/ready': 'finish_work', '/api/owner/handover': 'handover_order' };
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
    try { const h = await getHours(); if (h && !h.allowOffHours && !openNow(h)) return json(400, { ok: false, error: 'shop_closed' }); }
    catch (e) { console.error('Hours check skipped:', e.message); }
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

const TRACK_PAGE = `<!doctype html><html lang="th"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ติดตามออเดอร์</title><link rel="icon" type="image/png" href="/favicon.png">
<style>body{margin:0;background:#f7f8f2;color:#12332a;font:16px/1.55 system-ui,sans-serif}main{max-width:560px;margin:auto;padding:16px}
section,form{background:#fff;border:1px solid #c9ded3;border-radius:14px;padding:16px;margin:12px 0}h1{font-size:1.4rem}
button,.btn{font:inherit;font-weight:700;background:#00664c;color:#fff;border:0;border-radius:8px;min-height:44px;padding:8px 14px;cursor:pointer;display:inline-block;text-decoration:none}
input{font:inherit;width:100%;box-sizing:border-box;padding:8px;border:1px solid #789488;border-radius:8px;margin:4px 0 10px}
.badge{display:inline-block;padding:3px 12px;border-radius:20px;font-weight:700}.pending{background:#fff2cc}.confirmed{background:#dbeafe}.paid,.delivered{background:#d1fae5}.processing{background:#fff2cc}.ready{background:#d1fae5}
.amount{font-size:1.6rem;font-weight:800;color:#00664c}.qr{display:block;width:min(100%,280px);margin:12px auto;border-radius:8px}ul{padding-left:20px}.pickup{margin-top:16px;padding:14px;border-radius:12px;background:#e8f4ee;box-sizing:border-box}.pickup p{margin:0 0 12px;line-height:1.5}.pickup .btn{display:flex;align-items:center;justify-content:center;gap:6px;width:100%;min-height:48px;padding:10px 14px;box-sizing:border-box;text-align:center;line-height:1.4;border-radius:10px;white-space:normal}.qr-save{display:flex;align-items:center;justify-content:center;box-sizing:border-box;width:min(100%,280px);min-height:48px;margin:10px auto 16px;padding:10px 16px;text-align:center;line-height:1.4;border-radius:10px}.price-adjust{margin:12px 0;padding:12px 14px;border-radius:10px;background:#f2f7f4}.price-adjust p{margin:2px 0}.price-adjust.discount p:last-child{font-weight:700;color:#00664c}.price-adjust.extra p:last-child{font-weight:700;color:#8a5700}[hidden]{display:none!important}</style>
<main><h1>ติดตามออเดอร์</h1>
<form id="f"><label for="id">เลขออเดอร์</label><input id="id" placeholder="ORD-..." autocomplete="off" required><button>ดูสถานะ</button></form>
<p id="msg" role="status"></p><section id="box" hidden></section></main>
<script>
const $=id=>document.getElementById(id);const el=(t,x,c)=>{const e=document.createElement(t);if(x!=null)e.textContent=x;if(c)e.className=c;return e;};
const T={pending:['รอยืนยันออเดอร์','ร้านได้รับออเดอร์แล้ว กำลังตรวจไฟล์และรายละเอียด กรุณารอยืนยันยอดก่อนชำระเงิน'],confirmed:['รอชำระเงิน','ร้านตรวจสอบไฟล์และยืนยันราคาแล้ว กรุณาชำระเงินตามยอดด้านล่าง'],paid:['รอดำเนินการ','ร้านได้รับชำระเงินแล้ว ออเดอร์ของคุณอยู่ในคิวรอดำเนินการ'],processing:['กำลังดำเนินการ','ร้านกำลังพิมพ์หรือจัดเตรียมเอกสารของคุณ'],ready:['ออเดอร์พร้อมส่งมอบ','งานของคุณเสร็จเรียบร้อยแล้ว สามารถเดินทางมารับเอกสารที่ร้านได้'],delivered:['ส่งมอบเรียบร้อย','ส่งมอบเอกสารเรียบร้อยแล้ว ขอบคุณที่ใช้บริการร้านปริ้นดี']};
async function show(id){$('msg').textContent='กำลังโหลด...';$('box').hidden=true;
try{const r=await fetch('/api/track',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({orderId:id})});const o=await r.json();
if(!o.ok){$('msg').textContent=o.error==='order_not_found'?'ไม่พบเลขออเดอร์นี้ ตรวจว่าคัดลอกมาครบ':'ระบบไม่ว่าง ลองใหม่อีกครั้ง';return;}
history.replaceState(null,'','#'+o.orderId);const b=$('box'),t=T[o.status]||[o.status,''];b.replaceChildren();
const h=el('h2');h.append(el('span',t[0],'badge '+o.status));b.append(h,el('p',t[1]),el('p','เลขออเดอร์ '+o.orderId));
const ul=el('ul');for(const i of o.items)ul.append(el('li',i.label+' A4 / '+i.option+' / '+i.qty+(o.status==='pending'||o.status==='confirmed'?' = '+i.amount+' บาท':'')));b.append(ul);
if(o.status==='confirmed'&&o.confirmedThb!=null){
  const fmt=n=>Number(n).toLocaleString('th-TH',{minimumFractionDigits:2,maximumFractionDigits:2})+' บาท';
  const before=Number(o.estimateThb),after=Number(o.confirmedThb);
  if(Number.isFinite(before)&&Number.isFinite(after)&&before>0){
    if(after<before){const box=el('div');box.className='price-adjust discount';box.append(el('p','ยอดก่อนส่วนลด '+fmt(before)),el('p','ส่วนลด −'+fmt(before-after)));b.append(box);}
    else if(after>before){const box=el('div');box.className='price-adjust extra';box.append(el('p','ยอดเบื้องต้น '+fmt(before)),el('p','ยอดปรับเพิ่ม +'+fmt(after-before)));b.append(box);}
  }
  b.append(el('p','ยอดชำระสุทธิ'),el('p',fmt(after),'amount'));
}
else if(o.status==='pending')b.append(el('p','ยอดเบื้องต้น '+o.estimateThb+' บาท'));
if(o.status==='confirmed'){if(o.qr){const img=el('img');img.src='/pay-qr';img.alt='QR รับเงินของร้าน';img.className='qr';const a=el('a','บันทึกรูป QR','btn qr-save');a.href='/pay-qr';a.download='pay-qr';b.append(img,a,el('p','กรอกยอดเองในแอปธนาคารให้ตรงกับยอดด้านบน และตรวจชื่อผู้รับก่อนโอน'));}else b.append(el('p','ร้านยังไม่ได้ตั้งค่า QR กรุณาติดต่อร้านทาง LINE'));}
if(o.status==='ready'){const loc=el('div');loc.className='pickup';loc.append(el('p','📍 ทางเข้าอยู่ที่ร้านก๋วยเตี๋ยว'));const a=el('a','📍 นำทางมารับเอกสาร','btn');a.href='https://www.google.com/maps/dir/?api=1&destination=14.081568966432748,101.5827226143844';a.target='_blank';a.rel='noopener noreferrer';loc.append(a);b.append(loc);}
b.hidden=false;$('msg').textContent='';}catch{$('msg').textContent='เชื่อมต่อไม่ได้ ลองใหม่อีกครั้ง';}}
$('f').addEventListener('submit',e=>{e.preventDefault();show($('id').value.trim());});
const h=decodeURIComponent(location.hash.slice(1));if(h){$('id').value=h;show(h);}
</script></html>`;

const OWNER_PAGE = `<!doctype html><html lang="th"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>เจ้าของร้าน · ร้านปริ้นดี</title><link rel="icon" type="image/png" href="/favicon.png">
<style>
*{box-sizing:border-box}body{margin:0;background:#f4f6f3;color:#12332a;font:15px/1.5 system-ui,sans-serif}
button,input{font:inherit}button{font-weight:700;background:#00664c;color:#fff;border:0;border-radius:8px;min-height:38px;padding:6px 14px;cursor:pointer}
button.light{background:#e8f4ee;color:#124c3b}button:disabled{opacity:.5;cursor:default}a{color:#00664c;font-weight:700}
:focus-visible{outline:3px solid #a85800;outline-offset:2px}[hidden]{display:none!important}
.top{position:sticky;top:0;z-index:5;background:#083d32;color:#fff}.top-in{max-width:1400px;margin:auto;padding:10px 20px;display:flex;align-items:center;gap:16px}
.top h1{margin:0;font-size:1.15rem;white-space:nowrap}.top h1 small{font-weight:400;opacity:.75;margin-left:6px}
.tabs{display:flex;gap:4px;background:#ffffff1a;padding:4px;border-radius:10px}.tabs{flex-wrap:wrap}.tabs button{background:transparent;color:#d6ebe2;min-height:34px;padding:4px 14px}
.tabs button[aria-pressed=true]{background:#fff;color:#083d32}.tabs .n{display:inline-block;min-width:22px;margin-left:6px;padding:0 6px;border-radius:20px;background:#ffdb85;color:#3d2b00;font-size:.8rem}
.tabs button[aria-pressed=true] .n{background:#00664c;color:#fff}
.search{flex:1;max-width:340px;margin-left:auto}.search input{width:100%;border:0;border-radius:8px;padding:8px 12px;min-height:38px}
.top .light{background:#ffffff1f;color:#fff}
main{max-width:1400px;margin:auto;padding:16px 20px 40px}
.stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-bottom:16px}
.stat{background:#fff;border:1px solid #dde8e2;border-radius:12px;padding:12px 16px}.stat small{color:#5a7268}.stat b{display:block;font-size:1.5rem;line-height:1.2}
#msg{min-height:1.4em;margin:0 0 8px;color:#7a4d00}
.wrap{background:#fff;border:1px solid #dde8e2;border-radius:12px;overflow:auto}
table{width:100%;border-collapse:collapse;min-width:980px}th,td{padding:10px 12px;text-align:left;vertical-align:top;border-bottom:1px solid #edf2ef}
th{position:sticky;top:0;background:#f7faf8;font-size:.82rem;color:#5a7268;font-weight:700;white-space:nowrap}
tbody tr:hover{background:#fafcfb}.num{text-align:right;white-space:nowrap}
.oid{font-family:ui-monospace,Consolas,monospace;font-size:.82rem;background:#eef5f1;color:#12332a;min-height:28px;padding:2px 8px;font-weight:600}
.when{white-space:nowrap;color:#5a7268;font-size:.88rem}.cust b{display:block}.items{margin:0;padding:0;list-style:none}.items li{padding:1px 0}.items small{color:#5a7268}
.files{display:flex;gap:4px;flex-wrap:wrap}.files a{display:inline-flex;align-items:center;justify-content:center;min-width:34px;height:30px;padding:0 8px;border-radius:6px;background:#eef5f1;text-decoration:none;font-size:.85rem}
.est{color:#5a7268;font-size:.82rem;display:block}.amt{font-weight:800;font-size:1.05rem}
.act{display:flex;gap:6px;align-items:center;justify-content:flex-end;white-space:nowrap}.act input{width:96px;padding:6px 8px;border:1px solid #9bb3a8;border-radius:8px;text-align:right}
.badge{display:inline-block;padding:2px 10px;border-radius:20px;font-size:.8rem;font-weight:700}.pending{background:#fff2cc}.confirmed{background:#dbeafe}.paid,.delivered{background:#d1fae5}.processing{background:#fff2cc}.ready{background:#d1fae5}
.empty{padding:40px;text-align:center;color:#5a7268}
.login{max-width:360px;margin:12vh auto;background:#fff;border:1px solid #dde8e2;border-radius:14px;padding:24px}.login input{width:100%;padding:10px;border:1px solid #9bb3a8;border-radius:8px;margin:6px 0 12px}.login button{width:100%;min-height:44px}

.owner-nav{display:flex;gap:6px;background:#ffffff16;padding:4px;border-radius:10px;flex-shrink:0}
.owner-nav button{background:transparent;color:#dceee6;min-height:38px;padding:6px 12px;white-space:nowrap}
.owner-nav button[aria-current=page]{background:#fff;color:#083d32}
.owner-nav #navPending{display:inline-block;background:#ffdb85;color:#3d2b00;border-radius:20px;padding:0 7px;margin-left:4px;font-size:.8rem}
@media(max-width:900px){.owner-nav{order:2;flex-basis:100%;width:100%}.owner-nav button{flex:1;min-width:0;font-size:.92rem}.top .tabs{order:4}.top .search{order:5}}

.hp-grid{display:grid;grid-template-columns:minmax(0,1.2fr) minmax(0,1fr);gap:16px;align-items:start}
.hp-card{background:#fff;border:1px solid #dde8e2;border-radius:12px;padding:16px}.hp-card h2{margin:0 0 12px;font-size:1.1rem}
.hp-week{width:100%;border-collapse:collapse;min-width:0}.hp-week th,.hp-week td{padding:8px 6px;border-bottom:1px solid #edf2ef;position:static}
.hp-week input[type=time]{padding:6px 8px;border:1px solid #9bb3a8;border-radius:8px;width:100%;max-width:130px}.hp-week input[type=time]:disabled{opacity:.35}
.hp-week input[type=checkbox],.hp-sw input{width:20px;height:20px;accent-color:#00664c}
.hp-sw{display:flex;gap:8px;align-items:center;margin-top:14px;font-weight:700;flex-wrap:wrap}.hp-sw small{font-weight:400;color:#5a7268}
.dcal{background:#fff;color:#12332a;border:1px solid #dde8e2;border-radius:12px;padding:12px 10px 10px;max-width:340px;margin:0 auto 10px}
.dcal-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:6px}.dcal-head strong{font-size:1.05rem}
.dcal-head button{background:transparent;color:#00664c;min-height:32px;width:32px;padding:0;justify-content:center;font-size:1.3rem}.dcal-head button:disabled{opacity:.25}
.dcal-grid{display:grid;grid-template-columns:repeat(7,1fr);gap:2px;text-align:center}
.dcal-grid .dw{font-size:.78rem;color:#5a7268;padding:4px 0;letter-spacing:.5px}
.dcal-grid button{display:flex;min-width:0;width:100%;background:transparent;font-weight:800;min-height:46px;padding:2px 0;flex-direction:column;justify-content:center;align-items:center;gap:0;border-radius:12px;font-size:1rem;line-height:1.1}
.dcal-grid button small{font-size:.66rem;font-weight:700;line-height:1}
.dcal-grid button.open{color:#00875a}.dcal-grid button.shut{color:#d64545}
.dcal-grid button:hover{background:#f1f5f3}.dcal-grid button.out,.dcal-grid button.past{opacity:.35}
.dcal-grid button.hol{background:#fde2e2}
.dcal-grid button.tdy{background:#ffdb85;border-radius:50%;aspect-ratio:1;width:46px;margin:auto;box-shadow:0 0 0 2px #e0b23a}
.dcal-legend{display:flex;gap:4px 10px;flex-wrap:wrap;align-items:center;justify-content:center;font-size:.75rem;color:#5a7268;margin:8px 0 0}
.dcal-legend .lg{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:-6px}.lg.hol{background:#d64545}.lg.hol{background:#fde2e2;border:1px solid #d64545}.lg.tdy{background:#ffdb85}
.hp-note{width:100%;padding:8px 10px;border:1px solid #9bb3a8;border-radius:8px}
.hp-add{display:flex;gap:6px;flex-wrap:wrap}.hp-add input{padding:7px 8px;border:1px solid #9bb3a8;border-radius:8px}.hp-add input[type=date]{flex:0 0 160px}.hp-add #hpNote{flex:1;min-width:120px}
.hp-hol{list-style:none;margin:12px 0 0;padding:0}.hp-hol li{display:flex;align-items:center;gap:8px;padding:8px 0;border-top:1px solid #edf2ef}.hp-hol li span{flex:1}
.hp-hol li.past{opacity:.5}.hp-hol li button{min-height:32px;padding:2px 10px;background:#fde2e2;color:#991b1b}.hp-muted{color:#5a7268;margin:10px 0 0}
.hp-save{position:sticky;bottom:0;display:flex;gap:8px;justify-content:flex-end;align-items:center;background:#f4f6f3;padding:12px 0;margin-top:12px}.hp-save span{flex:1;color:#7a4d00}
.hp-save button{min-height:44px;padding:8px 22px}
@media(max-width:900px){.hp-grid{grid-template-columns:1fr}.hp-grid>*{min-width:0}.hp-week{table-layout:fixed}.hp-week th:nth-child(2),.hp-week td:nth-child(2){width:40px}.hp-week th:first-child,.hp-week td:first-child{width:74px;font-size:.88rem}.hp-week input[type=time]{min-width:0;padding:6px 2px;font-size:.85rem}.hp-week thead{display:table-header-group}.hp-week tr{display:table-row;border:0;padding:0;margin:0;background:none}.hp-week td{display:table-cell;padding:6px 4px}.hp-add input[type=date]{flex:1 1 140px}}
@media(max-width:900px){.top-in{flex-wrap:wrap;gap:8px;padding:10px 12px}.top h1{flex:1}.top h1 small{display:none}.search{order:5;max-width:none;flex-basis:100%}.tabs{order:4;flex-basis:100%}.tabs button{flex:1;padding:4px 6px}
main{padding:12px}.stats{gap:8px}.stat{padding:10px}.stat b{font-size:1.15rem}.wrap{background:none;border:0;overflow:visible}table{min-width:0}
thead{display:none}tbody tr{display:grid;grid-template-columns:1fr auto;background:#fff;border:1px solid #dde8e2;border-radius:12px;margin-bottom:10px;padding:6px 4px}
td{border:0;padding:4px 10px}td.c-items,td.c-act,td.c-cust{grid-column:1/-1}td.c-act .act{justify-content:stretch}td.c-act .act>*{flex:1}td.c-act input{width:auto}}

/* Owner page layout: separate navigation from order statuses */
.top-in{max-width:1400px;gap:12px}.top .owner-nav{margin-right:auto}
.order-controls{display:grid;grid-template-columns:minmax(0,1fr) 290px;gap:12px;align-items:center;margin-bottom:16px}
.status-strip{min-width:0}.order-controls .tabs{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;background:transparent;padding:0}
.order-controls .tabs button{display:flex;justify-content:center;align-items:center;gap:6px;white-space:normal;text-align:center;min-height:52px;padding:8px 10px;border:1px solid #d9e6df;background:#fff;color:#12332a;border-radius:12px;font-weight:700}
.order-controls .tabs button[aria-pressed=true]{background:#e8f4ee;border-color:#00664c;box-shadow:inset 0 0 0 1px #00664c}
.order-controls .tabs .n{margin-left:0;flex-shrink:0}
.order-controls .search{display:block;max-width:none;margin:0;flex-basis:auto;order:initial}.order-controls .search input{border:1px solid #c9ded3;background:#fff;min-height:48px}
@media(max-width:900px){.order-controls{display:block}.status-strip{overflow-x:auto;scrollbar-width:thin;margin-bottom:12px}.order-controls .tabs{display:flex;flex-wrap:nowrap;width:max-content;gap:8px}.order-controls .tabs button{flex:none;min-width:150px;max-width:200px}.order-controls .search{width:100%}}

@media(min-width:901px){.order-controls{grid-template-columns:minmax(0,1fr) 270px}.order-controls .tabs{grid-template-columns:repeat(6,minmax(0,1fr));gap:6px}.order-controls .tabs button{font-size:.86rem;min-height:46px;padding:6px 4px;gap:4px}.order-controls .tabs .n{min-width:20px;padding:0 4px}}
</style>
<header class="top" id="top" hidden><div class="top-in"><h1>ร้านปริ้นดี<small>เจ้าของร้าน</small></h1>
<nav class="owner-nav" aria-label="เมนูเจ้าของร้าน"><button type="button" id="ordersBtn" aria-current="page">📦 จัดการออเดอร์ <span id="navPending">0</span></button><button type="button" id="calBtn" aria-current="false">📅 จัดการปฏิทิน</button></nav>

<button type="button" class="light" id="reload">โหลดใหม่</button><button type="button" class="light" id="out">ออก</button></div></header>
<form id="login" class="login" hidden><h1 style="margin-top:0;font-size:1.3rem">ร้านปริ้นดี · เจ้าของร้าน</h1><label for="pw">รหัสผ่าน</label><input id="pw" type="password" autocomplete="current-password" required><button>เข้าสู่ระบบ</button><p id="lmsg" role="status"></p></form>
<main id="dash" hidden>
<div id="orderControls" class="order-controls"><div class="status-strip"><div class="tabs" role="group" aria-label="สถานะ"><button type="button" data-f="pending" aria-pressed="true">รอยืนยัน<span class="n" id="n-pending">0</span></button><button type="button" data-f="confirmed" aria-pressed="false">รอจ่าย<span class="n" id="n-confirmed">0</span></button><button type="button" data-f="paid" aria-pressed="false">รอทำ<span class="n" id="n-paid">0</span></button><button type="button" data-f="processing" aria-pressed="false">กำลังทำ<span class="n" id="n-processing">0</span></button><button type="button" data-f="ready" aria-pressed="false">พร้อมรับ<span class="n" id="n-ready">0</span></button><button type="button" data-f="delivered" aria-pressed="false">ส่งมอบแล้ว<span class="n" id="n-delivered">0</span></button></div></div><div class="order-search"><div class="search"><input id="q" type="search" placeholder="ค้นหา เลขออเดอร์ / ชื่อ / เบอร์" aria-label="ค้นหา"></div></div></div>
<div class="stats"><div class="stat"><small>รอยืนยัน</small><b id="s1">0</b></div><div class="stat"><small>ค้างชำระ</small><b id="s2">0 บาท</b></div><div class="stat"><small>ยอดขายสะสม</small><b id="s3">0 บาท</b></div></div>
<p id="msg" role="status" aria-live="polite"></p>
<div class="wrap"><table><thead><tr><th>เลขออเดอร์</th><th>เวลาสั่ง</th><th>ลูกค้า</th><th>รายการ</th><th>ไฟล์</th><th class="num">ยอด</th><th class="num" id="actHead">ยืนยันยอด</th></tr></thead><tbody id="rows"></tbody></table><div id="empty" class="empty" hidden>ไม่มีรายการ</div></div>
<section id="hoursPanel" class="hp" hidden>
<div class="hp-grid">
<div class="hp-card"><h2>เวลาประจำสัปดาห์</h2><table class="hp-week"><thead><tr><th>วัน</th><th>เปิด</th><th>เวลาเปิด</th><th>เวลาปิด</th></tr></thead><tbody id="hpWeek"></tbody></table>
<label class="hp-sw"><input type="checkbox" id="hpOff"> รับออเดอร์ตอนร้านปิด <small>(ลูกค้าส่งไว้ได้ ร้านตรวจเมื่อเปิด)</small></label></div>
<div class="hp-card"><h2>วันหยุดพิเศษ</h2><div class="dcal"><div class="dcal-head"><button type="button" id="dcPrev" aria-label="เดือนก่อน">‹</button><strong id="dcMonth" aria-live="polite"></strong><button type="button" id="dcNext" aria-label="เดือนถัดไป">›</button></div><div class="dcal-grid" id="dcGrid"></div><p class="dcal-legend"><span style="color:#00875a;font-weight:700">เปิด</span> · <span style="color:#d64545;font-weight:700">หยุด</span> · <span class="lg hol"></span>หยุดพิเศษ · <span class="lg tdy"></span>วันนี้</p></div></div>
</div>
<div class="hp-save"><span id="hpMsg" role="status" aria-live="polite"></span><button type="button" class="light" id="hpReset">ยกเลิกการแก้ไข</button><button type="button" id="hpSave">บันทึก</button></div>
</section>
</main>
<script>
const $=id=>document.getElementById(id);let filter='pending',orders=[];
const el=(t,x,c)=>{const e=document.createElement(t);if(x!=null)e.textContent=x;if(c)e.className=c;return e;};
const baht=n=>Number(n).toLocaleString('th-TH',{maximumFractionDigits:2})+' บาท';
const tz={timeZone:'Asia/Bangkok'};const dayKey=d=>new Date(d).toLocaleDateString('en-CA',tz);
async function api(p,b){const r=await fetch(p,{method:'POST',headers:{'Content-Type':'application/json','X-Owner':'1'},body:JSON.stringify(b||{})});let j={};try{j=await r.json();}catch{}if(r.status===401&&p!=='/api/owner/login'){showLogin();}if(!j.ok)throw Error(j.error||'error');return j;}
function showLogin(){$('dash').hidden=$('top').hidden=true;$('login').hidden=false;$('pw').focus();}
function stats(){const p=orders.filter(o=>o.status==='pending'),c=orders.filter(o=>o.status==='confirmed');
 $('navPending').textContent=p.length;$('n-pending').textContent=p.length;$('n-confirmed').textContent=c.length;for(const st of ['paid','processing','ready','delivered'])$('n-'+st).textContent=orders.filter(o=>o.status===st).length;$('s1').textContent=p.length+' ออเดอร์';
 $('s2').textContent=baht(c.reduce((a,o)=>a+(o.confirmedThb||0),0));
 $('s3').textContent=baht(orders.filter(o=>['paid','processing','ready','delivered'].includes(o.status)).reduce((a,o)=>a+(Number(o.confirmedThb)||0),0));}
async function act(btn,path,body,ok){btn.disabled=true;try{await api(path,body);$('msg').textContent=ok;await load(true);}catch(e){$('msg').textContent='ไม่สำเร็จ: '+e.message;btn.disabled=false;}}
function draw(){const q=$('q').value.trim().toLowerCase();const tb=$('rows');tb.replaceChildren();
 $('actHead').textContent={pending:'ยืนยันยอด',confirmed:'รับเงิน',paid:'เริ่มงาน',processing:'งานเสร็จ',ready:'ส่งมอบ',delivered:'สถานะ'}[filter];
 const list=orders.filter(o=>o.status===filter&&(!q||[o.orderId,o.customerName,o.customerPhone].some(v=>String(v||'').toLowerCase().includes(q))));
 $('empty').hidden=list.length>0;
 for(const o of list){const tr=el('tr');
  const c1=el('td');const id=el('button',o.orderId.slice(4,12),'oid');id.type='button';id.title='คัดลอก '+o.orderId;id.onclick=async()=>{try{await navigator.clipboard.writeText(o.orderId);$('msg').textContent='คัดลอก '+o.orderId+' แล้ว';}catch{$('msg').textContent=o.orderId;}};c1.append(id);
  const c2=el('td',new Date(o.createdAt).toLocaleString('th-TH',{...tz,day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}),'when');
  const c3=el('td','','cust c-cust');c3.append(el('b',o.customerName||'-'));if(o.customerPhone){const t=el('a',o.customerPhone);t.href='tel:'+o.customerPhone.replace(/[^0-9]/g,'');c3.append(t);}
  const c4=el('td','','c-items');const ul=el('ul','','items');o.items.forEach((i,k)=>{const li=el('li');li.append((o.items.length>1?(k+1)+'. ':'')+i.label+' ',el('small',i.option+' × '+i.qty+' = '+i.amount+' บาท'+(i.note?' · '+i.note:'')));ul.append(li);});c4.append(ul);
  const c5=el('td');const fs=el('div','','files');o.items.forEach((i,k)=>{if(i.fileId&&/^[A-Za-z0-9_-]+$/.test(i.fileId)){const a=el('a','📄'+(o.items.length>1?k+1:''));a.href='https://drive.google.com/file/d/'+i.fileId+'/view';a.target='_blank';a.rel='noopener noreferrer';a.title='เปิดไฟล์รายการ '+(k+1);fs.append(a);}});
  if(!fs.children.length&&o.fileUrl){const a=el('a','📄');a.href=o.fileUrl;a.target='_blank';a.rel='noopener noreferrer';a.title='เปิดไฟล์';fs.append(a);}c5.append(fs.children.length?fs:el('span','-'));
  const c6=el('td','','num');if(o.confirmedThb!=null){c6.append(el('span',baht(o.confirmedThb),'amt'));if(o.confirmedThb!==o.estimateThb)c6.append(el('span','เดิม '+baht(o.estimateThb),'est'));}else c6.append(el('span',baht(o.estimateThb),'amt'),el('span','ยอดเบื้องต้น','est'));
  const c7=el('td','','num c-act');const box=el('div','','act');
  if(o.status==='pending'){const inp=el('input');inp.type='number';inp.min='0.01';inp.step='0.01';inp.value=o.estimateThb;inp.setAttribute('aria-label','ยอดที่ยืนยัน '+o.orderId);const b=el('button','ยืนยัน');b.type='button';
   b.onclick=()=>{const v=inp.valueAsNumber;if(!(v>0)){$('msg').textContent='ใส่ยอดให้ถูกต้อง';inp.focus();return;}if(!confirm('ยืนยันยอด '+baht(v)+' ของ '+(o.customerName||o.orderId.slice(0,12))+'?'))return;act(b,'/api/owner/confirm',{orderId:o.orderId,confirmedThb:v},'ยืนยันยอดแล้ว');};
   inp.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();b.click();}};box.append(inp,b);}
  else if(o.status==='confirmed'){const b=el('button','✓ ชำระแล้ว');b.type='button';b.onclick=()=>{if(!confirm('ตรวจยอดเงินเข้าบัญชีแล้วใช่ไหม?'))return;act(b,'/api/owner/paid',{orderId:o.orderId},'บันทึกชำระแล้ว');};box.append(b);}
  else if(['paid','processing','ready'].includes(o.status)){
    const cfg={paid:['เริ่มดำเนินการ','/api/owner/start','เริ่มดำเนินการ'],processing:['ยืนยันว่างานเสร็จ','/api/owner/ready','งานเสร็จแล้ว'],ready:['ยืนยันส่งมอบ','/api/owner/handover','ส่งมอบแล้ว']}[o.status];
    const b=el('button',cfg[0]);b.type='button';b.onclick=()=>{if(!confirm(cfg[0]+' สำหรับ '+o.orderId+'?'))return;act(b,cfg[1],{orderId:o.orderId},cfg[2]);};box.append(b);
  }else box.append(el('span','ส่งมอบแล้ว','badge delivered'));
  c7.append(box);tr.append(c1,c2,c3,c4,c5,c6,c7);tb.append(tr);}}
async function load(keep){if(!keep)$('msg').textContent='กำลังโหลด...';const j=await api('/api/owner/orders');orders=j.orders;$('login').hidden=true;$('dash').hidden=$('top').hidden=false;if(!keep)showHours(false);if(!keep)$('msg').textContent='';stats();draw();}
$('login').onsubmit=async e=>{e.preventDefault();try{await api('/api/owner/login',{password:$('pw').value});$('pw').value='';$('lmsg').textContent='';await load();}catch(x){$('lmsg').textContent=x.message==='wrong_password'?'รหัสผ่านไม่ถูกต้อง':'เข้าสู่ระบบไม่สำเร็จ: '+x.message;}};
document.querySelectorAll('[data-f]').forEach(b=>b.onclick=()=>{filter=b.dataset.f;document.querySelectorAll('[data-f]').forEach(x=>x.setAttribute('aria-pressed',String(x===b)));draw();});
$('q').addEventListener('input',draw);
$('reload').onclick=()=>load().catch(e=>$('msg').textContent=e.message);$('out').onclick=async()=>{try{await api('/api/owner/logout');}catch{}showLogin();};
/* ---------- Shop calendar ---------- */
const HP_DAYS=[[1,'จันทร์'],[2,'อังคาร'],[3,'พุธ'],[4,'พฤหัสบดี'],[5,'ศุกร์'],[6,'เสาร์'],[0,'อาทิตย์']];
let hp=null,hpSaved='';
const hpDefault=()=>({week:[0,1,2,3,4,5,6].map(i=>i===0?{open:false,from:'09:00',to:'17:00'}:{open:true,from:i===6?'09:00':'08:30',to:i===6?'16:00':'18:00'}),holidays:[],allowOffHours:true});
const hpDirty=()=>hp&&JSON.stringify(hp)!==hpSaved;
function hpDraw(){const tb=$('hpWeek');tb.replaceChildren();
 HP_DAYS.forEach(([i,name])=>{const w=hp.week[i],tr=el('tr');const cb=el('input');cb.type='checkbox';cb.checked=w.open;cb.setAttribute('aria-label','เปิดวัน'+name);
  const f=el('input'),t=el('input');f.type=t.type='time';f.value=w.from;t.value=w.to;f.disabled=t.disabled=!w.open;f.setAttribute('aria-label','เวลาเปิดวัน'+name);t.setAttribute('aria-label','เวลาปิดวัน'+name);
  cb.onchange=()=>{w.open=cb.checked;f.disabled=t.disabled=!w.open;hpMark();dcDraw();};f.onchange=()=>{w.from=f.value;hpMark();};t.onchange=()=>{w.to=t.value;hpMark();};
  const c=[el('td',name),el('td'),el('td'),el('td')];c[1].append(cb);c[2].append(f);c[3].append(t);tr.append(...c);tb.append(tr);});
 $('hpOff').checked=hp.allowOffHours;
 dcDraw();}
function hpMark(){$('hpMsg').textContent=hpDirty()?'มีการแก้ไขที่ยังไม่บันทึก':'';}
function hpCheck(){for(const [i,name] of HP_DAYS){const w=hp.week[i];if(w.open&&!(w.from&&w.to&&w.from<w.to))return 'เวลาวัน'+name+' ไม่ถูกต้อง (เวลาปิดต้องหลังเวลาเปิด)';}return '';}
async function hpLoad(){$('hpMsg').textContent='กำลังโหลด...';try{const j=await api('/api/owner/hours');hp=j.hours||hpDefault();if(!j.hours)$('hpMsg').textContent='ยังไม่เคยตั้งค่า ใช้ค่าเริ่มต้น ตรวจแล้วกดบันทึก';else $('hpMsg').textContent='';}
 catch(e){if(e.message==='login_required')return;hp=hpDefault();$('hpMsg').textContent='โหลดไม่สำเร็จ: '+e.message;}
 hpSaved=JSON.stringify(hp);if(!$('hpMsg').textContent.startsWith('ยังไม่'))hpSaved=JSON.stringify(hp);hpDraw();}
function showHours(on){
  $('ordersBtn').setAttribute('aria-current',on?'false':'page');
  $('calBtn').setAttribute('aria-current',on?'page':'false');
  $('hoursPanel').hidden=!on;
  document.querySelectorAll('#dash>.stats,#dash>.wrap,#orderControls').forEach(x=>x.hidden=on);
  if(on&&!hp)hpLoad();
}
function navigateOwner(on){
  if(!on&&hpDirty()&&!confirm('ยังไม่ได้บันทึก ออกจากหน้านี้เลยไหม?'))return;
  if(!on&&hpDirty()){hp=JSON.parse(hpSaved);hpDraw();}
  showHours(on);
}
$('ordersBtn').onclick=()=>navigateOwner(false);
$('calBtn').onclick=()=>navigateOwner(true);
$('hpOff').onchange=()=>{hp.allowOffHours=$('hpOff').checked;hpMark();};

/* month calendar for holidays (same style as storefront) */
const DCW=['SU','MO','TU','WE','TH','FR','SA'];let dcY,dcM;
function dcDraw(){if(!hp)return;const G=$('dcGrid');G.replaceChildren();DCW.forEach(x=>G.append(el('div',x,'dw')));
 $('dcMonth').textContent=new Date(Date.UTC(dcY,dcM,1)).toLocaleDateString('th-TH',{month:'long',year:'numeric',timeZone:'UTC'});
 const today=dayKey(Date.now()),first=new Date(Date.UTC(dcY,dcM,1)).getUTCDay(),start=Date.UTC(dcY,dcM,1-first);
 const cells=Math.ceil((first+new Date(Date.UTC(dcY,dcM+1,0)).getUTCDate())/7)*7;
 for(let i=0;i<cells;i++){const dt=new Date(start+i*864e5),key=dt.toISOString().slice(0,10),d=dt.getUTCDate(),out=dt.getUTCMonth()!==dcM;
  const h=hp.holidays.find(x=>x.date===key),w=hp.week[dt.getUTCDay()],isOpen=w.open&&!h;const b=el('button',String(d));b.type='button';b.append(el('small',isOpen?'เปิด':'หยุด'));
  const cls=[isOpen?'open':'shut'];if(out)cls.push('out');if(key<today)cls.push('past');if(key===today)cls.push('tdy');if(h)cls.push('hol');b.className=cls.join(' ');
  b.title=key+(h?' · หยุดพิเศษ'+(h.note?': '+h.note:''):!w.open?' · หยุดประจำสัปดาห์':' · เปิด '+w.from+'–'+w.to);b.setAttribute('aria-pressed',String(!!h));b.setAttribute('aria-label',b.title);
  if(key<today){b.disabled=true;}else b.onclick=()=>{if(h){hp.holidays=hp.holidays.filter(x=>x!==h);}else{if(hp.holidays.length>=100){$('hpMsg').textContent='เพิ่มได้สูงสุด 100 วัน';return;}hp.holidays.push({date:key,note:''});}
   if(out){dcY=dt.getUTCFullYear();dcM=dt.getUTCMonth();}hpDraw();hpMark();};
  G.append(b);}
 const n=new Date(),cur=n.getFullYear()*12+n.getMonth(),v=dcY*12+dcM;$('dcPrev').disabled=v<=cur;$('dcNext').disabled=v>=cur+23;}
{const n=new Date();dcY=n.getFullYear();dcM=n.getMonth();}
$('dcPrev').onclick=()=>{dcM--;if(dcM<0){dcM=11;dcY--;}dcDraw();};$('dcNext').onclick=()=>{dcM++;if(dcM>11){dcM=0;dcY++;}dcDraw();};
$('hpReset').onclick=()=>{if(!hpSaved)return;hp=JSON.parse(hpSaved);hpDraw();hpMark();};
$('hpSave').onclick=async()=>{const err=hpCheck();if(err){$('hpMsg').textContent=err;return;}const b=$('hpSave');b.disabled=true;$('hpMsg').textContent='กำลังบันทึก...';
 try{const today=dayKey(Date.now());const j=await api('/api/owner/hours/save',{hours:{...hp,holidays:hp.holidays.filter(h=>h.date>=today)}});hp=j.hours;hpSaved=JSON.stringify(hp);hpDraw();$('hpMsg').textContent='✓ บันทึกแล้ว หน้าร้านจะอัปเดตภายใน 1 นาที';}
 catch(e){$('hpMsg').textContent='บันทึกไม่สำเร็จ: '+e.message;}finally{b.disabled=false;}};
window.addEventListener('beforeunload',e=>{if(hpDirty()){e.preventDefault();e.returnValue='';}});
load().catch(()=>showLogin());
</script></html>
`;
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
