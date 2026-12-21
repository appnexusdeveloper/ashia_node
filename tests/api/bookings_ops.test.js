'use strict';
// End-to-end test of Bookings & Requests: menu pages, detail/edit pages, JSON API, lifecycle, approvals, modification/cancellation, shipment + payment integration.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');

let server; let base; let jar = {}; let csrf;
const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
async function req(path, opts = {}) {
  const res = await fetch(base + path, { redirect: 'manual', ...opts, headers: { cookie: cookies(), ...(opts.headers || {}) } });
  for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
  return res;
}
const token = (html) => (/name="_token" value="([^"]+)"/.exec(html) || [])[1];
const urlform = (path, body) => req(path, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
async function login(email, password) {
  jar = {}; const page = await (await req('/login')).text();
  let r = await urlform('/login', new URLSearchParams({ _token: token(page), email, password }).toString()); assert.equal(r.status, 302);
  const tf = await (await req('/2fa')).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf);
  r = await urlform('/2fa', `_token=${token(tf)}&${code[1].split('').map((d) => `code[]=${d}`).join('&')}`); assert.equal(r.status, 302);
  const html = await (await req('/admin/bookings/all-bookings')).text(); csrf = (/data-token="([^"]+)"/.exec(html) || [])[1];
  if (!csrf) csrf = (/data-token="([^"]+)"/.exec(await (await req('/admin/shipments/all-shipments')).text()) || [])[1];
}
async function api(method, path, body, form) {
  const headers = { 'x-csrf-token': csrf, accept: 'application/json' }; if (body && !form) headers['content-type'] = 'application/json';
  const r = await req('/admin/bookings-api' + path, { method, body: body ? (form ? body : JSON.stringify(body)) : undefined, headers });
  const j = await r.json().catch(() => ({})); return { s: r.status, j, d: j.data };
}
const PDF = { data: '%PDF-1.4 test', type: 'application/pdf', name: 'doc.pdf' };
const up = (id, type, file = PDF) => { const f = new FormData(); f.append('doc_type', type); f.append('file', new Blob([file.data], { type: file.type }), file.name); return api('POST', `/${id}/documents`, f, true); };
const stamp = Date.now().toString().slice(-6); const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
let cust; let tr; let veh; let drv; let tr3; let kycBad;
const body = (o = {}) => ({
  customer_id: cust.id, customer_type: 'Business', booking_type: 'Domestic Freight', transport_mode: 'Road', pickup_date: day(1), expected_delivery_date: day(5), priority: 'High',
  pickup: { name: 'Sender', phone: '+237650000001', country: 'Cameroon', state: 'Littoral', city: 'Douala', address: '12 Rue Joss' },
  delivery: { name: 'Receiver', phone: '+237650000002', country: 'Cameroon', state: 'Centre', city: 'Yaoundé', address: '8 Avenue Kennedy' },
  cargo: { description: 'Bags of cement', category: 'Construction Materials', packages: 40, weight: 2000, weight_unit: 'kg', declared_value: 800000 },
  transport: { vehicle_type: 'Medium', load_type: 'FTL' }, pricing: { freight: 250000, loading: 10000, handling: 5000, tax_rate: 19.25, payment_terms: 'Prepaid' }, ...o,
});
const intl = (o = {}) => body({ booking_type: 'International Freight', transport_mode: 'Sea', currency: 'USD', pickup: { name: 'Exporter Desk', phone: '+237650000003', country: 'Cameroon', state: 'Littoral', city: 'Douala', address: 'Port Rd 1' },
  delivery: { name: 'Consignee FR', phone: '+33100000000', country: 'France', state: 'PACA', city: 'Marseille', address: 'Quai 4' }, exporter: { name: 'Exp Co', country: 'Cameroon', address: 'Douala', phone: '+237650000004' }, importer: { name: 'Imp SA', country: 'France', address: 'Marseille', phone: '+33100000001' },
  transport: { incoterm: 'FOB', freight_type: 'FCL', origin_port: 'Douala Port', destination_port: 'Marseille-Fos Port', container_type: '20ft Standard', container_qty: 1 }, pricing: { freight: 900000, tax_rate: 0 }, ...o });
const special = (o = {}) => body({ booking_type: 'Heavy Transport', transport_mode: 'Road', cargo: { description: 'Excavator', category: 'Machinery', special_category: 'Heavy Machinery', packages: 1, weight: 18000, length: 900, width: 300, height: 350, permit_required: true }, transport: { vehicle_type: 'Low-bed Trailer' }, pricing: { freight: 1200000, additional: 150000 }, ...o });
/** Walk a booking Submitted → Approved (as super admin). */
async function toApproved(payload, docs = []) {
  const c = await api('POST', '/manual', payload); assert.equal(c.s, 201, JSON.stringify(c.j)); const id = c.d.id;
  for (const d of docs) assert.equal((await up(id, d)).s, 201);
  assert.equal((await api('POST', `/${id}/review`, { action: 'start' })).s, 200);
  return id;
}
const verifyAll = async (id) => { for (const d of (await api('GET', `/${id}/documents`)).d) assert.equal((await api('POST', `/${id}/documents/${d.id}/verify`, { status: 'Verified' })).s, 200); };

test.before(async () => {
  await models.sequelize.authenticate(); await require('../../src/middleware/session').init();
  await require('../../src/services/wms/core').perms().catch(() => {}); // warm the lazily-seeded WMS permission table so concurrent first requests do not race
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  cust = await models.Customer.create({ code: `BC${stamp}`, name: `Booking Test ${stamp}`, status: 'Active', phone: `+2376${stamp}` });
  tr = await models.Transporter.create({ code: `BT${stamp}`, name: `Elig Tr ${stamp}`, status: 'Active' }); tr3 = await models.Transporter.create({ code: `BK${stamp}`, name: `NoKyc Tr ${stamp}`, status: 'Active' });
  await models.sequelize.query("UPDATE transporters SET kyc_status = 'Approved', onboarding_status = 'Approved' WHERE code = :a", { replacements: { a: tr.code } });
  await models.sequelize.query("UPDATE transporters SET kyc_status = 'Pending', onboarding_status = 'Approved' WHERE code = :a", { replacements: { a: tr3.code } }); kycBad = tr3;
  veh = await models.Vehicle.create({ plate: `BV-${stamp}`, type: 'Medium', transporter_id: tr.id, status: 'Available' }); drv = await models.Driver.create({ code: `BD${stamp}`, name: `Drv ${stamp}`, status: 'Available', transporter_id: tr.id });
  await models.sequelize.query("UPDATE vehicles SET verification_status = 'Verified' WHERE plate = :p", { replacements: { p: veh.plate } });
  const U = models.User; await U.updateOrCreate({ email: 'dispatcher@ashialogistics.com' }, { name: 'Dispatcher', role: 'dispatcher', password: 'Dispatch@12345' });
  await U.updateOrCreate({ email: 'opsmgr@ashialogistics.com' }, { name: 'Ops Manager', role: 'operations_manager', password: 'OpsMgr@12345' });
  await login('admin@ashialogistics.com', 'Admin@12345');
});
test.after(async () => { await new Promise((r) => server.close(r)); });

test('route testing: eight menu pages, detail/edit pages, assets and genuine 404s', async () => {
  for (const s of ['all-bookings', 'create-booking', 'booking-details', 'booking-approval', 'domestic-freight', 'international-booking', 'special-cargo', 'booking-modification']) { const r = await req('/admin/bookings/' + s); assert.equal(r.status, 200, s); const h = await r.text(); assert.match(h, /id="sh-root"/, s); assert.match(h, /\/book\/book\.js/, s); }
  assert.equal((await req('/admin/bookings')).status, 302);
  assert.equal((await req('/admin/bookings/nope')).status, 404);
  assert.equal((await req('/admin/bookings/booking-details/999999')).status, 404);
  assert.equal((await req('/admin/bookings/create-booking/999999/edit')).status, 404);
  assert.equal((await req('/admin/bookings/booking-details/abc')).status, 404);
  assert.equal((await req('/book/book.js')).status, 200); assert.equal((await req('/book/book.css')).status, 200);
  assert.equal((await req('/admin/totally-missing/page')).status, 404);
});

test('API: unauthenticated, unknown routes, bad ids', async () => {
  const saved = jar; jar = {}; const r = await fetch(base + '/admin/bookings-api/', { redirect: 'manual', headers: { accept: 'application/json' } }); assert.ok([302, 401].includes(r.status), `got ${r.status}`); jar = saved;
  assert.equal((await api('GET', '/not/a/route')).s, 404); assert.equal((await api('GET', '/abc')).s, 404); assert.equal((await api('GET', '/999999')).s, 404);
  assert.equal((await api('POST', '/999999/approve', {})).s, 404); assert.equal((await api('GET', '/999999/history')).s, 404);
  const ref = await api('GET', '/reference'); assert.equal(ref.s, 200); assert.ok(ref.d.bookingTypes.includes('Special Cargo')); assert.ok(ref.d.geo.Cameroon);
});

test('create manual booking: validation, customer rules, duplicates, listing, search, filter, pagination, stats', async () => {
  let r = await api('POST', '/manual', {}); assert.equal(r.s, 422); assert.ok(r.j.errors.customer_id); assert.ok(r.j.errors.booking_type);
  r = await api('POST', '/manual', body({ pricing: { freight: 0, loading: 0, unloading: 0, handling: 0, tax_rate: 0 } })); assert.equal(r.s, 422); assert.ok(r.j.errors['pricing.freight']);
  r = await api('POST', '/manual', body({ cargo: { description: '', weight: 0, packages: 0 }, pickup: {} })); assert.equal(r.s, 422); assert.ok(r.j.errors['cargo.description'] && r.j.errors['pickup.address'] && r.j.errors['cargo.weight']);
  r = await api('POST', '/manual', body({ customer_id: 999999 })); assert.equal(r.s, 422);
  r = await api('POST', '/manual', body({ delivery: { ...body().delivery, country: 'France' } })); assert.equal(r.s, 422); assert.ok(r.j.errors['delivery.country']);
  r = await api('POST', '/manual', body({ expected_delivery_date: day(-3) })); assert.equal(r.s, 422);
  r = await api('POST', '/manual', body({ pricing: { freight: -5 } })); assert.equal(r.s, 422);
  r = await api('POST', '/manual', body({ transport: { transporter_id: kycBad.id } })); assert.equal(r.s, 422); assert.ok(r.j.errors['transport.transporter_id']);
  const key = `rk-${stamp}`; r = await api('POST', '/manual', body({ request_key: key })); assert.equal(r.s, 201, JSON.stringify(r.j)); assert.match(r.d.number, /^BKG-\d+$/); assert.equal(r.d.status, 'Submitted');
  const id = r.d.id; assert.equal((await api('POST', '/manual', body({ request_key: key }))).s, 409);
  // new customer: duplicates blocked, genuinely new allowed for approvers
  r = await api('POST', '/manual', body({ customer_id: undefined, customer_new: { name: cust.name, phone: '+23760000000' } })); assert.equal(r.s, 409);
  r = await api('POST', '/manual', body({ customer_id: undefined, customer_new: { name: `Brand New ${stamp}`, phone: `+2377${stamp}`, city: 'Douala' } })); assert.equal(r.s, 201);
  assert.equal((await models.sequelize.query('SELECT COUNT(*) n FROM customers WHERE name = :n', { replacements: { n: `Brand New ${stamp}` }, type: 'SELECT' }))[0].n, 1);
  // appears in All Booking Requests with the required columns
  const l = await api('GET', `/?q=${r.d.number}`); assert.equal(l.d.total, 1); const row = l.d.rows[0]; for (const k of ['number', 'customer_code', 'customer_name', 'customer_type', 'booking_date', 'booking_type', 'cargo_category', 'pickup_location', 'destination', 'total_weight', 'transport_mode', 'quoted_amount', 'payment_status', 'status', 'approval_status', 'created_by_name']) assert.ok(k in row, k);
  assert.equal((await api('GET', `/?q=${cust.name.slice(0, 10)}&customer_id=${cust.id}`)).d.rows.every((x) => x.customer_id === cust.id), true);
  assert.ok((await api('GET', `/?q=${cust.code}`)).d.total >= 1);
  assert.ok((await api('GET', '/?booking_type=Domestic Freight&status=Submitted&approval_status=Not Submitted&payment_status=Unpaid&origin=douala&destination=yaound&from=' + day(-1) + '&to=' + day(1))).d.total >= 1);
  assert.equal((await api('GET', '/?category=international')).d.rows.every((x) => x.booking_type === 'International Freight'), true);
  const pg = await api('GET', '/?size=1&page=2&sort=number&dir=asc'); assert.equal(pg.d.rows.length, 1); assert.equal(pg.d.page, 2); assert.ok(pg.d.pages >= 2);
  const st = (await api('GET', '/dashboard/statistics')).d; for (const k of ['total', 'new_requests', 'pending_review', 'pending_approval', 'approved', 'rejected', 'confirmed', 'domestic', 'international', 'special', 'modification_requests', 'cancellation_requests']) assert.equal(typeof st[k], 'number', k);
  const before = st.total; await api('POST', '/manual', body()); assert.equal((await api('GET', '/dashboard/statistics')).d.total, before + 1);
  assert.ok((await api('GET', '/domestic')).d.rows.every((x) => x.booking_type === 'Domestic Freight'));
  // customer integration: profile exposes saved addresses from earlier bookings
  const prof = (await api('GET', `/customers/${cust.id}`)).d; assert.ok(prof.saved_addresses.length >= 1); assert.ok(prof.bookings_count >= 1);
  assert.ok((await api('GET', `/customers?q=${cust.code}`)).d.length === 1);
  // detail
  const d = (await api('GET', `/${id}`)).d; assert.equal(d.booking.customer_name, cust.name); assert.equal(d.cargo.description, 'Bags of cement'); assert.equal(d.pricing.length, 1);
  assert.equal(Number(d.pricing[0].total), Math.round((265000 * 1.1925) * 100) / 100);
});

test('warehouse service is optional and accepts only operational warehouses', async () => {
  const wh = await models.Warehouse.create({ name: `Booking WH ${stamp}`, city: 'Douala', capacity: 1000, manager: 'Ops', type: 'Ambient', status: 'Operational' });
  const r = await api('POST', '/manual', body({ pickup: { ...body().pickup, warehouse_id: wh.id } }));
  assert.equal(r.s, 201, JSON.stringify(r.j));
  const d = (await api('GET', `/${r.d.id}`)).d;
  assert.equal(Number(d.addresses.Pickup.warehouse_id), Number(wh.id));
  assert.equal(d.addresses.Pickup.warehouse_name, wh.name);
  await wh.update({ status: 'Suspended' });
  const blocked = await api('POST', '/manual', body({ delivery: { ...body().delivery, warehouse_id: wh.id } }));
  assert.equal(blocked.s, 422, 'inactive warehouse cannot be linked');
});

test('draft, edit and protected fields', async () => {
  let r = await api('POST', '/manual', { ...body(), draft: true, cargo: { description: 'x' } }); assert.equal(r.s, 201); assert.equal(r.d.status, 'Draft'); const id = r.d.id;
  assert.equal((await api('PUT', `/${id}`, { priority: 'Urgent', draft: true })).s, 200); assert.equal((await api('GET', `/${id}`)).d.booking.priority, 'Urgent');
  r = await api('POST', `/${id}/submit`, {}); assert.equal(r.s, 422, 'incomplete draft cannot be submitted');
  assert.equal((await api('PUT', `/${id}`, { ...body(), draft: false })).s, 200); r = await api('POST', `/${id}/submit`, {}); assert.equal(r.s, 200); assert.equal(r.d.status, 'Submitted');
  assert.equal((await api('POST', `/${id}/submit`, {})).s, 409); assert.equal((await api('DELETE', `/${id}`)).s, 409, 'only drafts delete');
  const d2 = (await api('POST', '/manual', { ...body(), draft: true })).d; assert.equal((await api('DELETE', `/${d2.id}`)).s, 200); assert.equal((await api('GET', `/${d2.id}`)).s, 404);
  const dh = (await api('GET', `/${id}/history`)).d; assert.ok(dh.length >= 2);
});

test('review → information request → approval → confirmation → one shipment (full domestic lifecycle)', async () => {
  const c = await api('POST', '/manual', body({ transport: { vehicle_type: 'Medium', transporter_id: tr.id, vehicle_id: veh.id, driver_id: drv.id } })); assert.equal(c.s, 201, JSON.stringify(c.j)); const id = c.d.id; const no = c.d.number;
  // invalid transitions
  assert.equal((await api('POST', `/${id}/approve`, {})).s, 409); assert.equal((await api('POST', `/${id}/confirm`, {})).s, 409); assert.equal((await api('POST', `/${id}/shipment`, {})).s, 409); assert.equal((await api('POST', `/${id}/send-for-approval`, {})).s, 409);
  assert.equal((await api('POST', `/${id}/review`, { action: 'bogus' })).s, 422); assert.equal((await api('POST', `/${id}/review`, { action: 'remark', message: '' })).s, 422);
  assert.equal((await api('POST', `/${id}/review`, { action: 'start' })).d.status, 'Under Review');
  assert.equal((await api('POST', `/${id}/review`, { action: 'remark', message: 'Customer is a repeat client' })).s, 200);
  assert.equal((await api('POST', `/${id}/request-information`, {})).s, 422);
  assert.equal((await api('POST', `/${id}/request-information`, { message: 'Please confirm the consignee phone number' })).d.status, 'Additional Information Required');
  assert.equal((await api('GET', `/${id}`)).d.booking.approval_status, 'Information Required');
  assert.equal((await api('PATCH', `/${id}`, { delivery: { phone: '+237699999999' } })).d.status, 'Under Review', 'edit returns to review and resolves the request');
  assert.equal((await api('GET', `/${id}`)).d.reviews.find((x) => x.kind === 'info_request').status, 'Resolved');
  { const sa = await api('POST', `/${id}/send-for-approval`, {}); assert.equal(sa.d && sa.d.status, 'Pending Approval', JSON.stringify(sa.j)); }
  assert.equal((await api('GET', '/pending-approval')).d.rows.some((x) => x.id === id), true);
  assert.ok((await api('GET', '/approval-dashboard')).d.pending >= 1);
  // authorisation: dispatcher cannot approve, ops manager can (level 1)
  const admin = { jar, csrf }; await login('dispatcher@ashialogistics.com', 'Dispatch@12345');
  assert.equal((await api('POST', `/${id}/approve`, {})).s, 403); assert.equal((await api('POST', `/${id}/reject`, { reason: 'x', category: 'Other' })).s, 403);
  await login('opsmgr@ashialogistics.com', 'OpsMgr@12345');
  // rejection needs reason + category; a rejection is a dead end for shipments (covered below)
  assert.equal((await api('POST', `/${id}/reject`, {})).s, 422); assert.equal((await api('POST', `/${id}/reject`, { reason: 'x', category: 'Nope' })).s, 422);
  const ap = await api('POST', `/${id}/approve`, { remarks: 'OK' }); assert.equal(ap.s, 200, JSON.stringify(ap.j)); assert.equal(ap.d.status, 'Approved');
  assert.equal((await api('POST', `/${id}/approve`, {})).s, 409);
  const d = (await api('GET', `/${id}`)).d; assert.equal(d.booking.approval_status, 'Approved'); assert.equal(d.pricing[0].locked === true || d.pricing[0].locked === 1, true); assert.equal(d.approvals.length, 1);
  assert.equal((await api('POST', `/${id}/shipment`, {})).s, 409, 'shipment needs confirmation first');
  const rf = await api('POST', `/${id}/reference`, {}); assert.match(rf.d.booking_reference, /^BR-\d{4}-[0-9A-F]{6}$/); assert.equal((await api('POST', `/${id}/reference`, {})).d.booking_reference, rf.d.booking_reference);
  const cf = await api('POST', `/${id}/confirm`, {}); assert.equal(cf.d.status, 'Confirmed');
  const sh = await api('POST', `/${id}/shipment`, {}); assert.equal(sh.s, 201, JSON.stringify(sh.j)); const sid = sh.d.shipment.id;
  // second attempt never creates another shipment
  const again = await api('POST', `/${id}/shipment`, {}); assert.ok([201, 409].includes(again.s)); assert.equal((await models.sequelize.query('SELECT COUNT(*) n FROM shipments WHERE booking_id = :b', { replacements: { b: id }, type: 'SELECT' }))[0].n, 1);
  const f = (await api('GET', `/${id}`)).d; assert.equal(f.booking.status, 'Shipment Created'); assert.equal(f.shipment.id, sid); assert.equal((await api('GET', `/${id}/shipments`)).d.length, 1);
  const shp = (await models.sequelize.query('SELECT * FROM shipments WHERE id = :i', { replacements: { i: sid }, type: 'SELECT' }))[0]; assert.equal(shp.booking_id, id); assert.equal(shp.customer_id, cust.id); assert.equal(shp.transporter_id, tr.id); assert.equal(shp.vehicle_id, veh.id); assert.equal(Number(shp.value), Number(f.pricing[0].total));
  // shipment appears in Shipments Management
  const sl = await (await req('/admin/shipments-api/?q=' + no, { headers: { accept: 'application/json', 'x-csrf-token': csrf } })).json(); assert.equal(sl.data.total, 1);
  // notifications recorded for the customer
  const n = await models.sequelize.query('SELECT title FROM notifications WHERE customer_id = :c', { replacements: { c: cust.id }, type: 'SELECT' }); const titles = n.map((x) => x.title);
  for (const t of ['Booking submitted', 'Booking under review', 'Additional information required', 'Booking approved', 'Booking confirmed', 'Shipment created']) assert.ok(titles.includes(t), t);
  // history keeps every step; approval history readable
  assert.ok((await api('GET', `/${id}/history`)).d.length >= 8); assert.equal((await api('GET', `/${id}/approval-history`)).d.length, 1);
  global.__lifecycle = { id, sid, no };
  jar = admin.jar; csrf = admin.csrf;
});

test('rejection: required fields, history, no shipment, closing', async () => {
  const id = await toApproved(body()); assert.equal((await api('POST', `/${id}/send-for-approval`, {})).s, 200);
  let r = await api('POST', `/${id}/reject`, { category: 'Pricing Dispute' }); assert.equal(r.s, 422); assert.ok(r.j.errors.reason);
  r = await api('POST', `/${id}/reject`, { reason: 'Rate disputed by customer', category: 'Pricing Dispute', remarks: 'Re-quote needed' }); assert.equal(r.s, 200); assert.equal(r.d.status, 'Rejected');
  const d = (await api('GET', `/${id}`)).d; assert.equal(d.booking.approval_status, 'Rejected'); assert.equal(d.approvals[0].rejection_category, 'Pricing Dispute'); assert.ok(d.approvals[0].decided_at);
  assert.equal((await api('POST', `/${id}/shipment`, {})).s, 409); assert.equal((await api('POST', `/${id}/confirm`, {})).s, 409); assert.equal((await api('PUT', `/${id}`, { priority: 'Low' })).s, 409, 'protected after decision');
  assert.equal((await models.sequelize.query('SELECT COUNT(*) n FROM shipments WHERE booking_id = :b', { replacements: { b: id }, type: 'SELECT' }))[0].n, 0);
  assert.equal((await api('POST', `/${id}/close`, {})).d.status, 'Closed'); assert.equal((await api('POST', `/${id}/cancellation`, { reason: 'Other', description: 'x' })).s, 409);
  const n = await models.sequelize.query("SELECT 1 FROM notifications WHERE customer_id = :c AND title = 'Booking rejected'", { replacements: { c: cust.id }, type: 'SELECT' }); assert.ok(n.length >= 1);
});

test('documents: upload validation, private download, verification', async () => {
  const id = (await api('POST', '/manual', body())).d.id;
  assert.equal((await up(id, 'Nonsense Type')).s, 422); assert.equal((await up(id, 'Packing List', { data: 'MZ-not-a-pdf', type: 'application/pdf', name: 'a.pdf' })).s, 422);
  assert.equal((await up(id, 'Packing List', { data: '%PDF-1', type: 'text/plain', name: 'a.txt' })).s, 422); assert.equal((await up(id, 'Packing List', { data: Buffer.alloc(8 * 1024 * 1024 + 10, 65), type: 'application/pdf', name: 'big.pdf' })).s, 422);
  const f = new FormData(); f.append('doc_type', 'Packing List'); assert.equal((await api('POST', `/${id}/documents`, f, true)).s, 422, 'file required');
  const ok = await up(id, 'Packing List'); assert.equal(ok.s, 201); const docs = (await api('GET', `/${id}/documents`)).d; assert.equal(docs.length, 1); assert.equal(docs[0].status, 'Pending');
  const dl = await req(`/admin/bookings-api/${id}/documents/${docs[0].id}/file`, { headers: { 'x-csrf-token': csrf } }); assert.equal(dl.status, 200); assert.equal(dl.headers.get('content-type'), 'application/pdf'); assert.equal(dl.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await req(`/admin/bookings-api/${id}/documents/999999/file`)).status, 404);
  assert.equal((await api('POST', `/${id}/documents/${docs[0].id}/verify`, { status: 'Rejected' })).s, 422, 'reject needs a reason');
  assert.equal((await api('POST', `/${id}/documents/${docs[0].id}/verify`, { status: 'Verified' })).s, 200); assert.equal((await api('GET', `/${id}/documents`)).d[0].status, 'Verified');
});

test('international booking: required fields, country-driven documents, customs documents gate approval', async () => {
  let r = await api('POST', '/international', intl({ exporter: {}, importer: {}, transport: {} })); assert.equal(r.s, 422); assert.ok(r.j.errors['exporter.name'] && r.j.errors['transport.incoterm'] && r.j.errors['transport.origin_port']);
  r = await api('POST', '/international', intl({ delivery: { ...intl().delivery, country: 'Cameroon' } })); assert.equal(r.s, 422); assert.ok(r.j.errors['delivery.country']);
  r = await api('POST', '/international', intl({ currency: 'ZZZ' })); assert.equal(r.s, 422);
  const id = await toApproved(intl()); const d0 = (await api('GET', `/${id}`)).d; assert.equal(d0.booking.booking_type, 'International Freight'); assert.ok(d0.addresses.Exporter && d0.addresses.Importer); assert.ok(d0.required_documents.map((x) => x.doc_type).includes('Bill of Lading'));
  assert.equal((await api('POST', `/${id}/send-for-approval`, {})).s, 422, 'documents missing');
  const miss = (await api('POST', `/${id}/send-for-approval`, {})).j.errors.missing.join(' '); assert.match(miss, /Commercial Invoice/); assert.match(miss, /Bill of Lading/);
  // an admin-configured country rule adds a requirement for France imports, and can waive one
  await models.sequelize.query("INSERT INTO document_rules (jurisdiction, direction, doc_type, action, active, created_at, updated_at) VALUES ('France','import','Certificate of Origin','require',1,datetime('now'),datetime('now'))");
  assert.match((await api('POST', `/${id}/send-for-approval`, {})).j.errors.missing.join(' '), /Certificate of Origin/);
  for (const t of ['Commercial Invoice', 'Packing List', 'Bill of Lading', 'Certificate of Origin']) assert.equal((await up(id, t)).s, 201);
  { const sa = await api('POST', `/${id}/send-for-approval`, {}); assert.equal(sa.d && sa.d.status, 'Pending Approval', JSON.stringify(sa.j)); } assert.equal((await api('POST', `/${id}/approve`, {})).s, 200);
  assert.equal((await api('GET', '/international')).d.rows.some((x) => x.id === id), true); assert.equal((await api('GET', '/domestic')).d.rows.some((x) => x.id === id), false);
});

test('special cargo: permits and safety documents must be verified; level-2 approval is super-admin only', async () => {
  let r = await api('POST', '/special-cargo', special({ cargo: { description: 'Drums', packages: 5, weight: 900, special_category: 'Hazardous Cargo' }, booking_type: 'Special Cargo' })); assert.equal(r.s, 422); assert.ok(r.j.errors['cargo.hazard_class']);
  r = await api('POST', '/special-cargo', special({ cargo: { description: 'x', packages: 1, weight: 5, special_category: 'Nonsense' } })); assert.equal(r.s, 422);
  const id = await toApproved(special()); assert.match((await api('POST', `/${id}/send-for-approval`, {})).j.errors.missing.join(' '), /Route Permit/);
  assert.equal((await up(id, 'Route Permit')).s, 201); assert.equal((await api('POST', `/${id}/send-for-approval`, {})).s, 422, 'uploaded but unverified permit still blocks');
  await verifyAll(id); const sp = await api('POST', `/${id}/send-for-approval`, {}); assert.equal(sp.s, 200); assert.equal(sp.d.approval_level, 2);
  await login('opsmgr@ashialogistics.com', 'OpsMgr@12345'); assert.equal((await api('POST', `/${id}/approve`, {})).s, 403); assert.equal((await api('POST', `/${id}/reject`, { reason: 'r', category: 'Other' })).s, 403);
  await login('admin@ashialogistics.com', 'Admin@12345'); assert.equal((await api('POST', `/${id}/approve`, {})).s, 200);
  const fl = (await api('GET', '/fleet?vehicle_type=Medium')).d; assert.ok(fl.transporters.every((t) => t.id !== kycBad.id), 'unverified transporters are never offered'); assert.ok(fl.vehicles.some((v) => v.id === veh.id)); assert.ok(fl.drivers.some((v) => v.id === drv.id));
  assert.equal((await api('GET', '/special-cargo')).d.rows.some((x) => x.id === id), true);
});

test('pricing: tariff engine, quotation integration, validation and versioned history', async () => {
  const t = await models.sequelize.query("SELECT 1 FROM tariffs WHERE status='Active' LIMIT 1", { type: 'SELECT' });
  await models.sequelize.query("INSERT INTO tariffs (route, distance_km, vehicle_class, base_rate, per_km, valid_from, status, created_at, updated_at) VALUES ('Douala → Yaoundé', 240, 'Medium', 100000, 500, :d, 'Active', datetime('now'), datetime('now'))", { replacements: { d: day(-10) } });
  let p = await api('POST', '/price', body({ pricing: { loading: 1000, tax_rate: 0 } })); assert.equal(p.s, 200); assert.equal(p.d.source, 'tariff'); assert.equal(p.d.freight, 100000 + 500 * 240); assert.equal(p.d.total, 221000);
  p = await api('POST', '/price', body({ pricing: { freight: 1, use_tariff: false, discount: 0, tax_rate: 10 } })); assert.equal(p.d.source, 'manual'); assert.equal(p.d.total, 1.1);
  assert.equal((await api('POST', '/price', body({ pricing: { freight: 100, discount: 500, use_tariff: false } }))).s, 422); assert.equal((await api('POST', '/price', body({ pricing: { quotation_id: 999999 } }))).s, 422);
  const q = await models.sequelize.query("INSERT INTO quotations (number, customer_id, service, route, amount, margin, valid_until, status, created_at, updated_at) VALUES (:n, :c, 'Road Freight', 'Douala → Yaoundé', 333000, 0, :v, 'Approved', datetime('now'), datetime('now'))", { replacements: { n: `QT-B${stamp}`, c: cust.id, v: day(20) } });
  const qid = (await models.sequelize.query('SELECT id FROM quotations WHERE number = :n', { replacements: { n: `QT-B${stamp}` }, type: 'SELECT' }))[0].id;
  p = await api('POST', '/price', body({ pricing: { quotation_id: qid, tax_rate: 0 } })); assert.equal(p.d.source, 'quotation'); assert.equal(p.d.freight, 333000); assert.equal(p.d.quotation_id, qid);
  assert.ok((await api('GET', `/customers/${cust.id}`)).d.quotations.some((x) => x.id === qid));
  const c = await api('POST', '/manual', body({ pricing: { quotation_id: qid, tax_rate: 0 } })); assert.equal((await api('GET', `/${c.d.id}`)).d.booking.quotation_id, qid);
  await api('PATCH', `/${c.d.id}`, { pricing: { quotation_id: '', freight: 400000, use_tariff: false } }); const pr = (await api('GET', `/${c.d.id}`)).d.pricing; assert.equal(pr.length, 2, 'recalculation keeps previous version'); assert.equal(pr[0].version, 2);
});

test('modification: preserved history, approval, rejection, protections', async () => {
  const lc = global.__lifecycle; // shipment-created booking, shipment still Created
  const id = await toApproved(body({ transport: { vehicle_type: 'Medium' } })); await api('POST', `/${id}/send-for-approval`, {}); await api('POST', `/${id}/approve`, {});
  assert.equal((await api('POST', `/${lc.id}/modifications`, { reason: '', changes: {} })).s, 422);
  const draft = (await api('POST', '/manual', { ...body(), draft: true })).d.id; assert.equal((await api('POST', `/${draft}/modifications`, { reason: 'x', changes: { weight: 5 } })).s, 409, 'draft is edited directly');
  assert.equal((await api('POST', `/${id}/modifications`, { reason: 'x', changes: { cargo_description: 'x' }, nope: 1 })).s, 201); // pending now; next ones conflict
  assert.equal((await api('POST', `/${id}/modifications`, { reason: 'again', changes: { weight: 5 } })).s, 409, 'one pending change at a time');
  let m = (await api('GET', `/${id}/modifications`)).d[0]; assert.equal(m.status, 'Pending'); assert.equal((await api('GET', `/${id}`)).d.booking.status, 'Modification Pending Approval');
  assert.equal((await api('POST', `/${id}/modifications/${m.id}/reject`, {})).s, 422); assert.equal((await api('POST', `/${id}/modifications/${m.id}/reject`, { note: 'Not needed' })).s, 200);
  assert.equal((await api('GET', `/${id}`)).d.booking.status, 'Approved'); assert.equal((await api('GET', `/${id}`)).d.cargo.description, 'Bags of cement', 'rejected change leaves booking untouched');
  assert.equal((await api('POST', `/${id}/modifications/${m.id}/reject`, { note: 'again' })).s, 404);
  const r = await api('POST', `/${id}/modifications`, { reason: 'Customer needs a heavier load', changes: { weight: 3000, pickup_address: '99 New Pickup Street', special_instructions: 'Call before arrival', expected_delivery_date: day(7), bogus_field: 1 } }); assert.equal(r.s, 422, 'unknown fields rejected');
  const ok = await api('POST', `/${id}/modifications`, { reason: 'Customer needs a heavier load', changes: { weight: 3000, pickup_address: '99 New Pickup Street', special_instructions: 'Call before arrival', expected_delivery_date: day(7) } }); assert.equal(ok.s, 201, JSON.stringify(ok.j)); assert.match(ok.d.request_no, /^MOD-/);
  m = (await api('GET', `/${id}/modifications`)).d[0]; assert.equal(m.old_values.weight, 2000); assert.equal(m.new_values.weight, 3000);
  await login('dispatcher@ashialogistics.com', 'Dispatch@12345'); assert.equal((await api('POST', `/${id}/modifications/${m.id}/approve`, {})).s, 403); await login('admin@ashialogistics.com', 'Admin@12345');
  assert.equal((await api('POST', `/${id}/modifications/${m.id}/approve`, { note: 'ok' })).s, 200);
  const d = (await api('GET', `/${id}`)).d; assert.equal(d.booking.status, 'Approved'); assert.equal(Number(d.cargo.weight), 3000); assert.equal(d.addresses.Pickup.address, '99 New Pickup Street'); assert.equal(d.booking.special_instructions, 'Call before arrival');
  const hm = d.modifications.find((x) => x.id === m.id); assert.equal(hm.status, 'Approved'); assert.equal(hm.old_values.pickup_address, '12 Rue Joss', 'original values preserved'); assert.ok(d.history.some((h) => h.action === 'Modification applied'));
  assert.equal((await api('GET', '/modifications?status=Approved')).d.some((x) => x.id === m.id), true);
  // a booking whose shipment has already moved cannot have its addresses changed
  const sid = lc.sid; await models.sequelize.query("UPDATE shipments SET status = 'In Transit' WHERE id = :i", { replacements: { i: sid } });
  const blocked = await api('POST', `/${lc.id}/modifications`, { reason: 'late change', changes: { delivery_address: 'Somewhere else' } }); assert.equal(blocked.s, 409);
  assert.equal((await api('POST', `/${lc.id}/modifications`, { reason: 'note only', changes: { special_instructions: 'Leave at gate' } })).s, 201);
  await models.sequelize.query("UPDATE shipments SET status = 'Created' WHERE id = :i", { replacements: { i: sid } });
  const pm = (await api('GET', `/${lc.id}/modifications`)).d[0]; await api('POST', `/${lc.id}/modifications/${pm.id}/reject`, { note: 'test cleanup' });
});

test('cancellation: charges, refund eligibility, shipment workflow, rejection, refund settlement', async () => {
  // draft cancels directly
  const dr = (await api('POST', '/manual', { ...body(), draft: true })).d.id; assert.equal((await api('POST', `/${dr}/cancellation`, { reason: 'Customer Requested' })).d.status, 'Cancelled');
  assert.equal((await api('POST', `/${dr}/cancellation`, { reason: 'Customer Requested' })).s, 409);
  let id = await toApproved(body()); assert.equal((await api('POST', `/${id}/cancellation`, {})).s, 422); assert.equal((await api('POST', `/${id}/cancellation`, { reason: 'Other' })).s, 422); assert.equal((await api('POST', `/${id}/cancellation`, { reason: 'Nope' })).s, 422);
  let x = await api('POST', `/${id}/cancellation`, { reason: 'Duplicate Booking', description: 'Entered twice' }); assert.equal(x.s, 201); assert.equal(x.d.charge_amount, 0); assert.equal(x.d.refund_eligible, false);
  assert.equal((await api('POST', `/${id}/cancellation/reject`, {})).s, 422); assert.equal((await api('POST', `/${id}/cancellation/reject`, { note: 'Customer withdrew the request' })).s, 200);
  let d = (await api('GET', `/${id}`)).d; assert.equal(d.booking.status, 'Under Review'); assert.equal(d.cancellations[0].status, 'Rejected');
  x = await api('POST', `/${id}/cancellation`, { reason: 'Customer Requested' }); assert.equal(x.s, 201);
  await login('dispatcher@ashialogistics.com', 'Dispatch@12345'); assert.equal((await api('POST', `/${id}/cancellation/approve`, {})).s, 403); await login('admin@ashialogistics.com', 'Admin@12345');
  assert.equal((await api('POST', `/${id}/cancellation/approve`, { note: 'ok' })).d.status, 'Cancelled'); d = (await api('GET', `/${id}`)).d; assert.equal(d.booking.status, 'Cancelled'); assert.equal((await api('POST', `/${id}/cancellation/approve`, {})).s, 404);
  assert.equal((await api('POST', `/${id}/confirm`, {})).s, 409);
  // booking with a shipment + a paid invoice: shipment is cancelled through its own workflow; refund is flagged (never invented)
  const lc = global.__lifecycle; assert.equal((await api('GET', `/${lc.id}`)).d.booking.status, 'Shipment Created');
  const total = Number((await api('GET', `/${lc.id}`)).d.pricing[0].total);
  await models.sequelize.query("INSERT INTO invoices (number, customer_id, shipment_id, issued_on, due_on, amount, paid, created_at, updated_at) VALUES (:n,:c,:s,:d,:d,:a,:p,datetime('now'),datetime('now'))", { replacements: { n: `INV-B${stamp}`, c: cust.id, s: lc.sid, d: day(0), a: total, p: 100000 } });
  const pay = (await api('GET', `/${lc.id}`)).d.payment; assert.equal(pay.status, 'Partially Paid'); assert.equal(pay.paid, 100000); assert.equal((await api('GET', `/${lc.id}`)).d.booking.payment_status, 'Partially Paid');
  const q = (await api('GET', `/${lc.id}/cancellation/quote`)).d; assert.equal(q.pct, 20); assert.equal(q.eligible, true); assert.equal(q.refund, Math.max(0, 100000 - Math.round(total * 0.2 * 100) / 100));
  x = await api('POST', `/${lc.id}/cancellation`, { reason: 'Customer Requested', description: 'No longer needed' }); assert.equal(x.s, 201, JSON.stringify(x.j)); assert.equal((await api('POST', `/${lc.id}/cancellation`, { reason: 'Customer Requested' })).s, 409);
  const a = await api('POST', `/${lc.id}/cancellation/approve`, { note: 'approved' }); assert.equal(a.s, 200, JSON.stringify(a.j));
  assert.equal((await models.sequelize.query('SELECT status FROM shipments WHERE id = :i', { replacements: { i: lc.sid }, type: 'SELECT' }))[0].status, 'Cancelled', 'linked shipment cancelled via its workflow');
  d = (await api('GET', `/${lc.id}`)).d; assert.equal(d.booking.status, 'Cancelled'); assert.equal(d.booking.payment_status, 'Refund Pending'); assert.equal(d.cancellations[0].refund_status, 'Review Required');
  assert.equal((await api('POST', `/${lc.id}/cancellation/refund`, {})).s, 422); assert.equal((await api('POST', `/${lc.id}/cancellation/refund`, { reference: 'TXN-1' })).d.refund_status, 'Refunded'); assert.equal((await api('GET', `/${lc.id}`)).d.booking.payment_status, 'Refunded');
  assert.equal((await models.sequelize.query('SELECT COUNT(*) n FROM payments WHERE invoice_id IN (SELECT id FROM invoices WHERE shipment_id = :s)', { replacements: { s: lc.sid }, type: 'SELECT' }))[0].n, 0, 'no fake payment rows');
  assert.ok((await api('GET', '/cancellations')).d.some((c) => c.booking_id === lc.id));
  // a booking whose shipment is already delivered cannot be cancelled silently
  id = await toApproved(body()); await api('POST', `/${id}/send-for-approval`, {}); await api('POST', `/${id}/approve`, {}); await api('POST', `/${id}/confirm`, {}); const sh = await api('POST', `/${id}/shipment`, {}); assert.equal(sh.s, 201, JSON.stringify(sh.j));
  await models.sequelize.query("UPDATE shipments SET status = 'Delivered' WHERE id = :i", { replacements: { i: sh.d.shipment.id } }); await api('POST', `/${id}/cancellation`, { reason: 'Customer Requested' });
  const blocked = await api('POST', `/${id}/cancellation/approve`, {}); assert.equal(blocked.s, 409); assert.equal((await api('GET', `/${id}`)).d.booking.status, 'Cancellation Pending Approval');
  const n = await models.sequelize.query("SELECT title FROM notifications WHERE customer_id = :c AND title LIKE 'Cancellation%'", { replacements: { c: cust.id }, type: 'SELECT' }); assert.ok(n.length >= 2);
});

test('permissions: roles without Bookings access are refused; viewers cannot write', async () => {
  await login('viewer@ashialogistics.com', 'Viewer@12345');
  assert.equal((await api('GET', '/')).s, 403); assert.equal((await api('POST', '/manual', body())).s, 403); assert.equal((await req('/admin/bookings/all-bookings')).status, 403);
  await login('admin@ashialogistics.com', 'Admin@12345');
});
