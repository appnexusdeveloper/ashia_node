'use strict';
// Customer app: notifications (event-driven), push tokens, tickets, claims, help, international lookups and customs.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') {
  throw new Error('These tests create records. Run them with `npm test` (isolated SQLite) - refusing to write to the configured database.');
}
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
const events = require('../../src/events');

let server; let base; let A; let B; let custA; let shipId;
async function api(method, path, { body, token } = {}) {
  const res = await fetch(`${base}/api/v1${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
const run = (q, r = {}) => models.sequelize.query(q, { replacements: r });
const sql = (q, r = {}) => models.sequelize.query(q, { replacements: r, type: 'SELECT' });
const stamp = Date.now().toString().slice(-6);
const days = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
async function register(type, n) {
  const r = await api('POST', '/auth/register', { body: { name: `CS ${n}`, phone: `+23766${stamp}${n}`, email: `s${n}${stamp}@example.com`, password: 'Passw0rd!x', account_type: type } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.data.access_token;
}

test.before(async () => {
  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
  A = await register('individual', 1); B = await register('company', 2);
  await api('GET', '/customer/profile', { token: A }); await api('GET', '/customer/profile', { token: B });
  [custA] = await sql("SELECT id FROM customers WHERE name='CS 1'");
  await run("INSERT INTO shipments (number, customer_id, service, origin, destination, eta, value, status, created_at, updated_at) VALUES (:n,:c,'Road Freight FTL','Douala','Yaoundé',:e,100,'In Transit',:t,:t)", { n: `TRP-CS${stamp}`, c: custA.id, e: days(2), t: new Date() });
  [{ id: shipId }] = await sql('SELECT id FROM shipments WHERE number=:n', { n: `TRP-CS${stamp}` });
});
test.after(() => server.close());

test('notifications are created by booking/shipment events and are private to the customer', async () => {
  assert.equal((await api('GET', '/customer/notifications')).status, 401);
  assert.equal((await api('GET', '/customer/notifications/unread-count', { token: A })).body.data.unread, 0);
  await run("INSERT INTO bookings (number, customer_id, service, origin, destination, pickup_date, amount, status, created_at, updated_at) VALUES (:n,:c,'Road Freight FTL','Douala','Yaoundé',:d,1000,'Approved',:t,:t)", { n: `BKG-CS${stamp}`, c: custA.id, d: days(4), t: new Date() });
  const booking = await models.Booking.findOne({ where: { number: `BKG-CS${stamp}` } });
  await events.dispatch('BookingApproved', new (require('../../src/events/BookingApproved'))(booking));
  const shipment = await models.Shipment.findByPk(shipId);
  await events.dispatch('ShipmentDispatched', new (require('../../src/events/ShipmentDispatched'))({ shipment_id: shipment.id }));
  const un = await api('GET', '/customer/notifications/unread-count', { token: A });
  assert.equal(un.body.data.unread, 2);
  const list = await api('GET', '/customer/notifications', { token: A });
  assert.equal(list.body.data.items.length, 2); assert.equal(list.body.data.items[0].title, 'Shipment on the way'); assert.equal(list.body.data.items[1].data.booking_id, booking.id);
  assert.equal((await api('GET', '/customer/notifications', { token: B })).body.data.meta.total, 0);
  const id = list.body.data.items[0].id;
  assert.equal((await api('PATCH', `/notifications/${id}/read`, { token: B })).status, 404);
  assert.equal((await api('PATCH', `/notifications/${id}/read`, { token: A })).body.data.read, true);
  assert.equal((await api('GET', '/customer/notifications?unread=1', { token: A })).body.data.items.length, 1);
  await api('PATCH', '/customer/notifications/read-all', { token: A });
  assert.equal((await api('GET', '/customer/notifications/unread-count', { token: A })).body.data.unread, 0);
});

test('push token registration validates and re-assigns a moved device', async () => {
  assert.equal((await api('POST', '/customer/devices', { token: A, body: { token: 'x' } })).status, 422);
  assert.equal((await api('POST', '/customer/devices', { token: A, body: { token: 'fcm-token-12345', platform: 'symbian' } })).status, 422);
  assert.equal((await api('POST', '/customer/devices', { token: A, body: { token: 'fcm-token-12345', platform: 'android' } })).status, 201);
  assert.equal((await api('POST', '/customer/devices', { token: B, body: { token: 'fcm-token-12345', platform: 'android' } })).status, 200);
  const rows = await sql("SELECT customer_id FROM device_tokens WHERE token='fcm-token-12345'");
  assert.equal(rows.length, 1); assert.notEqual(rows[0].customer_id, custA.id);
});

test('tickets: create, conversation, reply rules, privacy', async () => {
  assert.equal((await api('POST', '/customer/tickets', { token: A, body: { subject: 'ab' } })).status, 422);
  assert.equal((await api('POST', '/customer/tickets', { token: A, body: { subject: 'Late delivery', message: 'Where is it?', priority: 'urgent' } })).status, 422);
  assert.equal((await api('POST', '/customer/tickets', { token: B, body: { subject: 'Late delivery', message: 'x', shipment_id: shipId } })).status, 422);   // not B's shipment
  const t = await api('POST', '/customer/tickets', { token: A, body: { subject: 'Late delivery', message: 'Where is it?', shipment_id: shipId } });
  assert.equal(t.status, 201, JSON.stringify(t.body)); assert.equal(t.body.data.status, 'Open'); const id = t.body.data.id;
  assert.equal((await api('GET', `/customer/tickets/${id}`, { token: B })).status, 404);
  assert.equal((await api('POST', `/customer/tickets/${id}/messages`, { token: A, body: {} })).status, 422);
  assert.equal((await api('POST', `/customer/tickets/${id}/messages`, { token: A, body: { message: 'Any update?' } })).status, 201);
  const conv = await api('GET', `/customer/tickets/${id}`, { token: A });
  assert.deepEqual(conv.body.data.messages.map((m) => m.body), ['Where is it?', 'Any update?']);
  assert.equal((await api('GET', '/customer/tickets', { token: A })).body.data.meta.total, 1);
  assert.equal((await api('GET', '/customer/tickets', { token: B })).body.data.meta.total, 0);
  await run("UPDATE tickets SET status='Closed' WHERE id=:i", { i: id });
  assert.equal((await api('POST', `/customer/tickets/${id}/messages`, { token: A, body: { message: 'hello?' } })).status, 409);
});

test('claims: validation, ownership, duplicate guard', async () => {
  assert.equal((await api('POST', '/customer/claims', { token: A, body: {} })).status, 422);
  assert.equal((await api('POST', '/customer/claims', { token: B, body: { shipment_id: shipId, type: 'damage', claimed_amount: 50 } })).status, 422);   // not B's
  assert.equal((await api('POST', '/customer/claims', { token: A, body: { shipment_id: shipId, type: 'spill', claimed_amount: 50 } })).status, 422);
  assert.equal((await api('POST', '/customer/claims', { token: A, body: { shipment_id: shipId, type: 'damage', claimed_amount: -5 } })).status, 422);
  const c = await api('POST', '/customer/claims', { token: A, body: { shipment_id: shipId, type: 'damage', claimed_amount: 50, description: 'Crushed boxes' } });
  assert.equal(c.status, 201, JSON.stringify(c.body)); assert.equal(c.body.data.status, 'Pending'); assert.equal(c.body.data.type, 'Damage');
  assert.equal((await api('POST', '/customer/claims', { token: A, body: { shipment_id: shipId, type: 'damage', claimed_amount: 60 } })).status, 409);
  assert.equal((await api('GET', `/customer/claims/${c.body.data.id}`, { token: A })).body.data.description, 'Crushed boxes');
  assert.equal((await api('GET', `/customer/claims/${c.body.data.id}`, { token: B })).status, 404);
});

test('help, countries, transit, documents, lookups, customs and warehouses', async () => {
  assert.ok((await api('GET', '/support/faq')).body.data.length >= 3);
  assert.equal((await api('GET', '/support/contact')).body.data.configured, false);   // nothing configured in the test env
  assert.ok((await api('GET', '/countries?q=cam')).body.data.some((c) => c.code === 'CM'));
  assert.ok((await api('GET', '/countries/CM/cities?q=dou')).body.data.some((c) => c.name === 'Douala'));
  assert.equal((await api('GET', '/countries/ZZ/cities')).status, 404);
  assert.deepEqual((await api('GET', '/countries/transit-options?origin=CM&destination=CG')).body.data.transit, ['GA']);
  assert.deepEqual((await api('GET', '/countries/transit-options?origin=CG&destination=CM')).body.data.countries.map((c) => c.code), ['CG', 'GA', 'CM']);
  assert.equal((await api('GET', '/countries/transit-options?origin=CM&destination=CM')).status, 422);
  assert.equal((await api('GET', '/countries/transit-options?origin=TD&destination=NG')).status, 422);   // no corridor
  const docs = (await api('GET', '/service-requirements/documents?service=international_freight')).body.data.documents;
  assert.ok(docs.some((d) => d.id === 'commercial_invoice' && d.required));
  assert.equal((await api('GET', '/service-requirements/documents?service=nope')).status, 422);
  for (const k of ['airports', 'ports', 'container-types', 'incoterms', 'hs-codes', 'air-service-types', 'parcel-service-levels', 'storage-types', 'storage-conditions', 'lifting-requirements', 'specialized-cargo-types', 'bulk-cargo-types', 'industries', 'business-types', 'legal-entities']) {
    const r = await api('GET', `/meta/${k}`); assert.equal(r.status, 200, k); assert.ok(r.body.data.length > 2, k);
  }
  assert.equal((await api('GET', '/meta/airports?search=dla')).body.data[0].id, 'DLA');
  assert.equal((await api('GET', '/meta/hs-codes?search=cocoa')).body.data[0].id, '1801');

  const intl = await api('POST', '/customer/bookings/drafts', { token: A, body: { service: 'international_freight', origin: 'Douala', destination: "N'Djamena" } });
  const dom = await api('POST', '/customer/bookings/drafts', { token: A, body: { service: 'domestic_road_freight_ftl', origin: 'Douala', destination: 'Yaoundé' } });
  const ok = { hs_code: '1801', incoterm: 'fob', declared_value: 12000, currency: 'usd', origin_country: 'CM', destination_country: 'TD', goods_description: 'Cocoa beans' };
  const url = (id) => `/customer/bookings/drafts/${id}/customs`;
  assert.equal((await api('PUT', url(intl.body.data.id), { token: A, body: {} })).status, 422);
  assert.equal((await api('PUT', url(intl.body.data.id), { token: A, body: { ...ok, hs_code: '12' } })).status, 422);
  assert.equal((await api('PUT', url(intl.body.data.id), { token: A, body: { ...ok, incoterm: 'XYZ' } })).status, 422);
  assert.equal((await api('PUT', url(intl.body.data.id), { token: B, body: ok })).status, 404);
  assert.equal((await api('PUT', url(dom.body.data.id), { token: A, body: ok })).status, 409);   // domestic booking
  const saved = await api('PUT', url(intl.body.data.id), { token: A, body: ok });
  assert.equal(saved.status, 200, JSON.stringify(saved.body)); assert.equal(saved.body.data.customs.incoterm, 'FOB'); assert.equal(saved.body.data.customs.currency, 'USD');
  assert.equal((await api('GET', `/customer/bookings/drafts/${intl.body.data.id}`, { token: A })).body.data.data.customs.hs_code, '1801');   // persisted with the draft

  await run("INSERT INTO warehouses (name, city, capacity, type, status, rate_per_m2, created_at, updated_at) VALUES (:n,'Douala',500,'Cold','Operational',5,:t,:t), (:m,'Yaoundé',100,'Ambient','Closed',5,:t,:t)", { n: `WH-A${stamp}`, m: `WH-B${stamp}`, t: new Date() });
  const wh = (await api('GET', '/warehouses?city=douala')).body.data; assert.ok(wh.some((w) => w.name === `WH-A${stamp}`));
  assert.ok(!(await api('GET', '/warehouses')).body.data.some((w) => w.name === `WH-B${stamp}`));   // only Operational
});
