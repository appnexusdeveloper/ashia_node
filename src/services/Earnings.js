'use strict';
/**
 * Commission, marketplace ledger (double entry), transporter earnings, withdrawals and refunds for customer-selected bookings.
 * A booking belongs to this flow when it has an ACTIVE row in booking_commissions (written when the customer selects a quotation).
 * Commission = accepted fare x percent. No tax, gateway fee or other deduction is taken from the transporter.
 * Money lifecycle: payment -> CUSTOMER_FUNDS -> (fully paid) TRANSPORTER_PENDING + COMMISSION_PENDING -> (delivery verified) TRANSPORTER_AVAILABLE + PLATFORM_COMMISSION
 *   -> (withdrawal) PAYOUT_CLEARING -> (paid) GATEWAY_CLEARING. Balances are always derived from the ledger, never stored.
 */
const { sequelize } = require('../models');

const q = (sql, r, t) => sequelize.query(sql, { replacements: r || {}, type: 'SELECT', transaction: t || null });
const run = (sql, r, t) => sequelize.query(sql, { replacements: r || {}, transaction: t || null });
const one = async (sql, r, t) => (await q(sql, r, t))[0] || null;
const err = (status, message, errors) => Object.assign(new Error(message), { status, errors });
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const now = () => new Date();
const MANAGERS = ['super_admin', 'finance_manager', 'finance_billing'];
const assertManager = (user) => { if (!user || !MANAGERS.includes(user.role)) throw err(403, 'Only super admin or finance can do this.'); };

// ── commission
async function rateFor(bookingId, transporterId, t) {
  const at = now();
  const pick = (where, r) => one(`SELECT * FROM commission_settings WHERE ${where} AND effective_from <= :at AND (effective_to IS NULL OR effective_to > :at) ORDER BY effective_from DESC, id DESC LIMIT 1`, { ...r, at }, t);
  return (await pick('booking_id = :b', { b: bookingId })) || (await pick('transporter_id = :tr AND booking_id IS NULL', { tr: transporterId })) || pick('transporter_id IS NULL AND booking_id IS NULL', {});
}
async function setCommission(b, user) {
  assertManager(user); const pct = b.percent === '' || b.percent == null ? NaN : Number(b.percent);
  if (!(pct >= 0 && pct < 100)) throw err(422, 'Commission must be between 0 and 100 percent.', { percent: 'Invalid.' });
  const from = b.effective_from ? new Date(b.effective_from) : now(); const to = b.effective_to ? new Date(b.effective_to) : null;
  if (isNaN(from.getTime()) || (to && (isNaN(to.getTime()) || to <= from))) throw err(422, 'Invalid effective dates.', { effective_from: 'Invalid.' });
  await run('INSERT INTO commission_settings (percent, transporter_id, booking_id, effective_from, effective_to, note, created_by, created_at, updated_at) VALUES (:p,:t,:b,:f,:to,:no,:u,:n,:n)',
    { p: pct, t: Number(b.transporter_id) || null, b: Number(b.booking_id) || null, f: from, to, no: b.note ? String(b.note).slice(0, 255) : null, u: user.id, n: now() });
  return commissions();
}
const commissions = () => q('SELECT c.*, t.name transporter_name, bk.number booking_number FROM commission_settings c LEFT JOIN transporters t ON t.id = c.transporter_id LEFT JOIN bookings bk ON bk.id = c.booking_id ORDER BY c.id DESC LIMIT 200');
/** Calculation snapshot; later rate changes never touch it. */
async function snapshot(bookingId, transporterId, quotationId, fare, currency, t) {
  const s = await rateFor(bookingId, transporterId, t);
  if (!s) throw err(409, 'ASHIA commission is not configured yet, so a quotation cannot be accepted. Please contact support.');
  const commission = r2((fare * Number(s.percent)) / 100); const net = r2(fare - commission);
  await run("UPDATE booking_commissions SET status = 'VOID', updated_at = :n WHERE booking_id = :b AND status = 'ACTIVE'", { n: now(), b: bookingId }, t);
  await run("INSERT INTO booking_commissions (booking_id, transporter_id, quotation_id, setting_id, status, fare, percent, commission, net, currency, created_at, updated_at) VALUES (:b,:tr,:q,:s,'ACTIVE',:f,:p,:c,:ne,:cu,:n,:n)",
    { b: bookingId, tr: transporterId, q: quotationId, s: s.id, f: fare, p: s.percent, c: commission, ne: net, cu: currency, n: now() }, t);
  return { percent: Number(s.percent), commission, net };
}
const snapshotOf = (bookingId, t) => one("SELECT * FROM booking_commissions WHERE booking_id = :b AND status = 'ACTIVE' ORDER BY id DESC LIMIT 1", { b: bookingId }, t);
const voidSnapshot = (bookingId, t) => run("UPDATE booking_commissions SET status = 'VOID', updated_at = :n WHERE booking_id = :b AND status = 'ACTIVE'", { n: now(), b: bookingId }, t);

// ── ledger
/** lines: [[account, debit, credit, transporterId?]]. Idempotent on txn_key (unique with account); debits must equal credits. */
async function post(key, bookingId, currency, lines, memo, t, userId) {
  if (await one('SELECT id FROM marketplace_ledger WHERE txn_key = :k LIMIT 1', { k: key }, t)) return false;
  const rows = lines.filter((l) => r2(l[1]) !== 0 || r2(l[2]) !== 0);
  if (r2(rows.reduce((s, l) => s + l[1] - l[2], 0)) !== 0) throw new Error(`Unbalanced ledger entry ${key}`);
  for (const [account, debit, credit, tr] of rows) {
    await run('INSERT INTO marketplace_ledger (txn_key, account, transporter_id, booking_id, debit, credit, currency, memo, created_by, created_at) VALUES (:k,:a,:tr,:b,:d,:c,:cu,:m,:u,:n)',
      { k: key, a: account, tr: tr || null, b: bookingId || null, d: r2(debit), c: r2(credit), cu: currency, m: memo ? String(memo).slice(0, 255) : null, u: userId || null, n: now() }, t);
  }
  return true;
}
/** Credit balance of an account (credits - debits). */
const bal = async (account, where, r, t) => r2((await one(`SELECT COALESCE(SUM(credit),0) - COALESCE(SUM(debit),0) v FROM marketplace_ledger WHERE account = :a ${where}`, { ...r, a: account }, t)).v);

/** A server-verified payment (idempotent on its gateway reference). Once the fare is fully paid, earnings are recorded as PENDING. */
async function onPayment(bookingId, gatewayRef, amount) {
  const s = await snapshotOf(bookingId); if (!s) return;
  await sequelize.transaction(async (t) => {
    const amt = r2(amount);
    await post(`pay:${gatewayRef}`, bookingId, s.currency, [['GATEWAY_CLEARING', amt, 0], ['CUSTOMER_FUNDS', 0, amt]], 'Customer payment', t);
    const collected = r2((await one("SELECT COALESCE(SUM(credit),0) v FROM marketplace_ledger WHERE booking_id = :b AND account = 'CUSTOMER_FUNDS'", { b: bookingId }, t)).v);
    if (collected >= Number(s.fare)) await post(`earn:${bookingId}`, bookingId, s.currency, [['CUSTOMER_FUNDS', Number(s.fare), 0], ['TRANSPORTER_PENDING', 0, Number(s.net), s.transporter_id], ['COMMISSION_PENDING', 0, Number(s.commission)]], 'Fare paid: transporter payable and commission recorded', t);
  });
}
/** Delivery verified: pending becomes available to the transporter and commission becomes revenue. Idempotent. */
async function release(bookingId, userId) {
  const s = await snapshotOf(bookingId); if (!s) return;
  let earned = 0;
  await sequelize.transaction(async (t) => {
    const net = await bal('TRANSPORTER_PENDING', 'AND booking_id = :b', { b: bookingId }, t); const com = await bal('COMMISSION_PENDING', 'AND booking_id = :b', { b: bookingId }, t);
    if (net <= 0 && com <= 0) return;
    if (await post(`release:${bookingId}`, bookingId, s.currency, [['TRANSPORTER_PENDING', net, 0, s.transporter_id], ['TRANSPORTER_AVAILABLE', 0, net, s.transporter_id], ['COMMISSION_PENDING', com, 0], ['PLATFORM_COMMISSION', 0, com]], 'Delivery verified', t, userId)) earned = net;
  });
  // the reverse order: a finance settlement already marked Paid for this trip has credited the wallet
  if (earned && await one("SELECT p.id FROM dispatches d JOIN shipments sh ON sh.id = d.shipment_id JOIN transporter_payouts p ON p.id = d.payout_id WHERE sh.booking_id = :b AND p.status = 'Paid' LIMIT 1", { b: bookingId })) earned = 0;
  await require('./Wallets').testMove('partner', s.transporter_id, 'credit', earned, s.currency, { bookingId, source: 'earning', reference: `EARN-${bookingId}`, note: 'Trip earning (fare minus commission)' }).catch((e) => console.error('[earnings] test wallet credit failed', bookingId, e.message));
}
const isReleased = async (bookingId) => !!(await one('SELECT id FROM marketplace_ledger WHERE txn_key = :k LIMIT 1', { k: `release:${bookingId}` }));

/** Records a refund already sent through the payment provider (no gateway is integrated, so ASHIA does not move the money itself). Only before earnings are released. */
async function refund(bookingId, b, user) {
  assertManager(user); const s = await snapshotOf(bookingId); if (!s) throw err(404, 'No marketplace booking found.');
  const amt = r2(b.amount); const ref = String(b.reference || '').trim(); const reason = String(b.reason || '').trim(); const e = {};
  if (!(amt > 0)) e.amount = 'Must be greater than zero.'; if (!ref) e.reference = 'The provider refund reference is required.'; if (!reason) e.reason = 'Required.';
  if (Object.keys(e).length) throw err(422, 'Invalid refund.', e);
  if (await isReleased(bookingId)) throw err(409, 'Earnings were already released to the transporter; handle this as a dispute.');
  const out = await sequelize.transaction(async (t) => {
    if (sequelize.getDialect() === 'postgres') await q('SELECT id FROM booking_offers WHERE booking_id = :b FOR UPDATE', { b: bookingId }, t);
    if (await one('SELECT id FROM marketplace_ledger WHERE txn_key = :k LIMIT 1', { k: `refund:${ref}` }, t)) return { duplicate: true };
    const sums = await one("SELECT COALESCE(SUM(CASE WHEN account='GATEWAY_CLEARING' THEN debit - credit ELSE 0 END),0) v FROM marketplace_ledger WHERE booking_id = :b", { b: bookingId }, t);
    const held = r2(sums.v); if (amt > held) throw err(422, `At most ${held} ${s.currency} can be refunded.`, { amount: 'Too high.' });
    const earned = !!(await one('SELECT id FROM marketplace_ledger WHERE txn_key = :k LIMIT 1', { k: `earn:${bookingId}` }, t));
    let lines;
    if (earned) { const com = Math.min(r2((amt * Number(s.commission)) / Number(s.fare)), await bal('COMMISSION_PENDING', 'AND booking_id = :b', { b: bookingId }, t)); lines = [['TRANSPORTER_PENDING', r2(amt - com), 0, s.transporter_id], ['COMMISSION_PENDING', com, 0], ['GATEWAY_CLEARING', 0, amt]]; }
    else lines = [['CUSTOMER_FUNDS', amt, 0], ['GATEWAY_CLEARING', 0, amt]];
    await post(`refund:${ref}`, bookingId, s.currency, lines, `Refund: ${reason}`, t, user.id);
    await run('UPDATE booking_offers SET payment_status = :s, updated_at = :n WHERE booking_id = :b', { s: amt >= held ? 'REFUNDED' : 'PARTIALLY_REFUNDED', n: now(), b: bookingId }, t);
    return { booking_id: Number(bookingId), refunded: amt, currency: s.currency };
  });
  if (!out.duplicate) { const bk = await one('SELECT customer_id FROM bookings WHERE id = :b', { b: bookingId }); await require('./Wallets').testMove('customer', bk && bk.customer_id, 'credit', amt, s.currency, { bookingId, source: 'refund', reference: ref, note: `Refund: ${reason}` }); }
  return out;
}

// ── transporter wallet
async function wallet(transporterId) {
  const rows = await q("SELECT currency, account, COALESCE(SUM(credit),0) - COALESCE(SUM(debit),0) v FROM marketplace_ledger WHERE transporter_id = :t GROUP BY currency, account", { t: transporterId });
  const out = {}; const cur = (c) => (out[c] = out[c] || { currency: c, pending: 0, available: 0, withdrawal_in_progress: 0, total_withdrawn: 0, total_earnings: 0, commission_deducted: 0 });
  for (const x of rows) { if (x.account === 'TRANSPORTER_PENDING') cur(x.currency).pending = r2(x.v); if (x.account === 'TRANSPORTER_AVAILABLE') cur(x.currency).available = r2(x.v); }
  for (const x of await q("SELECT currency, status, SUM(amount) v FROM withdrawal_requests WHERE transporter_id = :t GROUP BY currency, status", { t: transporterId })) { if (x.status === 'PAID') cur(x.currency).total_withdrawn = r2(x.v); else if (['PENDING', 'APPROVED', 'PROCESSING'].includes(x.status)) cur(x.currency).withdrawal_in_progress = r2(cur(x.currency).withdrawal_in_progress + Number(x.v)); }
  for (const c of Object.values(out)) c.total_earnings = r2(c.pending + c.available + c.withdrawal_in_progress + c.total_withdrawn);
  for (const x of await q("SELECT c.currency, SUM(c.commission) v FROM booking_commissions c WHERE c.transporter_id = :t AND c.status = 'ACTIVE' AND EXISTS (SELECT 1 FROM marketplace_ledger l WHERE l.booking_id = c.booking_id AND l.account = 'COMMISSION_PENDING') GROUP BY c.currency", { t: transporterId })) cur(x.currency).commission_deducted = r2(x.v);
  return { balances: Object.values(out) };
}
async function bookingEarnings(transporterId) {
  const rows = await q(`SELECT c.booking_id, b.number booking_number, c.fare, c.percent, c.commission, c.net, c.currency, c.created_at, o.payment_status,
      (SELECT COUNT(*) FROM marketplace_ledger l WHERE l.txn_key = 'earn:' || c.booking_id) earned, (SELECT COUNT(*) FROM marketplace_ledger l WHERE l.txn_key = 'release:' || c.booking_id) released
    FROM booking_commissions c JOIN bookings b ON b.id = c.booking_id LEFT JOIN booking_offers o ON o.booking_id = c.booking_id
    WHERE c.status = 'ACTIVE' ${transporterId ? 'AND c.transporter_id = :t' : ''} ORDER BY c.id DESC LIMIT 500`, { t: transporterId });
  return rows.map((x) => ({ booking_id: Number(x.booking_id), booking_number: x.booking_number, customer_fare: Number(x.fare), commission_percent: Number(x.percent), commission: Number(x.commission), net_earnings: Number(x.net), currency: x.currency, payment_status: x.payment_status,
    settlement_status: Number(x.released) ? 'Available' : Number(x.earned) ? 'Pending' : 'Awaiting payment', created_at: x.created_at }));
}
const transactions = (transporterId) => q("SELECT id, booking_id, account, debit, credit, currency, memo, created_at FROM marketplace_ledger WHERE transporter_id = :t ORDER BY id DESC LIMIT 200", { t: transporterId });

// ── withdrawals
const WD_NEXT = { approve: [['PENDING'], 'APPROVED'], reject: [['PENDING', 'APPROVED'], 'REJECTED'], process: [['APPROVED'], 'PROCESSING'], paid: [['PROCESSING'], 'PAID'], failed: [['PROCESSING'], 'FAILED'] };
async function requestWithdrawal(transporterId, b, idemKey) {
  const amount = r2(b.amount); const key = String(idemKey || b.idempotency_key || '').trim().slice(0, 80); const currency = String(b.currency || '').trim().toUpperCase();
  const e = {}; if (!(amount > 0)) e.amount = 'Must be greater than zero.'; if (!key) e.idempotency_key = 'Send an Idempotency-Key header.'; if (!currency) e.currency = 'Required.'; if (Object.keys(e).length) throw err(422, 'Invalid withdrawal request.', e);
  const ex = await one('SELECT * FROM withdrawal_requests WHERE transporter_id = :t AND idempotency_key = :k', { t: transporterId, k: key }); if (ex) return ex;
  const acc = await one("SELECT id, status, data FROM partner_records WHERE id = :i AND transporter_id = :t AND kind = 'payout_account'", { i: Number(b.account_id) || 0, t: transporterId });
  if (!acc || acc.status === 'deleted') throw err(422, 'Choose one of your payout accounts.', { account_id: 'Invalid.' });
  let d = acc.data; if (typeof d === 'string') { try { d = JSON.parse(d); } catch (x) { d = {}; } }
  if (d.verification !== 'verified') throw err(422, 'That payout account has not been verified by ASHIA yet.', { account_id: 'Not verified.' });
  return sequelize.transaction(async (t) => {
    if (sequelize.getDialect() === 'postgres') await q('SELECT id FROM transporters WHERE id = :i FOR UPDATE', { i: transporterId }, t);   // one withdrawal at a time per transporter
    const available = await bal('TRANSPORTER_AVAILABLE', 'AND transporter_id = :t AND currency = :c', { t: transporterId, c: currency }, t);
    if (amount > available) throw err(409, `Insufficient available balance (${available} ${currency}).`, { amount: 'Too high.' });
    const label = `${d.bank_name || d.bank || d.provider || d.type} ****${String(d.account_number || d.phone || '').slice(-4)}`;
    await run("INSERT INTO withdrawal_requests (transporter_id, amount, currency, account_id, account_label, status, idempotency_key, created_at, updated_at) VALUES (:t,:a,:c,:ac,:l,'PENDING',:k,:n,:n)", { t: transporterId, a: amount, c: currency, ac: acc.id, l: label.slice(0, 160), k: key, n: now() }, t);
    const w = await one('SELECT * FROM withdrawal_requests WHERE transporter_id = :t AND idempotency_key = :k', { t: transporterId, k: key }, t);
    await post(`wd:${w.id}`, null, currency, [['TRANSPORTER_AVAILABLE', amount, 0, transporterId], ['PAYOUT_CLEARING', 0, amount, transporterId]], 'Withdrawal requested', t);
    return w;
  });
}
async function decideWithdrawal(id, action, b, user) {
  assertManager(user); const rule = WD_NEXT[action]; if (!rule) throw err(422, 'Unknown withdrawal action.');
  const w = await one('SELECT * FROM withdrawal_requests WHERE id = :i', { i: id }); if (!w) throw err(404, 'Withdrawal not found.');
  const [from, to] = rule; if (!from.includes(w.status)) throw err(409, `A ${w.status} withdrawal cannot be moved to ${to}.`);
  const reason = String(b.reason || '').trim(); const ref = String(b.reference || '').trim();
  if ((to === 'REJECTED' || to === 'FAILED') && !reason) throw err(422, 'A reason is required.', { reason: 'Required.' });
  if (to === 'PAID' && !ref) throw err(422, 'The payout reference is required.', { reference: 'Required.' });
  await sequelize.transaction(async (t) => {
    const changed = await q('UPDATE withdrawal_requests SET status = :to, reason = COALESCE(:re, reason), reference = COALESCE(:ref, reference), decided_by = :u, decided_at = :n, updated_at = :n WHERE id = :i AND status = :s RETURNING id', { to, re: reason.slice(0, 255) || null, ref: ref.slice(0, 80) || null, u: user.id, n: now(), i: w.id, s: w.status }, t);
    if (!changed.length) throw err(409, 'The withdrawal changed. Reload and retry.');
    const a = Number(w.amount); const tr = w.transporter_id;
    if (to === 'REJECTED' || to === 'FAILED') await post(`wdrev:${w.id}`, null, w.currency, [['PAYOUT_CLEARING', a, 0, tr], ['TRANSPORTER_AVAILABLE', 0, a, tr]], `Withdrawal ${to.toLowerCase()}: ${reason}`, t, user.id);
    if (to === 'PAID') await post(`wdpaid:${w.id}`, null, w.currency, [['PAYOUT_CLEARING', a, 0, tr], ['GATEWAY_CLEARING', 0, a]], `Payout ${ref}`, t, user.id);
  });
  if (to === 'PAID') await require('./Wallets').testMove('partner', w.transporter_id, 'debit', Number(w.amount), w.currency, { source: 'withdrawal', reference: `WD-${w.id}`, note: 'Simulated withdrawal' }).catch((e) => console.error('[earnings] test withdrawal debit failed', w.id, e.message));
  require('./SmartAlert').notifyPartner(w.transporter_id, `Withdrawal ${to.toLowerCase()}`, `Your withdrawal of ${w.amount} ${w.currency} is ${to.toLowerCase()}${reason ? ': ' + reason : ''}.`, { notification_type: 'payout', booking_id: 0 });
  return one('SELECT * FROM withdrawal_requests WHERE id = :i', { i: id });
}
const withdrawals = (transporterId) => q(`SELECT w.*, t.name transporter_name FROM withdrawal_requests w LEFT JOIN transporters t ON t.id = w.transporter_id ${transporterId ? 'WHERE w.transporter_id = :t' : ''} ORDER BY w.id DESC LIMIT 300`, { t: transporterId });

// ── admin reports
async function summary(f) {
  const from = f && f.from ? new Date(f.from) : new Date(0); const to = f && f.to ? new Date(`${String(f.to).slice(0, 10)}T23:59:59.999Z`) : now();
  if (isNaN(from.getTime()) || isNaN(to.getTime())) throw err(422, 'Invalid date range.');
  const rows = await q('SELECT currency, account, SUM(debit) d, SUM(credit) c FROM marketplace_ledger WHERE created_at >= :f AND created_at <= :to GROUP BY currency, account', { f: from, to });
  const extra = await q("SELECT currency, SUM(CASE WHEN txn_key LIKE 'refund:%' AND account = 'GATEWAY_CLEARING' THEN credit ELSE 0 END) refunds, SUM(CASE WHEN txn_key LIKE 'pay:%' AND account = 'GATEWAY_CLEARING' THEN 1 ELSE 0 END) payments, SUM(CASE WHEN txn_key LIKE 'wdpaid:%' AND account = 'GATEWAY_CLEARING' THEN credit ELSE 0 END) payouts FROM marketplace_ledger WHERE created_at >= :f AND created_at <= :to GROUP BY currency", { f: from, to });
  const out = extra.map((x) => { const g = (a) => rows.find((r) => r.currency === x.currency && r.account === a) || { d: 0, c: 0 }; const net = (a) => r2(Number(g(a).c) - Number(g(a).d));
    return { currency: x.currency, collected: r2(g('GATEWAY_CLEARING').d), successful_payments: Number(x.payments), commission_earned: net('PLATFORM_COMMISSION'), commission_pending: net('COMMISSION_PENDING'), transporter_pending: net('TRANSPORTER_PENDING'), transporter_available: net('TRANSPORTER_AVAILABLE'), payouts_in_progress: net('PAYOUT_CLEARING'), transporter_payouts: r2(x.payouts), refunds: r2(x.refunds), gateway_balance: r2(Number(g('GATEWAY_CLEARING').d) - Number(g('GATEWAY_CLEARING').c)) }; });
  const failed = await one("SELECT COUNT(*) n FROM offer_payments p WHERE p.status = 'FAILED' AND p.created_at >= :f AND p.created_at <= :to", { f: from, to });
  return { currencies: out, failed_payments: Number(failed.n) };
}

module.exports = { rateFor, setCommission, commissions, snapshot, snapshotOf, voidSnapshot, post, onPayment, release, isReleased, refund, wallet, bookingEarnings, transactions, requestWithdrawal, decideWithdrawal, withdrawals, summary };
