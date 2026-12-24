'use strict';
/** Admin verification queue for drivers created by transporters: what is missing, Approve / Reject with a reason, push + in-app notice to the driver and the transporter. */
const K = require('./kit');
const C = require('./core');
const { q, one, run, update, tx, bad, audit, ts } = K;
const J = (v) => { if (v && typeof v === 'object') return v; try { return JSON.parse(v || '{}'); } catch (_) { return {}; } };
const TYPES = ['ashia_employed', 'partner', 'owner_operator', 'co_driver'];

/** In-app notification + best-effort push to every device the driver and the transporter registered. */
async function tell(d, title, body, data) {
  await K.notifyDriver(d.id, 'account', title, body, data);
  if (d.transporter_id) await run("INSERT INTO partner_records (transporter_id, kind, status, data, created_at, updated_at) VALUES (:t,'notification','unread',:data,:n,:n)", { t: d.transporter_id, data: JSON.stringify({ type: 'driver_verification', driver_id: d.id, title, body, ...(data || {}) }), n: ts() }).catch(() => {});
  try {
    const Push = require('../Push'); const sends = [];
    for (const r of await q("SELECT data FROM driver_records WHERE driver_id = :d AND kind = 'device' AND status NOT IN ('revoked','inactive','removed')", { d: d.id })) { const x = J(r.data); if (x.fcm_token && !sends.some((z) => z.token === x.fcm_token)) sends.push({ token: x.fcm_token, platform: x.platform }); }
    if (d.transporter_id) for (const r of await q("SELECT ref, data FROM partner_records WHERE transporter_id = :t AND kind = 'device' AND status = 'active'", { t: d.transporter_id })) if (r.ref && !sends.some((z) => z.token === r.ref)) sends.push({ token: r.ref, platform: J(r.data).platform });
    await Promise.all(sends.map((s) => Push.send(s, title, String(body), null, { type: 'driver_verification', driver_id: String(d.id), ...(data || {}) }).catch(() => false)));
  } catch (_) { /* push is best-effort */ }
}

/** Approval is allowed only when the licence (with its image) and every required document (identity, medical fitness ...) are uploaded and not rejected / expired. { [driverId]: [what is missing] } */
async function approvalBlockers(ids) {
  const out = {}; ids = (ids || []).map(Number).filter(Boolean); if (!ids.length) return out; const list = ids.join(',');
  const s = await K.settings(); const req = [...new Set(['Identity Proof', 'Medical Fitness Certificate', ...(s.required_documents || [])])];
  const lic = await q(`SELECT driver_id, status, front_path, expiry_date FROM driver_licences WHERE driver_id IN (${list}) AND is_current = :t AND deleted_at IS NULL ORDER BY id`, { t: true });
  const docs = await q(`SELECT driver_id, doc_type, status, path, expiry_date FROM driver_document_records WHERE driver_id IN (${list}) AND is_current = :t AND deleted_at IS NULL ORDER BY id`, { t: true });
  const today = new Date().toISOString().slice(0, 10); const ymd = (v) => (v ? new Date(v).toISOString().slice(0, 10) : null);
  for (const id of ids) {
    const m = []; const L = lic.filter((x) => Number(x.driver_id) === id).pop();
    if (!L || !L.front_path) m.push('Driving licence: upload the licence (front image)'); else if (['Rejected', 'Expired'].includes(L.status) || (L.expiry_date && ymd(L.expiry_date) < today)) m.push(`Driving licence is ${L.status === 'Rejected' ? 'rejected' : 'expired'}`);
    for (const t of req) {
      const d = docs.filter((x) => Number(x.driver_id) === id && x.doc_type === t).pop();
      if (d && d.status === 'Not Applicable') continue;
      if (!d || !d.path) m.push(`${t}: not uploaded`); else if (['Rejected', 'Expired'].includes(d.status) || (d.expiry_date && ymd(d.expiry_date) < today)) m.push(`${t} is ${d.status === 'Rejected' ? 'rejected' : 'expired'}`);
    }
    out[id] = m;
  }
  return out;
}
const S = {};
S.list = async (qs) => {
  const w = ['d.deleted_at IS NULL', 'd.transporter_id IS NOT NULL']; const r = {};
  if (qs.search) { w.push('(LOWER(d.name) LIKE :s OR LOWER(d.code) LIKE :s OR d.phone LIKE :s)'); r.s = K.like(qs.search); }
  if (qs.type) { w.push('d.driver_type = :ty'); r.ty = String(qs.type); }
  if (qs.transporter_id) { w.push('d.transporter_id = :tr'); r.tr = Number(qs.transporter_id); }
  const rows = await q(`SELECT d.*, t.name transporter_name, t.code transporter_code FROM drivers d LEFT JOIN transporters t ON t.id = d.transporter_id WHERE ${w.join(' AND ')} ORDER BY d.id DESC LIMIT 3000`, r);
  for (const x of rows) await require('./PartnerDriverSync').syncDriver(x.id);   // pick up documents uploaded in the Transporter app
  const A = await C.assess(rows.map((x) => x.id)); const BL = await approvalBlockers(rows.map((x) => x.id));
  let all = rows.map((d) => { const a = A[d.id] || {}; const v = d.verification_status || 'Pending';
    return { id: d.id, code: d.code, name: d.name, phone: d.phone, driver_type: d.driver_type || 'partner', employment_type: (require('./AppSync').DRIVER_TYPES[d.driver_type || 'partner'] || {}).employment_type || null, transporter_id: d.transporter_id, transporter_name: d.transporter_name, transporter_code: d.transporter_code, status: d.status, verification_status: v, activated: !!d.user_id && !['Under Review', 'Rejected', 'Suspended', 'Inactive'].includes(d.status), invite_status: d.user_id ? 'active' : 'pending', licence_status: a.licence_status, document_status: a.document_status, approval_blockers: BL[d.id] || [], can_approve: !(BL[d.id] || []).length, missing_documents: [...(a.licence_status === 'Verified' ? [] : ['Driving Licence']), ...(a.missing_documents || [])], reasons: a.reasons || [], activation_blockers: [...(d.driver_type === 'owner_operator' && !d.vehicle_id ? ['needs_vehicle'] : []), ...(d.driver_type === 'co_driver' && !d.main_driver_id ? ['needs_main_driver'] : []), ...(a.licence_status && !['Verified', 'Renewal Required'].includes(a.licence_status) ? ['licence_pending'] : []), ...((a.missing_documents || []).length || ['Expired', 'Rejected'].includes(a.document_status) ? ['documents_pending'] : []), ...(a.suspension ? ['suspended'] : [])], eligible: !!a.eligible, created_at: d.created_at }; });
  const counts = {}; all.forEach((x) => { counts[x.verification_status] = (counts[x.verification_status] || 0) + 1; });
  if (qs.status) all = all.filter((x) => x.verification_status === qs.status);
  K.sortRows(all, qs, ['name', 'driver_type', 'transporter_name', 'verification_status', 'created_at'], 'created_at');
  return { ...K.pageOf(all, qs, 10), counts, types: TYPES };
};

S.decide = async (id, action, body, user) => {
  K.need(user, 'driver.edit');
  const d = await one('SELECT * FROM drivers WHERE id = :id AND deleted_at IS NULL AND transporter_id IS NOT NULL', { id }); if (!d) bad('Driver not found.', 404);
  const reason = String((body || {}).reason || '').trim();
  if (action === 'reject') {
    if (!reason) bad('A rejection reason is required.', 422, { reason: 'Required.' });
    await tx(async (t) => { await update('drivers', id, { status: 'Rejected', verification_status: 'Rejected' }, t); await audit(user, id, 'driver', id, 'verification_rejected', reason, {}, t); });
    await tell(d, 'Driver rejected', `${d.name} was not approved: ${reason}`, { decision: 'rejected', reason });
  } else {
    if (['Suspended'].includes(d.status)) bad('A suspended driver can only return through the reinstatement workflow.', 409);
    const blockers = (await approvalBlockers([id]))[id] || []; if (blockers.length && d.verification_status !== 'Verified') bad('Cannot approve yet. Upload and verify: ' + blockers.join('; ') + '.', 422, { blockers });   // nothing is auto-verified until the files are really there
    // one-step approval: accept the pending licence and documents the admin is approving (rejected/expired ones still block)
    await K.run("UPDATE driver_licences SET status = 'Verified', verified_by = :u, verified_at = :n WHERE driver_id = :d AND is_current = :t AND status IN ('Pending', 'Under Review') AND deleted_at IS NULL", { u: user ? user.id : null, n: new Date(), d: id, t: true }).catch(() => {});
    await K.run("UPDATE driver_document_records SET status = 'Verified', verified_by = :u, verified_at = :n WHERE driver_id = :d AND is_current = :t AND status IN ('Uploaded', 'Under Review') AND deleted_at IS NULL", { u: user ? user.id : null, n: new Date(), d: id, t: true }).catch(() => {});
    const a = (await C.assess([id]))[id]; if (!a || !a.eligible) bad('Cannot approve yet: ' + ((a && a.reasons[0]) || 'requirements missing'), 422, { reasons: (a && a.reasons) || [] });
    await tx(async (t) => { await update('drivers', id, { status: ['Assigned', 'On Trip'].includes(d.status) ? d.status : 'Available', verification_status: 'Verified' }, t); await audit(user, id, 'driver', id, 'verification_approved', reason || 'Approved', {}, t); });
    await tell(d, 'Driver approved', d.user_id ? `${d.name} is verified and can now receive jobs.` : `${d.name} is verified. The driver can now activate the Driver app with driver ID ${d.code}.`, { decision: 'approved' });
  }
  const row = (await S.list({ search: d.code, size: 5 })).rows.find((x) => x.id === id); return row;
};
S.TYPES = TYPES;
module.exports = S;
