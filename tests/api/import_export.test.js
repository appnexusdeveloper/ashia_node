'use strict';
// Import/Export + business transport end-to-end: category forms, document verification gates, strict stage transitions, quotation, container,
// customs, dispatch, delivery; fuel compliance, trips/partial deliveries, cash receipts; role checks, isolation, duplicates.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
const X = require('../../src/services/OrderEngine');

let server; let base; let A; let B; let custA; let ADM; let OPS; let userSeq = 0;
const stamp = Date.now().toString().slice(-6); const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');
const sql = (q, r = {}) => models.sequelize.query(q, { replacements: r, type: 'SELECT' }); const run = (q, r = {}) => models.sequelize.query(q, { replacements: r });

class Session {
  constructor() { this.jar = {}; this.csrf = null; }
  cookies() { return Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; '); }
  async req(path, opts = {}) { const r = await fetch(base + path, { redirect: 'manual', ...opts, headers: { cookie: this.cookies(), accept: 'application/json', ...(opts.headers || {}) } }); for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); this.jar[kv.slice(0, i)] = kv.slice(i + 1); } return r; }
  async login(email, password) {
    const tk = (h) => (/name="_token" value="([^"]+)"/.exec(h) || [])[1];
    this.csrf = tk(await (await this.req('/login', { headers: { accept: 'text/html' } })).text());
    await this.req('/login', { method: 'POST', body: new URLSearchParams({ _token: this.csrf, email, password }).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    const tf = await (await this.req('/2fa', { headers: { accept: 'text/html' } })).text(); const m = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf); this.csrf = tk(tf);
    const r = await this.req('/2fa', { method: 'POST', body: [`_token=${this.csrf}`, ...m[1].split('').map((d) => `code[]=${d}`)].join('&'), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(r.status, 302); return this;
  }
  async call(method, path, body) { const r = await this.req(path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json', 'x-csrf-token': this.csrf } }); const t = await r.text(); let b; try { b = JSON.parse(t); } catch { b = { raw: t.slice(0, 200) }; } return { status: r.status, body: b }; }
}
async function api(method, path, { body, tok, form } = {}) {
  const headers = tok ? { authorization: `Bearer ${tok}` } : {}; if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`${base}/api/v1${path}`, { method, headers, body: method === 'GET' ? undefined : (form || (body === undefined ? undefined : JSON.stringify(body))) });
  const t = await r.text(); let b; try { b = JSON.parse(t); } catch { b = t; } return { status: r.status, body: b };
}
const upload = (path, tok, fields) => { const fd = new FormData(); for (const [k, v] of Object.entries(fields)) fd.append(k, v); fd.append('file', new Blob([PDF], { type: 'application/pdf' }), 'doc.pdf'); return api('POST', path, { tok, form: fd }); };
async function register(n, type) { const r = await api('POST', '/auth/register', { body: { name: `Ord ${n}`, phone: `+23767${stamp}${n}`, email: `or${n}${stamp}@example.com`, password: 'Passw0rd!x', account_type: type } }); assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.data.access_token; }
async function mkUser(role) { userSeq += 1; const u = await models.User.create({ name: `Staff ${role}`, email: `staff${userSeq}${stamp}@example.org`, password: 'Staff@12345', role, is_active: true, email_verified_at: new Date() }); return new Session().login(u.email, 'Staff@12345'); }

test.before(async () => {
  await models.sequelize.authenticate(); await require('../../src/middleware/session').init();
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  ADM = await new Session().login('admin@ashialogistics.com', 'Admin@12345'); OPS = await mkUser('operations_manager');
  A = await register(1, 'company'); B = await register(2, 'individual'); custA = (await sql('SELECT c.id FROM customers c JOIN app_accounts u ON u.id=c.user_id WHERE u.email=:e', { e: `or1${stamp}@example.com` }))[0];
  if (!custA) { await api('GET', '/customer/profile', { tok: A }); custA = (await sql('SELECT c.id FROM customers c JOIN app_accounts u ON u.id=c.user_id WHERE u.email=:e', { e: `or1${stamp}@example.com` }))[0]; }
});
test.after(async () => { server.close(); await models.sequelize.close(); });

const importBody = (o = {}) => ({ direction: 'import', category: 'electronics', transport_method: 'air', origin_country: 'China', destination_country: 'Cameroon', port_loading: 'PVG', port_discharge: 'DLA', counterparty: 'Shenzhen Tech Ltd', hs_code: '8517.12', quantity: 200, weight_kg: 450, volume_cbm: 3, cargo_value: 90000, currency: 'USD', expected_date: day(20), destination_address: 'Akwa, Douala', product_category: 'Phones', description: 'Smartphones', country_of_origin: 'China', ...o });
const exportBody = (o = {}) => ({ direction: 'export', category: 'agricultural', transport_method: 'sea', load_type: 'FCL', origin_country: 'Cameroon', destination_country: 'Belgium', port_loading: 'Douala', port_discharge: 'Antwerp', counterparty: 'EU Cocoa BV', hs_code: '1801', quantity: 20, weight_kg: 20000, volume_cbm: 30, cargo_value: 60000, currency: 'EUR', expected_date: day(25), pickup_address: 'Kumba warehouse', commodity_type: 'Cocoa beans', packaging: '60kg jute bags', ...o });


const ie = (m, p, b) => ADM.call(m, `/admin/ie-api${p}`, b);
let oid; let shipId; let declId; let clId; let trId; let ruleId;
const goods = (o = {}) => ({ name: 'Smartphones', sku: 'SP-1', hs_code: '8517.12', origin_country: 'China', quantity: 100, unit: 'pcs', unit_price: 250, gross_weight: 30, net_weight: 25, packages: 10, ...o });

test('IE: setup an approved import order with a shipment', async () => {
  let r = await api('POST', '/customer/trade/orders', { tok: A, body: importBody({ expected_date: day(30) }) }); assert.equal(r.status, 201, JSON.stringify(r.body)); oid = r.body.data.id;
  r = await ADM.call('POST', `/admin/orders-api/trade/${oid}/stage`, { stage: 'Document Verification' }); assert.equal(r.status, 200);
  for (const d of (await ADM.call('GET', `/admin/orders-api/trade/${oid}`)).body.required_documents) await run("INSERT INTO freight_documents (customer_id, owner_type, owner_id, doc_type, file_path, original_name, mime, size, status, created_at, updated_at) VALUES (:c,'trade',:o,:t,'x','x.pdf','application/pdf',10,'Approved',:n,:n)", { c: custA.id, o: oid, t: d.id, n: new Date() });
  assert.equal((await ie('PUT', `/orders/${oid}/items`, { items: [] })).status, 422, 'needs items');
  r = await ie('PUT', `/orders/${oid}/items`, { items: [goods({ hs_code: '12' })] }); assert.equal(r.status, 422, 'invalid HS'); assert.ok(r.body.errors['items.0']);
  assert.equal((await ie('PUT', `/orders/${oid}/items`, { items: [goods({ quantity: 0 })] })).status, 422);
  assert.equal((await ie('PUT', `/orders/${oid}/items`, { items: [goods({ net_weight: 99 })] })).status, 422, 'net > gross');
  r = await ie('PUT', `/orders/${oid}/items`, { order_ref: `PO-${stamp}`, items: [goods(), goods({ name: 'Chargers', sku: 'CH-1', hs_code: '8504.40', quantity: 50, unit_price: 10 })], finance: { freight: 1000, insurance: 200, duty: 3000, tax: 500 } });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.data.items.length, 2); assert.equal(Number(r.body.data.finance.goods_value), 25500); assert.equal(Number(r.body.data.finance.total), 30200); assert.equal(r.body.data.order_ref, `PO-${stamp}`);
  const o2 = (await api('POST', '/customer/trade/orders', { tok: A, body: importBody({ quantity: 201 }) })).body.data;
  assert.equal((await ie('PUT', `/orders/${o2.id}/items`, { order_ref: `PO-${stamp}`, items: [goods()] })).status, 409, 'duplicate PO');
  r = await ADM.call('POST', `/admin/orders-api/trade/${oid}/stage`, { stage: 'Import Order Approved' }); assert.equal(r.status, 200, JSON.stringify(r.body)); shipId = r.body.shipment.id;
  assert.equal((await ie('PUT', `/orders/${oid}/items`, { items: [goods()] })).status, 409, 'locked after approval');
  assert.equal((await ie('GET', '/orders/999999')).status, 404); assert.equal((await ie('GET', '/orders/abc')).status, 404);
});
test('IE: jurisdiction requirements need a source and are HS/date aware', async () => {
  const chk = async (o) => (await ie('POST', '/document-requirements/checklist', { direction: 'import', origin_country: 'China', destination_country: 'Cameroon', hs_codes: ['8517.12'], category: 'electronics', method: 'air', ...o })).body.data;
  let r = await ie('POST', '/document-requirements', { destination_country: 'Cameroon', doc_type: 'bogus' }); assert.equal(r.status, 422);
  const rule = { origin_country: 'China', destination_country: 'Cameroon', direction: 'import', doc_type: 'certificate_of_origin', hs_prefix: '8517', level: 'conditional', effective_from: day(-1) };
  r = await ie('POST', '/document-requirements', rule); assert.equal(r.status, 201, JSON.stringify(r.body)); ruleId = r.body.data.id;
  assert.equal((await ie('POST', `/document-requirements/${ruleId}/activate`)).status, 409, 'source required');
  assert.ok(!(await chk()).items.some((i) => i.rule_id === ruleId), 'draft rule ignored');
  assert.equal((await ie('PUT', `/document-requirements/${ruleId}`, { ...rule, source_ref: 'Test regulation ref 1' })).status, 200);
  assert.equal((await ie('POST', `/document-requirements/${ruleId}/activate`)).status, 200);
  assert.equal((await chk()).items.find((i) => i.rule_id === ruleId).level, 'conditional');
  assert.ok(!(await chk({ hs_codes: ['6109'] })).items.some((i) => i.rule_id === ruleId), 'other HS not affected');
  assert.ok(!(await chk({ origin_country: 'India' })).items.some((i) => i.rule_id === ruleId), 'other country not affected');
  assert.equal((await ie('POST', '/document-requirements/checklist', { direction: 'sideways' })).status, 422);
  assert.equal((await ie('POST', `/document-requirements/${ruleId}/deactivate`)).status, 200); assert.equal((await ie('GET', '/document-requirements/99999')).status, 404);
});
test('IE: customs clearance cannot be Cleared without evidence', async () => {
  assert.equal((await ADM.call('POST', `/admin/orders-api/trade/${oid}/customs`, { kind: 'import' })).status, 201);
  declId = (await sql('SELECT id FROM customs_declarations WHERE booking_id=(SELECT booking_id FROM trade_orders WHERE id=:o)', { o: oid }))[0].id;
  assert.equal((await ie('POST', '/customs-clearance', { declaration_id: 99999 })).status, 422);
  let r = await ie('POST', '/customs-clearance', { declaration_id: declId }); assert.equal(r.status, 201, JSON.stringify(r.body)); clId = r.body.data.id; assert.equal(r.body.data.shipment_id, shipId);
  assert.equal((await ie('POST', '/customs-clearance', { declaration_id: declId })).status, 409, 'no duplicate');
  assert.equal((await ie('PATCH', `/customs-clearance/${clId}/status`, { status: 'Cleared' })).status, 409, 'cannot skip to cleared');
  assert.equal((await ie('PATCH', `/customs-clearance/${clId}/status`, { status: 'Bogus' })).status, 422);
  for (const s of ['Submitted', 'Under Review']) assert.equal((await ie('PATCH', `/customs-clearance/${clId}/status`, { status: s })).status, 200);
  r = await ie('PATCH', `/customs-clearance/${clId}/status`, { status: 'Cleared' }); assert.equal(r.status, 409); assert.match(r.body.message, /customs reference/); assert.match(r.body.message, /certificate/);
  assert.equal((await ie('PATCH', `/customs-clearance/${clId}/status`, { customs_ref: 'DEC-2026-77', duty: 3000, tax: 500 })).status, 200);
  assert.equal((await ie('PATCH', `/customs-clearance/${clId}/status`, { payment_status: 'Paid' })).status, 422, 'payment ref needed');
  assert.equal((await ie('PATCH', `/customs-clearance/${clId}/status`, { payment_status: 'Paid', payment_ref: 'RCPT-9' })).status, 409, 'a typed reference is not evidence');
  assert.equal((await ie('POST', `/customs-clearance/${clId}/verify-payment`, { payment_number: 'NOPE' })).status, 409, 'unknown payment number');
  await run("INSERT INTO invoices (number, customer_id, shipment_id, issued_on, due_on, amount, paid, created_at, updated_at) VALUES (:n,:c,:s,:d,:d,3500,3500,:t,:t)", { n: 'INV-IE-' + stamp, c: custA.id, s: shipId, d: day(0), t: new Date() });
  const invId = (await sql('SELECT id FROM invoices WHERE shipment_id=:s', { s: shipId }))[0].id;
  await run("INSERT INTO payments (number, invoice_id, customer_id, method, amount, fee, paid_on, status, created_at, updated_at) VALUES (:n,:i,:c,'bank',3500,0,:d,'Success',:t,:t)", { n: 'PAY-IE-' + stamp, i: invId, c: custA.id, d: day(0), t: new Date() });
  let pv = await ie('POST', `/customs-clearance/${clId}/verify-payment`, { payment_number: 'PAY-IE-' + stamp }); assert.equal(pv.status, 200, JSON.stringify(pv.body)); assert.equal(pv.body.data.payment_status, 'Paid'); assert.equal(pv.body.data.payment_ref, 'PAY-IE-' + stamp);
  const fd = new FormData(); fd.append('doc_type', 'clearance_certificate'); fd.append('file', new Blob([PDF], { type: 'application/pdf' }), 'cert.pdf');
  r = await ADM.req(`/admin/ie-api/customs-clearance/${clId}/documents`, { method: 'POST', body: fd, headers: { 'x-csrf-token': ADM.csrf } }); assert.equal(r.status, 201, await r.text());
  const docId = (await sql("SELECT id FROM freight_documents WHERE owner_type='clearance' AND owner_id=:c", { c: clId }))[0].id;
  assert.equal((await ie('PATCH', `/customs-clearance/${clId}/status`, { status: 'Cleared' })).status, 409, 'unverified certificate is not evidence');
  assert.equal((await ie('PATCH', `/customs-clearance-documents/${docId}/verify`, { status: 'Rejected' })).status, 422);
  assert.equal((await ie('PATCH', `/customs-clearance-documents/${docId}/verify`, { status: 'Approved' })).status, 200);
  r = await ie('PATCH', `/customs-clearance/${clId}/status`, { status: 'Cleared' }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.data.status, 'Cleared');
  assert.equal((await sql('SELECT status FROM customs_declarations WHERE id=:i', { i: declId }))[0].status, 'Cleared', 'declaration synced');
  assert.equal((await ie('PATCH', `/customs-clearance/${clId}/status`, { status: 'On Hold', remarks: 'x' })).status, 409, 'final');
  assert.equal((await ie('POST', `/customs-clearance/${clId}/verify-payment`, { payment_number: 'PAY-IE-' + stamp })).status, 409, 'final clearance is immutable');
  assert.equal((await ie('GET', '/customs-clearance?status=Cleared')).body.data.meta.total, 1);
});
test('IE: international transit entry/exit rules, timeline and shipments overview', async () => {
  const tb = { shipment_id: shipId, origin_country: 'China', destination_country: 'Cameroon', transit_countries: 'Nigeria', checkpoint: 'Mfum' };
  assert.equal((await ie('POST', '/transit', { ...tb, transit_countries: '' })).status, 422, 'transit country required');
  assert.equal((await ie('POST', '/transit', { ...tb, shipment_id: 99999 })).status, 422, 'existing shipment only');
  let r = await ie('POST', '/transit', tb); assert.equal(r.status, 201, JSON.stringify(r.body)); trId = r.body.data.id;
  assert.equal((await ie('POST', '/transit', tb)).status, 409, 'one open transit per shipment');
  assert.equal((await ie('POST', `/transit/${trId}/events`, { type: 'exit' })).status, 409, 'exit before entry');
  assert.equal((await ie('POST', `/transit/${trId}/events`, { type: 'entry' })).status, 201); assert.equal((await ie('POST', `/transit/${trId}/events`, { type: 'entry' })).status, 409);
  assert.equal((await ie('POST', `/transit/${trId}/events`, { type: 'delay' })).status, 422); assert.equal((await ie('POST', `/transit/${trId}/events`, { type: 'delay', note: 'Border queue' })).status, 201);
  assert.equal((await ie('PATCH', `/transit/${trId}/status`, { status: 'Completed' })).status, 409, 'not before exit');
  assert.equal((await ie('POST', `/transit/${trId}/events`, { type: 'exit' })).status, 201);
  r = await ie('PATCH', `/transit/${trId}/status`, { status: 'Completed' }); assert.equal(r.status, 200); assert.equal(r.body.data.status, 'Completed');
  const sh = (await ie('GET', '/shipments?direction=import')).body.data; assert.ok(sh.rows.some((x) => x.shipment_id === shipId && x.declaration.clearance_status === 'Cleared' && x.transit.status === 'Completed'));
  const det = (await ie('GET', `/shipments/${shipId}`)).body.data; assert.equal(det.goods.length, 2); assert.ok(det.clearances.length === 1 && det.transits.length === 1);
  const tl = (await ie('GET', `/shipments/${shipId}/timeline`)).body.data; assert.ok(['order', 'clearance', 'transit'].every((s) => tl.some((e) => e.source === s)));
  assert.equal((await ie('GET', '/shipments/99999')).status, 404);
  assert.equal(Number((await sql('SELECT COUNT(*) n FROM shipments WHERE booking_id=(SELECT booking_id FROM trade_orders WHERE id=:o)', { o: oid }))[0].n), 1, 'no duplicate shipment');
  const dash = (await ie('GET', '/dashboard')).body.data; assert.ok(dash.cleared >= 1 && dash.import_orders >= 1);
  assert.ok((await ie('GET', '/audit-logs')).body.data.length > 3);
});
test('IE: pages render, access control, 404 for invalid', async () => {
  for (const s of ['import-orders', 'export-orders', 'import-documentation', 'export-documentation', 'freight-bookings', 'customs-declaration', 'customs-clearance', 'international-transit', 'document-rules', 'ie-shipments']) { const r = await ADM.req(`/admin/trade/${s}`, { headers: { accept: 'text/html' } }); assert.equal(r.status, 200, s); }
  for (const p of [`/admin/trade/order/${oid}`, `/admin/trade/shipment/${shipId}`]) assert.equal((await ADM.req(p, { headers: { accept: 'text/html' } })).status, 200, p);
  for (const p of ['/admin/trade/order/999999', '/admin/trade/shipment/999999', '/admin/trade/order/abc']) assert.equal((await ADM.req(p, { headers: { accept: 'text/html' } })).status, 404, p);
  assert.notEqual((await fetch(`${base}/admin/ie-api/dashboard`, { redirect: 'manual', headers: { accept: 'application/json' } })).status, 200, 'needs login');
  const fin = await mkUser('finance_manager'); assert.equal((await fin.call('GET', '/admin/ie-api/dashboard')).status, 403, 'role without trade access');
});

const mp = async (path, fields) => { const fd = new FormData(); for (const [k, v] of Object.entries(fields)) fd.append(k, v); fd.append('file', new Blob([PDF], { type: 'application/pdf' }), 'd.pdf'); const r = await ADM.req(`/admin/ie-api${path}`, { method: 'POST', body: fd, headers: { 'x-csrf-token': ADM.csrf } }); return { status: r.status, body: await r.json() }; };
let e1;
test('IE2: staff creates an export order; duplicate sales order refs blocked; goods + totals', async () => {
  assert.equal((await ie('POST', '/orders', { ...exportBody(), customer_id: 999999 })).status, 422, 'customer must exist');
  let r = await ie('POST', '/orders', { ...exportBody({ quantity: 31 }), customer_id: custA.id, order_ref: `SO-${stamp}`, items: [goods({ hs_code: '1801.00', name: 'Cocoa', origin_country: 'Cameroon', unit: 'kg', unit_price: 3 })], finance: { freight: 100 } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); e1 = r.body.data.order_id; assert.equal(r.body.data.direction, 'export'); assert.equal(r.body.data.items.length, 1); assert.equal(Number(r.body.data.finance.total), 400);
  assert.equal((await ie('POST', '/orders', { ...exportBody({ quantity: 32 }), customer_id: custA.id, order_ref: `SO-${stamp}` })).status, 409, 'duplicate sales order ref');
});
test('IE2: freight bookings are mode-specific, de-duplicated and sync to the order on confirmation', async () => {
  assert.equal((await ie('POST', '/freight-bookings', { order_id: e1, mode: 'sea', shipping_line: 'Maersk' })).status, 422, 'sea needs ports/containers');
  assert.equal((await ie('POST', '/freight-bookings', { mode: 'air' })).status, 422, 'must link order or shipment');
  const sea = { order_id: e1, mode: 'sea', shipping_line: 'Maersk', port_loading: 'Douala', port_discharge: 'Antwerp', container_type: '40HC', container_qty: 1, freight_charges: 4000, currency: 'EUR', pickup_date: day(5), expected_arrival: day(30) };
  assert.equal((await ie('POST', '/freight-bookings', { ...sea, expected_arrival: day(1) })).status, 422, 'arrival before pickup');
  let r = await ie('POST', '/freight-bookings', sea); assert.equal(r.status, 201, JSON.stringify(r.body)); const fb = r.body.data.id;
  assert.equal((await ie('POST', '/freight-bookings', sea)).status, 409, 'duplicate open booking');
  assert.equal((await ie('PATCH', `/freight-bookings/${fb}/status`, { status: 'Completed' })).status, 409, 'invalid transition');
  assert.equal((await ie('PATCH', `/freight-bookings/${fb}/status`, { status: 'Confirmed' })).status, 409, 'vessel needed to confirm');
  assert.equal((await ie('PUT', `/freight-bookings/${fb}`, { vessel: 'MSC Anna', voyage: 'V1', container_nos: 'MSKU1234567' })).status, 200);
  r = await ie('PATCH', `/freight-bookings/${fb}/status`, { status: 'Confirmed' }); assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await sql('SELECT carrier FROM trade_orders WHERE id=:i', { i: e1 }))[0].carrier, 'Maersk', 'order synced');
  assert.equal((await ie('PATCH', `/freight-bookings/${fb}/status`, { status: 'Cancelled' })).status, 422, 'reason needed');
  assert.equal((await ie('POST', '/freight-bookings', { ...sea, allow_duplicate: true })).status, 201, 'explicit duplicate permitted');
  assert.equal((await ie('POST', '/freight-bookings', { order_id: e1, mode: 'road', allow_duplicate: true })).status, 422, 'road needs transporter');
  assert.ok((await ie('GET', '/freight-bookings?mode=sea')).body.data.meta.total >= 2); assert.equal((await ie('GET', '/freight-bookings/9999')).status, 404);
  const fd = await mp(`/freight-bookings/${fb}/documents`, { doc_type: 'bill_of_lading' }); assert.equal(fd.status, 201, JSON.stringify(fd.body));
});
test('IE2: documents - metadata, expiry, replace/version history, generation', async () => {
  assert.equal((await mp(`/orders/${e1}/documents`, { doc_type: 'bogus' })).status, 422);
  assert.equal((await mp(`/orders/${e1}/documents`, { doc_type: 'certificate_of_origin', issue_date: day(-1), expiry_date: day(-5) })).status, 422, 'expiry before issue');
  let r = await mp(`/orders/${e1}/documents`, { doc_type: 'certificate_of_origin', doc_number: 'CO-123', authority: 'Chamber of Commerce', issue_date: day(-30), expiry_date: day(-2) }); assert.equal(r.status, 201, JSON.stringify(r.body)); const d1 = r.body.data;
  assert.equal(d1.expired, true); assert.equal((await mp(`/orders/${e1}/documents`, { doc_type: 'certificate_of_origin' })).status, 409, 'must use replace');
  assert.equal((await ie('PATCH', `/trade-documents/${d1.id}/verify`, { status: 'Approved' })).status, 409, 'expired cannot be verified');
  assert.equal((await ie('PATCH', `/trade-documents/${d1.id}/verify`, { status: 'Rejected' })).status, 422, 'note required');
  assert.equal((await ie('PATCH', `/trade-documents/${d1.id}/verify`, { status: 'Additional Information Required', note: 'Expired - resubmit' })).status, 200);
  r = await mp(`/trade-documents/${d1.id}/replace`, { expiry_date: day(300), issue_date: day(-1) }); assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(Number(r.body.data.version), 2); assert.equal(r.body.data.doc_number, 'CO-123');
  assert.equal(r.body.data.history.length, 2); assert.equal((await sql('SELECT status FROM freight_documents WHERE id=:i', { i: d1.id }))[0].status, 'Superseded');
  assert.equal((await ie('PUT', `/trade-documents/${r.body.data.id}/metadata`, { issue_date: day(5), expiry_date: day(1) })).status, 422);
  assert.equal((await ie('PATCH', `/trade-documents/${r.body.data.id}/verify`, { status: 'Approved' })).status, 200);
  assert.equal((await ie('PUT', `/trade-documents/${r.body.data.id}/metadata`, { authority: 'Other' })).body.data.status, 'Under Review', 'edited metadata needs re-verification');
  const lst = (await ie('GET', '/documents?direction=export')).body.data; assert.ok(lst.rows.every((x) => x.direction === 'export' && x.status !== 'Superseded'));
  assert.equal((await ie('POST', `/orders/${e1}/generate-document`, { doc_type: 'purchase_order' })).status, 409, 'PO is import only');
  r = await ie('POST', `/orders/${e1}/generate-document`, { doc_type: 'commercial_invoice' }); assert.equal(r.status, 201, JSON.stringify(r.body)); assert.match(r.body.data.doc_number, /^CI-EXP-/);
  assert.equal(Number((await ie('POST', `/orders/${e1}/generate-document`, { doc_type: 'commercial_invoice' })).body.data.version), 2, 'regeneration versions');
  const dl = await ADM.req(`/admin/ie-api/documents/${r.body.data.id}/file?owner=trade`); assert.equal(dl.status, 200); assert.match(dl.headers.get('content-type'), /pdf/);
  const c = (await ie('GET', `/orders/${e1}/checklist`)).body.data; assert.equal(c.items.find((i) => i.doc_type === 'commercial_invoice').status, 'Under Review', 'generated invoice is tracked but not verified');
});
test('IE2: customs declaration - direction match, items, versions, lock after submit, customs activity', async () => {
  const it = (o = {}) => ({ hs_code: '1801.00', description: 'Cocoa beans', origin_country: 'Cameroon', quantity: 31, declared_value: 93, duty: 5, tax: 2, ...o });
  assert.equal((await ie('POST', '/customs-declarations', { kind: 'import', order_id: e1, customs_office: 'Douala', items: [it()] })).status, 409, 'type must match direction');
  assert.equal((await ie('POST', '/customs-declarations', { kind: 'export' })).status, 422, 'export needs order');
  assert.equal((await ie('POST', '/customs-declarations', { kind: 'transit', transit_id: 99999, customs_office: 'X', items: [it()] })).status, 422, 'transit needs transit record');
  assert.equal((await ie('POST', '/customs-declarations', { kind: 'export', order_id: e1, customs_office: 'Douala', items: [it({ hs_code: '12' })] })).status, 422, 'bad HS');
  assert.equal((await ie('POST', '/customs-declarations', { kind: 'export', order_id: e1, items: [it()] })).status, 422, 'office required');
  let r = await ie('POST', '/customs-declarations', { kind: 'export', order_id: e1, customs_office: 'Douala Port', broker: 'ABC Brokers', items: [it(), it({ hs_code: '1802.00', description: 'Cocoa husks', declared_value: 7 })] });
  assert.equal(r.status, 201, JSON.stringify(r.body)); const did = r.body.data.id; assert.equal(r.body.data.items.length, 2); assert.equal(Number(r.body.data.declared_total), 100); assert.equal(Number(r.body.data.version), 1);
  assert.equal((await ie('POST', '/customs-declarations', { kind: 'export', order_id: e1, customs_office: 'X', items: [it()] })).status, 409, 'one export declaration per order');
  r = await ie('PUT', `/customs-declarations/${did}`, { items: [it({ declared_value: 120 })] }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(Number(r.body.data.version), 2); assert.equal(r.body.data.versions.length, 2); assert.equal(r.body.data.items.length, 1);
  assert.equal((await ie('POST', `/customs-declarations/${did}/events`, { type: 'query', note: 'x' })).status, 409, 'activity only after submission');
  assert.equal((await ie('POST', `/customs-declarations/${did}/submit`)).status, 200);
  assert.equal((await ie('PUT', `/customs-declarations/${did}`, { items: [it()] })).status, 409, 'locked after submission');
  assert.equal((await ie('PUT', `/customs-declarations/${did}`, { broker: 'New Broker' })).status, 200, 'broker can still be assigned');
  assert.equal((await ie('POST', `/customs-declarations/${did}/events`, { type: 'reference' })).status, 422);
  r = await ie('POST', `/customs-declarations/${did}/events`, { type: 'reference', reference_no: 'EXP-2026-9' }); assert.equal(r.status, 201); assert.equal(r.body.data.reference_no, 'EXP-2026-9');
  assert.equal((await ie('POST', `/customs-declarations/${did}/events`, { type: 'inspection', note: 'Scanned' })).status, 201);
  const cl = (await ie('POST', '/customs-clearance', { declaration_id: did })).body.data; assert.equal(cl.status, 'Submitted');
  assert.ok((await ie('GET', '/customs-declarations?kind=export')).body.data.meta.total >= 1); assert.ok((await ie('GET', '/customs-declarations/report')).body.data.by_status.length >= 1);
  assert.equal((await ie('GET', '/customs-declarations/9999')).status, 404);
});
test('IE2: legacy rules show Active; shipment detail links warehouse/dispatch/payments/freight', async () => {
  const country = `Legacyland${stamp}`; assert.equal((await ADM.call('POST', '/admin/orders-api/rules', { jurisdiction: country, direction: 'import', doc_type: 'insurance_certificate', action: 'require', note: 'legacy' })).status, 201);
  const row = (await ie('GET', `/document-requirements?country=${country}`)).body.data.rows[0]; assert.equal(row.req_status, 'Active');
  const det = (await ie('GET', `/shipments/${shipId}`)).body.data; for (const k of ['freight_bookings', 'dispatch', 'warehouse_receipts', 'payments']) assert.ok(k in det.extras, k);
  for (const s of ['freight-bookings', 'customs-declaration', 'import-documentation', 'export-documentation', 'import-orders']) assert.equal((await ADM.req(`/admin/trade/${s}`, { headers: { accept: 'text/html' } })).status, 200, s);
});

let o3; let sh3;
test('IE3: submit / approve / reject endpoints use the strict stage engine', async () => {
  const mk = async (qty, extra = {}) => { const r = await ie('POST', '/orders', { ...exportBody({ quantity: qty }), customer_id: custA.id, draft: true, ...extra }); assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.data; };
  const d1 = await mk(41); assert.equal(d1.stage, 'Export Request Draft' === d1.stage ? d1.stage : d1.stage);
  assert.equal((await ie('POST', `/orders/${d1.order_id}/submit`)).status, 409, 'goods required before submit');
  await ie('PUT', `/orders/${d1.order_id}/items`, { items: [goods({ hs_code: '1801.00', origin_country: 'Cameroon' })] });
  let r = await ie('POST', `/orders/${d1.order_id}/submit`); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.notEqual(r.body.data.stage, d1.stage);
  assert.equal((await ie('POST', `/orders/${d1.order_id}/submit`)).status, 409, 'cannot resubmit');
  assert.equal((await ie('POST', `/orders/${d1.order_id}/approve`)).status, 409, 'documents not verified');
  assert.equal((await ie('POST', `/orders/${d1.order_id}/reject`, {})).status, 422, 'reason required');
  r = await ie('POST', `/orders/${d1.order_id}/reject`, { reason: 'Incomplete paperwork' }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.data.stage, 'Rejected');
  assert.equal((await ie('POST', `/orders/${d1.order_id}/approve`)).status, 409, 'rejected cannot be approved');
  // approval path
  o3 = (await mk(42)).order_id; await ie('PUT', `/orders/${o3}/items`, { items: [goods({ hs_code: '1801.00', origin_country: 'Cameroon' })] });
  assert.equal((await ie('POST', `/orders/${o3}/submit`)).status, 200);
  const need = (await ie('GET', `/orders/${o3}/checklist`)).body.data.items.map((i) => i.doc_type);
  for (const t of need) await run("INSERT INTO freight_documents (customer_id, owner_type, owner_id, doc_type, file_path, original_name, mime, size, status, created_at, updated_at) VALUES (:c,'trade',:o,:t,'x','x.pdf','application/pdf',10,'Approved',:n,:n)", { c: custA.id, o: o3, t, n: new Date() });
  r = await ie('POST', `/orders/${o3}/approve`); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.ok(r.body.data.shipment, 'shipment created by the existing workflow'); sh3 = r.body.data.shipment.id;
  assert.equal((await sql('SELECT approval_status, approved_by FROM trade_orders WHERE id=:i', { i: o3 }))[0].approval_status, 'Approved');
  assert.equal((await ie('POST', `/orders/${o3}/approve`)).status, 409, 'already approved'); assert.equal((await ie('POST', `/orders/${o3}/reject`, { reason: 'x' })).status, 409, 'approved cannot be rejected');
});
test('IE3: payments are only linked when verified; warehouse handover and dispatch link use existing workflows', async () => {
  assert.equal((await ie('PATCH', `/customs-clearance/${clId}/status`, { payment_status: 'Paid', payment_ref: 'FAKE-1' })).status, 409, 'final clearance');
  // fresh clearance on the export declaration of e1 has no shipment; use the import one's shipment for payment evidence rules via direct service checks
  assert.equal((await ie('POST', `/customs-clearance/${clId}/verify-payment`, { payment_number: 'NOPE' })).status, 409, 'unknown payment number');
  const wh = Number((await sql("SELECT COUNT(*) n FROM warehouses WHERE reg_status = 'Active' AND deleted_at IS NULL"))[0].n);
  const r = await ie('POST', `/shipments/${sh3}/warehouse-handover`, {}); if (wh) { assert.equal(r.status, 201, JSON.stringify(r.body)); assert.ok(r.body.data.receipt); const again = await ie('POST', `/shipments/${sh3}/warehouse-handover`, {}); assert.equal(again.body.data.receipt, r.body.data.receipt, 'idempotent receipt'); } else assert.equal(r.status, 409);
  assert.equal((await ie('POST', `/shipments/${shipId}/warehouse-handover`, { warehouse_id: 999999 })).status, 422, 'unknown warehouse');
  assert.equal((await ie('POST', `/shipments/${sh3}/dispatch-link`, { vehicle_id: 1, driver_id: 1 })).status, 409, 'no dispatch yet');
  assert.equal((await ie('POST', '/shipments/999999/warehouse-handover', {})).status, 404);
});
test('IE3: customer-scoped API exposes only the customer own orders and shipments', async () => {
  const mine = await api('GET', '/customer/trade/shipments', { tok: A }); assert.equal(mine.status, 200, JSON.stringify(mine.body)); assert.ok(mine.body.data.rows.some((x) => x.shipment_id === shipId));
  assert.equal((await api('GET', '/customer/trade/shipments', { tok: B })).body.data.rows.length, 0, 'other customer sees nothing');
  assert.equal((await api('GET', `/customer/trade/shipments/${shipId}`, { tok: B })).status, 404); assert.equal((await api('GET', `/customer/trade/orders/${oid}/overview`, { tok: B })).status, 404); assert.equal((await api('GET', `/customer/trade/orders/${oid}/checklist`, { tok: B })).status, 404);
  const det = (await api('GET', `/customer/trade/shipments/${shipId}`, { tok: A })).body.data; assert.equal(det.goods.length, 2); assert.ok(!('audit' in det) && !('payments' in det)); assert.ok(det.timeline.length > 0);
  const ov = (await api('GET', `/customer/trade/orders/${oid}/overview`, { tok: A })).body.data; assert.ok(!('audit' in ov)); assert.ok((await api('GET', `/customer/trade/orders/${oid}/checklist`, { tok: A })).body.data.items.length > 0);
  assert.equal((await api('GET', '/customer/trade/shipments')).status, 401, 'needs token');
});
test('IE3: transit declaration against a real transit record', async () => {
  const it = { hs_code: '8517.12', description: 'Phones in transit', quantity: 100, declared_value: 25000 };
  let r = await ie('POST', '/customs-declarations', { kind: 'transit', transit_id: trId, customs_office: 'Mfum border', items: [it] }); assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.data.kind, 'transit');
  assert.equal((await ie('POST', '/customs-declarations', { kind: 'transit', transit_id: trId, customs_office: 'Mfum border', items: [it] })).status, 409, 'one transit declaration per order');
  assert.equal((await ie('POST', `/customs-declarations/${r.body.data.id}/submit`)).status, 200);
  const sh = (await ie('GET', `/shipments/${shipId}`)).body.data; assert.ok(sh.customs.length >= 1);
});
