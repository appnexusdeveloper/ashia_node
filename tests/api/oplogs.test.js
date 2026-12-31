'use strict';
process.env.WEBHOOK_ALLOW_PRIVATE = '1'; // the test receiver listens on 127.0.0.1
// Message log, API log, webhooks, uptime heartbeat, driver safety events and department headcount.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') {
  throw new Error('These tests create records. Run them with `npm test` (isolated SQLite) - refusing to write to the configured database.');
}
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
const OpsLog = require('../../src/services/OpsLog');

let server; let hookServer; let base; const jar = {}; let csrf;
const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
async function req(path, opts = {}) {
  const res = await fetch(base + path, { redirect: 'manual', ...opts, headers: { cookie: cookies(), accept: 'application/json', ...(opts.headers || {}) } });
  for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
  return res;
}
const token = (h) => (/name="_token" value="([^"]+)"/.exec(h) || [])[1];
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const post = (path, o = {}) => req(path, { method: 'POST', body: new URLSearchParams({ _token: csrf, ...o }).toString(), headers: FORM });
const postOps = (path, body) => req('/admin/bookings-api' + path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'x-csrf-token': csrf } });
const html = async (path) => (await req(path, { headers: { accept: 'text/html' } })).text();
const F = (a) => Object.fromEntries(a.map((v, i) => [`f[${i}]`, v]));
const off = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const sql = (q, r = {}) => models.sequelize.query(q, { replacements: r, type: 'SELECT' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kpi = (page, label) => {
  const i = page.indexOf(label); assert.ok(i >= 0, `KPI "${label}" present`);
  const m = />\s*([^<>\s][^<>]*?)\s*</.exec(page.slice(i + label.length, i + label.length + 500).replace(/^[^>]*>/, '>'));
  return m && m[1];
};

test.before(async () => {
  await models.sequelize.authenticate();
  await require('../../src/middleware/session').init();
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  csrf = token(await html('/login'));
  await post('/login', { email: 'admin@ashialogistics.com', password: 'Admin@12345' });
  const tf = await html('/2fa'); csrf = token(tf);
  const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf)[1];
  await req('/2fa', { method: 'POST', body: [`_token=${csrf}`, ...code.split('').map((d) => `code[]=${d}`)].join('&'), headers: FORM });
});
test.after(async () => { if (hookServer) hookServer.close(); server.close(); await models.sequelize.close(); });

test('outbound e-mail is logged and feeds the channels dashboard', async () => {
  const before = Number((await sql("SELECT COUNT(*) AS c FROM message_log WHERE channel = 'Email'"))[0].c);
  await OpsLog.message('Email', 'someone@example.com', 'Test', 'Sent');
  await OpsLog.message('Email', 'bad@example.com', 'Test', 'Failed', 'SMTP refused');
  const rows = await sql("SELECT * FROM message_log WHERE channel = 'Email'");
  assert.equal(rows.length, before + 2);
  assert.match(await html('/admin/crm/channels'), /id="cr-root"/, 'CRM screen loads');
  const channels = require('../../src/support/DatasetMetrics').KPI['crm/channels'];
  const smsSent = Number((await sql("SELECT COUNT(*) AS c FROM message_log WHERE channel = 'SMS' AND status IN ('Sent', 'Delivered')"))[0].c);
  assert.equal(Number((await channels['SMS Sent']()).replace(/,/g, '')), smsSent, 'SMS Sent equals the logged sends (a real count, not a placeholder)');
  assert.match(await channels['Delivery Rate'](), /%$/);
  assert.ok(Number((await channels['Emails Sent']()).replace(/,/g, '')) >= 1);
});

test('API requests are recorded with status and latency', async () => {
  await req('/admin/search?q=zz');
  await req('/admin/workflow/dispatch/ready');
  let r = [];
  for (let i = 0; i < 40 && r.length < 1; i++) { await sleep(100); r = await sql("SELECT * FROM api_requests WHERE path = '/admin/search'"); }
  for (let i = 0; i < 40 && Number((await sql('SELECT COUNT(*) AS c FROM api_requests'))[0].c) < 2; i++) await sleep(100);
  assert.ok(r.length >= 1 && r[0].status === 200 && r[0].duration_ms >= 0, 'search call logged');
  const page = await html('/admin/integrations/integration-overview');
  assert.ok(Number(kpi(page, 'API Calls (24h)').replace(/,/g, '')) >= 2);
  assert.match(kpi(page, 'Error Rate'), /%$/);
});

test('webhooks: events are delivered to active endpoints and every attempt is recorded', async () => {
  const got = [];
  const hook = hookServer = http.createServer((rq, rs) => { let b = ''; rq.on('data', (c) => { b += c; }); rq.on('end', () => { got.push({ ev: rq.headers['x-ashia-event'], body: JSON.parse(b) }); rs.end('ok'); }); });
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${hook.address().port}/hook`;
  await post('/admin/data/webhooks', F([url, 'booking.approved', '', '', '', 'Active']));
  await post('/admin/data/webhooks', F(['http://127.0.0.1:9/dead', 'booking.approved', '', '', '', 'Active']));
  await post('/admin/data/webhooks', F(['http://127.0.0.1:9/paused', 'booking.approved', '', '', '', 'Paused']));
  const u = Date.now().toString().slice(-6);
  const c = await models.Customer.create({ code: 'W' + u, name: 'Hook Cust ' + u, phone: '+237600000777', city: 'Douala', kyc_status: 'Verified', status: 'Active' });
  const made = await postOps('/manual', { customer_id: c.id, booking_type: 'Domestic Freight', transport_mode: 'Road', pickup_date: off(2), expected_delivery_date: off(5),
    pickup: { name: 'Sender', phone: '+237600000001', country: 'Cameroon', city: 'Douala', address: 'Port' },
    delivery: { name: 'Receiver', phone: '+237600000002', country: 'Cameroon', city: 'Kribi', address: 'Centre' },
    cargo: { description: 'Test goods', category: 'General Cargo', packages: 1, weight: 10, weight_unit: 'kg', declared_value: 10000 },
    pricing: { freight: 10000, tax_rate: 0 } });
  const created = await made.json(); assert.equal(made.status, 201, `Booking creation: ${JSON.stringify(created)}`); const bk = await models.Booking.findByPk(created.data.id);
  assert.equal((await postOps(`/${bk.id}/review`, { action: 'start' })).status, 200);
  assert.equal((await postOps(`/${bk.id}/send-for-approval`, {})).status, 200);
  assert.equal((await postOps(`/${bk.id}/approve`, {})).status, 200);
  for (let i = 0; i < 40 && !(await sql('SELECT 1 FROM webhook_deliveries WHERE endpoint LIKE :e', { e: '%/dead' })).length; i++) await sleep(100);
  hook.close();
  assert.equal(got.length, 1, 'subscribed active endpoint received exactly one call'); assert.equal(got[0].ev, 'booking.approved'); assert.equal(got[0].body.data.booking, bk.number);
  const ok = await sql('SELECT * FROM webhook_deliveries WHERE endpoint = :e', { e: url }); assert.equal(ok.length, 1); assert.equal(Number(ok[0].ok), 1); assert.equal(ok[0].status_code, 200);
  const bad = await sql("SELECT * FROM webhook_deliveries WHERE endpoint LIKE '%/dead'"); assert.equal(Number(bad[0].ok), 0); assert.ok(bad[0].error, 'failure reason stored');
  assert.equal((await sql("SELECT 1 FROM webhook_deliveries WHERE endpoint LIKE '%/paused'")).length, 0, 'paused endpoints are skipped');
  const page = await html('/admin/integrations/webhooks');
  assert.equal(kpi(page, 'Delivered (24h)'), '1'); assert.match(kpi(page, 'Avg. Latency'), /ms$/);
});

test('uptime comes from heartbeats', async () => {
  assert.equal((await sql('SELECT COUNT(*) AS c FROM system_heartbeats'))[0].c >= 0, true);
  await models.sequelize.query('DELETE FROM system_heartbeats');
  const base0 = Date.now() - 10 * 60000;
  for (let i = 0; i < 10; i++) await models.sequelize.query('INSERT INTO system_heartbeats (beat_at) VALUES (:t)', { replacements: { t: new Date(base0 + i * 60000).toISOString().slice(0, 19).replace('T', ' ') } });
  const v = kpi(await html('/admin/monitoring/system-health'), 'Uptime (30d)');
  assert.match(v, /^\d+(\.\d)?%$/); assert.ok(parseFloat(v) > 50 && parseFloat(v) <= 100, 'uptime ' + v);
});

test('driver safety: scores are computed from recorded events', async () => {
  const u = Date.now().toString().slice(-6);
  const d1 = await models.Driver.create({ code: 'S1' + u, name: 'Safe Driver ' + u, phone: '+237611000001', licence: 'S1' + u, rating: 4.5, status: 'Available' });
  const d2 = await models.Driver.create({ code: 'S2' + u, name: 'Risky Driver ' + u, phone: '+237611000002', licence: 'S2' + u, rating: 3, status: 'Available' });
  await post('/admin/data/safety_events', F([off(-3), d2.name, 'Accident', 'High', 'Rear-ended at Edea']));
  await post('/admin/data/safety_events', F([off(-2), d2.name, 'Speeding', 'Medium', '']));
  await post('/admin/data/safety_events', F([off(2), d1.name, 'Speeding', 'Low', 'future']));
  assert.equal((await sql('SELECT COUNT(*) AS c FROM safety_events WHERE driver_id = :d', { d: d1.id }))[0].c, 0, 'future-dated event refused');
  const S = require('../../src/services/Safety'); const sc = await S.scores();
  const risky = sc.find((x) => x.driver === d2.name); const safe = sc.find((x) => x.driver === d1.name);
  assert.equal(safe.score, 100); assert.equal(risky.score, Math.round(100 - 15 * 2 - 2 * 1.5), 'accident 15x2 + speeding 2x1.5');
  const r = await post('/admin/data/safety', F(['x', '1', '1', '1', '1', '', '1'])); assert.ok(r.status >= 400, 'computed scoreboard cannot be edited by hand');
});

test('department headcount drives vacancies', async () => {
  const u = Date.now().toString().slice(-6);
  await post('/admin/data/departments', F(['Ops ' + u, 'Head', '', '', '100000', 'Active', '5']));
  const [dep] = await sql('SELECT * FROM departments WHERE name = :n', { n: 'Ops ' + u }); assert.ok(dep, 'department stored'); assert.equal(Number(dep.headcount), 5);
  for (const n of [1, 2]) await post('/admin/data/employees', F(['Emp ' + n + ' ' + u, '', 'Ops ' + u, 'Officer', 'Douala', off(-100), 'Active']));
  const staff = Number((await sql('SELECT COUNT(*) AS c FROM employees WHERE department_id = :d', { d: dep.id }))[0].c); assert.equal(staff, 2);
  const all = await sql("SELECT d.headcount AS h, (SELECT COUNT(*) FROM employees e WHERE e.department_id = d.id AND e.deleted_at IS NULL AND e.status IN ('Active','On Leave')) AS s FROM departments d WHERE d.deleted_at IS NULL AND d.status = 'Active'");
  const expected = all.reduce((a, x) => a + Math.max(0, Number(x.h) - Number(x.s)), 0);
  assert.equal(Number((await require('../../src/support/DatasetMetrics').KPI['hr/departments'].Vacancies()).replace(/,/g, '')), expected);
});

test('failed and successful sign-ins are recorded', async () => {
  const g = await fetch(base + '/login'); const ck = g.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const tk = token(await g.text());
  const before = Number((await sql("SELECT COUNT(*) AS c FROM action_log WHERE event = 'login_failed'"))[0].c);
  await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { cookie: ck, ...FORM }, body: new URLSearchParams({ _token: tk, email: 'admin@ashialogistics.com', password: 'wrong-password' }).toString() });
  assert.equal(Number((await sql("SELECT COUNT(*) AS c FROM action_log WHERE event = 'login_failed'"))[0].c), before + 1, 'failed attempt stored');
  assert.ok(Number((await sql("SELECT COUNT(*) AS c FROM action_log WHERE event = 'login'"))[0].c) >= 1, 'successful sign-in stored');
  const sum = await (await req('/admin/iam-api/summary')).json();
  assert.ok(Number(sum.data.failed_24h) >= 1, 'the Users module counts the failed attempt: ' + JSON.stringify(sum));
});

test('customer profile shows real figures for the chosen customer', async () => {
  const u = Date.now().toString().slice(-6); const now = new Date().toISOString();
  const c = await models.Customer.create({ code: 'CP' + u, name: 'Profile Cust ' + u, phone: '+237600123456', city: 'Garoua', kyc_status: 'Verified', status: 'Active' });
  const sh = await models.Shipment.create({ number: 'TRP-P' + u, customer_id: c.id, service: 'Road Freight', origin: 'Garoua', destination: 'Douala', value: 1, status: 'Delivered', customer_rating: 4 });
  await models.sequelize.query('INSERT INTO invoices (number, customer_id, shipment_id, issued_on, due_on, amount, paid, created_at, updated_at) VALUES (:n, :c, :s, :d, :d, 300000, 100000, :t, :t)', { replacements: { n: 'INV-P' + u, c: c.id, s: sh.id, d: off(0), t: now } });
  const page = await html('/admin/customers/customer-profile/' + c.id); assert.ok(page.includes('id="cu-root"'), 'profile page is served by the Customers SPA (data via /admin/customers-api)');
  const f = await require('../../src/services/CustomerMgmt').financialSummary(c.id);
  assert.equal(f.total_billed, 300000); assert.equal(f.outstanding_balance, 200000, 'outstanding = 300,000 - 100,000');
  const rel = await require('../../src/services/CustomerMgmt').related(c.id, 'shipments', {}); assert.ok(rel.rows.some((r) => r.number === 'TRP-P' + u), 'shipment listed for this customer');
});
