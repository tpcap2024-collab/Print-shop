'use strict';
// Print shop API for Render. Forwards orders to Google Apps Script (create_order).
// Env: APPS_SCRIPT_EXEC_URL, TEST_API_TOKEN, ALLOWED_ORIGIN (Static Site URL), ENABLE_TEST_PAGE=1 (optional)
const http = require('node:http');
const { randomUUID } = require('node:crypto');

const MAX_BODY = 11 * 1024 * 1024; // ~8 MB file after base64 + items
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const KNOWN = ['invalid_payload', 'invalid_a4_item', 'print_file_required', 'invalid_file',
  'busy_retry_same_request_id', 'orders_storage_not_configured', 'save_failed_retry_same_request_id'];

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
      ...(typeof x?.note === 'string' && x.note.trim() ? { note: x.note.trim().slice(0, 250) } : {}) }));
    const file = b.file && typeof b.file.data === 'string' ? { data: b.file.data } : undefined;
    try {
      const r = await callAppsScript({ APPS_SCRIPT_EXEC_URL: url }, send, { token, action: 'create_order', requestId, items, ...(file ? { file } : {}) });
      if (r && r.ok === true) return json(201, { ok: true, orderId: r.orderId, estimateThb: r.estimateThb, requestId });
      const err = KNOWN.includes(r?.error) ? r.error : 'order_failed';
      return json(err.startsWith('busy') || err.startsWith('save_failed') ? 503 : 400, { ok: false, error: err, requestId });
    } catch (e) {
      console.error('Apps Script call failed:', e.name === 'TimeoutError' ? 'timeout' : e.message);
      return json(502, { ok: false, error: 'storage_unavailable_retry', requestId });
    }
  });
}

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
