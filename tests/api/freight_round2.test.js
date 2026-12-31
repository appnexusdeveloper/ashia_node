'use strict';
// Air freight round 2: admin documents, price breakdown, VAT, history, customer status, payment mode / payer validation.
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
const staff = async (method, path, body) => { const r = await req('/admin/bookings-api' + path, { method, body: body ? JSON.stringify(body) : undefined, headers: { 'x-csrf-token': csrf, ...(body ? { 'content-type': 'application/json' } : {}) } }); const t = await j(r); return { s: r.status, j: t, d: t.data }; };
const air = () => ({ scope: 'international', mode: 'air', trade_type: 'export', category: 'general', origin: 'Douala', destination: 'Mumbai', origin_airport: 'DLA', destination_airport: 'BOM', pickup_date: day(4), weight_kg: 50, packages: 2, cargo_description: 'Cocoa samples', supplier_name: 'Mumbai Foods', origin_country: 'CM', destination_country: 'IN' });
let bk; let quote;

test('admin sees customer uploads with a real per-document state', async () => {
  let r = await api('POST', '/customer/freight/bookings', { tok: A, body: air() }); assert.equal(r.status, 201, JSON.stringify(r.body)); bk = r.body.data;
  assert.equal(bk.customer_status, 'Submitted');
  let d = (await staff('GET', `/${bk.id}`)).d;
  assert.ok(d.required_documents.length >= 1); assert.ok(d.required_documents.every((x) => x.state === 'missing' && x.status === 'Missing' && x.file_url === null), 'nothing uploaded yet: all missing, none rejected');
  assert.equal(d.documents.length, 0);
  r = await upload(`/customer/freight/bookings/${bk.id}/documents`, A, { doc_type: 'commercial_invoice' }, 'TEST_commercial_invoice.pdf'); assert.equal(r.status, 201, JSON.stringify(r.body));
  d = (await staff('GET', `/${bk.id}`)).d;
  assert.equal(d.documents.length, 1); assert.equal(d.documents[0].doc_type, 'Commercial Invoice'); assert.equal(d.documents[0].original_name, 'TEST_commercial_invoice.pdf'); assert.equal(d.documents[0].uploaded_by, 'Customer');
  const ci = d.required_documents.find((x) => x.doc_type === 'Commercial Invoice'); assert.equal(ci.state, 'uploaded_pending'); assert.ok(ci.file_url && ci.document_id);
  assert.ok(d.required_documents.filter((x) => x !== ci).every((x) => x.state === 'missing'));
  const file = await req(`/admin/bookings-api/${bk.id}/documents/${ci.document_id}/file?inline=1`, { headers: { 'x-csrf-token': csrf } }); assert.equal(file.status, 200); assert.equal(file.headers.get('content-type'), 'application/pdf');
  assert.equal((await staff('GET', `/${bk.id}/documents`)).d.length, 1);
  // staff verify / reject the customer's file
  let v = await staff('POST', `/${bk.id}/documents/${ci.document_id}/verify`, { status: 'Rejected' }); assert.equal(v.s, 422, 'reason required');
  v = await staff('POST', `/${bk.id}/documents/${ci.document_id}/verify`, { status: 'Rejected', note: 'Blurry scan' }); assert.equal(v.s, 200, JSON.stringify(v.j));
  assert.equal((await staff('GET', `/${bk.id}`)).d.required_documents.find((x) => x.doc_type === 'Commercial Invoice').state, 'rejected');
  v = await staff('POST', `/${bk.id}/documents/${ci.document_id}/verify`, { status: 'Verified' }); assert.equal(v.s, 200, JSON.stringify(v.j));
  assert.equal((await staff('GET', `/${bk.id}`)).d.required_documents.find((x) => x.doc_type === 'Commercial Invoice').state, 'verified');
  assert.equal((await api('GET', `/customer/freight/bookings/${bk.id}`, { tok: A })).body.data.documents[0].status, 'Approved');
});

test('Price & send keeps the breakdown, links the quotation, defaults VAT to 0% and records history', async () => {
  const p0 = await admin('/admin/quotes/0/price', {}); void p0;
  let d = (await staff('GET', `/${bk.id}`)).d; quote = { id: d.booking.quotation_id }; assert.ok(quote.id);
  const page = await (await req('/admin/quotes/quote-requests', { headers: { accept: 'text/html' } })).text();
  const m = /data-qp-open="(\d+)"[\s\S]*?name="vat_rate"[^>]*value="([\d.]+)"/.exec(page); if (m) assert.equal(m[2], '0', 'VAT pre-filled from the international service (0%)');
  let r = await admin(`/admin/quotes/${quote.id}/price`, { base: 500000, fuel: 50000, handling: 25000, vat_rate: 0, currency: 'USD' }); assert.equal(r.status, 200, JSON.stringify(await j(r)));
  d = (await staff('GET', `/${bk.id}`)).d; const cur = d.pricing.find((x) => x.is_current);
  assert.equal(Number(cur.freight), 500000); assert.equal(Number(cur.additional), 50000); assert.equal(Number(cur.handling), 25000); assert.equal(Number(cur.tax_rate), 0); assert.equal(Number(cur.total), 575000);
  assert.equal(Number(cur.quotation_id), quote.id); assert.deepEqual(cur.line_items.map((x) => [x.code, x.amount]), [['base', 500000], ['fuel', 50000], ['handling', 25000], ['tax', 0]]);
  assert.equal(d.booking.quotation_status, 'Approved'); assert.equal(d.booking.quotation_status_text, 'Quoted');
  assert.equal(d.booking.booking_type_label, 'Air Freight');
  const cb = (await api('GET', `/customer/freight/bookings/${bk.id}`, { tok: A })).body.data; assert.equal(cb.customer_status, 'Quoted'); assert.equal(cb.quotation_status_text, 'Quoted');
  // default VAT for a non-international booking stays 19.25%
  assert.equal(require('../../src/services/FreightAdminSync').defaultVatRate({ scope: 'domestic' }), 19.25);
  assert.equal(require('../../src/services/FreightAdminSync').defaultVatRate({ scope: 'international', mode: 'air' }), 0);
  // list shows the same service name
  const list = (await staff('GET', '?size=100')).d; const row = (list.rows || list.items || list).find((x) => x.id === bk.id); assert.equal(row.booking_type_label, 'Air Freight');
});

test('quote accepted: history, customer status text and stage', async () => {
  const r = await api('POST', `/quotes/${quote.id}/accept`, { tok: A, body: {} }); assert.equal(r.status, 200, JSON.stringify(r.body));
  const cb = (await api('GET', `/customer/freight/bookings/${bk.id}`, { tok: A })).body.data;
  assert.equal(cb.customer_status, 'Awaiting payment'); assert.equal(cb.customer_status_key, 'awaiting_payment'); assert.match(cb.customer_status_text, /Pay now/);
  const list = (await api('GET', '/customer/freight/bookings', { tok: A })).body.data.items.find((x) => x.id === bk.id); assert.equal(list.customer_status, 'Awaiting payment');
  const d = (await staff('GET', `/${bk.id}`)).d; assert.equal(d.booking.customer_status, 'Awaiting payment');
  const acts = d.history.map((h) => h.action); for (const a of ['Document uploaded', 'Quote sent', 'Quote accepted']) assert.ok(acts.includes(a), `${a} in ${acts}`);
  const qa = d.history.find((h) => h.action === 'Quote accepted'); assert.equal(qa.user_role, 'customer'); assert.ok(qa.created_at && qa.user_name);
  assert.equal(d.history.find((h) => h.action === 'Quote sent').user_role, 'super_admin');
  assert.equal(Number(d.pricing.find((x) => x.is_current).quotation_id), quote.id);
});

test('payments: mode flag, mobile-money payer validation, card / bank responses', async () => {
  const m = await api('GET', '/payments/methods'); assert.equal(m.status, 200); assert.ok(m.body.data.every((x) => ['test', 'live'].includes(x.mode) && typeof x.sandbox === 'boolean'));
  assert.deepEqual(m.body.data.find((x) => x.id === 'mobile_money').collects, ['phone', 'operator']);
  const md = (await api('GET', '/payments/mode')).body.data; assert.equal(md.mode, m.body.data[0].mode);
  // admin Payments screens show a TEST MODE banner only in test mode
  const prev = process.env.PAYMENT_MODE;
  process.env.PAYMENT_MODE = 'fake'; assert.match(await (await req('/admin/payments/transactions', { headers: { accept: 'text/html' } })).text(), /TEST MODE/);
  assert.equal((await api('GET', '/payments/mode')).body.data.mode, 'test');
  process.env.PAYMENT_MODE = 'live'; assert.doesNotMatch(await (await req('/admin/payments/transactions', { headers: { accept: 'text/html' } })).text(), /TEST MODE/);
  const inv = await models.sequelize.query('SELECT id FROM invoices WHERE booking_id=:b', { replacements: { b: bk.id }, type: 'SELECT' });
  // approve the booking so an invoice exists
  await models.sequelize.query("UPDATE bookings SET status='Approved' WHERE id=:b", { replacements: { b: bk.id } }); await require('../../src/services/FreightAdminSync').raiseInvoiceIfReady(bk.id); void inv;
  // currency rule: Mobile Money cannot pay a USD booking
  let r = await api('POST', '/payments/intents', { tok: A, body: { booking_id: bk.id, method: 'mobile_money', phone: '+237670000001', operator: 'mtn' } });
  assert.equal(r.status, 422); assert.ok(r.body.error.field_errors.method, JSON.stringify(r.body));
  const setCurrency = async (cu) => { await models.sequelize.query('UPDATE bookings SET currency=:cu WHERE id=:b', { replacements: { cu, b: bk.id } }); await models.sequelize.query('UPDATE invoices SET currency=:cu WHERE booking_id=:b', { replacements: { cu, b: bk.id } }); };
  await setCurrency('XAF');   // the payer (phone / operator) validation applies where Mobile Money is allowed
  r = await api('POST', '/payments/intents', { tok: A, body: { booking_id: bk.id, method: 'mobile_money', phone: '12', operator: 'bogus' } });
  assert.equal(r.status, 422); assert.ok(r.body.error.field_errors.phone && r.body.error.field_errors.operator, JSON.stringify(r.body));
  await setCurrency('USD');
  r = await api('POST', '/payments/intents', { tok: A, body: { booking_id: bk.id, method: 'bank_transfer' } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.data.mode, 'live'); assert.ok(r.body.data.reference); assert.ok('bank_details' in r.body.data); assert.equal(r.body.data.checkout_url, null);
  process.env.PAYMENT_MODE = prev;
});
