'use strict';
// Admin: Pricing -> Quotation Approval lists quote requests with their booking, and "Send quote" prices them for the customer.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
process.env.ADMIN_2FA_BYPASS = 'false';   // the dev .env may enable the bypass; these tests exercise the real 2FA step
const app = require('../../src/app');
const models = require('../../src/models');

let server; let base; const jar = {};
const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
async function req(path, opts = {}) {
  const res = await fetch(base + path, { redirect: 'manual', ...opts, headers: { cookie: cookies(), ...(opts.headers || {}) } });
  for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
  return res;
}
const token = (html) => (/name="_token" value="([^"]+)"/.exec(html) || [])[1];
const form = (o) => new URLSearchParams(o).toString();
const post = (path, body) => req(path, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
const sql = (q, r = {}) => models.sequelize.query(q, { replacements: r, type: 'SELECT' });

test.before(async () => {
  await models.sequelize.authenticate(); await require('../../src/middleware/session').init();
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => { server.close(); await models.sequelize.close(); });

test('admin sees the quote request with its booking and prices it', async () => {
  const html = await (await req('/login')).text();
  assert.equal((await post('/login', form({ _token: token(html), email: 'admin@ashialogistics.com', password: 'Admin@12345' }))).status, 302);
  const tf = await (await req('/2fa')).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf); assert.ok(code);
  assert.equal((await post('/2fa', [`_token=${token(tf)}`, ...code[1].split('').map((d) => `code[]=${d}`)].join('&'))).status, 302);

  const t = new Date();
  await models.sequelize.query("INSERT INTO customers (code, name, email, phone, status, created_at, updated_at) VALUES ('C-QP1','Quote Customer','qp@example.com','+237600000009','Active',:t,:t)", { replacements: { t } }).catch(() => {});
  const [cu] = await sql("SELECT id FROM customers ORDER BY id DESC LIMIT 1");
  await models.sequelize.query("INSERT INTO bookings (number, customer_id, pickup_date, service, origin, destination, status, amount, currency, created_at, updated_at) VALUES ('BKG-QPA1',:c,:t,'Road','Sarh','Douala','Pending',0,'XAF',:t,:t)", { replacements: { c: cu.id, t } });
  const [bk] = await sql("SELECT id FROM bookings WHERE number='BKG-QPA1'");
  await models.sequelize.query("INSERT INTO quotations (number, customer_id, service, route, amount, margin, valid_until, status, booking_id, currency, lines, created_at, updated_at) VALUES ('QT-QPA1',:c,'Road','Sarh → Douala',0,0,:v,'Under Review',:b,'XAF',:l,:t,:t)", { replacements: { c: cu.id, v: '2099-01-01', b: bk.id, l: JSON.stringify({ cargo: { description: 'Cotton', weight_kg: 900 } }), t } });
  const [qt] = await sql("SELECT id FROM quotations WHERE number='QT-QPA1'");

  const page = await req('/admin/pricing/quotation-approval'); const text = await page.text();
  assert.equal(page.status, 200); assert.match(text, /BKG-QPA1/); assert.ok(text.includes(`/admin/pricing/quote-request/${qt.id}`), 'links to the Price & Send form');   // the list is keyed by booking ref; the request number is no longer a column
  const csrf = token(text) || (/name="_token" value="([^"]+)"/.exec(text) || [])[1];
  const res = await req(`/admin/quotes/${qt.id}/price`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, accept: 'application/json' }, body: JSON.stringify({ base: 200000, fuel: 20000, handling: 10000, valid_days: 7 }) });
  const j = await res.json(); assert.equal(res.status, 200, JSON.stringify(j)); assert.equal(j.customer_status, 'Quoted'); assert.equal(j.amount, 230000 + Math.round(230000 * 0.1925));
  const [row] = await sql("SELECT status, amount FROM quotations WHERE id=:i", { i: qt.id }); assert.equal(row.status, 'Approved'); assert.equal(Number(row.amount), j.amount);
  const bad = await req(`/admin/quotes/${qt.id}/price`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, accept: 'application/json' }, body: JSON.stringify({ base: 0 }) });
  assert.equal(bad.status, 422);
});

test('executive dashboard shows pending approvals, quote requests, parcels and payments', async () => {
  const t = new Date();
  const [cu] = await sql('SELECT id FROM customers ORDER BY id DESC LIMIT 1');
  await models.sequelize.query("INSERT INTO bookings (number, customer_id, pickup_date, service, origin, destination, status, amount, currency, weight_kg, created_at, updated_at) VALUES ('BKG-DASH-P1',:c,:t,'Parcel Express','Douala','Kribi','Pending',5000,'XAF',3,:t,:t)", { replacements: { c: cu.id, t } });
  const res = await req('/admin/dashboard/enterprise-overview'); const html = await res.text();
  assert.equal(res.status, 200);
  for (const s of ['Pending Approvals', 'Quote Requests', 'Parcel', 'Payments', 'BKG-DASH-P1']) assert.ok(html.includes(s), s);
  assert.doesNotMatch(html.slice(0, 4000), /TypeError|ReferenceError/);
});

test('admin notification bell lists quote requests, parcel and warehouse bookings and payments with links', async () => {
  const t = new Date();
  const [cu] = await sql('SELECT id FROM customers ORDER BY id DESC LIMIT 1');
  await models.sequelize.query("INSERT INTO bookings (number, customer_id, pickup_date, service, origin, destination, status, amount, currency, created_at, updated_at) VALUES ('BKG-NOTE-W1',:c,:t,'Warehousing','Moundou','WH-N1','Pending',205000,'XAF',:t,:t)", { replacements: { c: cu.id, t } });
  await models.sequelize.query("INSERT INTO invoices (number, customer_id, issued_on, due_on, amount, paid, created_at, updated_at) VALUES ('INV-NOTE1',:c,'2026-12-01','2026-12-08',100,100,:t,:t)", { replacements: { c: cu.id, t } });
  const [inv] = await sql("SELECT id FROM invoices WHERE number='INV-NOTE1'");
  await models.sequelize.query("INSERT INTO payments (number, invoice_id, customer_id, method, amount, fee, paid_on, status, created_at, updated_at) VALUES ('PAY-NOTE1',:i,:c,'Mobile Money',100,0,'2026-12-01','Success',:t,:t)", { replacements: { i: inv.id, c: cu.id, t } });
  await models.sequelize.query("INSERT INTO quotations (number, customer_id, service, route, amount, margin, valid_until, status, currency, created_at, updated_at) VALUES ('QT-NOTE1',:c,'Road','Sarh → Douala',0,0,'2099-01-01','Under Review','XAF',:t,:t)", { replacements: { c: cu.id, t } });
  globalThis.__ashiaNoteCache = new Map();   // the bell is cached for 10 s per user
  const html = await (await req('/admin/dashboard/enterprise-overview')).text();
  const bell = html.slice(html.indexOf('aria-label="Notifications"'), html.indexOf('aria-label="Help"'));
  for (const s of ['Quote Requests Awaiting a Price', 'Parcel &amp; Express Bookings to Approve', 'Warehousing Bookings to Approve', 'Customer Payments Received']) assert.ok(bell.includes(s), s);
  assert.ok(bell.replace(/&amp;/g, '&').includes('m=pricing&s=quotation-approval'), 'quote alert links to Quotation Approval');
});

test('ADMIN_2FA_BYPASS=true skips the 2FA code in local dev only', async () => {
  for (const k of Object.keys(jar)) delete jar[k];
  process.env.ADMIN_2FA_BYPASS = 'true';
  try {
    const html = await (await req('/login')).text();
    const res = await post('/login', form({ _token: token(html), email: 'admin@ashialogistics.com', password: 'Admin@12345' }));
    assert.equal(res.status, 302); assert.match(res.headers.get('location'), /dashboard/);
    assert.equal((await req('/admin/dashboard/enterprise-overview')).status, 200);
  } finally { process.env.ADMIN_2FA_BYPASS = 'false'; }
});
