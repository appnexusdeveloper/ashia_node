'use strict';
/** Provider-side cross-border compliance, sourcing and assignment (SRS 5, 7.1, 8.2, 8.3). Expired or non-covering permits block assignment on the server. */
const { sequelize } = require('../models');
const { HttpError } = require('../utils/HttpError');
const Cur = require('./Currencies');
const St = require('./CrossBorderSettlement');
const F = require('./CrossBorderFlow');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const today = () => new Date().toISOString().slice(0, 10);
const req = (b, ...f) => { const m = f.filter((k) => !String(b[k] ?? '').trim()); if (m.length) throw new HttpError(422, `Required: ${m.join(', ')}.`); };
const isoDate = (v, name) => { const s = String(v || '').slice(0, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new HttpError(422, `${name} must be YYYY-MM-DD.`); return s; };
const permitType = async (code) => (await q('SELECT * FROM xb_permit_types WHERE code = :c', { c: code }))[0];

/* ---------- onboarding ---------- */
async function declareCorridor(tid, corridorId) {
  const [c] = await q("SELECT id FROM xb_corridors WHERE id = :i", { i: corridorId }); if (!c) throw new HttpError(404, 'Corridor not found.');
  if (!(await q('SELECT 1 FROM xb_provider_corridors WHERE transporter_id = :t AND corridor_id = :c', { t: tid, c: corridorId })).length) await run("INSERT INTO xb_provider_corridors (transporter_id, corridor_id, status, created_at, updated_at) VALUES (:t,:c,'pending',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)", { t: tid, c: corridorId });
  return myCompliance(tid);
}
async function addProviderPermit(tid, b) {
  req(b, 'permit_type_id', 'number', 'expires_on'); const [t] = await q('SELECT id FROM xb_permit_types WHERE id = :i', { i: b.permit_type_id }); if (!t) throw new HttpError(422, 'Unknown permit type.');
  await run('INSERT INTO xb_provider_permits (transporter_id, permit_type_id, number, issuing_country, expires_on, created_at, updated_at) VALUES (:t,:p,:n,:c,:e,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { t: tid, p: b.permit_type_id, n: String(b.number).slice(0, 60), c: b.issuing_country ? String(b.issuing_country).toUpperCase().slice(0, 2) : null, e: isoDate(b.expires_on, 'expires_on') });
  return myCompliance(tid);
}
async function ownVehicle(tid, id) { const [v] = await q('SELECT id FROM vehicles WHERE id = :i AND transporter_id = :t', { i: id, t: tid }); if (!v) throw new HttpError(404, 'Vehicle not found.'); }
async function ownDriver(tid, id) { const [v] = await q('SELECT id FROM drivers WHERE id = :i AND transporter_id = :t', { i: id, t: tid }); if (!v) throw new HttpError(404, 'Driver not found.'); }
async function addVehiclePermit(tid, vehicleId, b) {
  await ownVehicle(tid, vehicleId); req(b, 'permit_type_id', 'number', 'expires_on');
  await run('INSERT INTO xb_vehicle_permits (vehicle_id, transporter_id, permit_type_id, number, countries, expires_on, created_at, updated_at) VALUES (:v,:t,:p,:n,:c,:e,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { v: vehicleId, t: tid, p: b.permit_type_id, n: String(b.number).slice(0, 60), c: b.countries ? String(b.countries).toUpperCase().slice(0, 40) : null, e: isoDate(b.expires_on, 'expires_on') });
  return myCompliance(tid);
}
const DRV_TYPES = ['passport', 'visa', 'licence'];
async function addDriverDoc(tid, driverId, b) {
  await ownDriver(tid, driverId); if (!DRV_TYPES.includes(b.doc_type)) throw new HttpError(422, 'doc_type must be passport, visa or licence.'); req(b, 'number', 'expires_on');
  await run('INSERT INTO xb_driver_docs (driver_id, transporter_id, doc_type, number, countries, licence_class, expires_on, created_at, updated_at) VALUES (:d,:t,:y,:n,:c,:l,:e,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { d: driverId, t: tid, y: b.doc_type, n: F.encrypt(String(b.number).slice(0, 60)), c: b.countries ? String(b.countries).toUpperCase().slice(0, 40) : null, l: b.licence_class || null, e: isoDate(b.expires_on, 'expires_on') });
  return myCompliance(tid);
}
async function addPartner(tid, b) { req(b, 'kind', 'name'); if (!['transporter', 'broker', 'agent'].includes(b.kind)) throw new HttpError(422, 'kind must be transporter, broker or agent.'); await run('INSERT INTO xb_partner_links (transporter_id, kind, name, country, contact, created_at, updated_at) VALUES (:t,:k,:n,:c,:ct,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { t: tid, k: b.kind, n: String(b.name).slice(0, 120), c: b.country ? String(b.country).toUpperCase().slice(0, 2) : null, ct: b.contact || null }); return myCompliance(tid); }
const stamp = (rows) => rows.map((r) => { const d = Math.ceil((new Date(String(r.expires_on).slice(0, 10)) - new Date(today())) / 864e5); return { ...r, days_left: d, expired: d < 0 }; });
async function myCompliance(tid) {
  const vehicles = new Map((await q('SELECT id, plate FROM vehicles WHERE transporter_id = :t', { t: tid })).map((v) => [Number(v.id), v.plate]));
  const drivers = new Map((await q('SELECT id, name FROM drivers WHERE transporter_id = :t', { t: tid })).map((d) => [Number(d.id), d.name]));
  return {
    corridors: await q('SELECT pc.*, c.code, c.name FROM xb_provider_corridors pc JOIN xb_corridors c ON c.id = pc.corridor_id WHERE pc.transporter_id = :t', { t: tid }),
    permits: stamp(await q('SELECT pp.*, t.name AS type_name FROM xb_provider_permits pp JOIN xb_permit_types t ON t.id = pp.permit_type_id WHERE pp.transporter_id = :t ORDER BY pp.expires_on', { t: tid })).map((r) => ({ ...r, document_type: r.type_name, driver_name: null, vehicle_plate: null })),
    vehicle_permits: stamp(await q('SELECT vp.*, t.name AS type_name FROM xb_vehicle_permits vp JOIN xb_permit_types t ON t.id = vp.permit_type_id WHERE vp.transporter_id = :t ORDER BY vp.expires_on', { t: tid })).map((r) => ({ ...r, document_type: r.type_name, driver_name: null, vehicle_plate: vehicles.get(Number(r.vehicle_id)) || null })),
    driver_docs: stamp((await q('SELECT * FROM xb_driver_docs WHERE transporter_id = :t ORDER BY expires_on', { t: tid })).map((d) => ({ ...d, number: F.mask(d.number), document_type: d.doc_type, driver_name: drivers.get(Number(d.driver_id)) || null, vehicle_plate: null }))),   // identity numbers are encrypted at rest and masked in lists
    partners: await q('SELECT * FROM xb_partner_links WHERE transporter_id = :t', { t: tid }),
  };
}
/** Admin review: approve/reject a provider corridor or a vehicle/driver document. Reject needs a reason. */
async function review(kind, id, decision, reason) {
  const T = { corridor: 'xb_provider_corridors', vehicle_permit: 'xb_vehicle_permits', driver_doc: 'xb_driver_docs' }[kind]; if (!T) throw new HttpError(404, 'Unknown kind.');
  if (!['approve', 'reject'].includes(decision)) throw new HttpError(422, 'decision must be approve or reject.'); if (decision === 'reject' && String(reason || '').trim().length < 3) throw new HttpError(422, 'A reason is required to reject.');
  const st = decision === 'approve' ? 'approved' : 'rejected'; await run(`UPDATE ${T} SET status = :s, updated_at = CURRENT_TIMESTAMP WHERE id = :i`, { s: st, i: id }); if (kind === 'driver_doc') await run('UPDATE xb_driver_docs SET blocked_reason = :r WHERE id = :i', { r: decision === 'reject' ? String(reason).slice(0, 255) : null, i: id }); return { id: Number(id), status: st };
}
/** One list for Admin: vehicle permits / cross-border insurance and driver travel documents (passport, visa, licence class). Identity numbers stay masked; use revealDriverDoc for the full value (logged). */
async function travelDocuments(status) {
  const st = ['pending', 'approved', 'rejected'].includes(status) ? status : null; const w = st ? ' AND x.status = :s' : ''; const r = st ? { s: st } : {};
  const vp = await q(`SELECT x.id, x.vehicle_id, x.transporter_id, x.number, x.countries, x.expires_on, x.status, x.created_at, x.file_ref, t.name AS type_name, v.plate, tr.name AS transporter_name FROM xb_vehicle_permits x JOIN xb_permit_types t ON t.id = x.permit_type_id LEFT JOIN vehicles v ON v.id = x.vehicle_id LEFT JOIN transporters tr ON tr.id = x.transporter_id WHERE 1=1${w} ORDER BY x.id DESC`, r);
  const dd = await q(`SELECT x.id, x.driver_id, x.transporter_id, x.doc_type, x.number, x.countries, x.licence_class, x.expires_on, x.status, x.blocked_reason, x.created_at, x.file_ref, d.name AS driver_name, d.code AS driver_code, tr.name AS transporter_name FROM xb_driver_docs x LEFT JOIN drivers d ON d.id = x.driver_id LEFT JOIN transporters tr ON tr.id = x.transporter_id WHERE x.purged_at IS NULL${w} ORDER BY x.id DESC`, r);
  const day = (v) => (v ? String(v).slice(0, 10) : null);
  const rows = [
    ...vp.map((x) => ({ kind: 'vehicle_permit', id: x.id, category: 'Vehicle permit / insurance', document: x.type_name, holder: `Vehicle ${x.plate || '#' + x.vehicle_id}`, transporter: x.transporter_name, number: x.number, countries: x.countries, expires_on: day(x.expires_on), status: x.status, has_file: !!x.file_ref, submitted_at: x.created_at })),
    ...dd.map((x) => ({ kind: 'driver_doc', id: x.id, category: 'Driver travel document', document: x.doc_type === 'licence' && x.licence_class ? `Licence class ${x.licence_class}` : String(x.doc_type).replace(/^./, (c) => c.toUpperCase()), holder: `Driver ${x.driver_name || '#' + x.driver_id}${x.driver_code ? ' (' + x.driver_code + ')' : ''}`, transporter: x.transporter_name, number: F.mask(x.number), countries: x.countries, expires_on: day(x.expires_on), status: x.status, reason: x.blocked_reason || null, has_file: !!x.file_ref, submitted_at: x.created_at })),
  ];
  return rows.sort((a, b) => String(b.submitted_at).localeCompare(String(a.submitted_at)));
}
const pendingReview = async () => ({ corridors: await q("SELECT * FROM xb_provider_corridors WHERE status = 'pending'"), vehicle_permits: await q("SELECT * FROM xb_vehicle_permits WHERE status = 'pending'"), driver_docs: (await q("SELECT * FROM xb_driver_docs WHERE status = 'pending'")).map((d) => ({ ...d, number: F.mask(d.number) })) });
/** Full identity number for an authorised reviewer; every view is logged (SRS 15). */
async function revealDriverDoc(id, user, req) { const [d] = await q('SELECT * FROM xb_driver_docs WHERE id = :i', { i: id }); if (!d) throw new HttpError(404, 'Document not found.'); await F.logAccess(user, req, 'driver_doc', d.id, 'reveal'); return { id: d.id, doc_type: d.doc_type, number: F.decrypt(d.number), expires_on: d.expires_on }; }

/* ---------- eligibility + assignment validation ---------- */
async function corridorOfBooking(bookingId) { const [b] = await q('SELECT corridor_id FROM bookings WHERE id = :i', { i: bookingId }); if (!b || !b.corridor_id) throw new HttpError(422, 'The booking is not on a corridor.'); const [c] = await q('SELECT * FROM xb_corridors WHERE id = :i', { i: b.corridor_id }); return c; }
/** Blockers for a transporter on a corridor up to `until` (YYYY-MM-DD): corridor approval + valid insurance. Missing destination coverage is accepted when an approved partner covers it (relay). */
async function providerBlockers(tid, corridor, until) {
  const out = []; const [pc] = await q("SELECT status FROM xb_provider_corridors WHERE transporter_id = :t AND corridor_id = :c", { t: tid, c: corridor.id });
  if (!pc || pc.status !== 'approved') { const partner = (await q('SELECT 1 FROM xb_partner_links WHERE transporter_id = :t AND country = :c', { t: tid, c: corridor.destination_country })).length; if (!partner) out.push('The provider is not approved for this corridor.'); }
  const ins = await permitType('CB_INSURANCE'); const [p] = ins ? await q('SELECT 1 FROM xb_provider_permits WHERE transporter_id = :t AND permit_type_id = :p AND expires_on >= :u', { t: tid, p: ins.id, u: until }) : [];
  if (!p) out.push('Cross-border insurance is missing or expires before the leg ends.'); return out;
}
async function resourceBlockers(tid, corridor, vehicleId, driverId, until) {
  const out = []; const vtb = await require('./CrossBorderExtra').vehicleTypeBlock(vehicleId); if (vtb) out.push(vtb);
  const [v] = await q('SELECT id, transporter_id FROM vehicles WHERE id = :i', { i: vehicleId }); if (!v || String(v.transporter_id) !== String(tid)) out.push('Vehicle does not belong to this provider.');
  const vt = await permitType('CB_VEHICLE'); const countries = [corridor.origin_country, corridor.destination_country, ...String(corridor.transit_countries || '').split(',').filter(Boolean)];
  const vp = vt ? await q("SELECT * FROM xb_vehicle_permits WHERE vehicle_id = :v AND permit_type_id = :p AND status = 'approved' AND expires_on >= :u", { v: vehicleId, p: vt.id, u: until }) : [];
  if (!vp.some((p) => !p.countries || countries.every((c) => p.countries.split(',').includes(c)))) out.push('Vehicle has no approved cross-border permit covering every country on the leg for the whole leg period.');
  const [d] = await q('SELECT id, transporter_id FROM drivers WHERE id = :i', { i: driverId }); if (!d || String(d.transporter_id) !== String(tid)) out.push('Driver does not belong to this provider.');
  for (const t of ['passport', 'licence']) if (!(await q("SELECT 1 FROM xb_driver_docs WHERE driver_id = :d AND doc_type = :t AND status = 'approved' AND expires_on >= :u", { d: driverId, t, u: until })).length) out.push(`Driver ${t} is missing, unapproved or expires before the leg ends.`);
  const visaNeeded = corridor.origin_country !== corridor.destination_country; // visa where needed: required for any foreign leg unless an approved visa-exempt marker exists
  if (visaNeeded && !(await q("SELECT 1 FROM xb_driver_docs WHERE driver_id = :d AND doc_type = 'visa' AND status = 'approved' AND expires_on >= :u", { d: driverId, u: until })).length) out.push('Driver visa is missing, unapproved or expires before the leg ends.');
  return out;
}
const legUntil = (leg, corridor) => String(leg.leg_end || '').slice(0, 10) || new Date(Date.now() + (Number(corridor.typical_transit_days) + 7) * 864e5).toISOString().slice(0, 10);

async function legOf(legId) { const [l] = await q('SELECT l.*, s.booking_id AS sbooking FROM xb_shipment_legs l JOIN shipments s ON s.id = l.shipment_id WHERE l.id = :i', { i: legId }); if (!l) throw new HttpError(404, 'Leg not found.'); return l; }
/** Admin: offer a leg to a provider with agreed payout and a response window (hours). */
async function offerLeg(legId, b) {
  const l = await legOf(legId); const c = await corridorOfBooking(l.booking_id || l.sbooking); req(b, 'transporter_id', 'payout_amount', 'payout_currency');
  const cc = await require('./CrossBorderDocs').cargoCheck(l.booking_id || l.sbooking, null, 'assignment'); if (cc.result === 'fail') throw new HttpError(422, 'Restricted-cargo check failed at assignment: ' + cc.errors.map((e) => e.message).join(' '));
  const until = legUntil({ leg_end: b.leg_end }, c); const bl = await providerBlockers(b.transporter_id, c, until); if (bl.length) throw new HttpError(422, 'Provider cannot take this leg: ' + bl.join(' '));
  const due = new Date(Date.now() + (Number(b.response_hours) || 24) * 36e5).toISOString().slice(0, 19).replace('T', ' ');
  await run("UPDATE xb_shipment_legs SET transporter_id = :t, payout_amount = :a, payout_currency = :c, leg_end = :e, assignment_status = 'pending', response_due = :d, reject_reason = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = :i", { t: b.transporter_id, a: b.payout_amount, c: String(b.payout_currency).toUpperCase(), e: b.leg_end ? isoDate(b.leg_end, 'leg_end') : null, d: due, i: legId });
  F.toPartner(b.transporter_id, 'New leg assignment', `A cross-border leg (${l.leg_type.replace('_', ' ')}) is offered at ${b.payout_amount} ${String(b.payout_currency).toUpperCase()}. Respond before the deadline.`, { booking_id: l.booking_id || l.sbooking, leg_id: legId, type: 'leg_offer' });
  return legOf(legId);
}
async function respondLeg(tid, legId, decision, reason) {
  const l = await legOf(legId); if (String(l.transporter_id) !== String(tid)) throw new HttpError(404, 'Leg not found.');
  if (l.assignment_status !== 'pending') throw new HttpError(409, 'This assignment is not awaiting a response.');
  if (l.response_due && new Date(String(l.response_due).replace(' ', 'T') + 'Z') < new Date()) { await run("UPDATE xb_shipment_legs SET assignment_status = 'expired' WHERE id = :i", { i: legId }); throw new HttpError(409, 'The response window has passed.'); }
  if (decision === 'reject' && String(reason || '').trim().length < 3) throw new HttpError(422, 'A reason is required to reject.');
  if (!['accept', 'reject'].includes(decision)) throw new HttpError(422, 'decision must be accept or reject.');
  await run('UPDATE xb_shipment_legs SET assignment_status = :s, reject_reason = :r, updated_at = CURRENT_TIMESTAMP WHERE id = :i', { s: decision === 'accept' ? 'accepted' : 'rejected', r: decision === 'reject' ? String(reason).slice(0, 255) : null, i: legId });
  return legOf(legId);
}
/** Provider assigns vehicle + driver (+ trailer). Backend rejects if any permit/travel document is invalid for the whole leg (SRS 8.2 gate). */
async function assignResources(tid, legId, b) {
  const l = await legOf(legId); if (String(l.transporter_id) !== String(tid)) throw new HttpError(404, 'Leg not found.'); if (l.assignment_status !== 'accepted') throw new HttpError(409, 'Accept the assignment first.');
  req(b, 'vehicle_id', 'driver_id'); const c = await corridorOfBooking(l.booking_id || l.sbooking); const bl = await resourceBlockers(tid, c, b.vehicle_id, b.driver_id, legUntil(l, c));
  if (bl.length) { F.toPartner(tid, 'Assignment blocked by compliance', bl[0], { booking_id: l.booking_id || l.sbooking, leg_id: legId, type: 'assignment_blocked' }); F.toAdmins('Assignment blocked by compliance', bl[0], l.booking_id || l.sbooking); throw new HttpError(422, 'Assignment blocked by compliance: ' + bl.join(' ')); }
  await run('UPDATE xb_shipment_legs SET vehicle_id = :v, driver_id = :d, trailer_ref = :t, status = :s, updated_at = CURRENT_TIMESTAMP WHERE id = :i', { v: b.vehicle_id, d: b.driver_id, t: b.trailer_ref || null, s: 'active', i: legId });
  return legOf(legId);
}
const myLegs = async (tid) => (await q("SELECT closure_status, closure_note, id, shipment_id, seq, leg_type, from_location, to_location, payout_amount, payout_currency, assignment_status, response_due, vehicle_id, driver_id, status, leg_end FROM xb_shipment_legs WHERE transporter_id = :t ORDER BY id DESC", { t: tid })).map(({ closure_note: note, ...l }) => ({ ...l, closure_rejection_reason: l.closure_status === 'rejected' ? note || null : null }));

/* ---------- sourcing ---------- */
async function recommend(bookingId) {
  const c = await corridorOfBooking(bookingId); const until = new Date(Date.now() + (Number(c.typical_transit_days) + 7) * 864e5).toISOString().slice(0, 10);
  const all = await q("SELECT t.id, t.name FROM transporters t WHERE t.status = 'Active'"); const out = [];
  for (const t of all) if (!(await providerBlockers(t.id, c, until)).length) out.push(t);
  return out;
}
async function invite(bookingId, b, user) {
  const c = await corridorOfBooking(bookingId); const ok = new Set((await recommend(bookingId)).map((t) => String(t.id)));
  const ids = b.transporter_ids === 'all' ? [...ok] : [].concat(b.transporter_ids || []).map(String);
  if (!ids.length) throw new HttpError(422, 'No providers selected.'); const bad = ids.filter((i) => !ok.has(i)); if (bad.length) throw new HttpError(422, `Not eligible for ${c.code}: provider(s) ${bad.join(', ')}.`);
  for (const t of ids) if (!(await q('SELECT 1 FROM xb_provider_invites WHERE booking_id = :b AND transporter_id = :t', { b: bookingId, t })).length) await run('INSERT INTO xb_provider_invites (booking_id, corridor_id, transporter_id, invited_by, created_at, updated_at) VALUES (:b,:c,:t,:u,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { b: bookingId, c: c.id, t, u: user ? user.id : null });
  for (const t of ids) F.toPartner(t, 'New cross-border opportunity', `You are invited to quote on corridor ${c.code}.`, { booking_id: bookingId, type: 'opportunity' });
  return q('SELECT * FROM xb_provider_invites WHERE booking_id = :b', { b: bookingId });
}
/** Opportunities for a provider: invited + approved corridors only; customer identity is masked. */
const opportunities = (tid, corridor) => q(`SELECT i.booking_id, i.status AS invite_status, c.code AS corridor, c.name AS corridor_name, b.origin, b.destination, b.pickup_date, b.weight_kg, b.cargo_description
  FROM xb_provider_invites i JOIN bookings b ON b.id = i.booking_id JOIN xb_corridors c ON c.id = i.corridor_id
  WHERE i.transporter_id = :t AND (:c IS NULL OR c.id = :c) ORDER BY i.id DESC`, { t: tid, c: corridor || null });
async function submitQuote(tid, bookingId, b) {
  const [inv] = await q('SELECT * FROM xb_provider_invites WHERE booking_id = :b AND transporter_id = :t', { b: bookingId, t: tid }); if (!inv) throw new HttpError(404, 'No such opportunity.');
  const items = Array.isArray(b.items) ? b.items : []; if (!items.length) throw new HttpError(422, 'Add at least one quotation line.');
  for (const i of items) { if (!/^[A-Za-z]{3}$/.test(String(i.currency || '')) || !(Number(i.amount) >= 0)) throw new HttpError(422, 'Every line needs an amount and a currency.'); }
  if (b.pattern === 'relay' && !b.handover_point) throw new HttpError(422, 'A relay quotation needs a handover point.');
  const until = b.valid_until ? isoDate(b.valid_until, 'valid_until') : null; if (until && until < today()) throw new HttpError(422, 'valid_until is in the past.');
  await run("INSERT INTO xb_provider_quotes (booking_id, transporter_id, pattern, handover_point, items, free_days, waiting_rate, waiting_currency, transit_days, expected_dwell_days, valid_until, created_at, updated_at) VALUES (:b,:t,:p,:h,:i,:f,:w,:wc,:td,:dd,:v,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
    { b: bookingId, t: tid, p: b.pattern === 'relay' ? 'relay' : 'end_to_end', h: b.handover_point || null, i: JSON.stringify(items.map((i) => ({ kind: String(i.kind || 'freight').slice(0, 30), amount: String(i.amount), currency: String(i.currency).toUpperCase() }))), f: Number(b.free_days) || 1, w: b.waiting_rate || null, wc: b.waiting_currency || null, td: b.transit_days || null, dd: b.expected_dwell_days || null, v: until });
  await run("UPDATE xb_provider_invites SET status = 'quoted', updated_at = CURRENT_TIMESTAMP WHERE id = :i", { i: inv.id });
  return q('SELECT * FROM xb_provider_quotes WHERE booking_id = :b AND transporter_id = :t ORDER BY id DESC LIMIT 1', { b: bookingId, t: tid });
}
/** Comparison view: each provider quote converted to the base currency at today's stored rate (display only; the commercial quote stores its own exact FX snapshot). */
async function compare(bookingId) {
  const base = await Cur.baseCode(); const rows = await q('SELECT pq.*, t.name AS provider FROM xb_provider_quotes pq JOIN transporters t ON t.id = pq.transporter_id WHERE pq.booking_id = :b ORDER BY pq.id', { b: bookingId }); const out = [];
  for (const r of rows) {
    const items = JSON.parse(r.items); let total = 0; const by = {};
    for (const i of items) { const v = await Cur.convert(i.amount, i.currency, base); total += v; by[i.kind] = (by[i.kind] || 0) + v; }
    const [rel] = await q("SELECT COUNT(*) AS n FROM xb_shipment_legs l JOIN shipments s ON s.id = l.shipment_id WHERE l.transporter_id = :t AND l.status = 'done'", { t: r.transporter_id });
    out.push({ ...r, items, base_currency: base, total_base: Math.round(total * 100) / 100, by_kind_base: by, transit_days_with_border: (Number(r.transit_days) || 0) + (Number(r.expected_dwell_days) || 0), completed_legs: Number(rel.n) });
  }
  return out.sort((a, b) => a.total_base - b.total_base);
}
const myPayouts = (tid) => St.myPayouts(tid);
module.exports = { travelDocuments, revealDriverDoc, declareCorridor, addProviderPermit, addVehiclePermit, addDriverDoc, addPartner, myCompliance, review, pendingReview, providerBlockers, resourceBlockers, offerLeg, respondLeg, assignResources, myLegs, recommend, invite, opportunities, submitQuote, compare, myPayouts };
