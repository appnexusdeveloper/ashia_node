'use strict';
// Air Freight workflow v1.1: the section 13 scenarios against the real services, plus HTTP wiring and authorisation.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const { sequelize, User } = require('../../src/models');
const T = require('../../src/services/ApiTokens');
const K = require('../../src/services/AirFreightCore');
const AF = require('../../src/services/AirFreight');
const Ops = require('../../src/services/AirFreightOps');
const Ctl = require('../../src/services/AirFreightControl');
const C = require('../../src/support/AirConfig');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const one = async (sql, r) => (await q(sql, r))[0];
const tag = Date.now().toString(36).toUpperCase();
const rejects = (p, re) => assert.rejects(p, (e) => { assert.match(e.message, re); return true; });
const admin = { role: 'admin', userId: 1, name: 'Admin', finance: true };
const F = [{ ref: 'air/proof.pdf', name: 'proof.pdf' }];
let customer; let carrier; let other; let driverRow; let A; let B;
const status = async (id) => (await one('SELECT status FROM af_shipments WHERE id = :i', { i: id })).status;

const transporter = async (n) => {
  const id = await K.insert('transporters', { code: `AF${n}${tag}`, name: `Air carrier ${n} ${tag}`, status: 'Active' });
  return { role: 'transporter', transporterId: id, name: `Carrier ${n}` };
};
const payload = (over = {}) => ({
  scope: 'door_to_door', origin_country: 'CM', destination_country: 'FR', origin_airport: 'DLA', destination_airport: 'CDG', pickup_address: 'Akwa, Douala', delivery_address: 'Rue de Lyon, Paris',
  commodity: 'Coffee samples', declared_value: 2000, currency: 'XAF', ready_date: '2027-02-01',
  pieces: [{ length_cm: 60, width_cm: 50, height_cm: 40, gross_kg: 30 }, { length_cm: 50, width_cm: 50, height_cm: 50, gross_kg: 25 }],
  shipper: { name: 'Jean Mbarga', phone: '+237600000001' }, consignee: { name: 'Marie Ndi', phone: '+33600000001', id_number: 'P123' },
  trade_terms: { incoterm: 'DAP', named_place: 'Paris', duty_payer: 'consignee' }, ...over,
});
const domestic = (over = {}) => payload({ scope: 'airport_to_airport', destination_country: 'CM', destination_airport: 'NSI', pickup_address: undefined, delivery_address: undefined, trade_terms: undefined, ...over });
const leg = (s, from, to, n = 'QC100') => ({ airline: 'Camair', flight_no: n, from_airport: from, to_airport: to });

/** Booking -> sourcing -> provider quote -> customer quote -> acceptance. */
async function quoted(over, { accept = true } = {}) {
  const s = await AF.createBooking(customer, over);
  await AF.review(s.id, admin, { decision: 'approve' });
  await AF.invite(s.id, admin, { transporter_ids: [carrier.transporterId] });
  const pq = await AF.providerQuote(s.id, carrier, { airline: 'Camair', currency: 'XAF', rate_per_kg: 1000, transit_days: 2 });
  await AF.approveQuote(s.id, admin, { provider_quote_id: pq.quote_id, selling_price: pq.total + 20000 });
  if (accept) await AF.decideQuote(s.id, customer, { decision: 'accept' });
  return s;
}
async function pay(s, kind = 'base') {
  const inv = await one('SELECT i.id, i.amount FROM af_invoices l JOIN invoices i ON i.id = l.invoice_id WHERE l.shipment_id = :s AND l.kind = :k ORDER BY i.id DESC', { s: s.id, k: kind });
  await sequelize.query('UPDATE invoices SET paid = amount WHERE id = :i', { replacements: { i: inv.id } });
  await AF.syncPayment(s.id);
}
async function docsAndKyc(s) {
  for (const role of ['shipper', 'consignee']) await Ops.reviewKyc(s.id, admin, { role, status: 'verified' });
  for (const d of Ops.requiredDocs(await one('SELECT * FROM af_shipments WHERE id = :i', { i: s.id }), 'carriage')) {
    const u = await Ops.uploadDoc(s.id, customer, { doc_type: d.doc_type }, F);
    await Ops.reviewDoc(s.id, admin, { document_id: u.document_id, decision: 'approve' });
  }
}

test.before(async () => {
  await sequelize.authenticate();
  const cid = await K.insert('customers', { code: `AFC${tag}`, name: 'Air customer', status: 'Active' });
  customer = { role: 'customer', customerId: cid, name: 'Air customer' };
  carrier = await transporter('A'); other = await transporter('B');
  const did = await K.insert('drivers', { code: `AFD${tag}`, name: 'Paul Driver', status: 'Active', transporter_id: carrier.transporterId });
  driverRow = { role: 'driver', driverId: did, name: 'Paul Driver' };
});

test('status table: only section 2.6 moves are legal', () => {
  assert.ok(C.canMove('CUSTOMER_ACCEPTED', 'AWAITING_PAYMENT'));
  assert.ok(!C.canMove('CUSTOMER_ACCEPTED', 'CONFIRMED'));
  assert.ok(!C.canMove('AT_ORIGIN', 'IN_TRANSIT'));
  assert.ok(C.canMove('BOOKED', 'CANCELLED') && !C.canMove('CLOSED', 'CANCELLED'));
});

test('booking validation: Incoterm, special cargo, prohibited goods, airports, chargeable weight, idempotency', async () => {
  await rejects(AF.createBooking(customer, payload({ trade_terms: {} })), /Incoterm/);
  await rejects(AF.createBooking(customer, payload({ special: ['dangerous_goods'] })), /un_number/);
  await rejects(AF.createBooking(customer, payload({ commodity: 'Explosives' })), /prohibited/);
  await rejects(AF.createBooking(customer, payload({ origin_airport: 'XXX' })), /not an enabled airport/);
  const a = await AF.createBooking(customer, payload({ idempotency_key: 'k1' }));
  const b = await AF.createBooking(customer, payload({ idempotency_key: 'k1' }));
  assert.equal(b.id, a.id); assert.equal(b.duplicate, true);
  assert.equal(a.status, 'SUBMITTED'); assert.equal(a.gross_kg, 55); assert.equal(a.chargeable_kg, 55);
});

test('special cargo needs specialist review before sourcing', async () => {
  const s = await AF.createBooking(customer, payload({ special: ['lithium_batteries'], special_details: { battery_type: 'Li-ion', configuration: 'packed' } }));
  await rejects(AF.review(s.id, admin, { decision: 'approve' }), /Specialist/);
  await AF.specialistReview(s.id, admin, { note: 'UN3481 packed with equipment' });
  assert.equal((await AF.review(s.id, admin, { decision: 'approve' })).status, 'SOURCING');
});

test('provider declines after customer acceptance: back to sourcing and no invoice', async () => {
  A = await quoted(payload());
  assert.equal(await status(A.id), 'CUSTOMER_ACCEPTED');
  const r = await AF.confirmAssignment(A.id, carrier, { decision: 'reject', reason: 'No space' });
  assert.equal(r.reassigned, true); assert.equal(r.status, 'SOURCING');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM af_invoices WHERE shipment_id = :s', { s: A.id })).n), 0);
});

test('quote expiry and time-outs', async () => {
  const s = await quoted(domestic(), { accept: false });
  await sequelize.query("UPDATE af_quotes SET valid_until = :d WHERE shipment_id = :s AND side = 'customer'", { replacements: { d: new Date(Date.now() - 1000), s: s.id } });
  await AF.sweep();
  assert.equal(await status(s.id), 'EXPIRED');
});

test('international door-to-door: payment, pickup, adjustment, customs, delivery, settlement, closure', async () => {
  A = await quoted(payload());
  await AF.confirmAssignment(A.id, carrier, { decision: 'accept' });
  assert.equal(await status(A.id), 'AWAITING_PAYMENT');
  await AF.syncPayment(A.id);
  assert.equal(await status(A.id), 'AWAITING_PAYMENT', 'an unpaid invoice never confirms');
  await pay(A);
  assert.equal(await status(A.id), 'CONFIRMED');
  await Ops.airlineBooking(A.id, carrier, { airline: 'Camair', reference: 'BK1', cutoff_at: '2027-02-01T10:00:00Z', legs: [leg(A, 'DLA', 'LBV'), leg(A, 'LBV', 'CDG', 'QC200')] });
  assert.equal(await status(A.id), 'BOOKED');
  await rejects(Ops.airlineBooking(A.id, other, { airline: 'x', reference: 'y', cutoff_at: '2027-02-01' }), /not found/);
  await Ops.waybill(A.id, carrier, { type: 'MAWB', number: '257-12345678' });
  await Ops.waybill(A.id, carrier, { type: 'HAWB', number: `H-${tag}`, master_number: '257-12345678' });

  const task = await Ops.assignDriver(A.id, carrier, { type: 'pickup', driver_id: driverRow.driverId });
  const first = await Ops.driverEvent(task.road_leg_id, driverRow, { action: 'picked_up', pieces: 2, condition: 'good', idempotency_key: 'p1' }, F);
  assert.equal(first.status, 'PICKED_UP');
  assert.equal((await Ops.driverEvent(task.road_leg_id, driverRow, { action: 'picked_up', pieces: 2, idempotency_key: 'p1' }, F)).duplicate, true, 'offline replay is ignored');
  await Ops.terminalReceipt(A.id, carrier, { pieces: 2 }, F);
  assert.equal(await status(A.id), 'AT_ORIGIN');

  const acc = await Ops.acceptance(A.id, carrier, { screening: 'passed', pieces: [{ piece_no: 1, gross_kg: 60 }, { piece_no: 2, gross_kg: 25 }] }, F);
  assert.equal(acc.status, 'AWAITING_ADJUSTMENT'); assert.equal(acc.adjustment.verified_kg, 85);
  await Ops.tradeTerms(A.id, customer, { ior_name: 'Import SARL', ior_registration: 'FR123' });
  await docsAndKyc(A);
  for (const st of ['submitted', 'released']) await Ops.customs(A.id, carrier, { direction: 'export', status: st, release_ref: 'EX-1' }, F);
  assert.equal(await status(A.id), 'AWAITING_ADJUSTMENT');
  await rejects(Ops.tender(A.id, carrier, { accepted: true }, F), /cannot be tendered/);
  await Ops.decideAdjustment(A.id, admin, { decision: 'approve', reason: 'Verified weight' });
  assert.equal(await status(A.id), 'AWAITING_ADJUSTMENT', 'held until the adjustment is paid');
  await pay(A, 'adjustment');
  assert.equal(await status(A.id), 'READY_FOR_CARRIAGE');

  await Ops.tender(A.id, carrier, { accepted: true }, F);
  const legs = await q('SELECT id FROM af_flight_legs WHERE shipment_id = :s AND active = :y ORDER BY seq', { s: A.id, y: true });
  await rejects(Ops.flightEvent(A.id, carrier, { leg_id: legs[1].id, type: 'departed' }, F), /previous leg/);
  await Ops.flightEvent(A.id, carrier, { leg_id: legs[0].id, type: 'departed' }, F);
  assert.equal(await status(A.id), 'IN_TRANSIT');
  await Ops.flightEvent(A.id, carrier, { leg_id: legs[0].id, type: 'arrived' }, F);
  await Ops.flightEvent(A.id, carrier, { leg_id: legs[1].id, type: 'delayed', reason: 'Weather' });
  await Ops.flightEvent(A.id, carrier, { leg_id: legs[1].id, type: 'departed' }, F);
  await Ops.flightEvent(A.id, carrier, { leg_id: legs[1].id, type: 'arrived' }, F);
  assert.equal(await status(A.id), 'ARRIVED');

  await Ops.customs(A.id, carrier, { direction: 'import', status: 'payment_pending' });
  await rejects(Ops.release(A.id, carrier, {}, F), /not released/);
  await Ops.customs(A.id, carrier, { direction: 'import', status: 'released', release_ref: 'IM-1' }, F);
  await Ops.release(A.id, carrier, {}, F);
  assert.equal(await status(A.id), 'RELEASED');

  const d = await Ops.assignDriver(A.id, carrier, { type: 'delivery', driver_id: driverRow.driverId });
  await Ops.driverEvent(d.road_leg_id, driverRow, { action: 'collected', pieces: 2 }, F);
  await Ops.driverEvent(d.road_leg_id, driverRow, { action: 'failed', reason: 'Receiver unavailable' }, F);
  assert.equal(await status(A.id), 'RELEASED');
  const d2 = await Ops.assignDriver(A.id, carrier, { type: 'delivery', driver_id: driverRow.driverId });
  await Ops.driverEvent(d2.road_leg_id, driverRow, { action: 'collected', pieces: 2 }, F);
  await Ops.driverEvent(d2.road_leg_id, driverRow, { action: 'delivered', receiver_name: 'Marie Ndi', pieces: 1 }, F);
  assert.equal(await status(A.id), 'PARTIALLY_DELIVERED');
  await Ops.driverEvent(d2.road_leg_id, driverRow, { action: 'delivered', receiver_name: 'Marie Ndi' }, F);
  assert.equal(await status(A.id), 'DELIVERED');

  await rejects(Ctl.close(A.id, admin), /Cannot close/);
  const ch = await Ctl.requestCharge(A.id, carrier, { kind: 'storage', amount: 5000, reason: '2 days' }, F);
  await Ctl.decideCharge(A.id, admin, { charge_id: ch.charge_id, decision: 'approve', customer_amount: 6000, reason: 'Agreed' });
  await pay(A, 'extra');
  const claim = await Ctl.openClaim(A.id, customer, { type: 'damage', description: 'Dented carton' });
  await Ctl.decideClaim(A.id, admin, { claim_id: claim.claim_id, decision: 'reject', resolution: 'Packaging fault' });
  for (const e of await q("SELECT id FROM af_exceptions WHERE shipment_id = :s AND status = 'open'", { s: A.id })) await Ctl.updateException(A.id, admin, { exception_id: e.id, action: 'resolve', resolution: 'Handled' });
  assert.equal((await Ctl.transporterInvoice(A.id, carrier, { invoice_ref: 'PI-1', amount: 1 })).variance < 0, true);
  const paid = await Ctl.settle(A.id, admin, { payment_ref: 'BANK-1' });
  assert.ok(paid.paid > 0);
  await rejects(Ctl.settle(A.id, admin, { payment_ref: 'BANK-2' }), /Nothing is payable/);
  assert.equal((await Ctl.close(A.id, admin)).status, 'CLOSED');
});

test('domestic airport-to-airport: no customs, screening required, authorised collection only', async () => {
  B = await quoted(domestic());
  await AF.confirmAssignment(B.id, carrier, { decision: 'accept' });
  await AF.approveCredit(B.id, admin, { reason: 'Corporate credit account' });
  assert.equal(await status(B.id), 'CONFIRMED');
  await Ops.airlineBooking(B.id, carrier, { airline: 'Camair', reference: 'BK2', cutoff_at: '2027-02-01', legs: [leg(B, 'DLA', 'NSI')] });
  await rejects(Ops.assignDriver(B.id, carrier, { type: 'pickup', driver_id: driverRow.driverId }), /no road pickup/);
  await rejects(Ops.customs(B.id, carrier, { direction: 'export', status: 'open' }), /no customs/);
  await Ops.terminalReceipt(B.id, carrier, { pieces: 2 }, F);
  await docsAndKyc(B);
  assert.equal(await status(B.id), 'AT_ORIGIN', 'screening still missing');
  await Ops.acceptance(B.id, carrier, { screening: 'passed' }, F);
  assert.equal(await status(B.id), 'READY_FOR_CARRIAGE');
  await Ops.tender(B.id, carrier, { accepted: false, reason: 'Label missing' }, F);
  const ex = await one("SELECT id FROM af_exceptions WHERE shipment_id = :s AND category = 'airline_rejection'", { s: B.id });
  const l = await one('SELECT id FROM af_flight_legs WHERE shipment_id = :s', { s: B.id });
  await Ops.tender(B.id, carrier, { accepted: true }, F);
  await rejects(Ops.flightEvent(B.id, carrier, { leg_id: l.id, type: 'departed' }, F), /on hold/);
  await Ctl.updateException(B.id, admin, { exception_id: ex.id, action: 'resolve', resolution: 'Relabelled' });
  await Ops.flightEvent(B.id, carrier, { leg_id: l.id, type: 'departed' }, F);
  await Ops.flightEvent(B.id, carrier, { leg_id: l.id, type: 'arrived' }, F);
  await Ops.release(B.id, carrier, {}, F);
  assert.equal(await status(B.id), 'AWAITING_COLLECTION');
  const bad = await Ops.collection(B.id, carrier, { receiver_name: 'Someone Else', id_type: 'passport', id_number: 'Z9' }, F);
  assert.equal(bad.refused, true); assert.equal(bad.status, 'AWAITING_COLLECTION');
  await Ops.collection(B.id, carrier, { receiver_name: 'Marie Ndi', id_type: 'passport', id_number: 'P123' }, F);
  assert.equal(await status(B.id), 'DELIVERED');
});

test('missing KYC blocks readiness; waiver is audited; split; cancellation fee and refund', async () => {
  const s = await quoted(payload({ scope: 'airport_to_door', pickup_address: undefined }));
  await AF.confirmAssignment(s.id, carrier, { decision: 'accept' });
  await pay(s);
  await Ops.airlineBooking(s.id, carrier, { airline: 'Camair', reference: 'BK3', cutoff_at: '2027-02-01', legs: [leg(s, 'DLA', 'CDG')] });
  await Ops.terminalReceipt(s.id, carrier, { pieces: 2 }, F);
  await Ops.acceptance(s.id, carrier, { screening: 'passed' }, F);
  const view = await Ctl.detail(s.id, admin);
  assert.ok(view.missing_for_carriage.includes('shipper KYC') && view.missing_for_carriage.includes('export customs clearance'));
  await Ops.waiveDoc(s.id, admin, { doc_type: 'packing_list', reason: 'Listed on invoice', authority: 'Customs circular 4', evidence: 'ref-4' });
  assert.ok((await Ctl.detail(s.id, admin)).audit.some((a) => a.action === 'document_waived'));
  const child = await Ctl.split(s.id, admin, { piece_nos: [2], reason: 'Offload' });
  assert.equal((await Ctl.detail(child.child_id, admin)).pieces.length, 1);
  const c = await AF.cancel(s.id, admin, { reason: 'Customer request' });
  assert.ok(c.fee > 0 && c.refund > 0);
  const r = await one("SELECT id FROM af_refunds WHERE shipment_id = :s AND status = 'requested'", { s: s.id });
  await AF.refund(s.id, admin, { action: 'approve', refund_id: r.id });
  await AF.refund(s.id, admin, { action: 'paid', refund_id: r.id, reference: 'RF1' });
  await rejects(AF.refund(s.id, admin, { action: 'paid', refund_id: r.id, reference: 'RF1' }), /Refund is paid/);
});

test('override needs a reason and is audited; rules are versioned and snapshotted', async () => {
  const s = await AF.createBooking(customer, domestic());
  await rejects(Ctl.override(s.id, admin, { status: 'CONFIRMED' }), /reason/);
  await Ctl.override(s.id, admin, { status: 'CONFIRMED', reason: 'Migrated booking' });
  const audit = (await Ctl.detail(s.id, admin)).audit.find((a) => a.action === 'override_status');
  assert.equal(audit.old_value, 'SUBMITTED'); assert.equal(audit.new_value, 'CONFIRMED');
  await rejects(Ctl.publishRules(admin, { rules: { nope: 1 }, note: 'x' }), /Unknown rule/);
  const v = await Ctl.publishRules(admin, { rules: { minimum_chargeable_kg: 100 }, note: 'Raise minimum' });
  const n = await AF.createBooking(customer, domestic());
  assert.equal(n.chargeable_kg, 100);
  assert.equal((await Ctl.detail(s.id, admin)).rules_version, v.version - 1);
});

test('views hide what each actor must not see', async () => {
  const c = await Ctl.detail(A.id, customer);
  assert.ok(c.quotes.every((x) => x.payout === undefined && x.side === 'customer'));
  assert.ok(!c.audit && !c.settlement && !c.airline_bookings);
  const t = await Ctl.detail(A.id, carrier);
  assert.ok(!t.invoices && !t.quotes && t.agreed_payout);
  await rejects(Ctl.detail(A.id, other), /not found/);
  await rejects(Ctl.detail(A.id, { role: 'customer', customerId: customer.customerId + 999 }), /not found/);
  assert.ok((await Ctl.dashboard()).queues.length === Object.keys(C.QUEUES).length);
});

test('HTTP: customer, transporter, driver and admin routes are wired and protected', async (t) => {
  const server = app.listen(0); await new Promise((r) => server.once('listening', r)); t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { token, method = 'GET', body } = {}) => {
    const r = await fetch(base + path, { method, redirect: 'manual', headers: { accept: 'application/json', 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) });
    return { s: r.status, j: await r.json().catch(() => ({})) };
  };
  assert.equal((await call('/api/v1/customer/air-freight/shipments')).s, 401);
  assert.equal((await call('/api/v1/partner/air-freight/shipments')).s, 401);
  assert.equal((await call('/api/v1/driver/air-freight/tasks')).s, 401);
  assert.ok([401, 302, 419].includes((await call('/admin/api/air-freight/shipments')).s));

  const account = await User.create({ name: 'Air App User', email: `air${tag}@example.com`, role: 'individual', account_type: 'individual', is_active: true, password: await User.hashPassword('Pass@12345') });
  const token = T.signAccess(account);
  const made = await call('/api/v1/customer/air-freight/shipments', { token, method: 'POST', body: domestic() });
  assert.equal(made.s, 201, JSON.stringify(made.j));
  assert.equal((await call(`/api/v1/customer/air-freight/shipments/${made.j.data.id}`, { token })).s, 200);
  assert.equal((await call(`/api/v1/customer/air-freight/shipments/${A.id}`, { token })).s, 404);
  assert.equal((await call(`/api/v1/customer/air-freight/shipments/${A.id}/confirm-delivery`, { token, method: 'POST', body: {} })).s, 404);

  const carrierUser = await User.create({ name: 'Air Carrier User', email: `airc${tag}@example.com`, role: 'transporter', account_type: 'transporter', is_active: true, phone_verified_at: new Date(), password: await User.hashPassword('Pass@12345') });
  await sequelize.query("UPDATE transporters SET user_id = :u, kyc_status = 'Approved', onboarding_status = 'Approved' WHERE id = :i", { replacements: { u: carrierUser.id, i: carrier.transporterId } });
  const mine = await call('/api/v1/partner/air-freight/shipments', { token: T.signAccess(carrierUser) });
  assert.equal(mine.s, 200, JSON.stringify(mine.j)); assert.ok(mine.j.data.total > 0);
  const driverUser = await User.create({ name: 'Air Driver User', email: `aird${tag}@example.com`, role: 'driver', account_type: 'driver', is_active: true, password: await User.hashPassword('Pass@12345') });
  await sequelize.query('UPDATE drivers SET user_id = :u WHERE id = :i', { replacements: { u: driverUser.id, i: driverRow.driverId } });
  assert.equal((await call('/api/v1/driver/air-freight/tasks', { token: T.signAccess(driverUser) })).s, 200);
});

test('change request re-sources before payment; a real recorded payment confirms; pay-by-booking cannot jump the gate', async () => {
  const s = await quoted(domestic());
  const r = await AF.changeRequest(s.id, customer, { reason: 'Extra carton', changes: { pieces: [{ length_cm: 100, width_cm: 100, height_cm: 100, gross_kg: 90 }] } });
  assert.equal(r.status, 'SOURCING'); assert.equal(r.chargeable_kg, 167);
  const pq = await AF.providerQuote(s.id, carrier, { airline: 'Camair', currency: 'XAF', rate_per_kg: 1000, transit_days: 2 });
  await AF.approveQuote(s.id, admin, { provider_quote_id: pq.quote_id, selling_price: 200000 });
  await AF.decideQuote(s.id, customer, { decision: 'accept' });
  const c = await AF.confirmAssignment(s.id, carrier, { decision: 'accept' });
  const inv = await one('SELECT amount, currency FROM invoices WHERE id = :i', { i: c.invoice_id });
  const Inv = require('../../src/finance/Invoices');
  const staff = await User.findOne({ where: { email: 'admin@ashialogistics.com' } });
  await Inv.recordPayment(c.invoice_id, { amount: Number(inv.amount), method: 'Bank Transfer' }, staff);
  for (let i = 0; i < 20 && await status(s.id) !== 'CONFIRMED'; i++) await new Promise((res) => setTimeout(res, 100));
  assert.equal(await status(s.id), 'CONFIRMED');
});

test('authorised collector comes from the customer; overdue reminders are raised once', async () => {
  const s = await quoted(domestic());
  await AF.confirmAssignment(s.id, carrier, { decision: 'accept' }); await pay(s);
  await AF.authoriseCollector(s.id, customer, { name: 'Ali Bello', id_number: 'ID9' });
  await Ops.airlineBooking(s.id, carrier, { airline: 'Camair', reference: 'BK9', cutoff_at: '2027-02-01', legs: [leg(s, 'DLA', 'NSI')] });
  await Ops.terminalReceipt(s.id, carrier, { pieces: 2 }, F); await docsAndKyc(s);
  await Ops.acceptance(s.id, carrier, { screening: 'passed' }, F); await Ops.tender(s.id, carrier, { accepted: true }, F);
  const l = await one('SELECT id FROM af_flight_legs WHERE shipment_id = :s', { s: s.id });
  await Ops.flightEvent(s.id, carrier, { leg_id: l.id, type: 'departed' }, F); await Ops.flightEvent(s.id, carrier, { leg_id: l.id, type: 'arrived' }, F);
  await Ops.release(s.id, carrier, {}, F);
  await sequelize.query('UPDATE af_shipments SET released_at = :d WHERE id = :i', { replacements: { d: new Date(Date.now() - 72 * 3600e3), i: s.id } });
  await AF.sweep(); await AF.sweep();
  assert.equal(Number((await one("SELECT COUNT(*) n FROM af_exceptions WHERE shipment_id = :s AND category = 'collection_overdue'", { s: s.id })).n), 1);
  await Ops.collection(s.id, carrier, { receiver_name: 'Ali Bello', id_type: 'national_id', id_number: 'ID9' }, F);
  assert.equal(await status(s.id), 'DELIVERED');
});

test('configured rules: auto-approval, airports, eligibility, airlines, tax, auto-adjustment, notification override', async () => {
  const publish = (rules) => Ctl.publishRules(admin, { rules, note: 'test' });
  await publish({ minimum_chargeable_kg: 45, auto_approve_sourcing: true, adjustment_auto_approve_max: 1000000, tax_rates: [{ country: 'CM', pct: 10 }],
    airlines: [{ name: 'Camair', volumetric_divisor: 5000 }], airports: [{ code: 'DLA', max_piece_kg: 200, cutoff_hours: 4 }],
    provider_eligibility: [{ transporter_id: other.transporterId, insurance_expiry: '2000-01-01' }], notification_overrides: [{ title: 'Payment is now open', new_title: 'Pay now' }] });
  await rejects(AF.createBooking(customer, domestic({ pieces: [{ length_cm: 10, width_cm: 10, height_cm: 10, gross_kg: 500 }] })), /cannot handle pieces/);
  const s = await AF.createBooking(customer, domestic({ insurance: { policy: 'INS-1' } }));
  assert.equal(s.status, 'SOURCING');
  await rejects(AF.invite(s.id, admin, { transporter_ids: [other.transporterId] }), /insurance expired/);
  await AF.invite(s.id, admin, { transporter_ids: [carrier.transporterId] });
  await rejects(AF.providerQuote(s.id, carrier, { airline: 'Nobody Air', currency: 'XAF', rate_per_kg: 1000, transit_days: 1 }), /not enabled/);
  const pq = await AF.providerQuote(s.id, carrier, { airline: 'Camair', currency: 'XAF', rate_per_kg: 1000, transit_days: 1 });
  assert.equal(pq.total, 55000);
  await AF.approveQuote(s.id, admin, { provider_quote_id: pq.quote_id, selling_price: 100000 });
  await AF.decideQuote(s.id, customer, { decision: 'accept' });
  const c = await AF.confirmAssignment(s.id, carrier, { decision: 'accept' });
  const inv = await one('SELECT amount, subtotal, tax_total FROM invoices WHERE id = :i', { i: c.invoice_id });
  assert.deepEqual([Number(inv.amount), Number(inv.subtotal), Number(inv.tax_total)], [110000, 100000, 10000]);
  assert.ok(await one("SELECT id FROM notifications WHERE customer_id = :c AND title = 'Pay now'", { c: customer.customerId }));
  await pay(s);
  await rejects(Ops.airlineBooking(s.id, carrier, { airline: 'Camair', reference: 'R', cutoff_at: '2027-02-01T10:00:00Z', handover_by: '2027-02-01T09:00:00Z' }), /at least 4 hours/);
  await Ops.airlineBooking(s.id, carrier, { airline: 'Camair', reference: 'R', cutoff_at: '2027-02-01T10:00:00Z', legs: [leg(s, 'DLA', 'NSI')] });
  await Ops.terminalReceipt(s.id, carrier, { pieces: 2 }, F);
  const acc = await Ops.acceptance(s.id, carrier, { screening: 'passed', pieces: [{ piece_no: 1, gross_kg: 90 }] }, F);
  assert.equal(acc.adjustment.auto_approved, true); assert.equal(await status(s.id), 'AWAITING_ADJUSTMENT');
  await publish({ auto_approve_sourcing: false, adjustment_auto_approve_max: 0, tax_rates: [], airlines: [], airports: [], provider_eligibility: [], notification_overrides: [] });
});

test('transporter sees no identity files; credit limit; wallet refund and payout', async () => {
  const W = require('../../src/services/Wallets');
  await Ops.uploadDoc(B.id, customer, { doc_type: 'kyc_passport' }, F);
  assert.ok((await Ctl.detail(B.id, admin)).documents.some((d) => d.doc_type === 'kyc_passport'));
  assert.ok(!(await Ctl.detail(B.id, carrier)).documents.some((d) => d.doc_type === 'kyc_passport'));

  await W.get('partner', carrier.transporterId);
  const paid = await Ctl.settle(B.id, admin, { method: 'wallet' });
  assert.equal(Number((await W.get('partner', carrier.transporterId)).balance), paid.paid);

  const r = await AF.refund(B.id, admin, { action: 'request', amount: 100, reason: 'Goodwill' }).catch((e) => e);
  if (r.refund_id) {
    await AF.refund(B.id, admin, { action: 'approve', refund_id: r.refund_id });
    await AF.refund(B.id, admin, { action: 'paid', refund_id: r.refund_id, method: 'wallet' });
    assert.equal(Number((await W.get('customer', customer.customerId)).balance), 100);
  } else {
    // B was confirmed on credit, so nothing was paid and nothing can be refunded
    assert.match(r.message, /exceeds the verified amount/);
  }

  const s = await quoted(domestic());
  await AF.confirmAssignment(s.id, carrier, { decision: 'accept' });
  await K.insert('business_profiles', { customer_id: customer.customerId, category: 'Corporate', business_name: 'Air Co', credit_limit: 1, credit_period_days: 30 });
  await rejects(AF.approveCredit(s.id, admin, { reason: 'x' }), /Credit limit exceeded/);
});

test('wallet refund of a verified payment', async () => {
  const W = require('../../src/services/Wallets');
  const before = Number((await W.get('customer', customer.customerId)).balance);
  const s = await quoted(domestic());
  await AF.confirmAssignment(s.id, carrier, { decision: 'accept' }); await pay(s);
  const r = await AF.refund(s.id, admin, { action: 'request', amount: 100, reason: 'Goodwill' });
  await AF.refund(s.id, admin, { action: 'approve', refund_id: r.refund_id });
  await AF.refund(s.id, admin, { action: 'paid', refund_id: r.refund_id, method: 'wallet' });
  assert.equal(Number((await W.get('customer', customer.customerId)).balance), before + 100);
});
