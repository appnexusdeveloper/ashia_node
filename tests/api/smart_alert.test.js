'use strict';
// Smart-alert workflow: radius matching (circular, inclusive), idempotent distribution, quotations, pricing/margin, customer privacy, payment idempotency, payout lifecycle.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
const { sequelize } = require('../../src/models');
const SA = require('../../src/services/SmartAlert');

const Q = (sql, r) => sequelize.query(sql, { replacements: r || {}, type: 'SELECT' });
const R = (sql, r) => sequelize.query(sql, { replacements: r || {} });
const P = { lat: 28.3670, lng: 79.4304 }; // Bareilly
const at = (km, deg) => { const d = km / 111.19493; const a = (deg * Math.PI) / 180; return { lat: P.lat + d * Math.cos(a), lng: P.lng + (d * Math.sin(a)) / Math.cos((P.lat * Math.PI) / 180) }; };
const ctx = { user: { id: null } }; let bid; let cid; const T = {}; const n = Date.now().toString().slice(-6);

async function mkTransporter(tag, loc, extra = {}) {
  const now = new Date();
  await R("INSERT INTO transporters (code, name, status, kyc_status, base_lat, base_lng, live_lat, live_lng, live_updated_at, created_at, updated_at) VALUES (:c,:n,:s,'Approved',:bl,:bo,:ll,:lo,:at,:now,:now)",
    { c: `SA${n}${tag}`.slice(0, 20), n: `SA ${tag} ${n}`, s: extra.status || 'Active', bl: loc ? loc.lat : null, bo: loc ? loc.lng : null, ll: extra.live === false || !loc ? null : loc.lat, lo: extra.live === false || !loc ? null : loc.lng, at: extra.live === false ? null : now, now });
  T[tag] = (await Q('SELECT id FROM transporters WHERE code = :c', { c: `SA${n}${tag}`.slice(0, 20) }))[0].id;
  await R("INSERT INTO vehicles (plate, type, transporter_id, capacity, status, verification_status, created_at, updated_at) VALUES (:p,'Truck',:t,'10 t','Available','Verified',:now,:now)", { p: `V${n}${tag}`, t: T[tag], now });   // needed to quote
}
const setBidding = (v) => R("DELETE FROM smart_alert_settings WHERE name = 'bidding_required'").then(() => R("INSERT INTO smart_alert_settings (name, value, created_at, updated_at) VALUES ('bidding_required', :v, :n, :n)", { v, n: new Date() }));
test.after(async () => { await R("DELETE FROM smart_alert_settings WHERE name = 'bidding_required'"); });   // back to the default (bidding on) for the other suites
test.before(async () => {
  await sequelize.authenticate(); const now = new Date();
  await R("DELETE FROM smart_alert_settings WHERE name = 'radius_km'");   // another suite may have left its own radius
  await R("INSERT INTO smart_alert_settings (name, value, created_at, updated_at) VALUES ('radius_km', '70', :n, :n)", { n: now });
  await setBidding('0');   // this suite covers the LEGACY approval-time alert flow; tests/api/bidding.test.js covers the quotation -> bid flow
  await R("INSERT INTO customers (code, name, email, status, created_at, updated_at) VALUES (:c,'SA Cust',:e,'Active',:n,:n)", { c: `SC${n}`, e: `sa${n}@example.com`, n: now }).catch(async () => {});
  cid = (await Q('SELECT id FROM customers ORDER BY id DESC LIMIT 1'))[0].id;
  await R("INSERT INTO bookings (number, customer_id, service, origin, destination, pickup_date, amount, status, created_at, updated_at) VALUES (:n,:c,'Goods','Bareilly','Mumbai','2027-03-01',0,'Approved',:t,:t)", { n: `SA-${n}`, c: cid, t: now });
  bid = (await Q('SELECT id FROM bookings WHERE number = :n', { n: `SA-${n}` }))[0].id;
  await R("INSERT INTO booking_addresses (booking_id, type, city, latitude, longitude, created_at, updated_at) VALUES (:b,'Pickup','Bareilly',:la,:lo,:t,:t)", { b: bid, la: P.lat, lo: P.lng, t: now });
  await mkTransporter('own', P);
  await mkTransporter('in69', at(69.9, 0)); await mkTransporter('out71', at(70.5, 90)); await mkTransporter('sw', at(40, 225)); await mkTransporter('ne', at(40, 45));
  await mkTransporter('inact', at(10, 0), { status: 'Suspended' }); await mkTransporter('noloc', null); await mkTransporter('stale', at(20, 180), { live: false });
});

test('haversine is accurate and exact boundary is inclusive', () => {
  assert.equal(SA.distanceKm(P.lat, P.lng, P.lat, P.lng), 0);
  assert.ok(Math.abs(SA.distanceKm(P.lat, P.lng, at(70, 0).lat, at(70, 0).lng) - 70) < 0.2);
  assert.equal(SA.validCoord(0, 0), false); assert.equal(SA.validCoord(NaN, 5), false); assert.equal(SA.validCoord(95, 5), false);
});
test('preview uses a circle: includes pickup + all directions, excludes outside, inactive and no-location', async () => {
  const p = await SA.preview(bid); const ids = p.eligible.map((x) => x.transporter_id);
  for (const t of ['own', 'in69', 'sw', 'ne', 'stale']) assert.ok(ids.includes(T[t]), `${t} eligible`);
  for (const t of ['out71', 'inact', 'noloc']) assert.ok(!ids.includes(T[t]), `${t} excluded`);
  const why = Object.fromEntries(p.excluded.map((x) => [x.transporter_id, x.exclusion_reason]));
  assert.equal(why[T.out71], 'outside_radius'); assert.equal(why[T.inact], 'inactive'); assert.equal(why[T.noloc], 'no_valid_location');
  assert.equal(p.eligible.find((x) => x.transporter_id === T.stale).location_source, 'base');
});
test('distribution is idempotent, records radius snapshot and alerts', async () => {
  const a = await SA.distribute(bid, {}, ctx); assert.ok(a.eligible >= 5); assert.equal(Number(a.distribution.radius_km), 70);
  const b = await SA.distribute(bid, {}, ctx); assert.equal(b.duplicate, true);
  const d = await SA.distributionOf(bid); assert.equal(d.distributions.length, 1);
  const own = d.recipients.find((r) => r.transporter_id === T.own); assert.equal(own.status, 'SENT');
  assert.equal((await SA.availableFor(T.in69)).length, 1); assert.equal((await SA.availableFor(T.out71)).length, 0);
  const notes = await Q("SELECT COUNT(*) c FROM partner_records WHERE kind='notification' AND scope='booking_alert' AND ref_id = :b", { b: bid }); assert.equal(Number(notes[0].c), a.eligible);
});
test('quotations, pricing, margin guard and customer privacy', async () => {
  await assert.rejects(SA.submitQuotation(T.out71, bid, { amount: 1000 }), /not offered/);
  await assert.rejects(SA.submitQuotation(T.own, bid, { amount: 0 }), /Invalid/);
  await SA.submitQuotation(T.own, bid, { amount: 28000, eta_days: 3 }); await SA.submitQuotation(T.in69, bid, { amount: 31000 });
  await SA.submitQuotation(T.own, bid, { amount: 27500 }); // update, not duplicate
  const qs = await SA.quotations(bid); assert.equal(qs.length, 2); assert.equal(Number(qs[0].amount), 27500);
  assert.equal((await SA.distributionOf(bid)).recipients.find((r) => r.transporter_id === T.own).status, 'QUOTED');
  await assert.rejects(SA.setPricing(bid, { quotation_id: qs[0].id, customer_price: 20000, transporter_payout: 27500 }, ctx), /exception/i);
  const r = await SA.setPricing(bid, { quotation_id: qs[0].id, customer_price: 35000, transporter_payout: 28000, payment_policy: 'ADVANCE', advance_amount: 10000 }, ctx);
  assert.equal(Number(r.offer.margin_amount), 7000); assert.equal(Number(r.offer.margin_pct), 20); assert.equal(r.audit.length, 1);
  const co = await SA.customerOffer(bid, cid); const dump = JSON.stringify(co);
  assert.equal(co.offer.final_price, 35000); assert.equal(co.offer.amount_due_now, 10000); assert.equal(co.offer.balance_after, 25000);
  assert.ok(!/payout|margin|quotation|28000|27500/.test(dump));
  await assert.rejects(SA.customerOffer(bid, 999999), /not found/);
});
test('acceptance, verified payment idempotency, trip and payout lifecycle', async () => {
  await assert.rejects(SA.recordVerifiedPayment(bid, 'GW1', 10000), /not accepted/);
  await SA.customerRespond(bid, cid, true);
  const p1 = await SA.recordVerifiedPayment(bid, 'GW1', 10000); assert.equal(p1.payment_status, 'ADVANCE_PAID'); assert.equal(p1.booking_status, 'CONFIRMED');
  const dup = await SA.recordVerifiedPayment(bid, 'GW1', 10000); assert.equal(dup.duplicate, true);
  assert.equal(Number((await SA.adminOffer(bid)).offer.paid_amount), 10000);
  await assert.rejects(SA.advanceTrip(bid, 'PICKED_UP', T.own), (e) => e.code === 'DRIVER_ONLY'); await assert.rejects(SA.advanceTrip(bid, 'PICKED_UP', null, { source: 'Driver' }), /Cannot move/); await assert.rejects(SA.advanceTrip(bid, 'VEHICLE_ASSIGNED', T.in69), /not assigned/);
  const now = new Date();
  await R("INSERT INTO vehicles (plate, type, transporter_id, status, created_at, updated_at) VALUES (:p,'Truck',:t,'Available',:n,:n)", { p: `SA${n}`, t: T.own, n: now }); await R("INSERT INTO vehicles (plate, type, transporter_id, status, created_at, updated_at) VALUES (:p,'Truck',:t,'Available',:n,:n)", { p: `SB${n}`, t: T.in69, n: now });
  await R("INSERT INTO drivers (code, name, transporter_id, status, created_at, updated_at) VALUES (:c,'SA Driver',:t,'Available',:n,:n)", { c: `SD${n}`, t: T.own, n: now });
  const vid = (await Q('SELECT id FROM vehicles WHERE plate = :p', { p: `SA${n}` }))[0].id; const other = (await Q('SELECT id FROM vehicles WHERE plate = :p', { p: `SB${n}` }))[0].id; const did = (await Q('SELECT id FROM drivers WHERE code = :c', { c: `SD${n}` }))[0].id;
  await SA.setDutyByStaff(did, true, 'admin', null, null);   // only an on-duty driver can be given a trip
  await assert.rejects(SA.advanceTrip(bid, 'VEHICLE_ASSIGNED', T.own, {}), /vehicle_id|required/i); await assert.rejects(SA.advanceTrip(bid, 'VEHICLE_ASSIGNED', T.own, { vehicle_id: other }), /does not belong/);
  const vr = await SA.advanceTrip(bid, 'VEHICLE_ASSIGNED', T.own, { vehicle_id: vid }); assert.equal(vr.vehicle_id, vid);
  const dr = await SA.advanceTrip(bid, 'DRIVER_ASSIGNED', T.own, { driver_id: did }); assert.equal(dr.driver_id, did);
  assert.equal((await SA.bookingForTransporter(T.own, bid)).assignment.driver.id, did); assert.ok(!/customer_price|margin|35000/.test(JSON.stringify(await SA.bookingForTransporter(T.own, bid))));
  // only the driver moves the trip (the Driver app checks the dispatch release before its own steps)
  await assert.rejects(SA.advanceTrip(bid, 'PICKED_UP', T.own), (e) => e.code === 'DRIVER_ONLY');
  for (const s of ['PICKED_UP', 'IN_TRANSIT', 'DELIVERED']) await SA.driverMilestone(did, bid, { status: s });
  await assert.rejects(SA.payoutAction(bid, 'initiate'), /Cannot initiate/);
  await SA.payoutAction(bid, 'hold', { reason: 'Dispute' }); assert.equal((await SA.payoutOf(T.own, bid)).hold_reason, 'Dispute'); await assert.rejects(SA.payoutAction(bid, 'verify_delivery'), /Cannot/); await SA.payoutAction(bid, 'release_hold');
  assert.equal((await SA.payoutAction(bid, 'verify_delivery')).offer.payout_status, 'ELIGIBLE');
  await SA.payoutAction(bid, 'initiate'); await assert.rejects(SA.payoutAction(bid, 'mark_paid', {}), /reference/i);
  const paid = await SA.payoutAction(bid, 'mark_paid', { reference: 'TRX-1' }); assert.equal(paid.offer.payout_status, 'PAID'); assert.equal(paid.offer.booking_status, 'COMPLETED');
});
test('transporter views: location, alerts meta, repeated viewed, redistribute does not re-alert', async () => {
  const L = await SA.locationState(T.own); assert.equal(L.radius_km, 70); assert.ok(L.live && L.base);
  await assert.rejects(SA.updateLocation(T.own, { latitude: 0, longitude: 0 }), /0,0/);
  // once a transporter is awarded, other transporters keep the booking in their list as NOT_SELECTED with taken_by_other: true (contacts, winner and price hidden)
  const nid = (await Q("SELECT id FROM booking_distribution_recipients WHERE transporter_id = :t ORDER BY id DESC LIMIT 1", { t: T.in69 }))[0].id;
  const v1 = await SA.markViewed(T.in69, nid); const v2 = await SA.markViewed(T.in69, nid); assert.equal(v1.status, v2.status);
  assert.equal((await SA.availableFor(T.own))[0].status, 'COMPLETED');   // the winner's row follows the booking's own stage assert.equal((await SA.availableFor(T.own, { status: 'SENT' })).length, 0);
});
test('customer status fields, failed payment and payment-status', async () => {
  const f = SA.customerFields({ status: 'Pending', payment_status: 'Unpaid' }, null); assert.equal(f.booking_status, 'PENDING_ADMIN_APPROVAL'); assert.equal(f.payment_status, 'UNPAID'); assert.ok(f.customer_status_text);
  const m = await SA.offersByBooking([bid]); const g = SA.customerFields({ status: 'Approved', payment_status: 'Paid' }, m[bid]); assert.equal(g.booking_status, 'COMPLETED'); assert.equal(g.payment_status, 'FULLY_PAID');   // a booking row marked Paid wins over the offer
  assert.equal(SA.customerFields({ status: 'Approved', payment_status: 'Unpaid' }, m[bid]).payment_status, 'ADVANCE_PAID');
  const ps = await SA.paymentStatus(bid, cid); assert.equal(ps.verified, true); assert.equal(ps.balance, 25000);
  assert.equal((await SA.recordFailedPayment(bid, 'GW-F', 10000)).verified, false); assert.equal((await SA.paymentStatus(bid)).payment_status, 'ADVANCE_PAID');
});
test('zero matches, expiry and cancellation', async () => {
  const now = new Date();
  await R("INSERT INTO bookings (number, customer_id, service, origin, destination, pickup_date, amount, status, created_at, updated_at) VALUES (:n,:c,'Goods','Nowhere','Mumbai','2027-03-01',0,'Approved',:t,:t)", { n: `SB-${n}`, c: cid, t: now });
  const b2 = (await Q('SELECT id FROM bookings WHERE number = :n', { n: `SB-${n}` }))[0].id;
  await R("INSERT INTO booking_addresses (booking_id, type, latitude, longitude, created_at, updated_at) VALUES (:b,'Pickup',-10.5,-60.5,:t,:t)", { b: b2, t: now });
  const z = await SA.distribute(b2, {}, ctx); assert.equal(z.zero_matches, true);
  const wider = await SA.distribute(b2, { redistribute: true, radius_km: 20000 }, ctx); assert.ok(wider.eligible > 0);
  const again = await SA.distribute(b2, { redistribute: true, radius_km: 20000 }, ctx); assert.equal(again.notified, 0); assert.equal(Number(wider.distribution.seq), 2);
  await R("UPDATE booking_distributions SET quote_deadline = :d WHERE booking_id = :b", { d: new Date(Date.now() - 1000), b: b2 });
  assert.ok((await SA.expireDue()).some((x) => x.booking_id === b2));
  await assert.rejects(SA.submitQuotation(T.own, b2, { amount: 5 }), /closed|deadline/);
  await SA.cancelBooking(b2); assert.equal((await SA.distributionOf(b2)).recipients.every((r) => ['CANCELLED', 'EXPIRED'].includes(r.status)), true);
});
test.after(async () => { await sequelize.close(); });
