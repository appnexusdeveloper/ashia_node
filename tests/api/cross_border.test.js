'use strict';
// Cross-border road freight (SRS v2.0): corridor control, booking validation, state machine + stage gates, quotes/FX, charges, settlement gate, assignment compliance.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const { sequelize } = require('../../src/models');
const X = require('../../src/services/CrossBorder');
const O = require('../../src/services/CrossBorderOps');
const QT = require('../../src/services/CrossBorderQuotes');
const CH = require('../../src/services/CrossBorderCharges');
const ST = require('../../src/services/CrossBorderSettlement');
const PR = require('../../src/services/CrossBorderProvider');
const DC = require('../../src/services/CrossBorderDocs');
const EX = require('../../src/services/CrossBorderExceptions');
const MS = require('../../src/services/CrossBorderMaster');
const FL = require('../../src/services/CrossBorderFlow');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const tag = Date.now().toString(36).toUpperCase();
const rejects = async (p, re) => assert.rejects(p, (e) => (re ? re.test(e.message) : true));
let customerId; let bookingId; let shipmentId; let corridorId;

test('setup: customer, cross-border booking and shipment', async () => {
  [{ id: corridorId }] = await q("SELECT id FROM xb_corridors WHERE code = 'TD-CM-N'");
  await run("INSERT INTO customers (code, name, status, created_at, updated_at) VALUES (:c,:n,'Active',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)", { c: 'XB' + tag, n: 'XB Test ' + tag }).catch(async () => {});
  customerId = (await q('SELECT id FROM customers ORDER BY id DESC LIMIT 1'))[0].id;
  await run("INSERT INTO bookings (number, customer_id, service, origin, destination, pickup_date, amount, status, corridor_id, incoterm, cargo_description, created_at, updated_at) VALUES (:n,:c,'international','N''Djamena','Douala','2027-01-10',0,'Pending',:k,'DAP','general goods',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)", { n: 'XB-' + tag, c: customerId, k: corridorId });
  bookingId = (await q('SELECT id FROM bookings WHERE number = :n', { n: 'XB-' + tag }))[0].id;
  await run("INSERT INTO shipments (number, booking_id, customer_id, service, origin, destination, status, created_at, updated_at) VALUES (:n,:b,:c,'international','N''Djamena','Douala','Pending',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)", { n: 'XS-' + tag, b: bookingId, c: customerId });
  shipmentId = (await q('SELECT id FROM shipments WHERE number = :n', { n: 'XS-' + tag }))[0].id;
});

test('pilot master data is seeded and no hard-coded country rules', async () => {
  const c = await X.corridors({ status: 'active' }); assert.ok(c.find((r) => r.code === 'TD-CM-N'));
  assert.ok(c[0].border_posts.length >= 1);
  assert.ok((await X.documentRequirements({ corridor: corridorId })).length >= 6);
  const meta = MS.meta(); assert.ok(meta.find((m) => m.entity === 'corridors'));
});

test('master CRUD validates and enforces unique codes', async () => {
  const row = await MS.save('brokers', null, { name: 'Broker ' + tag, country: 'cm', fee: '150.50', currency: 'xaf' });
  assert.equal(row.country, 'CM'); assert.equal(row.currency, 'XAF');
  await rejects(MS.save('brokers', null, { name: 'x' }), /country is required/);
  await rejects(MS.save('corridors', null, { code: 'ZZ' + tag, name: 'Bad', origin_country: 'TD', destination_country: 'TD' }), /two different countries/);
  await MS.remove('brokers', row.id);
});

test('validateBooking: suspended corridor, prohibited cargo, licence, missing documents', async () => {
  const ok = await X.validateBooking({ corridor_id: corridorId, incoterm: 'DAP', commodity: 'maize flour', documents: ['COMMERCIAL_INVOICE'] }); assert.equal(ok.ok, true);
  const bad = await X.validateBooking({ corridor_id: corridorId, commodity: 'weapons', documents: [] }); assert.ok(bad.errors.some((e) => e.code === 'PROHIBITED_CARGO')); assert.ok(bad.errors.some((e) => e.code === 'DOCUMENT_MISSING'));
  assert.ok((await X.validateBooking({ corridor_id: corridorId, commodity: 'pharmaceuticals', documents: ['COMMERCIAL_INVOICE'] })).errors.some((e) => e.code === 'LICENCE_REQUIRED'));
  await rejects(X.setStatus('corridor', corridorId, 'suspended', ''), /reason/);
  const r = await X.setStatus('corridor', corridorId, 'suspended', 'Border closed for repairs'); assert.ok(r.flagged_bookings >= 1);
  assert.ok((await X.validateBooking({ corridor_id: corridorId, documents: ['COMMERCIAL_INVOICE'] })).errors.some((e) => e.code === 'CORRIDOR_SUSPENDED'));
  assert.ok((await q('SELECT xb_review_flag FROM bookings WHERE id = :b', { b: bookingId }))[0].xb_review_flag);
  await X.setStatus('corridor', corridorId, 'active', 'Border reopened');
});

test('event state machine, idempotency and stage gates', async () => {
  await O.addLeg(shipmentId, { leg_type: 'origin_road', from_location: "N'Djamena", to_location: 'Kousseri' });
  const ev = (type, extra = {}) => O.recordEvent(shipmentId, { type, idempotency_key: `${tag}-${type}-${extra.n || 0}`, event_time: new Date().toISOString(), ...extra }, 'admin');
  await rejects(O.recordEvent(shipmentId, { type: 'INSPECTION_PASSED', idempotency_key: 'ck-' + tag, evidence: {} }, 'admin'), /checklist|order/);
  await require('../../src/services/CrossBorderExtra').saveChecklist(shipmentId, ['tyres', 'brakes', 'lights', 'seals', 'documents', 'fire_extinguisher'].map((item) => ({ item, photo_ref: item + '.jpg' })));
  for (const t of ['VEHICLE_ASSIGNED', 'DRIVER_ASSIGNED', 'INSPECTION_PASSED', 'ARRIVED_PICKUP']) await ev(t);
  await rejects(ev('PICKED_UP'), /out of order/);                         // LOADING_STARTED skipped
  assert.ok((await O.rejected(shipmentId)).length >= 1);
  await rejects(ev('LOADING_STARTED'), /approved before loading|cargo check/);   // docs not approved yet
  const dup = await O.recordEvent(shipmentId, { type: 'DRIVER_ASSIGNED', idempotency_key: `${tag}-DRIVER_ASSIGNED-0` }); assert.equal(dup.duplicate, true);
  // approve docs + cargo check, then loading is allowed
  for (const code of ['PACKING_LIST', 'COMMERCIAL_INVOICE']) { await DC.upload(bookingId, { doc_code: code, file_ref: `f-${code}.pdf` }); const d = (await q('SELECT id FROM xb_booking_documents WHERE booking_id = :b AND doc_code = :c ORDER BY version DESC LIMIT 1', { b: bookingId, c: code }))[0]; await DC.reviewDoc(d.id, { decision: 'approve' }, null); }
  assert.equal((await DC.cargoCheck(bookingId, null)).result, 'pass');
  await ev('LOADING_STARTED'); await ev('PICKED_UP'); await ev('IN_TRANSIT_ORIGIN');
  const bp = (await q("SELECT id FROM xb_border_posts WHERE code = 'NDJ-KOU'"))[0].id;
  await ev('BORDER_ARRIVED_EXPORT', { border_post_id: bp }); await ev('EXPORT_DOCS_SUBMITTED', { border_post_id: bp });
  await rejects(ev('EXPORT_CLEARED', { border_post_id: bp }), /receipt/);
  await ev('EXPORT_CLEARED', { border_post_id: bp, evidence: { receipt: 'r1' } });
  await rejects(ev('BORDER_DEPARTED_EXPORT', { border_post_id: bp }), /Export declaration/);                // gate
  const f = (await O.saveFiling(shipmentId, { type: 'export' }))[0]; await rejects(O.saveFiling(shipmentId, { status: 'rejected' }, null, f.id), /reason/);
  await O.saveFiling(shipmentId, { status: 'approved' }, null, f.id);
  await rejects(ev('BORDER_DEPARTED_EXPORT', { border_post_id: bp }), /seal/);
  await ev('SEAL_CHECK', { evidence: { photo: 'seal.jpg' } });
  await ev('BORDER_DEPARTED_EXPORT', { border_post_id: bp });
  assert.ok((await O.borderBoard()).every((r) => String(r.shipment_id) !== String(shipmentId)));          // left the border
});

test('quote: exact decimals, margin threshold, versions, customer view hides cost', async () => {
  const body = { customer_currency: 'XAF', items: [{ side: 'customer', kind: 'freight', amount: '1000000.00', currency: 'XAF' }, { side: 'provider', kind: 'freight', amount: '600000.00', currency: 'XAF' }] };
  await run("UPDATE currencies SET rate_to_usd = rate_to_usd WHERE code = 'XAF'");
  const v1 = await QT.create(bookingId, body, null); assert.equal(v1.version, 1); assert.ok(Number(v1.margin_base) > 0 && Math.abs(Number(v1.margin_pct) - 40) < 0.05);   // margin is stated in the base currency
  await rejects(QT.create(bookingId, { ...body, items: [body.items[0], { side: 'provider', amount: '990000.00', currency: 'XAF' }] }, null), /below the/);
  await QT.send(bookingId, 1); const cv = await QT.customerView(bookingId); assert.ok(cv.current); assert.equal(JSON.stringify(cv).includes('provider'), false); assert.equal(JSON.stringify(cv).includes('margin'), false);
  const key = 'acc-' + tag; assert.equal((await QT.accept(bookingId, key)).duplicate, false); assert.equal((await QT.accept(bookingId, key)).duplicate, true);
  await rejects(QT.create(bookingId, body, null), /change order/);
});

test('extra charges: evidence, admin decision, customer decision; duties pass-through', async () => {
  await rejects(CH.request(shipmentId, { type: 'fine', amount: '10', currency: 'XAF', reason: 'fine', idempotency_key: 'x1-' + tag }), /Evidence/);
  const c = await CH.request(shipmentId, { type: 'fine', amount: '25000', currency: 'XAF', reason: 'Overweight fine', evidence: { receipt: 'r.jpg' }, idempotency_key: 'x2-' + tag });
  assert.equal((await CH.request(shipmentId, { type: 'fine', amount: '25000', currency: 'XAF', reason: 'Overweight fine', evidence: { receipt: 'r.jpg' }, idempotency_key: 'x2-' + tag })).id, c.id);
  await rejects(CH.decide(c.id, { decision: 'approve', bearer: 'customer' }, null), /reason/);
  const d = await CH.decide(c.id, { decision: 'approve', bearer: 'customer', reason: 'Customer cargo overweight' }, null); assert.equal(d.status, 'awaiting_customer');
  assert.equal((await CH.customerList(bookingId)).length >= 1, true);
  assert.equal((await CH.customerDecide(c.id, bookingId, { decision: 'approve', idempotency_key: 'cd-' + tag })).status, 'approved');
  const p = await CH.recordPassThrough(shipmentId, { kind: 'duty', amount: '120000', currency: 'XAF', holds_delivery: true, reference: 'ASM-1' }, null); assert.ok(p.length >= 1);
  await rejects(O.recordEvent(shipmentId, { type: 'DELIVERED', idempotency_key: 'dl-' + tag, admin_override: false }), /./);   // blocked (order/gates)
});

test('settlement: payout held until POD, invoice, customs and claims pass; FX entries append-only', async () => {
  const leg = (await O.legs(shipmentId))[0]; await run("UPDATE xb_shipment_legs SET payout_amount = '400000.00', payout_currency = 'XAF', transporter_id = 1 WHERE id = :i", { i: leg.id });
  const p = await ST.createPayable(leg.id); assert.equal(p.status, 'held');
  const b = await ST.blockers(leg.id); assert.ok(b.some((x) => /Proof of delivery/.test(x))); assert.ok(b.some((x) => /invoice/i.test(x)));
  await rejects(ST.release(leg.id, null), /held/);
  await rejects(ST.reverseFx(999999, 'x y z', null), /not found/);
});

test('provider compliance blocks expired permits at assignment; offers need corridor approval', async () => {
  const tid = 987000 + (Date.now() % 1000);
  const c = (await X.corridors({}))[0]; const corridor = (await q('SELECT * FROM xb_corridors WHERE id = :i', { i: corridorId }))[0];
  assert.ok((await PR.providerBlockers(tid, corridor, '2027-06-01')).length >= 1);   // not approved, no insurance
  await run("INSERT INTO xb_provider_corridors (transporter_id, corridor_id, status, created_at, updated_at) VALUES (:t,:c,'approved',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)", { t: tid, c: corridorId });
  const ins = (await q("SELECT id FROM xb_permit_types WHERE code = 'CB_INSURANCE'"))[0].id;
  await run("INSERT INTO xb_provider_permits (transporter_id, permit_type_id, number, expires_on, created_at, updated_at) VALUES (:t,:p,'INS-1','2027-01-02',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)", { t: tid, p: ins });
  assert.ok((await PR.providerBlockers(tid, corridor, '2027-06-01')).some((x) => /expires before/.test(x)));   // insurance ends before the leg
  assert.equal((await PR.providerBlockers(tid, corridor, '2027-01-01')).length, 0);
  assert.ok(c);
});

test('exceptions need a reason; ETA is computed; partial delivery needs evidence and opens a claim; cancellation recorded', async () => {
  await rejects(EX.adminAction(shipmentId, { kind: 'pause_legs' }, null), /reason/);
  await EX.adminAction(shipmentId, { kind: 'pause_legs', reason: 'Border closed' }, null); assert.ok((await EX.exceptions(shipmentId)).length >= 1);
  assert.ok((await EX.recomputeEta(shipmentId)).eta_min);
  await rejects(EX.recordDelivery(shipmentId, [{ ordered_qty: 10, delivered_qty: 8 }], null), /evidence/);
  const r = await EX.recordDelivery(shipmentId, [{ consignee: 'A', ordered_qty: 10, delivered_qty: 8, evidence: ['p.jpg'] }], null); assert.equal(r.fully_delivered, false);
  assert.ok(Number(await EX.deliveryOutstanding(shipmentId)) >= 2);
  const c = await EX.cancel(bookingId, { reason: 'Customer request', currency: 'XAF', fee: '50000', return_cost: '20000.50', refund: '100000' }, null); assert.equal(c.after_departure === true || c.after_departure === 1, true);
  const t = await EX.tick(); assert.ok('etas' in t);
});

test('workflow wiring: driver cannot set clearances, roles, encryption, signed URLs, invoices', async () => {
  await rejects(O.recordEvent(shipmentId, { type: 'EXPORT_CLEARED', idempotency_key: 'drv-' + tag, evidence: { receipt: 'x' } }, 'driver'), /Documentation officer/);
  assert.equal(FL.hasPerm({ role: 'customs_documentation_officer' }, 'customs'), true);
  assert.equal(FL.hasPerm({ role: 'dispatcher' }, 'customs'), false);
  assert.equal(FL.hasPerm({ role: 'finance_manager' }, 'finance'), true);
  assert.equal(FL.hasPerm({ role: 'operations_manager' }, 'admin'), true);
  const enc = FL.encrypt('P1234567'); assert.ok(enc.startsWith('enc:')); assert.equal(FL.decrypt(enc), 'P1234567'); assert.equal(FL.mask(enc), '*****567');
  const url = FL.signUrl(42, 60); assert.match(url, /exp=\d+&sig=[0-9a-f]{64}/);
  const plan = await FL.buildPlan(shipmentId); assert.ok(plan === null || plan.skipped || plan.legs >= 3);
  const inv = await FL.raiseInvoice(bookingId, 'extra', '1000.00', 'XAF', 777001); assert.ok(inv && inv.number);
  assert.equal(await FL.raiseInvoice(bookingId, 'extra', '1000.00', 'XAF', 777001), null);   // idempotent per ref
  const note = await FL.consignmentNote(shipmentId); assert.match(note.html, /Consignment Note/);
  await rejects(O.recordEvent(shipmentId, { type: 'DELIVERED', idempotency_key: 'dv-' + tag, evidence: {} }, 'admin'), /consignee identity/);
});

test('configurable milestone evidence and customer quote questions/rejection', async () => {
  await run("INSERT INTO xb_milestone_evidence (milestone, evidence, active, created_at, updated_at) VALUES ('LOADING_COMPLETED','photo',:t,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)", { t: true });
  assert.equal(await O.evidenceFor('LOADING_COMPLETED'), 'photo');
  assert.equal(await O.evidenceFor('FEE_PAID'), 'receipt');
  await run("DELETE FROM xb_milestone_evidence WHERE milestone = 'LOADING_COMPLETED'");
  await rejects(QT.ask(bookingId, '  '), /question/);
  await QT.ask(bookingId, 'Is the duty included?');
  const [qq] = await QT.questions(bookingId); assert.equal(qq.status, 'open');
  await QT.answer(qq.id, 'Duties are excluded.', 'admin'); assert.equal((await QT.questions(bookingId))[0].status, 'answered');
  await rejects(QT.reject(bookingId + 99999, 'no'), /no open quote/);
});

test('extras: review queue, alerts, positions, incident, leg closure, tax ID encryption', async () => {
  const E = require('../../src/services/CrossBorderExtra');
  assert.ok(Array.isArray(await E.reviewQueue())); assert.ok(Array.isArray(await E.alerts()));
  await rejects(E.recordPosition(shipmentId, { lat: 'x', lng: 1 }), /lat/);
  assert.equal((await E.recordPosition(shipmentId, { lat: 4.05, lng: 9.7 })).recorded, true);
  await rejects(E.incident(shipmentId, { kind: 'sos' }), /reason/);
  assert.equal((await E.incident(shipmentId, { kind: 'sos', reason: 'Threatened at roadblock' })).raised, 'sos');
  await rejects(E.saveChecklist(shipmentId, [{ item: 'tyres' }]), /photo/);
  const enc = E.encTax('TAX-123'); assert.ok(enc.startsWith('enc:')); assert.equal(FL.decrypt(enc), 'TAX-123');
  const [lg] = await q('SELECT id FROM xb_shipment_legs WHERE shipment_id = :s LIMIT 1', { s: shipmentId });
  if (lg) { assert.equal((await E.submitLegClosure(lg.id, 'done')).closure_status, 'submitted'); await rejects(E.reviewLegClosure(lg.id, false, ''), /reason/); assert.equal((await E.reviewLegClosure(lg.id, true)).closure_status, 'approved'); }
});

test('vehicle types, signing, FX settings, exception resolve, downloads, statement', async () => {
  const E = require('../../src/services/CrossBorderExtra');
  await run("INSERT INTO xb_vehicle_types (name, cross_border_eligible, active, created_at, updated_at) VALUES ('NoCross', :f, :t, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)", { f: false, t: true });
  await run("INSERT INTO vehicles (plate, type, created_at, updated_at) VALUES (:p,'NoCross',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)", { p: 'VT' + tag });
  const [v] = await q('SELECT id FROM vehicles WHERE plate = :p', { p: 'VT' + tag }); assert.match(await E.vehicleTypeBlock(v.id), /not eligible/);
  await run("DELETE FROM xb_vehicle_types WHERE name = 'NoCross'"); assert.equal(await E.vehicleTypeBlock(v.id), null);
  const b = { idempotency_key: 'sg-' + tag, type: 'SEAL_CHECK', event_time: '2027-01-01T00:00:00Z' };
  assert.equal(E.checkSignature(shipmentId, { ...b, signature: E.eventSig(shipmentId, b) }), true);
  assert.equal(E.checkSignature(shipmentId, { ...b, signature: 'bad' }), false); assert.equal(E.checkSignature(shipmentId, b), null);
  await rejects(E.saveFxSetting({ currency: 'XAF', validity_days: 99 }), /1–30/);
  assert.equal((await E.saveFxSetting({ currency: 'XAF', validity_days: 2 })).length >= 1, true);
  await rejects(E.resolveException(1, ''), /note/);
  const d = await E.customerDownloads(bookingId); assert.ok(Array.isArray(d.documents));
  const st = await E.customerStatement(customerId, 'USD'); assert.equal(st.currency, 'USD');
});

test('FX settings drive quote validity/rounding; currency decimals; trip view', async () => {
  const E = require('../../src/services/CrossBorderExtra');
  const t = await E.tripView(shipmentId); assert.ok(t.checklist.items.length >= 6); assert.ok(Array.isArray(t.positions));
  assert.ok(Array.isArray(await O.borderBoard()));
  assert.ok(MS.meta().some((m) => m.entity === 'vehicle-types') && MS.meta().some((m) => m.entity === 'fx-settings'));
  await run("UPDATE currencies SET decimals = 0 WHERE code = 'XAF'");
  await rejects(QT.create(bookingId, { customer_currency: 'XAF', change_order_reason: 'test', items: [{ side: 'customer', kind: 'freight', amount: '100.50', currency: 'XAF' }, { side: 'provider', kind: 'freight', amount: '50', currency: 'XAF' }] }, null), /decimal/);
  await run("UPDATE currencies SET decimals = 2 WHERE code = 'XAF'");
});

const xbShipmentFor = async (number) => {
  await run("INSERT INTO bookings (number, customer_id, service, origin, destination, pickup_date, amount, status, corridor_id, created_at, updated_at) VALUES (:n,:c,'international','N''Djamena','Douala','2027-01-10',0,'Pending',:k,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)", { n: number, c: customerId, k: corridorId });
  const bk = (await q('SELECT id FROM bookings WHERE number = :n', { n: number }))[0].id;
  await run("INSERT INTO shipments (number, booking_id, customer_id, service, origin, destination, status, created_at, updated_at) VALUES (:n,:b,:c,'international','N''Djamena','Douala','Pending',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)", { n: number, b: bk, c: customerId });
  return (await q('SELECT id FROM shipments WHERE number = :n', { n: number }))[0].id;
};

test('guide: a driver customs release is evidence only until the office releases it', async () => {
  const A = require('../../src/services/CrossBorderApp');
  const id = await xbShipmentFor('XR-' + tag);
  assert.equal((await A.customsRelease(id, { reference: 'REL-1' }, [])).status, 'pending_verification');
  assert.equal(await A.customsReleased(id), false);
  const [f] = await O.filings(id); assert.equal(f.status, 'submitted');
  await O.saveFiling(id, { status: 'released' }, null, f.id);
  assert.equal(await A.customsReleased(id), true);
  assert.equal((await A.customsRelease(id, { reference: 'REL-2' }, [])).status, 'verified');   // cannot overwrite a release
  assert.equal((await O.filings(id))[0].reference, 'REL-1');
});

test('guide: rules carry a source and only apply inside their effective dates', async () => {
  const base = { doc_code: 'DATED_' + tag, name: 'Dated permit', provided_by: 'Shipper', needed_before: 'Pickup', reviewed_by: 'Documentation officer', source: 'Test circular', effective_from: '2027-06-01' };
  await rejects(MS.save('document-requirements', null, { ...base, effective_from: 'soon' }), /must be a date/);
  const row = await MS.save('document-requirements', null, base);
  const has = async (on) => (await X.documentRequirements({ corridor: corridorId, on })).some((d) => d.doc_code === base.doc_code);
  assert.equal(await has('2027-05-31'), false); assert.equal(await has('2027-06-01'), true);
  await MS.remove('document-requirements', row.id);
});

test('guide: immigration is recorded and verified separately from customs', async () => {
  const IM = require('../../src/services/CrossBorderImmigration');
  const before = (await O.filings(shipmentId)).length;
  const b = { direction: 'exit', country: 'TD', idempotency_key: 'im-' + tag };
  const r = await IM.record(shipmentId, b); assert.equal(r.status, 'reported');
  assert.equal((await IM.record(shipmentId, b)).id, r.id);
  await rejects(IM.record(shipmentId, { ...b, country: 'NG', idempotency_key: 'im2-' + tag }), /country must be one of/);
  await rejects(IM.review(r.id, { decision: 'verified' }), /reference or evidence/);
  await rejects(IM.review(r.id, { decision: 'exception' }), /note is required/);
  assert.equal((await IM.review(r.id, { decision: 'exception', note: 'No stamp' })).status, 'exception');
  await rejects(IM.review(r.id, { decision: 'verified' }), /Already exception/);
  assert.equal((await O.filings(shipmentId)).length, before);
});

test('guide: a transit corridor cannot skip the transit declaration', async () => {
  await run("UPDATE xb_corridors SET transit_countries = 'CF' WHERE id = :i", { i: corridorId });
  try {
    const id = await xbShipmentFor('XT-' + tag);
    await run("INSERT INTO xb_border_events (shipment_id, type, event_time, server_time, actor, idempotency_key, created_at, updated_at) VALUES (:s,'BORDER_DEPARTED_EXPORT',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,'system',:k,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)", { s: id, k: 'xt0-' + tag });
    const ev = (type) => O.recordEvent(id, { type, idempotency_key: `xt-${tag}-${type}` }, 'admin');
    await rejects(ev('BORDER_ARRIVED_IMPORT'), /expected TRANSIT_COUNTRY_ENTERED/);
    await rejects(ev('TRANSIT_COUNTRY_ENTERED'), /transit declaration/);
  } finally { await run('UPDATE xb_corridors SET transit_countries = NULL WHERE id = :i', { i: corridorId }); }
});

test('guide: duties need an assessment number and are recorded once', async () => {
  const id = await xbShipmentFor('XD-' + tag); const b = { kind: 'duty', amount: '5000', currency: 'XAF' };
  await rejects(CH.recordPassThrough(id, b, null), /assessment number/);
  await CH.recordPassThrough(id, { ...b, reference: 'A-9' }, null);
  assert.equal((await CH.recordPassThrough(id, { ...b, reference: 'A-9' }, null)).length, 1);
  await rejects(CH.recordPassThrough(id, { ...b, reference: 'A-9', amount: '6000' }, null), /already recorded/);
});

test('guide: each transit country needs its own declaration', async () => {
  await run("UPDATE xb_corridors SET transit_countries = 'CF,NG' WHERE id = :i", { i: corridorId });
  try {
    const id = await xbShipmentFor('XM-' + tag);
    const approve = async (country) => { const f = (await O.saveFiling(id, { type: 'transit', country })).pop(); await O.saveFiling(id, { status: 'approved' }, null, f.id); };
    await run("INSERT INTO xb_border_events (shipment_id, type, event_time, server_time, actor, idempotency_key, created_at, updated_at) VALUES (:s,'BORDER_DEPARTED_EXPORT',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,'system',:k,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)", { s: id, k: 'xm0-' + tag });
    const enter = (n) => O.recordEvent(id, { type: 'TRANSIT_COUNTRY_ENTERED', idempotency_key: 'xm' + n + tag }, 'admin');
    await approve('CF'); await rejects(enter(1), /for NG/);
    await approve('NG'); assert.equal((await enter(2)).duplicate, false);
  } finally { await run('UPDATE xb_corridors SET transit_countries = NULL WHERE id = :i', { i: corridorId }); }
});

test('guide: conditional and review routes warn, blocked routes refuse', async () => {
  const check = () => X.validateBooking({ corridor_id: corridorId, documents: ['COMMERCIAL_INVOICE'] });
  try {
    for (const s of ['conditional', 'review']) { await X.setStatus('corridor', corridorId, s, 'Check first'); const r = await check(); assert.equal(r.ok, true); assert.ok(r.warnings.some((w) => w.code === 'CORRIDOR_' + s.toUpperCase())); }
    await X.setStatus('corridor', corridorId, 'blocked', 'Closed'); assert.equal((await check()).ok, false);
  } finally { await X.setStatus('corridor', corridorId, 'active', 'Reopened'); }
});

test('guide: the driver app cannot skip the inspection and loading checks mid-trip', async () => {
  const A = require('../../src/services/CrossBorderApp'); const id = await xbShipmentFor('XG-' + tag);
  await rejects(A.recordBorderEvent(id, { type: 'BORDER_ARRIVED', idempotency_key: 'xg-' + tag }, 'in_transit'), /checklist/i);
  for (const item of ['seal', 'front', 'rear', 'left', 'right', 'cargo', 'documents']) await A.checklistSave(id, { item, evidence: item + '.jpg' });
  await rejects(A.recordBorderEvent(id, { type: 'BORDER_ARRIVED', idempotency_key: 'xg-' + tag }, 'in_transit'), /before loading|cargo check/);
  assert.ok(!(await O.events(id)).some((e) => e.type === 'PICKED_UP'));
});

test('guide: cargo rules apply to the export, transit and import country they are set for', async () => {
  const kw = 'zzgood' + tag.toLowerCase(); const check = () => X.validateBooking({ corridor_id: corridorId, commodity: kw, documents: ['COMMERCIAL_INVOICE'] });
  const add = (country, direction, rule) => MS.save('cargo-rules', null, { country, keyword: kw, rule, direction });
  await run("UPDATE xb_corridors SET transit_countries = 'CF' WHERE id = :i", { i: corridorId });
  const rows = [];
  try {
    rows.push(await add('TD', 'import', 'prohibited')); assert.equal((await check()).ok, true);   // import ban does not stop export from Chad
    rows.push(await add('TD', 'export', 'restricted')); assert.ok((await check()).warnings.some((w) => w.code === 'LICENCE_CHECK'));
    rows.push(await add('CF', 'transit', 'prohibited')); assert.ok((await check()).errors.some((e) => /transit in CF/.test(e.message)));
  } finally { for (const r of rows) await MS.remove('cargo-rules', r.id); await run('UPDATE xb_corridors SET transit_countries = NULL WHERE id = :i', { i: corridorId }); }
});
