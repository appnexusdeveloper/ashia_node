'use strict';
// Customer freight application end-to-end: register -> bookings (air/sea/import/export) -> admin review -> quotation -> pickup/dispatch ->
// tracking -> customs -> delivery -> POD, plus validation, duplicates, uploads, status transitions and cross-customer isolation.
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
  A = await register(1, 'company'); B = await register(2);
});
test.after(async () => { server.close(); await models.sequelize.close(); });

test('portal page and static assets are served; config endpoints work', async () => {
  const p = await fetch(`${base}/customer`); assert.equal(p.status, 200); assert.match(await p.text(), /Customer Portal/);
  assert.equal((await fetch(`${base}/customer-app/app.js`)).status, 200);
  const c = await api('GET', '/freight/config'); assert.equal(c.status, 200); assert.ok(c.body.data.airports.length && c.body.data.seaports.length && c.body.data.categories.length);
  assert.equal((await api('GET', '/cargo-categories')).body.data.length, 6);
  assert.equal((await api('GET', '/customer/portal-dashboard')).status, 401);
});

let dom; let sea; let imp; let exp;
test('TEST 2-5: air/sea/import/export bookings + validation + duplicate guard', async () => {
  let r = await api('POST', '/customer/freight/bookings', { tok: A, body: { scope: 'domestic', mode: 'sea' } }); assert.equal(r.status, 422);
  r = await api('POST', '/customer/freight/bookings', { tok: A, body: { ...domestic(), pickup_date: day(-2) } }); assert.equal(r.status, 422); assert.ok(r.body.error.field_errors.pickup_date);
  r = await api('POST', '/customer/freight/bookings', { tok: A, body: { ...domestic(), mode: 'sea' } }); assert.equal(r.status, 422, 'domestic sea refused');
  r = await api('POST', '/customer/freight/bookings', { tok: A, body: domestic() }); assert.equal(r.status, 201, JSON.stringify(r.body)); dom = r.body.data; assert.match(dom.number, /^BKG-/); assert.equal(dom.status, 'Pending');
  r = await api('POST', '/customer/freight/bookings', { tok: A, body: domestic() }); assert.equal(r.status, 409, 'duplicate submission');
  r = await api('POST', '/customer/freight/bookings', { tok: A, body: { scope: 'international', mode: 'sea', trade_type: 'import', category: 'general', origin: 'Shanghai', destination: 'Douala', load_type: 'FCL', container_size: '40HC', volume_cbm: 60, port_of_loading: 'Shanghai', port_of_discharge: 'Douala', pickup_date: day(5), weight_kg: 18000, packages: 300, cargo_description: 'Textiles', supplier_name: 'Shanghai Textile Co', origin_country: 'China', destination_country: 'Cameroon' } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); sea = r.body.data;
  r = await api('POST', '/customer/freight/bookings', { tok: A, body: { scope: 'international', mode: 'air', trade_type: 'import', category: 'electronics', origin: 'Dubai', destination: 'Douala', origin_airport: 'DXB', destination_airport: 'DLA', pickup_date: day(4), weight_kg: 300, packages: 20, cargo_description: 'Laptops', supplier_name: 'Dubai Tech', origin_country: 'UAE', destination_country: 'Cameroon', hs_code: '8471.30' } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); imp = r.body.data; assert.ok(imp.required_documents.some((d) => d.id === 'import_permit') && imp.required_documents.some((d) => d.id === 'conformity'));
  r = await api('POST', '/customer/freight/bookings', { tok: A, body: { scope: 'international', mode: 'sea', trade_type: 'export', category: 'agricultural', origin: 'Douala', destination: 'Antwerp', load_type: 'LCL', volume_cbm: 22, port_of_loading: 'Douala', port_of_discharge: 'Antwerp', pickup_date: day(6), weight_kg: 9000, packages: 150, cargo_description: 'Cocoa beans', supplier_name: 'EU Buyer', origin_country: 'Cameroon', destination_country: 'Belgium' } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); exp = r.body.data; assert.ok(exp.required_documents.some((d) => d.id === 'phytosanitary' && d.label));
  r = await api('POST', '/customer/freight/bookings', { tok: A, body: { ...domestic(), origin_airport: 'DLA', hs_code: 'x', trade_type: 'import' } }); assert.equal(r.status, 422);
});

test('document upload validation, listing filters + pagination', async () => {
  let r = await upload(`/customer/freight/bookings/${imp.id}/documents`, A, { doc_type: 'commercial_invoice' }, 'inv.pdf'); assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.ok(!r.body.data.missing_documents.includes('commercial_invoice'));
  r = await upload(`/customer/freight/bookings/${imp.id}/documents`, A, { doc_type: 'commercial_invoice' }, 'x.exe', Buffer.from('MZ'), 'application/octet-stream'); assert.equal(r.status, 422);
  r = await upload(`/customer/freight/bookings/${imp.id}/documents`, A, { doc_type: 'commercial_invoice' }, 'fake.pdf', Buffer.from('not a pdf')); assert.equal(r.status, 422, 'content must match type');
  r = await upload(`/customer/freight/bookings/${imp.id}/documents`, A, { doc_type: 'bogus' }); assert.equal(r.status, 422);
  r = await api('GET', '/customer/freight/bookings?per_page=2&page=2&status=Pending', { tok: A }); assert.equal(r.status, 200); assert.equal(r.body.data.meta.per_page, 2); assert.ok(r.body.data.items.length >= 1);
  r = await api('GET', '/customer/freight/bookings?search=Cocoa', { tok: A }); assert.equal(r.status, 200);
});

test('TEST 15: another customer cannot see or touch customer A data', async () => {
  for (const [m, p] of [['GET', `/customer/freight/bookings/${dom.id}`], ['PATCH', `/customer/freight/bookings/${dom.id}`], ['GET', `/customer/bookings/${dom.id}`]]) assert.equal((await api(m, p, { tok: B, body: {} })).status, 404, p);
  assert.equal((await upload(`/customer/freight/bookings/${dom.id}/documents`, B, { doc_type: 'other' })).status, 404);
  const docId = (await models.sequelize.query(`SELECT id FROM freight_documents WHERE owner_type='booking' AND owner_id=${imp.id} LIMIT 1`,{ type: 'SELECT' }))[0].id;
  assert.equal((await api('GET', `/customer/freight/files/${docId}`, { tok: B })).status, 404);
  assert.equal((await api('GET', `/customer/freight/files/${docId}`, { tok: A })).status, 200);
  assert.equal((await api('GET', '/customer/freight/bookings', { tok: B })).body.data.items.length, 0);
  assert.equal((await api('POST', '/customer/customs', { tok: B, body: { booking_id: imp.id } })).status, 404);
});

test('TEST 6-7: admin review (info/reject/approve), quotation, customer accepts', async () => {
  let r = await admin(`/admin/workflow/bookings/${exp.id}/review`, { action: 'reject' }); assert.equal(r.status, 422, 'reason required');
  r = await admin(`/admin/workflow/bookings/${exp.id}/review`, { action: 'request_info', note: 'Upload the export permit' }); assert.equal(r.status, 200, JSON.stringify(await j(r)));
  assert.equal((await api('GET', `/customer/freight/bookings/${exp.id}`, { tok: A })).body.data.info_request, 'Upload the export permit');
  assert.ok((await api('GET', '/customer/notifications', { tok: A })).body.data.items.some((n) => /Additional information/.test(n.title)));
  r = await upload(`/customer/freight/bookings/${exp.id}/documents`, A, { doc_type: 'export_permit' }); assert.equal(r.body.data.status, 'Pending', 'answering info returns booking to review');
  r = await admin(`/admin/workflow/bookings/${exp.id}/review`, { action: 'reject', note: 'Prohibited route' }); assert.equal(r.status, 200);
  assert.equal((await api('GET', `/customer/freight/bookings/${exp.id}`, { tok: A })).body.data.status, 'Rejected');
  assert.equal((await api('PATCH', `/customer/freight/bookings/${exp.id}`, { tok: A, body: { weight_kg: 5 } })).status, 409, 'rejected booking not editable');
  assert.equal((await admin(`/admin/workflow/bookings/${exp.id}/review`, { action: 'reject', note: 'again' })).status, 409);
  for (const b of [dom, sea, imp]) {
    r = await adminForm(`/admin/workflow/bookings/${b.id}/approve`); assert.equal(r.status, 200, JSON.stringify(await j(r)));
    assert.equal(await models.Shipment.count({ where: { booking_id: b.id } }), 0, 'staff approval waits for customer confirmation');
  }
  assert.equal((await api('GET', `/customer/freight/bookings/${dom.id}`, { tok: A })).body.data.status, 'Approved', 'customer sees admin status');
  r = await admin(`/admin/workflow/bookings/${dom.id}/quotation`, { lines: { freight: 0 }, valid_until: day(10) }); assert.equal(r.status, 422);
  r = await admin(`/admin/workflow/bookings/${dom.id}/quotation`, { lines: { freight: 100000, pickup: 5000, packaging: 3000, handling: 2000, customs: 0, insurance: 4000, additional: 1000, taxes: 15000 }, currency: 'XAF', valid_until: day(10), terms: 'Net 7' });
  assert.equal(r.status, 201, JSON.stringify(await j(r)));
  const bk = (await api('GET', `/customer/freight/bookings/${dom.id}`, { tok: A })).body.data; assert.equal(bk.quotations.length, 1); assert.equal(bk.quotations[0].amount, 130000); assert.equal(bk.quotations[0].lines.insurance, 4000);
  assert.equal((await api('POST', `/quotes/${bk.quotations[0].id}/accept`, { tok: B })).status, 404, 'other customer cannot accept');
  assert.equal((await api('POST', `/quotes/${bk.quotations[0].id}/accept`, { tok: A, body: {} })).status, 200);
  assert.equal((await api('POST', `/quotes/${bk.quotations[0].id}/accept`, { tok: A, body: {} })).status, 409, 'cannot accept twice');
  // Quote acceptance is the customer's confirmation in this legacy customer-freight flow.
  for (const freightBooking of [sea, imp]) {
    r = await admin(`/admin/workflow/bookings/${freightBooking.id}/quotation`, { lines: { freight: 100000, pickup: 5000, packaging: 3000, handling: 2000, customs: 0, insurance: 4000, additional: 1000, taxes: 15000 }, currency: 'XAF', valid_until: day(10), terms: 'Net 7' });
    assert.equal(r.status, 201, JSON.stringify(await j(r)));
    const [quote] = await models.sequelize.query("SELECT id FROM quotations WHERE booking_id=:b AND status='Approved' ORDER BY id DESC", { replacements: { b: freightBooking.id }, type: 'SELECT' }); assert.ok(quote);
    assert.equal((await api('POST', `/quotes/${quote.id}/accept`, { tok: A, body: {} })).status, 200);
  }
});

let ship;
test('TEST 8-10,12-14: dispatch with transporter/vehicle/driver, tracking events, delivery schedule, POD, timeline', async () => {
  const s = await models.Shipment.findOne({ where: { booking_id: dom.id } }); assert.ok(s, 'shipment created on approval'); ship = s;
  const t = await models.Transporter.create({ code: 'FT' + stamp, name: 'Freight Transport ' + stamp, country: 'Cameroon', rating: 4, status: 'Active' });
  const v = await models.Vehicle.create({ plate: 'FR-' + stamp, type: 'Truck', transporter_id: t.id, capacity: '10 t', location: 'Douala', status: 'Available' });
  const d = await models.Driver.create({ code: 'FD' + stamp, name: 'Freight Driver', phone: '+237611111112', licence: 'F' + stamp, rating: 4, status: 'Available' });
  let r = await adminForm(`/admin/workflow/shipments/${s.id}/dispatch`, { transporter_id: t.id, vehicle_id: v.id, driver_id: d.id }); assert.equal(r.status, 201, JSON.stringify(await j(r)));
  r = await api('POST', `/customer/shipments/${s.id}/pickup-schedule`, { tok: A, body: { pickup_date: day(-1) } }); assert.equal(r.status, 422);
  r = await api('POST', `/customer/shipments/${s.id}/pickup-schedule`, { tok: A, body: { pickup_date: day(2), window: 'morning' } }); assert.equal(r.status, 200);
  assert.equal((await api('POST', `/customer/shipments/${s.id}/pickup-schedule`, { tok: B, body: { pickup_date: day(2) } })).status, 404);
  r = await api('GET', `/customer/deliveries/${s.id}`, { tok: A }); assert.equal(r.body.data.assignment.driver, 'Freight Driver'); assert.equal(r.body.data.assignment.vehicle, 'FR-' + stamp); assert.equal(r.body.data.assignment.transporter, 'Freight Transport ' + stamp);
  assert.equal((await admin(`/admin/workflow/shipments/${s.id}/location`, { location: '' })).status, 422);
  r = await admin(`/admin/workflow/shipments/${s.id}/location`, { location: 'Edéa checkpoint', milestone: 'Passed checkpoint' }); assert.equal(r.status, 200, JSON.stringify(await j(r)));
  assert.equal((await adminForm(`/admin/workflow/shipments/${s.id}/status`, { status: 'In Transit' })).status, 200);
  let tr = await api('GET', `/shipments/track/${dom.number}`); assert.equal(tr.status, 200, 'track by booking reference'); assert.equal(tr.body.data.current_location, 'Edéa checkpoint'); assert.equal(tr.body.data.status, 'In Transit');
  tr = await api('GET', `/shipments/track/${s.number}`); assert.ok(tr.body.data.events.length >= 3); assert.equal((await api('GET', '/shipments/track/NOPE-1')).status, 404);
  assert.equal((await api('POST', `/customer/shipments/${s.id}/delivery-schedule`, { tok: A, body: { delivery_date: day(4) } })).status, 422, 'address required');
  r = await api('POST', `/customer/shipments/${s.id}/delivery-schedule`, { tok: A, body: { delivery_date: day(4), window: 'afternoon', delivery_address: 'Bastos, Yaoundé', instructions: 'Call on arrival' } }); assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await adminForm(`/admin/workflow/shipments/${s.id}/deliver`, { receiver_name: 'J. Mbarga', customer_rating: 5 }); assert.equal(r.status, 200, JSON.stringify(await j(r)));
  assert.equal((await api('POST', `/customer/shipments/${s.id}/delivery-schedule`, { tok: A, body: { delivery_date: day(5), delivery_address: 'x' } })).status, 409, 'delivered cannot be rescheduled');
  r = await api('GET', `/customer/deliveries/${s.id}`, { tok: A }); assert.equal(r.body.data.status, 'Delivered'); assert.equal(r.body.data.receiver_name, 'J. Mbarga');
  assert.equal((await api('GET', `/customer/shipments/${s.id}/pod`, { tok: A })).status, 200);
  assert.equal((await api('GET', `/customer/deliveries/${s.id}`, { tok: B })).status, 404);
  const dash = (await api('GET', '/customer/portal-dashboard', { tok: A })).body.data; assert.equal(dash.cards.delivered, 1); assert.ok(dash.cards.total_bookings >= 4);
  assert.equal((await api('GET', '/customer/portal-dashboard?from=2099-01-01', { tok: A })).body.data.cards.total_bookings, 0, 'date filter');
  assert.equal((await api('GET', '/customer/portal-dashboard', { tok: B })).body.data.cards.total_bookings, 0);
});

test('TEST 11: customs clearance request -> documents -> admin updates -> cleared', async () => {
  let r = await api('POST', '/customer/customs', { tok: A, body: { booking_id: dom.id } }); assert.equal(r.status, 422, 'domestic not eligible');
  r = await api('POST', '/customer/customs', { tok: A, body: { booking_id: sea.id } }); assert.equal(r.status, 201, JSON.stringify(r.body)); const cu = r.body.data; assert.equal(cu.status, 'Requested'); assert.equal(cu.kind, 'import');
  assert.equal((await api('POST', '/customer/customs', { tok: A, body: { booking_id: sea.id } })).status, 409, 'duplicate');
  r = await admin(`/admin/workflow/customs/${cu.id}`, { status: 'Cleared' }); assert.equal(r.status, 409, 'cannot skip to Cleared');
  r = await admin(`/admin/workflow/customs/${cu.id}`, { missing_docs: 'Import permit, Packing list', charges: 85000, currency: 'XAF' }); assert.equal(r.status, 200, JSON.stringify(await j(r)));
  r = await api('GET', `/customer/customs/${cu.id}`, { tok: A }); assert.equal(r.body.data.status, 'Documents Pending'); assert.deepEqual(r.body.data.pending_documents, ['Import permit', 'Packing list']); assert.equal(r.body.data.charges, 85000);
  r = await upload(`/customer/customs/${cu.id}/documents`, A, { doc_type: 'import_permit' }); assert.equal(r.status, 201); assert.equal(r.body.data.status, 'Requested');
  assert.equal((await upload(`/customer/customs/${cu.id}/documents`, B, { doc_type: 'import_permit' })).status, 404);
  assert.equal((await admin(`/admin/workflow/customs/${cu.id}`, { status: 'In Progress' })).status, 200);
  assert.equal((await admin(`/admin/workflow/customs/${cu.id}`, { status: 'Cleared', notes: 'Duties paid' })).status, 200);
  r = await api('GET', `/customer/customs/${cu.id}`, { tok: A }); assert.equal(r.body.data.status, 'Cleared'); assert.ok(r.body.data.completed_at);
  assert.equal((await upload(`/customer/customs/${cu.id}/documents`, A, { doc_type: 'other' })).status, 409);
  assert.ok((await api('GET', '/customer/notifications', { tok: A })).body.data.items.some((n) => /Customs clearance update/.test(n.title)));
  assert.equal((await api('GET', '/customer/customs', { tok: B })).body.data.items.length, 0);
  assert.equal((await api('POST', '/customer/customs', { tok: A, body: { booking_id: imp.id } })).status, 201);
  assert.equal((await api('GET', '/customer/payments/outstanding', { tok: A })).status, 200);
});
test('admin endpoints require a logged-in admin', async () => {
  const r = await fetch(`${base}/admin/workflow/customs/1`, { method: 'POST', redirect: 'manual', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: '{}' });
  assert.ok([302, 401, 403, 419].includes(r.status), String(r.status));
});

test('milestones: forward-only, container validation, visible to customer', async () => {
  const [bk] = await models.sequelize.query("SELECT id FROM bookings WHERE number=:n", { replacements: { n: sea.number }, type: 'SELECT' });
  const s = await models.Shipment.findOne({ where: { booking_id: bk.id } }); assert.ok(s);
  let r = await admin(`/admin/workflow/shipments/${s.id}/milestone`, { milestone: 'Nope' }); assert.equal(r.status, 422);
  r = await admin(`/admin/workflow/shipments/${s.id}/milestone`, { milestone: 'Received at Warehouse', location: 'Douala WH' }); assert.equal(r.status, 200, JSON.stringify(await j(r)));
  assert.equal((await admin(`/admin/workflow/shipments/${s.id}/milestone`, { milestone: 'Pickup Completed' })).status, 409, 'no going back');
  assert.equal((await admin(`/admin/workflow/shipments/${s.id}/milestone`, { milestone: 'Container Assigned', container_no: 'bad' })).status, 422);
  const rr = await admin(`/admin/workflow/shipments/${s.id}/milestone`, { milestone: 'Container Assigned', container_no: 'MSKU1234567', container_type: '40HC' }); assert.equal(rr.status, 200, JSON.stringify(await j(rr)));
  const t = (await api('GET', `/shipments/track/${s.number}`)).body.data; assert.equal(t.milestone, 'Container Assigned'); assert.equal(t.container_no, 'MSKU1234567'); assert.equal(t.current_location, 'Douala WH');
});

test('Smart Warehouse link: Received at Warehouse opens a WMS receipt for the booking', async () => {
  const run = (q, r = {}) => models.sequelize.query(q, { replacements: r });
  const now = new Date(); const code = 'WH' + stamp;
  await run("INSERT INTO warehouses (code, name, reg_status, created_at, updated_at) VALUES (:c,:n,'Active',:t,:t)", { c: code, n: 'Freight WH ' + stamp, t: now });
  const sh = await models.Shipment.findOne({ where: { booking_id: imp.id } }); assert.ok(sh, 'import shipment');
  const r = await admin('/admin/workflow/shipments/' + sh.id + '/milestone', { milestone: 'Received at Warehouse', location: 'Douala WH' });
  const b = await j(r); assert.equal(r.status, 200, JSON.stringify(b)); assert.match(b.warehouse_receipt, /^RCV/);
  await admin('/admin/workflow/shipments/' + sh.id + '/milestone', { milestone: 'Container Assigned', container_no: 'TGHU7654321' });
  const [rc] = await models.sequelize.query('SELECT * FROM wms_receipts WHERE po_ref=:p', { replacements: { p: imp.number }, type: 'SELECT' });
  assert.equal(rc.container_no, 'TGHU7654321'); assert.equal(rc.stage, 'ASN Received'); assert.equal(Number(rc.expected_total), 20);
  const again = await models.sequelize.query('SELECT id FROM wms_receipts WHERE po_ref=:p', { replacements: { p: imp.number }, type: 'SELECT' }); assert.equal(again.length, 1, 'one receipt per booking');
  await run('DELETE FROM wms_receipt_items WHERE receipt_id IN (SELECT id FROM wms_receipts WHERE po_ref=:p)', { p: imp.number }); await run('DELETE FROM wms_receipts WHERE po_ref=:p', { p: imp.number }); await run("DELETE FROM wms_products WHERE sku LIKE 'FRT-%'"); await run('DELETE FROM warehouses WHERE code=:c', { c: code });   // keep the shared test DB clean for the WMS suite
});

test('server-side freight validation: same country/airport, airport-country mismatch, airport lookup filter + country field', async () => {
  const intl = { scope: 'international', mode: 'air', trade_type: 'export', category: 'general', origin: 'Douala', destination: 'Mumbai', origin_airport: 'DLA', destination_airport: 'BOM', pickup_date: day(4), weight_kg: 50, packages: 2, cargo_description: 'Cocoa samples', supplier_name: 'Mumbai Foods', origin_country: 'CM', destination_country: 'IN' };
  const bad = async (patch, key) => { const r = await api('POST', '/customer/freight/bookings', { tok: A, body: { ...intl, ...patch } }); assert.equal(r.status, 422, JSON.stringify(r.body)); assert.ok(r.body.error.field_errors[key], `${key} expected in ${JSON.stringify(r.body.error.field_errors)}`); };
  await bad({ destination_country: 'CM' }, 'destination_country');
  await bad({ destination_airport: 'DLA' }, 'destination_airport');
  await bad({ destination_airport: 'NDJ' }, 'destination_airport');
  await bad({ supplier_name: '' }, 'supplier_name');
  await bad({ origin_country: '' }, 'origin_country');
  const r = await api('GET', '/airports?country=IN'); assert.equal(r.status, 200);
  assert.ok(r.body.data.length > 0 && r.body.data.every((a) => a.country === 'IN'), 'only Indian airports');
  assert.ok(r.body.data.some((a) => a.code === 'BOM'));
});
