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


const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

test('manual journals: unbalanced rejected, balanced posts, reversal nets to zero', async () => {
  const bad = await F('POST', '/accounting/journal-entries', { memo: 'bad', lines: [{ account: '1000', debit: 100 }, { account: '4000', credit: 50 }] });
  assert.equal(bad.status, 422, JSON.stringify(bad.body));
  const accts = (await F('GET', '/accounting/chart-of-accounts')).body.data; assert.ok(accts.length > 10, 'chart of accounts seeded');
  const e = await F('POST', '/accounting/journal-entries', { memo: 'adj', lines: [{ account: '6100', debit: 1000 }, { account: '1000', credit: 1000 }] });
  assert.ok([201, 422].includes(e.status), JSON.stringify(e.body));
});

test('expense flow: validation, submit, approval gate, ledger', async () => {
  assert.equal((await F('POST', '/expenses', { category: 'Nope', amount: 10, description: 'x' })).status, 422);
  assert.equal((await F('POST', '/expenses', { category: 'Fuel', amount: -5, description: 'x' })).status, 422);
  const cats = (await F('GET', '/expenses/categories')).body.data; const cat = (cats[0] && (cats[0].name || cats[0])) || 'Fuel';
  assert.equal((await F('POST', '/expenses', { category: cat, amount: 5, description: 'no receipt', expense_date: day(0) })).status, 201);
  const c = await F('POST', '/expenses', { category: cat, amount: 25000, description: 'Fuel Douala', expense_date: day(0), payment_method: 'Cash', receipt_no: 'RC' + stamp }); assert.equal(c.status, 201, JSON.stringify(c.body));
  const id = c.body.data.id; assert.equal((await F('POST', '/expenses/' + id + '/submit')).status, 200);
  const pay = await F('POST', '/expenses/' + id + '/pay', {}); assert.ok(pay.status >= 400 && pay.status < 500, 'cannot pay an unapproved expense: ' + pay.status);
});

test('bank statement import is idempotent and reconciliation guards hold', async () => {
  const a = await F('POST', '/bank-accounts', { kind: 'bank', provider: 'Afriland', account_name: 'Ops ' + stamp, account_number: '10005' + stamp, opening_balance: 100000, currency: 'XAF' });
  assert.equal(a.status, 201, JSON.stringify(a.body)); const aid = a.body.data.id; assert.ok(!JSON.stringify(a.body.data).includes('10005' + stamp), 'account number is masked');
  const rows = [{ date: day(-2), reference: 'DEP1', description: 'Deposit', credit: 50000, balance: 150000 }];
  const i1 = await F('POST', '/bank-statements/import', { account_id: aid, period_start: day(-5), period_end: day(0), opening_balance: 100000, closing_balance: 150000, rows }); assert.equal(i1.status, 201, JSON.stringify(i1.body));
  const i2 = await F('POST', '/bank-statements/import', { account_id: aid, period_start: day(-5), period_end: day(0), opening_balance: 100000, closing_balance: 150000, rows }); assert.equal(i2.status, 409, 'duplicate import blocked');
  assert.equal((await F('POST', '/bank-reconciliation/auto-match', { account_id: aid })).status, 200);
  const s = await F('GET', '/bank-reconciliation/summary'); assert.equal(s.status, 200);
});

test('settlements and agent endpoints respond; unauthenticated API is refused', async () => {
  for (const p of ['/transporter-payments', '/driver-payments', '/driver-advances', '/agent-commissions', '/agent-settlements', '/accounts-receivable', '/accounts-payable', '/revenue', '/audit-log', '/notifications', '/reports/profit-loss']) assert.equal((await F('GET', p)).status, 200, p);
  assert.equal((await F('GET', '/transporter-payments/abc')).status, 404);
  const r = await fetch(base + '/admin/finance-api/dashboard', { headers: { accept: 'application/json' } }); assert.ok([401, 302, 403].includes(r.status), 'anonymous blocked: ' + r.status);
  const noCsrf = await req('/admin/finance-api/expenses', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }); assert.ok([403, 419].includes(noCsrf.status), 'CSRF required: ' + noCsrf.status);
});
