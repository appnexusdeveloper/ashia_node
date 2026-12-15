'use strict';
/** Business account controls: approval, suspension, credit limit (finance only) and audit trail. */
const X = require('./OrderEngine');
const { one, run, q, str, num, E, conflict } = X;

const regKey = (v) => str(v).toUpperCase().replace(/[^A-Z0-9]/g, '');
async function audit(customerId, userId, action, detail) {
  await run('INSERT INTO business_audit_logs (customer_id, user_id, action, detail, created_at, updated_at) VALUES (:c,:u,:a,:d,:t,:t)', { c: customerId, u: userId || null, a: action, d: JSON.stringify(detail || {}), t: new Date() });
}
async function assertUniqueReg(customerId, regNo) {
  const k = regKey(regNo); if (!k) return null;
  const dup = await one('SELECT p.customer_id, p.business_name FROM business_profiles p WHERE p.reg_key=:k AND p.customer_id<>:c AND p.deleted_at IS NULL', { k, c: customerId || 0 });
  if (dup) throw conflict(`A business with registration number ${str(regNo)} already exists (${dup.business_name}).`);
  return k;
}
async function profile(customerId) { const p = await X.profileOf(customerId); if (!p) throw E({ customer_id: ['No business profile for this customer.'] }); return p; }

async function setStatus(customerId, action, reason, user) {
  const p = await profile(customerId);
  const map = { approve: 'Active', suspend: 'Suspended', reactivate: 'Active' }; if (!map[action]) throw E({ action: ['action must be approve, suspend or reactivate.'] });
  if (action === 'suspend' && !str(reason)) throw E({ reason: ['A reason is required to suspend an account.'] });
  if (action === 'approve' && p.approved_at) throw conflict('This account is already approved.');
  if (action === 'reactivate' && p.status !== 'Suspended') throw conflict('Only a suspended account can be reactivated.');
  await run('UPDATE business_profiles SET status=:s, suspend_reason=:r, approved_by=COALESCE(approved_by,:u), approved_at=COALESCE(approved_at,:t), updated_at=:t WHERE customer_id=:c', { s: map[action], r: action === 'suspend' ? str(reason).slice(0, 255) : null, u: action === 'approve' ? user.id : null, t: new Date(), c: customerId });
  await audit(customerId, user.id, action, { reason: str(reason) });
  await require('./Notifier').notify(customerId, 'account', `Business account ${action === 'suspend' ? 'suspended' : action === 'approve' ? 'approved' : 'reactivated'}`, p.business_name, { action }).catch(() => {});
  return X.profileOf(customerId);
}
async function setCredit(customerId, b, user) {
  const p = await profile(customerId); const limit = Number(b.credit_limit); const days = b.credit_period_days === undefined || b.credit_period_days === '' ? p.credit_period_days : parseInt(b.credit_period_days, 10);
  if (!(limit >= 0)) throw E({ credit_limit: ['Credit limit must be zero or more.'] }); if (!(days >= 0 && days <= 365)) throw E({ credit_period_days: ['Credit period must be 0-365 days.'] });
  const out = await outstanding(customerId); if (limit > 0 && limit < out) throw conflict(`Credit limit cannot be below the current outstanding balance (${out}).`);
  await run('UPDATE business_profiles SET credit_limit=:l, credit_period_days=:d, updated_at=:t WHERE customer_id=:c', { l: limit, d: days, t: new Date(), c: customerId });
  await audit(customerId, user.id, 'credit', { from: num(p.credit_limit), to: limit, days });
  return X.profileOf(customerId);
}
async function outstanding(customerId, excludeOrderId = 0) {
  const r = await one("SELECT COALESCE(SUM(amount - paid_amount),0) n FROM transport_orders WHERE customer_id=:c AND id<>:x AND deleted_at IS NULL AND stage<>'Rejected' AND amount>paid_amount", { c: customerId, x: excludeOrderId }); return num(r && r.n);
}
/** Called before charges are set: a credit customer may not exceed their limit. */
async function assertCredit(order, newAmount) {
  const p = await X.profileOf(order.customer_id); if (!p || !(num(p.credit_limit) > 0)) return;
  const exposure = (await outstanding(order.customer_id, order.id)) + Number(newAmount) - num(order.paid_amount);
  if (exposure > num(p.credit_limit)) throw conflict(`Credit limit exceeded: outstanding would be ${exposure} against a limit of ${num(p.credit_limit)}.`);
}
async function detail(customerId) {
  const p = await profile(customerId);
  const orders = await q('SELECT id, ref, category, stage, amount, paid_amount, pay_status, currency, created_at FROM transport_orders WHERE customer_id=:c AND deleted_at IS NULL ORDER BY id DESC LIMIT 100', { c: customerId });
  const log = await q('SELECT l.action, l.detail, l.created_at, u.name user FROM business_audit_logs l LEFT JOIN users u ON u.id=l.user_id WHERE l.customer_id=:c ORDER BY l.id DESC LIMIT 100', { c: customerId });
  const BX = require('./BusinessExtras');
  return { profile: p, orders, outstanding: await outstanding(customerId), audit: log, contacts: await BX.contacts(customerId), addresses: await BX.addresses(customerId), documents: await BX.documents(customerId) };
}
module.exports = { regKey, audit, assertUniqueReg, setStatus, setCredit, assertCredit, outstanding, detail };
