'use strict';
/**
 * Transporter app -> admin driver sync. The Transporter app keeps driver documents in partner_records
 * (kind 'driver_document', scope 'driver'); admin reads driver_document_records / driver_licences / drivers.
 * This copies them across so an admin can verify them: documents land as "Under Review", the licence image becomes the
 * licence's Front side, the photo becomes the admin photo. A later upload of the same type replaces the earlier one
 * (new version, old kept in history, reset to Under Review). Idempotent (partner record data.admin_doc_id marks synced rows).
 */
const fs = require('fs');
const path = require('path');
const K = require('./kit');
const config = require('../../config');

const ROOT = () => path.join(config.paths.storage, 'app', 'private', 'partner');
const ADMIN_DIR = path.join(__dirname, '../../../storage/driver-files');
const MIME = { '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };
const J = (v) => { if (v == null) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return {}; } };
// Transporter-app document type -> admin catalogue type (licence and photo are handled separately)
const TYPE_MAP = { id: 'Identity Proof', national_id: 'Identity Proof', passport: 'Passport', medical: 'Medical Fitness Certificate', other: 'Other Fitness Certificate' };
const ymd = (v) => (v ? (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10) : null);

function copy(file) {
  const src = path.join(ROOT(), String(file.path)); if (!fs.existsSync(src)) return null;
  const ext = path.extname(src).toLowerCase(); fs.mkdirSync(ADMIN_DIR, { recursive: true });
  const name = require('crypto').randomBytes(16).toString('hex') + (ext === '.jpeg' ? '.jpg' : ext); fs.copyFileSync(src, path.join(ADMIN_DIR, name));
  return { path: name, filename: file.name || path.basename(src), mime: MIME[ext] || file.mime || 'application/octet-stream', size: file.size || fs.statSync(src).size, ext };
}

async function syncDriver(driverId) {
  try {
    const d = await K.one('SELECT * FROM drivers WHERE id = :i AND deleted_at IS NULL', { i: driverId }); if (!d || !d.transporter_id) return 0;
    // backfill drivers added in the app before country / employment were stored (45)
    try {
      const AS = require('./AppSync'); const core0 = require('./core');
      if (!d.country) { const tr = await K.one('SELECT country FROM transporters WHERE id = :i', { i: d.transporter_id }); if (tr && tr.country) await K.update('drivers', d.id, { country: String(tr.country).slice(0, 80) }); }
      if (!(await K.one('SELECT id FROM driver_employment_records WHERE driver_id = :d AND is_current = :t', { d: d.id, t: true }))) await K.tx((t) => core0.addEmployment(d.id, { transporter_id: d.transporter_id, employment_type: (AS.DRIVER_TYPES[d.driver_type || 'partner'] || {}).employment_type || 'Contract', joining_date: ymd(d.created_at) || K.today() }, { id: null, name: 'System' }, null, t));
    } catch (e) { console.warn('[partner-driver-backfill]', driverId, e.message); }
    const recs = await K.q("SELECT * FROM partner_records WHERE kind = 'driver_document' AND scope = 'driver' AND ref_id = :d AND status NOT IN ('deleted') ORDER BY id", { d: driverId });
    const core = require('./core'); let n = 0;
    // newest record per type wins; earlier same-type records are superseded
    const newest = {}; for (const r of recs) { const t = J(r.data).type; if (t) newest[t] = r.id; }
    for (const r of recs) {
      const x = J(r.data); const type = x.type; const file = (x.files || [])[0];
      if (!type || (newest[type] !== r.id)) { if (type && newest[type] !== r.id && r.status !== 'superseded') await K.run("UPDATE partner_records SET status = 'superseded' WHERE id = :i", { i: r.id }); continue; }
      if (x.admin_doc_id || !file) continue;
      const f = copy(file); if (!f) continue;
      if (type === 'photo') { await K.update('drivers', d.id, { photo_path: f.path }); await K.run('UPDATE partner_records SET data = :x WHERE id = :i', { x: JSON.stringify({ ...x, admin_doc_id: -1 }), i: r.id }); n++; continue; }
      if (type === 'licence') {
        const L = await K.one('SELECT * FROM driver_licences WHERE driver_id = :d AND is_current = :t AND deleted_at IS NULL ORDER BY id DESC', { d: d.id, t: true });
        if (L) { const patch = { front_path: f.path }; if (x.expiry_date && L.status !== 'Verified') patch.expiry_date = ymd(x.expiry_date); if (x.number && L.status !== 'Verified') patch.licence_no = String(x.number).slice(0, 60); if (x.issue_date) patch.issue_date = ymd(x.issue_date); if (x.authority) patch.authority = String(x.authority).slice(0, 160); if (L.status === 'Pending') patch.status = 'Under Review'; await K.update('driver_licences', L.id, patch); }
      }
      const adminType = type === 'licence' ? 'Driving Licence' : TYPE_MAP[type]; if (!adminType) continue;
      if (f.ext === '.webp') continue;
      try {
        const buf = fs.readFileSync(path.join(ADMIN_DIR, f.path));
        const id = await core.attach({ driver_id: d.id }, adminType, { buffer: buf, mimetype: f.mime, size: f.size, originalname: f.filename }, { expiry_date: x.expiry_date || null, doc_number: x.number || null, issue_date: x.issue_date || null, authority: x.authority || null, lenient: true, remarks: 'Uploaded in the Transporter app' }, null);
        await K.run("UPDATE driver_document_records SET status = 'Under Review' WHERE id = :i", { i: id });
        await K.run('UPDATE partner_records SET data = :x WHERE id = :i', { x: JSON.stringify({ ...x, admin_doc_id: id }), i: r.id }); n++;
      } catch (e) { console.warn('[partner-driver-sync]', driverId, type, e.message); }
    }
    if (n) await core.sync(driverId);
    return n;
  } catch (e) { console.warn('[partner-driver-sync]', driverId, e.message); return 0; }
}
async function syncAll() { const ids = await K.q('SELECT id FROM drivers WHERE transporter_id IS NOT NULL AND deleted_at IS NULL'); let n = 0; for (const x of ids) n += await syncDriver(x.id); return n; }
module.exports = { syncDriver, syncAll, TYPE_MAP };
