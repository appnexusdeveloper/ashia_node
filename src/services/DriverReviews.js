'use strict';
/** Back-office review of what drivers submit from the Driver App (driver_records): approve/reject with real side effects. */
const { Op } = require('sequelize');
const models = require('../models');
const { sequelize, Driver, DriverRecord: R, DriverPayout, AppUser: User, Dispatch } = models;

const J = (v) => { if (v == null) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return {}; } };
// kind -> statuses that are waiting for a decision, and the status an approval leads to
const KINDS = {
  document: { open: ['pending_review'], ok: 'approved' }, vehicle_document: { open: ['pending_review'], ok: 'approved' },
  verification_submission: { open: ['pending_review'], ok: 'approved' }, change_request: { open: ['pending'], ok: 'approved' },
  inspection: { open: ['under_review', 'submitted'], ok: 'approved' }, availability_request: { open: ['pending'], ok: 'approved' },
  advance: { open: ['pending'], ok: 'approved' }, reimbursement: { open: ['pending'], ok: 'approved' }, settlement: { open: ['pending'], ok: 'approved' },
  deactivation: { open: ['pending'], ok: 'approved' }, departure_request: { open: ['pending'], ok: 'approved' }, route_deviation: { open: ['pending'], ok: 'approved' },
  close_out: { open: ['pending_review'], ok: 'approved' }, incident: { open: ['reported', 'sos'], ok: 'resolved' }, support_request: { open: ['requested'], ok: 'dispatched' },
  border_exception: { open: ['open'], ok: 'resolved' }, cargo_discrepancy: { open: ['open'], ok: 'resolved' }, assignment_issue: { open: ['open'], ok: 'resolved' },
  vehicle_mismatch: { open: ['open'], ok: 'resolved' }, maintenance_report: { open: ['open'], ok: 'resolved' }, ticket: { open: ['open'], ok: 'closed' },
};
const MONEY = ['advance', 'reimbursement', 'settlement'];

async function list({ kind, status, driver, limit = 200 } = {}) {
  const kinds = kind && KINDS[kind] ? [kind] : Object.keys(KINDS);
  const where = { kind: { [Op.in]: kinds } };
  if (status === 'all') { /* every status */ } else if (status) where.status = status; else where[Op.or] = kinds.map((k) => ({ kind: k, status: { [Op.in]: KINDS[k].open } }));
  if (driver) where.driver_id = Number(driver);
  const rows = await R.findAll({ where, order: [['id', 'DESC']], limit });
  const drivers = await Driver.findAll({ where: { id: { [Op.in]: [...new Set(rows.map((r) => r.driver_id))] } } });
  const profiles = {}; for (const p of await R.findAll({ where: { kind: 'profile', driver_id: { [Op.in]: [...new Set(rows.map((r) => r.driver_id))] } }, order: [['id', 'ASC']] })) profiles[p.driver_id] = J(p.data);
  const oldValue = (d, data, prof) => (data.old_value !== undefined ? data.old_value : (d && d[data.field] !== undefined && d[data.field] !== null ? d[data.field] : ((prof || {})[data.field] ?? null)));
  return rows.map((r) => { const d = drivers.find((x) => x.id === r.driver_id); const data = J(r.data); return { id: r.id, kind: r.kind, status: r.status, driver_id: r.driver_id, driver: d ? `${d.name} (${d.code})` : '-', dispatch_id: r.dispatch_id, summary: r.kind === 'change_request' ? `${data.field}: ${oldValue(d, data, profiles[r.driver_id])} → ${data.new_value}` : summary(r.kind, data), ...(r.kind === 'change_request' ? { driver_code: d ? d.code : null, field: data.field, old_value: oldValue(d, data, profiles[r.driver_id]), new_value: data.new_value, reason: data.reason || null } : {}), files: (data.files || []).length, created_at: r.created_at, open: KINDS[r.kind].open.includes(r.status) }; });
}
function summary(kind, d) {
  const pick = d.type || d.category || d.field || d.reason || d.subject || d.description || d.event_type || '';
  return [pick, d.amount ? `${d.amount} XAF` : '', d.new_value ? `→ ${d.new_value}` : ''].filter(Boolean).join(' · ').slice(0, 120);
}

async function decide(id, decision, reason, actor) {
  if (!['approve', 'reject'].includes(decision)) throw Object.assign(new Error('The decision must be approve or reject.'), { status: 422 });
  const r = await R.findByPk(id); const cfg = r && KINDS[r.kind];
  if (!cfg) throw Object.assign(new Error('Record not found.'), { status: 404 });
  if (!cfg.open.includes(r.status)) throw Object.assign(new Error(`This item was already decided (${r.status}).`), { status: 409 });
  if (decision === 'reject' && !String(reason || '').trim()) throw Object.assign(new Error('A reason is required to reject.'), { status: 422 });
  const d = await Driver.findByPk(r.driver_id); const data = J(r.data); const approve = decision === 'approve';
  const newStatus = approve ? cfg.ok : 'rejected';
  const extra = { decided_by: actor ? actor.id : null, decided_at: new Date().toISOString(), ...(approve ? {} : { rejection_reason: reason }) };

  if (approve) {
    if (r.kind === 'change_request') { const pr = await R.findOne({ where: { driver_id: d.id, kind: 'profile' }, order: [['id', 'DESC']] }); extra.old_value = d[data.field] !== undefined && d[data.field] !== null ? d[data.field] : ((pr && J(pr.data)[data.field]) ?? null); await applyChange(d, data); }
    if (r.kind === 'verification_submission') { if (d.user_id) await User.update({ partner_status: 'approved' }, { where: { id: d.user_id } }); }
    if (r.kind === 'deactivation') {
      if (await Dispatch.count({ where: { driver_id: d.id, status: 'Assigned' } })) throw Object.assign(new Error('The driver still has open trips. Reassign or complete them first.'), { status: 409 });
      await d.update({ status: 'Inactive' });
      if (d.user_id) { await User.update({ is_active: false }, { where: { id: d.user_id } }); await sequelize.query('UPDATE api_refresh_tokens SET revoked_at=:n WHERE user_id=:u AND revoked_at IS NULL', { replacements: { n: new Date(), u: d.user_id } }); }
    }
    if (MONEY.includes(r.kind)) { const p = await DriverPayout.create({ number: `DP-${Date.now().toString().slice(-7)}`, driver_id: d.id, allowance: r.kind === 'advance' ? 0 : Number(data.amount || 0), bonus: 0, method: r.kind, status: 'Pending' }); extra.payout_id = p.id; if (r.kind === 'advance') await p.update({ allowance: Number(data.amount || 0) }); }
    if (r.kind === 'close_out' && r.dispatch_id) extra.reviewed = true;
  }
  await r.update({ status: newStatus, data: { ...data, ...extra } });
  if (r.kind === 'document' && data.renews && approve) { const old = await R.findByPk(data.renews); if (old) await old.update({ status: 'superseded' }); }
  await R.create({ driver_id: r.driver_id, dispatch_id: r.dispatch_id, kind: 'notification', status: 'unread', data: { type: ['advance', 'reimbursement', 'settlement'].includes(r.kind) ? 'payments' : 'system', title: `${r.kind.replace(/_/g, ' ')} ${approve ? 'approved' : 'rejected'}`, body: approve ? 'Your submission was approved.' : `Reason: ${reason}` } });
  return { id: r.id, kind: r.kind, status: newStatus };
}

async function applyChange(d, data) {
  const v = String(data.new_value);
  if (data.field === 'name') return d.update({ name: v.slice(0, 255) });
  if (data.field === 'phone') {
    if (d.user_id) { if (await User.findOne({ where: { phone: v, id: { [Op.ne]: d.user_id } } })) throw Object.assign(new Error('That phone number is already used by another account.'), { status: 409 }); await User.update({ phone: v }, { where: { id: d.user_id } }); }
    return d.update({ phone: v });
  }
  const prof = await R.findOne({ where: { driver_id: d.id, kind: 'profile' }, order: [['id', 'DESC']] });
  if (prof) return prof.update({ data: { ...J(prof.data), [data.field]: v } });
  return R.create({ driver_id: d.id, kind: 'profile', data: { [data.field]: v } });
}

const FLOW = { Pending: ['Approved', 'Cancelled'], Approved: ['Paid', 'Cancelled'] };
const DECIDERS = ['super_admin', 'finance_manager'];
async function payouts(status) { return (await DriverPayout.findAll({ where: { status: status ? status : { [Op.in]: ['Pending', 'Approved'] } }, order: [['id', 'DESC']], limit: 200 })).map((x) => ({ id: x.id, number: x.number, driver_id: x.driver_id, amount: Number(x.allowance || 0) + Number(x.bonus || 0), method: x.method, status: x.status, created_at: x.created_at })); }
/** Manual payout step (no gateway): Pending -> Approved -> Paid, finance roles only. Paying needs a method and a reference. */
async function payout(id, to, { method, reference } = {}, actor) {
  const err = (m, status) => Object.assign(new Error(m), { status });
  if (!actor || !DECIDERS.includes(actor.role)) throw err('Only finance managers can change payouts.', 403);
  const p = await DriverPayout.findByPk(id); if (!p) throw err('Payout not found.', 404);
  if (!(FLOW[p.status] || []).includes(to)) throw err(`A ${p.status} payout cannot become ${to}.`, 409);
  const upd = { status: to, decided_by: actor.id };
  if (to === 'Paid') {
    if (!['Bank', 'MTN MoMo', 'Orange Money', 'Cash'].includes(method)) throw err('Choose a payment method.', 422);
    if (!String(reference || '').trim()) throw err('A payment reference is required.', 422);
    upd.method = method;
  }
  await p.update(upd);
  for (const r of await R.findAll({ where: { driver_id: p.driver_id, kind: { [Op.in]: MONEY }, status: 'approved' } })) if (J(r.data).payout_id === p.id) await r.update({ status: to === 'Paid' ? 'paid' : r.status, data: { ...J(r.data), ...(to === 'Paid' ? { paid_reference: String(reference).trim(), paid_at: new Date().toISOString() } : {}) } });
  await R.create({ driver_id: p.driver_id, kind: 'notification', status: 'unread', data: { type: 'payments', title: `Payment ${p.number} ${to.toLowerCase()}`, body: to === 'Paid' ? `Paid via ${method}. Reference: ${String(reference).trim()}` : '' } });
  return { id: p.id, number: p.number, status: to };
}

module.exports = { list, decide, KINDS, payouts, payout };
