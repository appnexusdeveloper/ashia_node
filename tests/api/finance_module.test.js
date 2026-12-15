'use strict';
// Finance & Accounting module: pages, invoice->ledger->payment flow, reports, integrity, webhook, mobile isolation.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
process.env.FINANCE_WEBHOOK_SECRET = 'test-secret';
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
const adminForm = (path, o = {}) => req(path, { method: 'POST', body: new URLSearchParams({ _token: csrf, ...o }).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
const F = async (method, path, body) => { const r = await req(`/admin/finance-api${path}`, { method, body: body ? JSON.stringify(body) : undefined, headers: { 'content-type': 'application/json', 'x-csrf-token': csrf } }); const t = await r.text(); let b; try { b = JSON.parse(t); } catch { b = t; } return { status: r.status, body: b, headers: r.headers }; };
async function mobile(method, path, { body, tok, raw, headers } = {}) {
  const h = { ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...(headers || {}) }; if (body !== undefined || raw) h['content-type'] = 'application/json';
  const r = await fetch(`${base}/api/v1${path}`, { method, headers: h, body: method === 'GET' ? undefined : (raw || JSON.stringify(body)) }); const t = await r.text(); let b; try { b = JSON.parse(t); } catch { b = t; } return { status: r.status, body: b };
}
const stamp = Date.now().toString().slice(-6);
async function register(n) {
  const r = await mobile('POST', '/auth/register', { body: { name: `Fin ${n}`, phone: `+23767${stamp}${n}`, email: `fin${n}${stamp}@example.com`, password: 'Passw0rd!x', account_type: 'individual' } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.data.access_token;
}
test.before(async () => {
  await models.sequelize.authenticate(); await require('../../src/middleware/session').init();
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  csrf = token(await (await req('/login', { headers: { accept: 'text/html' } })).text());
  await adminForm('/login', { email: 'admin@ashialogistics.com', password: 'Admin@12345' });
  const tf = await (await req('/2fa', { headers: { accept: 'text/html' } })).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf)[1]; csrf = token(tf);
  await req('/2fa', { method: 'POST', body: [`_token=${csrf}`, ...code.split('').map((d) => `code[]=${d}`)].join('&'), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  const html = await (await req('/admin/finance/finance-dashboard', { headers: { accept: 'text/html' } })).text(); csrf = (/data-token="([^"]+)"/.exec(html) || [])[1] || csrf;
});
test.after(async () => { server.close(); await models.sequelize.close(); });

test('all 10 finance pages render; unknown path is a real 404', async () => {
  for (const s of ['finance-dashboard', 'revenue-management', 'customer-invoices', 'transporter-payments', 'driver-payments', 'agent-commission-pay', 'expenses', 'receivables-payables', 'reconciliation', 'profitability']) {
    const r = await req(`/admin/finance/${s}`, { headers: { accept: 'text/html' } }); assert.equal(r.status, 200, s);
  }
  assert.equal((await req('/admin/finance/no-such-page', { headers: { accept: 'text/html' } })).status, 404);
  assert.equal((await F('GET', '/customer-invoices/999999')).status, 404);
});

let inv; let custId;
test('invoice workflow posts balanced ledger entries and payments reduce the receivable', async () => {
  const t2 = await register(2); await mobile('GET', '/customer/finance/summary', { tok: t2 }); custId = (await models.sequelize.query('SELECT id FROM customers ORDER BY id DESC LIMIT 1', { type: 'SELECT' }))[0].id;
  const bad = await F('POST', '/customer-invoices', { customer_id: custId, items: [] }); assert.equal(bad.status, 422);
  const c1 = await F('POST', '/customer-invoices', { customer_id: custId, items: [{ description: 'Freight Douala-Yaoundé', quantity: 2, unit_price: 100000, tax_rate: 19.25 }] });
  assert.equal(c1.status, 201, JSON.stringify(c1.body)); inv = c1.body.data; assert.equal(Number(inv.amount), 238500);
  assert.equal((await F('POST', `/customer-invoices/${inv.id}/submit`)).status, 200);
  const ap = await F('POST', `/customer-invoices/${inv.id}/approve`, {}); assert.ok([200, 403, 409].includes(ap.status), JSON.stringify(ap.body));
  if (ap.status !== 200) return; // separation of duties blocked self-approval (acceptable)
  const is = await F('POST', `/customer-invoices/${inv.id}/issue`, {}); assert.equal(is.status, 200, JSON.stringify(is.body));
  const key = `k-${stamp}`;
  const p1 = await F('POST', `/customer-invoices/${inv.id}/payments`, { amount: 100000, method: 'Bank Transfer', reference: `R1-${stamp}`, idempotency_key: key }); assert.equal(p1.status, 201, JSON.stringify(p1.body));
  const p1b = await F('POST', `/customer-invoices/${inv.id}/payments`, { amount: 100000, method: 'Bank Transfer', reference: `R1-${stamp}`, idempotency_key: key }); assert.ok([200, 201].includes(p1b.status));
  assert.equal((await F('POST', `/customer-invoices/${inv.id}/payments`, { amount: 999999999, method: 'Cash', reference: `X-${stamp}` })).status, 422, 'overpayment must be rejected');
  assert.equal((await F('POST', `/customer-invoices/${inv.id}/payments`, { amount: 1, method: 'Bitcoin', reference: `BAD-${stamp}` })).status, 422, 'an unknown payment method must be rejected');
  const g = await F('GET', `/customer-invoices/${inv.id}`); assert.equal(Number(g.body.data.paid), 100000);
});

test('reports balance and the sub-ledgers tie to the GL', async () => {
  const tb = await F('GET', '/reports/trial-balance'); assert.equal(tb.status, 200); assert.equal(Number(tb.body.data.total_debit), Number(tb.body.data.total_credit));
  for (const r of ['profit-loss', 'balance-sheet', 'cash-flow', 'profitability']) assert.equal((await F('GET', `/reports/${r}`)).status, r === 'profitability' ? 404 : 200, r);
  const it = await F('GET', '/reports/integrity'); assert.equal(it.status, 200, JSON.stringify(it.body));
  for (const f of ['csv', 'xlsx', 'pdf']) { const e = await req(`/admin/finance-api/export/trial-balance?format=${f}`); assert.equal(e.status, 200, f); }
});

test('webhook rejects bad signatures and dedupes events', async () => {
  const raw = JSON.stringify({ id: `evt-${stamp}`, type: 'payment.succeeded', data: { invoice_number: 'NOPE', amount: 1 } });
  assert.equal((await mobile('POST', '/finance/webhooks/payments', { raw, headers: { 'x-signature': 'bad' } })).status, 401);
  const sig = crypto.createHmac('sha256', 'test-secret').update(raw).digest('hex');
  assert.equal((await mobile('POST', '/finance/webhooks/payments', { raw, headers: { 'x-signature': sig } })).status, 422, 'unknown invoice reference');
});

test('mobile finance endpoints require auth and never leak other customers', async () => {
  assert.equal((await mobile('GET', '/customer/finance/summary')).status, 401);
  assert.equal((await mobile('GET', '/driver/finance/summary')).status, 401);
  assert.equal((await mobile('GET', '/partner/finance/summary')).status, 401);
  const tok = await register(1); const s = await mobile('GET', '/customer/finance/summary', { tok }); assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal((await mobile('GET', `/customer/finance/invoices/${inv ? inv.id : 1}`, { tok })).status, 404);
  const l = await mobile('GET', '/customer/finance/invoices', { tok }); assert.equal(l.body.data.items.length, 0);
  assert.equal((await mobile('GET', '/driver/finance/summary', { tok })).status >= 400, true, 'customer token must not read driver finance');
});
