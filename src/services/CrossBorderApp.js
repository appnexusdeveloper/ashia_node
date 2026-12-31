'use strict';
/**
 * Mobile-app adapter for the cross-border module (customer / transporter / driver apps).
 * Thin layer over the CrossBorder* services: maps the field names the apps send and read onto the xb_* tables.
 * Customers never receive provider cost, payout or margin from anything in here.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sequelize } = require('../models');
const { ApiError } = require('../utils/apiResponse');
const { HttpError } = require('../utils/HttpError');
const config = require('../config');
const X = require('./CrossBorder');
const O = require('./CrossBorderOps');
const P = require('./CrossBorderProvider');
const CH = require('./CrossBorderCharges');
const DC = require('./CrossBorderDocs');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const today = () => new Date().toISOString().slice(0, 10);
const ymd = (v) => (v ? String(v).slice(0, 10) : null);
const parse = (v, d = {}) => { if (v && typeof v === 'object') return v; try { return v ? JSON.parse(v) : d; } catch (e) { return d; } };

/** Run a service call and turn its HttpError into the API's ApiError (so the {success:false,message,errors} envelope is kept). */
const guard = async (fn) => { try { return await fn(); } catch (e) { if (e instanceof HttpError && !(e instanceof ApiError)) throw new ApiError(e.status || 422, e.message, {}, e.status === 409 ? 'CONFLICT' : undefined); throw e; } };

/* ---------- small kind-keyed record store ---------- */
async function recGet(kind, refType, refId) { const [r] = await q('SELECT * FROM xb_app_records WHERE kind = :k AND ref_type = :t AND ref_id = :i ORDER BY id DESC LIMIT 1', { k: kind, t: refType, i: refId }); return r ? parse(r.data) : null; }
async function recSet(kind, refType, refId, data) {
  const [r] = await q('SELECT id FROM xb_app_records WHERE kind = :k AND ref_type = :t AND ref_id = :i LIMIT 1', { k: kind, t: refType, i: refId });
  if (r) await run('UPDATE xb_app_records SET data = :d, updated_at = CURRENT_TIMESTAMP WHERE id = :id', { d: JSON.stringify(data), id: r.id });
  else await run('INSERT INTO xb_app_records (kind, ref_type, ref_id, data, created_at, updated_at) VALUES (:k,:t,:i,:d,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { k: kind, t: refType, i: refId, d: JSON.stringify(data) });
  return data;
}

/* ---------- uploads (multer memory files -> private storage) ---------- */
const EXT = { pdf: 'pdf', png: 'png', jpg: 'jpg', jpeg: 'jpg', webp: 'webp' };
function saveFiles(req, { optional = true, scope = 'xb' } = {}) {
  const fl = (Array.isArray(req.files) ? req.files : []);
  if (!fl.length) { if (optional) return []; throw new ApiError(422, 'The given data was invalid.', { file: ['The file field is required (send multipart/form-data).'] }); }
  return fl.map((f) => {
    const ext = EXT[path.extname(f.originalname || '').slice(1).toLowerCase()];
    if (!ext) throw new ApiError(422, 'The given data was invalid.', { file: ['Only pdf, png, jpg and webp files are accepted.'] });
    if (!f.size) throw new ApiError(422, 'The given data was invalid.', { file: ['The file is empty.'] });
    const rel = `${scope}/${crypto.randomBytes(12).toString('hex')}.${ext}`; const abs = path.join(config.paths.storage, 'app', 'private', ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, f.buffer);
    return { ref: rel, name: path.basename(f.originalname || 'file').slice(0, 120), size: f.size, field: f.fieldname };
  });
}

/* ---------- 1. support settings ---------- */
async function supportContact() {
  const S = require('./SystemSettings'); const e = process.env; let a = {}; try { a = await S.all(); } catch (x) { a = {}; }
  const d = { email: a['contact.support_email'] || e.SUPPORT_EMAIL || null, phone: a['contact.support_phone'] || e.SUPPORT_PHONE || null, whatsapp: a['contact.support_whatsapp'] || e.SUPPORT_WHATSAPP || null, hours: a['contact.support_hours'] || e.SUPPORT_HOURS || null };
  return { ...d, configured: !!(d.email || d.phone || d.whatsapp) };
}
const faqShape = (rows) => (rows || []).map((r) => { const qq = r.q || r.question; const aa = r.a || r.answer; return { ...r, q: qq, a: aa, question: qq, answer: aa }; });

/* ---------- 2. corridors, documents, permit types ---------- */
async function corridorsList(query = {}) {
  const rows = (await X.corridors({ origin: query.origin, destination: query.destination })).filter((c) => ['active', 'conditional', 'review'].includes(c.status));
  const imp = await q("SELECT DISTINCT corridor_id FROM xb_document_requirements WHERE corridor_id IS NOT NULL AND (doc_code LIKE 'IMPORT%' OR doc_code LIKE '%IMPORT_PERMIT%' OR doc_code LIKE '%IMPORT_LICEN%')");
  const needs = new Set(imp.map((r) => String(r.corridor_id)));
  return rows.map((c) => ({ id: c.id, name: c.name, origin_country: c.origin_country, destination_country: c.destination_country, status: c.status, status_reason: c.status === 'active' ? null : c.status_reason || null, requires_import_permit: !!c.requires_import_permit || needs.has(String(c.id)) }));
}
async function documentRequirements({ corridor, cargo }) {
  return (await X.documentRequirements({ corridor, cargo })).map((r) => ({ code: r.doc_code, name: r.name, required: !!r.mandatory, source: r.source || null, authority: r.authority || null, effective_from: ymd(r.effective_from), last_verified_on: ymd(r.last_verified_on) }));
}
const permitTypes = async () => (await X.permitTypes()).map((t) => ({ code: t.code, name: t.name }));

/* ---------- partner: corridors, permits, travel documents ---------- */
const APPROVAL = { pending: 'pending', approved: 'approved', rejected: 'rejected', active: 'approved', suspended: 'suspended' };
async function partnerCorridors(tid) {
  return (await q('SELECT pc.status, c.id, c.name, c.origin_country, c.destination_country FROM xb_provider_corridors pc JOIN xb_corridors c ON c.id = pc.corridor_id WHERE pc.transporter_id = :t ORDER BY c.name', { t: tid }))
    .map((r) => ({ id: r.id, name: r.name, origin_country: r.origin_country, destination_country: r.destination_country, approval_status: APPROVAL[r.status] || r.status }));
}
async function applyCorridor(tid, corridorId) { await guard(() => P.declareCorridor(tid, corridorId)); return partnerCorridors(tid); }

const docStatus = (exp, st) => { const d = Math.ceil((new Date(`${ymd(exp)}T00:00:00Z`) - new Date(`${today()}T00:00:00Z`)) / 864e5); const expired = d < 0; return { status: expired ? 'expired' : (st === 'rejected' ? 'rejected' : (st === 'approved' ? 'valid' : 'pending')), blocks_assignment: expired || st === 'rejected', days_left: d }; };
const permitRow = (r) => ({ id: r.id, permit_type: r.code, permit_type_name: r.type_name, number: r.number, issuing_country: r.issuing_country || r.countries || null, expiry_date: ymd(r.expires_on), has_file: !!r.file_ref, ...docStatus(r.expires_on, r.status) });
async function permitTypeId(code) { const [t] = await q('SELECT id FROM xb_permit_types WHERE code = :c OR id = :i', { c: String(code || ''), i: Number(code) || 0 }); if (!t) throw new ApiError(422, 'The given data was invalid.', { permit_type: ['Unknown permit type.'] }); return t.id; }
function permitBody(b) { const e = {}; for (const k of ['permit_type', 'number', 'expiry_date']) if (!String(b[k] || '').trim()) e[k] = [`The ${k.replace(/_/g, ' ')} field is required.`]; if (Object.keys(e).length) throw new ApiError(422, 'The given data was invalid.', e); }

const providerPermits = async (tid) => (await q('SELECT pp.*, t.code, t.name AS type_name FROM xb_provider_permits pp JOIN xb_permit_types t ON t.id = pp.permit_type_id WHERE pp.transporter_id = :t ORDER BY pp.expires_on', { t: tid })).map(permitRow);
async function addProviderPermit(tid, b, files) {
  permitBody(b); const typeId = await permitTypeId(b.permit_type);
  await guard(() => P.addProviderPermit(tid, { permit_type_id: typeId, number: b.number, issuing_country: b.issuing_country, expires_on: b.expiry_date }));
  const [row] = await q('SELECT id FROM xb_provider_permits WHERE transporter_id = :t ORDER BY id DESC LIMIT 1', { t: tid });
  if (files && files[0] && row) await run('UPDATE xb_provider_permits SET file_ref = :f WHERE id = :i', { f: files[0].ref, i: row.id });
  return (await providerPermits(tid)).find((x) => x.id === row.id);
}
async function vehiclePermits(tid, vid) {
  const [v] = await q('SELECT id FROM vehicles WHERE id = :i AND transporter_id = :t', { i: vid, t: tid }); if (!v) throw new ApiError(404, 'Vehicle not found.');
  return (await q('SELECT vp.*, t.code, t.name AS type_name FROM xb_vehicle_permits vp JOIN xb_permit_types t ON t.id = vp.permit_type_id WHERE vp.vehicle_id = :v AND vp.transporter_id = :t ORDER BY vp.expires_on', { v: vid, t: tid })).map(permitRow);
}
async function addVehiclePermit(tid, vid, b, files) {
  permitBody(b); const typeId = await permitTypeId(b.permit_type);
  await guard(() => P.addVehiclePermit(tid, vid, { permit_type_id: typeId, number: b.number, countries: b.issuing_country, expires_on: b.expiry_date }));
  const [row] = await q('SELECT id FROM xb_vehicle_permits WHERE vehicle_id = :v ORDER BY id DESC LIMIT 1', { v: vid });
  if (files && files[0] && row) await run('UPDATE xb_vehicle_permits SET file_ref = :f WHERE id = :i', { f: files[0].ref, i: row.id });
  return (await vehiclePermits(tid, vid)).find((x) => x.id === row.id);
}
const DOC_IN = { passport: 'passport', visa: 'visa', licence_class: 'licence', licence: 'licence' }; const DOC_OUT = { passport: 'passport', visa: 'visa', licence: 'licence_class' };
const driverDocRow = (r) => ({ id: r.id, document_type: DOC_OUT[r.doc_type] || r.doc_type, number: require('./CrossBorderFlow').mask(r.number), issuing_country: r.issuing_country || r.countries || null, licence_class: r.licence_class || null, expiry_date: ymd(r.expires_on), ...docStatus(r.expires_on, r.status) });
async function driverDocs(tid, did) {
  const [d] = await q('SELECT id FROM drivers WHERE id = :i AND transporter_id = :t', { i: did, t: tid }); if (!d) throw new ApiError(404, 'Driver not found.');
  return (await q('SELECT * FROM xb_driver_docs WHERE driver_id = :d AND transporter_id = :t ORDER BY expires_on', { d: did, t: tid })).map(driverDocRow);
}
async function addDriverDoc(tid, did, b, files) {
  const type = DOC_IN[b.document_type]; if (!type) throw new ApiError(422, 'The given data was invalid.', { document_type: ['document_type must be passport, visa or licence_class.'] });
  const e = {}; for (const k of ['number', 'expiry_date']) if (!String(b[k] || '').trim()) e[k] = [`The ${k.replace(/_/g, ' ')} field is required.`]; if (type === 'licence' && !String(b.licence_class || '').trim()) e.licence_class = ['The licence class field is required.']; if (Object.keys(e).length) throw new ApiError(422, 'The given data was invalid.', e);
  await guard(() => P.addDriverDoc(tid, did, { doc_type: type, number: b.number, countries: b.issuing_country, licence_class: b.licence_class, expires_on: b.expiry_date }));
  const [row] = await q('SELECT id FROM xb_driver_docs WHERE driver_id = :d ORDER BY id DESC LIMIT 1', { d: did });
  await run('UPDATE xb_driver_docs SET issuing_country = :c, file_ref = COALESCE(:f, file_ref) WHERE id = :i', { c: b.issuing_country ? String(b.issuing_country).toUpperCase().slice(0, 2) : null, f: files && files[0] ? files[0].ref : null, i: row.id });
  return (await driverDocs(tid, did)).find((x) => x.id === row.id);
}

/* ---------- customer booking ---------- */
const RESP = ['customer', 'consignee', 'ashia_broker', 'transporter'];
/** Cross-border fields of the international booking PATCH. Saved on the booking row; customs_responsibility{export,transit,import} is kept in full. */
async function saveBookingFields(bookingId, b) {
  const set = []; const r = { i: bookingId };
  if (b.corridor_id != null && b.corridor_id !== '') { const [c] = await q('SELECT id FROM xb_corridors WHERE id = :i', { i: b.corridor_id }); if (!c) throw new ApiError(422, 'The given data was invalid.', { corridor_id: ['Unknown corridor.'] }); set.push('corridor_id = :c'); r.c = c.id; }
  if (b.customs_responsibility != null) {
    const cr = typeof b.customs_responsibility === 'object' ? b.customs_responsibility : { import: b.customs_responsibility };
    for (const k of ['export', 'transit', 'import']) if (cr[k] != null && !RESP.includes(cr[k])) throw new ApiError(422, 'The given data was invalid.', { [`customs_responsibility.${k}`]: [`Must be one of: ${RESP.join(', ')}.`] });
    await recSet('customs_responsibility', 'booking', bookingId, cr); set.push('customs_responsibility = :cr'); r.cr = String(cr.import || cr.export || cr.transit || '').slice(0, 20) || null;
  }
  if (b.declared_value != null && b.declared_value !== '') { const v = Number(b.declared_value); if (!(v >= 0)) throw new ApiError(422, 'The given data was invalid.', { declared_value: ['declared_value must be a number.'] }); set.push('declared_value = :dv'); r.dv = v; }
  if (b.declared_currency) { const c = String(b.declared_currency).toUpperCase(); if (!/^[A-Z]{3}$/.test(c)) throw new ApiError(422, 'The given data was invalid.', { declared_currency: ['A 3-letter currency is required.'] }); set.push('declared_currency = :dc'); r.dc = c; }
  if (b.consignee_tax_id != null) { set.push('consignee_tax_id = NULL', 'consignee_tax_id_enc = :tx'); r.tx = require('./CrossBorderExtra').encTax(b.consignee_tax_id); }
  if (b.import_permit_ref != null) { set.push('import_permit_ref = :ip'); r.ip = String(b.import_permit_ref).slice(0, 60) || null; }
  if (set.length) await run(`UPDATE bookings SET ${set.join(', ')} WHERE id = :i`, r);
}
async function compliance(bookingId, cargo) {
  const [bk0] = await q('SELECT corridor_id FROM bookings WHERE id = :b', { b: bookingId });
  if (bk0 && !bk0.corridor_id) return { scope: 'domestic', documents: [] };   // no corridor = domestic: international documents never apply
  const rows = await DC.checklist(bookingId, { customer: true, cargo });
  return { documents: rows.map((d) => ({ code: d.doc_code, name: d.name, status: d.status, reject_reason: d.status === 'rejected' ? (d.reason || null) : null, required: !!d.mandatory })) };
}
async function uploadComplianceDoc(bookingId, b, files) {
  const code = String(b.doc_code || b.code || '').trim(); if (!code) throw new ApiError(422, 'The given data was invalid.', { doc_code: ['The doc code field is required.'] });
  if (!files.length) throw new ApiError(422, 'The given data was invalid.', { file: ['The file field is required (send multipart/form-data).'] });
  await guard(() => DC.upload(bookingId, { doc_code: code, file_ref: files[0].ref, cargo_category: b.cargo }, 'customer'));
  return compliance(bookingId, b.cargo);
}
const chargeOut = (c) => ({ id: c.id, type: c.type, amount: Number(c.amount), currency: c.currency, money: { amount: Number(c.amount), currency: c.currency }, reason: c.reason, evidence: parse(c.evidence, {}), status: c.customer_status || c.status, customer_status: c.customer_status, created_at: c.created_at });
async function customerCharges(bookingId) { return (await CH.customerList(bookingId)).map(chargeOut); }
async function customerDecision(chargeId, bookingIdOwner, b) {
  const [c] = await q('SELECT id, booking_id FROM xb_extra_charges WHERE id = :i', { i: chargeId }); if (!c) throw new ApiError(404, 'Charge not found.');
  await bookingIdOwner(c.booking_id);
  const d = String(b.decision || ''); if (!['approve', 'reject'].includes(d)) throw new ApiError(422, 'The given data was invalid.', { decision: ['decision must be approve or reject.'] });
  const out = await guard(() => CH.customerDecide(c.id, c.booking_id, { decision: d, reason: b.reason || (d === 'reject' ? 'Rejected by customer' : null), idempotency_key: b.idempotency_key || `cust-${c.id}-${d}` }));
  return chargeOut(out);
}
/** Extends the customer quote view (never cost/margin): currency, fx rate, fx validity, inclusions, exclusions, ETA window. */
function quoteExtras(qt, view, items) {
  let fx = {}; try { fx = JSON.parse(qt.fx_snapshot || '{}'); } catch (e) { fx = {}; }
  const rb = fx[qt.base_currency] && Number(fx[qt.base_currency].rate_to_usd); const rc = fx[qt.customer_currency] && Number(fx[qt.customer_currency].rate_to_usd);
  const fxRate = qt.base_currency === qt.customer_currency ? 1 : (rb && rc ? Math.round((rb / rc) * 1e6) / 1e6 : null);
  const labels = items.filter((i) => !i.pass_through).map((i) => i.label || i.kind).filter(Boolean);
  return { ...view, total_money: { amount: Number(qt.customer_total), currency: qt.customer_currency }, currency: qt.customer_currency, fx_rate: fxRate, fx_valid_until: qt.fx_valid_until, inclusions: labels, exclusions: ['Import duties and taxes', 'Storage and demurrage beyond free days', 'Extra charges approved separately'], eta_min: qt.transit_days_min, eta_max: qt.transit_days_max };
}

/* ---------- transporter: quote lines, legs, handover, extra charges ---------- */
const QUOTE_LINES = ['freight', 'border_fees', 'transit_fees', 'tolls', 'brokerage', 'permit_costs', 'insurance_cost'];
/** Normalises the transporter quote body: execution_pattern / relay_handover_point / partner_transporter / money lines / free days / validity. */
function normalizeQuote(b) {
  const out = { ...b }; const items = [];
  for (const k of QUOTE_LINES) { const m = b[k]; if (m && typeof m === 'object' && m.amount != null && m.amount !== '') items.push({ kind: k, amount: Number(m.amount), currency: String(m.currency || 'XAF').toUpperCase() }); }
  if (items.length && !Array.isArray(b.items)) out.items = items;
  if (b.execution_pattern) out.pattern = b.execution_pattern; if (b.relay_handover_point) out.handover_point = b.relay_handover_point;
  if (b.free_days_per_border != null) out.free_days = b.free_days_per_border; if (b.border_dwell_days != null) out.expected_dwell_days = b.border_dwell_days; if (b.validity_date) out.valid_until = b.validity_date;
  if (b.waiting_rate_per_day && typeof b.waiting_rate_per_day === 'object') { out.waiting_rate = b.waiting_rate_per_day.amount; out.waiting_currency = String(b.waiting_rate_per_day.currency || 'XAF').toUpperCase(); }
  if (out.pattern && !['end_to_end', 'relay'].includes(out.pattern)) throw new ApiError(422, 'The given data was invalid.', { execution_pattern: ['execution_pattern must be end_to_end or relay.'] });
  if (out.pattern === 'relay' && !out.handover_point) throw new ApiError(422, 'The given data was invalid.', { relay_handover_point: ['A relay quotation needs a handover point.'] });
  if (items.length && out.amount == null) { const f = items.find((i) => i.kind === 'freight') || items[0]; out.amount = items.filter((i) => i.currency === f.currency).reduce((s, i) => s + i.amount, 0); out.currency = f.currency; }
  out.xb_extras = { execution_pattern: out.pattern || null, relay_handover_point: out.handover_point || null, partner_transporter: b.partner_transporter || null, lines: items, free_days_per_border: b.free_days_per_border ?? null, transit_days: b.transit_days ?? null, border_dwell_days: b.border_dwell_days ?? null, validity_date: b.validity_date || null, waiting_rate_per_day: b.waiting_rate_per_day || null };
  return out;
}
const closureOf = (l) => ({ closure_status: l.closure_status || null, closure_rejection_reason: l.closure_status === 'rejected' ? l.closure_note || null : null });
/** Job (marketplace load) of this transporter -> shipment id. */
async function jobShipment(tid, jobId) {
  const [l] = await q('SELECT l.shipment_id, l.booking_id FROM marketplace_loads l JOIN marketplace_bids b ON b.id = l.awarded_bid_id WHERE l.id = :i AND b.transporter_id = :t', { i: jobId, t: tid }); if (!l) throw new ApiError(404, 'Job not found.');
  let sid = l.shipment_id; if (!sid && l.booking_id) { const [s] = await q('SELECT id FROM shipments WHERE booking_id = :b ORDER BY id DESC LIMIT 1', { b: l.booking_id }); sid = s && s.id; }
  if (!sid) return null; return sid;
}
async function legOwned(tid, legId) { const [l] = await q('SELECT l.*, s.booking_id AS sbooking FROM xb_shipment_legs l JOIN shipments s ON s.id = l.shipment_id WHERE l.id = :i', { i: legId }); if (!l || String(l.transporter_id) !== String(tid)) throw new ApiError(404, 'Leg not found.'); return l; }
async function legsOfJob(tid, jobId) {
  const sid = await jobShipment(tid, jobId); if (!sid) return [];
  const rows = await q(`SELECT l.*, p.name AS post_name, v.plate AS vplate, d.name AS dname FROM xb_shipment_legs l LEFT JOIN xb_border_posts p ON p.id = l.border_post_id LEFT JOIN vehicles v ON v.id = l.vehicle_id LEFT JOIN drivers d ON d.id = l.driver_id WHERE l.shipment_id = :s ORDER BY l.seq`, { s: sid });
  return rows.map((l) => { const mine = String(l.transporter_id) === String(tid); return { id: l.id, leg_type: l.leg_type, from: l.from_location, to: l.to_location, border_post: l.post_name || null, status: mine ? (l.assignment_status === 'pending' ? 'pending' : (l.assignment_status === 'unassigned' ? l.status : l.assignment_status === 'accepted' && l.status !== 'active' && l.status !== 'done' ? 'accepted' : l.status)) : l.status, assignment_status: mine ? l.assignment_status : null, mine, payout_amount: mine && l.payout_amount != null ? Number(l.payout_amount) : null, payout_currency: mine ? l.payout_currency : null, vehicle_plate: mine ? l.vplate || null : null, driver_name: mine ? l.dname || null : null, trailer_plate: mine ? l.trailer_ref || null : null, can_accept: mine && l.assignment_status === 'pending', ...(mine ? closureOf(l) : { closure_status: null, closure_rejection_reason: null }) }; });
}
async function legAssignment(tid, legId, b) {
  const action = String(b.action || b.decision || '');
  if (['accept', 'reject'].includes(action)) { await guard(() => P.respondLeg(tid, legId, action, b.reason)); }
  else if (action === 'resources') {
    let trailer = null; if (b.trailer_id) { const [v] = await q('SELECT plate FROM vehicles WHERE id = :i AND transporter_id = :t', { i: b.trailer_id, t: tid }); trailer = v ? v.plate : String(b.trailer_id); }
    if (!b.vehicle_id || !b.driver_id) throw new ApiError(422, 'The given data was invalid.', { vehicle_id: ['vehicle_id and driver_id are required.'] });
    await guard(() => P.assignResources(tid, legId, { vehicle_id: b.vehicle_id, driver_id: b.driver_id, trailer_ref: trailer }));
  } else throw new ApiError(422, 'The given data was invalid.', { action: ['action must be accept, reject or resources.'] });
  return (await legsByIds(tid, [legId]))[0];
}
async function legsByIds(tid, ids) {
  const rows = await q(`SELECT l.*, p.name AS post_name, v.plate AS vplate, d.name AS dname FROM xb_shipment_legs l LEFT JOIN xb_border_posts p ON p.id = l.border_post_id LEFT JOIN vehicles v ON v.id = l.vehicle_id LEFT JOIN drivers d ON d.id = l.driver_id WHERE l.id IN (${ids.map(Number).join(',')}) AND l.transporter_id = :t`, { t: tid });
  return rows.map((l) => ({ id: l.id, leg_type: l.leg_type, from: l.from_location, to: l.to_location, border_post: l.post_name || null, status: l.status, assignment_status: l.assignment_status, payout_amount: l.payout_amount != null ? Number(l.payout_amount) : null, payout_currency: l.payout_currency, vehicle_plate: l.vplate || null, driver_name: l.dname || null, trailer_plate: l.trailer_ref || null, can_accept: l.assignment_status === 'pending', ...closureOf(l) }));
}
async function availableResources(tid, legId) {
  await legOwned(tid, legId);
  const vs = await q('SELECT id, plate, type, status FROM vehicles WHERE transporter_id = :t AND deleted_at IS NULL ORDER BY plate', { t: tid });
  const isTrailer = (v) => /trailer|semi|articul/i.test(String(v.type || ''));
  const drivers = await q('SELECT id, name, phone, status FROM drivers WHERE transporter_id = :t AND deleted_at IS NULL ORDER BY name', { t: tid });
  return { vehicles: vs.filter((v) => !isTrailer(v)).map((v) => ({ id: v.id, plate: v.plate, type: v.type, status: v.status })), trailers: vs.filter(isTrailer).map((v) => ({ id: v.id, plate: v.plate, type: v.type, status: v.status })), drivers: drivers.map((d) => ({ id: d.id, name: d.name, phone: d.phone, status: d.status })) };
}
const tsv = (v, name) => { if (!v) throw new ApiError(422, 'The given data was invalid.', { [name]: [`The ${name.replace(/_/g, ' ')} field is required.`] }); const d = new Date(v); if (Number.isNaN(d.getTime())) throw new ApiError(422, 'The given data was invalid.', { [name]: [`The ${name.replace(/_/g, ' ')} must be a valid date-time.`] }); return d.toISOString().slice(0, 19).replace('T', ' '); };
async function handoverView(h) { return h ? { id: h.id, status: h.status, handover_point: h.location, window_start: h.window_start || null, window_end: h.window_end || null, partner_transporter: h.partner_transporter || null, handover_code: h.handover_code, done_at: h.status === 'done' ? h.updated_at : null } : { status: 'not_planned', handover_point: null, window_start: null, window_end: null, handover_code: null, done_at: null }; }
async function planHandover(tid, legId, b) {
  const l = await legOwned(tid, legId); const e = {}; if (!String(b.handover_point || '').trim()) e.handover_point = ['The handover point field is required.']; if (Object.keys(e).length) throw new ApiError(422, 'The given data was invalid.', e);
  const ws = tsv(b.window_start, 'window_start'); const we = tsv(b.window_end, 'window_end'); if (we < ws) throw new ApiError(422, 'The given data was invalid.', { window_end: ['window_end must be after window_start.'] });
  const [next] = await q('SELECT id, transporter_id FROM xb_shipment_legs WHERE shipment_id = :s AND seq > :q ORDER BY seq LIMIT 1', { s: l.shipment_id, q: l.seq }); if (!next) throw new ApiError(409, 'This is the last leg: there is no next leg to hand over to.', {}, 'CONFLICT');
  const [ex] = await q("SELECT id, status FROM xb_leg_handovers WHERE from_leg_id = :f AND status <> 'cancelled' ORDER BY id DESC LIMIT 1", { f: l.id });
  if (ex && ex.status === 'done') throw new ApiError(409, 'The handover is already done.', {}, 'CONFLICT');
  const partner = String(b.partner_transporter || '').slice(0, 120) || null;
  if (ex) await run('UPDATE xb_leg_handovers SET location = :l, window_start = :ws, window_end = :we, partner_transporter = :p, updated_at = CURRENT_TIMESTAMP WHERE id = :i', { l: String(b.handover_point).slice(0, 160), ws, we, p: partner, i: ex.id });
  else await run('INSERT INTO xb_leg_handovers (shipment_id, from_leg_id, to_leg_id, location, handover_code, window_start, window_end, partner_transporter, created_at, updated_at) VALUES (:s,:f,:t,:l,:c,:ws,:we,:p,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { s: l.shipment_id, f: l.id, t: next.id, l: String(b.handover_point).slice(0, 160), c: String(Math.floor(100000 + Math.random() * 900000)), ws, we, p: partner });
  return legHandover(tid, legId);
}
async function legHandover(tid, legId) { const l = await legOwned(tid, legId); const [h] = await q("SELECT * FROM xb_leg_handovers WHERE (from_leg_id = :l OR to_leg_id = :l) AND status <> 'cancelled' ORDER BY id DESC LIMIT 1", { l: l.id }); return handoverView(h); }
const CH_TYPES = { extra_inspection: 'inspection_fee', waiting: 'waiting', fine: 'fine', escort: 'escort', other: 'other' };
async function legExtraCharge(tid, legId, b, files, key) {
  const l = await legOwned(tid, legId); const type = CH_TYPES[b.type]; if (!type) throw new ApiError(422, 'The given data was invalid.', { type: [`type must be one of: ${Object.keys(CH_TYPES).join(', ')}.`] });
  const amount = b.amount && typeof b.amount === 'object' ? b.amount.amount : b.amount; const currency = (b.amount && typeof b.amount === 'object' && b.amount.currency) || b.currency || 'XAF';
  const evidence = {}; if (files && files.length) { evidence.photo = files[0].ref; evidence.receipt = files[0].ref; evidence.files = files.map((f) => f.ref); } else if (b.evidence_ref || b.reference) evidence.reference = String(b.evidence_ref || b.reference);
  const row = await guard(() => CH.request(l.shipment_id, { type, amount, currency, reason: b.reason, evidence, leg_id: l.id, emergency: false, idempotency_key: key || b.idempotency_key || `leg-${l.id}-${crypto.randomBytes(8).toString('hex')}` }, 'partner'));
  return legChargeOut(row);
}
const legChargeOut = (c) => ({ id: c.id, type: Object.keys(CH_TYPES).find((k) => CH_TYPES[k] === c.type) || c.type, amount: Number(c.amount), currency: c.currency, reason: c.reason, status: c.status, evidence: parse(c.evidence, {}).files || [], created_at: c.created_at });
async function legExtraCharges(tid, legId) { const l = await legOwned(tid, legId); return (await q('SELECT * FROM xb_extra_charges WHERE leg_id = :l ORDER BY id DESC', { l: l.id })).map(legChargeOut); }
async function legPayouts(tid) {
  const rows = await q("SELECT id, shipment_id, leg_type, from_location, to_location, payout_amount, payout_currency, assignment_status, status FROM xb_shipment_legs WHERE transporter_id = :t AND payout_amount IS NOT NULL ORDER BY id DESC", { t: tid });
  return rows.map((l) => ({ leg_id: l.id, shipment_id: l.shipment_id, payout_amount: Number(l.payout_amount), payout_currency: l.payout_currency, money: { amount: Number(l.payout_amount), currency: l.payout_currency }, legs: [{ id: l.id, leg_type: l.leg_type, from: l.from_location, to: l.to_location, status: l.status }] }));
}

/* ---------- driver: border events, checklist, customs release, handover ---------- */
const GENERIC = { BORDER_ARRIVED: 'BORDER_ARRIVED', DOCS_SUBMITTED: 'DOCS_SUBMITTED', CUSTOMS_HOLD: 'CUSTOMS_HOLD', SEAL_CHECK: 'SEAL_CHECK', FEE_PAID: 'FEE_PAID', CLEARANCE_RECEIPT: 'CLEARANCE_RECEIPT', CLEARED: 'CLEARED', BORDER_DEPARTED: 'BORDER_DEPARTED' };
const SIDED = { BORDER_ARRIVED: 'BORDER_ARRIVED', DOCS_SUBMITTED: 'DOCS_SUBMITTED', CLEARED: 'CLEARED', BORDER_DEPARTED: 'BORDER_DEPARTED' };
const BORDER_STAGE = { BORDER_ARRIVED_EXPORT: 'border_arrived', BORDER_ARRIVED_IMPORT: 'border_arrived', EXPORT_DOCS_SUBMITTED: 'docs_submitted', IMPORT_DOCS_SUBMITTED: 'docs_submitted', EXPORT_CLEARED: 'border_cleared', IMPORT_CLEARED: 'border_cleared', BORDER_DEPARTED_EXPORT: 'border_departed', BORDER_DEPARTED_IMPORT: 'border_departed', CUSTOMS_HOLD: 'customs_hold', SEAL_CHECK: 'seal_check', FEE_PAID: 'fee_paid', TRANSIT_COUNTRY_ENTERED: 'transit_entered', TRANSIT_CLEARED: 'transit_cleared', RELAY_HANDOVER_DONE: 'relay_handover_done' };
const genericOf = (t) => (/^BORDER_ARRIVED/.test(t) ? 'BORDER_ARRIVED' : /DOCS_SUBMITTED$/.test(t) ? 'DOCS_SUBMITTED' : /_CLEARED$/.test(t) && /^(EXPORT|IMPORT)/.test(t) ? 'CLEARED' : /^BORDER_DEPARTED/.test(t) ? 'BORDER_DEPARTED' : t);
const LABELS = { BORDER_ARRIVED: 'Arrived at the border', DOCS_SUBMITTED: 'Customs documents submitted', CUSTOMS_HOLD: 'Held for customs inspection', SEAL_CHECK: 'Seal checked', FEE_PAID: 'Border fee paid', CLEARANCE_RECEIPT: 'Clearance receipt sent', CLEARED: 'Cleared customs', BORDER_DEPARTED: 'Left the border' };
const stageOf = (t) => BORDER_STAGE[t] || null;
/** Which side of the corridor the vehicle is at: export until it has departed the export border, import afterwards. */
async function sideOf(shipmentId) {
  const idx = O.MILESTONES.indexOf('BORDER_DEPARTED_EXPORT');
  const rows = await q('SELECT type FROM xb_border_events WHERE shipment_id = :s', { s: shipmentId });
  return rows.some((r) => { const i = O.MILESTONES.indexOf(r.type); return i >= idx; }) ? 'IMPORT' : 'EXPORT';
}
/** The driver app only sends the border steps: the system records the earlier trip milestones, but never past a failed inspection or loading check. */
async function ensurePreBorder(shipmentId, tripState) {
  if (!['in_transit', 'at_delivery', 'delivered', 'closed'].includes(tripState)) return;
  const target = O.MILESTONES.indexOf('IN_TRANSIT_ORIGIN');
  const [last] = await q("SELECT type FROM xb_border_events WHERE shipment_id = :s AND type IN (" + O.MILESTONES.map((m) => `'${m}'`).join(',') + ') ORDER BY id DESC LIMIT 1', { s: shipmentId });
  const li = last ? O.MILESTONES.indexOf(last.type) : -1; if (li >= target) return;
  for (const t of O.MILESTONES.slice(li + 1, target + 1)) { await guard(() => O.recordEvent(shipmentId, { type: t, idempotency_key: `auto-${shipmentId}-${t}`, evidence: { auto: true } }, 'system')); }
}
async function recordBorderEvent(shipmentId, b, tripState) {
  const gen = String(b.type || '').toUpperCase(); if (!GENERIC[gen]) throw new ApiError(422, 'The given data was invalid.', { type: [`type must be one of: ${Object.keys(GENERIC).join(', ')}.`] });
  const key = String(b.idempotency_key || '').trim(); if (!key) throw new ApiError(422, 'The given data was invalid.', { idempotency_key: ['The idempotency key field is required.'] });
  const side = await sideOf(shipmentId);
  const type = SIDED[gen] ? (gen === 'BORDER_ARRIVED' ? `BORDER_ARRIVED_${side}` : gen === 'DOCS_SUBMITTED' ? `${side}_DOCS_SUBMITTED` : gen === 'CLEARED' ? `${side}_CLEARED` : `BORDER_DEPARTED_${side}`) : gen;
  const files = Array.isArray(b.evidence) ? b.evidence.filter(Boolean).map(String) : (b.evidence ? [String(b.evidence)] : []);
  const ev = { reference: b.reference || undefined, doc_kind: b.doc_kind || undefined, reason: b.reason || undefined, amount: b.amount != null && b.amount !== '' ? Number(b.amount) : undefined, currency: b.currency ? String(b.currency).toUpperCase() : undefined, seal_before: b.seal_before || undefined, seal_after: b.seal_after || undefined, new_seal_number: b.new_seal_number || undefined, officer: b.officer || undefined, files: files.length ? files : undefined };
  if (files.length) { ev.receipt = files[0]; ev.photo = files[0]; } else if (type === 'SEAL_CHECK' && (b.seal_before || b.seal_after || b.new_seal_number)) ev.reference = ev.reference || String(b.new_seal_number || b.seal_after || b.seal_before);
  if (type === 'CUSTOMS_HOLD' && b.hold_minutes != null) ev.hold_minutes = Number(b.hold_minutes);
  for (const k of Object.keys(ev)) if (ev[k] === undefined) delete ev[k];
  await ensurePreBorder(shipmentId, tripState);
  const r = await guard(() => O.recordEvent(shipmentId, { type, border_post_id: b.border_post_id || null, event_time: b.event_time, device_time: b.device_time, lat: b.lat, lng: b.lng, idempotency_key: key, evidence: ev, signature: b.signature || undefined, signed_type: gen, admin_override: false }, 'driver'));
  return { event: eventOut(r.event), duplicate: !!r.duplicate };
}
const eventOut = (e) => { const ev = parse(e.evidence, {}); return { id: e.id, type: genericOf(e.type), code: e.type, status_key: stageOf(e.type) || String(e.type).toLowerCase(), border_post_id: e.border_post_id || null, event_time: e.event_time, device_time: e.device_time || null, reference: ev.reference || null, reason: ev.reason || null, amount: ev.amount != null ? { amount: ev.amount, currency: ev.currency || 'XAF' } : null, seal_before: ev.seal_before || null, seal_after: ev.seal_after || null, new_seal_number: ev.new_seal_number || null, officer: ev.officer || null, evidence: ev.files || [], idempotency_key: e.idempotency_key }; };
async function borderEvents(shipmentId) { return (await O.events(shipmentId)).filter((e) => !['VEHICLE_ASSIGNED', 'DRIVER_ASSIGNED'].includes(e.type)).map(eventOut); }

const CHECKLIST = [['seal', 'Seal number photo'], ['front', 'Truck front'], ['rear', 'Truck rear'], ['left', 'Left side'], ['right', 'Right side'], ['cargo', 'Cargo inside'], ['documents', 'Customs documents']];
async function checklistGet(shipmentId) { const d = (await recGet('xb_checklist', 'shipment', shipmentId)) || {}; const items = CHECKLIST.map(([code, label]) => ({ code, label, done: !!d[code], file: d[code] ? d[code].ref : null, captured_at: d[code] ? d[code].at : null })); return { items, complete: items.every((i) => i.done) }; }
async function checklistSave(shipmentId, b, files) {
  const item = String(b.item || b.code || ''); if (!CHECKLIST.some(([c]) => c === item)) throw new ApiError(422, 'The given data was invalid.', { item: [`item must be one of: ${CHECKLIST.map(([c]) => c).join(', ')}.`] });
  const ref = files && files[0] ? files[0].ref : (b.evidence || b.file_ref); if (!ref) throw new ApiError(422, 'The given data was invalid.', { file: ['A photo is required for this checklist item.'] });
  const d = (await recGet('xb_checklist', 'shipment', shipmentId)) || {}; d[item] = { ref: String(ref), at: new Date().toISOString() }; await recSet('xb_checklist', 'shipment', shipmentId, d);
  return checklistGet(shipmentId);
}
/** Customs release: stored on the trip and on the import filing (receipt), which is what lets the DELIVERED gate pass. */
async function customsRelease(shipmentId, b, files) {
  const reference = String(b.reference || '').trim(); if (!reference) throw new ApiError(422, 'The given data was invalid.', { reference: ['The reference field is required.'] });
  const ev = files && files[0] ? files[0].ref : (Array.isArray(b.evidence) ? b.evidence[0] : b.evidence) || null;
  const data = { reference, evidence: ev ? String(ev) : null, event_time: b.event_time || new Date().toISOString(), saved_at: new Date().toISOString() };
  await recSet('customs_release', 'shipment', shipmentId, data);
  // A driver's upload is evidence only: the office releases the import filing after checking it.
  if (await customsReleased(shipmentId)) return { ...data, status: 'verified' };
  const latest = () => q("SELECT id, status FROM xb_customs_filings WHERE shipment_id = :s AND type = 'import' ORDER BY id DESC LIMIT 1", { s: shipmentId });
  let [f] = await latest();
  if (!f) { await O.saveFiling(shipmentId, { type: 'import', responsible_party: 'driver', reference }); [f] = await latest(); }
  if (!['approved', 'released'].includes(f.status)) await guard(() => O.saveFiling(shipmentId, { status: 'submitted', reference, release_receipt: reference }, null, f.id));
  const [s] = await q('SELECT number, booking_id FROM shipments WHERE id = :s', { s: shipmentId });
  require('./CrossBorderFlow').toAdmins('Customs release to verify', `Shipment ${s.number}: the driver submitted release reference ${reference}.`, s.booking_id);
  return { ...data, status: 'pending_verification' };
}
/** True only once the office (or a trusted integration) has released the import filing with a receipt. */
async function customsReleased(shipmentId) { const [f] = await q("SELECT status, release_receipt FROM xb_customs_filings WHERE shipment_id = :s AND type = 'import' ORDER BY id DESC LIMIT 1", { s: shipmentId }); return !!(f && ['approved', 'released'].includes(f.status) && f.release_receipt); }
async function isCrossBorder(shipmentId) { const [r] = await q('SELECT b.corridor_id FROM shipments s JOIN bookings b ON b.id = s.booking_id WHERE s.id = :s', { s: shipmentId }); return !!(r && r.corridor_id); }
async function corridorOfShipment(shipmentId) {
  if (!shipmentId) return null; const [r] = await q('SELECT c.id, c.name, c.origin_country, c.destination_country, c.transit_countries FROM shipments s JOIN bookings b ON b.id = s.booking_id JOIN xb_corridors c ON c.id = b.corridor_id WHERE s.id = :s', { s: shipmentId }); if (!r) return null;
  const posts = await q('SELECT p.id, p.name, l.seq FROM xb_corridor_border_posts l JOIN xb_border_posts p ON p.id = l.border_post_id WHERE l.corridor_id = :c ORDER BY l.seq', { c: r.id });
  return { id: r.id, name: r.name, origin_country: r.origin_country, destination_country: r.destination_country, transit_countries: String(r.transit_countries || '').split(',').map((x) => x.trim()).filter(Boolean), border_posts: posts };
}
/** A driver's own leg (assigned driver_id = the app driver). */
async function driverLeg(driverId, legId) { const [l] = await q('SELECT * FROM xb_shipment_legs WHERE id = :i', { i: legId }); if (!l || String(l.driver_id) !== String(driverId)) throw new ApiError(404, 'Leg not found.'); return l; }
async function driverHandoverOf(leg) { const [h] = await q("SELECT * FROM xb_leg_handovers WHERE (from_leg_id = :l OR to_leg_id = :l) AND status <> 'cancelled' ORDER BY id DESC LIMIT 1", { l: leg.id }); return h || null; }
async function driverHandoverCode(driverId, legId) {
  const l = await driverLeg(driverId, legId); const h = await driverHandoverOf(l);
  if (!h) throw new ApiError(404, 'No handover is planned for this leg.');
  if (String(h.from_leg_id) !== String(l.id)) throw new ApiError(403, 'Only the driver handing over can see the handover code.');
  return { handover_code: h.handover_code, handover_point: h.location, window_start: h.window_start || null, window_end: h.window_end || null };
}
async function driverHandoverGet(driverId, legId) { const l = await driverLeg(driverId, legId); const h = await driverHandoverOf(l); const v = await handoverView(h); if (h && String(h.to_leg_id) === String(l.id)) v.handover_code = null; v.role = h ? (String(h.from_leg_id) === String(l.id) ? 'giver' : 'receiver') : null; return v; }
async function driverHandoverPost(driverId, legId, b) {
  const l = await driverLeg(driverId, legId); const h = await driverHandoverOf(l); if (!h) throw new ApiError(404, 'No handover is planned for this leg.');
  const giver = String(h.from_leg_id) === String(l.id);
  const body = { ...b, seals_before: b.seals_before || b.seal_number || b.seal_before, seals_after: b.seals_after || b.seal_after || b.seal_number, qty_given: b.qty_given ?? b.quantity, qty_received: b.qty_received ?? b.quantity };
  await guard(() => O.confirmHandover(l.shipment_id, giver ? 'giver' : 'receiver', body));
  return driverHandoverGet(driverId, legId);
}

/* ---------- timeline ---------- */
/** Border milestones for the customer shipment timeline, with a stable code and status_key (the app must not match label text). */
async function borderTimeline(shipmentId) {
  const rows = await q("SELECT type, event_time FROM xb_border_events WHERE shipment_id = :s AND type NOT IN ('VEHICLE_ASSIGNED','DRIVER_ASSIGNED','INSPECTION_PASSED') ORDER BY event_time, id", { s: shipmentId }).catch(() => []);
  return rows.filter((r) => stageOf(r.type)).map((r) => ({ from_status: null, to_status: LABELS[genericOf(r.type)] || r.type, note: null, created_at: r.event_time, type: 'checkpoint', code: genericOf(r.type), milestone_code: r.type, status_key: stageOf(r.type) }));
}

module.exports = {
  guard, recGet, recSet, saveFiles, supportContact, faqShape, corridorsList, documentRequirements, permitTypes,
  partnerCorridors, applyCorridor, providerPermits, addProviderPermit, vehiclePermits, addVehiclePermit, driverDocs, addDriverDoc,
  saveBookingFields, compliance, uploadComplianceDoc, customerCharges, customerDecision, quoteExtras,
  normalizeQuote, legsOfJob, legAssignment, availableResources, planHandover, legHandover, legExtraCharge, legExtraCharges, legPayouts, jobShipment,
  recordBorderEvent, borderEvents, checklistGet, checklistSave, customsRelease, customsReleased, isCrossBorder, corridorOfShipment,
  driverHandoverCode, driverHandoverGet, driverHandoverPost, borderTimeline, stageOf, genericOf, LABELS,
};
