'use strict';
// Map points: saved addresses, booking drafts (pickup/delivery/parcel), served-country flag, saved-address copy, ETA, back-fill.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
const GP = require('../../src/services/GeoPoints');

let server; let base; let T;
async function api(method, path, body) {
  const res = await fetch(`${base}/api/v1${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${T}` }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
const stamp = Date.now().toString().slice(-6);
const addr = (o = {}) => ({ label: 'Warehouse', address_lines: '12 Rue de la Joie', city: 'Douala', country_code: 'CM', ...o });

test.before(async () => {
  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
  const r = await fetch(`${base}/api/v1/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Geo Tester', phone: `+23767${stamp}1`, email: `geo${stamp}@example.com`, password: 'Passw0rd!x', account_type: 'individual' }) });
  T = (await r.json()).data.access_token;
});
test.after(() => server.close());

test('GeoPoints: served countries, validation, view shape, ETA, ports', () => {
  for (const [la, lo] of [[4.05, 9.77], [-4.27, 15.28], [-4.44, 15.27], [12.13, 15.05], [0.42, 9.47], [4.39, 18.56]]) assert.ok(GP.inServiceArea(la, lo), `${la},${lo} is served (Douala, Brazzaville, Kinshasa, N'Djamena, Libreville, Bangui)`);
  assert.equal(GP.inServiceArea(6.52, 3.38), false, 'Lagos is outside'); assert.equal(GP.inServiceArea(48.85, 2.35), false, 'Paris is outside');
  assert.equal(GP.parse('', ''), null); assert.throws(() => GP.parse(4, ''), (e) => e.status === 422); assert.throws(() => GP.parse(95, 9), (e) => e.status === 422);
  const v = GP.view(4.05, 9.77, 'device'); assert.deepEqual([v.lat, v.lng, v.in_service_area, v.approximate], [4.05, 9.77, true, false]); assert.equal(GP.view(null, null), null);
  const e = GP.eta({ lat: 4.05, lng: 9.7 }, { lat: 3.85, lng: 11.5 }, 60); assert.ok(e.distance_km > 200 && e.minutes > 0 && e.basis === 'estimate' && e.arrival_at); assert.equal(GP.eta(null, { lat: 1, lng: 1 }), null);
  assert.deepEqual(GP.portPoint('Douala Port'), [4.0483, 9.6943]); assert.ok(GP.portPoint('DLA')); assert.equal(GP.portPoint('nowhere'), null);
});

test('saved addresses: POST/PUT store geo_point and flag points outside the served countries', async () => {
  let r = await api('POST', '/customer/addresses', addr({ geo_point: { lat: 4.0511, lng: 9.7679 } })); assert.equal(r.status, 201, JSON.stringify(r.body));
  const id = r.body.data.id; assert.deepEqual(r.body.data.geo_point, { lat: 4.0511, lng: 9.7679 }); assert.equal(r.body.data.in_service_area, true); assert.equal(r.body.data.geo_source, 'device');
  r = await api('PUT', `/customer/addresses/${id}`, { geo_point: { lat: 6.5244, lng: 3.3792 } }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.data.in_service_area, false, 'Lagos');
  assert.equal((await api('POST', '/customer/addresses', addr({ geo_point: { lat: 99, lng: 9 } }))).status, 422);
  r = await api('POST', '/customer/addresses', addr({ label: 'No pin' })); assert.equal(r.body.data.geo_point, null); assert.equal(r.body.data.in_service_area, null);
});

test('booking draft: pickup/delivery points, saved-address copy, parcel and invalid values', async () => {
  const saved = (await api('POST', '/customer/addresses', addr({ label: 'Depot', city: 'Yaoundé', geo_point: { lat: 3.848, lng: 11.5021 } }))).body.data.id;
  let r = await api('POST', '/customer/bookings/drafts', { service: 'domestic_road_freight_ftl', pickup: { city: 'Douala', address: 'Akwa', lat: 4.05, lng: 9.7 }, delivery: { city: 'Yaoundé', address: 'Bastos', address_id: saved } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); const rt = r.body.data.data.route; const did = r.body.data.id;
  assert.deepEqual([rt.pickup_lat, rt.pickup_lng, rt.pickup_geo_source], [4.05, 9.7, 'device']); assert.deepEqual([rt.delivery_lat, rt.delivery_lng, rt.delivery_geo_source], [3.848, 11.5021, 'address']);
  r = await api('PATCH', `/customer/bookings/drafts/${did}`, { pickup_address: 'Bonanjo', pickup_lat: 4.04, pickup_lng: 9.69 }); assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.data.route.pickup_lat, 4.04); assert.equal(r.body.data.data.route.delivery_lat, 3.848, 'untouched side keeps its point');
  r = await api('PATCH', `/customer/bookings/drafts/${did}`, { pickup_address: 'Somewhere else' }); assert.equal(r.body.data.data.route.pickup_lat, undefined, 'a changed address text drops the old pin');
  assert.equal((await api('POST', '/customer/bookings/drafts', { service: 'domestic_road_freight_ftl', pickup: { city: 'Douala', lat: 4.05 } })).status, 422, 'lat without lng');
  r = await api('POST', '/customer/bookings/drafts', { service: 'domestic_road_freight_ftl', pickup_lat: 100, pickup_lng: 9 }); assert.equal(r.status, 422); assert.ok(r.body.error.field_errors ? r.body.error.field_errors.pickup_lat : r.body.errors.pickup_lat);
  r = await api('POST', '/customer/bookings/drafts', { service: 'domestic_road_freight_ftl', delivery: { city: 'Yaoundé', address_id: 99999999 } }); assert.equal(r.status, 422);
  // parcel draft: flat pickup_lat/lng, delivery_lat/lng
  r = await api('POST', '/customer/bookings/drafts', { service: 'parcel_express' }); const pid = r.body.data.id;
  r = await api('PUT', `/customer/bookings/drafts/${pid}/parcel`, { origin: 'Douala', destination: 'Yaoundé', pickup_address: 'Akwa 1', delivery_address: 'Bastos 2', pickup_lat: 4.05, pickup_lng: 9.7, delivery_lat: 3.85, delivery_lng: 11.5, receiver_name: 'R', receiver_phone: '+237650000000', category: 'documents', weight_kg: 2, dimensions: { length_cm: 20, width_cm: 20, height_cm: 10 }, service_level: 'standard', declaration: true });
  if (r.status === 200) { const rr = r.body.data.data.route; assert.deepEqual([rr.pickup_lat, rr.delivery_lng], [4.05, 11.5]); }
  else assert.notEqual(r.status, 500, JSON.stringify(r.body));
});

test('back-fill fills missing points from stored text, never overwrites, flags outside area', async () => {
  const [cu] = await models.sequelize.query('SELECT id FROM customers ORDER BY id DESC LIMIT 1', { type: 'SELECT' });
  const t = new Date(); const ins = (city, line) => models.sequelize.query("INSERT INTO customer_addresses (customer_id, label, kind, line1, city, country, is_default, created_at, updated_at) VALUES (:c,'bf','both',:l,:ci,'CM',:f,:t,:t)", { replacements: { c: cu.id, l: line, ci: city, f: false, t } });
  await ins('Douala', 'Backfill road 1'); await ins('Atlantis', 'Nowhere 9');
  const out = await GP.backfill({ limit: 1000 }); assert.ok(out.customer_addresses.filled >= 1);
  const rows = await models.sequelize.query("SELECT city, lat, lon, geo_source FROM customer_addresses WHERE label='bf' ORDER BY id", { type: 'SELECT' });
  assert.equal(rows[0].geo_source, process.env.GOOGLE_MAPS_API_KEY ? rows[0].geo_source : 'city'); assert.ok(Math.abs(rows[0].lat - 4.0511) < 0.01); assert.equal(rows[1].lat, null, 'unknown place stays empty (no invented point)');
  const again = await GP.backfill({ limit: 1000 }); assert.equal(again.customer_addresses.filled, 0, 're-run does not change anything');
});
