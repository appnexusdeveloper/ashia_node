'use strict';
/**
 * Driver app -> admin sync. The app keeps its data in driver_records (JSON, by kind); admin screens read drivers,
 * driver_licences and driver_document_records. This copies profile data, photo, licence (with images) and uploaded
 * documents into the admin records, so an admin can review/approve without anything being re-uploaded.
 * Idempotent: documents are linked once (data.admin_doc_id), licence/profile fields are upserted. Never throws to the caller.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const K = require('./kit');
const config = require('../../config');

const APP_ROOT = () => path.join(config.paths.storage, 'app', 'private', 'driver');
const ADMIN_DIR = path.join(__dirname, '../../../storage/driver-files');
const J = (v) => { if (v == null) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return {}; } };
const MIME = { '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp' };
// app document type -> admin catalogue type
const DOC_MAP = { national_id: 'Identity Proof', passport: 'Passport', medical: 'Medical Fitness Certificate', training: 'Safety Training Certificate', adr: 'Dangerous Goods Training Certificate', defensive_driving: 'Defensive Driving Certificate', permit: 'Vehicle Category Authorization', other: 'Other Fitness Certificate' };
// "How do you drive with ASHIA?" -> admin employment type (admin still confirms it when it records the employment)
const DRIVER_TYPES = {
  ashia_employed: { label: 'ASHIA-employed', employment_type: 'Company-employed', needs_transporter: false },
  partner: { label: 'Partner', employment_type: 'Contract', needs_transporter: true },
  owner_operator: { label: 'Owner-operator', employment_type: 'Independent', needs_transporter: false },
  co_driver: { label: 'Co-driver', employment_type: 'Part-time', needs_transporter: true },
};

/** Copies an app-stored file into admin storage (admin serves files from storage/driver-files by name). */
function copyFile(rel) {
  if (!rel) return null; const src = path.join(APP_ROOT(), String(rel)); if (!fs.existsSync(src)) return null;
  const ext = path.extname(src).toLowerCase(); fs.mkdirSync(ADMIN_DIR, { recursive: true });
  const name = crypto.randomBytes(16).toString('hex') + ext; fs.copyFileSync(src, path.join(ADMIN_DIR, name));
  return { path: name, filename: path.basename(src), mime: MIME[ext] || 'application/octet-stream', size: fs.statSync(src).size };
}
const ymd = (v) => (v ? String(v).slice(0, 10) : null);
const validDate = (v) => v && !Number.isNaN(Date.parse(v));

async function latest(driverId, kind) { return K.one("SELECT * FROM driver_records WHERE driver_id = :d AND kind = :k ORDER BY id DESC", { d: driverId, k: kind }); }
async function setData(rec, patch) { await K.run('UPDATE driver_records SET data = :x, updated_at = :t WHERE id = :i', { x: JSON.stringify({ ...J(rec.data), ...patch }), t: K.ts(), i: rec.id }); }

async function syncProfile(d, user) {
  const pr = await latest(d.id, 'profile'); const p = pr ? J(pr.data) : {}; const row = {};
  if (user && user.email && !/@phone\.ashia\.local$/.test(user.email)) row.email = user.email;
  const ec = p.emergency_contact; if (ec && ec.name) row.emergency_contact = [ec.name, ec.relationship ? `(${ec.relationship})` : '', ec.phone || ''].filter(Boolean).join(' ').slice(0, 160);
  const a = p.address; if (a && (a.address || a.street || a.city)) row.address = [a.address || a.street, a.city, a.region, a.country].filter(Boolean).join(', ').slice(0, 255);
  if (a && a.nationality) row.nationality = String(a.nationality).slice(0, 80); if (a && a.country) row.country = String(a.country).slice(0, 80);
  if (p.gender) row.gender = String(p.gender).slice(0, 20);
  if (p.date_of_birth && validDate(p.date_of_birth) && !d.dob) row.dob = ymd(p.date_of_birth);
  if (p.photo && p.photo !== p.admin_photo_src) { const f = copyFile(p.photo); if (f) { row.photo_path = f.path; if (pr) await setData(pr, { admin_photo_src: p.photo }); } }
  // No profile photo: the verification selfie becomes the admin photo (admin can still replace it).
  if (!row.photo_path && !d.photo_path) { const sr = await latest(d.id, 'verification_selfie'); const sf = sr && (J(sr.data).files || [])[0]; if (sf && sf.path) { const f = copyFile(sf.path); if (f) { row.photo_path = f.path; await setData(sr, { admin_photo_src: sf.path }); } } }
  const keep = {}; for (const k of Object.keys(row)) if (k in d || ['dob', 'photo_path'].includes(k)) keep[k] = row[k];
  if (Object.keys(keep).length) await K.update('drivers', d.id, keep);
  return keep;
}

async function syncLicence(d) {
  const lr = await latest(d.id, 'licence'); if (!lr) return null; const l = J(lr.data); if (!l.number) return null;
  const cur = await K.one('SELECT * FROM driver_licences WHERE driver_id = :d AND is_current = :t AND deleted_at IS NULL ORDER BY id DESC', { d: d.id, t: true });
  const row = { licence_no: String(l.number).slice(0, 60), holder_name: d.name, country: l.issuing_country || null, authority: l.issuing_authority || null, issue_date: validDate(l.issue_date) ? ymd(l.issue_date) : null, expiry_date: validDate(l.expiry_date) ? ymd(l.expiry_date) : null, category: (l.categories && l.categories[0]) || (cur && cur.category) || 'B', licence_type: (l.categories || []).join(',').slice(0, 30) || null };
  if (!row.expiry_date) return null;
  const files = {}; const adminFiles = {}; for (const side of ['front', 'back']) { const src = l[`${side}_file`]; if (src && src !== l[`admin_${side}_src`]) { const f = copyFile(src); if (f) { adminFiles[`${side}_path`] = f.path; files[`admin_${side}_src`] = src; } } }
  if (cur && String(cur.licence_no).toLowerCase() === row.licence_no.toLowerCase()) {
    const patch = { ...adminFiles }; if (cur.status !== 'Verified') Object.assign(patch, row); // a verified licence is never overwritten by the app
    if (Object.keys(patch).length) await K.update('driver_licences', cur.id, patch);
  } else {
    if (await K.one('SELECT id FROM driver_licences WHERE LOWER(licence_no) = :n AND driver_id <> :d AND is_current = :t AND deleted_at IS NULL', { n: row.licence_no.toLowerCase(), d: d.id, t: true })) return null; // number belongs to another driver: admin resolves
    const id = await K.insert('driver_licences', { ...row, ...adminFiles, driver_id: d.id, status: 'Pending', is_current: true });
    if (cur) await K.update('driver_licences', cur.id, { is_current: false, superseded_by: id });
  }
  const marks = {}; for (const side of ['front', 'back']) if (files[`admin_${side}_src`]) marks[`admin_${side}_src`] = files[`admin_${side}_src`]; if (Object.keys(marks).length) await setData(lr, marks);
  return true;
}

async function syncDocuments(d) {
  const recs = await K.q("SELECT * FROM driver_records WHERE driver_id = :d AND kind IN ('document','verification_document') ORDER BY id", { d: d.id }); const core = require('./core'); let n = 0;
  for (const r of recs) {
    const x = J(r.data); if (x.admin_doc_id) continue; if (x.type === 'licence') { await setData(r, { admin_doc_id: -1 }); continue; } // licence images land on the licence record
    const type = DOC_MAP[x.type]; const file = (x.files || [])[0]; if (!type || !file) continue;
    const src = path.join(APP_ROOT(), String(file.path)); if (!fs.existsSync(src)) continue;
    const ext = path.extname(src).toLowerCase(); const f = { buffer: fs.readFileSync(src), mimetype: ext === '.webp' ? 'image/png' : (MIME[ext] || ''), size: file.size || fs.statSync(src).size, originalname: file.name || path.basename(src) };
    if (ext === '.webp') continue; // admin storage accepts PDF/JPG/PNG only
    try { const id = await core.attach({ driver_id: d.id }, type, f, { doc_number: x.number || null, expiry_date: x.expiry_date || null, lenient: true }, null); await setData(r, { admin_doc_id: id }); n++; } catch (e) { /* invalid metadata: leave for the next run */ }
  }
  return n;
}

/** Sync everything the app holds for one driver into the admin records. */
async function syncDriver(driverId) {
  try {
    const d = await K.one('SELECT * FROM drivers WHERE id = :id AND deleted_at IS NULL', { id: driverId }); if (!d) return null;
    const user = d.user_id ? await K.one('SELECT id, email FROM app_accounts WHERE id = :i', { i: d.user_id }) : null;
    const out = { profile: await syncProfile(d, user), licence: await syncLicence(d), documents: await syncDocuments(d) };
    await require('./core').sync(driverId); return out;
  } catch (e) { console.warn('[driver-app-sync]', driverId, e.message); return null; }
}
async function syncAll() { const ids = await K.q('SELECT id FROM drivers WHERE deleted_at IS NULL'); const r = {}; for (const x of ids) r[x.id] = await syncDriver(x.id); return r; }

/** What the app chose for "How do you drive with ASHIA?" and the employment type admin should record. */
async function driverType(driverId) {
  const pr = await latest(driverId, 'profile'); const code = pr && J(pr.data).driver_type; return code && DRIVER_TYPES[code] ? { code, ...DRIVER_TYPES[code] } : null;
}
module.exports = { syncDriver, syncAll, driverType, DRIVER_TYPES, DOC_MAP };
