'use strict';
// Items 116-127: one road booking from submit to delivery with no admin step, on the isolated test database.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
const { sequelize } = require('../../src/models');
const SA = require('../../src/services/SmartAlert');
const BD = require('../../src/services/Bidding');
const AF = require('../../src/services/AutoFlow');
const VC = require('../../src/services/VehicleClasses');

const Q = (sql, r) => sequelize.query(sql, { replacements: r || {}, type: 'SELECT' });
const R = (sql, r) => sequelize.query(sql, { replacements: r || {} });
const P = { lat: 4.0511, lng: 9.7679 };   // Douala
const n = Date.now().toString().slice(-6);
const T = {}; let small; let cid; let bid; let B; let vid; let did; let q1;
const offer = async () => (await Q('SELECT * FROM booking_offers WHERE booking_id = :b', { b: B }))[0];
const status = async () => SA.customerFields((await Q('SELECT * FROM bookings WHERE id = :b', { b: B }))[0], (await SA.offersByBooking([B]))[B]);
const listed = async (t) => (await SA.availableFor(t, {})).find((x) => Number(x.booking_id) === B);

async function mkTransporter(tag, kg = 10000) {
  const now = new Date(); const code = `AF${n}${tag}`.slice(0, 20);
  await R("INSERT INTO transporters (code, name, status, kyc_status, rating, base_lat, base_lng, live_lat, live_lng, live_updated_at, created_at, updated_at) VALUES (:c,:c,'Active','Approved',4.5,:la,:lo,:la,:lo,:now,:now,:now)", { c: code, la: P.lat, lo: P.lng, now });
  T[tag] = (await Q('SELECT id FROM transporters WHERE code = :c', { c: code }))[0].id;
  await R("INSERT INTO vehicles (plate, type, transporter_id, capacity, status, verification_status, payload_kg, created_at, updated_at) VALUES (:p,'Truck',:t,'10 t','Available','Verified',:kg,:now,:now)", { p: code, t: T[tag], now, kg });
}

test.before(async () => {
  await sequelize.authenticate(); const now = new Date();
  await R("DELETE FROM smart_alert_settings WHERE name IN ('bidding_required','bid_selection','road_flow_mode','arrival_radius_km')");
  await R("INSERT INTO smart_alert_settings (name, value, created_at, updated_at) VALUES ('arrival_radius_km','0',:n,:n)", { n: now });
  await R('INSERT INTO commission_settings (percent, effective_from, created_at, updated_at) VALUES (10,:f,:n,:n)', { f: new Date(Date.now() - 86400000), n: now });
  await R("INSERT INTO customers (code, name, email, status, created_at, updated_at) VALUES (:c,'AF Cust',:e,'Active',:n,:n)", { c: `AC${n}`, e: `af${n}@example.com`, n: now });
  cid = (await Q('SELECT id FROM customers WHERE code = :c', { c: `AC${n}` }))[0].id;
  await mkTransporter('win'); await mkTransporter('lose'); await mkTransporter('tiny', 1000);
  vid = (await Q('SELECT id FROM vehicles WHERE transporter_id = :t', { t: T.win }))[0].id;
  await R("INSERT INTO drivers (code, name, phone, status, verification_status, transporter_id, created_at, updated_at) VALUES (:c,'AF Driver','+237600000099','Available','Verified',:t,:n,:n)", { c: `AD${n}`, t: T.win, n: now });
  did = (await Q('SELECT id FROM drivers WHERE code = :c', { c: `AD${n}` }))[0].id;
  await R("INSERT INTO driver_records (driver_id, kind, status, data, created_at, updated_at) VALUES (:d,'availability','submitted',:x,:n,:n)", { d: did, x: JSON.stringify({ online: true }), n: now });
});

test('submit: transporters are alerted without any admin step', async () => {
  const BF = require('../../src/controllers/Api/BookingFlowController');
  const x = { route: { service: 'domestic_road_freight_ftl', origin: 'Douala', destination: 'Yaoundé', pickup_address: 'Bonaberi', delivery_address: 'Mvan', pickup_lat: P.lat, pickup_lng: P.lng, delivery_lat: 3.848, delivery_lng: 11.502, pickup_contact_name: 'A', pickup_contact_phone: '+237600000001', delivery_contact_name: 'B', delivery_contact_phone: '+237600000002' },
    cargo: { description: 'Cement', category: 'general', nature: null, weight_kg: 5000, quantity: 1, packages: [], special_handling: [] }, schedule: { pickup_date: '2027-06-01' }, handling: {}, vehicle: VC.draftVehicle(await VC.find('truck19')) };
  const svc = { id: 'domestic_road_freight_ftl', name: 'Road Freight FTL', group: 'domestic' };
  const created = await sequelize.transaction((t) => BF.persistBooking(t, cid, x, { manual: true, total: 0, freight: 0, addons: [], currency: 'XAF', tariff_id: null }, svc));
  B = Number(created.id); await BD.autoPublish(B);
  bid = await BD.latestBid(B); assert.equal(bid.status, 'BID_OPEN');
  assert.equal(await AF.isAuto(B), true);
  assert.ok(await listed(T.win)); assert.ok(await listed(T.lose));
  assert.ok(await listed(T.tiny));   // alerted like everyone in range; the vehicle is checked when it quotes
  await assert.rejects(SA.submitQuotation(T.tiny, B, { amount: 1000 }), /below the 5,000 kg required|smaller than the requested/);
  assert.equal((await VC.bookingView(B)).vehicle_class.code, 'truck19');
  const d = await SA.bookingForTransporter(T.win, B); assert.deepEqual(d.eligible_vehicles.map((v) => v.id), [Number(vid)]);
});

test('117: a quotation shows "Quotations received"; 118: no admin selection wording', async () => {
  q1 = await SA.submitQuotation(T.win, B, { amount: 200000 });
  await SA.submitQuotation(T.lose, B, { amount: 250000 });
  const f = await status(); assert.equal(f.booking_status, 'QUOTATIONS_RECEIVED'); assert.equal(f.customer_status, 'Quotations received'); assert.doesNotMatch(f.customer_status_text, /pricing|price/i);
  const c = await BD.comparison(bid.id); assert.equal(c.customer_selects, true); assert.doesNotMatch(c.note, /admin makes/i);
});

test('117 / 116: customer selects; the total becomes the amount and the other transporter sees it was taken', async () => {
  await BD.customerSelect(B, cid, q1.id, {});
  assert.equal(Number((await Q('SELECT amount FROM bookings WHERE id = :b', { b: B }))[0].amount), 200000);
  assert.equal(Number((await Q('SELECT total FROM booking_pricing WHERE booking_id = :b AND is_current = :y', { b: B, y: true }))[0].total), 200000);
  const lost = await listed(T.lose); assert.equal(lost.taken_by_other, true); assert.equal(lost.status, 'NOT_SELECTED'); assert.equal(lost.pickup_address, null); assert.equal(lost.my_payout, null);
  await assert.rejects(SA.submitQuotation(T.lose, B, { amount: 1 }), (e) => e.status === 409);
});

test('126: transporter confirms and the confirmation is visible', async () => {
  assert.equal((await listed(T.win)).needs_confirmation, true);
  await BD.confirmAssignment(T.win, B);
  const d = await SA.bookingForTransporter(T.win, B); assert.equal(d.needs_confirmation, false); assert.ok(d.confirmed_at);
});

test('payment, vehicle, driver and trip run without any approval', async () => {
  await SA.recordVerifiedPayment(B, `GW-AF-${n}`, 200000);
  assert.equal((await offer()).booking_status, 'CONFIRMED');
  await R("INSERT INTO vehicles (plate, type, transporter_id, capacity, status, verification_status, payload_kg, created_at, updated_at) VALUES (:p,'Truck',:t,'1 t','Available','Verified',1000,:n,:n)", { p: `SM${n}`, t: T.win, n: new Date() });
  small = (await Q('SELECT id FROM vehicles WHERE plate = :p', { p: `SM${n}` }))[0].id;
  await assert.rejects(SA.advanceTrip(B, 'VEHICLE_ASSIGNED', T.win, { vehicle_id: small }), (e) => e.status === 422);
  await SA.advanceTrip(B, 'VEHICLE_ASSIGNED', T.win, { vehicle_id: vid });
  await SA.advanceTrip(B, 'DRIVER_ASSIGNED', T.win, { driver_id: did });
  await assert.rejects(SA.advanceTrip(B, 'PICKED_UP', T.win, {}), (e) => e.code === 'DRIVER_ONLY');   // the transporter assigns; only the driver moves the trip
  for (const s of ['PICKED_UP', 'IN_TRANSIT', 'DELIVERED']) await SA.driverMilestone(did, B, { status: s });
  assert.equal((await offer()).booking_status, 'DELIVERED');
});

test('127: proof of delivery completes the booking; earnings are released only after 48 hours', async () => {
  const d = (await Q('SELECT d.id FROM dispatches d JOIN shipments s ON s.id = d.shipment_id WHERE s.booking_id = :b', { b: B }))[0];
  await R("INSERT INTO driver_records (driver_id, dispatch_id, kind, status, data, created_at, updated_at) VALUES (:dr,:d,'pod','submitted','{}',:n,:n)", { dr: did, d: d.id, n: new Date() });
  await AF.completeAfterPod(B);
  let o = await offer(); assert.equal(o.booking_status, 'COMPLETED'); assert.equal(o.payout_status, 'PENDING');
  await AF.sweepDelivered(); assert.equal((await offer()).payout_status, 'PENDING');   // still inside 48 hours
  await R("UPDATE booking_status_history SET created_at = :t WHERE booking_id = :b AND action = 'Earnings held for 48 hours'", { t: new Date(Date.now() - 49 * 3600000), b: B });
  await AF.sweepDelivered(); assert.equal((await offer()).payout_status, 'ELIGIBLE');
});
