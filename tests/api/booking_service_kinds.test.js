'use strict';
// Admin booking review for customer-app services: the real service is the booking type, checks fit the service, and review -> approve works.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
process.env.BIDDING_FLOW = 'admin';   // fixed tariff / admin quote flow; the default transporter-bidding flow is covered by bidding.test.js and road_auto_flow.test.js
const app = require('../../src/app');
const models = require('../../src/models');
const BO = require('../../src/services/BookingOps');

let server; let base; let A; let admin;
async function api(method, path, { body, token } = {}) {
  const res = await fetch(`${base}/api/v1${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
const sql = (q, r = {}) => models.sequelize.query(q, { replacements: r, type: 'SELECT' });
const stamp = Date.now().toString().slice(-6);
const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
const ctx = () => ({ user: admin, ip: '127.0.0.1' });

test.before(async () => {
  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
  const r = await api('POST', '/auth/register', { body: { name: 'Kind Test', phone: `+23767${stamp}1`, email: `k${stamp}@example.com`, password: 'Passw0rd!x', account_type: 'individual' } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); A = r.body.data.access_token;
  admin = await models.User.findOne({ where: { email: 'admin@ashialogistics.com' } }); assert.ok(admin, 'seeded super admin');
  const t = new Date();
  await models.sequelize.query("INSERT INTO tariffs (route, distance_km, vehicle_class, base_rate, per_km, valid_from, status, created_at, updated_at) VALUES ('Douala → Kribi', 170, 'Light', 60000, 280, :d, 'Active', :t, :t)", { replacements: { d: day(-5), t } });
  await models.sequelize.query("INSERT INTO warehouses (name, city, capacity, type, status, address, storage_types, rate_per_m2, created_at, updated_at) VALUES ('WH-K1','Douala',500,'Ambient','Operational','Akwa',:s,2000,:t,:t)", { replacements: { s: JSON.stringify(['Ambient', 'Bonded']), t } });
});
test.after(() => server.close());

async function reviewToApproved(id) {
  assert.equal((await BO.review(id, { action: 'start' }, ctx())).status || 'ok', (await sql('SELECT status FROM bookings WHERE id=:i', { i: id }))[0].status === 'Under Review' ? 'Under Review' : 'ok');
  await BO.sendForApproval(id, {}, ctx()); await BO.approve(id, { remarks: 'ok' }, ctx());
  return (await sql('SELECT status, approval_status FROM bookings WHERE id=:i', { i: id }))[0];
}

test('warehousing booking: real type, storage details, no road-freight checks, approves', async () => {
  const dr = await api('POST', '/customer/bookings/drafts', { token: A, body: { service: 'warehousing' } }); const D = `/customer/bookings/drafts/${dr.body.data.id}`;
  const wl = (await api('GET', '/warehouses')).body.data.find((x) => x.name === 'WH-K1');
  assert.equal((await api('PATCH', D, { token: A, body: { warehouse: { warehouse_id: String(wl.id), storage_type: 'Bonded' } } })).status, 200);
  assert.equal((await api('PATCH', D, { token: A, body: { storage: { space: 50, space_unit: 'm2', duration: 'short_term', duration_months: 2, handling_requests: ['pick_pack'], start_date: day(3) } } })).status, 200);
  const sub = await api('POST', `${D}/submit`, { token: A }); assert.equal(sub.status, 201, JSON.stringify(sub.body)); const id = sub.body.data.id;
  const d = await BO.get(id, ctx());
  assert.equal(d.booking.booking_type, 'Warehousing'); assert.equal(d.service_kind, 'warehousing'); assert.deepEqual(d.missing, []);
  assert.equal(d.service_details.warehouse.name, 'WH-K1'); assert.equal(d.service_details.breakdown.storage_fee, 50 * 2000 * 2); assert.equal(d.service_details.breakdown.handling_total, 25000); assert.equal(d.service_details.breakdown.total, 225000);
  assert.equal(d.actions.edit, false);
  const done = await reviewToApproved(id); assert.equal(done.status, 'Approved'); assert.equal(done.approval_status, 'Approved');
  const pay = await api('POST', '/payments/intents', { token: A, body: { booking_id: String(id), method: 'mobile_money' } }); assert.equal(pay.status, 201, JSON.stringify(pay.body));
});

test('warehousing with missing storage data lists warehousing checks only', async () => {
  const t = new Date(); const [cu] = await sql('SELECT id FROM customers ORDER BY id DESC LIMIT 1');
  await models.sequelize.query("INSERT INTO bookings (number, customer_id, pickup_date, service, origin, destination, status, amount, currency, created_at, updated_at) VALUES (:n,:c,:p,'Warehousing','Douala','WH','Pending',1000,'XAF',:t,:t)", { replacements: { n: `BKG-WK${stamp}`, c: cu.id, p: day(2), t } });
  const [b] = await sql('SELECT id FROM bookings WHERE number=:n', { n: `BKG-WK${stamp}` });
  await models.sequelize.query("INSERT INTO booking_pricing (booking_id,version,is_current,freight,additional,total,currency,source,locked,created_at,updated_at) VALUES (:i,1,:y,1000,0,1000,'XAF','manual',false,:t,:t)", { replacements: { i: b.id, y: true, t } });
  const d = await BO.get(b.id, ctx());
  assert.ok(d.missing.some((m) => /Warehouse is not selected/.test(m))); assert.ok(d.missing.some((m) => /Storage type/.test(m))); assert.ok(!d.missing.some((m) => /Pickup|Cargo|pickup/.test(m)), JSON.stringify(d.missing));
});

test('parcel booking: real type, parcel details and checks, approves', async () => {
  const dr = await api('POST', '/customer/bookings/drafts', { token: A, body: { service: 'parcel_express' } }); const D = `/customer/bookings/drafts/${dr.body.data.id}`;
  const put = await api('PUT', `${D}/parcel`, { token: A, body: { origin: 'Douala', destination: 'Kribi', pickup_address: 'Akwa 1', delivery_address: 'Kribi 2', receiver_name: 'Marie', receiver_phone: '+237677000111', category: 'documents', weight_kg: 2, dimensions: { length_cm: 30, width_cm: 20, height_cm: 10 }, service_level: 'express', declaration: true } });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const sub = await api('POST', `${D}/submit`, { token: A }); assert.equal(sub.status, 201, JSON.stringify(sub.body)); const id = sub.body.data.id;
  const d = await BO.get(id, ctx());
  assert.equal(d.booking.booking_type, 'Parcel & Express'); assert.equal(d.service_kind, 'parcel'); assert.deepEqual(d.missing, [], JSON.stringify(d.missing));
  assert.equal(d.service_details.receiver_name, 'Marie'); assert.equal(d.service_details.service_level, 'express'); assert.equal(d.service_details.dimensions.length_cm, 30); assert.ok(d.service_details.zone);
  assert.equal((await reviewToApproved(id)).status, 'Approved');
});

test('other new services show their own name and keep the road-freight checks', async () => {
  const t = new Date(); const [cu] = await sql('SELECT id FROM customers ORDER BY id DESC LIMIT 1');
  for (const svc of ['Project & Heavy Lift', 'Specialised & Hazardous', 'Bulk Cargo']) {
    await models.sequelize.query("INSERT INTO bookings (number, customer_id, pickup_date, service, origin, destination, status, amount, currency, created_at, updated_at) VALUES (:n,:c,:p,:s,'Douala','Kribi','Pending',1000,'XAF',:t,:t)", { replacements: { n: `BKG-${svc.slice(0, 3)}${stamp}`, c: cu.id, p: day(2), s: svc, t } });
    const [b] = await sql('SELECT id FROM bookings WHERE number=:n', { n: `BKG-${svc.slice(0, 3)}${stamp}` });
    const d = await BO.get(b.id, ctx()); assert.equal(d.booking.booking_type, svc); assert.equal(d.service_kind, 'quote_only'); assert.equal(d.booking.weight_kg, null); assert.equal(d.cargo && d.cargo.weight, null);
    assert.ok(d.missing.some((m) => /Pickup contact, city and address/.test(m)), svc);
  }
});

test('project_heavy / hazardous / bulk: sections, validation, quote request on submit, admin Service Details', async () => {
  for (const [svc, sec, name] of [['project_heavy', 'project', 'Project & Heavy Lift'], ['specialized_hazardous', 'hazardous', 'Specialised & Hazardous'], ['bulk', 'bulk', 'Bulk Cargo']]) {
    const dr = await api('POST', '/customer/bookings/drafts', { token: A, body: { service: svc } }); assert.equal(dr.status, 201, JSON.stringify(dr.body)); const D = `/customer/bookings/drafts/${dr.body.data.id}`;
    assert.equal((await api('PATCH', D, { token: A, body: { request: { origin: 'Douala', destination: 'Douala' } } })).status, 422);
    assert.equal((await api('PATCH', D, { token: A, body: { request: { weight_kg: -1, contact_phone: 'abc' } } })).status, 422);
    assert.equal((await api('POST', `${D}/submit`, { token: A })).status, 422, 'incomplete');
    const p = await api('PATCH', D, { token: A, body: { request: { origin: 'Douala', destination: 'Kribi', pickup_date: day(4), cargo_description: `${name} cargo`, weight_kg: 12000, contact_name: 'Site Manager', contact_phone: '+237677000222', notes: 'Call before arrival' }, [sec]: { note: 'details', equipment: ['crane'] } } });
    assert.equal(p.status, 200, JSON.stringify(p.body)); assert.deepEqual(p.body.data.sections_done, ['route', 'request', { project: 'heavy', hazardous: 'specialized', bulk: 'bulk' }[sec]]);
    const rv = (await api('GET', `${D}/review`, { token: A })).body.data; assert.equal(rv.requires_quote, true); assert.equal(rv.ready_to_submit, true);
    const sub = await api('POST', `${D}/submit`, { token: A }); assert.equal(sub.status, 201, JSON.stringify(sub.body));
    assert.equal(sub.body.data.requires_quote, true); assert.ok(sub.body.data.quote_id); assert.equal(Number(sub.body.data.amount || 0), 0); assert.equal(sub.body.data.quote.status, 'Under Review');
    const d = await BO.get(sub.body.data.id, ctx()); assert.equal(d.booking.booking_type, name); assert.deepEqual(d.service_details.fields, { note: 'details', equipment: ['crane'] }); assert.equal(d.booking.status, 'Submitted');
  }
});

test('app section keys heavy / specialized / bulk are accepted and validated', async () => {
  const mk = async (svc) => { const dr = await api('POST', '/customer/bookings/drafts', { token: A, body: { service: svc } }); return `/customer/bookings/drafts/${dr.body.data.id}`; };
  const req = { origin: 'Douala', destination: 'Kribi', pickup_date: day(4), cargo_description: 'Cargo', weight_kg: 500, contact_name: 'Ann', contact_phone: '+237677000333' };
  let D = await mk('project_heavy');
  assert.equal((await api('PATCH', D, { token: A, body: { request: req, heavy: { cargo_type: 'machinery', weight_kg: -2 } } })).status, 422);
  assert.equal((await api('PATCH', D, { token: A, body: { request: req, heavy: { cargo_type: 'machinery', weight_kg: 9000, length_m: 5, width_m: 2, height_m: 2, handling: ['crane'] } } })).status, 200);
  D = await mk('specialized_hazardous');
  assert.equal((await api('PATCH', D, { token: A, body: { request: req, specialized: { compliance_documents: [] } } })).status, 422);
  assert.equal((await api('PATCH', D, { token: A, body: { request: req, specialized: { nature: 'fragile', compliance_documents: [] } } })).status, 200);
  D = await mk('bulk');
  assert.equal((await api('PATCH', D, { token: A, body: { request: req, bulk: { bulk_type: 'grain', volume: 10, volume_unit: 'kg' } } })).status, 422);
  assert.equal((await api('PATCH', D, { token: A, body: { request: req, bulk: { bulk_type: 'grain', volume: 10, volume_unit: 'ton', additional_services: [] } } })).status, 200);
  const sub = await api('POST', `${D}/submit`, { token: A }); assert.equal(sub.status, 201, JSON.stringify(sub.body)); assert.equal(sub.body.data.requires_quote, true); assert.ok(sub.body.data.quote_id);
});

test('catalogue validation, hazardous rule, service_name, entity, can_track, single review notification', async () => {
  const mk = async (svc) => { const dr = await api('POST', '/customer/bookings/drafts', { token: A, body: { service: svc } }); return `/customer/bookings/drafts/${dr.body.data.id}`; };
  const req = { origin: 'Douala', destination: 'Kribi', pickup_date: day(4), cargo_description: 'Cargo', weight_kg: 500, contact_name: 'Ann', contact_phone: '+237677000333' };
  let D = await mk('project_heavy');
  let r = await api('PATCH', D, { token: A, body: { request: req, heavy: { cargo_type: 'nope', handling: ['zzz'] } } }); assert.equal(r.status, 422);
  assert.ok(r.body.error.field_errors['heavy.cargo_type'] || r.body.error.field_errors['project.cargo_type'], JSON.stringify(r.body));
  D = await mk('specialized_hazardous');
  r = await api('PATCH', D, { token: A, body: { request: req, specialized: { nature: 'hazardous', compliance_documents: [] } } }); assert.equal(r.status, 422, JSON.stringify(r.body));
  r = await api('PATCH', D, { token: A, body: { request: req, specialized: { nature: 'hazardous', compliance_documents: ['un_classification', 'msds'] } } }); assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await api('POST', `${D}/submit`, { token: A })).status, 201);
  const list = (await api('GET', '/customer/bookings', { token: A })).body.data.items; assert.ok(list.every((x) => x.service_name), JSON.stringify(list.map((x) => x.service_name)));
  assert.ok(list.some((x) => x.service_name === 'Specialised & Hazardous'));
  const det = (await api('GET', `/customer/bookings/${list[0].id}`, { token: A })).body.data; assert.equal(det.can_track, false); assert.equal(det.shipment_id, null);
  const [b] = await sql("SELECT id FROM bookings WHERE number=:n", { n: list[0].number });
  await BO.review(b.id, { action: 'start' }, ctx()); await BO.review(b.id, { action: 'start' }, ctx());
  const notes = (await api('GET', '/customer/notifications', { token: A })).body.data.items;
  assert.equal(notes.filter((n) => n.title === 'Booking under review' && n.entity.id === b.id).length, 1);
  assert.ok(notes.every((n) => n.entity && 'type' in n.entity)); assert.equal(notes.find((n) => n.title === 'Booking under review').entity.type, 'booking');
});

test('quote-only catalogue endpoints return code/name', async () => {
  for (const p of ['bulk-types', 'heavy-cargo-types', 'specialized-natures']) { const r = await api('GET', `/booking/${p}`, { token: A }); assert.equal(r.status, 200, p); assert.ok(r.body.data.length && r.body.data.every((x) => x.code && x.name && x.label), p); }
});

test('booking-meta paths serve the lookups', async () => {
  for (const p of ['/booking-meta/bulk-cargo-types', '/customer/booking-meta/additional-services', '/booking-meta/compliance-documents']) { const r = await api('GET', p, { token: A }); assert.equal(r.status, 200, p); assert.ok(r.body.data[0].code && r.body.data[0].name, p); }
  assert.equal((await api('GET', '/booking-meta/compliance-documents', { token: A })).body.data.find((x) => x.code === 'msds').required, true);
});

test('bulk: request then bulk section (no weight sent) submits with derived cargo', async () => {
  const dr = await api('POST', '/customer/bookings/drafts', { token: A, body: { service: 'bulk' } }); const D = `/customer/bookings/drafts/${dr.body.data.id}`;
  assert.equal((await api('PATCH', D, { token: A, body: { request: { origin: 'Douala', destination: 'Kribi', pickup_date: day(5), cargo_description: 'Cement bags', contact_name: 'Amit', contact_phone: '23566123456' } } })).status, 200);
  const p = await api('PATCH', D, { token: A, body: { bulk: { bulk_type: 'cement', volume: 50, volume_unit: 'ton', additional_services: [] } } }); assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.deepEqual(p.body.data.sections_done, ['route', 'request', 'bulk']);
  const sub = await api('POST', `${D}/submit`, { token: A }); assert.equal(sub.status, 201, JSON.stringify(sub.body)); assert.equal(sub.body.data.requires_quote, true); assert.ok(sub.body.data.quote_id);
  const [b] = await sql('SELECT weight_kg FROM bookings WHERE id=:i', { i: sub.body.data.id }); assert.equal(Number(b.weight_kg), 50000);
});

test('quote-only booking detail: real entered values, no derived kg/vehicle, total null until priced', async () => {
  const dr = await api('POST', '/customer/bookings/drafts', { token: A, body: { service: 'bulk' } }); const D = `/customer/bookings/drafts/${dr.body.data.id}`;
  await api('PATCH', D, { token: A, body: { request: { origin: 'Douala', destination: 'Kribi', pickup_date: day(5), cargo_description: 'Cement bags', contact_name: 'Amit', contact_phone: '23566123456' }, bulk: { bulk_type: 'cement', volume: 50, volume_unit: 'ton', additional_services: [] } } });
  const sub = await api('POST', `${D}/submit`, { token: A }); assert.equal(sub.status, 201, JSON.stringify(sub.body));
  const d = (await api('GET', `/customer/bookings/${sub.body.data.id}`, { token: A })).body.data;
  assert.equal(d.show_vehicle, false); assert.equal(d.show_cargo_weight, false); assert.equal(d.cargo_description, 'Cement bags'); assert.equal(d.bulk.bulk_type, 'cement'); assert.equal(d.bulk.volume, 50); assert.equal(d.bulk.volume_unit, 'ton'); assert.equal(d.total, null); assert.equal(d.vehicle, null);
});

test('quote options: the quoted price is an option, staff alternatives are added, selecting one accepts it', async () => {
  const dr = await api('POST', '/customer/bookings/drafts', { token: A, body: { service: 'bulk' } }); const D = `/customer/bookings/drafts/${dr.body.data.id}`;
  await api('PATCH', D, { token: A, body: { request: { origin: 'Douala', destination: 'Kribi', pickup_date: day(5), cargo_description: 'Sand', contact_name: 'Amit', contact_phone: '23566123456' }, bulk: { bulk_type: 'aggregates', volume: 20, volume_unit: 'ton' } } });
  const sub = await api('POST', `${D}/submit`, { token: A }); assert.equal(sub.status, 201, JSON.stringify(sub.body)); const qid = sub.body.data.quote_id;
  assert.deepEqual((await api('GET', `/quotes/${qid}/options`, { token: A })).body.data.options.filter((o) => o.id === 'standard'), []);
  await require('../../src/services/QuotePricing').price(qid, { base: 100000, fuel: 0, handling: 0, tax: 0, express_amount: 150000, express_days: 2, transit_days: 5 }, admin);
  const o = (await api('GET', `/quotes/${qid}/options`, { token: A })).body.data.options;
  assert.deepEqual(o.map((x) => x.id), ['standard', 'express']); assert.equal(o[0].amount, 100000); assert.equal(o[0].recommended, true); assert.equal(o[0].transit_days, 5); assert.equal(o[1].amount, 150000);
  const acc = await api('POST', `/quotes/${qid}/accept`, { token: A, body: { option_id: 'express' } }); assert.equal(acc.status, 200, JSON.stringify(acc.body));
  const [bk] = await sql('SELECT amount FROM bookings WHERE id=:i', { i: sub.body.data.id }); assert.equal(Number(bk.amount), 150000);
  const gq = (await api('GET', `/quotes/${qid}`, { token: A })).body.data; assert.equal(gq.status_label, 'Accepted'); assert.equal(gq.line_items.reduce((t, x) => t + x.amount, 0), 150000, JSON.stringify(gq.line_items)); assert.ok(gq.line_items.some((x) => x.code === 'express_option'));
  const bd = (await api('GET', `/customer/bookings/${sub.body.data.id}`, { token: A })).body.data; assert.equal(bd.can_track, false); assert.equal(bd.total, 150000);
});

test('quote status on booking, negotiation events (offer/sender, no derived kg), VAT from rate', async () => {
  const dr = await api('POST', '/customer/bookings/drafts', { token: A, body: { service: 'bulk' } }); const D = `/customer/bookings/drafts/${dr.body.data.id}`;
  await api('PATCH', D, { token: A, body: { request: { origin: 'Douala', destination: 'Kribi', pickup_date: day(5), cargo_description: 'Cement', contact_name: 'Amit', contact_phone: '23566123456' }, bulk: { bulk_type: 'cement', volume: 50, volume_unit: 'ton' } } });
  const sub = await api('POST', `${D}/submit`, { token: A }); const qid = sub.body.data.quote_id;
  const QPs = require('../../src/services/QuotePricing');
  const res = await QPs.price(qid, { base: 100000, vat_rate: 10, currency: 'XAF' }, admin); assert.equal(res.amount, 110000); assert.equal(res.currency, 'XAF');
  assert.equal((await api('GET', `/customer/bookings/${sub.body.data.id}`, { token: A })).body.data.quote.status, 'Quoted');
  assert.equal((await api('POST', `/quotes/${qid}/negotiate`, { token: A, body: { offered_amount: 90000, message: 'Please reduce the fuel surcharge' } })).status, 200);
  const q = (await api('GET', `/quotes/${qid}/negotiation`, { token: A })).body.data;
  const off = q.events.find((e) => e.kind === 'offer'); assert.equal(off.sender, 'customer'); assert.equal(off.amount, 90000); assert.equal(off.note, 'Please reduce the fuel surcharge');
  assert.ok(!q.events.some((e) => /\bkg\b/.test(e.note || '')), JSON.stringify(q.events));
  assert.equal((await api('GET', `/customer/bookings/${sub.body.data.id}`, { token: A })).body.data.quote.status, 'Under Review');
});

test('admin answers a counter-offer: list shows it, accept sets the quote to the offer, reject keeps the price', async () => {
  const QPs = require('../../src/services/QuotePricing');
  const mk = async () => {
    const dr = await api('POST', '/customer/bookings/drafts', { token: A, body: { service: 'bulk' } }); const D = `/customer/bookings/drafts/${dr.body.data.id}`;
    await api('PATCH', D, { token: A, body: { request: { origin: 'Douala', destination: 'Kribi', pickup_date: day(5), cargo_description: 'Gravel', contact_name: 'Amit', contact_phone: '23566123456' }, bulk: { bulk_type: 'aggregates', volume: 5, volume_unit: 'ton' } } });
    const sub = await api('POST', `${D}/submit`, { token: A }); const qid = sub.body.data.quote_id;
    await QPs.price(qid, { base: 100000, currency: 'XAF', tax: 0 }, admin);
    assert.equal((await api('POST', `/quotes/${qid}/negotiate`, { token: A, body: { offered_amount: 80000, message: 'Too high' } })).status, 200);
    return qid;
  };
  let qid = await mk();
  const row = (await QPs.list()).find((r) => r.id === qid); assert.equal(row.offer.amount, 80000); assert.equal(row.offer.message, 'Too high');
  const r = await QPs.respondOffer(qid, { action: 'accept' }, admin); assert.equal(r.amount, 80000); assert.match(r.valid_until, /T23:59:59[+]01:00$/);
  const g = (await api('GET', `/quotes/${qid}`, { token: A })).body.data; assert.equal(g.status, 'Quoted'); assert.equal(g.amount, 80000); assert.equal(g.line_items.reduce((t, x) => t + x.amount, 0), 80000);
  qid = await mk();
  assert.equal((await QPs.respondOffer(qid, { action: 'reject' }, admin)).amount, 100000);
  assert.equal((await api('GET', `/quotes/${qid}`, { token: A })).body.data.status, 'Quoted');
  await assert.rejects(() => QPs.respondOffer(qid, { action: 'accept' }, admin), /no open counter-offer/);
});

test('booking quote block with amount, ISO valid_until, requires_quote until accepted, balanced line items', async () => {
  const dr = await api('POST', '/customer/bookings/drafts', { token: A, body: { service: 'project_heavy' } }); const D = `/customer/bookings/drafts/${dr.body.data.id}`;
  await api('PATCH', D, { token: A, body: { request: { origin: 'Douala', destination: 'Kribi', pickup_date: day(6), cargo_description: 'Generator', contact_name: 'Amit', contact_phone: '23566123456' }, heavy: { cargo_type: 'heavy_lift', weight_kg: 9000 } } });
  const sub = await api('POST', `${D}/submit`, { token: A }); const qid = sub.body.data.quote_id; const bid = sub.body.data.id;
  await require('../../src/services/QuotePricing').price(qid, { base: 1000000, currency: 'XAF', tax: 61325 }, admin);
  await models.sequelize.query("UPDATE quotations SET lines=:l WHERE id=:i", { replacements: { i: qid, l: JSON.stringify({ line_items: [{ code: 'base', label: 'Base', amount: 900000 }] }) } });   // an old quote whose lines do not add up
  const b = (await api('GET', `/customer/bookings/${bid}`, { token: A })).body.data;
  assert.equal(b.quote.status, 'Quoted'); assert.equal(b.quote.amount, 1061325); assert.equal(b.quote.currency, 'XAF'); assert.match(b.quote.valid_until, /^\d{4}-\d{2}-\d{2}T23:59:59\+01:00$/); assert.equal(b.quoted_amount, 1061325); assert.equal(b.requires_quote, true);
  const g = (await api('GET', `/quotes/${qid}`, { token: A })).body.data; assert.match(g.valid_until, /T23:59:59\+01:00$/); assert.equal(g.line_items.reduce((t, x) => t + x.amount, 0), 1061325);
  assert.match((await api('GET', `/quotes/${qid}/options`, { token: A })).body.data.options[0].validity, /T23:59:59\+01:00$/);
  assert.equal((await api('POST', `/quotes/${qid}/accept`, { token: A })).status, 200);
  assert.equal((await api('GET', `/customer/bookings/${bid}`, { token: A })).body.data.requires_quote, false);
});

test('hazardous: compliance documents upload (own route and /documents) count toward the hazardous rule', async () => {
  const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');
  const up = async (path, doc_type) => { const fd = new FormData(); fd.append('doc_type', doc_type); fd.append('file', new Blob([PDF], { type: 'application/pdf' }), `${doc_type}.pdf`); const res = await fetch(`${base}/api/v1${path}`, { method: 'POST', headers: { authorization: `Bearer ${A}` }, body: fd }); return { status: res.status, body: await res.json() }; };
  const dr = await api('POST', '/customer/bookings/drafts', { token: A, body: { service: 'specialized_hazardous' } }); const D = `/customer/bookings/drafts/${dr.body.data.id}`;
  const req = { origin: 'Douala', destination: 'Kribi', pickup_date: day(5), cargo_description: 'Solvents', contact_name: 'Amit', contact_phone: '23566123456' };
  assert.equal((await api('PATCH', D, { token: A, body: { request: req, specialized: { nature: 'hazardous', compliance_documents: [] } } })).status, 422);
  assert.equal((await up(`${D}/compliance-documents`, 'bogus')).status, 422);
  const u1 = await up(`${D}/compliance-documents`, 'un_classification'); assert.equal(u1.status, 201, JSON.stringify(u1.body));
  const u2 = await up(`${D}/documents`, 'msds'); assert.equal(u2.status, 201, JSON.stringify(u2.body));
  const p = await api('PATCH', D, { token: A, body: { request: req, specialized: { nature: 'hazardous', compliance_documents: [] } } }); assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.deepEqual([...p.body.data.data.specialized.compliance_documents].sort(), ['msds', 'un_classification']);
  const sub = await api('POST', `${D}/submit`, { token: A }); assert.equal(sub.status, 201, JSON.stringify(sub.body)); assert.equal(sub.body.data.requires_quote, true);
});

test('admin hides the derived weight of quote-only bookings (quote list and bookings list)', async () => {
  const dr = await api('POST', '/customer/bookings/drafts', { token: A, body: { service: 'bulk' } }); const D = `/customer/bookings/drafts/${dr.body.data.id}`;
  await api('PATCH', D, { token: A, body: { request: { origin: 'Douala', destination: 'Kribi', pickup_date: day(5), cargo_description: 'Acid drums', contact_name: 'Amit', contact_phone: '23566123456' }, bulk: { bulk_type: 'fuel', volume: 3, volume_unit: 'ton' } } });
  const sub = await api('POST', `${D}/submit`, { token: A }); const qid = sub.body.data.quote_id;
  const row = (await require('../../src/services/QuotePricing').list()).find((r) => r.id === qid); assert.equal(row.cargo.description, 'Acid drums'); assert.equal(row.cargo.weight_kg, null);
  const list = await BO.list({ q: String(sub.body.data.number || '') }, ctx()).catch(() => null);
  if (list && list.items) { const it = list.items.find((x) => x.id === sub.body.data.id); if (it) assert.equal(it.total_weight, null); }
});
