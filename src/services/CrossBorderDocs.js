'use strict';
/** Cross-border documents (versioned, never overwritten), review queue, restricted-cargo and party screening (SRS 4.3, 7.1, 7.3, 8.3). */
const { sequelize } = require('../models');
const { HttpError } = require('../utils/HttpError');
const X = require('./CrossBorder');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const notify = async (customerId, title, body, data) => { try { if (customerId) await require('./Notifier').notify(customerId, 'document', title, body, data); } catch (e) { console.error('[cross-border] notify failed:', e.message); } };
const custOf = async (bookingId) => ((await q('SELECT customer_id FROM bookings WHERE id = :b', { b: bookingId }))[0] || {}).customer_id;

/** Upload a new version. The previous version (even rejected) stays on file. */
async function upload(bookingId, b, uploader = 'customer') {
  const code = String(b.doc_code || '').toUpperCase(); if (!code) throw new HttpError(422, 'doc_code is required.');
  const [bk] = await q('SELECT id, corridor_id FROM bookings WHERE id = :b', { b: bookingId }); if (!bk) throw new HttpError(404, 'Booking not found.');
  const reqs = await X.documentRequirements({ corridor: bk.corridor_id, cargo: b.cargo_category, on: bk.pickup_date }); const rq = reqs.find((r) => r.doc_code === code);
  if (!rq && !b.allow_other) throw new HttpError(422, 'This document is not on the corridor checklist.');
  if (b.file_base64) b = { ...b, file_ref: require('./CrossBorderFlow').storeFile(b.file_name, b.file_base64) };   // private storage, served only through short-lived signed URLs
  if (!String(b.file_ref || '').trim()) throw new HttpError(422, 'file_ref or file_base64 is required.');
  const [{ n }] = await q('SELECT COALESCE(MAX(version),0) n FROM xb_booking_documents WHERE booking_id = :b AND doc_code = :c', { b: bookingId, c: code });
  const [sh] = await q('SELECT id FROM shipments WHERE booking_id = :b LIMIT 1', { b: bookingId });
  await run("INSERT INTO xb_booking_documents (booking_id, shipment_id, doc_code, version, file_ref, uploaded_by, status, customer_visible, created_at, updated_at) VALUES (:b,:s,:c,:v,:f,:u,'under_review',:cv,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
    { b: bookingId, s: sh ? sh.id : null, c: code, v: Number(n) + 1, f: String(b.file_ref).slice(0, 255), u: uploader, cv: rq ? !!rq.customer_visible : true });
  require('./CrossBorderFlow').toAdmins('Document uploaded for review', `${code.replace(/_/g, ' ')} v${Number(n) + 1} from ${uploader}.`, bookingId);
  return history(bookingId, code);
}
const history = (bookingId, code) => q('SELECT * FROM xb_booking_documents WHERE booking_id = :b AND doc_code = :c ORDER BY version DESC', { b: bookingId, c: code });
const queue = () => q("SELECT d.*, b.number AS booking_number FROM xb_booking_documents d JOIN bookings b ON b.id = d.booking_id WHERE d.status IN ('under_review') ORDER BY d.id");
/** Documentation officer: approve / reject (reason required) / request_correction (reason + due hours). */
async function reviewDoc(id, b, user) {
  const [d] = await q('SELECT * FROM xb_booking_documents WHERE id = :i', { i: id }); if (!d) throw new HttpError(404, 'Document not found.');
  if (d.status !== 'under_review') throw new HttpError(409, 'Only a document under review can be reviewed.');
  const dec = b.decision; if (!['approve', 'reject', 'request_correction'].includes(dec)) throw new HttpError(422, 'decision must be approve, reject or request_correction.');
  const reason = String(b.reason || '').trim(); if (dec !== 'approve' && reason.length < 3) throw new HttpError(422, 'A reason is required.');
  const due = dec === 'approve' ? null : new Date(Date.now() + (Number(b.due_hours) || 48) * 36e5).toISOString().slice(0, 19).replace('T', ' ');
  await run('UPDATE xb_booking_documents SET status = :s, reject_reason = :r, due_at = :d, reviewer_id = :u, reviewed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = :i', { s: dec === 'approve' ? 'approved' : dec === 'reject' ? 'rejected' : 'correction', r: dec === 'approve' ? null : reason.slice(0, 255), d: due, u: user ? user.id : null, i: id });
  if (dec !== 'approve') await notify(await custOf(d.booking_id), 'Document needs correction', `Please upload a corrected ${d.doc_code.replace(/_/g, ' ').toLowerCase()}: ${reason}`, { code: 'document_correction', booking_id: d.booking_id, doc_code: d.doc_code });
  return (await q('SELECT * FROM xb_booking_documents WHERE id = :i', { i: id }))[0];
}
/** Checklist with latest status per document: missing / under_review / approved / rejected (with reason). Customer sees only customer-visible items. */
async function checklist(bookingId, { customer = false, cargo } = {}) {
  const [bk] = await q('SELECT corridor_id FROM bookings WHERE id = :b', { b: bookingId }); if (!bk) throw new HttpError(404, 'Booking not found.');
  const reqs = await X.documentRequirements({ corridor: bk.corridor_id, cargo, on: bk.pickup_date }); const out = [];
  for (const r of reqs) { if (customer && !r.customer_visible) continue; const [d] = await q('SELECT id, version, status, reject_reason, due_at, file_ref FROM xb_booking_documents WHERE booking_id = :b AND doc_code = :c ORDER BY version DESC LIMIT 1', { b: bookingId, c: r.doc_code });
    out.push({ id: d ? d.id : null, doc_code: r.doc_code, name: r.name, provided_by: r.provided_by, needed_before: r.needed_before, mandatory: !!r.mandatory, status: d ? (d.status === 'correction' ? 'rejected' : d.status) : 'missing', reason: d ? d.reject_reason : null, due_at: d ? d.due_at : null, version: d ? d.version : 0, versions: d ? (await history(bookingId, r.doc_code)).length : 0 }); }
  return out;
}

/* ---------- screening ---------- */
const list = () => q('SELECT * FROM xb_compliance_list ORDER BY id DESC');
async function addListEntry(b) { if (!String(b.party_name || '').trim()) throw new HttpError(422, 'party_name is required.'); await run('INSERT INTO xb_compliance_list (party_name, country, reason, created_at, updated_at) VALUES (:n,:c,:r,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { n: String(b.party_name).trim().slice(0, 160), c: b.country ? String(b.country).toUpperCase().slice(0, 2) : null, r: b.reason || null }); return list(); }
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
async function screenParties(bookingId, b, user) {
  const entries = await q("SELECT * FROM xb_compliance_list WHERE status = 'active'"); const hits = [];
  for (const [role, name] of Object.entries({ shipper: b.shipper, consignee: b.consignee })) { if (!name) continue; const n = norm(name); const h = entries.find((e) => norm(e.party_name) === n || n.includes(norm(e.party_name))); if (h) hits.push({ role, name, listed_as: h.party_name, reason: h.reason }); }
  const result = hits.length ? 'hit' : 'clear';
  await run('INSERT INTO xb_booking_compliance (booking_id, check_type, result, detail, reviewer_id, created_at, updated_at) VALUES (:b,:t,:r,:d,:u,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { b: bookingId, t: 'party_screening', r: result, d: hits.length ? JSON.stringify(hits).slice(0, 255) : 'No match on the compliance list', u: user ? user.id : null });
  return { result, hits };
}
/** Restricted/prohibited cargo check at request and again at assignment; recorded with reviewer. */
async function cargoCheck(bookingId, user, stage = 'request') {
  const [b] = await q('SELECT id, corridor_id, cargo_description, import_permit_ref FROM bookings WHERE id = :b', { b: bookingId }); if (!b || !b.corridor_id) throw new HttpError(422, 'The booking is not on a corridor.');
  const v = await X.validateBooking({ corridor_id: b.corridor_id, commodity: b.cargo_description, import_permit_ref: b.import_permit_ref, documents: [] });
  const cargoErr = v.errors.filter((e) => ['PROHIBITED_CARGO', 'LICENCE_REQUIRED'].includes(e.code)); const result = cargoErr.length ? 'fail' : 'pass';
  await run('INSERT INTO xb_booking_compliance (booking_id, check_type, result, detail, reviewer_id, created_at, updated_at) VALUES (:b,:t,:r,:d,:u,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { b: bookingId, t: 'cargo_' + stage, r: result, d: cargoErr.map((e) => e.message).join(' ').slice(0, 255) || 'Cargo allowed', u: user ? user.id : null });
  return { result, errors: cargoErr };
}
const checks = (bookingId) => q('SELECT * FROM xb_booking_compliance WHERE booking_id = :b ORDER BY id DESC', { b: bookingId });
/** Stage gate "Start loading": packing list + invoice approved and the latest cargo check passed. Returns an error string or null. */
async function loadingGate(shipmentId) {
  const [s] = await q('SELECT booking_id FROM shipments WHERE id = :s', { s: shipmentId }); if (!s || !s.booking_id) return null;
  for (const c of ['PACKING_LIST', 'COMMERCIAL_INVOICE']) { const [d] = await q('SELECT status FROM xb_booking_documents WHERE booking_id = :b AND doc_code = :c ORDER BY version DESC LIMIT 1', { b: s.booking_id, c }); if (!d || d.status !== 'approved') return `${c.replace(/_/g, ' ').toLowerCase()} must be approved before loading starts.`; }
  const [k] = await q("SELECT result FROM xb_booking_compliance WHERE booking_id = :b AND check_type LIKE 'cargo_%' ORDER BY id DESC LIMIT 1", { b: s.booking_id }); if (!k || k.result !== 'pass') return 'The restricted-cargo check has not passed.';
  return null;
}
module.exports = { upload, history, queue, reviewDoc, checklist, list, addListEntry, screenParties, cargoCheck, checks, loadingGate };
