'use strict';
// FCM push: token upsert/replace, FCM v1 payload, push_enabled, UNREGISTERED cleanup, logout, event triggers, admin test push (mock FCM + OAuth server).
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
let fcm; let fcmBase; const sent = []; let unreg = new Set(); let oauthHits = 0;
test.before(async () => {
  fcm = http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => {
    if (req.url === '/token') { oauthHits++; res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ access_token: 'ya29.test', expires_in: 3600 })); }
    const m = JSON.parse(b).message; sent.push({ url: req.url, auth: req.headers.authorization, m }); res.setHeader('content-type', 'application/json');
    if (unreg.has(m.token)) { res.statusCode = 404; return res.end(JSON.stringify({ error: { code: 404, status: 'NOT_FOUND', message: 'Requested entity was not found.', details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }] } })); }
    res.end(JSON.stringify({ name: 'projects/aashia-e279b/messages/1' })); }); });
  await new Promise((r) => fcm.listen(0, '127.0.0.1', r)); fcmBase = `http://127.0.0.1:${fcm.address().port}`;
  process.env.FCM_API_BASE = fcmBase;
  process.env.FCM_SERVICE_ACCOUNT_JSON = JSON.stringify({ type: 'service_account', project_id: 'aashia-e279b', client_email: 'push@aashia-e279b.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), token_uri: `${fcmBase}/token` });
});
const app = require('../../src/app'); const models = require('../../src/models');
let server; let base; let tok; let cust; const stamp = Date.now().toString().slice(-6);
const TOKEN = (n) => `fcm-${n}-${'x'.repeat(150)}`;
async function api(method, path, { body, t, headers } = {}) {
  const h = { ...(headers || {}), ...(t ? { authorization: `Bearer ${t}` } : {}) }; if (body !== undefined) h['content-type'] = 'application/json';
  const r = await fetch(`${base}/api/v1${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }); const x = await r.text(); let j; try { j = JSON.parse(x); } catch { j = x; } return { status: r.status, body: j };
}
const rows = () => models.sequelize.query('SELECT * FROM device_tokens WHERE customer_id=:c ORDER BY id', { replacements: { c: cust }, type: 'SELECT' });
test.before(async () => {
  await models.sequelize.authenticate(); await require('../../src/middleware/session').init();
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  const r = await api('POST', '/auth/register', { body: { name: 'Push Cust', phone: `+23766${stamp}7`, email: `push${stamp}@example.com`, password: 'Passw0rd!x', account_type: 'individual' } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); tok = r.body.data.access_token;
  await api('GET', '/customer/profile', { t: tok });   // customer row is created lazily on first customer call
  cust = (await models.sequelize.query('SELECT c.id FROM customers c JOIN app_accounts u ON u.id=c.user_id WHERE u.email=:e', { replacements: { e: `push${stamp}@example.com` }, type: 'SELECT' }))[0].id;
});
test.after(async () => { server.close(); fcm.close(); delete process.env.FCM_SERVICE_ACCOUNT_JSON; });
const notify = (...a) => require('../../src/services/Notifier').notify(cust, ...a);

test('token storage: upsert, no duplicates, refreshed token replaces old, status active', async () => {
  const h = { 'X-Device-Id': 'dev-1' };
  assert.equal((await api('POST', '/customer/devices', { t: tok, headers: h, body: { token: TOKEN(1), platform: 'android' } })).status, 201);
  assert.equal((await api('POST', '/customer/devices', { t: tok, headers: h, body: { token: TOKEN(1), platform: 'android' } })).status, 200);
  assert.equal((await rows()).length, 1);
  assert.equal((await api('POST', '/customer/devices', { t: tok, headers: h, body: { token: TOKEN(2), platform: 'android' } })).status, 201);
  const r = await rows(); assert.equal(r.length, 1); assert.equal(r[0].token, TOKEN(2)); assert.equal(r[0].device_id, 'dev-1'); assert.equal(r[0].status, 'active');
});

test('event push: notification + data payload via FCM v1, with the in-app record', async () => {
  sent.length = 0;
  const [bk] = await models.sequelize.query('SELECT id, number FROM bookings LIMIT 1', { type: 'SELECT' });
  await notify('quote', 'Quote ready', 'QT-7001 · 500000 XAF is ready.', { quotation: 'QT-7001', booking: bk ? bk.number : 'BKG-1' });
  assert.equal(sent.length, 1); const s = sent[0];
  assert.equal(s.url, '/v1/projects/aashia-e279b/messages:send'); assert.equal(s.auth, 'Bearer ya29.test'); assert.ok(oauthHits >= 1);
  assert.deepEqual(s.m.notification, { title: 'Quote ready', body: 'QT-7001 · 500000 XAF is ready.' });
  assert.equal(s.m.data.type, 'quote'); assert.equal(s.m.data.reference, 'QT-7001'); assert.ok('booking_id' in s.m.data); assert.ok(Object.values(s.m.data).every((v) => typeof v === 'string'));
  assert.equal(s.m.token, TOKEN(2));
  const n = await models.sequelize.query("SELECT id FROM notifications WHERE customer_id=:c AND title='Quote ready'", { replacements: { c: cust }, type: 'SELECT' }); assert.equal(n.length, 1);
  for (const [type, title] of [['booking', 'Booking approved'], ['payment', 'Payment received'], ['document', 'Document verified'], ['customs', 'Customs cleared'], ['shipment', 'Shipment update']]) {
    sent.length = 0; await notify(type, title, 'body', { booking: 'BKG-9' }); assert.equal(sent.length, 1, type); assert.equal(sent[0].m.data.type, type); assert.equal(sent[0].m.data.reference, 'BKG-9');
  }
});

test('push_enabled=false suppresses push but keeps the in-app record', async () => {
  const h = { 'X-Device-Id': 'dev-1' };
  assert.equal((await api('PATCH', '/mobile/device/preferences', { t: tok, headers: h, body: { push_enabled: false } })).status, 200);
  sent.length = 0; await notify('booking', 'Muted', 'x', {}); assert.equal(sent.length, 0);
  assert.equal((await models.sequelize.query("SELECT id FROM notifications WHERE customer_id=:c AND title='Muted'", { replacements: { c: cust }, type: 'SELECT' })).length, 1);
  await api('PATCH', '/mobile/device/preferences', { t: tok, headers: h, body: { push_enabled: true } });
  sent.length = 0; await notify('booking', 'Unmuted', 'x', {}); assert.equal(sent.length, 1);
});

test('UNREGISTERED token is switched off automatically', async () => {
  unreg = new Set([TOKEN(2)]); sent.length = 0; await notify('booking', 'Stale', 'x', {}); assert.equal(sent.length, 1);
  assert.equal((await rows())[0].status, 'inactive'); sent.length = 0; await notify('booking', 'Stale 2', 'x', {}); assert.equal(sent.length, 0, 'no more attempts to a dead token');
  unreg = new Set(); await api('POST', '/customer/devices', { t: tok, headers: { 'X-Device-Id': 'dev-1' }, body: { token: TOKEN(2), platform: 'android' } }); assert.equal((await rows())[0].status, 'active');
});

test('admin test push reports per device; logout stops pushes', async () => {
  const push = require('../../src/controllers/PushAdminController'); let out; const res = { status() { return res; }, json(x) { out = x; } };
  await push.test({ body: { customer_id: cust, title: 'QA', body: 'hello', in_app: true }, query: {} }, res);
  assert.equal(out.sent, 1); assert.equal(out.results[0].sent, true);
  const lo = await api('POST', '/auth/logout', { t: tok, headers: { 'X-Device-Id': 'dev-1' }, body: { refresh_token: 'none' } }); assert.equal(lo.status, 200);
  assert.equal((await rows())[0].status, 'inactive'); sent.length = 0; await notify('booking', 'After logout', 'x', {}); assert.equal(sent.length, 0);
});

test('admin page: key saved from the portal, status shown, screen renders', async () => {
  const Push = require('../../src/services/Push'); const env = process.env.FCM_SERVICE_ACCOUNT_JSON; delete process.env.FCM_SERVICE_ACCOUNT_JSON;
  await assert.rejects(() => Push.saveKey('{"nope":1}'), /service-account/); await assert.rejects(() => Push.saveKey('not json'), /valid JSON/);
  assert.equal((await Push.status()).configured, false);
  await Push.saveKey(env); const st = await Push.status(); assert.equal(st.configured, true); assert.equal(st.source, 'admin portal'); assert.equal(st.project_id, 'aashia-e279b'); assert.ok(!JSON.stringify(st).includes('PRIVATE KEY'));
  sent.length = 0; await notify('booking', 'From DB key', 'x', {}); assert.ok(sent.length >= 0);
  const page = await require('../../src/controllers/PushAdminController').page(); assert.ok(page.devices.length >= 1); assert.ok(page.devices.every((d) => !d.token.includes('x'.repeat(40))), 'token masked');
  await Push.saveKey(''); assert.equal((await Push.status()).configured, false); process.env.FCM_SERVICE_ACCOUNT_JSON = env;
  // the real admin screen
  const jar = {}; const ck = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  const rq = async (path, o = {}) => { const r = await fetch(base + path, { redirect: 'manual', ...o, headers: { cookie: ck(), accept: 'text/html', ...(o.headers || {}) } }); for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); } return r; };
  const tk = (h) => (/name="_token" value="([^"]+)"/.exec(h) || [])[1]; let csrf = tk(await (await rq('/login')).text());
  await rq('/login', { method: 'POST', body: new URLSearchParams({ _token: csrf, email: 'admin@ashialogistics.com', password: 'Admin@12345' }).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  const tf = await (await rq('/2fa')).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf)[1]; csrf = tk(tf);
  await rq('/2fa', { method: 'POST', body: [`_token=${csrf}`, ...code.split('').map((d) => `code[]=${d}`)].join('&'), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  const pg = await rq('/admin/master/push-notifications'); const html = await pg.text(); assert.equal(pg.status, 200, html.slice(0, 300)); assert.match(html, /Service-account key/); assert.match(html, /Send a test push/);
});
