'use strict';
/**
 * R41: pre-trip inspection of a smart-alert booking, done by the transporter's team (Transporter app) and reviewed by Admin (Operations).
 * Partner: GET/POST /partner/smart/bookings/:id/inspection. Admin: GET/PUT /admin/smart-alert-api/bookings/:id/inspection(/review).
 * The driver's readiness check ("Pre-trip inspection") is done when this record is approved (see DriverAppController.readiness).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sequelize } = require('../models');
const config = require('../config');
const M = require('../support/DriverReference');

const q = (sql, r) => sequelize.query(sql, { replacements: r || {}, type: 'SELECT' });
const run = (sql, r) => sequelize.query(sql, { replacements: r || {} });
const one = async (sql, r) => (await q(sql, r))[0];
const err = (status, message, errors) => Object.assign(new Error(message), { status, errors });
const now = () => new Date();
const J = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return null; } };
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
const EXT = { png: 'png', jpg: 'jpg', jpeg: 'jpg', webp: 'webp' };
const SIG = { png: (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50, jpg: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8, webp: (b) => b.length > 12 && b.slice(0, 4).toString() === 'RIFF' };
const ROOT = () => path.join(config.paths.storage, 'app', 'private', 'inspections');

const template = () => ({ groups: M.inspectionTemplate.groups.map((g) => ({ group: g.group, items: g.items.map((label) => ({ id: slug(label), label })) })), results: M.inspectionTemplate.results });
const view = (r) => (r ? { id: Number(r.id), status: r.status, odometer: r.odometer == null ? null : Number(r.odometer), fuel_level: r.fuel_level == null ? null : Number(r.fuel_level), fuel_added: r.fuel_added == null ? null : Number(r.fuel_added), notes: r.notes || null, checklist: J(r.checklist) || [], photos: (J(r.photos) || []).map((p) => ({ type: p.type, name: p.name })), submitted_at: r.submitted_at, review_note: r.review_note || null, reviewed_by: r.reviewed_by || null, reviewed_at: r.reviewed_at || null } : null);
const latest = (bookingId) => one('SELECT * FROM booking_inspections WHERE booking_id = :b ORDER BY id DESC LIMIT 1', { b: bookingId });

async function ownOffer(transporterId, bookingId) {
  const o = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: bookingId });
  if (!o || String(o.transporter_id) !== String(transporterId)) throw err(404, 'Booking not found.');
  return o;
}
async function forPartner(transporterId, bookingId) { await ownOffer(transporterId, bookingId); return { template: template(), inspection: view(await latest(bookingId)) }; }

function savePhotos(req, bookingId, types) {
  const fl = (Array.isArray(req.files) ? req.files : []).filter((f) => ['photos', 'photos[]', 'photo', 'files', 'file'].includes(f.fieldname));
  return fl.map((f, i) => {
    const ext = EXT[path.extname(f.originalname || '').slice(1).toLowerCase()]; if (!ext) throw err(422, 'Photos must be png, jpg or webp.', { photos: 'Invalid file type.' });
    if (!f.size || !SIG[ext](f.buffer)) throw err(422, 'A photo is empty or does not match its type.', { photos: 'Invalid image.' });
    const rel = path.join(String(bookingId), `${crypto.randomBytes(10).toString('hex')}.${ext}`); const abs = path.join(ROOT(), rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, f.buffer);
    return { type: (types && types[i]) || null, path: rel.replace(/\\/g, '/'), name: path.basename(f.originalname || `photo${i + 1}.${ext}`).slice(0, 120), size: f.size };
  });
}

async function submit(transporterId, bookingId, req) {
  const o = await ownOffer(transporterId, bookingId); const b = req.body || {}; const SA = require('./SmartAlert');
  const paid = ['PAID', 'FULLY_PAID'].includes(String(o.payment_status || '').toUpperCase()) || o.acceptance_source === 'admin_bid';   // bid-assigned trips run without a customer-payment gate
  if (!paid || !['CONFIRMED', 'TRANSPORTER_ASSIGNED', 'VEHICLE_ASSIGNED', 'DRIVER_ASSIGNED'].includes(o.booking_status)) throw err(409, 'The inspection opens once the booking is confirmed and paid.');
  if (!o.vehicle_id) throw err(409, 'Assign a vehicle before the pre-trip inspection.');
  const cur = await latest(bookingId); if (cur && ['submitted', 'approved'].includes(cur.status)) return { inspection: view(cur), already: true };
  const e = {}; const checklist = J(b.checklist); const valid = new Set(template().groups.flatMap((g) => g.items.map((i) => i.id)));
  if (!Array.isArray(checklist) || !checklist.length) e.checklist = 'Complete the checklist.';
  else for (const i of checklist) { const id = i.id || slug(i.item || ''); if (!i.result || !M.inspectionTemplate.results.includes(i.result)) { e.checklist = 'Each result must be pass, fail or na.'; break; } if (i.result === 'fail' && !String(i.note || i.comment || '').trim()) { e.checklist = `A note is required for failed item "${i.item || id}".`; break; } if (id && valid.size && !valid.has(id) && !i.item) { e.checklist = `Unknown checklist item ${id}.`; break; } }
  const od = Number(b.odometer); if (!Number.isFinite(od) || od < 0 || b.odometer == null) e.odometer = 'Enter the odometer reading.';
  const fl = Number(b.fuel_level); if (!Number.isFinite(fl) || fl < 0 || fl > 100 || b.fuel_level == null) e.fuel_level = 'Fuel level is a percentage (0-100).';
  if (!(b.declaration === true || b.declaration === 'true' || b.declaration === '1' || b.declaration === 1)) e.declaration = 'You must accept the declaration.';
  if (Object.keys(e).length) throw err(422, 'The given data was invalid.', e);
  const photos = savePhotos(req, bookingId, J(b.photo_types) || []);
  await run('INSERT INTO booking_inspections (booking_id, transporter_id, vehicle_id, driver_id, status, checklist, odometer, fuel_level, fuel_added, notes, declaration, photos, submitted_at, created_at, updated_at) VALUES (:b,:t,:v,:d,:s,:c,:o,:f,:fa,:n,:dc,:p,:at,:at,:at)',
    { b: bookingId, t: transporterId, v: o.vehicle_id, d: o.driver_id || null, s: 'submitted', c: JSON.stringify(checklist), o: od, f: fl, fa: b.fuel_added == null ? null : Number(b.fuel_added) || 0, n: b.notes ? String(b.notes).slice(0, 2000) : null, dc: true, p: JSON.stringify(photos), at: now() });
  if (await require('./AutoFlow').isAuto(bookingId)) {   // 121: no admin approval; a failed item sends it back to the transporter
    const failed = checklist.filter((i) => i.result === 'fail').map((i) => i.item || i.id);
    await run('UPDATE booking_inspections SET status = :s, review_note = :n, reviewed_by = :u, reviewed_at = :t, updated_at = :t WHERE booking_id = :b AND status = :w',
      { s: failed.length ? 'rejected' : 'approved', n: failed.length ? `Failed checks: ${failed.join(', ')}. Fix them and submit again.`.slice(0, 500) : null, u: 'Automatic check', t: new Date(), b: bookingId, w: 'submitted' });
  } else SA.notifyAdmins('Pre-trip inspection submitted', `Booking ${bookingId}: the transporter submitted the pre-trip inspection. Review it and approve or reject.`, bookingId);
  return { inspection: view(await latest(bookingId)) };
}

async function forAdmin(bookingId) { const r = await latest(bookingId); const url = (i) => `/admin/smart-alert-api/bookings/${bookingId}/inspection/photos/${i}`; const photos = r ? (J(r.photos) || []).map((p, i) => ({ index: i, type: p.type, name: p.name, size: p.size || null, url: url(i) })) : []; const v = view(r); if (v) v.photos = photos; return { template: template(), inspection: v, photos }; }

/** Admin: the file of photo `index` of the latest inspection (the path comes from the stored record only, never from the request). */
async function photoFile(bookingId, index) {
  const r = await latest(bookingId); const p = r && (J(r.photos) || [])[Number(index)]; if (!p || !p.path) throw err(404, 'Photo not found.');
  const root = path.resolve(ROOT()); const abs = path.resolve(root, p.path); if (!abs.startsWith(root + path.sep) || !fs.existsSync(abs)) throw err(404, 'Photo not found.');
  const ext = path.extname(abs).slice(1).toLowerCase(); return { abs, name: p.name || path.basename(abs), mime: { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' }[ext] || 'application/octet-stream' };
}

async function review(bookingId, body, user) {
  const r = await latest(bookingId); if (!r) throw err(404, 'No inspection has been submitted for this booking.');
  if (r.status !== 'submitted') throw err(409, `This inspection is already ${r.status}.`);
  const d = String((body && body.decision) || ''); if (!['approve', 'reject'].includes(d)) throw err(422, 'decision must be approve or reject.', { decision: 'Required.' });
  const note = String((body && (body.note || body.reason)) || '').trim().slice(0, 500); if (d === 'reject' && note.length < 3) throw err(422, 'A reason is required to reject.', { reason: 'Required.' });
  const status = d === 'approve' ? 'approved' : 'rejected';
  await run('UPDATE booking_inspections SET status = :s, review_note = :n, reviewed_by = :u, reviewed_at = :t, updated_at = :t WHERE id = :i', { s: status, n: note || null, u: (user && (user.name || user.email)) || 'Admin', t: now(), i: r.id });
  await run("INSERT INTO booking_status_history (booking_id, kind, action, remarks, user_name, user_role, created_at) VALUES (:b,'assignment',:a,:r,:u,'admin',:n)", { b: bookingId, a: d === 'approve' ? 'Pre-trip inspection approved' : 'Pre-trip inspection rejected', r: note || null, u: (user && user.name) || 'Admin', n: now() }).catch(() => {});
  try { require('./SmartAlert').notifyPartner(r.transporter_id, d === 'approve' ? 'Inspection approved' : 'Inspection rejected', d === 'approve' ? `The pre-trip inspection for booking ${bookingId} was approved.` : `The pre-trip inspection for booking ${bookingId} was rejected: ${note}. Please redo it.`, { notification_type: d === 'approve' ? 'inspection_approved' : 'inspection_rejected', booking_id: bookingId }); } catch (e) { /* best effort */ }
  return { inspection: view(await latest(bookingId)) };
}

/** True when the booking's transporter inspection is submitted-and-approved (driver readiness "done"). */
async function isApproved(bookingId) { try { const r = await latest(bookingId); return !!r && r.status === 'approved'; } catch (e) { return false; } }
/** Does this dispatch's booking have a transporter inspection record at all (so the driver app's own inspection is replaced by it)? */
async function existsFor(bookingId) { try { return !!(await latest(bookingId)); } catch (e) { return false; } }

module.exports = { template, forPartner, submit, forAdmin, photoFile, review, isApproved, existsFor };
