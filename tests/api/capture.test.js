'use strict';
// New capture fields: inventory reorder/cost, booking load type/handling/offer, booking changes, expense budgets,
// finance adjustments, containers and SMS campaigns.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') {
  throw new Error('These tests create records. Run them with `npm test` (isolated SQLite) - refusing to write to the configured database.');
}
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');

let server; let base; const jar = {}; let csrf;
const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
async function req(path, opts = {}) {
  const res = await fetch(base + path, { redirect: 'manual', ...opts, headers: { cookie: cookies(), accept: 'application/json', ...(opts.headers || {}) } });
  for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
  return res;
}
const token = (h) => (/name="_token" value="([^"]+)"/.exec(h) || [])[1];
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const post = (path, o = {}) => req(path, { method: 'POST', body: new URLSearchParams({ _token: csrf, ...o }).toString(), headers: FORM });
const put = (path, o = {}) => req(path, { method: 'PUT', body: new URLSearchParams({ _token: csrf, ...o }).toString(), headers: FORM });
const html = async (path) => (await req(path, { headers: { accept: 'text/html' } })).text();
const F = (a) => Object.fromEntries(a.map((v, i) => [`f[${i}]`, v]));
const off = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const sql = (q, r = {}) => models.sequelize.query(q, { replacements: r, type: 'SELECT' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = () => Date.now().toString().slice(-6) + Math.floor(Math.random() * 90 + 10);
const mkCust = (u, extra = {}) => models.Customer.create({ code: 'K' + u, name: 'Cap Cust ' + u, phone: '+2376' + u.slice(-8), city: 'Douala', kyc_status: 'Verified', status: 'Active', ...extra });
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
test.after(async () => { server.close(); await models.sequelize.close(); });

test('inventory: reorder level and unit cost drive Low Stock and Stock Value', async () => {
  const u = uid(); const c = await mkCust(u);
  await post('/admin/data/warehouses', F(['WH' + u, 'Douala', '1000', '0', 'Mgr', 'Ambient', 'Operational']));
  await post('/admin/data/inventory', F(['SK' + u, 'Cement', c.name, 'WH' + u, 'A-1', '', '', '', '50', '2000']));
  const [it] = await sql('SELECT * FROM inventory_items WHERE sku = :s', { s: 'SK' + u }); assert.ok(it); assert.equal(Number(it.reorder_level), 50); assert.equal(Number(it.unit_cost), 2000);
  await post('/admin/data/inbound', F(['', 'Sup', 'SK' + u, 'WH' + u, '40', off(0), 'D1', 'Completed']));
  const page = await html('/admin/warehouse/inventory');
  assert.ok(Number(kpi(page, 'Low Stock')) >= 1, '40 on hand <= reorder level 50');
  assert.ok(Number(kpi(page, 'Stock Value').replace(/,/g, '')) >= 80000, '40 x 2000');
  const bad = await post('/admin/data/inventory', F(['SX' + u, 'Bad', c.name, 'WH' + u, 'A-2', '', '', '', '-1', '1']));
  assert.ok(bad.status >= 400, 'negative reorder level refused');
});

test('bookings: load type, handling and offer codes; cancellations flow through', async () => {
  const u = uid(); const c = await mkCust(u);
  await post('/admin/data/offers', F(['OFF' + u, 'Launch promo', '', '100', off(30), 'Draft']));
  const [of] = await sql('SELECT * FROM offers WHERE code = :c', { c: 'OFF' + u }); assert.ok(of, 'offer created');
  await put(`/admin/data/offers/${of.id}`, F(['OFF' + u, 'Launch promo', '', '100', off(30), 'Active']));
  const book = (extra) => post('/admin/data/bookings', F(['', c.name, 'Road Freight', 'Douala → Kribi', off(3), '50000', 'Pending', ...extra]));
  await book(['FTL', 'Permit + Escort', 'OFF' + u]);
  await book(['LTL', 'None', '']);
  await book(['FTL', '', 'NOPE' + u]);
  const rows = await sql('SELECT * FROM bookings WHERE customer_id = :c ORDER BY id', { c: c.id });
  assert.equal(rows.length, 2, 'unknown offer code refused'); assert.equal(rows[0].load_type, 'FTL'); assert.equal(rows[0].handling, 'Permit + Escort'); assert.equal(rows[0].offer_code, 'OFF' + u);
  assert.ok(Number(await require('../../src/support/MetricSpecs')['bookings/domestic-freight'].FTL()) >= 1, 'FTL count (KPI definition)');
  assert.equal((await req('/admin/bookings/domestic-freight', { headers: { accept: 'text/html' } })).status, 200);
  assert.ok(Number(await require('../../src/support/DatasetMetrics').KPI['bookings/special-cargo']['Escort Needed']()) >= 1, 'escort KPI uses saved booking handling data');
  // CRM screens are a single-page module now (own tables, see crm.test.js): check the figure at its source and that the screen loads
  assert.ok(Number((await require('../../src/support/DatasetMetrics').KPI['crm/offers']['Redemptions (30d)']()).replace(/,/g, '')) >= 1);
  assert.match(await html('/admin/crm/offers'), /id="cr-root"/);

  // Legacy cancellation records still cancel an already-linked pending shipment.
  const sh = await models.Shipment.create({ number: `TRP-C${u}`, booking_id: rows[1].id, customer_id: c.id, service: 'Road Freight', origin: 'Douala', destination: 'Kribi', value: 50000, status: 'Pending' });
  await post('/admin/data/booking_changes', F([rows[1].number, 'Cancellation', 'Customer request', '5000', '45000', 'Requested']));
  const [bc] = await sql('SELECT * FROM booking_changes WHERE booking_id = :b', { b: rows[1].id }); assert.ok(bc, 'change request stored');
  await put(`/admin/data/booking_changes/${bc.id}`, F([rows[1].number, 'Cancellation', 'Customer request', '5000', '45000', 'Approved']));
  assert.equal((await models.Booking.findByPk(rows[1].id)).status, 'Cancelled'); assert.equal((await models.Shipment.findByPk(sh.id)).status, 'Cancelled');
  assert.equal(Number(bc.refund), 45000); assert.equal(Number(bc.fee), 5000);
  assert.match(await html('/admin/bookings/booking-modification'), /id="sh-root"/, 'change requests use the database-backed booking interface');
});

test('finance: expense budgets flag overspend; adjustments produce Net Profit', async () => {
  const u = uid(); const admin = await models.User.findOne({ where: { email: 'admin@ashialogistics.com' } });
  await post('/admin/data/expense_budgets', F(['Office', '1000']));
  await post('/admin/data/expense_budgets', F(['Office', '5']));
  assert.equal((await sql("SELECT COUNT(*) AS c FROM expense_budgets WHERE category = 'Office'"))[0].c, 1, 'one budget per category');
  const now = new Date().toISOString();
  await models.sequelize.query("INSERT INTO expenses (number, category, user_id, branch, amount, spent_on, status, created_at, updated_at) VALUES (:n, 'Office', :u, 'HQ', 5000, :d, 'Approved', :t, :t)", { replacements: { n: 'EXP-' + u, u: admin.id, d: off(0), t: now } });
  assert.match(kpi(await html('/admin/finance/expenses'), 'Over Budget'), /^[1-9]\d* categories$/);

  const c = await mkCust(u + 'n'); const sh = await models.Shipment.create({ number: 'TRP-N' + u, customer_id: c.id, service: 'Road Freight', origin: 'A', destination: 'B', value: 1, status: 'Delivered' });
  await models.sequelize.query('INSERT INTO invoices (number, customer_id, shipment_id, issued_on, due_on, amount, paid, created_at, updated_at) VALUES (:n, :c, :s, :d, :d, 900000, 0, :t, :t)', { replacements: { n: 'INV-N' + u, c: c.id, s: sh.id, d: off(0), t: now } });
  const before = kpi(await html('/admin/finance/profitability'), 'Net Profit');
  assert.equal(before, '—', 'no depreciation/interest/tax entered yet -> no Net Profit claimed');
  await post('/admin/data/finance_adjustments', F([off(0), 'Tax', '100000', 'Q4 tax']));
  const ebitda = Number((await sql('SELECT COALESCE(SUM(amount), 0) AS v FROM invoices'))[0].v) - Number((await sql("SELECT COALESCE(SUM(amount), 0) AS v FROM expenses WHERE status = 'Paid'"))[0].v);
  const np = Number(kpi(await html('/admin/finance/profitability'), 'Net Profit').replace(/,/g, ''));
  assert.ok(Math.abs(np - (ebitda - Number((await sql('SELECT COALESCE(SUM(amount), 0) AS v FROM finance_adjustments'))[0].v))) < 2, 'net profit = EBITDA - adjustments');
});

test('sea shipments record containers', async () => {
  const u = uid(); const c = await mkCust(u);
  await post('/admin/data/shipments', F(['', c.name, 'Douala → Antwerp', 'Sea Freight', 'Pending', off(20), '100000', '3']));
  const [s] = await sql('SELECT * FROM shipments WHERE customer_id = :c', { c: c.id }); assert.ok(s); assert.equal(Number(s.containers), 3);
  assert.ok(Number(kpi(await html('/admin/international/sea-ports'), 'Containers (30d)')) >= 3);
});

test('SMS campaigns send through the configured gateway and every attempt is logged', async () => {
  const got = [];
  const gw = http.createServer((rq, rs) => { let b = ''; rq.on('data', (x) => { b += x; }); rq.on('end', () => { got.push({ auth: rq.headers.authorization, body: JSON.parse(b) }); rs.end('ok'); }); });
  await new Promise((r) => gw.listen(0, '127.0.0.1', r));
  const u = uid(); await mkCust(u + '1'); await mkCust(u + '2');
  const name = 'Promo ' + u; const start = off(0);
  const mk = async (status, id) => (id ? put(`/admin/data/campaigns/${id}`, F([name, 'SMS', '2', '', '', start, status, 'Hello from ASHIA'])) : post('/admin/data/campaigns', F([name, 'SMS', '2', '', '', start, status, 'Hello from ASHIA'])));

  // 1) no gateway configured -> attempts recorded as Failed
  delete process.env.SMS_GATEWAY_URL;
  await mk('Draft'); const [cp] = await sql('SELECT * FROM campaigns WHERE name = :n', { n: name }); assert.ok(cp);
  await mk('Scheduled', cp.id); await mk('Live', cp.id);
  for (let i = 0; i < 30 && !(await sql("SELECT 1 FROM message_log WHERE channel = 'SMS' AND status = 'Failed'")).length; i++) await sleep(100);
  const failed = await sql("SELECT * FROM message_log WHERE channel = 'SMS' AND status = 'Failed'"); assert.ok(failed.length >= 1 && /not configured/.test(failed[0].error));

  // 2) gateway configured -> delivered and counted
  process.env.SMS_GATEWAY_URL = `http://127.0.0.1:${gw.address().port}/sms`; process.env.SMS_GATEWAY_TOKEN = 'tok123';
  await post('/admin/data/campaigns', F([name + 'B', 'SMS', '2', '', '', start, 'Draft', 'Second wave']));
  const [c2] = await sql('SELECT * FROM campaigns WHERE name = :n', { n: name + 'B' });
  await put(`/admin/data/campaigns/${c2.id}`, F([name + 'B', 'SMS', '2', '', '', start, 'Scheduled', 'Second wave']));
  await put(`/admin/data/campaigns/${c2.id}`, F([name + 'B', 'SMS', '2', '', '', start, 'Live', 'Second wave']));
  for (let i = 0; i < 40 && got.length < 2; i++) await sleep(100);
  gw.close(); delete process.env.SMS_GATEWAY_URL; delete process.env.SMS_GATEWAY_TOKEN;
  assert.equal(got.length, 2, 'audience limited to 2 recipients'); assert.equal(got[0].auth, 'Bearer tok123'); assert.ok(got[0].body.text.startsWith('Second wave http'), 'message carries a tracking link');
  const channels = require('../../src/support/DatasetMetrics').KPI['crm/channels'];
  assert.ok(Number(await channels['SMS Sent']()) >= 2); assert.match(await channels['Delivery Rate'](), /%$/);
});
