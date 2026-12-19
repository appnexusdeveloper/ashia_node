'use strict';
/** Customer KYC review: one row per customer, with that customer's uploaded documents grouped in the row. */
const { sequelize } = require('../models');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const fail = (m, status = 422) => Object.assign(new Error(m), { status });
const LABELS = { national_id: 'National ID or passport', proof_of_address: 'Proof of address', rccm_certificate: 'RCCM certificate', nif_certificate: 'NIF (tax) certificate', company_statutes: 'Company statutes', representative_id: 'Representative ID' };

async function list({ status, search } = {}) {
  const docs = await q('SELECT d.id, d.customer_id, d.doc_type, d.status, d.reject_reason, d.original_name, d.uploaded_on, d.created_at, c.name, c.code, c.kyc_status FROM customer_documents d JOIN customers c ON c.id = d.customer_id WHERE d.deleted_at IS NULL AND d.file_path IS NOT NULL ORDER BY d.id DESC');
  const by = new Map();
  for (const d of docs) {
    if (!by.has(d.customer_id)) by.set(d.customer_id, { id: d.customer_id, name: d.name, code: d.code, kyc_status: d.kyc_status || 'Pending', submitted: String(d.uploaded_on || d.created_at).slice(0, 10), docs: [] });
    by.get(d.customer_id).docs.push({ ...d, label: LABELS[d.doc_type] || d.doc_type });
  }
  let rows = [...by.values()].map((c) => ({ ...c, pending: c.docs.filter((x) => x.status === 'Pending').length }));
  const counts = { pending: rows.filter((r) => r.pending).length, verified: rows.filter((r) => r.kyc_status === 'Verified').length, rejected: rows.filter((r) => r.kyc_status === 'Rejected').length, total: rows.length };
  if (status === 'pending') rows = rows.filter((r) => r.pending);
  else if (status === 'verified') rows = rows.filter((r) => r.kyc_status === 'Verified');
  else if (status === 'rejected') rows = rows.filter((r) => r.kyc_status === 'Rejected');
  const s = String(search || '').trim().toLowerCase();
  if (s) rows = rows.filter((r) => `${r.name} ${r.code}`.toLowerCase().includes(s));
  rows.sort((a, b) => (b.pending > 0) - (a.pending > 0));
  return { rows, counts };
}

async function decide(docId, decision, reason) {
  if (!['approve', 'reject'].includes(decision)) throw fail('The decision must be approve or reject.');
  if (decision === 'reject' && !String(reason || '').trim()) throw fail('Enter a rejection reason so the customer knows what to fix.');
  const [d] = await q('SELECT * FROM customer_documents WHERE id=:i AND deleted_at IS NULL AND file_path IS NOT NULL', { i: docId });
  if (!d) throw fail('Document not found.', 404);
  const st = decision === 'approve' ? 'Verified' : 'Rejected';
  await sequelize.query('UPDATE customer_documents SET status=:s, reject_reason=:r, updated_at=:t WHERE id=:i', { replacements: { s: st, r: st === 'Rejected' ? String(reason).trim().slice(0, 190) : null, t: new Date(), i: docId } });
  const [c] = await q("SELECT SUM(CASE WHEN status='Rejected' THEN 1 ELSE 0 END) rej, SUM(CASE WHEN status='Pending' THEN 1 ELSE 0 END) pen, SUM(CASE WHEN status='Verified' THEN 1 ELSE 0 END) ok FROM customer_documents WHERE customer_id=:c AND deleted_at IS NULL AND file_path IS NOT NULL", { c: d.customer_id });
  const [cur] = await q('SELECT kyc_status FROM customers WHERE id=:i', { i: d.customer_id }); const next = Number(c.rej) ? 'Rejected' : (['Verified', 'Under Review', 'Additional Information Required'].includes(cur.kyc_status) ? cur.kyc_status : 'Pending'); // verification itself is a separate reviewer action (Customers > KYC)
  await sequelize.query('UPDATE customers SET kyc_status=:s, updated_at=:t WHERE id=:i', { replacements: { s: next, t: new Date(), i: d.customer_id } });
  try {
    const lbl = (LABELS && LABELS[d.doc_type || d.type]) || String(d.doc_type || d.type || 'document').replace(/_/g, ' ').replace(/^./, (m) => m.toUpperCase());
    await require('./Notifier').notify(d.customer_id, 'document', 'Document ' + (decision === 'approve' ? 'verified' : 'rejected'), decision === 'approve' ? `${lbl} was verified.` : `${lbl}: ${String(reason).trim()}`, { entity: 'customer_document', id: docId, status: decision === 'approve' ? 'verified' : 'rejected', entity_id: docId, scope: 'customer_document', ref_id: docId, ref: `customer_document:${docId}`, document: d.id });
  } catch (_) { /* best effort */ }
  return { id: docId, status: st, customer_status: next };
}
module.exports = { list, decide, LABELS };
