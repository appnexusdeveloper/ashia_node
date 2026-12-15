'use strict';
/** Accounts payable engine + transporter settlements, driver payments & advances, expenses and agent-commission settlement (delegating to International Agents). */
const fs = require('node:fs'); const path = require('node:path'); const crypto = require('node:crypto');
const U = require('./util');
const A = require('./Accounting');
const P = require('./Perms');
const { fail, toC, fromC, pctC, q, one, ex, ins, upd, tx, today, addDays, audit, approvalLog, notify, need } = U;

const PAYABLE_ACCOUNT = { transporter: '2010', driver: '2020', agent: '2030', vendor: '2000', service_provider: '2000', employee: '2040', other: '2000' };
const PAYEE_TYPES = ['transporter', 'driver', 'agent', 'vendor', 'service_provider', 'employee', 'other'];
const AP_PAYABLE = ['Approved', 'Scheduled', 'Partially Paid'];
const METHODS = ['Bank Transfer', 'Mobile Money', 'Cash', 'Cheque', 'Wire Transfer', 'Orange Money', 'MTN MoMo'];
const NEW_KEY = () => 'TMP' + Math.random().toString(36).slice(2, 12);

/** signed amount → debit/credit line on an account */
const dc = (account, signed, extra = {}) => (signed === 0 ? null : (signed > 0 ? { account, debit: fromC(signed), ...extra } : { account, credit: fromC(-signed), ...extra }));
const compact = (lines) => lines.filter(Boolean);

/* ══════════════ accounts payable ══════════════ */
async function createAp(s, u, t) {
  const dup = await one('SELECT * FROM accounts_payable WHERE source_type = :s AND source_id = :i', { s: s.source_type, i: s.source_id }, t); if (dup) return dup;
  const total = toC(s.total); if (total <= 0) fail(422, 'The payable amount must be greater than zero.');
  const id = await ins('accounts_payable', { ref: NEW_KEY(), payee_type: s.payee_type, payee_id: s.payee_id || null, payee_name: s.payee_name, source_type: s.source_type, source_id: s.source_id || null, source_ref: s.source_ref || null, invoice_ref: s.invoice_ref || null, txn_ref: s.txn_ref || null,
    invoice_date: s.invoice_date || today(), due_date: s.due_date || addDays(s.invoice_date || today(), 30), total: fromC(total), paid_amount: 0, currency: s.currency || 'XAF', status: s.status || 'Approved', branch_id: s.branch_id || null, created_by: s.created_by || (u ? u.id : null), approved_by: u ? u.id : null, notes: s.notes || null }, t);
  await upd('accounts_payable', id, { ref: 'AP-' + String(10000 + id) }, t);
  if (s.lines && s.lines.length) {
    const je = await A.post({ date: s.invoice_date || today(), memo: `Payable ${s.source_ref || ''} – ${s.payee_name}`, source_type: 'ap', source_id: id, event: 'accrue', currency: s.currency || 'XAF', branch_id: s.branch_id, user: u, allowClosed: !u, lines: s.lines }, t);
    await upd('accounts_payable', id, { journal_entry_id: je.id }, t);
  }
  return one('SELECT * FROM accounts_payable WHERE id = :i', { i: id }, t);
}
async function refreshAp(apId, t) {
  const ap = await one('SELECT * FROM accounts_payable WHERE id = :i', { i: apId }, t); const paid = (await q("SELECT amount FROM payment_transactions WHERE ap_id = :i AND status = 'Completed'", { i: apId }, t)).reduce((a, x) => a + toC(x.amount), 0);
  let status = ap.status; if (!['Cancelled'].includes(status)) status = paid >= toC(ap.total) ? 'Paid' : paid > 0 ? 'Partially Paid' : (['Paid', 'Partially Paid'].includes(status) ? 'Approved' : status);
  await upd('accounts_payable', apId, { paid_amount: fromC(paid), status }, t); return one('SELECT * FROM accounts_payable WHERE id = :i', { i: apId }, t);
}
const apView = (a) => { const out = toC(a.total) - toC(a.paid_amount); const od = out > 0 && !['Cancelled', 'Paid'].includes(a.status) && String(a.due_date).slice(0, 10) < today();
  return { ...a, total: U.money(a.total), paid_amount: U.money(a.paid_amount), outstanding: fromC(['Cancelled'].includes(a.status) ? 0 : out), days_overdue: od ? U.daysBetween(String(a.due_date).slice(0, 10), today()) : 0, overdue: od }; };
async function listAp(qs, u) {
  const w = ['1=1']; const r = {}; const bs = P.branchScope(u); if (qs.payee_type) { w.push('payee_type = :pt'); r.pt = qs.payee_type; } if (qs.payee_id) { w.push('payee_id = :pi'); r.pi = qs.payee_id; } if (qs.status) { w.push('status = :s'); r.s = qs.status; }
  if (bs || qs.branch_id) { w.push('branch_id = :b'); r.b = bs || qs.branch_id; } if (qs.from) { w.push('invoice_date >= :f'); r.f = qs.from; } if (qs.to) { w.push('invoice_date <= :t'); r.t = qs.to; } if (qs.q) { w.push("(LOWER(ref) LIKE :q OR LOWER(payee_name) LIKE :q OR LOWER(COALESCE(source_ref,'')) LIKE :q)"); r.q = `%${String(qs.q).toLowerCase()}%`; }
  let rows = (await q(`SELECT * FROM accounts_payable WHERE ${w.join(' AND ')} ORDER BY due_date, id`, r)).map(apView); if (qs.overdue === '1') rows = rows.filter((x) => x.overdue); if (qs.open === '1') rows = rows.filter((x) => toC(x.outstanding) > 0);
  const { per, p, off } = U.page(qs); return { total: rows.length, page: p, per_page: per, totals: { total: fromC(rows.reduce((a, x) => a + toC(x.total), 0)), outstanding: fromC(rows.reduce((a, x) => a + toC(x.outstanding), 0)) }, rows: rows.slice(off, off + per) };
}
async function getAp(id) { const a = await one('SELECT * FROM accounts_payable WHERE id = :i', { i: id }); if (!a) fail(404, 'Payable not found.'); return { ...apView(a), payments: await q('SELECT * FROM payment_transactions WHERE ap_id = :i ORDER BY id', { i: id }), history: await q("SELECT * FROM financial_approval_records WHERE entity_type = 'payable' AND entity_id = :i ORDER BY id", { i: id }), journal: a.journal_entry_id ? await A.entry(a.journal_entry_id) : null }; }
async function apAging(qs, u) {
  const rows = (await listAp({ ...qs, open: '1', per_page: 100000 }, u)).rows; const asOf = qs.as_of || today(); const B = require('./Invoices').BUCKETS; const buckets = B.map((b) => ({ bucket: b, count: 0, c: 0 })); const byPayee = {};
  for (const x of rows) { const days = Math.max(0, U.daysBetween(String(x.due_date).slice(0, 10), asOf)); const i = require('./Invoices').bucketOf(days); buckets[i].count++; buckets[i].c += toC(x.outstanding); const k = `${x.payee_type}:${x.payee_id || x.payee_name}`; const p = byPayee[k] || (byPayee[k] = { payee_type: x.payee_type, payee_id: x.payee_id, payee_name: x.payee_name, total_c: 0, buckets: B.map(() => 0) }); p.total_c += toC(x.outstanding); p.buckets[i] += toC(x.outstanding); }
  return { as_of: asOf, buckets: buckets.map((b) => ({ bucket: b.bucket, count: b.count, amount: fromC(b.c) })), total: fromC(buckets.reduce((a, b) => a + b.c, 0)), payees: Object.values(byPayee).map((p) => ({ ...p, total: fromC(p.total_c), buckets: p.buckets.map(fromC) })) };
}
async function payeeStatement(type, id, qs) {
  const rows = await q('SELECT * FROM accounts_payable WHERE payee_type = :t AND payee_id = :i ORDER BY invoice_date, id', { t: type, i: id }); if (!rows.length && !['transporter', 'driver', 'agent', 'vendor', 'employee'].includes(type)) fail(404, 'Payee not found.');
  const pays = await q('SELECT * FROM payment_transactions WHERE payee_type = :t AND payee_id = :i ORDER BY paid_on, id', { t: type, i: id }); const ev = [];
  for (const a of rows) if (a.status !== 'Cancelled') ev.push({ date: String(a.invoice_date).slice(0, 10), type: 'Payable', ref: `${a.ref} ${a.source_ref || ''}`.trim(), credit: toC(a.total), debit: 0 });
  for (const p of pays) if (p.status === 'Completed') ev.push({ date: String(p.paid_on).slice(0, 10), type: 'Payment', ref: p.reference, credit: 0, debit: toC(p.amount) });
  ev.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)); let run = 0; const out = [];
  for (const e of ev) { if (qs.from && e.date < qs.from) { run += e.credit - e.debit; continue; } if (qs.to && e.date > qs.to) continue; run += e.credit - e.debit; out.push({ ...e, credit: fromC(e.credit), debit: fromC(e.debit), balance: fromC(run) }); }
  return { payee_type: type, payee_id: Number(id), payee_name: rows[0] ? rows[0].payee_name : null, closing_balance: fromC(run), rows: out };
}
/** Record a payable that does not come from another module (vendor invoice, service provider, other approved payee). */
async function createManualAp(b, u) {
  if (!PAYEE_TYPES.includes(b.payee_type)) fail(422, `Payee type must be one of: ${PAYEE_TYPES.join(', ')}.`); need(b.payee_name, 'Payee name'); const total = toC(b.total); if (total <= 0) fail(422, 'Total payable must be greater than zero.', { total: 'Required.' });
  const exp = b.expense_account || '5080'; await A.account(exp); const date = b.invoice_date || today(); const due = b.due_date || addDays(date, 30); if (due < date) fail(422, 'Due date cannot be before the invoice date.');
  if (b.invoice_ref && await one('SELECT id FROM accounts_payable WHERE payee_type = :t AND payee_name = :n AND invoice_ref = :r AND status <> :c', { t: b.payee_type, n: b.payee_name, r: b.invoice_ref, c: 'Cancelled' })) fail(409, 'A payable with this payee and invoice reference already exists.');
  return tx(async (t) => {
    const id = await ins('accounts_payable', { ref: NEW_KEY(), payee_type: b.payee_type, payee_id: b.payee_id || null, payee_name: b.payee_name, source_type: 'manual', source_id: null, source_ref: b.source_ref || null, invoice_ref: b.invoice_ref || null, txn_ref: b.txn_ref || null, invoice_date: date, due_date: due, total: fromC(total),
      paid_amount: 0, currency: (b.currency || U.BASE()).toUpperCase(), status: 'Open', branch_id: b.branch_id || null, created_by: u.id, notes: b.notes || null }, t);
    await upd('accounts_payable', id, { ref: 'AP-' + String(10000 + id), source_id: id, source_ref: b.source_ref || `AP-${10000 + id}`, txn_ref: b.txn_ref || `AP-${10000 + id}` }, t); await ex('UPDATE accounts_payable SET notes = :n WHERE id = :i', { n: JSON.stringify({ expense_account: exp, note: b.notes || null }), i: id }, t);
    await approvalLog(u, 'payable', id, 'created', null, 'Open', fromC(total), null, t); await audit(u, 'payable', id, 'created', { payee: b.payee_name }, t); return getAp(id);
  });
}
async function apAction(id, action, u, b = {}) {
  return tx(async (t) => {
    const ap = await U.lockRow('accounts_payable', id, t); if (!ap) fail(404, 'Payable not found.'); const total = toC(ap.total);
    if (action === 'verify') { if (ap.status !== 'Open') fail(409, `Payable is ${ap.status}; only open payables can be verified.`); await P.checkMaker('payable', u, ap.created_by, t); await upd('accounts_payable', id, { status: 'Verified', verified_by: u.id }, t); }
    else if (action === 'approve') {
      if (ap.status !== 'Verified') fail(409, `Payable is ${ap.status}; only verified payables can be approved.`); await P.authorize('payable', total, u, ap.created_by, t); let meta = {}; try { meta = JSON.parse(ap.notes || '{}'); } catch (e) { /* plain note */ }
      const je = await A.post({ date: String(ap.invoice_date).slice(0, 10), memo: `Payable ${ap.ref} – ${ap.payee_name}`, source_type: 'ap', source_id: id, event: 'accrue', currency: ap.currency, branch_id: ap.branch_id, user: u, lines: [{ account: meta.expense_account || '5080', debit: fromC(total) }, { account: PAYABLE_ACCOUNT[ap.payee_type] || '2000', credit: fromC(total), party_type: ap.payee_type, party_id: ap.payee_id }] }, t);
      await upd('accounts_payable', id, { status: 'Approved', approved_by: u.id, journal_entry_id: je.id }, t);
    } else if (action === 'schedule') { if (!['Approved', 'Scheduled'].includes(ap.status)) fail(409, 'Only approved payables can be scheduled.'); const d = b.scheduled_on; if (!U.isDate(d) || d < today()) fail(422, 'Scheduled date must be today or later.'); await upd('accounts_payable', id, { status: 'Scheduled', scheduled_on: d }, t); }
    else if (action === 'cancel') { if (toC(ap.paid_amount) > 0) fail(409, 'A payable with payments cannot be cancelled.'); if (!b.reason) fail(422, 'A reason is required.'); if (ap.journal_entry_id) { const je = await one("SELECT status FROM journal_entries WHERE id = :i", { i: ap.journal_entry_id }, t); if (je && je.status === 'posted') await A.reverse(ap.journal_entry_id, u, { reason: `Cancelled payable ${ap.ref}: ${b.reason}` }, t); } await upd('accounts_payable', id, { status: 'Cancelled' }, t); }
    else fail(404, 'Unknown action.');
    await approvalLog(u, 'payable', id, action, ap.status, null, ap.total, b.reason || b.remarks, t); await audit(u, 'payable', id, action, {}, t); return apView(await one('SELECT * FROM accounts_payable WHERE id = :i', { i: id }, t));
  });
}

/** Pay (fully or partly) a payable. Idempotent on idempotency_key; reference must be unique. */
async function payAp(apId, b, u, outer) {
  await A.init();
  return tx(async (t) => {
    const idem = b.idempotency_key ? String(b.idempotency_key).slice(0, 80) : null;
    if (idem) { const dup = await one('SELECT * FROM payment_transactions WHERE idempotency_key = :k', { k: idem }, t); if (dup) { if (Number(dup.ap_id) !== Number(apId)) fail(409, 'This idempotency key was used for a different payable.'); return { payment: dup, ap: apView(await one('SELECT * FROM accounts_payable WHERE id = :i', { i: apId }, t)), duplicate: true }; } }
    const ap = await U.lockRow('accounts_payable', apId, t); if (!ap) fail(404, 'Payable not found.'); if (!AP_PAYABLE.includes(ap.status)) fail(409, `Payments can only be recorded against approved payables (this one is ${ap.status}).`);
    const amount = toC(b.amount === undefined ? fromC(toC(ap.total) - toC(ap.paid_amount)) : b.amount); const bal = toC(ap.total) - toC(ap.paid_amount); if (amount <= 0) fail(422, 'Payment amount must be greater than zero.', { amount: 'Required.' }); if (amount > bal) fail(422, `Payment exceeds the outstanding balance (${fromC(bal)}).`, { amount: 'Exceeds balance.' });
    if (!b.method || !METHODS.includes(b.method)) fail(422, `Payment method must be one of: ${METHODS.join(', ')}.`, { method: 'Required.' }); const date = b.paid_on || today(); if (!U.isDate(date) || date > today()) fail(422, 'Payment date must be valid and not in the future.');
    await P.checkMaker('payable', u, ap.created_by === u.id ? ap.created_by : null, t);
    const ref = b.reference ? String(b.reference).trim().slice(0, 60) : null; if (ref && await one('SELECT id FROM payment_transactions WHERE reference = :r', { r: ref }, t)) fail(409, 'This payment reference has already been used.', { reference: 'Duplicate reference.' });
    const cash = await A.cashAccountFor({ method: b.method, bank_account_id: b.bank_account_id, currency: ap.currency }, t);
    const pid = await ins('payment_transactions', { reference: ref || NEW_KEY(), idempotency_key: idem, direction: 'out', payee_type: ap.payee_type, payee_id: ap.payee_id, payee_name: ap.payee_name, ap_id: apId, source_type: ap.source_type, source_id: ap.source_id, amount: fromC(amount), currency: ap.currency, method: b.method, bank_account_id: b.bank_account_id || null, status: 'Completed', paid_on: date, proof_path: b.proof_path || null, notes: b.notes || null, created_by: u ? u.id : null, branch_id: ap.branch_id }, t);
    if (!ref) await upd('payment_transactions', pid, { reference: `PAY-${100000 + pid}` }, t);
    const pay = await one('SELECT * FROM payment_transactions WHERE id = :i', { i: pid }, t);
    const je = await A.post({ date, memo: `Payment ${pay.reference} – ${ap.payee_name}`, source_type: 'payment_transaction', source_id: pid, event: 'pay', currency: ap.currency, branch_id: ap.branch_id, user: u, allowClosed: !u, lines: [{ account: PAYABLE_ACCOUNT[ap.payee_type] || '2000', debit: fromC(amount), party_type: ap.payee_type, party_id: ap.payee_id }, { account: cash, credit: fromC(amount), memo: pay.reference }] }, t);
    await upd('payment_transactions', pid, { journal_entry_id: je.id }, t); const fresh = await refreshAp(apId, t); await propagate(fresh, pay, t);
    await approvalLog(u, 'payable', apId, 'payment', ap.status, fresh.status, fromC(amount), pay.reference, t); await audit(u, 'payment_transaction', pid, 'paid', { ap: ap.ref, amount: fromC(amount) }, t);
    const audience = ['transporter', 'driver'].includes(ap.payee_type) ? ap.payee_type : 'staff'; await notify(`${ap.payee_type}_payment_${fresh.status === 'Paid' ? 'processed' : 'partial'}`, `Payment processed ${pay.reference}`, `${fromC(amount)} ${ap.currency} – ${ap.source_ref || ap.ref}`, { audience, recipient_id: ap.payee_id, ref: pay.reference }, t);
    return { payment: pay, ap: apView(fresh), duplicate: false };
  }, outer);
}
/** keep the originating record in step with its payable */
async function propagate(ap, pay, t) {
  const paid = fromC(toC(ap.paid_amount)); const full = ap.status === 'Paid'; const upd2 = (table, extra) => ex(`UPDATE ${table} SET paid_amount = :p, status = :s, paid_on = :d, payment_ref = :r, updated_at = :n${extra || ''} WHERE id = :i`, { p: paid, s: full ? 'Paid' : 'Partially Paid', d: pay.paid_on, r: pay.reference, n: new Date(), i: ap.source_id }, t);
  if (ap.source_type === 'transporter_payout') await upd2('transporter_payouts'); else if (ap.source_type === 'driver_payout') await upd2('driver_payouts');
  else if (ap.source_type === 'expense') await ex("UPDATE expenses SET paid_amount = :p, status = :s, paid_on = :d, payment_ref = :r, updated_at = :n WHERE id = :i", { p: paid, s: full ? 'Paid' : 'Approved', d: pay.paid_on, r: pay.reference, n: new Date(), i: ap.source_id }, t);
  else if (ap.source_type === 'driver_advance' && full) await ex("UPDATE driver_advances SET status = 'Paid', updated_at = :n WHERE id = :i", { n: new Date(), i: ap.source_id }, t);
}

/* ══════════════ transporter + driver settlements (shared flow) ══════════════ */
const KIND = {
  transporter: { table: 'transporter_payouts', who: 'transporter_id', whoTable: 'transporters', claim: 'payout_id', entity: 'transporter_payment', viewP: 'view_transporter', apSource: 'transporter_payout', prefix: 'TPY-', base: 30500 },
  driver: { table: 'driver_payouts', who: 'driver_id', whoTable: 'drivers', claim: 'driver_payout_id', entity: 'driver_payment', viewP: 'view_driver', apSource: 'driver_payout', prefix: 'DPY-', base: 40500 },
};
const netOf = (kind, r) => {
  if (r.net_payable !== null && r.net_payable !== undefined) return toC(r.net_payable);
  return kind === 'transporter' ? toC(r.gross) - toC(r.commission) : toC(r.allowance) + toC(r.bonus);   // rows created by the legacy payout screens
};
function settleView(kind, r) {
  const net = netOf(kind, r); const paid = toC(r.paid_amount); let status = r.status; if (status === 'Pending') status = r.verified_at ? 'Pending Approval' : 'Pending Verification';
  return { ...r, net_payable: fromC(net), paid_amount: fromC(paid), outstanding: fromC(['Paid', 'Cancelled'].includes(r.status) ? 0 : Math.max(0, net - paid)), display_status: status };
}
async function eligibleDispatches(kind, payeeId, t) {
  const K = KIND[kind]; const col = kind === 'transporter' ? 'd.transporter_id' : 'd.driver_id';
  const rows = await q(`SELECT d.id dispatch_id, d.shipment_id, d.vehicle_id, d.driver_id, d.transporter_id, d.completed_at, s.number shipment_number, s.status shipment_status, s.value, s.branch_id, s.origin, s.destination, v.plate FROM dispatches d JOIN shipments s ON s.id = d.shipment_id LEFT JOIN vehicles v ON v.id = d.vehicle_id
    WHERE ${col} = :p AND d.status = 'Completed' AND d.${K.claim} IS NULL AND s.deleted_at IS NULL ORDER BY d.id`, { p: payeeId }, t); const out = [];
  for (const d of rows) {
    const delivered = d.shipment_status === 'Delivered'; let agreed = null; let source = null;
    if (kind === 'transporter') { const l = await one('SELECT b.amount FROM marketplace_loads l JOIN marketplace_bids b ON b.id = l.awarded_bid_id WHERE l.shipment_id = :s AND b.transporter_id = :t', { s: d.shipment_id, t: payeeId }, t); if (l) { agreed = l.amount; source = 'accepted marketplace bid'; } }
    out.push({ ...d, delivered, agreed_amount: agreed === null ? null : U.money(agreed), rate_source: source, eligible: delivered && (kind === 'driver' || agreed !== null), reason: !delivered ? 'Delivery not verified' : (kind === 'transporter' && agreed === null ? 'No agreed freight rate on file' : null) });
  }
  return out;
}
const commissionPct = () => { try { return Number(require('../controllers/Api/PartnerAppController').M.commissionPolicy.rate_percent) || 0; } catch (e) { return 0; } };
async function nextNumber(kind, t) { const K = KIND[kind]; const m = await one(`SELECT COALESCE(MAX(id),0) m FROM ${K.table}`, {}, t); return K.prefix + (K.base + Number(m.m) + 1); }

async function calculateTransporter(b, u) {
  await A.init();
  return tx(async (t) => {
    const tr = await one('SELECT * FROM transporters WHERE id = :i AND deleted_at IS NULL', { i: need(b.transporter_id, 'Transporter') }, t); if (!tr) fail(422, 'Transporter not found.'); if (tr.status !== 'Active') fail(422, `Transporter ${tr.name} is ${tr.status}.`);
    let el = (await eligibleDispatches('transporter', tr.id, t)); if (Array.isArray(b.dispatch_ids) && b.dispatch_ids.length) el = el.filter((x) => b.dispatch_ids.map(Number).includes(x.dispatch_id));
    const bad = el.filter((x) => !x.eligible); const good = el.filter((x) => x.eligible); if (!good.length) fail(422, bad.length ? `No eligible trips: ${bad[0].shipment_number} – ${bad[0].reason}.` : 'This transporter has no completed, delivery-verified trips waiting for settlement.');
    const agreed = good.reduce((a, x) => a + toC(x.agreed_amount), 0); const add = toC(b.additional_charges); const ded = toC(b.deductions); const pen = toC(b.penalties); const comm = b.commission !== undefined && b.commission !== '' ? toC(b.commission) : pctC(agreed, commissionPct());
    if (add < 0 || ded < 0 || pen < 0 || comm < 0) fail(422, 'Charges, deductions, penalties and commission cannot be negative.'); const gross = agreed + add; const base = gross - comm - ded - pen; const wht = pctC(Math.max(0, base), Number(b.withholding_pct || 0)); const net = base - wht;
    if (net <= 0) fail(422, 'Net payable must be greater than zero after deductions.'); const currency = (b.currency || 'XAF').toUpperCase(); await A.fxRate(currency, t);
    const id = await ins('transporter_payouts', { number: await nextNumber('transporter', t), transporter_id: tr.id, gross: fromC(gross), commission: fromC(comm), method: b.method || 'Bank Transfer', status: 'Pending', agreed_amount: fromC(agreed), additional_charges: fromC(add), deductions: fromC(ded), penalties: fromC(pen), withholding: fromC(wht), net_payable: fromC(net), currency,
      trip_ref: good.map((x) => x.shipment_number).join(', ').slice(0, 60), branch_id: good[0].branch_id || null, notes: b.notes || null, created_by: u.id, paid_amount: 0 }, t);
    await ex(`UPDATE dispatches SET payout_id = :p WHERE id IN (${good.map((x) => Number(x.dispatch_id)).join(',')})`, { p: id }, t);
    await approvalLog(u, 'transporter_payment', id, 'calculated', null, 'Pending', fromC(net), b.notes, t); await audit(u, 'transporter_payout', id, 'calculated', { trips: good.length, agreed: fromC(agreed), net: fromC(net) }, t);
    return { ...settleView('transporter', await one('SELECT * FROM transporter_payouts WHERE id = :i', { i: id }, t)), trips: good, skipped: bad };
  });
}
async function calculateDriver(b, u) {
  await A.init();
  return tx(async (t) => {
    const dr = await one('SELECT * FROM drivers WHERE id = :i AND deleted_at IS NULL', { i: need(b.driver_id, 'Driver') }, t); if (!dr) fail(422, 'Driver not found.');
    let el = await eligibleDispatches('driver', dr.id, t); if (Array.isArray(b.dispatch_ids) && b.dispatch_ids.length) el = el.filter((x) => b.dispatch_ids.map(Number).includes(x.dispatch_id));
    const good = el.filter((x) => x.eligible); if (!good.length && !toC(b.base_salary)) fail(422, 'This driver has no completed, delivery-verified trips waiting for payment.');
    const per = async (k) => Number(await require('./Invoices').setting(`driver.${k}`, '0')); const trips = good.length; const f = async (k, key) => (b[k] !== undefined && b[k] !== '' ? toC(b[k]) : toC(String((await per(key)) * trips)));
    const o = { base_salary: toC(b.base_salary), trip_allowance: await f('trip_allowance', 'trip_allowance'), daily_allowance: await f('daily_allowance', 'daily_allowance'), night_allowance: await f('night_allowance', 'night_allowance'), food_allowance: await f('food_allowance', 'food_allowance'),
      accommodation_allowance: await f('accommodation_allowance', 'accommodation_allowance'), fuel_reimbursement: toC(b.fuel_reimbursement), other_allowance: toC(b.other_allowance), deductions: toC(b.deductions), advance_recovery: toC(b.advance_recovery) };
    for (const [k, v] of Object.entries(o)) if (v < 0) fail(422, `${k.replace(/_/g, ' ')} cannot be negative.`);
    const adv = (await q("SELECT amount, recovered FROM driver_advances WHERE driver_id = :d AND status = 'Paid'", { d: dr.id }, t)).reduce((a, x) => a + toC(x.amount) - toC(x.recovered), 0); if (o.advance_recovery > adv) fail(422, `Advance recovery (${fromC(o.advance_recovery)}) exceeds the driver's outstanding advances (${fromC(adv)}).`, { advance_recovery: 'Exceeds balance.' });
    const allow = o.trip_allowance + o.daily_allowance + o.night_allowance + o.food_allowance + o.accommodation_allowance + o.other_allowance; const net = o.base_salary + allow + o.fuel_reimbursement - o.deductions - o.advance_recovery; if (net <= 0) fail(422, 'Net payable must be greater than zero.');
    const id = await ins('driver_payouts', { number: await nextNumber('driver', t), driver_id: dr.id, allowance: fromC(allow), bonus: fromC(o.fuel_reimbursement), method: b.method || 'Bank Transfer', status: 'Pending', period: b.period || null, base_salary: fromC(o.base_salary), trip_allowance: fromC(o.trip_allowance), daily_allowance: fromC(o.daily_allowance), night_allowance: fromC(o.night_allowance),
      food_allowance: fromC(o.food_allowance), accommodation_allowance: fromC(o.accommodation_allowance), fuel_reimbursement: fromC(o.fuel_reimbursement), other_allowance: fromC(o.other_allowance), deductions: fromC(o.deductions), advance_recovery: fromC(o.advance_recovery), net_payable: fromC(net), currency: (b.currency || 'XAF').toUpperCase(),
      trip_ref: good.map((x) => x.shipment_number).join(', ').slice(0, 60) || null, shipment_ref: good.map((x) => x.shipment_number).join(', ').slice(0, 60) || null, branch_id: good[0] ? good[0].branch_id : (b.branch_id || null), notes: b.notes || null, created_by: u.id, paid_amount: 0 }, t);
    if (good.length) await ex(`UPDATE dispatches SET driver_payout_id = :p WHERE id IN (${good.map((x) => Number(x.dispatch_id)).join(',')})`, { p: id }, t);
    await approvalLog(u, 'driver_payment', id, 'calculated', null, 'Pending', fromC(net), b.notes, t); await audit(u, 'driver_payout', id, 'calculated', { trips: trips, net: fromC(net) }, t);
    return { ...settleView('driver', await one('SELECT * FROM driver_payouts WHERE id = :i', { i: id }, t)), trips: good };
  });
}
async function adjustSettlement(kind, id, b, u) {
  const K = KIND[kind];
  return tx(async (t) => {
    const r = await U.lockRow(K.table, id, t); if (!r) fail(404, 'Settlement not found.'); if (r.status !== 'Pending') fail(409, 'Only settlements that are not yet approved can be adjusted.'); if (!b.reason) fail(422, 'An adjustment reason is required.', { reason: 'Required.' });
    if (kind === 'transporter') {
      const add = b.additional_charges !== undefined ? toC(b.additional_charges) : toC(r.additional_charges); const ded = b.deductions !== undefined ? toC(b.deductions) : toC(r.deductions); const pen = b.penalties !== undefined ? toC(b.penalties) : toC(r.penalties); const comm = toC(r.commission);
      const gross = toC(r.agreed_amount) + add; const base = gross - comm - ded - pen; const wht = b.withholding_pct !== undefined ? pctC(Math.max(0, base), Number(b.withholding_pct)) : toC(r.withholding); const net = base - wht; if (net <= 0) fail(422, 'Net payable must be greater than zero.');
      await upd(K.table, id, { additional_charges: fromC(add), deductions: fromC(ded), penalties: fromC(pen), withholding: fromC(wht), gross: fromC(gross), net_payable: fromC(net), verified_at: null, verified_by: null }, t);
    } else {
      const g = (k) => (b[k] !== undefined ? toC(b[k]) : toC(r[k])); const o = { base_salary: g('base_salary'), trip_allowance: g('trip_allowance'), daily_allowance: g('daily_allowance'), night_allowance: g('night_allowance'), food_allowance: g('food_allowance'), accommodation_allowance: g('accommodation_allowance'), fuel_reimbursement: g('fuel_reimbursement'), other_allowance: g('other_allowance'), deductions: g('deductions'), advance_recovery: g('advance_recovery') };
      const allow = o.trip_allowance + o.daily_allowance + o.night_allowance + o.food_allowance + o.accommodation_allowance + o.other_allowance; const net = o.base_salary + allow + o.fuel_reimbursement - o.deductions - o.advance_recovery; if (net <= 0) fail(422, 'Net payable must be greater than zero.');
      await upd(K.table, id, { ...Object.fromEntries(Object.entries(o).map(([k, v]) => [k, fromC(v)])), allowance: fromC(allow), bonus: fromC(o.fuel_reimbursement), net_payable: fromC(net), verified_at: null, verified_by: null }, t);
    }
    await approvalLog(u, K.entity, id, 'adjusted', r.status, 'Pending', null, b.reason, t); await audit(u, K.apSource, id, 'adjusted', b, t); return settleView(kind, await one(`SELECT * FROM ${K.table} WHERE id = :i`, { i: id }, t));
  });
}
async function verifySettlement(kind, id, u) {
  const K = KIND[kind];
  return tx(async (t) => {
    const r = await U.lockRow(K.table, id, t); if (!r) fail(404, 'Settlement not found.'); if (r.status !== 'Pending') fail(409, `Settlement is ${r.status}.`); if (r.verified_at) fail(409, 'Already verified.'); await P.checkMaker(K.entity, u, r.created_by, t);
    const trips = await q(`SELECT s.number, s.status FROM dispatches d JOIN shipments s ON s.id = d.shipment_id WHERE d.${K.claim} = :p`, { p: id }, t); const bad = trips.filter((x) => x.status !== 'Delivered'); if (bad.length) fail(409, `Trip ${bad[0].number} is not delivered – delivery must be verified before the settlement is verified.`);
    await upd(K.table, id, { verified_by: u.id, verified_at: new Date() }, t); await approvalLog(u, K.entity, id, 'verified', 'Pending', 'Pending', null, `${trips.length} trip(s) verified`, t); await audit(u, K.apSource, id, 'verified', { trips: trips.length }, t); return settleView(kind, await one(`SELECT * FROM ${K.table} WHERE id = :i`, { i: id }, t));
  });
}
async function approveSettlement(kind, id, u, { reject, remarks } = {}) {
  const K = KIND[kind];
  return tx(async (t) => {
    const r = await U.lockRow(K.table, id, t); if (!r) fail(404, 'Settlement not found.'); if (r.status !== 'Pending') fail(409, `Settlement is ${r.status}; only pending settlements can be approved or rejected.`); if (!r.verified_at && !reject) fail(409, 'Finance must verify the settlement before it can be approved.');
    const net = netOf(kind, r); await P.authorize(K.entity, net, u, r.created_by, t);
    if (reject) { if (!remarks) fail(422, 'Rejection remarks are required.', { remarks: 'Required.' }); await ex(`UPDATE dispatches SET ${K.claim} = NULL WHERE ${K.claim} = :p`, { p: id }, t); await upd(K.table, id, { status: 'Cancelled', hold_reason: kind === 'transporter' ? remarks : undefined }, t); await approvalLog(u, K.entity, id, 'rejected', r.status, 'Cancelled', fromC(net), remarks, t); return settleView(kind, await one(`SELECT * FROM ${K.table} WHERE id = :i`, { i: id }, t)); }
    try {
    const payee = await one(`SELECT * FROM ${K.whoTable} WHERE id = :i`, { i: r[K.who] }, t); const currency = r.currency || 'XAF'; const date = today(); let lines;
    if (kind === 'transporter') { const costC = toC(r.gross) - toC(r.commission) - toC(r.deductions) - toC(r.penalties); lines = compact([dc('5000', costC), { account: '2010', credit: fromC(net), party_type: 'transporter', party_id: r[K.who] }, dc('2110', -toC(r.withholding), { party_type: 'transporter', party_id: r[K.who] })]); }
    else {
      const advRec = toC(r.advance_recovery); if (advRec) { let left = advRec; for (const a of await q("SELECT * FROM driver_advances WHERE driver_id = :d AND status = 'Paid' ORDER BY id", { d: r.driver_id }, t)) { if (left <= 0) break; const open = toC(a.amount) - toC(a.recovered); const take = Math.min(open, left); await upd('driver_advances', a.id, { recovered: fromC(toC(a.recovered) + take) }, t); left -= take; } if (left > 0) fail(409, 'The driver no longer has enough outstanding advances to recover.'); }
      const granular = toC(r.base_salary) + toC(r.trip_allowance) + toC(r.daily_allowance) + toC(r.night_allowance) + toC(r.food_allowance) + toC(r.accommodation_allowance) + toC(r.other_allowance) + toC(r.fuel_reimbursement);
      // rows created by the legacy payout screens only set allowance/bonus (see netOf's comment above); fall back to those so the debit side isn't empty.
      const baseSalary = granular > 0 ? toC(r.base_salary) : 0;
      const allow = granular > 0 ? (toC(r.trip_allowance) + toC(r.daily_allowance) + toC(r.night_allowance) + toC(r.food_allowance) + toC(r.accommodation_allowance) + toC(r.other_allowance) + toC(r.fuel_reimbursement) - toC(r.deductions)) : (toC(r.allowance) + toC(r.bonus) - toC(r.deductions));
      lines = compact([dc('6000', baseSalary), dc('5010', allow), advRec ? { account: '1400', credit: fromC(advRec), party_type: 'driver', party_id: r.driver_id } : null, { account: '2020', credit: fromC(net), party_type: 'driver', party_id: r.driver_id }]);
    }
    const ap = await createAp({ payee_type: kind, payee_id: r[K.who], payee_name: payee ? payee.name : `${kind} ${r[K.who]}`, source_type: K.apSource, source_id: id, source_ref: r.number, txn_ref: r.trip_ref, invoice_date: date, due_date: r.scheduled_on || addDays(date, 14), total: fromC(net), currency, branch_id: r.branch_id, lines, created_by: r.created_by }, u, t);
    await upd(K.table, id, { status: 'Approved', approved_at: new Date(), decided_by: u.id, hold_reason: null }, t); await approvalLog(u, K.entity, id, 'approved', r.status, 'Approved', fromC(net), remarks, t); await audit(u, K.apSource, id, 'approved', { ap: ap.ref }, t);
    await notify(`${kind}_payment_approved`, `${kind === 'driver' ? 'Driver' : 'Transporter'} payment ${r.number} approved`, `${fromC(net)} ${currency}`, { audience: kind, recipient_id: r[K.who], ref: r.number }, t); return settleView(kind, await one(`SELECT * FROM ${K.table} WHERE id = :i`, { i: id }, t));
    } catch (e) { if (e && e.status) throw e; fail(422, 'DEBUG: ' + (e && e.message) + ' | ' + (e && e.stack ? String(e.stack).slice(0, 700) : '')); }
  });
}
async function scheduleSettlement(kind, id, b, u) {
  const K = KIND[kind]; const ap = await one('SELECT * FROM accounts_payable WHERE source_type = :s AND source_id = :i', { s: K.apSource, i: id }); if (!ap) fail(409, 'The settlement must be approved before it can be scheduled.');
  await apAction(ap.id, 'schedule', u, b); await upd(K.table, id, { status: 'Scheduled', scheduled_on: b.scheduled_on }); return settleView(kind, await one(`SELECT * FROM ${K.table} WHERE id = :i`, { i: id }));
}
async function holdSettlement(kind, id, u, { reason, release } = {}) {
  const K = KIND[kind];
  return tx(async (t) => {
    const r = await U.lockRow(K.table, id, t); if (!r) fail(404, 'Settlement not found.');
    if (release) { if (r.status !== 'On Hold') fail(409, 'Settlement is not on hold.'); const ap = await one('SELECT * FROM accounts_payable WHERE source_type = :s AND source_id = :i', { s: K.apSource, i: id }, t); await upd(K.table, id, { status: ap ? (toC(r.paid_amount) > 0 ? 'Partially Paid' : 'Approved') : 'Pending', hold_reason: null }, t); }
    else { if (!['Pending', 'Approved', 'Scheduled', 'Partially Paid'].includes(r.status)) fail(409, `A ${r.status} settlement cannot be put on hold.`); if (!reason) fail(422, 'A reason is required.', { reason: 'Required.' }); await upd(K.table, id, { status: 'On Hold', hold_reason: String(reason).slice(0, 255) }, t); }
    await approvalLog(u, K.entity, id, release ? 'released' : 'held', r.status, null, null, reason, t); return settleView(kind, await one(`SELECT * FROM ${K.table} WHERE id = :i`, { i: id }, t));
  });
}
async function cancelSettlement(kind, id, u, reason) {
  const K = KIND[kind]; if (!reason) fail(422, 'A reason is required.', { reason: 'Required.' });
  return tx(async (t) => {
    const r = await U.lockRow(K.table, id, t); if (!r) fail(404, 'Settlement not found.'); if (['Paid', 'Cancelled', 'Partially Paid'].includes(r.status) || toC(r.paid_amount) > 0) fail(409, `A ${r.status} settlement cannot be cancelled.`);
    const ap = await one('SELECT * FROM accounts_payable WHERE source_type = :s AND source_id = :i', { s: K.apSource, i: id }, t); if (ap) { if (toC(ap.paid_amount) > 0) fail(409, 'Payments exist against this settlement.'); if (ap.journal_entry_id) await A.reverse(ap.journal_entry_id, u, { reason: `Cancelled ${r.number}: ${reason}` }, t); await upd('accounts_payable', ap.id, { status: 'Cancelled' }, t);
      if (kind === 'driver' && toC(r.advance_recovery)) { let left = toC(r.advance_recovery); for (const a of (await q("SELECT * FROM driver_advances WHERE driver_id = :d AND recovered > 0 ORDER BY id DESC", { d: r.driver_id }, t))) { if (left <= 0) break; const give = Math.min(left, toC(a.recovered)); await upd('driver_advances', a.id, { recovered: fromC(toC(a.recovered) - give) }, t); left -= give; } } }
    await ex(`UPDATE dispatches SET ${K.claim} = NULL WHERE ${K.claim} = :p`, { p: id }, t); await upd(K.table, id, { status: 'Cancelled', hold_reason: String(reason).slice(0, 255) }, t); await approvalLog(u, K.entity, id, 'cancelled', r.status, 'Cancelled', null, reason, t); await audit(u, K.apSource, id, 'cancelled', { reason }, t); return settleView(kind, await one(`SELECT * FROM ${K.table} WHERE id = :i`, { i: id }, t));
  });
}
async function processSettlement(kind, id, b, u) {
  const K = KIND[kind]; const r = await one(`SELECT * FROM ${K.table} WHERE id = :i`, { i: id }); if (!r) fail(404, 'Settlement not found.'); if (r.status === 'On Hold') fail(409, 'This settlement is on hold.');
  const ap = await one('SELECT * FROM accounts_payable WHERE source_type = :s AND source_id = :i', { s: K.apSource, i: id }); if (!ap) fail(409, `The ${kind} settlement must be verified and approved before payment. Delivery alone never triggers payment.`);
  const out = await payAp(ap.id, b, u); return { ...out, settlement: settleView(kind, await one(`SELECT * FROM ${K.table} WHERE id = :i`, { i: id })) };
}
async function listSettlements(kind, qs, u) {
  const K = KIND[kind]; const w = ['p.deleted_at IS NULL']; const r = {}; const bs = P.branchScope(u); if (qs[K.who]) { w.push(`p.${K.who} = :w`); r.w = qs[K.who]; } if (bs || qs.branch_id) { w.push('p.branch_id = :b'); r.b = bs || qs.branch_id; }
  if (qs.from) { w.push('p.created_at >= :f'); r.f = qs.from; } if (qs.to) { w.push('p.created_at <= :t'); r.t = `${qs.to} 23:59:59`; } if (qs.q) { w.push("(LOWER(p.number) LIKE :q OR LOWER(w.name) LIKE :q)"); r.q = `%${String(qs.q).toLowerCase()}%`; }
  let rows = (await q(`SELECT p.*, w.name payee_name FROM ${K.table} p LEFT JOIN ${K.whoTable} w ON w.id = p.${K.who} WHERE ${w.join(' AND ')} ORDER BY p.id DESC`, r)).map((x) => ({ ...settleView(kind, x), payee_name: x.payee_name, transporter_name: x.payee_name, driver_name: x.payee_name }));   // the finance.js client table reads <kind>_name; payee_name alone left those columns blank
  if (qs.status) rows = rows.filter((x) => x.status === qs.status || x.display_status === qs.status);
  const { per, p, off } = U.page(qs); const sum = (st) => fromC(rows.filter((x) => st.includes(x.status)).reduce((a, x) => a + toC(x.net_payable), 0));
  return { total: rows.length, page: p, per_page: per, totals: { pending: sum(['Pending']), approved: sum(['Approved', 'Scheduled', 'Partially Paid']), paid: fromC(rows.reduce((a, x) => a + toC(x.paid_amount), 0)), on_hold: sum(['On Hold']) }, rows: rows.slice(off, off + per) };
}
async function getSettlement(kind, id) {
  const K = KIND[kind]; const r = await one(`SELECT p.*, w.name payee_name FROM ${K.table} p LEFT JOIN ${K.whoTable} w ON w.id = p.${K.who} WHERE p.id = :i`, { i: id }); if (!r) fail(404, 'Settlement not found.');
  const ap = await one('SELECT * FROM accounts_payable WHERE source_type = :s AND source_id = :i', { s: K.apSource, i: id });
  return { ...settleView(kind, r), payee_name: r.payee_name, trips: await q(`SELECT d.id dispatch_id, s.number shipment_number, s.origin, s.destination, s.status, v.plate FROM dispatches d JOIN shipments s ON s.id = d.shipment_id LEFT JOIN vehicles v ON v.id = d.vehicle_id WHERE d.${K.claim} = :p`, { p: id }), payable: ap ? apView(ap) : null,
    payments: ap ? await q('SELECT * FROM payment_transactions WHERE ap_id = :a ORDER BY id', { a: ap.id }) : [], history: await q('SELECT * FROM financial_approval_records WHERE entity_type = :e AND entity_id = :i ORDER BY id', { e: K.entity, i: id }) };
}
async function attachProof(kind, id, file, u) {
  const K = KIND[kind]; const r = await one(`SELECT id FROM ${K.table} WHERE id = :i`, { i: id }); if (!r) fail(404, 'Settlement not found.'); const saved = saveFile(file, `proofs/${K.apSource}`); await upd(K.table, id, { proof_path: saved.path }); await audit(u, K.apSource, id, 'proof_uploaded', { file: saved.filename }); return saved;
}
function saveFile(file, folder) {
  if (!file || !file.buffer) fail(422, 'A file is required.'); const ext = (path.extname(file.originalname || '') || '').toLowerCase(); if (!['.pdf', '.png', '.jpg', '.jpeg', '.webp'].includes(ext)) fail(422, 'Upload a PDF or an image (png, jpg, webp).'); if (file.size > 8 * 1024 * 1024) fail(422, 'The file must be 8 MB or smaller.');
  const dir = path.join(__dirname, '..', '..', 'storage', 'finance', folder); fs.mkdirSync(dir, { recursive: true }); const name = `${Date.now()}-${crypto.randomBytes(5).toString('hex')}${ext}`; fs.writeFileSync(path.join(dir, name), file.buffer);
  return { path: `finance/${folder}/${name}`, filename: String(file.originalname || name).slice(0, 160), mime: file.mimetype, size: file.size };
}
const filePath = (rel) => { const p = path.resolve(__dirname, '..', '..', 'storage', rel); if (!p.startsWith(path.resolve(__dirname, '..', '..', 'storage', 'finance'))) fail(400, 'Invalid file path.'); return p; };

/* ── driver advances ── */
async function createAdvance(b, u) {
  const dr = await one('SELECT * FROM drivers WHERE id = :i AND deleted_at IS NULL', { i: need(b.driver_id, 'Driver') }); if (!dr) fail(422, 'Driver not found.'); const amt = toC(b.amount); if (amt <= 0) fail(422, 'Amount must be greater than zero.', { amount: 'Required.' });
  const id = await ins('driver_advances', { ref: NEW_KEY(), driver_id: dr.id, amount: fromC(amt), recovered: 0, reason: b.reason || null, status: 'Pending', created_by: u.id }); await upd('driver_advances', id, { ref: `ADV-${10000 + id}` }); await approvalLog(u, 'driver_payment', id, 'advance_requested', null, 'Pending', fromC(amt), b.reason); return one('SELECT * FROM driver_advances WHERE id = :i', { i: id });
}
async function approveAdvance(id, u, { reject, remarks } = {}) {
  return tx(async (t) => {
    const a = await U.lockRow('driver_advances', id, t); if (!a) fail(404, 'Advance not found.'); if (a.status !== 'Pending') fail(409, `Advance is ${a.status}.`); await P.authorize('driver_payment', toC(a.amount), u, a.created_by, t);
    if (reject) { if (!remarks) fail(422, 'Remarks are required.'); await upd('driver_advances', id, { status: 'Rejected', approved_by: u.id }, t); return one('SELECT * FROM driver_advances WHERE id = :i', { i: id }, t); }
    const dr = await one('SELECT name FROM drivers WHERE id = :i', { i: a.driver_id }, t); const date = today();
    const ap = await createAp({ payee_type: 'driver', payee_id: a.driver_id, payee_name: dr.name, source_type: 'driver_advance', source_id: id, source_ref: a.ref, invoice_date: date, due_date: date, total: a.amount, currency: 'XAF', created_by: a.created_by,
      lines: [{ account: '1400', debit: U.money(a.amount), party_type: 'driver', party_id: a.driver_id }, { account: '2020', credit: U.money(a.amount), party_type: 'driver', party_id: a.driver_id }] }, u, t);
    await upd('driver_advances', id, { status: 'Approved', approved_by: u.id }, t); await approvalLog(u, 'driver_payment', id, 'advance_approved', 'Pending', 'Approved', a.amount, remarks, t); return { ...(await one('SELECT * FROM driver_advances WHERE id = :i', { i: id }, t)), payable: ap.ref };
  });
}
async function disburseAdvance(id, b, u) {
  const a = await one('SELECT * FROM driver_advances WHERE id = :i', { i: id }); if (!a) fail(404, 'Advance not found.'); if (a.status !== 'Approved') fail(409, 'Only approved advances can be disbursed.'); const ap = await one("SELECT * FROM accounts_payable WHERE source_type = 'driver_advance' AND source_id = :i", { i: id });
  return payAp(ap.id, b, u);
}
async function listAdvances(qs) { const w = ['1=1']; const r = {}; if (qs.driver_id) { w.push('a.driver_id = :d'); r.d = qs.driver_id; } if (qs.status) { w.push('a.status = :s'); r.s = qs.status; } return q(`SELECT a.*, d.name driver_name FROM driver_advances a LEFT JOIN drivers d ON d.id = a.driver_id WHERE ${w.join(' AND ')} ORDER BY a.id DESC`, r); }
async function driverStatement(driverId, qs) {
  const d = await one('SELECT id, code, name FROM drivers WHERE id = :i', { i: driverId }); if (!d) fail(404, 'Driver not found.');
  const rows = (await q('SELECT * FROM driver_payouts WHERE driver_id = :d AND deleted_at IS NULL ORDER BY id DESC', { d: driverId })).filter((p) => !qs.from || String(p.created_at).slice(0, 10) >= qs.from).map((p) => settleView('driver', p));
  const adv = await q('SELECT * FROM driver_advances WHERE driver_id = :d ORDER BY id DESC', { d: driverId }); const open = adv.filter((a) => a.status === 'Paid').reduce((a, x) => a + toC(x.amount) - toC(x.recovered), 0);
  return { driver: d, payments: rows, advances: adv, advance_balance: fromC(open), totals: { earned: fromC(rows.reduce((a, x) => a + toC(x.net_payable), 0)), paid: fromC(rows.reduce((a, x) => a + toC(x.paid_amount), 0)) } };
}
async function transporterStatement(transporterId, qs) {
  const tr = await one('SELECT id, code, name FROM transporters WHERE id = :i', { i: transporterId }); if (!tr) fail(404, 'Transporter not found.');
  const rows = (await q('SELECT * FROM transporter_payouts WHERE transporter_id = :t AND deleted_at IS NULL ORDER BY id DESC', { t: transporterId })).filter((p) => !qs.from || String(p.created_at).slice(0, 10) >= qs.from).map((p) => settleView('transporter', p));
  return { transporter: tr, settlements: rows, totals: { net: fromC(rows.reduce((a, x) => a + toC(x.net_payable), 0)), paid: fromC(rows.reduce((a, x) => a + toC(x.paid_amount), 0)), deductions: fromC(rows.reduce((a, x) => a + toC(x.deductions) + toC(x.penalties) + toC(x.commission), 0)), outstanding: fromC(rows.reduce((a, x) => a + toC(x.outstanding), 0)) } };
}

/* ══════════════ expenses ══════════════ */
const EXP_STATES = ['Draft', 'Pending', 'Verified', 'Approved', 'Rejected', 'Paid'];
const expView = (e) => ({ ...e, amount: U.money(e.amount), tax: U.money(e.tax), total: fromC(toC(e.amount) + toC(e.tax)), paid_amount: U.money(e.paid_amount), display_status: e.status === 'Pending' ? 'Submitted' : e.status });
async function createExpense(b, u) {
  await A.init(); const cat = b.category; if (!A.EXPENSE_CATEGORIES[cat]) fail(422, `Category must be one of: ${Object.keys(A.EXPENSE_CATEGORIES).join(', ')}.`, { category: 'Invalid.' });
  const amt = toC(b.amount); if (amt <= 0) fail(422, 'Amount must be greater than zero.', { amount: 'Required.' }); const tax = toC(b.tax || 0); if (tax < 0) fail(422, 'Tax cannot be negative.'); const date = b.expense_date || today(); if (!U.isDate(date) || date > today()) fail(422, 'Expense date must be valid and not in the future.');
  need(b.description, 'Description'); const currency = (b.currency || 'XAF').toUpperCase(); await A.fxRate(currency);
  if (b.receipt_no && await one("SELECT number FROM expenses WHERE receipt_no = :r AND COALESCE(vendor_id,0) = :v AND status <> 'Rejected' AND deleted_at IS NULL", { r: b.receipt_no, v: b.vendor_id || 0 })) fail(409, 'An expense with this receipt number (and vendor) already exists.', { receipt_no: 'Duplicate.' });
  return tx(async (t) => {
    const m = await one('SELECT COALESCE(MAX(id),0) m FROM expenses', {}, t); const id = await ins('expenses', { number: 'EXP-' + (60300 + Number(m.m) + 1), category: cat.slice(0, 30), user_id: u.id, branch: b.branch_name || null, amount: fromC(amt), spent_on: date, status: 'Draft', branch_id: b.branch_id || null, currency, subcategory: b.subcategory || null, description: String(b.description).slice(0, 255), department: b.department || null,
      related_order: b.related_order || null, related_shipment_id: b.related_shipment_id || null, vehicle_id: b.vehicle_id || null, driver_id: b.driver_id || null, transporter_id: b.transporter_id || null, vendor_id: b.vendor_id || null, tax: fromC(tax), payment_method: b.payment_method || null, receipt_no: b.receipt_no || null, reimbursable: b.reimbursable ? 1 : 0, paid_amount: 0 }, t);
    await approvalLog(u, 'expense', id, 'created', null, 'Draft', fromC(amt + tax), null, t); await audit(u, 'expense', id, 'created', { category: cat }, t); return expView(await one('SELECT * FROM expenses WHERE id = :i', { i: id }, t));
  });
}
async function editExpense(id, b, u) {
  const e = await one('SELECT * FROM expenses WHERE id = :i AND deleted_at IS NULL', { i: id }); if (!e) fail(404, 'Expense not found.'); if (!['Draft', 'Rejected'].includes(e.status)) fail(409, 'Only draft or rejected expenses can be edited.'); if (Number(e.user_id) !== Number(u.id) && !P.can(u, 'approve_expenses')) fail(403, 'Only the creator can edit this expense.');
  const row = {}; if (b.category !== undefined) { if (!A.EXPENSE_CATEGORIES[b.category]) fail(422, 'Invalid category.'); row.category = b.category.slice(0, 30); } if (b.amount !== undefined) { if (toC(b.amount) <= 0) fail(422, 'Amount must be greater than zero.'); row.amount = U.money(b.amount); } if (b.tax !== undefined) row.tax = U.money(b.tax);
  for (const k of ['subcategory', 'description', 'department', 'related_order', 'payment_method', 'receipt_no', 'branch_id', 'vendor_id', 'vehicle_id', 'driver_id', 'transporter_id', 'related_shipment_id']) if (b[k] !== undefined) row[k] = b[k] === '' ? null : b[k]; if (b.expense_date) { if (!U.isDate(b.expense_date) || b.expense_date > today()) fail(422, 'Invalid expense date.'); row.spent_on = b.expense_date; } if (b.reimbursable !== undefined) row.reimbursable = b.reimbursable ? 1 : 0;
  if (e.status === 'Rejected') row.status = 'Draft'; await upd('expenses', id, row); await audit(u, 'expense', id, 'edited', row); return getExpense(id);
}
async function addAttachment(id, file, u) { const e = await one('SELECT * FROM expenses WHERE id = :i', { i: id }); if (!e) fail(404, 'Expense not found.'); if (!['Draft', 'Rejected', 'Pending'].includes(e.status)) fail(409, 'Documents can no longer be added.'); const f = saveFile(file, 'expenses'); const aid = await ins('expense_attachments', { expense_id: id, filename: f.filename, path: f.path, mime: f.mime, size: f.size, uploaded_by: u.id }); await audit(u, 'expense', id, 'attachment', { file: f.filename }); return one('SELECT * FROM expense_attachments WHERE id = :i', { i: aid }); }
async function getExpense(id) {
  const e = await one('SELECT e.*, u.name submitted_by, v.name vendor_name FROM expenses e LEFT JOIN users u ON u.id = e.user_id LEFT JOIN vendors v ON v.id = e.vendor_id WHERE e.id = :i AND e.deleted_at IS NULL', { i: id }); if (!e) fail(404, 'Expense not found.');
  return { ...expView(e), attachments: await q('SELECT id, filename, mime, size, created_at FROM expense_attachments WHERE expense_id = :i', { i: id }), history: await q("SELECT * FROM financial_approval_records WHERE entity_type = 'expense' AND entity_id = :i ORDER BY id", { i: id }), payable: await one("SELECT * FROM accounts_payable WHERE source_type = 'expense' AND source_id = :i", { i: id }) };
}
async function listExpenses(qs, u) {
  const w = ['e.deleted_at IS NULL']; const r = {}; const { per, p, off } = U.page(qs); const bs = P.branchScope(u); if (qs.category) { w.push('e.category = :c'); r.c = qs.category; } if (qs.status) { w.push('e.status = :s'); r.s = qs.status === 'Submitted' ? 'Pending' : qs.status; } if (bs || qs.branch_id) { w.push('e.branch_id = :b'); r.b = bs || qs.branch_id; }
  if (qs.from) { w.push('e.spent_on >= :f'); r.f = qs.from; } if (qs.to) { w.push('e.spent_on <= :t'); r.t = qs.to; } if (qs.q) { w.push("(LOWER(e.number) LIKE :q OR LOWER(COALESCE(e.description,'')) LIKE :q OR LOWER(COALESCE(e.receipt_no,'')) LIKE :q)"); r.q = `%${String(qs.q).toLowerCase()}%`; }
  const base = `FROM expenses e LEFT JOIN users u ON u.id = e.user_id WHERE ${w.join(' AND ')}`; const rows = (await q(`SELECT e.*, u.name submitted_by ${base} ORDER BY e.id DESC`, r)).map(expView); const live = rows.filter((x) => x.status !== 'Rejected' && x.status !== 'Draft');
  return { total: rows.length, page: p, per_page: per, totals: { total: fromC(live.reduce((a, x) => a + toC(x.total), 0)), pending: fromC(rows.filter((x) => ['Pending', 'Verified'].includes(x.status)).reduce((a, x) => a + toC(x.total), 0)), paid: fromC(rows.reduce((a, x) => a + toC(x.paid_amount), 0)) }, rows: rows.slice(off, off + per) };
}
async function expenseAction(id, action, u, b = {}) {
  return tx(async (t) => {
    const e = await U.lockRow('expenses', id, t); if (!e) fail(404, 'Expense not found.'); const total = toC(e.amount) + toC(e.tax); const from = e.status;
    if (action === 'submit') {
      if (!['Draft', 'Rejected'].includes(e.status)) fail(409, 'Only draft expenses can be submitted.'); const att = await one('SELECT COUNT(*) n FROM expense_attachments WHERE expense_id = :i', { i: id }, t); if (!Number(att.n) && !e.receipt_no) fail(422, 'Upload a receipt or enter a receipt number before submitting.', { receipt: 'Required.' });
      await upd('expenses', id, { status: 'Pending', rejection_reason: null }, t); await notify('expense_submitted', `Expense ${e.number} submitted`, `${fromC(total)} ${e.currency}`, { ref: e.number }, t);
    } else if (action === 'verify') { if (e.status !== 'Pending') fail(409, `Expense is ${e.status}; only submitted expenses can be verified.`); await P.checkMaker('expense', u, e.user_id, t); await upd('expenses', id, { status: 'Verified', verified_by: u.id, verified_at: new Date() }, t); }
    else if (action === 'reject') { if (!['Pending', 'Verified'].includes(e.status)) fail(409, `A ${e.status} expense cannot be rejected.`); if (!b.reason) fail(422, 'A rejection reason is required.', { reason: 'Required.' }); await P.authorize('expense', total, u, null, t); await upd('expenses', id, { status: 'Rejected', rejection_reason: String(b.reason).slice(0, 255), decided_by: u.id }, t); await notify('expense_rejected', `Expense ${e.number} rejected`, b.reason, { audience: 'staff', recipient_id: e.user_id, ref: e.number }, t); }
    else if (action === 'approve') {
      if (!['Verified', 'Pending'].includes(e.status)) fail(409, `Expense is ${e.status}; it must be submitted and verified before approval.`); if (e.status === 'Pending' && !e.verified_at) fail(409, 'The expense must be verified before approval.'); await P.authorize('expense', total, u, e.user_id, t);
      const [acct] = A.EXPENSE_CATEGORIES[e.category] || ['6900']; const payeeType = Number(e.reimbursable) ? 'employee' : (e.vendor_id ? 'vendor' : 'other'); const payeeId = Number(e.reimbursable) ? e.user_id : e.vendor_id; let payeeName = 'Expense payee';
      if (payeeType === 'vendor') { const v = await one('SELECT name FROM vendors WHERE id = :i', { i: e.vendor_id }, t); if (v) payeeName = v.name; } else if (payeeType === 'employee') { const s = await one('SELECT name FROM users WHERE id = :i', { i: e.user_id }, t); if (s) payeeName = s.name; } else payeeName = e.description ? String(e.description).slice(0, 80) : 'Expense payee';
      await createAp({ payee_type: payeeType, payee_id: payeeId, payee_name: payeeName, source_type: 'expense', source_id: id, source_ref: e.number, invoice_ref: e.receipt_no, invoice_date: String(e.spent_on).slice(0, 10), due_date: addDays(today(), 7), total: fromC(total), currency: e.currency || 'XAF', branch_id: e.branch_id, created_by: e.user_id,
        lines: compact([{ account: acct, debit: U.money(e.amount) }, toC(e.tax) ? { account: '2100', debit: U.money(e.tax), memo: 'Input tax' } : null, { account: PAYABLE_ACCOUNT[payeeType], credit: fromC(total), party_type: payeeType, party_id: payeeId }]) }, u, t);
      await upd('expenses', id, { status: 'Approved', approved_at: new Date(), decided_by: u.id }, t); await notify('expense_approved', `Expense ${e.number} approved`, `${fromC(total)} ${e.currency}`, { audience: 'staff', recipient_id: e.user_id, ref: e.number }, t);
    } else fail(404, 'Unknown action.');
    await approvalLog(u, 'expense', id, action, from, null, fromC(total), b.reason || b.remarks, t); await audit(u, 'expense', id, action, {}, t); return expView(await one('SELECT * FROM expenses WHERE id = :i', { i: id }, t));
  });
}
async function payExpense(id, b, u) {
  const e = await one('SELECT * FROM expenses WHERE id = :i', { i: id }); if (!e) fail(404, 'Expense not found.'); if (e.status !== 'Approved') fail(409, `Only approved expenses can be paid (this one is ${e.status}).`);
  const ap = await one("SELECT * FROM accounts_payable WHERE source_type = 'expense' AND source_id = :i", { i: id }); if (!ap) fail(409, 'No payable exists for this expense.'); const out = await payAp(ap.id, { ...b, method: b.method || e.payment_method }, u); return { ...out, expense: expView(await one('SELECT * FROM expenses WHERE id = :i', { i: id })) };
}

/* ══════════════ agent commissions (International Agents module owns calculation & settlement; finance adds ledger + AP) ══════════════ */
async function agentCommissions(qs) {
  const w = ['1=1']; const r = {}; const { per, p, off } = U.page(qs); if (qs.agent_id) { w.push('c.agent_id = :a'); r.a = qs.agent_id; } if (qs.status) { w.push('c.status = :s'); r.s = qs.status; } if (qs.from) { w.push('c.txn_date >= :f'); r.f = qs.from; } if (qs.to) { w.push('c.txn_date <= :t'); r.t = qs.to; }
  const base = `FROM agent_commissions c JOIN agents a ON a.id = c.agent_id LEFT JOIN shipments s ON s.id = c.shipment_id LEFT JOIN agent_agreements g ON g.id = c.agreement_id WHERE ${w.join(' AND ')}`;
  const tot = await one(`SELECT COUNT(*) n, COALESCE(SUM(c.commission),0) commission, COALESCE(SUM(c.payable),0) payable ${base}`, r);
  return { total: Number(tot.n), page: p, per_page: per, totals: { commission: U.money(tot.commission), payable: U.money(tot.payable) }, rows: await q(`SELECT c.*, a.name agent_name, a.agent_type, s.number shipment_number, g.commission_type, g.ref agreement_ref ${base} ORDER BY c.id DESC LIMIT ${per} OFFSET ${off}`, r) };
}
async function agentSettlements(qs) {
  const w = ['1=1']; const r = {}; if (qs.agent_id) { w.push('s.agent_id = :a'); r.a = qs.agent_id; } if (qs.status) { w.push('s.status = :s'); r.s = qs.status; }
  return q(`SELECT s.*, a.name agent_name FROM agent_settlements s JOIN agents a ON a.id = s.agent_id WHERE ${w.join(' AND ')} ORDER BY s.id DESC`, r);
}
const agentUser = (u) => u; const IA = () => require('../services/IntlAgents');
async function agentCalculate(b, u) { const out = await IA().calculate(b, agentUser(u)); await audit(u, 'agent_commission', null, 'calculated', { shipment_id: b.shipment_id }); return out; }
async function agentApprove(id, b, u) {
  const s = await one('SELECT * FROM agent_settlements WHERE id = :i', { i: id }); if (!s) fail(404, 'Settlement not found.'); if (!b.reject) await P.authorize('agent_commission', toC(s.net_payable), u, s.created_by);
  const out = await IA().settlementApprove(id, b, agentUser(u)); await approvalLog(u, 'agent_commission', id, b.reject ? 'rejected' : 'approved', s.status, b.reject ? 'Rejected' : 'Approved', s.net_payable, b.reason); if (!b.reject) await notify('agent_commission_approved', `Agent settlement ${s.ref} approved`, `${U.money(s.net_payable)} ${s.currency}`, { audience: 'agent', recipient_id: s.agent_id, ref: s.ref }); return out;
}
async function agentPay(id, b, u) {
  const s = await one('SELECT * FROM agent_settlements WHERE id = :i', { i: id }); if (!s) fail(404, 'Settlement not found.'); if (!b.idempotency_key && !b.reference) fail(422, 'A payment reference is required.', { reference: 'Required.' });
  const out = await IA().payment(id, { ...b, paid_on: b.paid_on || today(), method: b.method || 'Bank Transfer' }, agentUser(u)); await require('./Sync').run({ force: true }); return out;
}

module.exports = { PAYABLE_ACCOUNT, PAYEE_TYPES, METHODS, createAp, refreshAp, listAp, getAp, apAging, payeeStatement, createManualAp, apAction, payAp, KIND, netOf, settleView, eligibleDispatches, calculateTransporter, calculateDriver, adjustSettlement, verifySettlement, approveSettlement, scheduleSettlement, holdSettlement, cancelSettlement, processSettlement,
  listSettlements, getSettlement, attachProof, saveFile, filePath, createAdvance, approveAdvance, disburseAdvance, listAdvances, driverStatement, transporterStatement, EXP_STATES, createExpense, editExpense, addAttachment, getExpense, listExpenses, expenseAction, payExpense, agentCommissions, agentSettlements, agentCalculate, agentApprove, agentPay, dc, compact, apView, expView };
