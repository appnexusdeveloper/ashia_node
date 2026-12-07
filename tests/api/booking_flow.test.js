'use strict';
// Customer app booking flow: lookups, calculators (tariff-backed), draft wizard validation, review and submit.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') {
  throw new Error('These tests create records. Run them with `npm test` (isolated SQLite) - refusing to write to the configured database.');
}
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');

let server; let base; let A; let B;
async function api(method, path, { body, token } = {}) {
  const res = await fetch(`${base}/api/v1${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
const run = (q, r = {}) => models.sequelize.query(q, { replacements: r });
const stamp = Date.now().toString().slice(-6);
const days = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
async function register(type, n) {
  const r = await api('POST', '/auth/register', { body: { name: `Flow ${n}`, phone: `+23768${stamp}${n}`, email: `f${n}${stamp}@example.com`, password: 'Passw0rd!x', account_type: type } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.data.access_token;
}
const D = (id) => `/customer/bookings/drafts/${id}`;

test.before(async () => {
  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
  A = await register('individual', 1); B = await register('company', 2);
  const t = new Date();
  await run("INSERT INTO tariffs (route, distance_km, vehicle_class, base_rate, per_km, valid_from, status, created_at, updated_at) VALUES ('Douala → Yaoundé', 240, 'Heavy', 100000, 500, :d, 'Active', :t, :t)", { d: days(-5), t });
  await run("INSERT INTO tariffs (route, distance_km, vehicle_class, base_rate, per_km, valid_from, status, created_at, updated_at) VALUES ('Douala → Yaoundé', 240, 'Light', 40000, 300, :d, 'Draft', :t, :t)", { d: days(-5), t });   // not Active
});
test.after(() => server.close());

const sqlq = (x) => require('../../src/models').sequelize.query(x);
test('lookups, availability, route/cargo calculators and slots', async () => {
  assert.ok((await api('GET', '/meta/cargo-categories')).body.data.length > 3);
  assert.equal((await api('GET', '/meta/vehicle-types')).body.data[0].capacity_tonnes, 1.5);
  assert.equal((await api('GET', '/meta/additional-services?search=insur')).body.data.length, 1);
  assert.equal((await api('GET', '/meta/nope')).status, 404);
  const av = await api('GET', '/service-availability?origin=Douala&destination=Yaound%C3%A9');
  assert.equal(av.body.data.available, true); assert.deepEqual(av.body.data.vehicle_classes.map((c) => c.id), ['heavy']);   // Draft light tariff ignored
  assert.equal((await api('GET', '/service-availability?origin=Douala&destination=Mars')).body.data.available, false);
  assert.equal((await api('GET', '/service-availability?origin=Douala')).status, 422);
  const rc = await api('POST', '/routes/calculate', { body: { origin: 'yaoundé', destination: 'DOUALA' } });   // case-insensitive, reversible
  assert.equal(rc.body.data.distance_km, 240); assert.equal(rc.body.data.eta_hours, 5);
  assert.equal((await api('POST', '/routes/calculate', { body: { origin: 'Douala', destination: 'Mars' } })).status, 422);
  assert.equal((await api('POST', '/cargo/calculate', { body: { length_m: 2, width_m: 1.5, height_m: 1, quantity: 4 } })).body.data.total_volume_m3, 12);
  assert.equal((await api('POST', '/cargo/calculate', { body: { length_m: 0, width_m: 1, height_m: 1 } })).status, 422);
  assert.equal((await api('GET', '/vehicles/availability')).status, 200);
  assert.equal((await api('GET', `/schedule/slots?date=${days(2)}`)).body.data.slots.length, 4);
  assert.equal((await api('GET', `/schedule/slots?date=${days(-1)}`)).status, 422);
  const q = await api('POST', '/quotes/calculate', { body: { origin: 'Douala', destination: 'Yaoundé', vehicle_class: 'heavy', addons: ['insurance'] } });
  assert.equal(q.body.data.freight, 220000); assert.equal(q.body.data.total, 235000);
  assert.equal((await api('POST', '/quotes/calculate', { body: { origin: 'Douala', destination: 'Yaoundé', vehicle_class: 'light' } })).status, 422);   // no Active tariff
  assert.equal((await api('POST', '/quotes/calculate', { body: { origin: 'Douala', destination: 'Yaoundé', vehicle_class: 'heavy', addons: ['bogus'] } })).status, 422);
});

test('draft wizard: validation, ownership, review gating, submit creates a Pending booking', async () => {
  assert.equal((await api('POST', '/customer/bookings/drafts', { body: {} })).status, 401);
  const base0 = { service: 'domestic_road_freight_ftl', origin: 'Douala', destination: 'Yaoundé', pickup_address: 'Bonabéri', delivery_address: 'Mvan' };
  assert.equal((await api('POST', '/customer/bookings/drafts', { token: A, body: {} })).status, 422);
  assert.equal((await api('POST', '/customer/bookings/drafts', { token: A, body: { ...base0, service: 'bogus' } })).status, 422);
  assert.equal((await api('POST', '/customer/bookings/drafts', { token: A, body: { ...base0, destination: 'douala' } })).status, 422);
  const c = await api('POST', '/customer/bookings/drafts', { token: A, body: base0 });
  assert.equal(c.status, 201); const id = c.body.data.id;
  assert.equal((await api('GET', D(id), { token: B })).status, 404);                       // other customer
  const updatedRoute = await api('PATCH', D(id), { token: A, body: {
    delivery_address: 'Bastos', pickup_contact_name: 'Sender', pickup_contact_phone: '+237600000001',
    delivery_contact_name: 'Receiver', delivery_contact_phone: '+237600000002',
  } });
  assert.equal(updatedRoute.body.data.data.route.delivery_address, 'Bastos');
  assert.equal(updatedRoute.body.data.data.route.pickup_contact_name, 'Sender');

  const rv0 = await api('GET', `${D(id)}/review`, { token: A });
  assert.equal(rv0.body.data.ready_to_submit, false); assert.deepEqual(rv0.body.data.missing_sections, ['cargo', 'vehicle', 'schedule', 'handling']);
  assert.equal((await api('POST', `${D(id)}/submit`, { token: A })).status, 422);          // incomplete

  assert.equal((await api('PUT', `${D(id)}/cargo`, { token: A, body: { category: 'food', description: 'Rice', weight_kg: 0, quantity: 1 } })).status, 422);
  assert.equal((await api('PUT', `${D(id)}/cargo`, { token: A, body: { category: 'food', description: 'Rice', weight_kg: 10, quantity: 0 } })).status, 422);
  assert.equal((await api('PUT', `${D(id)}/cargo`, { token: A, body: { category: 'nope', description: 'x', weight_kg: 10, quantity: 1 } })).status, 422);
  assert.equal((await api('PUT', `${D(id)}/cargo`, { token: A, body: { category: 'food', nature: 'bagged', description: 'Rice 50kg bags', weight_kg: 20000, quantity: 1, special_handling: ['fragile'] } })).status, 200);
  assert.equal((await api('PUT', `${D(id)}/vehicle`, { token: A, body: { vehicle_class: 'heavy' } })).status, 422);   // 20t > 15t capacity
  await api('PUT', `${D(id)}/cargo`, { token: A, body: { category: 'food', nature: 'bagged', description: 'Rice 50kg bags', weight_kg: 9000, quantity: 9, special_handling: ['fragile'] } });
  assert.equal((await api('PUT', `${D(id)}/vehicle`, { token: A, body: { vehicle_class: 'light' } })).status, 422);    // 9t > 1.5t
  assert.equal((await api('PUT', `${D(id)}/vehicle`, { token: A, body: { vehicle_class: 'medium' } })).status, 422);   // 9t > 5t
  assert.equal((await api('PUT', `${D(id)}/vehicle`, { token: A, body: { vehicle_class: 'heavy' } })).status, 200);
  assert.equal((await api('PUT', `${D(id)}/schedule`, { token: A, body: { pickup_date: days(-1), slot: '08:00-10:00' } })).status, 422);
  assert.equal((await api('PUT', `${D(id)}/schedule`, { token: A, body: { pickup_date: days(3), slot: 'morning' } })).status, 422);
  assert.equal((await api('PUT', `${D(id)}/schedule`, { token: A, body: { pickup_date: days(3), slot: '08:00-10:00' } })).status, 200);
  assert.equal((await api('PUT', `${D(id)}/handling`, { token: A, body: { loading: 'dock' } })).status, 422);
  assert.equal((await api('PUT', `${D(id)}/handling`, { token: A, body: { loading: 'dock', unloading: 'forklift' } })).status, 200);
  assert.equal((await api('PUT', `${D(id)}/additional-services`, { token: A, body: { addons: 'insurance' } })).status, 422);
  assert.equal((await api('PUT', `${D(id)}/additional-services`, { token: A, body: { addons: ['insurance', 'insurance', 'packaging'] } })).status, 200);

  const rv = (await api('GET', `${D(id)}/review`, { token: A })).body.data;
  assert.equal(rv.ready_to_submit, true); assert.equal(rv.pricing.total, 220000 + 15000 + 8000);
  assert.equal(rv.route.pickup_contact_phone, '+237600000001');
  assert.equal(rv.cargo.quantity, 9);

  const sub = await api('POST', `${D(id)}/submit`, { token: A });
  assert.equal(sub.status, 201, JSON.stringify(sub.body)); assert.equal(sub.body.data.status, 'Pending'); assert.equal(Number(sub.body.data.amount), 243000);
  assert.equal((await api('POST', `${D(id)}/submit`, { token: A })).status, 409);          // already submitted
  assert.equal((await api('PUT', `${D(id)}/cargo`, { token: A, body: { category: 'food', description: 'x', weight_kg: 5 } })).status, 409);
  const dl = await api('GET', '/customer/bookings/drafts', { token: A }); assert.equal(dl.status, 200, 'drafts list is not shadowed by /bookings/:id'); assert.ok(Array.isArray(dl.body.data.items || dl.body.data));
  const det = await api('GET', `/customer/bookings/${sub.body.data.id}`, { token: A }); assert.equal(det.status, 200);
  assert.ok(Array.isArray(det.body.data.timeline) && det.body.data.timeline.length >= 1, 'booking detail has a timeline'); assert.ok(det.body.data.vehicle, 'booking detail has the vehicle class');
  assert.equal((await api('GET', `/customer/bookings/${sub.body.data.id}`, { token: B })).status, 404, 'another customer cannot read it');
  assert.equal((await api('GET', '/customer/quotes', { token: A })).status, 200);
  const alerts = await (await require('../../src/services/ExecutiveDashboard').make({ query: {} }, null)).alerts(); assert.ok(alerts.some((x) => x[0] === 'New Bookings Awaiting Review'), 'admin bell lists new bookings');
  const nd = await api('GET', `/customer/bookings/${sub.body.data.id}/shipment`, { token: A }); assert.equal(nd.status, 200); assert.equal(nd.body.data.status, 'not_dispatched'); assert.equal(nd.body.data.shipment, null);
  assert.equal((await api('GET', `/customer/bookings/${sub.body.data.id}/shipment`, { token: B })).status, 404);
  const mine = await api('GET', '/customer/bookings?status=Pending', { token: A });
  assert.equal(mine.body.data.items.find((b) => b.number === sub.body.data.number).origin, 'Douala');
  assert.equal((await api('GET', '/customer/bookings', { token: B })).body.data.meta.total, 0);
  const bid = sub.body.data.id; await sqlq("UPDATE bookings SET status = 'Approved' WHERE id = " + bid);
  let pol = await api('GET', `/bookings/${bid}/cancellation-policy`, { token: A }); assert.equal(pol.body.data.can_request_cancellation, true); assert.equal(pol.body.data.open_request, null); assert.equal(pol.body.data.currency, 'XAF'); assert.ok('fee_minor' in pol.body.data && 'refund_minor' in pol.body.data);
  assert.equal((await api('POST', `/bookings/${bid}/reschedule`, { token: A, body: { new_date: '2020-01-01' } })).status, 422);
  assert.equal((await api('POST', `/bookings/${bid}/reschedule`, { token: A, body: { new_date: '2099-01-01', target: 'sideways' } })).status, 422);
  const rs = await api('POST', `/bookings/${bid}/reschedule`, { token: A, body: { new_date: '2099-01-01', target: 'delivery', slot: 'morning' } }); assert.equal(rs.status, 201, JSON.stringify(rs.body));
  assert.equal(rs.body.data.change_type, 'Reschedule'); assert.equal(rs.body.data.target, 'delivery'); assert.equal(String(rs.body.data.new_date).slice(0, 10), '2099-01-01'); assert.equal(rs.body.data.slot, 'morning');
  pol = await api('GET', `/bookings/${bid}/cancellation-policy`, { token: A }); assert.equal(pol.body.data.can_request_cancellation, false); assert.equal(pol.body.data.open_request.change_type, 'Reschedule'); assert.ok(pol.body.data.reason);
  assert.equal((await api('POST', `/bookings/${bid}/cancel`, { token: A, body: { reason: 'x' } })).status, 409);
  assert.equal((await api('GET', `/bookings/${bid}/change-requests`, { token: A })).body.data.length, 1);
  assert.equal((await api('DELETE', `/bookings/${bid}/change-requests/${rs.body.data.id}`, { token: B })).status, 404, 'not another customer');
  assert.equal((await api('PATCH', `/bookings/${bid}/change-requests/${rs.body.data.id}`, { token: A })).body.data.status, 'Withdrawn');
  assert.equal((await api('DELETE', `/bookings/${bid}/change-requests/${rs.body.data.id}`, { token: A })).status, 409, 'already withdrawn');
  assert.equal((await api('POST', `/bookings/${bid}/cancel`, { token: A, body: { reason: 'changed my mind' } })).status, 201, 'cancel works after withdrawing');
  await new Promise((r) => setTimeout(r, 300)); const nt = await api('GET', '/customer/notifications', { token: A }); assert.ok(JSON.stringify(nt.body).includes('Cancellation request received'), 'customer is notified of the cancellation request');
  const [bk] = await models.sequelize.query('SELECT weight_kg, load_type FROM bookings WHERE number=:n', { replacements: { n: sub.body.data.number }, type: 'SELECT' });
  assert.equal(Number(bk.weight_kg), 9000); assert.equal(bk.load_type, 'FTL');
  const adminDetail = await require('../../src/services/BookingOps').get(sub.body.data.id);
  assert.deepEqual(adminDetail.missing, []);
  assert.equal(adminDetail.addresses.Pickup.name, 'Sender');
  assert.equal(adminDetail.addresses.Pickup.phone, '+237600000001');
  assert.equal(adminDetail.addresses.Pickup.city, 'Douala');
  assert.equal(adminDetail.addresses.Delivery.address, 'Bastos');
  assert.equal(adminDetail.cargo.description, 'Rice 50kg bags');
  assert.equal(Number(adminDetail.cargo.weight), 9000);
  assert.equal(adminDetail.cargo.packages, 9);
  assert.equal(Number(adminDetail.pricing[0].total), 243000);
});

test('unsupported routes and zero-price tariffs never create a booking', async () => {
  const before = (await models.sequelize.query('SELECT COUNT(*) n FROM bookings', { type: 'SELECT' }))[0].n;
  const c = await api('POST', '/customer/bookings/drafts', { token: A, body: { service: 'domestic_road_freight_ftl' } });
  const id = c.body.data.id;
  await api('PATCH', D(id), { token: A, body: { origin: 'Mars', destination: 'Douala', pickup_address: 'A', pickup_contact_name: 'Sender', pickup_contact_phone: '1', delivery_address: 'B', delivery_contact_name: 'Receiver', delivery_contact_phone: '2' } });
  await api('PUT', `${D(id)}/cargo`, { token: A, body: { category: 'food', description: 'Rice', weight_kg: 100, quantity: 1 } });
  assert.equal((await api('PUT', `${D(id)}/vehicle`, { token: A, body: { vehicle_class: 'heavy' } })).status, 422);
  await api('PUT', `${D(id)}/schedule`, { token: A, body: { pickup_date: days(2), slot: '08:00-10:00' } });
  await api('PUT', `${D(id)}/handling`, { token: A, body: { loading: 'dock', unloading: 'forklift' } });
  const review = (await api('GET', `${D(id)}/review`, { token: A })).body.data;
  assert.equal(review.pricing, null); assert.deepEqual(review.missing_sections, ['vehicle']); assert.equal(review.ready_to_submit, false);
  const submit = await api('POST', `${D(id)}/submit`, { token: A });
  assert.equal(submit.status, 422); assert.ok(submit.body.error.field_errors['vehicle.vehicle_class']);
  assert.equal((await api('POST', '/quotes/calculate', { token: A, body: { origin: 'Mars', destination: 'Douala', vehicle_class: 'heavy' } })).status, 422);
  assert.equal(Number((await models.sequelize.query('SELECT COUNT(*) n FROM bookings', { type: 'SELECT' }))[0].n), Number(before));

  const now = new Date();
  await run("INSERT INTO tariffs (route,distance_km,vehicle_class,base_rate,per_km,valid_from,status,created_at,updated_at) VALUES ('Zero Origin → Zero Destination',10,'Heavy',0,0,:d,'Active',:t,:t)", { d: days(-1), t: now });
  const zero = await api('POST', '/customer/bookings/drafts', { token: A, body: { service: 'domestic_road_freight_ftl', origin: 'Zero Origin', destination: 'Zero Destination',
    pickup_address: 'A', pickup_contact_name: 'Sender', pickup_contact_phone: '1', delivery_address: 'B', delivery_contact_name: 'Receiver', delivery_contact_phone: '2' } });
  const zeroId = zero.body.data.id;
  await api('PUT', `${D(zeroId)}/cargo`, { token: A, body: { category: 'food', description: 'Rice', weight_kg: 100, quantity: 1 } });
  assert.equal((await api('PUT', `${D(zeroId)}/vehicle`, { token: A, body: { vehicle_class: 'heavy' } })).status, 200);
  await api('PUT', `${D(zeroId)}/schedule`, { token: A, body: { pickup_date: days(2), slot: '08:00-10:00' } });
  await api('PUT', `${D(zeroId)}/handling`, { token: A, body: { loading: 'dock', unloading: 'forklift' } });
  const zeroReview = (await api('GET', `${D(zeroId)}/review`, { token: A })).body.data;
  assert.equal(zeroReview.pricing, null); assert.equal(zeroReview.ready_to_submit, false);
  const zeroSubmit = await api('POST', `${D(zeroId)}/submit`, { token: A });
  assert.equal(zeroSubmit.status, 422); assert.ok(zeroSubmit.body.error.field_errors['pricing.total']);
  assert.equal(Number((await models.sequelize.query('SELECT COUNT(*) n FROM bookings', { type: 'SELECT' }))[0].n), Number(before));
});
