'use strict';
/** Finance permissions (enforced on the backend), configurable approval policies and separation of duties. */
const U = require('./util');
const { fail, q, one } = U;

const ALL = Object.freeze(['view_dashboard', 'view_revenue', 'manage_revenue', 'view_invoices', 'create_invoices', 'approve_invoices', 'record_payments', 'view_transporter', 'approve_transporter', 'process_transporter', 'view_driver', 'approve_driver',
  'process_driver', 'view_agent', 'approve_agent', 'manage_expenses', 'approve_expenses', 'view_ar', 'view_ap', 'manage_ap', 'manage_bank', 'approve_recon', 'view_gl', 'manage_journals', 'post_journals', 'reverse_journals', 'close_periods', 'view_statements', 'export', 'manage_policies']);
const VIEW = ALL.filter((p) => p.startsWith('view_') || p === 'export');
const ROLE = {
  super_admin: ALL,
  finance_manager: ALL.filter((p) => p !== 'manage_policies'),
  finance_billing: [...VIEW.filter((p) => !['view_gl', 'view_statements'].includes(p)), 'create_invoices', 'record_payments', 'manage_revenue', 'manage_expenses', 'manage_bank', 'manage_journals'],
  auditor: VIEW,
};
const roleOf = (u) => (u && u.role !== undefined && u.role !== null ? u.role : 'super_admin');
const perms = (u) => (u && u.is_active ? ROLE[roleOf(u)] || [] : []);
const can = (u, p) => perms(u).includes(p);
/** middleware factory */
const need = (p) => (req, res, next) => {
  const u = req.user || req.apiUser;
  if (can(u, p)) return next();
  U.audit(u, 'security', null, 'denied', { permission: p, path: req.originalUrl }).catch(() => {});
  return res.status(403).json({ success: false, message: 'You do not have permission to do this.' });
};
const BRANCH_FREE = ['super_admin', 'finance_manager', 'auditor'];
/** Users bound to one branch only see that branch's finance data. */
function branchScope(u) { return u && u.branch_id && !BRANCH_FREE.includes(roleOf(u)) ? Number(u.branch_id) : null; }

/** Multi-branch aware scope (IAM additional branches): null = unrestricted, else an array of branch ids. */
function branchScopeIds(u) {
  if (!u || BRANCH_FREE.includes(roleOf(u))) return null;
  let ids; try { ids = require('../services/Iam').branchScopeIds(u, u.branch_id); } catch (_) { ids = undefined; }
  if (ids === null || Array.isArray(ids)) return ids; const one = branchScope(u); return one ? [one] : null;
}
/** Adds the branch condition for list queries: authorised ids AND the optional ?branch_id filter. */
function brW(ids, qs, col, w, r) {
  const want = qs && qs.branch_id ? Number(qs.branch_id) : null;
  if (ids) { if (want && !ids.includes(want)) { w.push('1=0'); return; } const use = want ? [want] : ids; w.push(`${col} IN (${use.map((x, i) => { r['bq' + i] = x; return ':bq' + i; }).join(',')})`); } else if (want) { w.push(`${col} = :bq0`); r.bq0 = want; }
}
/** Approval authority: policy rows by entity type and amount band; separation of duties (maker ≠ checker). */
async function authorize(entity, amountC, user, makerId, t) {
  const amount = U.fromC(amountC || 0);
  const rows = await q('SELECT * FROM approval_policies WHERE entity_type = :e AND is_active = 1 ORDER BY min_amount DESC', { e: entity }, t);
  const pol = rows.find((p) => U.toC(p.min_amount) <= (amountC || 0) && (p.max_amount === null || p.max_amount === undefined || (amountC || 0) <= U.toC(p.max_amount)));
  const roles = pol ? String(pol.approver_roles).split(',').map((s) => s.trim()) : ['super_admin'];
  if (!user || !roles.includes(roleOf(user))) fail(403, `Approval of ${entity.replace(/_/g, ' ')} up to ${amount} requires one of: ${roles.join(', ')}.`);
  if ((!pol || Number(pol.require_separation)) && makerId && Number(makerId) === Number(user.id)) fail(403, 'Separation of duties: you cannot approve a transaction you created. A different authorised user must approve it.');
  return pol;
}
/** Verifier cannot be the maker either (maker-checker), unless policy separation is switched off. */
async function checkMaker(entity, user, makerId, t) {
  const pol = await one('SELECT require_separation FROM approval_policies WHERE entity_type = :e AND is_active = 1 ORDER BY min_amount LIMIT 1', { e: entity }, t);
  if ((!pol || Number(pol.require_separation)) && makerId && Number(makerId) === Number(user.id)) fail(403, 'Separation of duties: the person who created this record cannot verify it.');
}
module.exports = { branchScopeIds, brW, ALL, ROLE, perms, can, need, authorize, checkMaker, branchScope, roleOf };
