'use strict';
const http = require('node:http');
const { createHash } = require('node:crypto');

// Standalone Render smoke test. Do not replace the live storefront with it.
// Env: APPS_SCRIPT_EXEC_URL, TEST_API_TOKEN, RUN_APPS_SCRIPT_TEST=1
// No browser route can trigger a write. One fixed test request per endpoint.

async function runAppsScriptTest(env, send = fetch) {
  const url = (env.APPS_SCRIPT_EXEC_URL || '').trim();
  const token = (env.TEST_API_TOKEN || '').trim();
  if (!/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(url)) {
    throw new Error('Set APPS_SCRIPT_EXEC_URL to the Google Web App /exec URL.');
  }
  if (!/^[a-f0-9]{64}$/i.test(token)) throw new Error('Set TEST_API_TOKEN from Script Properties.');

  const key = createHash('sha256').update('print-shop-render-a4-smoke-v1:' + url).digest('hex').slice(0, 32);
  const requestId = [key.slice(0, 8), key.slice(8, 12), key.slice(12, 16), key.slice(16, 20), key.slice(20)].join('-');
  const body = JSON.stringify({
    token, action: 'create_test_a4_order', requestId,
    items: [{ service: 1, size: 'A4', option: '\u0e2a\u0e35', qty: 5 },
      { service: 2, size: 'A4', option: '\u0e2b\u0e19\u0e32', qty: 2 }],
    file: { data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uQAAAAASUVORK5CYII=' }
  });
  const signal = AbortSignal.timeout(45000);
  let response;
  try {
    response = await send(url, { method: 'POST', redirect: 'manual', signal,
      headers: { 'Content-Type': 'application/json' }, body });
  } catch { throw new Error('Apps Script connection failed or timed out.'); }
  if ([301, 302, 303].includes(response.status)) {
    let next;
    try { next = new URL(response.headers.get('location') || ''); }
    catch { throw new Error('Invalid response redirect.'); }
    if (next.origin !== 'https://script.googleusercontent.com' || next.username || next.password) {
      throw new Error('Unexpected redirect. Check Web App access.');
    }
    try { response = await send(next.href, { method: 'GET', redirect: 'manual', signal }); }
    catch { throw new Error('Could not read the Apps Script response.'); }
  }
  if (!response.ok) throw new Error('Apps Script HTTP ' + response.status);
  let data;
  try { data = await response.json(); } catch { throw new Error('Expected JSON. Check Web App access and deployed version.'); }
  const known = ['invalid_request', 'invalid_json', 'not_configured', 'unauthorized', 'invalid_payload',
    'invalid_a4_item', 'print_file_required', 'invalid_test_file', 'busy_retry_same_request_id',
    'missing_test_sheet', 'test_headers_mismatch', 'invalid_test_folder', 'save_failed_retry_same_request_id'];
  if (data?.ok !== true) throw new Error(known.includes(data?.error) ? data.error : 'Unexpected Apps Script response.');
  if (data.orderId !== 'TEST-A4-' + requestId || data.estimateThb !== 70 || typeof data.duplicate !== 'boolean') {
    throw new Error('Unexpected order ID or estimate.');
  }
  return (data.duplicate ? 'ALREADY EXISTS' : 'PASS') + ': ' + data.orderId + ' | 70 THB';
}

function start() {
  let state = process.env.RUN_APPS_SCRIPT_TEST === '1' ? 'pending' : 'disabled';
  const port = Number(process.env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT.');
  const server = http.createServer((req, res) => {
    const path = (req.url || '').split('?')[0];
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'GET' || !['/', '/health'].includes(path)) {
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: 'not_found' }));
    }
    res.end(JSON.stringify({ service: 'print-shop-render-smoke-test', test: state }));
  });
  server.listen(port, '0.0.0.0', () => {
    console.log('Test service listening; Apps Script test: ' + state);
    if (state !== 'pending') return;
    runAppsScriptTest(process.env).then(message => {
      state = 'passed';
      console.log(message);
    }).catch(error => {
      state = 'failed';
      console.error('Apps Script test failed: ' + error.message);
    });
  });
  return server;
}

if (require.main === module) start();
module.exports = { runAppsScriptTest, start };
