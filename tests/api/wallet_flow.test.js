'use strict';
// Wallets, payment gate, shared customer stage, UTC timeline (round 3).
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');

let server; let base; const jar = {}; let csrf; let A; let B;
const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
async function req(path, opts = {}) {
  const res = await fetch(base + path, { redirect: 'manual', ...opts, headers: { cookie: cookies(), accept: 'application/json', ...(opts.headers || {}) } });
  for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
  return res;
}
const token = (h) => (/name="_token" value="([^"]+)"/.exec(h) || [])[1];
const admin = (path, o = {}) => req(path, { method: 'POST', body: JSON.stringify(o), headers: { 'content-type': 'application/json', 'x-csrf-token': csrf } });
const adminForm = (path, o = {}) => req(path, { method: 'POST', body: new URLSearchParams({ _token: csrf, ...o }).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
const j = async (r) => { const t = await r.text(); try { return JSON.parse(t); } catch { return { raw: t.slice(0, 200) }; } };
async function api(method, path, { body, tok, form } = {}) {
  const headers = tok ? { authorization: `Bearer ${tok}` } : {}; if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`${base}/api/v1${path}`, { method, headers, body: method === 'GET' ? undefined : (form || (body === undefined ? undefined : JSON.stringify(body))) });
  const t = await r.text(); let b; try { b = JSON.parse(t); } catch { b = t; } return { status: r.status, body: b, headers: r.headers };
}
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');
const upload = (path, tok, fields, name = 'a.pdf', data = PDF, type = 'application/pdf') => { const fd = new FormData(); for (const [k, v] of Object.entries(fields)) fd.append(k, v); fd.append('file', new Blob([data], { type }), name); return api('POST', path, { tok, form: fd }); };
const stamp = Date.now().toString().slice(-6); const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
async function register(n, type = 'individual') {
  const r = await api('POST', '/auth/register', { body: { name: `Freight ${n}`, phone: `+23766${stamp}${n}`, email: `fr${n}${stamp}@example.com`, password: 'Passw0rd!x', account_type: type } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.data.access_token;
}
const domestic = () => ({ scope: 'domestic', mode: 'air', trade_type: 'none', category: 'general', origin: 'Douala', destination: 'Yaoundé', origin_airport: 'DLA', destination_airport: 'NSI', pickup_date: day(3), weight_kg: 120, packages: 4, cargo_description: 'Spare parts' });
test.before(async () => {
  await models.sequelize.authenticate(); await require('../../src/middleware/session').init();
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  csrf = token(await (await req('/login', { headers: { accept: 'text/html' } })).text());
  await adminForm('/login', { email: 'admin@ashialogistics.com', password: 'Admin@12345' });
  const tf = await (await req('/2fa', { headers: { accept: 'text/html' } })).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf)[1]; csrf = token(tf);
  await req('/2fa', { method: 'POST', body: [`_token=${csrf}`, ...code.split('').map((d) => `code[]=${d}`)].join('&'), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  const html = await (await req('/admin/bookings/all-bookings', { headers: { accept: 'text/html' } })).text(); csrf = (/data-token="([^"]+)"/.exec(html) || [])[1] || csrf;
  A = await register(1, 'company');
});
test.after(async () => { server.close(); await models.sequelize.close(); });
const air = () => ({ scope: 'international', mode: 'air', trade_type: 'export', category: 'general', origin: 'Douala', destination: 'Mumbai', origin_airport: 'DLA', destination_airport: 'BOM', pickup_date: day(4), weight_kg: 50, packages: 2, cargo_description: 'Cocoa samples', supplier_name: 'Mumbai Foods', origin_country: 'CM', destination_country: 'IN' });
const staff = async (method, path, body) => { const r = await req('/admin/bookings-api' + path, { method, body: body ? JSON.stringify(body) : undefined, headers: { 'x-csrf-token': csrf, ...(body ? { 'content-type': 'application/json' } : {}) } }); const t = await j(r); return { s: r.status, j: t, d: t.data }; };
const wadmin = async (method, path, body) => { const r = await req(path, { method, body: body ? JSON.stringify(body) : undefined, headers: { 'x-csrf-token': csrf, ...(body ? { 'content-type': 'application/json' } : {}) } }); const t = await j(r); return { s: r.status, j: t, d: t.data }; };
let bk; let quote; let custId; let tp;
const setMode = (m) => { process.env.PAYMENT_MODE = m; };

test('A5-A8: generic booking endpoints share one stage, plane icon, creation event, UTC timeline', async () => {
  let r = await api('POST', '/customer/freight/bookings', { tok: A, body: air() }); assert.equal(r.status, 201, JSON.stringify(r.body)); bk = r.body.data;
  const list = (await api('GET', '/customer/bookings', { tok: A })).body.data.items.find((x) => x.id === bk.id);
  assert.equal(list.customer_status, 'Submitted'); assert.ok(list.customer_status_text); assert.equal(list.icon, 'plane');
  let det = (await api('GET', `/customer/bookings/${bk.id}`, { tok: A })).body.data;
  assert.equal(det.customer_status, 'Submitted'); assert.equal(det.icon, 'plane');
  await upload(`/customer/freight/bookings/${bk.id}/documents`, A, { doc_type: 'commercial_invoice' }, 'inv.pdf');
  const up = (await api('GET', `/customer/freight/bookings/${bk.id}`, { tok: A })).body.data; const ad = (await staff('GET', `/${bk.id}`)).d;
  assert.equal(up.customer_status, ad.booking.customer_status, 'customer API and admin show the same stage'); assert.equal(ad.booking.customer_status, 'Submitted');
  assert.ok(ad.history.map((h) => h.action).includes('Booking submitted'), 'creation is in the admin history');
  det = (await api('GET', `/customer/bookings/${bk.id}`, { tok: A })).body.data; const names = det.timeline.map((x) => x.status);
  assert.ok(names.includes('Submitted') && names.includes('Document uploaded'), JSON.stringify(names)); assert.ok(det.timeline.every((x) => /Z$/.test(x.at)), 'UTC ISO with Z');
  assert.deepEqual(det.timeline.map((x) => x.at), [...det.timeline.map((x) => x.at)].sort(), 'sorted by time');
  assert.ok(!JSON.stringify(det.timeline).includes('admin'), 'no staff names in the customer timeline');
  const sea = require('../../src/utils/time'); assert.equal(sea.utcIso('2026-12-05 12:46:42'), '2026-12-05T12:46:42.000Z');
});

test('A9: quote accepted -> Awaiting payment on every endpoint', async () => {
  const d = (await staff('GET', `/${bk.id}`)).d; quote = { id: d.booking.quotation_id };
  assert.equal((await admin(`/admin/quotes/${quote.id}/price`, { base: 300, fuel: 20, handling: 10, vat_rate: 0 })).status, 200);
  assert.equal((await api('GET', `/customer/bookings/${bk.id}`, { tok: A })).body.data.customer_status, 'Quoted');
  assert.equal((await api('POST', `/quotes/${quote.id}/accept`, { tok: A, body: {} })).status, 200);
  const det = (await api('GET', `/customer/bookings/${bk.id}`, { tok: A })).body.data;
  assert.equal(det.customer_status, 'Awaiting payment'); assert.equal(det.payment_required, true); assert.equal(det.balance_due, 330); assert.equal(det.currency, 'USD');
  assert.equal((await api('GET', '/customer/bookings', { tok: A })).body.data.items.find((x) => x.id === bk.id).customer_status, 'Awaiting payment');
  assert.equal((await staff('GET', `/${bk.id}`)).d.booking.customer_status, 'Awaiting payment');
});

test('B1: wallet - balance, ledger, admin credit/debit, test top-up, pay from wallet, refund', async () => {
  custId = (await models.sequelize.query('SELECT customer_id FROM bookings WHERE id=:i', { replacements: { i: bk.id }, type: 'SELECT' }))[0].customer_id;
  setMode('live');
  let w = await api('GET', '/customer/wallet', { tok: A }); assert.equal(w.status, 200); assert.equal(w.body.data.balance, 0); assert.equal(w.body.data.mode, 'live');
  assert.equal((await api('POST', '/customer/wallet/test-topup', { tok: A, body: { amount: 1000 } })).status, 403, 'no self top-up in live mode');
  assert.equal((await wadmin('POST', `/admin/wallets/customer/${custId}/credit`, { amount: 500000, reason: 'Deposit' })).s, 422, 'reference required in live mode');
  setMode('fake');
  assert.equal((await api('GET', '/customer/wallet', { tok: A })).body.data.test_money, true);
  assert.equal((await wadmin('POST', `/admin/wallets/customer/${custId}/credit`, { amount: 100 })).s, 422, 'reason required');
  assert.equal((await wadmin('POST', `/admin/wallets/customer/${custId}/credit`, { amount: -5, reason: 'x' })).s, 422);
  assert.equal((await wadmin('POST', `/admin/wallets/nobody/${custId}/credit`, { amount: 5, reason: 'x' })).s, 404);
  let c = await wadmin('POST', `/admin/wallets/customer/${custId}/credit`, { amount: 100000, reason: 'Test money' }); assert.equal(c.s, 201, JSON.stringify(c.j)); assert.equal(c.d.wallet.balance, 100000);
  assert.equal((await wadmin('POST', `/admin/wallets/customer/${custId}/debit`, { amount: 999999, reason: 'too much' })).s, 409, 'never below 0');
  assert.equal((await api('POST', '/customer/wallet/test-topup', { tok: A, body: { amount: 99999999 } })).status, 422, 'cap');
  assert.equal((await api('POST', '/customer/wallet/test-topup', { tok: A, body: { amount: 400000 } })).status, 201);
  const tx = (await api('GET', '/customer/wallet/transactions', { tok: A })).body.data.items; assert.equal(tx.length, 2); assert.equal(tx[0].note, 'Test top-up (self)'); assert.equal(tx[1].actor_role !== 'customer', true); assert.ok(/Z$/.test(tx[0].created_at));
  // wallet is a payment method, enabled with enough balance
  const m = (await api('GET', '/payments/methods', { tok: A })).body.data.find((x) => x.id === 'wallet'); assert.equal(m.is_enabled, true); assert.match(m.sub_label, /500000|500,000/);
  assert.equal((await api('GET', '/payments/methods')).body.data.find((x) => x.id === 'wallet').is_enabled, false);
  // pay: booking must be approved for an invoice to exist
  await models.sequelize.query("UPDATE bookings SET status='Approved' WHERE id=:i", { replacements: { i: bk.id } });
  let p = await api('POST', '/payments/intents', { tok: A, body: { booking_id: bk.id, method: 'wallet', amount: 100 } }); assert.equal(p.status, 201, JSON.stringify(p.body)); assert.equal(p.body.data.status, 'succeeded');
  const toXaf = (usd) => require('../../src/services/Currencies').convert(usd, 'USD', 'XAF'); const part = await toXaf(100); const rest = await toXaf(230);
  assert.equal(p.body.data.wallet_balance, 500000 - part, 'USD amount converted before debiting the XAF wallet');
  const det = (await api('GET', `/customer/bookings/${bk.id}`, { tok: A })).body.data; assert.equal(det.payment_status, 'PARTIALLY_PAID'); assert.equal(det.balance_due, 230);
  p = await api('POST', '/payments/intents', { tok: A, body: { booking_id: bk.id, method: 'wallet' } }); assert.equal(p.status, 201); assert.equal(p.body.data.wallet_balance, 500000 - part - rest);
  assert.equal((await api('POST', '/payments/intents', { tok: A, body: { booking_id: bk.id, method: 'wallet' } })).status, 409, 'already paid');
  const done = (await api('GET', `/customer/bookings/${bk.id}`, { tok: A })).body.data; assert.equal(done.payment_status, 'FULLY_PAID'); assert.equal(done.balance_due, 0); assert.equal(done.payments.some((x) => x.method === 'Wallet'), true);
  assert.ok((await staff('GET', `/${bk.id}`)).d.history.some((h) => h.action === 'Wallet payment'));
  const low = await api('POST', '/payments/intents', { tok: A, body: { booking_id: bk.id, method: 'wallet', amount: 1 } }); assert.equal(low.status, 409);
  assert.equal((await wadmin('GET', '/admin/wallets-api/list?search=freight')).d.items.some((x) => x.owner_type === 'customer' && x.owner_id === Number(custId)), true);
  assert.match(await (await req('/admin/payments/wallets', { headers: { accept: 'text/html' } })).text(), /TEST MODE/);
  setMode('live');
});

test('B1: payment gate blocks approve / shipment until paid or on credit', async () => {
  const G = require('../../src/services/Wallets'); process.env.ENFORCE_PAYMENT_GATE = '1';
  let r = await api('POST', '/customer/freight/bookings', { tok: A, body: { ...air(), cargo_description: 'Gate test cargo' } }); assert.equal(r.status, 201, JSON.stringify(r.body)); const b2 = r.body.data;
  await models.sequelize.query("UPDATE bookings SET amount=50000, status='Pending Approval' WHERE id=:i", { replacements: { i: b2.id } });
  let g = await G.gate(b2.id); assert.equal(g.blocked, true); assert.equal(g.balance_due, 50000);
  // approval is not payment-gated without an accepted offer (it only sends the booking out); confirming and creating the shipment are
  assert.notEqual((await staff('POST', `/${b2.id}/approve`, { remarks: 'ok' })).s, 409);
  const a1 = await staff('POST', `/${b2.id}/confirm`, { remarks: 'ok' }); assert.equal(a1.s, 409, JSON.stringify(a1.j)); assert.match(a1.j.message, /Payment required/);
  const s1 = await staff('POST', `/${b2.id}/shipment`, {}); assert.equal(s1.s, 409, JSON.stringify(s1.j)); assert.match(s1.j.message, /Payment required/);
  assert.equal((await staff('GET', `/${b2.id}`)).d.payment_gate_reason !== null, true);
  assert.equal((await staff('POST', `/${b2.id}/on-credit`, {})).s, 422, 'reason required');
  const oc = await staff('POST', `/${b2.id}/on-credit`, { reason: 'Trusted account' }); assert.equal(oc.s, 200, JSON.stringify(oc.j));
  assert.equal((await G.gate(b2.id)).blocked, false); assert.ok((await staff('GET', `/${b2.id}`)).d.history.some((h) => h.action === 'Marked on credit'));
  assert.notEqual((await staff('POST', `/${b2.id}/confirm`, { remarks: 'ok' })).s, 409, 'no longer blocked by payment');
  process.env.ENFORCE_PAYMENT_GATE = '0'; await models.sequelize.query('UPDATE bookings SET on_credit=:f WHERE id=:i', { replacements: { f: false, i: b2.id } });
  assert.equal((await G.gate(b2.id)).blocked, false, 'gate can be switched off with ENFORCE_PAYMENT_GATE=0');
});

test('B1: partner wallet, payout credit, refund to wallet', async () => {
  const reg = await api('POST', '/auth/register', { body: { name: `Partner ${stamp}`, phone: `+23767${stamp}9`, email: `pw${stamp}@example.com`, password: 'Passw0rd!x', account_type: 'transporter' } }); assert.equal(reg.status, 201, JSON.stringify(reg.body)); tp = reg.body.data.access_token;
  assert.equal((await api('GET', '/partner/wallet', { tok: tp })).status, 403, 'locked until KYC approval and activation');
  await models.sequelize.query("UPDATE transporters SET status='Active', kyc_status='Approved', onboarding_status='Approved' WHERE user_id=:u", { replacements: { u: reg.body.data.user.id } });
  const pw = await api('GET', '/partner/wallet', { tok: tp }); assert.equal(pw.status, 200, JSON.stringify(pw.body)); assert.equal(pw.body.data.owner_type, 'partner'); const pid = pw.body.data.owner_id;
  assert.equal((await api('GET', '/partner/wallet/transactions', { tok: tp })).status, 200);
  const indiv = (await api('POST', '/auth/register', { body: { name: `Indiv ${stamp}`, phone: `+23766${stamp}8`, email: `iv${stamp}@example.com`, password: 'Passw0rd!x', account_type: 'individual' } })).body.data.access_token;
  assert.equal((await api('GET', '/partner/wallet', { tok: indiv })).status, 403, 'an individual customer is not a partner');
  const cr = await wadmin('POST', `/admin/wallets/partner/${pid}/credit`, { amount: 25000, reason: 'Test payout', reference: 'DEP-1' }); assert.equal(cr.s, 201); assert.equal(cr.d.wallet.balance, 25000);
  const Wl = require('../../src/services/Wallets'); const e = await Wl.move('partner', pid, 'credit', 5000, { source: 'payout', reference: 'TPY-1' }); assert.equal(e.wallet.balance, 30000);
  // refund settled to the customer wallet when the booking was paid from it
  const before = (await Wl.get('customer', custId)).balance;
  await models.sequelize.query("INSERT INTO booking_cancellations (booking_id, request_no, status, reason, refund_eligible, charge_pct, charge_amount, paid_amount, refund_amount, refund_status, created_at, updated_at) VALUES (:b,'CXL-T1','Approved','test',1,0,0,330,330,'Review Required',:n,:n)", { replacements: { b: bk.id, n: new Date() } });
  const rf = await staff('POST', `/${bk.id}/cancellation/refund`, { reference: 'RF-1' }); assert.equal(rf.s, 200, JSON.stringify(rf.j)); assert.equal(Number((await Wl.get('customer', custId)).balance), Number(before) + await require('../../src/services/Currencies').convert(330, 'USD', 'XAF'), 'a USD refund is credited to the XAF wallet in XAF');
});

test('gate on by default: accept -> invoice exists -> approve blocked -> pay from wallet -> approve allowed', async () => {
  process.env.ENFORCE_PAYMENT_GATE = '1'; setMode('fake');
  const G = require('../../src/services/Wallets');
  let r = await api('POST', '/customer/freight/bookings', { tok: A, body: { ...air(), cargo_description: 'Flow gate cargo' } }); assert.equal(r.status, 201, JSON.stringify(r.body)); const b3 = r.body.data;
  const qid = (await staff('GET', `/${b3.id}`)).d.booking.quotation_id;
  assert.equal((await admin(`/admin/quotes/${qid}/price`, { base: 100, vat_rate: 0 })).status, 200);
  assert.equal((await api('POST', `/quotes/${qid}/accept`, { tok: A, body: {} })).status, 200);
  const inv = await models.sequelize.query('SELECT id, amount FROM invoices WHERE booking_id=:b', { replacements: { b: b3.id }, type: 'SELECT' }); assert.equal(inv.length, 1, 'invoice raised when the quote is accepted'); assert.equal(Number(inv[0].amount), 100);
  await models.sequelize.query("UPDATE bookings SET status='Pending Approval' WHERE id=:i", { replacements: { i: b3.id } });
  const blocked = await staff('POST', `/${b3.id}/confirm`, { remarks: 'ok' }); assert.equal(blocked.s, 409, JSON.stringify(blocked.j)); assert.match(blocked.j.message, /Payment required/);
  assert.equal((await G.gate(b3.id)).blocked, true);
  const cid = (await models.sequelize.query('SELECT customer_id FROM bookings WHERE id=:i', { replacements: { i: b3.id }, type: 'SELECT' }))[0].customer_id;
  await wadmin('POST', `/admin/wallets/customer/${cid}/credit`, { amount: 200000, reason: 'Test money' });
  const p = await api('POST', '/payments/intents', { tok: A, body: { booking_id: b3.id, method: 'wallet' } }); assert.equal(p.status, 201, JSON.stringify(p.body));
  assert.equal((await G.gate(b3.id)).blocked, false); assert.notEqual((await staff('POST', `/${b3.id}/confirm`, { remarks: 'ok' })).s, 409);
  process.env.ENFORCE_PAYMENT_GATE = '0'; setMode('live');
});

test('A10/A11/A13/A14: UTF-8 guard, service names, one currency and every operating country on the dashboard', async () => {
  const bad = await api('POST', '/customer/freight/bookings', { tok: A, body: { ...air(), cargo_description: `Cocoa ${String.fromCharCode(0xFFFD)}` } }); assert.equal(bad.status, 422); assert.match(JSON.stringify(bad.body), /UTF-8/);
  const CAD = require('../../src/services/CustomerAppDashboard');
  await models.sequelize.query("INSERT INTO bookings (number, customer_id, service, origin, destination, pickup_date, amount, status, created_at, updated_at) VALUES ('BKG-ENC1',:c,'domestic_road_freight_ftl','Douala','Yaoundé','2027-01-05',1000,'Pending',:t,:t)", { replacements: { c: custId, t: new Date() } });
  const pend = (await CAD.data()).approvals.recent.find((x) => x.number === 'BKG-ENC1'); assert.equal(pend.service, 'Road Freight FTL'); assert.equal(pend.destination, 'Yaoundé');
  const html = await (await req('/admin/dashboard/enterprise-overview', { headers: { accept: 'text/html' } })).text();
  assert.match(html, /Chad/); assert.match(html, /XAF/); assert.doesNotMatch(html, /domestic_road_freight_ftl/); assert.doesNotMatch(html, /\$\d/);
});
