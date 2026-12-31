'use strict';
/** Cross-border legs, customs filings and the border-event state machine with stage gates (SRS sections 8.2, 9, 11). */
const { sequelize } = require('../models');
const { HttpError } = require('../utils/HttpError');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const now = () => new Date();
const iso = (d) => new Date(d || Date.now()).toISOString().slice(0, 19).replace('T', ' ');

const MILESTONES = ['VEHICLE_ASSIGNED', 'DRIVER_ASSIGNED', 'INSPECTION_PASSED', 'ARRIVED_PICKUP', 'LOADING_STARTED', 'PICKED_UP', 'IN_TRANSIT_ORIGIN',
  'BORDER_ARRIVED_EXPORT', 'EXPORT_DOCS_SUBMITTED', 'EXPORT_CLEARED', 'BORDER_DEPARTED_EXPORT', 'TRANSIT_COUNTRY_ENTERED', 'TRANSIT_CLEARED',
  'BORDER_ARRIVED_IMPORT', 'IMPORT_DOCS_SUBMITTED', 'IMPORT_CLEARED', 'BORDER_DEPARTED_IMPORT', 'RELAY_HANDOVER_DONE', 'IN_TRANSIT_DESTINATION', 'ARRIVED_DELIVERY', 'DELIVERED', 'POD_SUBMITTED', 'POD_APPROVED'];
const OPTIONAL = new Set(['TRANSIT_COUNTRY_ENTERED', 'TRANSIT_CLEARED', 'RELAY_HANDOVER_DONE']);   // skipped when the corridor has no transit / relay
const REPEATABLE = new Set(['CUSTOMS_HOLD', 'INCIDENT', 'SEAL_CHECK', 'FEE_PAID', 'CLEARANCE_RECEIPT']);
const CLEARANCE = new Set(['EXPORT_CLEARED', 'TRANSIT_CLEARED', 'IMPORT_CLEARED', 'POD_APPROVED']);   // set by the Documentation officer / Admin, never the driver (SRS 9.3)              // may occur any number of times at a border
const NEEDS_EVIDENCE = { EXPORT_CLEARED: 'receipt', IMPORT_CLEARED: 'receipt', FEE_PAID: 'receipt', SEAL_CHECK: 'photo', CLEARANCE_RECEIPT: 'receipt' };
const LEG_TYPES = ['origin_road', 'border_crossing', 'destination_road', 'relay'];

const legs = (shipmentId) => q('SELECT * FROM xb_shipment_legs WHERE shipment_id = :s ORDER BY seq', { s: shipmentId });
async function addLeg(shipmentId, b, user) {
  if (!LEG_TYPES.includes(b.leg_type)) throw new HttpError(422, `leg_type must be one of: ${LEG_TYPES.join(', ')}.`);
  const [sh] = await q('SELECT id, booking_id FROM shipments WHERE id = :s', { s: shipmentId }); if (!sh) throw new HttpError(404, 'Shipment not found.');
  const [{ n }] = await q('SELECT COALESCE(MAX(seq),0) n FROM xb_shipment_legs WHERE shipment_id = :s', { s: shipmentId });
  await run(`INSERT INTO xb_shipment_legs (shipment_id, booking_id, seq, leg_type, border_post_id, from_location, to_location, transporter_id, payout_amount, payout_currency, created_at, updated_at)
    VALUES (:s, :b, :seq, :t, :bp, :f, :to, :tr, :pa, :pc, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
  { s: shipmentId, b: sh.booking_id, seq: Number(n) + 1, t: b.leg_type, bp: b.border_post_id || null, f: b.from_location || null, to: b.to_location || null, tr: b.transporter_id || null, pa: b.payout_amount || null, pc: b.payout_currency || null });
  return legs(shipmentId);
}

const filings = (shipmentId) => q('SELECT * FROM xb_customs_filings WHERE shipment_id = :s ORDER BY id', { s: shipmentId });
async function saveFiling(shipmentId, b, user, id) {
  const TYPES = ['export', 'transit', 'import']; const ST = ['pending', 'submitted', 'approved', 'rejected', 'released'];
  if (!id && !TYPES.includes(b.type)) throw new HttpError(422, 'type must be export, transit or import.');
  if (b.status && !ST.includes(b.status)) throw new HttpError(422, `status must be one of: ${ST.join(', ')}.`);
  if (b.status === 'rejected' && !String(b.rejection_reason || '').trim()) throw new HttpError(422, 'A rejection reason is required.');
  if (!id) {
    await run(`INSERT INTO xb_customs_filings (shipment_id, country, border_post_id, type, responsible_party, broker_id, reference, status, created_at, updated_at) VALUES (:s,:co,:bp,:t,:rp,:br,:ref,'pending',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
      { s: shipmentId, co: b.country ? String(b.country).toUpperCase().slice(0, 2) : null, bp: b.border_post_id || null, t: b.type, rp: b.responsible_party || 'broker', br: b.broker_id || null, ref: b.reference || null });
    return filings(shipmentId);
  }
  const [f] = await q('SELECT * FROM xb_customs_filings WHERE id = :id AND shipment_id = :s', { id, s: shipmentId }); if (!f) throw new HttpError(404, 'Filing not found.');
  if (['approved', 'released'].includes(f.status) && b.status !== 'released' && !String(b.reason || '').trim()) throw new HttpError(422, 'Approved filings are immutable; a change needs a reason (a new version is created).');
  const reopened = ['approved', 'released'].includes(f.status) && b.status !== 'released';
  await run(`UPDATE xb_customs_filings SET status = COALESCE(:st, status), reference = COALESCE(:ref, reference), broker_id = COALESCE(:br, broker_id), rejection_reason = :rr, release_receipt = COALESCE(:rc, release_receipt),
    submitted_at = CASE WHEN :st = 'submitted' THEN CURRENT_TIMESTAMP ELSE submitted_at END, released_at = CASE WHEN :st IN ('approved','released') THEN CURRENT_TIMESTAMP ELSE released_at END,
    version = version + :v, updated_at = CURRENT_TIMESTAMP WHERE id = :id`,
  { st: b.status || null, ref: b.reference || null, br: b.broker_id || null, rr: b.status === 'rejected' ? b.rejection_reason : null, rc: b.release_receipt || null, v: reopened ? 1 : 0, id });
  return filings(shipmentId);
}

const transitCountries = async (shipmentId) => { const [r] = await q('SELECT c.transit_countries FROM shipments s JOIN bookings b ON b.id = s.booking_id JOIN xb_corridors c ON c.id = b.corridor_id WHERE s.id = :s', { s: shipmentId }); return String((r && r.transit_countries) || '').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean); };
/** Every transit country needs its own approved declaration (a filing without a country only counts when there is one transit country). */
async function transitGate(shipmentId) {
  const countries = await transitCountries(shipmentId);
  const rows = await q("SELECT country, status FROM xb_customs_filings WHERE shipment_id = :s AND type = 'transit' ORDER BY id", { s: shipmentId });
  for (const c of countries.length ? countries : [null]) {
    const last = rows.filter((r) => r.country === c || (!r.country && countries.length <= 1)).pop();
    if (!last || !['approved', 'released'].includes(last.status)) return `The transit declaration${c ? ' for ' + c : ''} must be approved before entering the transit country.`;
  }
  return null;
}
const gate = async (shipmentId, type, ev) => {
  const [exp] = await q("SELECT status FROM xb_customs_filings WHERE shipment_id = :s AND type = 'export' ORDER BY id DESC LIMIT 1", { s: shipmentId });
  const [imp] = await q("SELECT status, release_receipt FROM xb_customs_filings WHERE shipment_id = :s AND type = 'import' ORDER BY id DESC LIMIT 1", { s: shipmentId });
  if (type === 'BORDER_DEPARTED_EXPORT') {
    if (!exp || !['approved', 'released'].includes(exp.status)) return 'Export declaration must be approved before crossing the border.';
    const seal = await q("SELECT 1 FROM xb_border_events WHERE shipment_id = :s AND type = 'SEAL_CHECK' LIMIT 1", { s: shipmentId });
    if (!seal.length) return 'A seal record is required before crossing the border.';
  }
  if (type === 'TRANSIT_COUNTRY_ENTERED') { const e = await transitGate(shipmentId); if (e) return e; }
  if (type === 'DELIVERED') {
    const e = await require('./CrossBorderExtra').openExceptionBlock(shipmentId); if (e) return e;
    const [sl] = await q("SELECT evidence FROM xb_border_events WHERE shipment_id = :s AND type = 'SEAL_CHECK' ORDER BY id DESC LIMIT 1", { s: shipmentId });
    let recorded = null; try { recorded = sl && JSON.parse(sl.evidence).seal_number; } catch (x) { /* no seal number */ }
    if (recorded && ev.seal_number !== recorded && !ev.new_seal_reason) return `Delivery seal number must match the last recorded seal (${recorded}), or give new_seal_reason if customs re-sealed.`;
  }
  if (type === 'INSPECTION_PASSED') { const e = await require('./CrossBorderExtra').checklistGate(shipmentId); if (e) return e; }
  if (type === 'LOADING_STARTED') { const e = await require('./CrossBorderDocs').loadingGate(shipmentId); if (e) return e; }
  if (type === 'DELIVERED' && Number(await require('./CrossBorderExceptions').deliveryOutstanding(shipmentId)) > 0) return 'Quantities are outstanding (partial delivery); the shipment cannot be marked fully delivered.';
  if (type === 'DELIVERED') { const bb = await require('./CrossBorderFlow').balanceBlock(shipmentId); if (bb) return bb; }
  if (type === 'DELIVERED' && await require('./CrossBorderCharges').deliveryHold(shipmentId)) return 'Duties/taxes are unsettled and the Incoterm holds delivery until Finance settles them.';
  if (type === 'DELIVERED' && (!imp || !['approved', 'released'].includes(imp.status) || !imp.release_receipt)) return 'Import clearance and customs release receipt must be recorded before delivery; record an exception instead.';
  return null;
};

/** Record a border/milestone event. Out-of-order or gated events are rejected and logged to xb_rejected_events. Duplicate idempotency keys return the original event. */
/** Evidence a milestone needs: configurable in xb_milestone_evidence, falling back to the built-in defaults. */
const evidenceFor = async (type) => { try { const [r] = await q('SELECT evidence FROM xb_milestone_evidence WHERE milestone = :m AND active = :t ORDER BY id DESC LIMIT 1', { m: type, t: true }); if (r) return r.evidence; const any = await q('SELECT 1 FROM xb_milestone_evidence WHERE milestone = :m LIMIT 1', { m: type }); if (any.length) return null; } catch (e) { /* table missing: defaults */ } return NEEDS_EVIDENCE[type] || null; };
async function recordEvent(shipmentId, b, actor = 'driver') {
  const type = String(b.type || '').toUpperCase(); const key = String(b.idempotency_key || '').trim();
  if (!key) throw new HttpError(422, 'idempotency_key is required.');
  if (!MILESTONES.includes(type) && !REPEATABLE.has(type)) throw new HttpError(422, 'Unknown event type.');
  if (actor === 'driver' && CLEARANCE.has(type)) throw new HttpError(422, `${type} is recorded by the Documentation officer. Send a CLEARANCE_RECEIPT with the stamped receipt instead.`);
  const [dup] = await q('SELECT * FROM xb_border_events WHERE idempotency_key = :k', { k: key });
  if (dup) return { event: dup, duplicate: true };
  const reject = async (reason) => { await run('INSERT INTO xb_rejected_events (shipment_id, type, reason, payload, created_at, updated_at) VALUES (:s,:t,:r,:p,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { s: shipmentId, t: type, r: reason, p: JSON.stringify(b).slice(0, 4000) }); throw new HttpError(422, reason); };
  const [sh] = await q('SELECT id FROM shipments WHERE id = :s', { s: shipmentId }); if (!sh) throw new HttpError(404, 'Shipment not found.');
  const ev = b.evidence || {};
  const sigOk = ['system', 'admin'].includes(actor) ? null : require('./CrossBorderExtra').checkSignature(shipmentId, b);   // only device events are signed
  if (sigOk === false) await reject('Event signature is missing or invalid.');
  if (actor === 'driver') { const [dl] = await q("SELECT driver_id FROM xb_shipment_legs WHERE shipment_id = :s AND status <> 'done' AND driver_id IS NOT NULL ORDER BY seq LIMIT 1", { s: shipmentId }); const dc = dl && await require('./CrossBorderExtra').driverClearance(dl.driver_id); if (dc) await reject(dc); }
  const need = await evidenceFor(type);
  if (need && !(ev[need] || ev.reference)) await reject(`${type} requires ${need} evidence.`);
  if (type === 'DELIVERED' && (!ev.receiver_name || !ev.customs_release_ref)) await reject('DELIVERED needs the consignee identity (receiver_name) and the customs release reference (customs_release_ref).');
  const [last] = await q("SELECT type FROM xb_border_events WHERE shipment_id = :s AND type IN (" + MILESTONES.map((m) => `'${m}'`).join(',') + ') ORDER BY id DESC LIMIT 1', { s: shipmentId });
  if (!REPEATABLE.has(type)) {
    const li = last ? MILESTONES.indexOf(last.type) : -1; const ti = MILESTONES.indexOf(type);
    const transits = (await transitCountries(shipmentId)).length > 0;   // a transit corridor cannot skip its transit steps
    const skipped = MILESTONES.slice(li + 1, ti).filter((m) => !OPTIONAL.has(m) || (transits && m.startsWith('TRANSIT_')));
    if (ti <= li || (skipped.length && !b.admin_override)) await reject(ti <= li ? `${type} is out of order (already past it).` : `${type} is out of order; expected ${skipped[0]} first.`);
    if (b.admin_override && !String(b.override_reason || '').trim()) await reject('An admin override needs a reason.');
    const g = await gate(shipmentId, type, ev); if (g && !b.admin_override) await reject(g);
  } else if (!last) await reject(`${type} cannot be recorded before the trip starts.`);
  const [lg] = await q("SELECT id FROM xb_shipment_legs WHERE shipment_id = :s AND status <> 'done' ORDER BY seq LIMIT 1", { s: shipmentId });
  await run(`INSERT INTO xb_border_events (shipment_id, leg_id, type, border_post_id, event_time, device_time, server_time, lat, lng, evidence, actor, idempotency_key, created_at, updated_at)
    VALUES (:s,:l,:t,:bp,:et,:dt,:st,:la,:ln,:ev,:a,:k,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
  { s: shipmentId, l: lg ? lg.id : null, t: type, bp: b.border_post_id || null, et: iso(b.event_time || b.device_time), dt: b.device_time ? iso(b.device_time) : null, st: iso(now()), la: b.lat ?? null, ln: b.lng ?? null, ev: JSON.stringify(ev), a: actor, k: key });
  if (sigOk !== null) await run('UPDATE xb_border_events SET signature_valid = :v WHERE idempotency_key = :k', { v: sigOk, k: key });
  if (lg && MILESTONES.includes(type)) await run('UPDATE xb_shipment_legs SET last_milestone = :t, updated_at = CURRENT_TIMESTAMP WHERE id = :id', { t: type, id: lg.id });
  if (type.startsWith('BORDER_ARRIVED_')) await run('INSERT INTO xb_border_dwell (shipment_id, border_post_id, side, arrival_at, created_at, updated_at) VALUES (:s,:bp,:sd,:a,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { s: shipmentId, bp: b.border_post_id || null, sd: type.endsWith('IMPORT') ? 'import' : 'export', a: iso(b.event_time || b.device_time) });
  if (type.startsWith('BORDER_DEPARTED_')) await run('UPDATE xb_border_dwell SET departure_at = :d, updated_at = CURRENT_TIMESTAMP WHERE shipment_id = :s AND side = :sd AND departure_at IS NULL', { d: iso(b.event_time || b.device_time), s: shipmentId, sd: type.endsWith('IMPORT') ? 'import' : 'export' });
  if (type === 'CUSTOMS_HOLD') await run("UPDATE xb_border_dwell SET hold_minutes = hold_minutes + :m, updated_at = CURRENT_TIMESTAMP WHERE shipment_id = :s AND departure_at IS NULL", { m: Number(ev.hold_minutes) || 0, s: shipmentId });
  if (type === 'DELIVERED' || type === 'POD_APPROVED') await run("UPDATE xb_shipment_legs SET status = 'done', updated_at = CURRENT_TIMESTAMP WHERE shipment_id = :s", { s: shipmentId });
  require('./CrossBorderControl').notifyEvent(shipmentId, type);
  require('./CrossBorderFlow').syncShipment(shipmentId, type, ev);   // keeps the shipment lifecycle in step
  if (b.admin_override) require('./CrossBorderFlow').audit(null, null, { action: 'status_override', type: 'border_event', id: key, next: { type, reason: b.override_reason }, desc: `Override of ${type} on shipment ${shipmentId}: ${b.override_reason}`, severity: 'warning' });
  require('./CrossBorderExceptions').recomputeEta(shipmentId).catch(() => {});   // after commit, fire-and-forget
  const [event] = await q('SELECT * FROM xb_border_events WHERE idempotency_key = :k', { k: key });
  return { event, duplicate: false };
}
const events = (shipmentId) => q('SELECT * FROM xb_border_events WHERE shipment_id = :s ORDER BY id', { s: shipmentId });
const rejected = (shipmentId) => q('SELECT * FROM xb_rejected_events WHERE shipment_id = :s ORDER BY id DESC', { s: shipmentId });

/** Live border board: shipments currently at a border (arrived, not departed) with dwell hours vs. the post's typical dwell. */
async function borderBoard() { const board = await borderBoardRaw(); const X = require('./CrossBorderExtra'); for (const r of board) r.local_arrival = await X.localBorderTime(r.border_post_id, String(r.arrival_at).replace(' ', 'T') + 'Z'); return board; }
async function borderBoardRaw() {
  const rows = await q(`SELECT d.*, p.name AS border_post, p.typical_dwell_hours, s.number AS shipment_number,
    (SELECT type FROM xb_border_events e WHERE e.shipment_id = d.shipment_id ORDER BY e.id DESC LIMIT 1) AS current_step
    FROM xb_border_dwell d LEFT JOIN xb_border_posts p ON p.id = d.border_post_id LEFT JOIN shipments s ON s.id = d.shipment_id WHERE d.departure_at IS NULL ORDER BY d.arrival_at`);
  return rows.map((r) => { const h = Math.round(((Date.now() - new Date(String(r.arrival_at).replace(' ', 'T') + 'Z').getTime()) / 36e5) * 10) / 10; return { ...r, dwell_hours: h, over_threshold: r.typical_dwell_hours ? h > Number(r.typical_dwell_hours) : false }; });
}

module.exports = { MILESTONES, legs, addLeg, filings, saveFiling, evidenceFor, recordEvent, events, rejected, borderBoard };

/* ---------------- relay handover (SRS 6.4) ---------------- */
/** Signature: a PNG/JPEG data URL (<= 300 KB) captured on the device, or null. */
const sig = (v) => { if (!v) return null; const s = String(v); if (!/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(s) || s.length > 300000) throw new HttpError(422, 'signature must be a PNG/JPEG data URL up to 300 KB.'); return s; };
const handoverOf = async (shipmentId) => (await q('SELECT * FROM xb_leg_handovers WHERE shipment_id = :s ORDER BY id DESC LIMIT 1', { s: shipmentId }))[0] || null;
/** Plan a handover between two consecutive legs. Returns the handover code the receiving driver scans/enters. */
async function planHandover(shipmentId, b) {
  const [from] = await q('SELECT * FROM xb_shipment_legs WHERE id = :i AND shipment_id = :s', { i: b.from_leg_id, s: shipmentId });
  const [to] = await q('SELECT * FROM xb_shipment_legs WHERE id = :i AND shipment_id = :s', { i: b.to_leg_id, s: shipmentId });
  if (!from || !to || to.seq <= from.seq) throw new HttpError(422, 'from_leg_id and to_leg_id must be two legs of this shipment, in order.');
  if (!from.transporter_id || !to.transporter_id || from.transporter_id === to.transporter_id) throw new HttpError(422, 'A relay needs two different transporters assigned to the legs.');
  if (await q("SELECT 1 FROM xb_leg_handovers WHERE from_leg_id = :f AND status <> 'cancelled'", { f: from.id }).then((r) => r.length)) throw new HttpError(409, 'A handover is already planned for this leg.');
  const code = String(Math.floor(100000 + Math.random() * 900000));
  await run(`INSERT INTO xb_leg_handovers (shipment_id, from_leg_id, to_leg_id, location, transfer_yard_id, handover_code, created_at, updated_at) VALUES (:s,:f,:t,:l,:y,:c,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    { s: shipmentId, f: from.id, t: to.id, l: b.location || null, y: b.transfer_yard_id || null, c: code });
  const [fl] = await q('SELECT transporter_id FROM xb_shipment_legs WHERE id = :i', { i: from.id }); const F = require('./CrossBorderFlow');
  for (const t of [from.transporter_id, to.transporter_id]) F.toPartner(t, 'Relay handover scheduled', `A relay handover is planned${b.location ? ' at ' + b.location : ''}.`, { booking_id: from.booking_id, type: 'relay_due' });
  F.toAdmins('Relay handover planned', `Shipment ${shipmentId}: handover code issued.`, from.booking_id);
  return handoverOf(shipmentId);
}
/** side 'giver' records seals/quantity/photos; side 'receiver' must present the handover code. The first leg ends and the second starts only when both confirmed. */
async function confirmHandover(shipmentId, side, b = {}) {
  const h = await handoverOf(shipmentId); if (!h || h.status === 'cancelled') throw new HttpError(404, 'No handover is planned for this shipment.');
  if (h.status === 'done') return h;
  if (side === 'giver') {
    if (!b.seals_before || b.qty_given == null) throw new HttpError(422, 'Seal numbers and quantity are required.');
    await run('UPDATE xb_leg_handovers SET seals_before = :sb, qty_given = :q, trailer_ref = COALESCE(:t, trailer_ref), photos = COALESCE(:p, photos), giver_signature = COALESCE(:sg, giver_signature), giver_confirmed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = :id',
      { sb: String(b.seals_before), q: Number(b.qty_given), t: b.trailer_ref || null, p: b.photos ? JSON.stringify(b.photos) : null, sg: sig(b.signature), id: h.id });
  } else if (side === 'receiver') {
    const sg = sig(b.signature); if (!sg && String(b.handover_code || '') !== h.handover_code) throw new HttpError(422, 'Provide the correct handover code or a signature.');
    if (b.handover_code && String(b.handover_code) !== h.handover_code) throw new HttpError(422, 'The handover code is not correct.');
    if (b.qty_received == null) throw new HttpError(422, 'Quantity check is required.');
    await run('UPDATE xb_leg_handovers SET seals_after = :sa, qty_received = :q, receiver_signature = COALESCE(:sg, receiver_signature), receiver_confirmed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = :id', { sa: b.seals_after ? String(b.seals_after) : null, q: Number(b.qty_received), sg: sg, id: h.id });
  } else throw new HttpError(422, 'side must be giver or receiver.');
  const [n] = await q('SELECT * FROM xb_leg_handovers WHERE id = :id', { id: h.id });
  if (n.giver_confirmed_at && n.receiver_confirmed_at) {
    const mismatch = n.qty_given !== n.qty_received;
    await run("UPDATE xb_leg_handovers SET status = 'done', notes = :n, updated_at = CURRENT_TIMESTAMP WHERE id = :id", { n: mismatch ? `Quantity mismatch: gave ${n.qty_given}, received ${n.qty_received}` : null, id: h.id });
    await run("UPDATE xb_shipment_legs SET status = 'done', updated_at = CURRENT_TIMESTAMP WHERE id = :id", { id: h.from_leg_id });
    await run("UPDATE xb_shipment_legs SET status = 'active', updated_at = CURRENT_TIMESTAMP WHERE id = :id", { id: h.to_leg_id });
    await run(`INSERT INTO xb_border_events (shipment_id, leg_id, type, event_time, server_time, evidence, actor, idempotency_key, created_at, updated_at) VALUES (:s,:l,'RELAY_HANDOVER_DONE',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,:e,'system',:k,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
      { s: shipmentId, l: h.to_leg_id, e: JSON.stringify({ handover_id: h.id, mismatch }), k: `handover-${h.id}` });
  }
  return handoverOf(shipmentId);
}
module.exports.handoverOf = handoverOf; module.exports.planHandover = planHandover; module.exports.confirmHandover = confirmHandover;
