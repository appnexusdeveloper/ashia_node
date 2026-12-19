'use strict';
/** Back-office review of what transporters submit from the Partner app (partner_records): approve/reject with real side effects. */
const { Op } = require('sequelize');
const models = require('../models');
const { sequelize, Transporter, PartnerRecord: P, AppUser: User, Dispatch, Vehicle } = models;

const J = (v) => { if (v == null) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return {}; } };
const fail = (m, status) => Object.assign(new Error(m), { status });
// kind -> statuses waiting for a decision, and the status an approval leads to
const KINDS = {
  registration: { open: ['pending_review'], ok: 'approved' }, kyc_submission: { open: ['pending_review'], ok: 'approved' },
  document: { open: ['pending_review'], ok: 'approved' }, vehicle_document: { open: ['pending_review'], ok: 'approved' }, driver_document: { open: ['pending_review'], ok: 'approved' },
  payout_account: { open: ['active'], ok: 'active', verify: true }, invoice: { open: ['submitted'], ok: 'approved' }, settlement_dispute: { open: ['open'], ok: 'resolved' },
  deactivation: { open: ['pending'], ok: 'approved' }, exception: { open: ['reported'], ok: 'resolved' }, recovery_request: { open: ['requested'], ok: 'dispatched' },
  delivery_exception: { open: ['reported'], ok: 'resolved' }, clarification: { open: ['open'], ok: 'answered' },
};
const summary = (kind, d) => [d.type || d.category || d.reason || d.question || d.number || '', d.amount ? `${d.amount} XAF` : '', d.description || d.account_name || ''].filter(Boolean).join(' · ').slice(0, 120);

async function list({ kind, status, limit = 200 } = {}) {
  const kinds = kind && KINDS[kind] ? [kind] : Object.keys(KINDS); const where = { kind: { [Op.in]: kinds } };
  if (status === 'all') { /* every status */ } else if (status) where.status = status; else where[Op.or] = kinds.map((k) => ({ kind: k, status: { [Op.in]: KINDS[k].open } }));
  const rows = await P.findAll({ where, order: [['id', 'DESC']], limit });
  const ts = await Transporter.findAll({ where: { id: { [Op.in]: [...new Set(rows.map((r) => r.transporter_id))] } } });
  return rows.map((r) => { const t = ts.find((x) => x.id === r.transporter_id); const d = J(r.data); return { id: r.id, kind: r.kind, status: r.status, transporter_id: r.transporter_id, transporter: t ? `${t.name} (${t.code})` : '-', summary: summary(r.kind, d), files: (d.files || []).length, created_at: r.created_at, open: KINDS[r.kind].open.includes(r.status) }; });
}

async function decide(id, decision, reason, actor) {
  if (!['approve', 'reject'].includes(decision)) throw fail('The decision must be approve or reject.', 422);
  const r = await P.findByPk(id); const cfg = r && KINDS[r.kind]; if (!cfg) throw fail('Record not found.', 404);
  if (!cfg.open.includes(r.status)) throw fail(`This item was already decided (${r.status}).`, 409);
  if (decision === 'reject' && !String(reason || '').trim()) throw fail('A reason is required to reject.', 422);
  const t = await Transporter.findByPk(r.transporter_id); const data = J(r.data); const approve = decision === 'approve';
  const meta = { decided_by: actor ? actor.id : null, decided_at: new Date().toISOString(), ...(approve ? {} : { rejection_reason: reason }) };
  let status = approve ? cfg.ok : 'rejected'; const patch = { ...data, ...meta };

  if (r.kind === 'registration' && approve) { const gaps = require('./FleetPartners').addressGaps(t); if (gaps.length) throw fail(`Complete the address step before approving or activating this transporter. Missing: ${gaps.join(', ')}.`, 422); await t.update({ status: 'Active', onboarding_status: 'Approved' }); if (t.user_id) await User.update({ partner_status: 'approved' }, { where: { id: t.user_id } }); }
  if (r.kind === 'kyc_submission') for (const d of await P.findAll({ where: { transporter_id: t.id, kind: 'document', status: 'pending_review' } })) await d.update({ status: approve ? 'approved' : 'rejected', data: { ...J(d.data), ...(approve ? {} : { rejection_reason: reason }) } });
  if (cfg.verify) { status = r.status; patch.verification = approve ? 'verified' : 'failed'; patch.verification_note = approve ? null : reason; }
  if (r.kind === 'deactivation' && approve) {
    if (await Dispatch.count({ where: { transporter_id: t.id, status: 'Assigned' } })) throw fail('The transporter still has active jobs.', 409);
    await t.update({ status: 'Inactive' }); await Vehicle.update({ status: 'Inactive' }, { where: { transporter_id: t.id } });
    if (t.user_id) { await User.update({ is_active: false }, { where: { id: t.user_id } }); await sequelize.query('UPDATE api_refresh_tokens SET revoked_at=:n WHERE user_id=:u AND revoked_at IS NULL', { replacements: { n: new Date(), u: t.user_id } }); }
  }
  await r.update({ status, data: patch });
  await P.create({ transporter_id: t.id, kind: 'notification', status: 'unread', data: { type: ['invoice', 'settlement_dispute'].includes(r.kind) ? 'payments' : 'compliance', title: `${r.kind.replace(/_/g, ' ')} ${approve ? 'approved' : 'rejected'}`, body: approve ? 'Your submission was approved.' : `Reason: ${reason}` } });
  return { id: r.id, kind: r.kind, status };
}

module.exports = { list, decide, KINDS };
