'use strict';
// Quotation -> transporter bidding workflow: customer acceptance gate, 90 km publication, private transporter quotations, admin comparison and atomic selection/assignment.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
const { sequelize } = require('../../src/models');
const SA = require('../../src/services/SmartAlert');
const BD = require('../../src/services/Bidding');

const Q = (sql, r) => sequelize.query(sql, { replacements: r || {}, type: 'SELECT' });
const R = (sql, r) => sequelize.query(sql, { replacements: r || {} });
const P = { lat: 18.5204, lng: 73.8567 };   // pickup (Pune)
const at = (km, deg) => { const d = km / 111.19493; const a = (deg * Math.PI) / 180; return { lat: P.lat + d * Math.cos(a), lng: P.lng + (d * Math.sin(a)) / Math.cos((P.lat * Math.PI) / 180) }; };
const ctx = { user: { id: null, name: 'Test Admin', role: 'super_admin' }, ip: '127.0.0.1' };
const n = Date.now().toString().slice(-6); const T = {}; let cid; let B1; let B2; let CQ1;

async function mkTransporter(tag, loc, { vehicle = true, status = 'Active' } = {}) {
  const now = new Date(); const code = `BD${n}${tag}`.slice(0, 20);
  await R("INSERT INTO transporters (code, name, status, kyc_status, rating, base_lat, base_lng, live_lat, live_lng, live_updated_at, created_at, updated_at) VALUES (:c,:n,:s,'Approved',4.5,:la,:lo,:la,:lo,:now,:now,:now)", { c: code, n: `BD ${tag} ${n}`, s: status, la: loc.lat, lo: loc.lng, now });
  T[tag] = (await Q('SELECT id FROM transporters WHERE code = :c', { c: code }))[0].id;
  if (vehicle) await R("INSERT INTO vehicles (plate, type, transporter_id, capacity, status, verification_status, payload_kg, created_at, updated_at) VALUES (:p,'Truck',:t,'10 t','Available','Verified',10000,:now,:now)", { p: `BD${n}${tag}`, t: T[tag], now });
}
async function mkBooking(tag, loc, number) {
  const now = new Date();
  await R("INSERT INTO bookings (number, customer_id, service, origin, destination, pickup_date, amount, status, created_at, updated_at) VALUES (:n,:c,'Goods','Pune','Mumbai','2027-06-01',0,'Approved',:t,:t)", { n: number, c: cid, t: now });
  const id = (await Q('SELECT id FROM bookings WHERE number = :n', { n: number }))[0].id;
  await R("INSERT INTO booking_addresses (booking_id, type, city, latitude, longitude, created_at, updated_at) VALUES (:b,'Pickup','Pune',:la,:lo,:t,:t)", { b: id, la: loc.lat, lo: loc.lng, t: now });
  return id;
}
async function mkQuote(bookingId, workflow, amount, revision = 1, parent = null) {
  const now = new Date(); const num = `Q${n}${bookingId}${revision}`.slice(0, 20);
  await R("INSERT INTO quotations (number, customer_id, service, route, amount, valid_until, status, booking_id, workflow, revision, parent_id, currency, created_at, updated_at) VALUES (:n,:c,'Goods','Pune-Mumbai',:a,'2030-01-01','Approved',:b,:w,:r,:p,'XAF',:t,:t)", { n: num, c: cid, a: amount, b: bookingId, w: workflow, r: revision, p: parent, t: now });
  return (await Q('SELECT id FROM quotations WHERE number = :n', { n: num }))[0].id;
}
const setting = async (name, v) => { await R('DELETE FROM smart_alert_settings WHERE name = :n', { n: name }); await R('INSERT INTO smart_alert_settings (name, value, created_at, updated_at) VALUES (:n,:v,:t,:t)', { n: name, v, t: new Date() }); };

test.before(async () => {
  await sequelize.authenticate(); const now = new Date();
  await setting('bidding_required', '1');
  await setting('bid_selection', 'admin');   // this file covers the quotation-first flow; the default is now 'customer' (bids open at booking creation, the customer selects)
  await R("INSERT INTO customers (code, name, email, status, created_at, updated_at) VALUES (:c,'BD Cust',:e,'Active',:n,:n)", { c: `BC${n}`, e: `bd${n}@example.com`, n: now });
  cid = (await Q('SELECT id FROM customers ORDER BY id DESC LIMIT 1'))[0].id;
  await mkTransporter('near', at(10, 0)); await mkTransporter('mid', at(85, 90)); await mkTransporter('far', at(120, 180)); await mkTransporter('novehicle', at(20, 45), { vehicle: false }); await mkTransporter('susp', at(15, 270), { status: 'Suspended' });
  B1 = await mkBooking('b1', P, `BD1-${n}`);
});
test.after(async () => { await R("DELETE FROM smart_alert_settings WHERE name IN ('bidding_required','bid_selection')"); });

test('approval never alerts transporters; bid is blocked until the customer accepts the quotation', async () => {
  SA.distributeAfterApproval(B1, ctx); await new Promise((r) => setTimeout(r, 400));
  assert.equal((await Q('SELECT COUNT(*) c FROM booking_distributions WHERE booking_id = :b', { b: B1 }))[0].c, 0);
  assert.equal(await BD.lifecycle(B1), 'PENDING_ADMIN_REVIEW');
  await assert.rejects(BD.createBid(B1, {}, ctx), /not accepted/);
  CQ1 = await mkQuote(B1, 'Sent to Customer', 500000);
  assert.equal(await BD.lifecycle(B1), 'CUSTOMER_QUOTATION_SENT'); await assert.rejects(BD.createBid(B1, {}, ctx), /not accepted/);
  await R("UPDATE quotations SET workflow = 'Customer Declined' WHERE id = :i", { i: CQ1 }); assert.equal(await BD.lifecycle(B1), 'CUSTOMER_QUOTATION_REJECTED');
  await assert.rejects(BD.createBid(B1, {}, ctx), /not accepted/);   // rejected: bidding never starts
  // revision: a new version is kept next to the old one, then accepted
  const v2 = await mkQuote(B1, 'Customer Accepted', 520000, 2, CQ1);
  assert.equal((await BD.customerQuotations(B1)).length, 2); assert.equal((await BD.customerAcceptance(B1)).quotation.id, v2); assert.equal(await BD.lifecycle(B1), 'CUSTOMER_QUOTATION_ACCEPTED');
});
test('transporters cannot accept directly or quote before a bid is open', async () => {
  await assert.rejects(SA.acceptBooking(T.near, B1, {}), /Direct acceptance is disabled/);
  await assert.rejects(SA.submitQuotation(T.near, B1, { amount: 1000 }), /No open bid/i);
});
test('create + publish: 90 km default, every approved transporter in range (vehicles are not looked at), no duplicate bid', async () => {
  const bid = await BD.createBid(B1, { quote_hours: 24 }, ctx); assert.equal(bid.status, 'BID_CREATED'); assert.equal(Number(bid.radius_km), 90);
  assert.equal(await BD.lifecycle(B1), 'BID_CREATED');
  await assert.rejects(BD.createBid(B1, {}, ctx), /active bid already exists/);
  assert.equal((await Q('SELECT COUNT(*) c FROM booking_distributions WHERE booking_id = :b', { b: B1 }))[0].c, 0);   // nobody alerted before publish
  const pub = await BD.publish(bid.id, {}, ctx); assert.equal(pub.status, 'BID_OPEN');
  const d = await SA.distributionOf(B1); const el = d.recipients.filter((r) => r.eligible).map((r) => r.transporter_id);
  assert.ok(el.includes(T.near) && el.includes(T.mid) && el.includes(T.novehicle)); for (const t of ['far', 'susp']) assert.ok(!el.includes(T[t]), `${t} excluded`);
  assert.equal(d.recipients.find((r) => r.transporter_id === T.far).exclusion_reason, 'outside_radius');
  assert.equal(Number(d.distributions[0].radius_km), 90); assert.equal(Number(d.distributions[0].bid_id), Number(bid.id));
  assert.equal(Number((await Q("SELECT COUNT(*) c FROM partner_records WHERE scope = 'booking_alert' AND ref_id = :b AND transporter_id = :t", { b: B1, t: T.near }))[0].c), 1);
  assert.equal((await BD.publish(bid.id, {}, ctx)).status, 'BID_OPEN');   // republish (OPEN -> OPEN) is allowed but must not re-alert
  assert.equal(Number((await Q("SELECT COUNT(*) c FROM partner_records WHERE scope = 'booking_alert' AND ref_id = :b AND transporter_id = :t", { b: B1, t: T.near }))[0].c), 1);   // no duplicate alert per transporter/bid pair
});
test('widening the radius reaches the 120 km transporter and still does not re-alert the others', async () => {
  const bid = await BD.latestBid(B1); const out = await BD.publish(bid.id, { radius_km: 130 }, ctx); assert.equal(out.status, 'BID_OPEN');
  const d = await SA.distributionOf(B1); assert.ok(d.recipients.filter((r) => r.eligible).map((r) => r.transporter_id).includes(T.far));
  assert.equal(Number((await Q("SELECT COUNT(*) c FROM partner_records WHERE scope = 'booking_alert' AND ref_id = :b AND transporter_id = :t", { b: B1, t: T.near }))[0].c), 1);
});
test('transporter quotations: private, total = charge + additional, edit, withdraw, duplicate, ineligible', async () => {
  await assert.rejects(SA.submitQuotation(T.novehicle, B1, { amount: 1000 }), /no vehicle registered/);   // the vehicle is checked here, with the reason
  await assert.rejects(SA.submitQuotation(T.susp, B1, { amount: 1000 }), /offered to you/);
  await assert.rejects(SA.submitQuotation(T.near, B1, { amount: 100, additional_charges: -5 }), /Invalid/);
  await SA.submitQuotation(T.near, B1, { amount: 300000, additional_charges: 20000, vehicle_details: 'Truck 10t', delivery_hours: 30, comments: 'ok' });
  await SA.submitQuotation(T.mid, B1, { amount: 280000, additional_charges: 30000 });
  await SA.submitQuotation(T.far, B1, { amount: 250000 });
  await SA.submitQuotation(T.near, B1, { amount: 290000, additional_charges: 20000 });   // edit = same row, new version
  const mine = await BD.bidInfoFor(T.near, B1); assert.equal(mine.my_quotation.total, 310000); assert.equal(mine.my_quotation.version, 2);
  assert.ok(!JSON.stringify(mine).includes('280000') && !JSON.stringify(mine).includes('300000'));   // competitors' amounts never appear
  assert.ok(!('customer_price' in mine)); assert.equal(mine.can_submit, true);
  assert.equal((await Q('SELECT COUNT(*) c FROM smart_quotations WHERE booking_id = :b AND transporter_id = :t', { b: B1, t: T.near }))[0].c, 1);   // one active quotation per transporter
  assert.equal((await Q('SELECT COUNT(*) c FROM smart_quotation_versions v JOIN smart_quotations s ON s.id = v.quotation_id WHERE s.booking_id = :b AND s.transporter_id = :t', { b: B1, t: T.near }))[0].c, 2);
  await SA.withdrawQuotation(T.far, B1); await SA.submitQuotation(T.far, B1, { amount: 270000 });   // re-submit before the deadline
  assert.equal(await BD.lifecycle(B1), 'TRANSPORTER_QUOTATION_SUBMITTED');
});
test('comparison highlights the lowest total but selects nothing', async () => {
  const bid = await BD.latestBid(B1); const c = await BD.comparison(bid.id);
  assert.equal(c.quotations.length, 3); assert.deepEqual(c.quotations.map((x) => x.total), [270000, 310000, 310000]);
  const low = c.quotations.find((x) => x.is_lowest); assert.equal(low.transporter_id, T.far); assert.equal(c.lowest_quotation_id, low.id); assert.equal(c.customer_price, 520000);
  assert.ok(c.quotations.every((x) => x.status === 'SUBMITTED')); assert.equal((await BD.latestBid(B1)).status, 'BID_OPEN');
  assert.equal((await Q('SELECT COUNT(*) c FROM booking_offers WHERE booking_id = :b AND transporter_id > 0', { b: B1 }))[0].c, 0);
});
test('late submissions are rejected by the backend once the deadline passed; deadline closes the bid', async () => {
  const bid = await BD.latestBid(B1); await R("UPDATE transporter_bids SET quote_deadline = :d WHERE id = :i", { d: new Date(Date.now() - 60000), i: bid.id });
  await assert.rejects(SA.submitQuotation(T.mid, B1, { amount: 100000 }), /Bidding closed/);
  await assert.rejects(SA.withdrawQuotation(T.mid, B1), /before the bidding deadline/);
  const done = await BD.expireBids(); assert.equal(done.length, 1); assert.equal(done[0].status, 'BID_CLOSED'); assert.equal(await BD.lifecycle(B1), 'BID_CLOSED');
  assert.equal((await BD.expireBids()).length, 0);   // idempotent
});
test('admin selects a HIGHER offer: atomic, idempotent, others NOT_SELECTED, assigned to the original booking', async () => {
  const bid = await BD.latestBid(B1); const c = await BD.comparison(bid.id); const high = c.quotations.find((x) => x.transporter_id === T.near); const low = c.quotations.find((x) => x.transporter_id === T.far);
  assert.ok(high.total > low.total);
  // two admins at once: exactly one wins
  const [a, b] = await Promise.allSettled([BD.select(bid.id, { quotation_id: high.id }, ctx), BD.select(bid.id, { quotation_id: low.id }, ctx)]);
  assert.equal([a, b].filter((x) => x.status === 'fulfilled').length, 1); const rej = [a, b].find((x) => x.status === 'rejected'); assert.match(rej.reason.message, /already selected|Another admin/);
  const won = (await BD.latestBid(B1)); assert.equal(won.status, 'TRANSPORTER_SELECTED');
  const winQ = Number(won.selected_quotation_id); const winT = (await Q('SELECT transporter_id FROM smart_quotations WHERE id = :i', { i: winQ }))[0].transporter_id;
  // retry of the winning selection (network failure) -> same result, no duplicate assignment
  const again = await BD.select(bid.id, { quotation_id: winQ }, ctx); assert.equal(again.already, true);
  const offers = await Q('SELECT * FROM booking_offers WHERE booking_id = :b', { b: B1 }); assert.equal(offers.length, 1);
  assert.equal(Number(offers[0].transporter_id), Number(winT)); assert.equal(offers[0].acceptance_source, 'admin_bid'); assert.equal(Number(offers[0].customer_price), 520000);
  const sel = await Q("SELECT status, COUNT(*) c FROM smart_quotations WHERE bid_id = :i GROUP BY status", { i: bid.id }); const m = Object.fromEntries(sel.map((x) => [x.status, Number(x.c)])); assert.equal(m.SELECTED, 1); assert.equal(m.NOT_SELECTED, 2);
  assert.equal(await BD.lifecycle(B1), 'TRANSPORTER_ASSIGNED');
  const hist = (await BD.history(B1)).map((h) => h.action); for (const a2 of ['Bid created', 'Bid published', 'Transporter selected', 'Transporter assigned to booking']) assert.ok(hist.includes(a2), a2);
  // a losing transporter can no longer quote or see the booking; the winner passes the gate
  const loser = [T.near, T.mid, T.far].find((t) => Number(t) !== Number(winT)); await assert.rejects(SA.requireAccepted(loser, B1), /not found/i); await SA.requireAccepted(winT, B1);
  await assert.rejects(SA.submitQuotation(loser, B1, { amount: 1 }), /taken|closed|not open/i);
  await assert.rejects(BD.createBid(B1, {}, ctx), /already assigned/);
});
test('no eligible transporter: NO_ELIGIBLE_TRANSPORTERS, then admin widens the radius and republishes (never automatic)', async () => {
  const remote = { lat: -33.9, lng: 18.4 }; B2 = await mkBooking('b2', remote, `BD2-${n}`); await mkQuote(B2, 'Customer Accepted', 100000);
  const bid = await BD.createBid(B2, { quote_hours: 2 }, ctx); const pub = await BD.publish(bid.id, {}, ctx);
  assert.equal(pub.status, 'NO_ELIGIBLE_TRANSPORTERS'); assert.equal(await BD.lifecycle(B2), 'NO_ELIGIBLE_TRANSPORTERS');
  await mkTransporter('cape', { lat: -33.9 + 1.0, lng: 18.4 });   // ~111 km away
  assert.equal((await BD.publish(bid.id, {}, ctx)).status, 'NO_ELIGIBLE_TRANSPORTERS');   // 90 km again: still nobody, no auto expansion
  const wide = await BD.publish(bid.id, { radius_km: 150 }, ctx); assert.equal(wide.status, 'BID_OPEN'); assert.equal(Number(wide.radius_km), 150);
  const cancelled = await BD.cancelBid(bid.id, { reason: 'test' }, ctx); assert.equal(cancelled.status, 'BID_CANCELLED'); await assert.rejects(BD.publish(bid.id, {}, ctx), /cannot be published/);
});
test('unsupported transitions are refused centrally', () => {
  assert.deepEqual(BD.TRANSITIONS.BID_CANCELLED, []); assert.ok(!BD.TRANSITIONS.BID_CREATED.includes('TRANSPORTER_SELECTED'));
});
test('schedule compatibility: a vehicle already committed to another trip on the pickup day is not eligible', async () => {
  const v = (await Q('SELECT id FROM vehicles WHERE transporter_id = :t', { t: T.cape }))[0].id;
  const other = await mkBooking('b3', { lat: 10, lng: 10 }, `BD3-${n}`);   // same pickup_date (2027-06-01) as every test booking
  await R("INSERT INTO booking_offers (booking_id, transporter_id, customer_price, transporter_payout, margin_amount, margin_pct, vehicle_id, customer_status, booking_status, created_at, updated_at) VALUES (:b,:t,1,1,0,0,:v,'ACCEPTED','CONFIRMED',:n,:n)", { b: other, t: T.cape, v, n: new Date() });
  const bk = await SA.bookingOf(B2);
  assert.equal(await SA.vehicleGate(T.cape, { pickup_date: bk.pickup_date, booking_id: B2 }), 'vehicle_scheduled_elsewhere');
  assert.equal(await SA.vehicleGate(T.cape, { booking_id: B2 }), null);   // no date -> no schedule check
});
test('Transporter app contract: field aliases, alert statuses, TRANSPORTER_ASSIGNED without payment gate, 422 when bidding is closed', async () => {
  const off = (await Q('SELECT * FROM booking_offers WHERE booking_id = :b', { b: B1 }))[0]; const win = Number(off.transporter_id);
  assert.equal(off.booking_status, 'TRANSPORTER_ASSIGNED'); assert.equal(off.payment_status, 'UNPAID');
  const loser = [T.near, T.mid, T.far].find((t) => Number(t) !== win);
  const wl = await SA.availableFor(win); assert.equal(wl.find((x) => Number(x.booking_id) === Number(B1)).status, 'SELECTED');
  const ll = await SA.availableFor(loser); assert.equal(ll.find((x) => Number(x.booking_id) === Number(B1)).status, 'NOT_SELECTED');
  const info = await BD.bidInfoFor(win, B1); assert.equal(info.bid_status, 'TRANSPORTER_SELECTED'); assert.ok(info.deadline && info.bid_deadline && info.quote_deadline); assert.ok(info.distance_km != null); assert.ok('eta_days' in info.my_quotation && 'earliest_pickup' in info.my_quotation && 'vehicle_capacity' in info.my_quotation && 'terms' in info.my_quotation);
  await assert.rejects(SA.submitQuotation(loser, B1, { amount: 5 }), (e) => e.status === 422 || /taken|closed/i.test(e.message));
  // trip flow works from TRANSPORTER_ASSIGNED with no customer payment
  const veh = (await Q('SELECT id FROM vehicles WHERE transporter_id = :t', { t: win }))[0].id;
  const r = await SA.advanceTrip(B1, 'VEHICLE_ASSIGNED', win, { vehicle_id: veh }); assert.ok(r);
  assert.equal((await Q('SELECT booking_status FROM booking_offers WHERE booking_id = :b', { b: B1 }))[0].booking_status, 'VEHICLE_ASSIGNED');
});
test('late quotation returns 422 "Bidding closed" and app aliases are accepted', async () => {
  await mkTransporter('fresh', at(5, 10)); await mkTransporter('fresh2', at(6, 20));
  const B4 = await mkBooking('b4', P, `BD4-${n}`); await mkQuote(B4, 'Customer Accepted', 400000);
  const bid = await BD.createBid(B4, { quote_hours: 5, publish: true }, ctx);
  await SA.submitQuotation(T.fresh, B4, { amount: 100, additional_charges: 10, total: 999, earliest_pickup: '2027-06-01T08:00:00Z', vehicle_capacity: '10 t', eta_days: 2, terms: 'fast' });
  const i = await BD.bidInfoFor(T.fresh, B4); assert.equal(i.my_quotation.total, 110); assert.equal(i.my_quotation.vehicle_capacity, '10 t'); assert.equal(i.my_quotation.eta_days, 2); assert.equal(i.my_quotation.terms, 'fast'); assert.ok(i.my_quotation.earliest_pickup);
  await R('UPDATE transporter_bids SET quote_deadline = :d WHERE id = :i', { d: new Date(Date.now() - 1000), i: bid.id });
  await assert.rejects(SA.submitQuotation(T.fresh2, B4, { amount: 1 }), (e) => e.status === 422 && /Bidding closed/.test(e.message));
});
