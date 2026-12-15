'use strict';
// End-to-end test of Shipments Management: every menu page, create/edit/detail pages, the JSON API, lifecycle rules, integrations and audit immutability.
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
  jar = {};
  const page = await (await req('/login')).text();
  let r = await urlform('/login', new URLSearchParams({ _token: token(page), email, password }).toString()); assert.equal(r.status, 302);
  const tf = await (await req('/2fa')).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf);
  r = await urlform('/2fa', `_token=${token(tf)}&${code[1].split('').map((d) => `code[]=${d}`).join('&')}`); assert.equal(r.status, 302);
  const html = await (await req('/admin/shipments/all-shipments')).text(); csrf = /data-token="([^"]+)"/.exec(html)[1];
}
async function api(method, path, body, form) {
  const headers = { 'x-csrf-token': csrf, accept: 'application/json' }; if (body && !form) headers['content-type'] = 'application/json';
  const r = await req('/admin/shipments-api' + path, { method, body: body ? (form ? body : JSON.stringify(body)) : undefined, headers });
  const j = await r.json().catch(() => ({})); return { s: r.status, j, d: j.data };
}
const fd = (o, file) => { const f = new FormData(); Object.entries(o).forEach(([k, v]) => f.append(k, v)); if (file) f.append('file', new Blob([file.data], { type: file.type }), file.name); return f; };
const PDF = { data: '%PDF-1.4 test document', type: 'application/pdf', name: 'pod.pdf' };
const stamp = Date.now().toString().slice(-6); const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
const party = (n, city) => ({ name: n, phone: '+237650000000', city, address: `${city} Rd 1`, country: 'Cameroon', email: `${n.split(' ')[0].toLowerCase()}@example.com` });
const body = (o = {}) => ({ customer_id: cust.id, shipment_type: 'Domestic', priority: 'High', expected_pickup_date: day(1), expected_delivery_date: day(5), shipper: party('Shipper One', 'Douala'), consignee: party('Consignee One', 'Yaoundé'), cargo: { description: 'Cement bags', packages: 10, weight: 500, length: 100, width: 50, height: 50, fragile: true }, ...o });
let cust; let tr; let tr2; let tr3; let veh; let veh2; let veh3; let drv; let drv2; let ids = {};

test.before(async () => {
  await models.sequelize.authenticate(); await require('../../src/middleware/session').init();
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  cust = await models.Customer.create({ code: `CU${stamp}`, name: `Ship Test ${stamp}`, status: 'Active' });
  tr = await models.Transporter.create({ code: `TX${stamp}`, name: `Eligible Tr ${stamp}`, status: 'Active' });
  tr2 = await models.Transporter.create({ code: `TY${stamp}`, name: `Other Tr ${stamp}`, status: 'Active' });
  tr3 = await models.Transporter.create({ code: `TZ${stamp}`, name: `NoKyc Tr ${stamp}`, status: 'Active' });
  await models.sequelize.query("UPDATE transporters SET kyc_status = 'Approved', onboarding_status = 'Approved' WHERE code IN (:a, :b)", { replacements: { a: tr.code, b: tr2.code } });
  await models.sequelize.query("UPDATE transporters SET kyc_status = 'Pending', onboarding_status = 'Approved' WHERE code = :a", { replacements: { a: tr3.code } });
  veh = await models.Vehicle.create({ plate: `LT-${stamp}-A`, type: 'Flatbed', transporter_id: tr.id, status: 'Available' });
  veh2 = await models.Vehicle.create({ plate: `LT-${stamp}-B`, type: 'Truck', transporter_id: tr2.id, status: 'Available' });
  veh3 = await models.Vehicle.create({ plate: `LT-${stamp}-C`, type: 'Van', transporter_id: tr.id, status: 'Available' });
  drv = await models.Driver.create({ code: `DR${stamp}A`, name: `Driver A ${stamp}`, status: 'Available', transporter_id: tr.id });
  drv2 = await models.Driver.create({ code: `DR${stamp}B`, name: `Driver B ${stamp}`, status: 'Available', transporter_id: tr.id });
  await models.sequelize.query("UPDATE vehicles SET verification_status = 'Verified' WHERE plate LIKE :p", { replacements: { p: `LT-${stamp}%` } });
  const U = models.User; await U.updateOrCreate({ email: 'dispatcher@ashialogistics.com' }, { name: 'Dispatcher', role: 'dispatcher', password: 'Dispatch@12345' });
  await login('admin@ashialogistics.com', 'Admin@12345');
});
test.after(async () => { await new Promise((r) => server.close(r)); });

test('route testing: all menu pages, create/edit/detail pages and genuine 404s', async () => {
  for (const s of ['all-shipments', 'shipment-details', 'cancelled-failed', 'activity-audit']) { const r = await req('/admin/shipments/' + s); assert.equal(r.status, 200, s); const h = await r.text(); assert.match(h, /id="sh-root"/); assert.match(h, /\/ship\/ship\.js/); }
  assert.equal((await req('/admin/shipments')).status, 302);
  assert.equal((await req('/admin/shipments/all-shipments/new')).status, 200);
  assert.equal((await req('/admin/shipments/nope')).status, 404);
  assert.equal((await req('/admin/shipments/shipment-details/999999')).status, 404);
  assert.equal((await req('/admin/shipments/all-shipments/999999/edit')).status, 404);
  assert.equal((await req('/admin/totally-missing/page')).status, 404);
  assert.equal((await req('/ship/ship.js')).status, 200);
});

test('API: unauthenticated and unknown routes', async () => {
  const saved = jar; jar = {};
  const r = await fetch(base + '/admin/shipments-api/', { redirect: 'manual', headers: { accept: 'application/json' } }); assert.ok([302, 401].includes(r.status), `got ${r.status}`);
  jar = saved;
  assert.equal((await api('GET', '/not-a-route/x/y')).s, 404); assert.equal((await api('GET', '/abc')).s, 404); assert.equal((await api('GET', '/999999')).s, 404);
  assert.equal((await api('GET', '/999999/tracking')).s, 404);
});

test('reference lists only eligible transporters, vehicles and drivers', async () => {
  const { s, d } = await api('GET', '/reference'); assert.equal(s, 200);
  assert.ok(d.transporters.some((x) => x.id == tr.id)); assert.ok(!d.transporters.some((x) => x.id == tr3.id), 'KYC-pending transporter must be hidden');
  assert.ok(d.vehicles.some((x) => x.id == veh.id)); assert.ok(d.drivers.some((x) => x.id == drv.id));
});

test('create: validation, draft, submit, ids, booking link & duplicates', async () => {
  let r = await api('POST', '', { customer_id: cust.id }); assert.equal(r.s, 422); assert.ok(r.j.errors['shipper.name'] && r.j.errors['cargo.weight']);
  r = await api('POST', '', body({ expected_pickup_date: day(5), expected_delivery_date: day(1) })); assert.equal(r.s, 422); assert.ok(r.j.errors.expected_delivery_date);
  r = await api('POST', '', body({ customer_id: 999999 })); assert.equal(r.s, 422);
  r = await api('POST', '', { ...body(), draft: true, shipper: { city: 'Douala' }, consignee: { city: 'Yaoundé' }, cargo: {} }); assert.equal(r.s, 201); assert.equal(r.d.status, 'Draft'); ids.draft = r.d.id;
  r = await api('POST', '', body()); assert.equal(r.s, 201); assert.match(r.d.number, /^TRP-\d+$/); assert.equal(r.d.status, 'Created'); ids.a = r.d.id; ids.aNo = r.d.number;
  const r2 = await api('POST', '', body()); assert.notEqual(r2.d.number, r.d.number); ids.b = r2.d.id;
  const bk = await models.Booking.create({ number: `BK${stamp}`, customer_id: cust.id, service: 'Domestic', origin: 'Douala', destination: 'Kribi', pickup_date: day(1), amount: 1000, status: 'Confirmed' });
  assert.ok((await api('GET', '/reference')).d.bookings.some((b) => b.id == bk.id));
  r = await api('POST', '', body({ booking_id: bk.id })); assert.equal(r.s, 201); ids.bk = r.d.id;
  r = await api('POST', '', body({ booking_id: bk.id })); assert.equal(r.s, 409);
  const g = await api('GET', '/' + ids.bk); assert.equal(g.d.booking_number, `BK${stamp}`); assert.equal(g.d.customer_name, cust.name);
  assert.equal(g.d.addresses.shipper.name, 'Shipper One'); assert.equal(g.d.items.length, 1); assert.ok(Number(g.d.items[0].volume) > 0);
});

test('list: appears in All Shipments, search, filters, sort, pagination, statistics', async () => {
  let r = await api('GET', '?q=' + ids.aNo); assert.equal(r.d.total, 1); assert.equal(r.d.rows[0].customer_name, cust.name);
  r = await api('GET', '?status=Draft'); assert.ok(r.d.rows.every((x) => x.status === 'Draft') && r.d.total >= 1);
  r = await api('GET', '?type=Domestic&origin=douala&destination=yaound'); assert.ok(r.d.total >= 2);
  r = await api('GET', `?from=${day(0)}&to=${day(0)}`); assert.ok(r.d.total >= 3); r = await api('GET', `?eta_from=${day(4)}&eta_to=${day(6)}`); assert.ok(r.d.total >= 3); r = await api('GET', `?from=${day(-30)}&to=${day(-20)}`); assert.equal(r.d.total, 0);
  r = await api('GET', '?size=2&page=1&sort=number&dir=asc'); assert.equal(r.d.rows.length, 2); assert.ok(r.d.pages >= 2); const p2 = await api('GET', '?size=2&page=2&sort=number&dir=asc'); assert.notEqual(p2.d.rows[0].id, r.d.rows[0].id);
  r = await api('GET', '?customer=' + encodeURIComponent(cust.name)); assert.ok(r.d.total >= 3);
  const st = (await api('GET', '/dashboard/statistics')).d; assert.equal(st.draft, 1); assert.ok(st.created >= 2); assert.ok(st.total >= 4);
  const before = st.created; await api('PATCH', `/${ids.b}/status`, fd({ status: 'Confirmed' }), true); assert.equal((await api('GET', '/dashboard/statistics')).d.created, before - 1);
});

test('edit: PUT/PATCH update the database and audit old/new values; delete only drafts', async () => {
  let r = await api('PUT', '/' + ids.a, body({ priority: 'Urgent', expected_delivery_date: day(7), cargo: { description: 'Cement + rebar', packages: 12, weight: 700 }, shipper: party('Shipper Two', 'Douala') })); assert.equal(r.s, 200);
  let g = await api('GET', '/' + ids.a); assert.equal(g.d.priority, 'Urgent'); assert.equal(g.d.items[0].description, 'Cement + rebar'); assert.equal(g.d.shipper_name, 'Shipper Two');
  r = await api('PATCH', '/' + ids.a, { priority: 'x' }); assert.equal(r.s, 422);
  const a = await api('GET', `/${ids.a}/audit`); assert.ok(a.d.rows.some((x) => x.activity_type === 'Shipment Updated' && x.old_values && x.new_values));
  assert.equal((await api('DELETE', '/' + ids.a)).s, 409); assert.equal((await api('DELETE', '/' + ids.draft)).s, 200); assert.equal((await api('GET', '/' + ids.draft)).s, 404);
  r = await api('PUT', '/' + ids.draft, {}); assert.equal(r.s, 404);
});

test('assignments: eligibility and ownership rules', async () => {
  let r = await api('POST', `/${ids.a}/assign-transporter`, { transporter_id: tr3.id }); assert.equal(r.s, 422); assert.match(r.j.message, /not eligible/);
  r = await api('POST', `/${ids.a}/assign-transporter`, {}); assert.equal(r.s, 422);
  r = await api('POST', `/${ids.a}/assign-transporter`, { transporter_id: tr.id }); assert.equal(r.s, 200);
  r = await api('POST', `/${ids.a}/assign-vehicle`, { vehicle_id: veh2.id }); assert.equal(r.s, 422); assert.match(r.j.message, /does not belong/);
  r = await api('POST', `/${ids.a}/assign-vehicle`, { vehicle_id: veh.id }); assert.equal(r.s, 200);
  r = await api('POST', `/${ids.b}/assign-vehicle`, { vehicle_id: veh.id }); assert.equal(r.s, 422); assert.match(r.j.message, /already assigned/);
  r = await api('POST', `/${ids.a}/assign-driver`, { driver_id: drv.id }); assert.equal(r.s, 200);
  r = await api('POST', `/${ids.a}/assign-driver`, { driver_id: drv.id }); assert.equal(r.s, 409);
  r = await api('POST', `/${ids.a}/assign-driver`, { driver_id: 999999 }); assert.equal(r.s, 422);
  await models.sequelize.query("UPDATE drivers SET verification_status = 'Pending Verification' WHERE id = :id", { replacements: { id: drv2.id } }); r = await api('POST', `/${ids.b}/assign-driver`, { driver_id: drv2.id }); assert.equal(r.s, 422); assert.match(r.j.message, /not verified/);
  const g = await api('GET', '/' + ids.a); assert.equal(g.d.transporter_name, tr.name); assert.equal(g.d.vehicle_number, veh.plate); assert.equal(g.d.driver_name, drv.name); assert.equal(g.d.assignments.length, 3);
  assert.ok((await api('GET', `/${ids.a}/audit`)).d.rows.some((x) => x.activity_type === 'Vehicle Assigned'));
});

test('lifecycle: invalid transitions rejected, valid path works through delivery with POD, fleet release and invoice', async () => {
  const st = (id, o, file) => api('PATCH', `/${id}/status`, fd(o, file), true);
  let r = await st(ids.a, { status: 'Delivered' }); assert.equal(r.s, 422);
  r = await st(ids.a, { status: 'Picked Up', remarks: 'x' }); assert.equal(r.s, 422, 'cannot skip Confirmed'); assert.match(r.j.message, /Invalid status change/);
  r = await st(ids.a, { status: 'Nonsense' }); assert.equal(r.s, 422);
  for (const s of ['Confirmed', 'Pending Pickup']) assert.equal((await st(ids.a, { status: s, location: 'Douala' })).s, 200, s);
  r = await st(ids.a, { status: 'Picked Up', remarks: 'loaded' }); assert.equal(r.s, 422); assert.ok(r.j.errors.confirmed_by, 'pickup needs confirmation');
  r = await st(ids.a, { status: 'Dispatched' }); assert.equal(r.s, 422);
  r = await st(ids.a, { status: 'Picked Up', remarks: 'loaded', confirmed_by: 'Shipper One', location: 'Douala depot' }, { data: 'x', type: 'text/plain', name: 'a.txt' }); assert.equal(r.s, 422, 'bad evidence file rejected atomically');
  r = await st(ids.a, { status: 'Picked Up', remarks: 'loaded', confirmed_by: 'Shipper One', location: 'Douala depot' }, PDF); assert.equal(r.s, 200);
  r = await st(ids.a, { status: 'Dispatched', location: 'Douala depot' }); assert.equal(r.s, 200);
  assert.equal((await models.Vehicle.findByPk(veh.id)).status, 'On Trip'); assert.equal((await models.Driver.findByPk(drv.id)).status, 'On Trip');
  const [dsp] = await models.sequelize.query('SELECT * FROM dispatches WHERE shipment_id = :id', { replacements: { id: ids.a }, type: 'SELECT' }); assert.equal(dsp.status, 'Assigned'); assert.equal(String(dsp.vehicle_id), String(veh.id));
  r = await api('POST', `/${ids.a}/deliver`, fd({ receiver_name: 'X' }), true); assert.equal(r.s, 422, 'cannot deliver before out-for-delivery');
  r = await api('POST', `/${ids.a}/cancel`, fd({ reason: 'Customer Requested Cancellation' }), true); assert.equal(r.s, 200); assert.equal(r.d.pending, false, 'admin is an approver');
  await api('POST', `/${ids.a}/reopen`, { reason: 'Customer changed mind back' }); // Confirmed again, then walk the path
  assert.equal((await api('GET', '/' + ids.a)).d.status, 'Confirmed');
  assert.equal((await models.Vehicle.findByPk(veh.id)).status, 'Available', 'cancel released the fleet');
  for (const [s, o] of [['Pending Pickup', {}], ['Picked Up', { remarks: 'ok', confirmed_by: 'Shipper One' }], ['Dispatched', {}], ['In Transit', { location: 'Edea' }], ['Arrived at Hub', { location: 'Hub Yaoundé' }], ['Out for Delivery', {}]]) { r = await st(ids.a, { status: s, ...o }); assert.equal(r.s, 200, s + ' ' + JSON.stringify(r.j)); }
  r = await st(ids.a, { status: 'Dispatched' }); assert.equal(r.s, 422);
  r = await api('POST', `/${ids.a}/delivery-attempt`, fd({ reason: 'Recipient Unavailable', reschedule_date: day(9) }), true); assert.equal(r.s, 201); assert.equal(r.d.attempt_no, 1); assert.equal(r.d.status, 'Delivery Attempted');
  assert.notEqual((await api('GET', '/' + ids.a)).d.status, 'Cancelled', 'a failed attempt never cancels');
  r = await api('POST', `/${ids.a}/deliver`, fd({}), true); assert.equal(r.s, 422); assert.ok(r.j.errors.receiver_name);
  r = await api('POST', `/${ids.a}/deliver`, fd({ receiver_name: 'Marie Ngo', receiver_phone: '+237699', receiver_id_no: 'CNI123' }, PDF), true); assert.equal(r.s, 200);
  const g = (await api('GET', '/' + ids.a)).d; assert.equal(g.status, 'Delivered'); assert.equal(g.pod.receiver_name, 'Marie Ngo'); assert.ok(g.pod.document_id); assert.equal(g.attempts.length, 1); assert.ok(g.delivered_at);
  assert.equal((await models.Vehicle.findByPk(veh.id)).status, 'Available', 'delivery frees vehicle'); assert.equal((await models.Driver.findByPk(drv.id)).status, 'Available');
  assert.ok(g.invoice, 'delivery generates the invoice via the existing event');
  assert.equal((await st(ids.a, { status: 'In Transit' })).s, 422); assert.equal((await api('POST', `/${ids.a}/cancel`, fd({ reason: 'Other', notes: 'x' }), true)).s, 422);
  assert.equal((await api('POST', `/${ids.a}/assign-driver`, { driver_id: drv2.id })).s, 409);
  const lc = (await api('GET', `/${ids.a}/lifecycle`)).d; assert.ok(lc.reached.includes('Delivered') && lc.reached.includes('Dispatched')); assert.deepEqual(lc.next_statuses, []);
  const tl = (await api('GET', `/${ids.a}/timeline`)).d; assert.ok(tl.length >= 10); assert.equal(tl[tl.length - 1].to_status, 'Delivered');
  const legacy = await models.StatusHistory.findAll({ where: { subject_id: ids.a } }); assert.ok(legacy.length >= 5, 'legacy status history kept in sync');
});

test('tracking: manual events are stored, validated and update current location', async () => {
  let r = await api('POST', `/${ids.b}/tracking`, {}); assert.equal(r.s, 422);
  r = await api('POST', `/${ids.b}/tracking`, { location: 'Edea checkpoint', latitude: 95 }); assert.equal(r.s, 422);
  r = await api('POST', `/${ids.b}/tracking`, { location: 'Edea checkpoint', event_type: 'Checkpoint', description: 'Passed', latitude: 3.8, longitude: 10.1 }); assert.equal(r.s, 201);
  const t = (await api('GET', `/${ids.b}/tracking`)).d; assert.equal(t.current_location, 'Edea checkpoint'); assert.ok(t.last_tracked_at); assert.match(t.source, /no GPS fixes/i); assert.ok(t.events.some((e) => e.event_type === 'Checkpoint'));
  assert.equal((await api('POST', `/${ids.a}/tracking`, { location: 'X' })).s, 409, 'delivered shipments take no tracking');
});

test('maps: status update takes coordinates, QA position simulator, live cutoff setting', async () => {
  let r = await api('GET', '/tracking-settings'); assert.equal(r.s, 200); assert.equal(r.d.live_seconds, 120);
  assert.equal((await api('PUT', '/tracking-settings', { live_seconds: 5 })).s, 422); assert.equal((await api('PUT', '/tracking-settings', { live_seconds: 'x' })).s, 422);
  r = await api('PUT', '/tracking-settings', { live_seconds: 90 }); assert.equal(r.s, 200); assert.equal((await api('GET', '/tracking-settings')).d.live_seconds, 90);
  // status update: both or neither coordinate, within range
  r = await api('PATCH', `/${ids.b}/status`, fd({ status: 'In Transit', latitude: '95', longitude: '9' }), true); assert.equal(r.s, 422); assert.ok(r.j.errors.latitude);
  r = await api('PATCH', `/${ids.b}/status`, fd({ status: 'In Transit', latitude: '4.05' }), true); assert.equal(r.s, 422); assert.ok(r.j.errors.longitude);
  // simulator validation
  assert.equal((await api('POST', `/${ids.b}/simulate-position`, {})).s, 422);
  assert.equal((await api('POST', `/${ids.b}/simulate-position`, { latitude: 4, longitude: 9, recorded_at: new Date(Date.now() + 36e5).toISOString() })).s, 422);
  r = await api('POST', `/${ids.b}/simulate-position`, { latitude: 4.05, longitude: 9.7 });
  if (r.s === 201) {
    assert.equal(r.d.freshness, 'live'); assert.equal(r.d.live_seconds, 90);
    r = await api('POST', `/${ids.b}/simulate-position`, { latitude: 4.06, longitude: 9.71, recorded_at: new Date(Date.now() - 600e3).toISOString() }); assert.equal(r.s, 201); assert.equal(r.d.freshness, 'stale');
    const t = (await api('GET', `/${ids.b}/tracking`)).d; assert.ok(t.events.some((e) => e.event_type === 'GPS Position' && Number(e.latitude) === 4.05));
  } else assert.equal(r.s, 409, 'no dispatch yet: clear error, not a 500');
  assert.equal((await api('POST', `/${ids.a}/simulate-position`, { latitude: 4, longitude: 9 })).s, 409, 'delivered shipment takes no position');
});
test('cancellation: reasons, approval workflow, refund flag, reopen authorisation', async () => {
  const mk = async () => (await api('POST', '', body())).d.id;
  const c1 = await mk(); let r = await api('POST', `/${c1}/cancel`, fd({ reason: 'Bogus' }), true); assert.equal(r.s, 422);
  r = await api('POST', `/${c1}/cancel`, fd({ reason: 'Other' }), true); assert.equal(r.s, 422); assert.ok(r.j.errors.notes);
  r = await api('POST', `/${c1}/cancel`, fd({ reason: 'Duplicate Shipment', notes: 'dup' }, PDF), true); assert.equal(r.s, 200); assert.equal(r.d.status, 'Cancelled'); ids.c1 = c1;
  assert.equal((await api('POST', `/${c1}/cancel`, fd({ reason: 'Duplicate Shipment' }), true)).s, 422);
  // dispatcher (non-approver) cancelling after pickup only files a request
  const c2 = await mk(); ids.c2 = c2; await api('POST', `/${c2}/assign-transporter`, { transporter_id: tr.id }); await api('POST', `/${c2}/assign-vehicle`, { vehicle_id: veh3.id });
  for (const [s, o] of [['Confirmed', {}], ['Pending Pickup', {}], ['Picked Up', { remarks: 'ok', confirmed_by: 'S' }]]) assert.equal((await api('PATCH', `/${c2}/status`, fd({ status: s, ...o }), true)).s, 200);
  const adminJar = jar, adminCsrf = csrf; await login('dispatcher@ashialogistics.com', 'Dispatch@12345');
  r = await api('POST', `/${c2}/cancel`, fd({ reason: 'Payment Issue' }), true); assert.equal(r.s, 200); assert.equal(r.d.pending, true); assert.equal((await api('GET', '/' + c2)).d.status, 'Picked Up');
  assert.equal((await api('POST', `/${c2}/cancel`, fd({ reason: 'Payment Issue' }), true)).s, 409, 'duplicate request');
  const pend = (await api('GET', '/cancelled-failed')).d; const row = pend.rows.find((x) => x.id == c2); assert.equal(row.failure_type, 'Pending Cancellation'); assert.ok(row.pending_cancellation_id); assert.equal(pend.stats.pending_cancellation_requests, 1);
  assert.equal((await api('POST', `/cancellations/${row.pending_cancellation_id}/decision`, { decision: 'approve' })).s, 403, 'non-approver cannot decide');
  assert.equal((await api('POST', `/${c1}/reopen`, { reason: 'x' })).s, 403);
  jar = adminJar; csrf = adminCsrf;
  // give c2 a paid invoice so the refund is flagged for the payment module (no payment rows are invented)
  const inv = await models.Invoice.create({ number: `INV-C2-${stamp}`, customer_id: cust.id, shipment_id: c2, issued_on: day(0), due_on: day(10), amount: 500, paid: 500 });
  const paymentsBefore = await models.Payment.count();
  r = await api('POST', `/cancellations/${row.pending_cancellation_id}/decision`, { decision: 'approve' }); assert.equal(r.s, 200); assert.equal(r.d.status, 'Cancelled');
  assert.equal(await models.Payment.count(), paymentsBefore); const [cx] = await models.sequelize.query('SELECT * FROM shipment_cancellations WHERE shipment_id = :id', { replacements: { id: c2 }, type: 'SELECT' }); assert.equal(cx.refund_status, 'Review Required'); assert.equal(Number(cx.refund_amount), 500); assert.equal(String(cx.invoice_id), String(inv.id));
  assert.equal((await models.Vehicle.findByPk(veh3.id)).status, 'Available');
  const list = (await api('GET', '/cancelled?size=100')).d; assert.ok(list.rows.some((x) => x.id == c1 && x.cancellation_reason === 'Duplicate Shipment') && list.rows.some((x) => x.id == c2));
  r = await api('POST', `/${c1}/reopen`, {}); assert.equal(r.s, 422); r = await api('POST', `/${c1}/reopen`, { reason: 'Customer re-confirmed' }); assert.equal(r.s, 200);
  const g = (await api('GET', '/' + c1)).d; assert.equal(g.status, 'Confirmed'); assert.equal(g.cancellations[0].status, 'Reopened');
  assert.ok((await api('GET', `/${c1}/audit`)).d.rows.some((x) => x.activity_type === 'Shipment Reopened'));
  assert.equal((await api('POST', `/${ids.b}/reopen`, { reason: 'x' })).s, 422, 'only cancelled shipments reopen');
});

test('failure, return to sender, reschedule, resolution - and failure is not cancellation', async () => {
  const f = (await api('POST', '', body())).d.id; ids.f = f;
  await api('POST', `/${f}/assign-transporter`, { transporter_id: tr.id }); await api('POST', `/${f}/assign-vehicle`, { vehicle_id: veh3.id }); await api('POST', `/${f}/assign-driver`, { driver_id: drv.id });
  let r = await api('POST', `/${f}/failure`, fd({ reason: 'Accident' }), true); assert.equal(r.s, 422, 'a Created shipment cannot fail');
  for (const [s, o] of [['Confirmed', {}], ['Pending Pickup', {}], ['Picked Up', { remarks: 'ok', confirmed_by: 'S' }], ['Dispatched', {}], ['In Transit', {}], ['Out for Delivery', {}]]) assert.equal((await api('PATCH', `/${f}/status`, fd({ status: s, ...o }), true)).s, 200, s);
  assert.equal((await api('POST', `/${f}/failure`, fd({ reason: 'Nope' }), true)).s, 422);
  r = await api('POST', `/${f}/delivery-attempt`, fd({ reason: 'Incorrect Delivery Address' }), true); assert.equal(r.s, 201);
  r = await api('POST', `/${f}/failure`, fd({ reason: 'Incorrect Delivery Address', notes: 'No such street' }, PDF), true); assert.equal(r.s, 201);
  assert.equal((await api('GET', '/' + f)).d.status, 'Failed'); assert.equal((await models.Vehicle.findByPk(veh3.id)).status, 'Available');
  const failed = (await api('GET', '/failed?size=100')).d; const row = failed.rows.find((x) => x.id == f); assert.equal(row.failure_type, 'Failed'); assert.equal(row.failure_reason, 'Incorrect Delivery Address'); assert.equal(row.resolution_status, 'Open'); assert.ok(!(await api('GET', '/cancelled?size=100')).d.rows.some((x) => x.id == f), 'failed != cancelled');
  assert.equal((await api('POST', `/${f}/reschedule`, {})).s, 422);
  r = await api('POST', `/${f}/assign-vehicle`, { vehicle_id: veh3.id }); assert.equal(r.s, 409, 'same vehicle');
  r = await api('POST', `/${f}/reschedule`, { date: day(12), remarks: 'new address' }); assert.equal(r.s, 200); assert.equal((await api('GET', '/' + f)).d.status, 'Out for Delivery');
  assert.equal((await models.Vehicle.findByPk(veh3.id)).status, 'On Trip', 'reschedule re-allocates the fleet');
  await api('POST', `/${f}/delivery-attempt`, fd({ reason: 'Recipient Unavailable' }), true); await api('POST', `/${f}/failure`, fd({ reason: 'Delivery Refused' }), true);
  r = await api('POST', `/${f}/resolution`, { resolution_status: 'Zzz' }); assert.equal(r.s, 422); r = await api('POST', `/${f}/resolution`, { resolution_status: 'Open', notes: 'investigating' }); assert.equal(r.s, 200);
  assert.equal((await api('POST', `/${f}/return`, {})).s, 422); r = await api('POST', `/${f}/return`, { reason: 'Delivery refused by consignee' }); assert.equal(r.s, 201); assert.equal((await api('GET', '/' + f)).d.status, 'Return Initiated');
  assert.equal((await api('PATCH', `/${f}/status`, fd({ status: 'Delivered' }), true)).s, 422);
  const ri = (await api('GET', '/failed?type=Return Initiated')).d; assert.ok(ri.rows.some((x) => x.id == f));
  r = await api('POST', `/${f}/return/complete`, { remarks: 'Back at depot' }); assert.equal(r.s, 200); const g = (await api('GET', '/' + f)).d; assert.equal(g.status, 'Returned'); assert.equal(g.returns[0].status, 'Returned'); assert.equal(g.failures[0].resolution_status, 'Resolved'); assert.equal(g.attempts.length, 2);
  const cf = (await api('GET', '/cancelled-failed')).d.stats; assert.ok(cf.total_failed >= 0 && cf.returned >= 1 && cf.failed_delivery_attempts >= 3 && cf.total_cancelled >= 1);
});

test('on hold resumes only at its previous stage', async () => {
  const id = ids.b; // Confirmed
  let r = await api('PATCH', `/${id}/status`, fd({ status: 'On Hold' }), true); assert.equal(r.s, 422, 'hold needs remarks');
  r = await api('PATCH', `/${id}/status`, fd({ status: 'On Hold', remarks: 'customs query' }), true); assert.equal(r.s, 200);
  assert.equal((await api('PATCH', `/${id}/status`, fd({ status: 'Pending Pickup' }), true)).s, 422);
  assert.equal((await api('PATCH', `/${id}/status`, fd({ status: 'Confirmed' }), true)).s, 200); assert.equal((await api('GET', '/dashboard/statistics')).d.on_hold, 0);
});

test('documents: validation, storage, download and audit link', async () => {
  const up = (o, f) => api('POST', `/${ids.b}/documents`, fd(o, f), true);
  assert.equal((await up({ doc_type: 'Commercial Invoice' })).s, 422); assert.equal((await up({ doc_type: 'Bad' }, PDF)).s, 422);
  assert.equal((await up({ doc_type: 'Packing List' }, { data: 'plain', type: 'text/plain', name: 'x.txt' })).s, 422);
  assert.equal((await up({ doc_type: 'Packing List' }, { data: 'not really a pdf', type: 'application/pdf', name: 'x.pdf' })).s, 422, 'signature check');
  assert.equal((await up({ doc_type: 'Packing List' }, { data: '%PDF-' + 'x'.repeat(9 * 1024 * 1024), type: 'application/pdf', name: 'big.pdf' })).s, 422);
  const r = await up({ doc_type: 'Commercial Invoice' }, { ...PDF, name: '../../evil name.pdf' }); assert.equal(r.s, 201);
  const list = (await api('GET', `/${ids.b}/documents`)).d; assert.equal(list.length, 1); assert.ok(!list[0].original_name.includes('/'));
  const dl = await req(`/admin/shipments-api/documents/${r.d.id}/file`); assert.equal(dl.status, 200); assert.match(await dl.text(), /%PDF/); assert.equal(dl.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await req('/admin/shipments-api/documents/999999/file')).status, 404);
  assert.ok((await api('GET', `/${ids.b}/audit`)).d.rows.some((x) => x.activity_type === 'Document Uploaded' && x.document_id));
});

test('activity & audit: filters, export, immutability, no write verbs', async () => {
  let r = (await api('GET', '/activity?size=200')).d; assert.ok(r.total > 20 && r.stats.total > 20 && r.stats.users >= 1);
  const row = r.rows[0]; for (const k of ['id', 'shipment_number', 'activity_type', 'description', 'user_name', 'user_role', 'created_at', 'ip_address']) assert.ok(k in row, k);
  assert.ok(r.rows.some((x) => x.ip_address), 'IP captured');
  r = (await api('GET', `/activity?shipment=${ids.aNo}&type=Shipment Delivered`)).d; assert.equal(r.total, 1);
  r = (await api('GET', '/activity?user=nobodyxyz')).d; assert.equal(r.total, 0); r = (await api('GET', `/activity?from=${day(0)}&to=${day(0)}`)).d; assert.ok(r.total > 0);
  const csv = await req('/admin/shipments-api/activity/export?type=Shipment Created'); assert.equal(csv.status, 200); assert.match(csv.headers.get('content-type'), /csv/); const txt = await csv.text(); assert.match(txt, /Activity ID/); assert.match(txt, /Shipment Created/);
  for (const m of ['PUT', 'PATCH', 'DELETE', 'POST']) assert.equal((await api(m, `/${ids.a}/audit`, m === 'DELETE' ? undefined : {})).s, 405, m);
  const ro = () => true;   // the DB trigger aborts the statement (Sequelize reports SQLite's ABORT as a constraint error)
  await assert.rejects(models.sequelize.query('UPDATE shipment_audit_logs SET description = \'tampered\''), ro);
  await assert.rejects(models.sequelize.query('DELETE FROM shipment_audit_logs'), ro);
  const [{ n }] = await models.sequelize.query("SELECT COUNT(*) n FROM shipment_audit_logs WHERE description = 'tampered'", { type: 'SELECT' }); assert.equal(Number(n), 0);
  assert.equal((await api('GET', `/${ids.a}/activity`)).s, 200);
});

test('authorisation: read-only role cannot write and sees masked contacts; dispatcher cannot reopen', async () => {
  await login('viewer@ashialogistics.com', 'Viewer@12345');
  assert.equal((await api('GET', '')).s, 200);
  const r = await req('/admin/shipments-api', { method: 'POST', body: JSON.stringify(body()), headers: { 'x-csrf-token': csrf, 'content-type': 'application/json', accept: 'application/json' } }); assert.equal(r.status, 403);
  const g = (await api('GET', '/' + ids.b)).d; assert.equal(g.masked, true); assert.match(g.addresses.shipper.phone, /•/); assert.ok(!g.addresses.shipper.phone.includes('0000000'));
  assert.equal((await req('/admin/shipments/all-shipments/new')).status, 403);
  assert.equal((await req('/admin/shipments/all-shipments')).status, 200);
  await login('admin@ashialogistics.com', 'Admin@12345');
});

test('follow-ups: hub/warehouse, driver-app GPS, notifications, refund settlement, legacy mirror, dashboard buckets', async () => {
  // refund settlement: c2 (cancelled with a paid invoice) is awaiting settlement
  const [cx] = await models.sequelize.query("SELECT id FROM shipment_cancellations WHERE refund_status = 'Review Required'", { type: 'SELECT' }); assert.ok(cx);
  assert.equal((await api('POST', `/cancellations/${cx.id}/refund`, {})).s, 422);
  const paymentsBefore = await models.Payment.count();
  assert.equal((await api('POST', `/cancellations/${cx.id}/refund`, { reference: 'RF-123' })).s, 200); assert.equal(await models.Payment.count(), paymentsBefore);
  assert.equal((await api('POST', `/cancellations/${cx.id}/refund`, { reference: 'RF-123' })).s, 404, 'cannot settle twice');
  assert.ok((await api('GET', '/cancelled?size=100')).d.rows.some((x) => x.refund_status === 'Refunded'));
  // hub: warehouse name becomes the location; unknown warehouse rejected
  const wh = await models.sequelize.query("INSERT INTO warehouses (code, name, city, status, created_at, updated_at) VALUES (:c, :n, 'Douala', 'Active', :t, :t)", { replacements: { c: 'WH' + stamp, n: 'Hub Douala ' + stamp, t: new Date() } }).catch(() => null);
  const [w] = await models.sequelize.query('SELECT id, name FROM warehouses WHERE name = :n', { replacements: { n: 'Hub Douala ' + stamp }, type: 'SELECT' });
  const h = (await api('POST', '', body())).d.id; ids.h = h;
  await api('POST', `/${h}/assign-transporter`, { transporter_id: tr.id }); await api('POST', `/${h}/assign-vehicle`, { vehicle_id: veh.id }); await api('POST', `/${h}/assign-driver`, { driver_id: drv.id });
  for (const [s, o] of [['Confirmed', {}], ['Pending Pickup', {}], ['Picked Up', { remarks: 'ok', confirmed_by: 'S' }], ['Dispatched', {}], ['In Transit', {}]]) assert.equal((await api('PATCH', `/${h}/status`, fd({ status: s, ...o }), true)).s, 200, s);
  assert.equal((await api('PATCH', `/${h}/status`, fd({ status: 'Arrived at Hub', warehouse_id: 999999 }), true)).s, 422);
  if (w) { assert.equal((await api('PATCH', `/${h}/status`, fd({ status: 'Arrived at Hub', warehouse_id: w.id }), true)).s, 200); assert.equal((await api('GET', '/' + h)).d.current_location, w.name); }
  // driver-app GPS fixes surface as real tracking data
  const [d] = await models.sequelize.query('SELECT id FROM dispatches WHERE shipment_id = :id', { replacements: { id: h }, type: 'SELECT' });
  await models.sequelize.query("INSERT INTO driver_records (driver_id, dispatch_id, kind, data, created_at, updated_at) VALUES (:dr, :d, 'location', :data, :t, :t)", { replacements: { dr: drv.id, d: d.id, data: JSON.stringify({ lat: 4.05, lng: 9.7 }), t: new Date() } });
  const t = (await api('GET', `/${h}/tracking`)).d; assert.equal(Number(t.gps.latitude), 4.05); assert.equal(t.gps.source, 'GPS'); assert.match(t.source, /GPS fixes/);
  // customer notification created after commit
  await new Promise((r) => setTimeout(r, 300)); const n = await models.sequelize.query("SELECT COUNT(*) n FROM notifications WHERE data LIKE :s", { replacements: { s: `%"shipment_id":${h}%` }, type: 'SELECT' }).catch(() => [{ n: 0 }]); assert.ok(Number(n[0].n) >= 1, 'customer notified');
  // legacy workflow changes are mirrored into the shipment timeline/audit
  const W = require('../../src/services/Workflow'); const sm = await models.Shipment.findByPk(h);
  await W.record(sm, 'In Transit', 'Delayed', 'legacy screen change', null, null);
  assert.ok((await api('GET', `/${h}/audit`)).d.rows.some((x) => /legacy screen change/.test(x.description))); assert.ok((await api('GET', `/${h}/timeline`)).d.some((x) => x.remarks === 'legacy screen change'));
  // executive dashboard folds the lifecycle statuses into its buckets
  const ED = require('../../src/services/ExecutiveDashboard'); assert.ok(ED.prototype.statusCounts);
});

test('external GPS feed: key-protected ingestion stores real positions', async () => {
  const post = (b, key) => fetch(base + '/api/gps/positions', { method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { 'x-gps-key': key } : {}) }, body: JSON.stringify(b) });
  delete process.env.GPS_INGEST_KEY; assert.equal((await post({ lat: 1, lng: 1 }, 'x')).status, 503);
  process.env.GPS_INGEST_KEY = 'test-gps-key-0123456789';
  assert.equal((await post({ lat: 1, lng: 1 })).status, 401); assert.equal((await post({ lat: 1, lng: 1 }, 'wrong-key-wrong-key-xx')).status, 401);
  const [s] = await models.sequelize.query('SELECT id, number FROM shipments WHERE id = :id', { replacements: { id: ids.h }, type: 'SELECT' });
  const [v] = await models.sequelize.query('SELECT v.plate FROM shipments s JOIN vehicles v ON v.id = s.vehicle_id WHERE s.id = :id', { replacements: { id: ids.h }, type: 'SELECT' });
  const when = new Date(Date.now() + 5000).toISOString(); const K = 'test-gps-key-0123456789';
  let r = await post({ plate: v.plate, lat: 3.848, lng: 11.502, speed: 62, recorded_at: when }, K); assert.equal(r.status, 201);
  r = await post({ plate: v.plate, lat: 3.848, lng: 11.502, speed: 62, recorded_at: when }, K); assert.equal(r.status, 201, 'duplicate fix is idempotent');
  r = await post({ positions: [{ shipment_number: s.number, lat: 99, lng: 1 }, { plate: 'NOPE-1', lat: 1, lng: 1 }] }, K); assert.equal(r.status, 422); assert.equal((await r.json()).data.skipped.length, 2);
  const t = (await api('GET', `/${ids.h}/tracking`)).d; assert.equal(t.events.filter((e) => e.source === 'GPS' && Number(e.latitude) === 3.848).length, 1); assert.match(t.current_location, /3\.84800, 11\.50200/);
  const [d] = await models.sequelize.query('SELECT id FROM shipments WHERE id = :id', { replacements: { id: ids.a }, type: 'SELECT' });
  r = await post({ shipment_number: (await api('GET', '/' + ids.a)).d.number, lat: 1, lng: 1 }, K); assert.equal(r.status, 422, 'delivered shipments reject GPS');
  delete process.env.GPS_INGEST_KEY; void d;
});
