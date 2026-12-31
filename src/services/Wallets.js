'use strict';
/** Wallets for customers and transporter partners. Every balance change is one ledger row; a balance never goes below 0.
 *  Money is TEST money while PAYMENT_MODE is not "live" (every ledger row records the mode). */
const { sequelize } = require('../models');
const PM = require('../support/PaymentMode');
const { utcIso } = require('../utils/time');

const q = (sql, r = {}, t) => sequelize.query(sql, { replacements: r, type: 'SELECT', transaction: t });
const run = (sql, r = {}, t) => sequelize.query(sql, { replacements: r, transaction: t });
const err = (status, message, errors) => Object.assign(new Error(message), { status, errors });
const TYPES = ['customer', 'partner', 'driver'];
const TABLES = { customer: 'customers', partner: 'transporters', driver: 'drivers' };
const NOUNS = { customer: 'Customer', partner: 'Partner', driver: 'Driver' };
const num = (v) => Number(v) || 0;
const MAX_TOPUP = Number(process.env.WALLET_TEST_TOPUP_MAX || 10000000);

async function ownerRow(type, id, t) {
  if (!TYPES.includes(type)) throw err(404, 'Unknown wallet owner type.');
  const sql = `SELECT id, name, code, phone FROM ${TABLES[type]} WHERE id=:i AND deleted_at IS NULL`;
  const [o] = await q(sql, { i: id }, t); if (!o) throw err(404, `${NOUNS[type]} not found.`); return o;
}
/** Test and live money are separate: a balance only counts ledger rows of the current mode. */
const BALANCE_SQL = "SELECT COALESCE(SUM(CASE WHEN type='credit' THEN amount ELSE -amount END),0) v FROM wallet_transactions WHERE wallet_id=:w AND mode=:m";
async function get(type, id, t) {
  const w = await row(type, id, t); const [b] = await q(BALANCE_SQL, { w: w.id, m: PM.mode() }, t);
  return { ...w, balance: Math.round(num(b.v) * 100) / 100 };
}
async function row(type, id, t) {
  const [w] = await q('SELECT * FROM wallets WHERE owner_type=:ty AND owner_id=:o', { ty: type, o: id }, t); if (w) return w;
  await ownerRow(type, id, t);
  await run("INSERT INTO wallets (owner_type, owner_id, currency, balance, created_at, updated_at) VALUES (:ty,:o,'XAF',0,:n,:n)", { ty: type, o: id, n: new Date() }, t);
  return (await q('SELECT * FROM wallets WHERE owner_type=:ty AND owner_id=:o', { ty: type, o: id }, t))[0];
}
const view = (w) => { const mode = PM.mode(); return { owner_type: w.owner_type, owner_id: Number(w.owner_id), balance: num(w.balance), currency: w.currency || 'XAF', mode, test_money: mode === 'test', label: mode === 'test' ? 'TEST MONEY' : null, updated_at: utcIso(w.updated_at) }; };
const fxView = (x) => (x.original_currency ? { original_amount: num(x.original_amount), original_currency: x.original_currency, fx_rate: num(x.fx_rate) } : { original_amount: null, original_currency: null, fx_rate: null });
const txView = (x) => ({ ...fxView(x), id: x.id, type: x.type, amount: num(x.amount), balance_after: num(x.balance_after), currency: x.currency, reference: x.reference, booking_id: x.booking_id ? Number(x.booking_id) : null, job_id: x.job_id ? Number(x.job_id) : null, source: x.source, actor: x.actor_name, actor_role: x.actor_role, note: x.note, mode: x.mode, test_money: x.mode === 'test', created_at: utcIso(x.created_at) });

/** Apply one ledger movement atomically. dir = 'credit' | 'debit'. */
async function move(type, id, dir, amount, o = {}) {
  const a = Math.round(Number(amount) * 100) / 100;
  if (!(a > 0) || !Number.isFinite(a)) throw err(422, 'The amount must be a positive number.', { amount: ['The amount must be a positive number.'] });
  const work = async (t) => {
    const w = await get(type, id, t); const before = num(w.balance); const after = Math.round((dir === 'credit' ? before + a : before - a) * 100) / 100;
    if (after < 0) throw err(409, `Insufficient wallet balance (${before} ${w.currency}).`, { amount: [`Insufficient wallet balance (${before} ${w.currency}).`] });
    await run('UPDATE wallets SET balance=:b, updated_at=:n WHERE id=:i', { b: after, n: new Date(), i: w.id }, t);
    const [chk] = await q('SELECT balance FROM wallets WHERE id=:i', { i: w.id }, t); if (num(chk.balance) !== after) throw err(409, 'Wallet changed, try again.');
    await run('INSERT INTO wallet_transactions (wallet_id, type, amount, balance_after, currency, reference, booking_id, job_id, source, actor_id, actor_name, actor_role, note, mode, created_at, original_amount, original_currency, fx_rate) VALUES (:w,:ty,:a,:ba,:c,:ref,:b,:j,:s,:au,:an,:ar,:nt,:m,:n,:oa,:oc,:fx)',
      { w: w.id, ty: dir, a, ba: after, c: w.currency || 'XAF', ref: o.reference ? String(o.reference).slice(0, 80) : null, b: o.bookingId || null, j: o.jobId || null, s: o.source || 'manual', au: (o.actor && o.actor.id) || null, an: (o.actor && o.actor.name) || 'System', ar: (o.actor && o.actor.role) || 'system', nt: o.note ? String(o.note).slice(0, 255) : null, m: PM.mode(), n: new Date(), oa: o.original ? o.original.amount : null, oc: o.original ? o.original.currency : null, fx: o.original ? Math.round((a / o.original.amount) * 1e6) / 1e6 : null }, t);
    const [row] = await q('SELECT * FROM wallet_transactions WHERE wallet_id=:w ORDER BY id DESC LIMIT 1', { w: w.id }, t);
    return { wallet: view({ ...w, balance: after, updated_at: new Date() }), transaction: txView(row) };
  };
  return o.transaction ? work(o.transaction) : sequelize.transaction(work);
}
async function transactions(type, id, { page = 1, per = 20 } = {}) {
  const w = await get(type, id); const p = Math.max(1, Number(page) || 1); const n = Math.min(100, Math.max(1, Number(per) || 20));
  const [{ c }] = await q('SELECT COUNT(*) c FROM wallet_transactions WHERE wallet_id=:w', { w: w.id });
  const rows = await q(`SELECT * FROM wallet_transactions WHERE wallet_id=:w ORDER BY id DESC LIMIT ${n} OFFSET ${(p - 1) * n}`, { w: w.id });
  return { items: rows.map(txView), meta: { total: Number(c), page: p, per_page: n } };
}
/** Admin credit / debit: finance only; live mode needs a reference. */
async function adminMove(type, id, dir, body, user) {
  if (!user || !(user.role === 'super_admin' || user.role === 'finance_billing' || user.role === 'finance_manager')) throw err(403, 'Only super admin or finance can change wallet balances.');
  const reason = String(body.reason || body.note || '').trim(); const errs = {};
  if (!reason) errs.reason = ['A reason is required.'];
  if (PM.mode() === 'live' && !String(body.reference || '').trim()) errs.reference = ['A reference (e.g. bank deposit number) is required in live mode.'];
  if (body.currency && String(body.currency).toUpperCase() !== 'XAF') errs.currency = ['Wallets are held in XAF.'];
  if (Object.keys(errs).length) throw err(422, 'The given data was invalid.', errs);
  return move(type, id, dir, body.amount, { reference: body.reference, source: 'admin', actor: { id: user.id, name: user.name, role: user.role }, note: `${dir === 'credit' ? 'Added' : 'Deducted'} by admin: ${reason}` });
}
async function testTopup(type, id, body, actor) {
  if (PM.mode() !== 'test') throw err(403, 'Self top-up is only available in test mode.');
  const a = Number(body.amount); if (a > MAX_TOPUP) throw err(422, `The maximum test top-up is ${MAX_TOPUP} XAF.`, { amount: [`Maximum ${MAX_TOPUP} XAF per call.`] });
  return move(type, id, 'credit', a, { source: 'test_topup', actor, note: 'Test top-up (self)', reference: 'TEST-TOPUP' });
}
async function list({ search = '', owner_type = '', page = 1, per = 30 } = {}) {
  const out = []; const s = `%${String(search).toLowerCase()}%`;
  for (const ty of TYPES) {
    if (owner_type && owner_type !== ty) continue;
    const tbl = TABLES[ty];
    const rows = await q(`SELECT o.id, o.name, o.code, (SELECT COALESCE(SUM(CASE WHEN type='credit' THEN amount ELSE -amount END),0) FROM wallet_transactions x WHERE x.wallet_id = w.id AND x.mode = :m) balance, w.currency, (SELECT MAX(created_at) FROM wallet_transactions x WHERE x.wallet_id = w.id) last_tx FROM ${tbl} o LEFT JOIN wallets w ON w.owner_type = '${ty}' AND w.owner_id = o.id WHERE o.deleted_at IS NULL AND (:s = '%%' OR LOWER(o.name) LIKE :s OR LOWER(o.code) LIKE :s) ORDER BY o.name LIMIT 200`, { s, m: PM.mode() });
    for (const r of rows) out.push({ owner_type: ty, owner_id: Number(r.id), name: r.name, code: r.code, balance: num(r.balance), currency: r.currency || 'XAF', last_transaction_at: utcIso(r.last_tx) });
  }
  const n = Math.max(1, Number(per)); const p = Math.max(1, Number(page));
  return { items: out.slice((p - 1) * n, p * n), meta: { total: out.length, page: p, per_page: n }, mode: PM.mode(), test_money: PM.mode() === 'test' };
}
/** A refund goes back at the rate the booking was paid at, so the customer gets back what was taken; today's rate only when there was no converted wallet payment. */
async function refundValue(type, id, bookingId, amount, from, to) {
  const w = await get(type, id);
  const [p] = bookingId ? await q("SELECT SUM(amount) paid, SUM(original_amount) orig FROM wallet_transactions WHERE wallet_id=:w AND booking_id=:b AND source='payment' AND original_currency=:c AND mode=:m", { w: w.id, b: bookingId, c: from, m: PM.mode() }) : [];
  return p && num(p.orig) > 0 ? require('./Currencies').round(Number(amount) * (num(p.paid) / num(p.orig)), to) : require('./Currencies').convert(Number(amount), from, to);
}
/** Test mode only: money movements that follow a business event (refund, earning, withdrawal). Converted to the wallet currency; the same source + reference + booking is applied once. */
async function testMove(type, id, dir, amount, currency, o) {
  if (PM.mode() !== 'test' || !id || !(Number(amount) > 0)) return null;
  const w = await get(type, id); const wc = String(w.currency || 'XAF').toUpperCase(); const from = String(currency || wc).toUpperCase();
  const [seen] = await q("SELECT id FROM wallet_transactions WHERE wallet_id=:w AND source=:s AND reference=:r AND COALESCE(booking_id,0)=:b AND mode='test'", { w: w.id, s: o.source, r: String(o.reference).slice(0, 80), b: o.bookingId || 0 });
  if (seen) return null;
  let value = from === wc ? Number(amount) : o.source === 'refund' ? await refundValue(type, id, o.bookingId, amount, from, wc) : await require('./Currencies').convert(Number(amount), from, wc);
  if (dir === 'debit') value = Math.min(value, num(w.balance));
  return value > 0 ? move(type, id, dir, value, { ...o, original: from !== wc && dir === 'credit' ? { amount: Number(amount), currency: from } : null, note: `${o.note}${from !== wc ? ` (converted ${amount} ${from})` : ''}` }) : null;
}
/** Every test-money movement for the admin: wallet ledger, ASHIA commission and simulated driver payments. */
async function testTransactions({ page = 1, per = 50 } = {}) {
  const names = { customer: 'c', partner: 'p', driver: 'd' };
  const wallet = await q(`SELECT x.created_at at, w.owner_type, w.owner_id, COALESCE(c.name, p.name, d.name) owner, x.type, x.amount, x.currency, x.source, x.reference, x.booking_id, x.note, x.original_amount, x.original_currency FROM wallet_transactions x JOIN wallets w ON w.id = x.wallet_id
    ${Object.entries(names).map(([ty, a]) => `LEFT JOIN ${TABLES[ty]} ${a} ON w.owner_type = '${ty}' AND ${a}.id = w.owner_id`).join(' ')} WHERE x.mode = 'test' ORDER BY x.id DESC LIMIT 1000`);
  const commission = await q("SELECT created_at at, 'commission' owner_type, NULL owner_id, 'ASHIA' owner, 'credit' type, credit amount, currency, 'commission' source, txn_key reference, booking_id, memo note FROM marketplace_ledger WHERE account = 'PLATFORM_COMMISSION' AND credit > 0 ORDER BY id DESC LIMIT 1000");
  const pay = await q("SELECT p.updated_at at, 'driver' owner_type, p.driver_id owner_id, d.name owner, 'simulated payment' type, p.paid_amount amount, p.currency, 'driver_payment' source, p.number reference, NULL booking_id, p.status note FROM driver_payouts p LEFT JOIN drivers d ON d.id = p.driver_id WHERE p.deleted_at IS NULL AND p.paid_amount > 0 ORDER BY p.id DESC LIMIT 500");
  const adv = await q("SELECT a.updated_at at, 'driver' owner_type, a.driver_id owner_id, d.name owner, 'simulated advance' type, a.amount, 'XAF' currency, 'driver_advance' source, a.ref reference, NULL booking_id, a.status note FROM driver_advances a LEFT JOIN drivers d ON d.id = a.driver_id WHERE a.status = 'Paid' ORDER BY a.id DESC LIMIT 500");
  const all = (PM.mode() === 'test' ? [...wallet, ...commission, ...pay, ...adv] : wallet).map((x) => ({ ...x, amount: num(x.amount), at: utcIso(x.at), label: 'TEST MONEY' })).sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const n = Math.min(200, Math.max(1, Number(per) || 50)); const p = Math.max(1, Number(page) || 1);
  return { items: all.slice((p - 1) * n, p * n), meta: { total: all.length, page: p, per_page: n }, mode: PM.mode() };
}
/** What the wallet was charged for a wallet payment, for receipts ({} for other methods). */
async function paymentDebit(number) {
  const [x] = await q("SELECT * FROM wallet_transactions WHERE source='payment' AND reference=:r ORDER BY id DESC LIMIT 1", { r: number });
  return x ? { wallet_amount: num(x.amount), wallet_currency: x.currency, ...fxView(x) } : {};
}
/** On by default; ENFORCE_PAYMENT_GATE=0 switches the gate off (used by the legacy test suite). */
const enforced = () => process.env.ENFORCE_PAYMENT_GATE !== '0';
/** Booking payment gate: unpaid bookings cannot be approved / given a shipment unless finance put them on credit. Enforced unless ENFORCE_PAYMENT_GATE=0. */
async function gate(bookingId, t) {
  const [b] = await q('SELECT id, number, amount, currency, on_credit, source FROM bookings WHERE id=:i', { i: bookingId }, t); if (!b) return { required: false, balance_due: 0, blocked: false };
  const [p] = await q('SELECT COALESCE(SUM(i.paid),0) paid FROM invoices i WHERE i.booking_id=:i AND i.deleted_at IS NULL', { i: bookingId }, t);
  const total = num(b.amount); const due = Math.max(0, total - num(p.paid)); const on = b.on_credit === true || b.on_credit === 1;
  const enforce = enforced();
  const marketplace = b.source === 'marketplace'; /* an awarded marketplace load already has its price fixed by the award: no up-front payment gate */
  const required = total > 0 && due > 0 && !on && !marketplace;
  const cur = b.currency || 'XAF'; return { required, balance_due: due, currency: cur, on_credit: on, blocked: enforce && required, reason: required ? `Payment required before this booking can move on: ${due.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${cur} is still due (or an admin must mark it "On credit").` : null };
}
async function assertPaid(bookingId, t) { const g = await gate(bookingId, t); if (g.blocked) throw err(409, g.reason); return g; }
module.exports = { refundValue, paymentDebit, testMove, testTransactions, enforced, get, view, txView, move, transactions, adminMove, testTopup, list, gate, assertPaid, ownerRow, TYPES };
