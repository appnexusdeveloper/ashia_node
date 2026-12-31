'use strict';
// Local (intracity) moves: classification, slots, vehicles, alert radius and widening.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
const { sequelize } = require('../../src/models');
const LM = require('../../src/services/LocalMoves');
const BD = require('../../src/services/Bidding');
const SA = require('../../src/services/SmartAlert');
const VC = require('../../src/services/VehicleClasses');
const BF = require('../../src/controllers/Api/BookingFlowController');

const Q = (sql, r) => sequelize.query(sql, { replacements: r || {}, type: 'SELECT' });
const R = (sql, r) => sequelize.query(sql, { replacements: r || {} });
const NOIDA1 = { lat: 28.5890, lng: 77.3110 }; const NOIDA50 = { lat: 28.5700, lng: 77.3650 };
const HARIDWAR = { lat: 29.9457, lng: 78.1642 }; const BANDRA = { lat: 19.0596, lng: 72.8295 }; const COLABA = { lat: 18.9067, lng: 72.8147 };
const n = Date.now().toString().slice(-6);
let cid; const T = {};
const res = () => { const o = { code: 200, body: null, status(c) { o.code = c; return o; }, json(b) { o.body = b; return o; } }; return o; };
const call = async (fn, req) => { const r = res(); await fn({ query: {}, body: {}, params: {}, ...req }, r); return r.body.data; };

async function booking(pickup, delivery, extra = {}) {
  const x = { route: { service: 'domestic_road_freight_ftl', origin: 'Noida', destination: 'Noida', pickup_address: 'Sector 1', delivery_address: 'Sector 50', pickup_lat: pickup.lat, pickup_lng: pickup.lng, delivery_lat: delivery.lat, delivery_lng: delivery.lng, pickup_contact_name: 'A', pickup_contact_phone: '+919800000001', delivery_contact_name: 'B', delivery_contact_phone: '+919800000002' },
    cargo: { description: 'Boxes', category: 'general', nature: null, weight_kg: 300, quantity: 1, packages: [], special_handling: [], ...extra }, schedule: { pickup_date: '2027-06-01' }, handling: {} };
  return sequelize.transaction((t) => BF.persistBooking(t, cid, x, { manual: true, total: 0, freight: 0, addons: [], currency: 'INR', tariff_id: null }, { id: 'domestic_road_freight_ftl', name: 'Road Freight FTL', group: 'domestic' }));
}

test.before(async () => {
  await sequelize.authenticate(); const now = new Date();
  await R("DELETE FROM smart_alert_settings WHERE name IN ('bidding_required','bid_selection','road_flow_mode','bid_radius_km')");
  await R("INSERT INTO customers (code, name, email, status, created_at, updated_at) VALUES (:c,'LM Cust',:e,'Active',:n,:n)", { c: `LC${n}`, e: `lm${n}@example.com`, n: now });
  cid = (await Q('SELECT id FROM customers WHERE code = :c', { c: `LC${n}` }))[0].id;
  // about 1 km and about 22 km from the Noida pickup
  for (const [tag, lat] of [['near', 28.598], ['mid', 28.787]]) {
    const code = `LM${n}${tag}`;
    await R("INSERT INTO transporters (code, name, status, kyc_status, rating, base_lat, base_lng, created_at, updated_at) VALUES (:c,:c,'Active','Approved',4,:la,:lo,:n,:n)", { c: code, la: lat, lo: NOIDA1.lng, n: now });
    T[tag] = (await Q('SELECT id FROM transporters WHERE code = :c', { c: code }))[0].id;
  }
});

test('classification uses map points: same zone, other zone, outside zones by distance', async () => {
  assert.equal(await LM.classify(NOIDA1, NOIDA50), 'intracity');
  assert.equal(await LM.classify(BANDRA, COLABA), 'intracity');
  assert.equal(await LM.classify(NOIDA1, HARIDWAR), 'intercity');
  assert.equal(await LM.classify({ lat: 4.05, lng: 9.76 }, { lat: 4.09, lng: 9.72 }), 'intracity');
  assert.equal(await LM.classify({ lat: 4.05, lng: 9.76 }, { lat: 3.85, lng: 11.50 }), 'intercity');
  assert.equal(await LM.classify(NOIDA1, null), null);
});

test('route estimate works inside one city', async () => {
  const d = await call(BF.routeCalc, { body: { origin: 'Mumbai', destination: 'Mumbai', pickup_lat: BANDRA.lat, pickup_lng: BANDRA.lng, delivery_lat: COLABA.lat, delivery_lng: COLABA.lng } });
  assert.equal(d.service_type, 'intracity'); assert.equal(d.transit_days, 0); assert.ok(d.distance_km > 10 && d.distance_km < 40); assert.ok(d.duration_minutes > 0);
});

test('slots use the pickup time and drop the ones already started', () => {
  const at = new Date('2027-06-01T07:00:00Z');   // 12:30 in India
  const d = LM.slotsFor('2027-06-01', BANDRA, at);
  assert.equal(d.timezone, 'Asia/Kolkata'); assert.deepEqual(d.slots.map((s) => s.id), ['14:00-16:00', '16:00-18:00', '18:00-20:00']);
  assert.equal(LM.slotsFor('2027-06-02', BANDRA, at).slots.length, 6);
  assert.equal(LM.slotsFor('2027-05-31', BANDRA, at).past_date, true);
});

test('local vehicles come first; the 3-wheeler is not offered for intercity', async () => {
  const local = await VC.list('India', { local: true });
  assert.equal(local[0].code, '3wheeler'); assert.ok(local.some((c) => c.code === 'truck32' && !c.local_suitable));
  assert.ok(!(await VC.list('India')).some((c) => c.code === '3wheeler'));
});

test('shared truck is refused for a local move', async () => {
  await assert.rejects(booking(NOIDA1, NOIDA50, { load_type: 'shared', volume_m3: 1, date_flex_days: 0 }), (e) => /local moves/.test(JSON.stringify(e.errors || e.fieldErrors)));
});

test('alerts start at 15 km and widen to 30 km after the waiting time', async () => {
  const created = await booking(NOIDA1, NOIDA50); const id = Number(created.id);
  assert.equal(created.service_type, 'intracity');
  await BD.autoPublish(id);
  let bid = await BD.latestBid(id); assert.equal(Number(bid.radius_km), 15);
  const alerted = async (t) => (await SA.availableFor(t, {})).find((x) => Number(x.booking_id) === id);
  assert.equal((await alerted(T.near)).service_type, 'intracity'); assert.ok(!(await alerted(T.mid)));
  await BD.widenLocal(); assert.equal(Number((await BD.latestBid(id)).radius_km), 15);
  await R('UPDATE booking_distributions SET started_at = :t WHERE booking_id = :b', { t: new Date(Date.now() - 16 * 60000), b: id });
  await BD.widenLocal(); bid = await BD.latestBid(id); assert.equal(Number(bid.radius_km), 30);
  assert.ok(await alerted(T.mid));
});

test('an intercity booking keeps the 90 km radius', async () => {
  const id = Number((await booking(NOIDA1, HARIDWAR)).id); await BD.autoPublish(id);
  assert.equal(Number((await BD.latestBid(id)).radius_km), 90);
});
