'use strict';
/** Admin side of documents and KYC that partners submit from the Transporter app (partner_records). */
const path = require('path');
const fs = require('fs');
const { models, sequelize } = require('../models');
const config = require('../config');
const P = models.PartnerRecord;
const REQUIRED = () => require('../support/PartnerReference').documentTypes.filter((d) => d.required);
const bad = (m, s = 422) => { const e = new Error(m); e.status = s; throw e; };
const J = (v) => { if (v && typeof v === 'object') return v; try { return JSON.parse(v || '{}'); } catch (_) { return {}; } };
const ts = () => new Date().toISOString();
const audit = (user, id, action, detail, entity = 'transporter') => sequelize.query('INSERT INTO fleet_audit_logs (user_id,entity,entity_id,action,detail,created_at,updated_at) VALUES (:u,:e,:i,:a,:d,:n,:n)', { replacements: { u: user ? user.id : null, e: entity, i: id, a: action, d: detail ? String(detail).slice(0, 500) : null, n: ts() } });
/** In-app notification plus a best-effort push to the partner's active devices (never blocks or fails the review action). */
const notify = async (tid, title, body) => {
  const n = await P.create({ transporter_id: tid, kind: 'notification', status: 'unread', data: { type: 'compliance', title, body } });
  try {
    const Push = require('./Push');
    const devs = await P.findAll({ where: { transporter_id: tid, kind: 'device', status: 'active' } });
    await Promise.all(devs.map((d) => Push.send({ token: d.ref, platform: J(d.data).platform }, title, String(body), 'app://compliance').catch(() => false)));
  } catch (_) { /* push is best-effort */ }
  return n;
};
const docRow = async (tid, docId) => { const r = await P.findOne({ where: { id: Number(docId), transporter_id: tid, kind: 'document' } }); if (!r) bad('Document not found.', 404); return r; };
const vehicleDocRow = async (vehicleId, docId) => {
  const rows = await sequelize.query("SELECT id,transporter_id FROM vehicles WHERE id=:id AND deleted_at IS NULL", { replacements: { id: Number(vehicleId) }, type: 'SELECT' });
  if (!rows[0]) bad('Vehicle not found.', 404);
  const r = await P.findOne({ where: { id: Number(docId), transporter_id: rows[0].transporter_id, kind: 'vehicle_document', scope: 'vehicle', ref_id: Number(vehicleId) } });
  if (!r) bad('Vehicle document not found.', 404);
  return r;
};
const last = (tid, kind) => P.findOne({ where: { transporter_id: tid, kind }, order: [['id', 'DESC']] });
const setTransporter = (tid, f) => sequelize.query(`UPDATE transporters SET ${Object.keys(f).map((k) => `${k}=:${k}`).join(',')}, updated_at=:__n WHERE id=:__id`, { replacements: { ...f, __n: ts(), __id: tid } });

const NUMBER_COL = { insurance: 'insurance_no', fitness: 'fitness_cert', roadworthiness: 'fitness_cert', pollution: 'pollution_cert', permit: 'permit_details' };
const EXPIRY_COL = { insurance: 'insurance_expiry', fitness: 'fitness_expiry', roadworthiness: 'fitness_expiry', registration: 'reg_expiry', permit: 'permit_expiry', pollution: 'pollution_expiry' };
/** Copies the latest expiry and number of each APPROVED app document type onto the vehicle row (never overwrites with empty; pending uploads change nothing). */
const syncVehicleExpiries = async (vehicleId) => {
  const rows = await P.findAll({ where: { kind: 'vehicle_document', scope: 'vehicle', ref_id: Number(vehicleId) }, order: [['id', 'ASC']] });
  const f = {};
  for (const r of rows) { if (r.status !== 'approved') continue; /* only an approved document may change what Admin shows as current */ const d = J(r.data); const col = EXPIRY_COL[d.type]; if (col && d.expiry_date) f[col] = String(d.expiry_date).slice(0, 10); const nc = NUMBER_COL[d.type]; if (nc && (d.number || d.authority)) f[nc] = (d.type === 'permit' ? [d.number, d.authority].filter(Boolean).join(' · ') : String(d.number || '')).slice(0, 255); }
  const keys = Object.keys(f); if (!keys.length) return;
  try { await sequelize.query(`UPDATE vehicles SET ${keys.map((k) => `${k}=:${k}`).join(',')}, updated_at=:__n WHERE id=:__id`, { replacements: { ...f, __n: ts(), __id: Number(vehicleId) } }); } catch (_) { /* column missing before migrate */ }
};
/** Registration + insurance + roadworthiness all approved => the vehicle becomes Verified (no extra "Mark verified" click). */
const autoVerifyVehicle = async (vehicleId, user) => {
  const rows = await P.findAll({ where: { kind: 'vehicle_document', scope: 'vehicle', ref_id: Number(vehicleId), status: 'approved' } });
  const got = new Set(rows.map((r) => J(r.data).type)); if (!(got.has('registration') && got.has('insurance') && (got.has('roadworthiness') || got.has('fitness')))) return false;
  const [v] = await sequelize.query('SELECT id, status, verification_status FROM vehicles WHERE id=:id AND deleted_at IS NULL', { replacements: { id: Number(vehicleId) }, type: 'SELECT' }); if (!v || v.verification_status === 'Rejected') return false;
  // The Fleet directory only shows Verified when a 'verification_verified' audit row exists (FleetPartners.effectiveVehicle), so write exactly that.
  const [au] = await sequelize.query("SELECT COUNT(*) AS n FROM fleet_audit_logs WHERE entity='vehicle' AND entity_id=:id AND action='verification_verified'", { replacements: { id: Number(vehicleId) }, type: 'SELECT' });
  if (v.verification_status === 'Verified' && Number(au.n) > 0) return false;
  if (v.verification_status !== 'Verified') { const st = ['Pending Registration', 'Under Verification'].includes(v.status) ? ', status=\'Available\'' : ''; await sequelize.query(`UPDATE vehicles SET verification_status='Verified'${st}, updated_at=:n WHERE id=:id`, { replacements: { n: ts(), id: Number(vehicleId) } }); }
  if (!Number(au.n)) await audit(user, Number(vehicleId), 'verification_verified', 'Auto-verified: registration, insurance and roadworthiness approved', 'vehicle');
  return true;
};
/** Heals vehicles whose three documents were approved before auto-verify existed (or by another path). */
const healVehicles = async () => {
  try { const ids = await sequelize.query("SELECT DISTINCT p.ref_id id FROM partner_records p JOIN vehicles v ON v.id = p.ref_id AND v.deleted_at IS NULL AND v.verification_status <> 'Rejected' WHERE p.kind='vehicle_document' AND p.scope='vehicle' AND p.status='approved'", { type: 'SELECT' }); for (const x of ids) await autoVerifyVehicle(x.id, null).catch(() => {}); } catch (_) { /* best effort */ }
};
const S = {
  syncVehicleExpiries, autoVerifyVehicle, healVehicles,
  async hasSub(tid) { return P.count({ where: { transporter_id: tid, kind: 'kyc_submission' } }); },
  async event(user, tid, action, from, to, reason) { await sequelize.query('INSERT INTO kyc_events (transporter_id,action,from_status,to_status,reason,user_id,created_at,updated_at) VALUES (:t,:a,:f,:s,:r,:u,:n,:n)', { replacements: { t: tid, a: String(action).slice(0, 40), f: from ? String(from).slice(0, 30) : null, s: to ? String(to).slice(0, 30) : null, r: reason ? String(reason).slice(0, 255) : null, u: user ? user.id : null, n: ts() } }); },
  async count(tid) { return P.count({ where: { transporter_id: tid, kind: 'document', status: ['draft', 'pending_review', 'approved', 'rejected'] } }); },
  async documents(tid) {
    const rows = await P.findAll({ where: { transporter_id: tid, kind: 'document' }, order: [['id', 'DESC']] });
    const [tr] = await sequelize.query('SELECT country FROM transporters WHERE id=:id', { replacements: { id: tid }, type: 'SELECT' }); const PM = require('./PartnerMaster'); const list = await PM.types('document_type', tr && tr.country); const cur = new Set(list.map((x) => x.code)); const names = new Map(require('../support/PartnerReference').allDocumentTypes().map((x) => [x.code, x.name])); for (const x of list) names.set(x.code, x.name);
    return rows.filter((r) => r.status !== 'deleted').map((r) => { const d = J(r.data); const f = (d.files || [])[0]; return { id: r.id, type: d.type || null, name: names.get(d.type) || d.type || null, legacy: !!d.type && !cur.has(d.type), number: d.number || null, expiry_date: d.expiry_date || null, status: r.status, rejection_reason: d.rejection_reason || null, superseded: r.status === 'superseded', filename: f ? f.name : null, file_url: f ? `/admin/fp-api/app-documents/${r.id}/file?transporter_id=${tid}` : null, uploaded_at: r.created_at || r.createdAt || null }; });
  },
  async vehicleDocuments(vehicleId) {
    await autoVerifyVehicle(vehicleId, null).catch(() => {});
    const rows = await P.findAll({ where: { kind: 'vehicle_document', scope: 'vehicle', ref_id: Number(vehicleId) }, order: [['id', 'DESC']] });
    return rows.filter((r) => r.status !== 'deleted').map((r) => { const d = J(r.data); const f = (d.files || [])[0]; return { id: r.id, type: d.type || null, number: d.number || null, authority: d.authority || null, issue_date: d.issue_date || null, expiry_date: d.expiry_date || null, status: r.status, rejection_reason: d.rejection_reason || null, filename: f ? f.name : null, file_url: f ? `/admin/fp-api/vehicle-app-documents/${r.id}/file?vehicle_id=${vehicleId}` : null, uploaded_at: r.created_at || r.createdAt || null }; });
  },
  async vehicleDecide(vehicleId, docId, decision, reason, user) {
    const r = await vehicleDocRow(vehicleId, docId); const d = J(r.data);
    if (['deleted', 'superseded'].includes(r.status)) bad('This document is no longer current.', 409);
    if (decision === 'approve' || decision === 'verify') {
      await r.update({ status: 'approved', data: { ...d, rejection_reason: null, verified_by: user ? user.id : null, verified_at: ts() } });
      if (d.replaces) { const old = await P.findOne({ where: { id: Number(d.replaces), transporter_id: r.transporter_id, kind: 'vehicle_document' } }); if (old && old.status === 'approved') { const od = J(old.data); const root = path.resolve(config.paths.storage, 'app', 'private', 'partner'); for (const f of od.files || []) { const abs = path.resolve(root, f.path || ''); if (abs.startsWith(root + path.sep)) await fs.promises.unlink(abs).catch(() => {}); } await old.update({ status: 'superseded', data: { ...od, files: [] } }); } }
      // one approved record per type: every older approved record of the same type on this vehicle is superseded (its file is removed)
      for (const old of await P.findAll({ where: { transporter_id: r.transporter_id, kind: 'vehicle_document', scope: 'vehicle', ref_id: Number(vehicleId), status: 'approved' } })) {
        if (old.id === r.id || J(old.data).type !== d.type || old.id > r.id) continue;
        const od = J(old.data); const root = path.resolve(config.paths.storage, 'app', 'private', 'partner'); for (const f of od.files || []) { const abs = path.resolve(root, f.path || ''); if (abs.startsWith(root + path.sep)) await fs.promises.unlink(abs).catch(() => {}); }
        await old.update({ status: 'superseded', data: { ...od, files: [] } });
      }
      await audit(user, Number(vehicleId), 'app_document_verified', `${d.type} #${r.id}`, 'vehicle');
    } else if (decision === 'reject') {
      if (!String(reason || '').trim()) bad('A rejection reason is required.');
      await r.update({ status: 'rejected', data: { ...d, rejection_reason: String(reason).trim(), rejected_at: ts() } });
      await audit(user, Number(vehicleId), 'app_document_rejected', `${d.type} #${r.id}: ${reason}`, 'vehicle');
      await notify(Number(r.transporter_id), 'Vehicle document rejected', `${d.type}: ${String(reason).trim()}`);
    } else bad('Decision must be approve or reject.');
    await syncVehicleExpiries(vehicleId);
    if (decision === 'approve' || decision === 'verify') await autoVerifyVehicle(vehicleId, user);
    return S.vehicleDocuments(vehicleId);
  },
  async vehicleFile(vehicleId, docId) {
    const r = await vehicleDocRow(vehicleId, docId); if (r.status === 'deleted') bad('Document not found.', 404);
    const f = (J(r.data).files || [])[0]; if (!f) bad('No file on this document.', 404);
    const root = path.resolve(config.paths.storage, 'app', 'private', 'partner'); const abs = path.resolve(root, f.path);
    if (!abs.startsWith(root + path.sep)) bad('Invalid file.', 400);
    return { f, abs };
  },
  file: async (tid, docId) => { const r = await docRow(Number(tid), docId); if (r.status === 'deleted') bad('Document not found.', 404); const f = (J(r.data).files || [])[0]; if (!f) bad('No file on this document.', 404); const root = path.resolve(config.paths.storage, 'app', 'private', 'partner'); const abs = path.resolve(root, f.path); if (!abs.startsWith(root + path.sep)) bad('Invalid file.', 400); return { f, abs }; },
  async decide(tid, docId, decision, reason, user) {
    const r = await docRow(tid, docId);
    if (r.status === 'superseded' || r.status === 'deleted') bad('This document has been replaced.', 409);
    const d = J(r.data);
    const prev = r.status;
    if (decision === 'approve' || decision === 'verify') { await r.update({ status: 'approved', data: { ...d, rejection_reason: null, verified_by: user ? user.id : null, verified_at: ts() } }); await audit(user, tid, 'app_document_verified', `${d.type} #${r.id}`); await S.event(user, tid, 'document_verified', prev, 'approved', d.type); }
    else if (decision === 'reject') { if (!String(reason || '').trim()) bad('A rejection reason is required.'); await r.update({ status: 'rejected', data: { ...d, rejection_reason: String(reason).trim(), rejected_at: ts() } }); await audit(user, tid, 'app_document_rejected', `${d.type} #${r.id}: ${reason}`); await S.event(user, tid, 'document_rejected', prev, 'rejected', `${d.type}: ${reason}`); await notify(tid, 'Document rejected', `${d.type}: ${String(reason).trim()}`); }
    else bad('Decision must be approve or reject.');
    return S.documents(tid);
  },
  /** Admin verification of a partner's payout account (verified | failed), with a push/in-app notification. */
  async payoutDecide(tid, accId, decision, note, user) {
    const r = await P.findOne({ where: { id: Number(accId), transporter_id: tid, kind: 'payout_account' } }); if (!r || r.status === 'deleted') bad('Payout account not found.', 404);
    const d = J(r.data); const dec = ['approve', 'verify', 'verified'].includes(decision) ? 'verified' : ['reject', 'failed'].includes(decision) ? 'failed' : null; if (!dec) bad('Decision must be verify or reject.');
    if (dec === 'failed' && !String(note || '').trim()) bad('A reason is required when rejecting a payout account.');
    await r.update({ data: { ...d, verification: dec, verification_note: dec === 'failed' ? String(note).trim() : null, verified_by: user ? user.id : null, verified_at: ts() } });
    await audit(user, tid, dec === 'verified' ? 'payout_account_verified' : 'payout_account_rejected', `${d.bank || d.provider || d.type} #${r.id}${dec === 'failed' ? ': ' + note : ''}`);
    await notify(tid, dec === 'verified' ? 'Payout account verified' : 'Payout account rejected', dec === 'verified' ? 'Your payout account is verified. Payouts can be sent to it.' : `Your payout account could not be verified: ${String(note).trim()}`);
    return { id: r.id, verification: dec, note: dec === 'failed' ? String(note).trim() : null };
  },
  /** Full payout account number for finance, one account at a time; every use is written to the audit log. */
  async payoutReveal(tid, accId, user, purpose) {
    const r = await P.findOne({ where: { id: Number(accId), transporter_id: tid, kind: 'payout_account' } }); if (!r || r.status === 'deleted') bad('Payout account not found.', 404);
    const d = J(r.data); await audit(user, tid, 'payout_account_revealed', `${d.bank || d.provider || d.type} #${r.id}${purpose ? ': ' + purpose : ''}`);
    return { id: r.id, account_number: d.account_number || d.phone || null, ifsc: d.ifsc || null, iban: d.iban || null };
  },
  async purge(tid, docId, user) {
    const r = await docRow(tid, docId); const d = J(r.data);
    if (r.status === 'approved') bad('Verified documents cannot be deleted. Reject it first or replace it.', 409);
    if (r.status === 'deleted') return S.documents(tid);
    const root = path.resolve(config.paths.storage, 'app', 'private', 'partner');
    const files = (d.files || []).map((f) => path.resolve(root, f.path || '')).filter((f) => f.startsWith(root + path.sep));
    for (const abs of files) {
      await fs.promises.unlink(abs).catch((e) => { if (e.code !== 'ENOENT') throw e; });
    }
    await r.update({ status: 'deleted', data: { ...d, files: [], deleted_by: user ? user.id : null, deleted_at: ts() } });
    await audit(user, tid, 'app_document_deleted', `${d.type} #${r.id} (${r.status})`); await S.event(user, tid, 'document_deleted', r.status, 'deleted', d.type);
    return S.documents(tid);
  },
  /** KYC decision for partners that submitted through the app. */
  async kycAction(tid, action, reason, user) {
    const sub = await last(tid, 'kyc_submission'); const reg = await last(tid, 'registration'); const [[cur0]] = await sequelize.query('SELECT kyc_status FROM transporters WHERE id=:id', { replacements: { id: tid } }); const from = cur0 ? cur0.kyc_status : null; // transporters.kyc_status is the single source of truth for from_status
    if (action === 'review') { if (!sub || !['pending_review', 'under_review'].includes(sub.status)) bad('Nothing is waiting for review.', 409); if (sub.status !== 'under_review') await sub.update({ status: 'under_review', data: { ...J(sub.data), review_started_at: ts(), reviewed_by: user ? user.id : null } }); await setTransporter(tid, { kyc_status: 'Under Review', onboarding_status: 'Pending' }); await audit(user, tid, 'kyc_review_started', 'App KYC under review'); await S.event(user, tid, 'review_started', from, 'Under Review', null); return { ok: true }; }
    if (action === 'approve') {
      const [[tr]] = await sequelize.query('SELECT country, city, state FROM transporters WHERE id=:id', { replacements: { id: tid } });
      const [[ar]] = await sequelize.query("SELECT data FROM partner_records WHERE transporter_id=:id AND kind='profile_address' ORDER BY id DESC LIMIT 1", { replacements: { id: tid } }).catch(() => [[null]]);
      const ad = ar ? J(ar.data) : {}; const got = { country: (tr && tr.country) || ad.country, city: (tr && tr.city) || ad.city, state: (tr && tr.state) || ad.state || ad.region };
      const gaps = [['country', 'Country'], ['city', 'City'], ['state', 'State']].filter(([k]) => !String(got[k] || '').trim()).map(([, l]) => l);
      if (gaps.length) bad(`Complete the address step before approving this transporter. Missing: ${gaps.join(', ')}.`);
      if (tr) await sequelize.query('UPDATE transporters SET country=:c, city=:ci, state=:s WHERE id=:id', { replacements: { c: got.country, ci: got.city, s: got.state, id: tid } });
      const docs = (await S.documents(tid)).filter((x) => !x.superseded);
      const missing = (await require('./PartnerMaster').types('document_type', got.country)).filter((d) => d.required).filter((t) => !docs.some((x) => x.type === t.code && x.status === 'approved'));
      if (missing.length) bad(`Verify these required documents first: ${missing.map((m) => m.name).join(', ')}.`);
      if (sub) await sub.update({ status: 'approved' }); else await P.create({ transporter_id: tid, kind: 'kyc_submission', status: 'approved', data: {} });
      if (reg) await reg.update({ status: 'approved' });
      await setTransporter(tid, { kyc_status: 'Approved', onboarding_status: 'Approved', status: 'Active' });
      await sequelize.query("INSERT INTO kyc_events (transporter_id,action,from_status,to_status,reason,user_id,created_at,updated_at) VALUES (:t,'approved',:f,'Approved',NULL,:u,:n,:n)", { replacements: { t: tid, f: from, u: user ? user.id : null, n: ts() } }).catch(() => {});
      await audit(user, tid, 'kyc_approved', 'App KYC approved'); await notify(tid, 'KYC approved', 'Your account is active. You can now bid on loads.');
    } else if (action === 'reject' || action === 'request_documents') {
      if (!String(reason || '').trim()) bad('A reason is required.');
      const st = action === 'reject' ? 'rejected' : 'rejected';
      if (sub) await sub.update({ status: st, data: { ...J(sub.data), rejection_reason: reason } });
      if (reg && reg.status !== 'approved') await reg.update({ status: st, data: { ...J(reg.data), rejection_reason: reason } });
      await setTransporter(tid, { kyc_status: action === 'reject' ? 'Rejected' : 'Additional Documents Required' });
      await audit(user, tid, 'kyc_' + action, reason); await S.event(user, tid, action === 'reject' ? 'rejected' : 'documents_requested', from, action === 'reject' ? 'Rejected' : 'Additional Documents Required', reason); await notify(tid, action === 'reject' ? 'KYC rejected' : 'More documents needed', String(reason));
    } else bad('Unknown KYC action.');
    return { ok: true };
  },
  /** Partner submit/resubmit from the app: Not Submitted/Rejected/Additional Documents Required -> Pending Verification, with an audit row (actor = partner, user_id NULL). */
  async partnerSubmitted(tid, resubmission) {
    const [[t]] = await sequelize.query('SELECT kyc_status FROM transporters WHERE id=:id', { replacements: { id: tid } }); const from = t ? t.kyc_status : null;
    if (['Pending Verification', 'Under Review'].includes(from)) return from; // never downgrade an in-review case
    const [[tt]] = await sequelize.query('SELECT status FROM transporters WHERE id=:id', { replacements: { id: tid } });
    if (from === 'Approved' && tt && tt.status === 'Active') { // replacement documents only: the partner stays approved and active, the old versions stay valid until the new ones are verified
      await S.event(null, tid, 'documents_resubmitted', 'Approved', 'Approved', 'Replacement documents submitted via app');
      await audit(null, tid, 'documents_resubmitted', 'Replacement documents submitted (partner, app); account stays Approved/Active');
      return 'Approved';
    }
    await sequelize.query(`UPDATE transporters SET kyc_status='Pending Verification', onboarding_status=CASE WHEN onboarding_status='Approved' THEN 'Approved' ELSE 'Pending' END, status=CASE WHEN onboarding_status='Approved' AND status='Active' THEN 'Active' ELSE 'Pending' END, updated_at=:n WHERE id=:id`, { replacements: { n: ts(), id: tid } });
    await S.event(null, tid, resubmission ? 'resubmitted' : 'submitted', from, 'Pending Verification', 'Submitted by partner via app');
    await audit(null, tid, resubmission ? 'kyc_resubmitted' : 'kyc_submitted', `${from} → Pending Verification (partner, app)`);
    return 'Pending Verification';
  },
  /** Mirror registration/KYC submit from the app onto the transporter row so admin lists and KPIs agree. */
  async syncSubmitted(tid, kyc) {
    const kycSet = kyc ? ", kyc_status=CASE WHEN EXISTS (SELECT 1 FROM kyc_events e WHERE e.transporter_id=:id AND e.to_status='Approved') THEN 'Approved' ELSE 'Pending Verification' END" : '';
    await sequelize.query(`UPDATE transporters SET onboarding_status=CASE WHEN EXISTS (SELECT 1 FROM fleet_audit_logs a WHERE a.entity='transporter' AND a.entity_id=:id AND a.action='onboarding_approved') THEN 'Approved' ELSE 'Pending' END, status=CASE WHEN EXISTS (SELECT 1 FROM kyc_events e WHERE e.transporter_id=:id AND e.to_status='Approved') THEN 'Active' ELSE 'Pending' END${kycSet}, updated_at=:n WHERE id=:id`, { replacements: { n: ts(), id: tid } });
  },
};
module.exports = S;
