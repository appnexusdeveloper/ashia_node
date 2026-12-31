'use strict';
// Reference / master-data screens start empty and their KPIs reflect only what users enter; derived finance figures use real tables.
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
const html = async (path) => (await req(path, { headers: { accept: 'text/html' } })).text();
const F = (a) => Object.fromEntries(a.map((v, i) => [`f[${i}]`, v]));
const off = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const sql = (q, r = {}) => models.sequelize.query(q, { replacements: r, type: 'SELECT' });

// the figure printed right after a KPI label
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

test('reference screens start empty (no demo rows) and KPIs follow user entries', async () => {
  // wallets are real tables now (payments/wallet-admin redirects to /payments/wallets; covered by wallet_flow.test.js)
  let page;

  // taxes: [Tax, Rate, Applies To, Effective, Status]; currencies; api keys
  // tax-vat is a master-data screen now (master_items): its totals follow the rules the user enters there
  const taxes = async () => (await (await req('/admin/master/items/tax-vat/data')).json());
  const before = await taxes();
  const tax = { tax_type: 'VAT', amount_type: 'Percentage', calc_method: 'On subtotal', effective_from: off(-100) };
  for (const [name, country, rate] of [['Ref VAT CM', 'CM', '19.25'], ['Ref VAT GA', 'GA', '0']]) assert.ok((await post('/admin/master/items/tax-vat/save', { name, country, rate, ...tax })).status < 300, name);
  const after = await taxes(); const kp = (j) => (j.data || j).kpi;
  assert.equal(kp(after).total, kp(before).total + 2); assert.equal(kp(after).active, kp(before).active + 2);
  assert.match(await html('/admin/master/tax-vat'), new RegExp(`<b>${kp(after).total}</b> total`));
  await post('/admin/data/apikeys', F(['Mobile app', 'ak_live_xxx', 'read', '1000/min', off(0), 'Active']));
  await post('/admin/data/apikeys', F(['Old key', 'ak_old_xxx', 'read', '100/min', off(-30), 'Revoked']));
  page = await html('/admin/integrations/api-keys');
  assert.equal(kpi(page, 'Active Keys'), '1'); assert.equal(kpi(page, 'Revoked'), '1');
});

test('ports are computed from entered rows only', async () => {
  // ports: [Port, Country, Vessels in Port, Avg Dwell (days), Congestion, Status]
  await post('/admin/data/ports', F(['Douala', 'Cameroon', '12', '4', 'Medium', 'Active']));
  await post('/admin/data/ports', F(['Kribi', 'Cameroon', '3', '2', 'Low', 'Active']));
  const sp = await html('/admin/international/sea-ports');
  assert.equal(kpi(sp, 'Vessels in Port'), '15'); assert.ok(kpi(sp, 'Avg. Dwell').startsWith('3.0'));
});

test('finance figures come from invoices, payouts and expenses', async () => {
  const u = Date.now().toString().slice(-6); const now = new Date().toISOString();
  const c = await models.Customer.create({ code: 'R' + u, name: 'Fin Cust ' + u, phone: '+237600000999', city: 'Douala', kyc_status: 'Verified', status: 'Active' });
  const sh = await models.Shipment.create({ number: 'TRP-R' + u, customer_id: c.id, service: 'Road Freight', origin: 'A', destination: 'B', value: 1, status: 'Delivered' });
  await models.sequelize.query('INSERT INTO invoices (number, customer_id, shipment_id, issued_on, due_on, amount, paid, created_at, updated_at) VALUES (:n, :c, :s, :d, :due, 1000000, 0, :t, :t)', { replacements: { n: 'INV-R' + u, c: c.id, s: sh.id, d: off(-60), due: off(-45), t: now } });
  const revenue = Number((await sql('SELECT COALESCE(SUM(amount), 0) AS v FROM invoices WHERE deleted_at IS NULL'))[0].v);
  const page = await html('/admin/reports/revenue-reports');
  const payouts = Number((await sql('SELECT COALESCE(SUM(gross - commission), 0) AS v FROM transporter_payouts WHERE deleted_at IS NULL'))[0].v) + Number((await sql('SELECT COALESCE(SUM(allowance + bonus), 0) AS v FROM driver_payouts WHERE deleted_at IS NULL'))[0].v);
  assert.equal(Number(kpi(page, 'Gross Profit').replace(/,/g, '')), Math.round(revenue - payouts), 'currency KPIs display rounded whole-unit XAF amounts');
  const rp = await html('/admin/finance/receivables-payables');
  assert.ok(/\d+(\.\d)? d/.test(kpi(rp, 'DSO')), 'DSO computed from receivables and recent revenue');
  const age = await html('/admin/finance/receivables-payables'); assert.ok(age.includes('31–60 d') || age.includes('Ageing'), 'ageing chart present');
  const health = await html('/admin/monitoring/system-health');
  assert.match(kpi(health, 'Memory'), /%$/); assert.ok(/Requests/.test(health));
});
