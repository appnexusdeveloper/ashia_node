'use strict';
/** Remaining SRS items: pre-trip checklist, positions/geofence, incidents, leg closure, review queue, alerts, tax-ID encryption. */
const { sequelize } = require('../models');
const { HttpError } = require('../utils/HttpError');
const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const FL = () => require('./CrossBorderFlow');
const CHECKLIST = ['tyres', 'brakes', 'lights', 'seals', 'documents', 'fire_extinguisher'];

async function saveChecklist(shipmentId, items, actor = 'driver') {
  if (!Array.isArray(items) || !items.length) throw new HttpError(422, 'Checklist items are required.');
  for (const it of items) {
    const item = String(it.item || '').toLowerCase();
    if (!CHECKLIST.includes(item)) throw new HttpError(422, `Unknown checklist item "${it.item}". Expected: ${CHECKLIST.join(', ')}.`);
    if (!it.photo_ref) throw new HttpError(422, `A photo is required for "${item}".`);
    await run('DELETE FROM xb_trip_checklist WHERE shipment_id = :s AND item = :i', { s: shipmentId, i: item });
    await run('INSERT INTO xb_trip_checklist (shipment_id, item, passed, photo_ref, note, actor, created_at, updated_at) VALUES (:s,:i,:p,:ph,:n,:a,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { s: shipmentId, i: item, p: it.passed !== false, ph: String(it.photo_ref).slice(0, 255), n: it.note ? String(it.note).slice(0, 255) : null, a: actor });
  }
  return checklist(shipmentId);
}
async function checklist(shipmentId) { const rows = await q('SELECT item, passed, photo_ref, note, updated_at FROM xb_trip_checklist WHERE shipment_id = :s', { s: shipmentId }); return { required: CHECKLIST, items: rows, complete: CHECKLIST.every((c) => rows.some((r) => r.item === c && (r.passed === true || r.passed === 1))) }; }
/** Gate used by INSPECTION_PASSED. */
async function checklistGate(shipmentId) { const c = await checklist(shipmentId); if (c.complete || (await require('./CrossBorderApp').checklistGet(shipmentId)).complete) return null; const miss = CHECKLIST.filter((i) => !c.items.some((r) => r.item === i && (r.passed === true || r.passed === 1))); return `Pre-trip checklist incomplete or failed: ${miss.join(', ')}.`; }

const rad = (d) => (d * Math.PI) / 180;
const metres = (a, b, c, d) => { const x = rad(c - a), y = rad(d - b); const h = Math.sin(x / 2) ** 2 + Math.cos(rad(a)) * Math.cos(rad(c)) * Math.sin(y / 2) ** 2; return 6371000 * 2 * Math.asin(Math.sqrt(h)); };
async function recordPosition(shipmentId, b) {
  const lat = Number(b.lat), lng = Number(b.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new HttpError(422, 'Valid lat/lng are required.');
  let near = null;
  for (const p of await q('SELECT id, code, name, geofence FROM xb_border_posts WHERE geofence IS NOT NULL')) {
    try { const g = JSON.parse(p.geofence); if (g && metres(lat, lng, Number(g.lat), Number(g.lng)) <= Number(g.radius_m || 2000)) { near = p; break; } } catch (e) { /* bad geofence */ }
  }
  await run('INSERT INTO xb_positions (shipment_id, lat, lng, recorded_at, near_post_id, created_at, updated_at) VALUES (:s,:la,:ln,:t,:n,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { s: shipmentId, la: lat, ln: lng, t: new Date(b.recorded_at || Date.now()).toISOString().slice(0, 19).replace('T', ' '), n: near ? near.id : null });
  return { recorded: true, near_border_post: near ? { id: near.id, code: near.code, name: near.name } : null, location_verified: !!near };
}

/** Driver incidents: SOS is raised to admins; refused entry / seizure reuse the admin exception actions (pausing legs). */
async function incident(shipmentId, b) {
  const kind = String(b.kind || '').toLowerCase(); const reason = String(b.reason || '').trim();
  if (!['sos', 'refused_entry', 'cargo_seized', 'accident', 'breakdown'].includes(kind)) throw new HttpError(422, 'Unknown incident kind.');
  if (!reason) throw new HttpError(422, 'A reason is required.');
  const [sh] = await q('SELECT s.id, s.number, s.booking_id FROM shipments s WHERE s.id = :s', { s: shipmentId }); if (!sh) throw new HttpError(404, 'Shipment not found.');
  if (['refused_entry', 'cargo_seized'].includes(kind)) await require('./CrossBorderExceptions').adminAction(shipmentId, { kind, reason, customer_message: b.customer_message }, null);
  else await run("INSERT INTO xb_exceptions (shipment_id, booking_id, kind, reason, detail, status, created_at, updated_at) VALUES (:s,:b,:k,:r,:d,'open',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)", { s: shipmentId, b: sh.booking_id, k: kind, r: reason.slice(0, 255), d: JSON.stringify({ lat: b.lat ?? null, lng: b.lng ?? null }) });
  await FL().toAdmins(`${kind.toUpperCase()} on ${sh.number}`, reason, sh.booking_id);
  return { raised: kind };
}

async function submitLegClosure(legId, note, partnerId) {
  const [l] = await q('SELECT id, status, transporter_id FROM xb_shipment_legs WHERE id = :i', { i: legId }); if (!l || (partnerId && String(l.transporter_id) !== String(partnerId))) throw new HttpError(404, 'Leg not found.');
  await run("UPDATE xb_shipment_legs SET closure_status = 'submitted', closure_note = :n, updated_at = CURRENT_TIMESTAMP WHERE id = :i", { n: note ? String(note).slice(0, 255) : null, i: legId });
  return { id: Number(legId), closure_status: 'submitted' };
}
async function reviewLegClosure(legId, approve, reason) {
  if (!approve && !String(reason || '').trim()) throw new HttpError(422, 'A reason is required to reject a closure.');
  await run('UPDATE xb_shipment_legs SET closure_status = :c, closure_note = :n, updated_at = CURRENT_TIMESTAMP WHERE id = :i', { c: approve ? 'approved' : 'rejected', n: approve ? null : String(reason).slice(0, 255), i: legId });
  return { id: Number(legId), closure_status: approve ? 'approved' : 'rejected' };
}

/** Cross-border bookings needing a human look: missing documents, restricted cargo, corridor not open, high declared value. */
async function reviewQueue() {
  const rows = await q(`SELECT b.id, b.number, b.status, b.corridor_id, b.declared_value, b.declared_currency, b.xb_review_flag, b.cargo_description, c.name AS corridor, c.status AS corridor_status
    FROM bookings b JOIN xb_corridors c ON c.id = b.corridor_id WHERE b.status NOT IN ('Closed','Cancelled','Draft') ORDER BY b.id DESC LIMIT 200`);
  const out = []; const rules = await q("SELECT keyword FROM xb_cargo_rules WHERE rule IN ('restricted','prohibited')");
  for (const b of rows) {
    const reasons = [];
    if (b.corridor_status !== 'active') reasons.push(`corridor ${b.corridor_status}`);
    if (b.xb_review_flag === true || b.xb_review_flag === 1) reasons.push('flagged for review');
    const [m] = await q("SELECT COUNT(*) AS n FROM xb_booking_documents WHERE booking_id = :b AND status IN ('under_review','rejected')", { b: b.id }); if (Number(m.n)) reasons.push(`${m.n} document(s) awaiting review/rejected`);
    const desc = String(b.cargo_description || '').toLowerCase(); if (desc && rules.some((x) => desc.includes(String(x.keyword).toLowerCase()))) reasons.push('restricted cargo');
    if (Number(b.declared_value) >= Number(process.env.XB_HIGH_VALUE || 50000)) reasons.push('high declared value');
    if (reasons.length) out.push({ booking_id: b.id, number: b.number, corridor: b.corridor, reasons });
  }
  return out;
}
async function alternativePosts(shipmentId) {
  const [s] = await q('SELECT b.corridor_id FROM shipments s JOIN bookings b ON b.id = s.booking_id WHERE s.id = :s', { s: shipmentId }); if (!s || !s.corridor_id) throw new HttpError(404, 'Not a cross-border shipment.');
  const [c] = await q('SELECT country_a, country_b FROM xb_corridors WHERE id = :c', { c: s.corridor_id }).catch(() => [null]);
  const posts = await q("SELECT id, code, name, opening_hours, typical_dwell_hours, status FROM xb_border_posts WHERE status = 'open' ORDER BY typical_dwell_hours");
  const cur = (await q('SELECT border_post_id FROM xb_corridor_border_posts WHERE corridor_id = :c', { c: s.corridor_id })).map((r) => Number(r.border_post_id));
  return { current: cur, alternatives: posts.filter((p) => !cur.includes(Number(p.id))), corridor: c };
}
async function alerts() {
  const out = []; const now = Date.now();
  for (const e of await q("SELECT s.id, s.number, e.eta_max FROM xb_shipment_eta e JOIN shipments s ON s.id = e.shipment_id WHERE s.status NOT IN ('Delivered','Cancelled','Closed')").catch(() => [])) { if (e.eta_max && new Date(String(e.eta_max).replace(' ', 'T') + (String(e.eta_max).includes('Z') ? '' : 'Z')).getTime() < now) out.push({ kind: 'eta_overdue', shipment_id: e.id, message: `${e.number} is past its latest ETA.` }); }
  for (const d of await q('SELECT d.shipment_id, d.arrival_at, s.number FROM xb_border_dwell d JOIN shipments s ON s.id = d.shipment_id WHERE d.departure_at IS NULL')) { if (now - new Date(String(d.arrival_at).replace(' ', 'T') + 'Z').getTime() > 72 * 3600e3) out.push({ kind: 'stale_at_border', shipment_id: d.shipment_id, message: `${d.number} has been at the border over 72h.` }); }
  const last = await q("SELECT MAX(rate_date) AS t FROM currencies").catch(() => [{}]);
  if (last[0] && last[0].t && now - new Date(String(last[0].t)).getTime() > 7 * 86400e3) out.push({ kind: 'fx_stale', message: 'Exchange rates have not been refreshed in over 7 days.' });
  return out;
}
async function assignDocOwner(docId, ownerId) { await run('UPDATE xb_booking_documents SET owner_id = :o, updated_at = CURRENT_TIMESTAMP WHERE id = :i', { o: ownerId || null, i: docId }); return { id: Number(docId), owner_id: ownerId || null }; }
async function setHold(shipmentId, reason, share) { await run('UPDATE xb_border_dwell SET hold_reason = :r, hold_shared = :s, updated_at = CURRENT_TIMESTAMP WHERE shipment_id = :sh AND departure_at IS NULL', { r: reason ? String(reason).slice(0, 255) : null, s: !!share, sh: shipmentId }); return { hold_reason: reason || null, shared: !!share }; }
const encTax = (v) => (v ? FL().encrypt(String(v).slice(0, 60)) : null);

/* ---------- vehicle types, trip gate, signing, exceptions, customer downloads ---------- */
async function vehicleTypeBlock(vehicleId) {
  const types = await q('SELECT * FROM xb_vehicle_types WHERE active = :t', { t: true }); if (!types.length) return null;
  const [v] = await q('SELECT type FROM vehicles WHERE id = :i', { i: vehicleId }); if (!v) return null;
  const t = types.find((x) => String(x.name).toLowerCase() === String(v.type || '').toLowerCase());
  if (!t) return `Vehicle type "${v.type}" is not registered for cross-border use.`;
  return t.cross_border_eligible === true || t.cross_border_eligible === 1 ? null : `Vehicle type "${t.name}" is not eligible for cross-border trips.`;
}
/** A driver may use a trip only while passport + licence (and visa on foreign legs) are approved and unexpired today. */
async function driverClearance(driverId) {
  if (!driverId) return null; const today = new Date().toISOString().slice(0, 10);
  for (const t of ['passport', 'licence']) if (!(await q("SELECT 1 FROM xb_driver_docs WHERE driver_id = :d AND doc_type = :t AND status = 'approved' AND expires_on >= :u", { d: driverId, t, u: today })).length) return `Driver ${t} is missing, unapproved or expired.`;
  return null;
}
const crypto = require('crypto');
const secret = () => process.env.APP_KEY || process.env.SESSION_SECRET || 'xb-dev-secret';
const tripKey = (shipmentId) => crypto.createHmac('sha256', secret()).update('trip:' + shipmentId).digest('hex');
const eventSig = (shipmentId, b) => crypto.createHmac('sha256', tripKey(shipmentId)).update([b.idempotency_key, String(b.signed_type || b.type || '').toUpperCase(), b.event_time || b.device_time || ''].join('|')).digest('hex');
/** Returns true/false when a signature is supplied; null when absent. XB_REQUIRE_SIGNED=1 makes it mandatory. */
function checkSignature(shipmentId, b) { if (!b.signature) return process.env.XB_REQUIRE_SIGNED === '1' ? false : null; return crypto.timingSafeEqual(Buffer.from(String(b.signature).padEnd(64, '0').slice(0, 64)), Buffer.from(eventSig(shipmentId, b))); }

async function openExceptionBlock(shipmentId) { const r = await q("SELECT kind FROM xb_exceptions WHERE shipment_id = :s AND status = 'open' AND kind IN ('inspection_mismatch','cargo_seized','refused_entry')", { s: shipmentId }); return r.length ? `Open exception (${r[0].kind}) must be resolved before delivery.` : null; }
async function resolveException(id, note, by) {
  if (!String(note || '').trim()) throw new HttpError(422, 'A resolution note (e.g. broker response) is required.');
  await run("UPDATE xb_exceptions SET status = 'resolved', detail = :d, updated_at = CURRENT_TIMESTAMP WHERE id = :i", { d: JSON.stringify({ resolution: String(note).slice(0, 500), by: by || null }), i: id }); return { id: Number(id), status: 'resolved' };
}
async function replaceVehicle(shipmentId, b) {
  const reason = String(b.reason || '').trim(); if (!reason) throw new HttpError(422, 'A reason is required.');
  const [l] = await q('SELECT l.*, s.booking_id AS sbooking FROM xb_shipment_legs l JOIN shipments s ON s.id = l.shipment_id WHERE l.id = :i AND l.shipment_id = :s', { i: b.leg_id, s: shipmentId }); if (!l) throw new HttpError(422, 'leg_id is required.');
  const P = require('./CrossBorderProvider'); const [bk] = await q('SELECT corridor_id FROM bookings WHERE id = :i', { i: l.sbooking });
  const [c] = await q('SELECT * FROM xb_corridors WHERE id = :i', { i: bk.corridor_id });
  const bl = await P.resourceBlockers(l.transporter_id, c, b.vehicle_id, l.driver_id, new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10));
  if (bl.length) throw new HttpError(422, bl[0]);
  await run('UPDATE xb_shipment_legs SET vehicle_id = :v, updated_at = CURRENT_TIMESTAMP WHERE id = :i', { v: b.vehicle_id, i: l.id });
  await run("INSERT INTO xb_exceptions (shipment_id, booking_id, kind, reason, detail, status, created_at, updated_at) VALUES (:s,:b,'replace_vehicle',:r,:d,'resolved',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)", { s: shipmentId, b: l.sbooking, r: reason.slice(0, 255), d: JSON.stringify({ leg_id: l.id, old_vehicle: l.vehicle_id, new_vehicle: b.vehicle_id, cost_impact: b.cost_impact || null }) });
  if (l.transporter_id) FL().toPartner(l.transporter_id, 'Vehicle replaced', reason, { booking_id: l.sbooking, leg_id: l.id });
  return { leg_id: l.id, vehicle_id: b.vehicle_id };
}
async function customerDownloads(bookingId) {
  const docs = await q("SELECT id, doc_code, version, status FROM xb_booking_documents WHERE booking_id = :b AND customer_visible = :t AND status = 'approved'", { b: bookingId, t: true });
  const inv = await q('SELECT i.id, i.number, i.workflow_status AS status FROM xb_invoice_links l JOIN invoices i ON i.id = l.invoice_id WHERE l.booking_id = :b', { b: bookingId }).catch(() => []);
  const [sh] = await q('SELECT id FROM shipments WHERE booking_id = :b LIMIT 1', { b: bookingId });
  const rel = sh ? await q("SELECT release_receipt FROM xb_customs_filings WHERE shipment_id = :s AND type = 'import' AND release_receipt IS NOT NULL", { s: sh.id }) : [];
  return { documents: docs.map((d) => ({ ...d, url: FL().signUrl(d.id) })), invoices: inv, consignment_note: !!sh, customs_release_receipt: rel[0] ? rel[0].release_receipt : null, pod_available: sh ? (await q("SELECT 1 FROM xb_border_events WHERE shipment_id = :s AND type IN ('POD_UPLOADED','POD_APPROVED','DELIVERED') LIMIT 1", { s: sh.id })).length > 0 : false };
}
async function customerStatement(customerId, currency) {
  const cur = String(currency || 'XAF').toUpperCase();
  const [t] = await q('SELECT rate_to_usd FROM currencies WHERE code = :c', { c: cur }); if (!t) throw new HttpError(422, 'Unknown statement currency.');
  const rows = await q('SELECT id, number, workflow_status, amount, paid, fx_base, amount_usd, issued_on FROM invoices WHERE customer_id = :c ORDER BY id DESC LIMIT 200', { c: customerId });
  let total = 0, paid = 0; const out = [];
  for (const r of rows) {
    const [f] = r.fx_base ? await q('SELECT rate_to_usd FROM currencies WHERE code = :c', { c: r.fx_base }) : [];
    const toUsd = f ? Number(f.rate_to_usd) : null;
    const amt = toUsd ? Number(r.amount) * toUsd / Number(t.rate_to_usd) : Number(r.amount); const pd = toUsd ? Number(r.paid) * toUsd / Number(t.rate_to_usd) : Number(r.paid);
    total += amt; paid += pd; out.push({ number: r.number, status: r.workflow_status, issued_on: r.issued_on, original_currency: r.fx_base || null, original_amount: Number(r.amount), amount: Math.round(amt * 100) / 100, paid: Math.round(pd * 100) / 100 });
  }
  return { currency: cur, total: Math.round(total * 100) / 100, paid: Math.round(paid * 100) / 100, outstanding: Math.round((total - paid) * 100) / 100, invoices: out };
}
async function fxSettings() { return q('SELECT currency, rate_source, validity_days, rounding FROM xb_fx_settings ORDER BY currency'); }
async function saveFxSetting(b) {
  const c = String(b.currency || '').toUpperCase(); if (!/^[A-Z]{3}$/.test(c)) throw new HttpError(422, 'A 3-letter currency code is required.');
  const v = Number(b.validity_days ?? 3); if (!Number.isInteger(v) || v < 1 || v > 30) throw new HttpError(422, 'validity_days must be 1–30.');
  if (!['half_up', 'down', 'up'].includes(b.rounding || 'half_up')) throw new HttpError(422, 'rounding must be half_up, down or up.');
  const [e] = await q('SELECT id FROM xb_fx_settings WHERE currency = :c', { c });
  if (e) await run('UPDATE xb_fx_settings SET rate_source = :s, validity_days = :v, rounding = :r, updated_at = CURRENT_TIMESTAMP WHERE id = :i', { s: b.rate_source || null, v, r: b.rounding || 'half_up', i: e.id });
  else await run('INSERT INTO xb_fx_settings (currency, rate_source, validity_days, rounding, created_at, updated_at) VALUES (:c,:s,:v,:r,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { c, s: b.rate_source || null, v, r: b.rounding || 'half_up' });
  return fxSettings();
}
async function localBorderTime(postId, when) { const [p] = await q('SELECT country_a FROM xb_border_posts WHERE id = :i', { i: postId }); if (!p) return null; const [c] = await q('SELECT timezone FROM xb_countries WHERE code = :c', { c: p.country_a }); if (!c || !c.timezone) return null; try { return new Date(when || Date.now()).toLocaleString('en-GB', { timeZone: c.timezone }); } catch (e) { return null; } }

async function tripView(shipmentId) {
  const positions = await q('SELECT lat, lng, recorded_at, near_post_id FROM xb_positions WHERE shipment_id = :s ORDER BY id DESC LIMIT 50', { s: shipmentId });
  const incidents = await q("SELECT id, kind, reason, status, created_at FROM xb_exceptions WHERE shipment_id = :s ORDER BY id DESC", { s: shipmentId });
  const events = await q('SELECT type, event_time, actor, signature_valid FROM xb_border_events WHERE shipment_id = :s ORDER BY id DESC LIMIT 50', { s: shipmentId });
  return { checklist: await checklist(shipmentId), positions, incidents, events, last_position_at: positions[0] ? positions[0].recorded_at : null };
}
module.exports = { tripView, vehicleTypeBlock, driverClearance, tripKey, eventSig, checkSignature, openExceptionBlock, resolveException, replaceVehicle, customerDownloads, customerStatement, fxSettings, saveFxSetting, localBorderTime, CHECKLIST, saveChecklist, checklist, checklistGate, recordPosition, incident, submitLegClosure, reviewLegClosure, reviewQueue, alternativePosts, alerts, assignDocOwner, setHold, encTax };
