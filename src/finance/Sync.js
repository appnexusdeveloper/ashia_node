'use strict';
/**
 * Ledger sync: every financial event that happens in the existing modules (delivery invoices, payments recorded on the Payments screen, payouts, expenses, agent settlements)
 * is posted to the general ledger exactly once (idempotent posting keys) so the books always agree with the operational tables.
 */
const U = require('./util');
const A = require('./Accounting');
const I = require('./Invoices');
const Pay = require('./Payables');
const { toC, fromC, q, one, ins, upd, tx, today, addDays } = U;

const LEGACY_EXPENSE = { Fuel: 'Fuel Expenses', Maintenance: 'Vehicle Maintenance', Tolls: 'Toll Charges', 'Port fees': 'Transportation Expenses', Permits: 'Other', Office: 'Office Expenses', Travel: 'Travel Expenses', Insurance: 'Insurance', Warehouse: 'Warehouse Expenses', Payroll: 'Other', Other: 'Other' };
let running = null; let last = 0;
// Database drivers return DATE/TIMESTAMP columns as Date objects; String(Date).slice(0,10) gives text like 'Tue Dec 15' which is not a valid day.
const day = (v) => { if (!v) return today(); if (v instanceof Date) return Number.isNaN(v.getTime()) ? today() : v.toISOString().slice(0, 10); const s = String(v); return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : (Number.isNaN(Date.parse(s)) ? today() : new Date(s).toISOString().slice(0, 10)); };

async function autoPay(ap, { date, reference, method, amount }, t) {
  const ref = String(reference).slice(0, 60); if (await one('SELECT id FROM payment_transactions WHERE reference = :r', { r: ref }, t)) return;
  const bal = toC(ap.total) - toC(ap.paid_amount); const amt = Math.min(bal, toC(amount === undefined ? fromC(bal) : amount)); if (amt <= 0) return; const cash = await A.cashAccountFor({ method }, t);
  const pid = await ins('payment_transactions', { reference: ref, direction: 'out', payee_type: ap.payee_type, payee_id: ap.payee_id, payee_name: ap.payee_name, ap_id: ap.id, source_type: ap.source_type, source_id: ap.source_id, amount: fromC(amt), currency: ap.currency, method: method || 'Bank Transfer', status: 'Completed', paid_on: date || today(), notes: 'Recorded by another module', branch_id: ap.branch_id }, t);
  const je = await A.post({ date: date || today(), memo: `Payment ${ref} – ${ap.payee_name}`, source_type: 'payment_transaction', source_id: pid, event: 'pay', currency: ap.currency, branch_id: ap.branch_id, allowClosed: true, lines: [{ account: Pay.PAYABLE_ACCOUNT[ap.payee_type] || '2000', debit: fromC(amt), party_type: ap.payee_type, party_id: ap.payee_id }, { account: cash, credit: fromC(amt), memo: ref }] }, t);
  await upd('payment_transactions', pid, { journal_entry_id: je.id }, t); const fresh = await Pay.refreshAp(ap.id, t);
  if (ap.source_type === 'transporter_payout' || ap.source_type === 'driver_payout') await U.ex(`UPDATE ${ap.source_type === 'transporter_payout' ? 'transporter_payouts' : 'driver_payouts'} SET paid_amount = :p, paid_on = :d, payment_ref = :r WHERE id = :i`, { p: U.money(fresh.paid_amount), d: date || today(), r: ref, i: ap.source_id }, t);
  if (ap.source_type === 'expense') await U.ex('UPDATE expenses SET paid_amount = :p, paid_on = :d, payment_ref = :r WHERE id = :i', { p: U.money(fresh.paid_amount), d: date || today(), r: ref, i: ap.source_id }, t);
}
const sumSteps = (a) => a.reduce((x, y) => x + y, 0);

async function step(name, fn, out) { try { out[name] = await fn(); } catch (e) { out[name] = `error: ${e.message}`; console.error(`[finance-sync] ${name}:`, e.message); } }

async function invoices() {
  const rows = await q(`SELECT i.* FROM invoices i WHERE i.workflow_status = 'Issued' AND i.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.posting_key = ('invoice:' || i.id || ':issue')) ORDER BY i.id`); let n = 0;
  for (const inv of rows) { if (toC(inv.amount) <= 0) continue; await tx(async (t) => { await I.postInvoiceIssue({ ...inv, is_legacy: toC(inv.subtotal) === 0 ? 1 : inv.is_legacy }, null, t); if (!Number(inv.is_legacy) && toC(inv.subtotal) === 0) await U.ex('UPDATE invoices SET is_legacy = 1 WHERE id = :i', { i: inv.id }, t); }); n++; }
  return n;
}
async function receipts() {
  // i.deleted_at IS NULL matters here: a payment can outlive its invoice (e.g. an invoice cancelled/voided or otherwise
  // soft-deleted after being paid). Without this check such a payment keeps crediting the AR control account (1100)
  // forever with no matching debit, since invoices() always excludes deleted invoices from ever posting the issue leg —
  // silently and permanently drifting the GL away from the AR subledger.
  const rows = await q(`SELECT p.*, i.number inv_number, i.customer_id inv_customer, i.branch_id inv_branch, i.currency inv_currency FROM payments p JOIN invoices i ON i.id = p.invoice_id WHERE p.status = 'Success' AND p.deleted_at IS NULL AND i.deleted_at IS NULL AND i.workflow_status = 'Issued'
    AND NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.posting_key = ('payment:' || p.id || ':receipt')) ORDER BY p.id`); let n = 0;
  for (const p of rows) await tx(async (t) => {
    const cash = await A.cashAccountFor({ method: p.method, bank_account_id: p.bank_account_id, currency: p.inv_currency || U.BASE() }, t);
    await I.postReceipt({ id: p.id, number: p.number, invoice: { number: p.inv_number, customer_id: p.inv_customer, branch_id: p.inv_branch }, amount: toC(p.amount), fee: toC(p.fee), date: day(p.paid_on), cash, currency: p.inv_currency || U.BASE() }, null, t); n++;
  });
  return n;
}
async function payouts(kind) {
  const K = Pay.KIND[kind]; const rows = await q(`SELECT p.*, w.name payee_name FROM ${K.table} p LEFT JOIN ${K.whoTable} w ON w.id = p.${K.who} WHERE p.status IN ('Approved','Scheduled','Partially Paid','Paid') AND p.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM accounts_payable a WHERE a.source_type = '${K.apSource}' AND a.source_id = p.id) ORDER BY p.id`); let n = 0;
  for (const r of rows) await tx(async (t) => {
    const net = Pay.netOf(kind, r); if (net <= 0) return; const date = day(r.updated_at || r.created_at); let lines;
    if (kind === 'transporter') lines = Pay.compact([Pay.dc('5000', toC(r.gross) - toC(r.commission) - toC(r.deductions) - toC(r.penalties)), { account: '2010', credit: fromC(net), party_type: 'transporter', party_id: r.transporter_id }, Pay.dc('2110', -toC(r.withholding))]);
    else { const detailed = r.net_payable !== null && r.net_payable !== undefined; const allow = detailed ? toC(r.trip_allowance) + toC(r.daily_allowance) + toC(r.night_allowance) + toC(r.food_allowance) + toC(r.accommodation_allowance) + toC(r.other_allowance) + toC(r.fuel_reimbursement) - toC(r.deductions) : toC(r.allowance) + toC(r.bonus);
      lines = Pay.compact([Pay.dc('6000', toC(r.base_salary)), Pay.dc('5010', allow), toC(r.advance_recovery) ? { account: '1400', credit: fromC(toC(r.advance_recovery)) } : null, { account: '2020', credit: fromC(net), party_type: 'driver', party_id: r.driver_id }]); }
    const ap = await Pay.createAp({ payee_type: kind, payee_id: r[K.who], payee_name: r.payee_name || `${kind} ${r[K.who]}`, source_type: K.apSource, source_id: r.id, source_ref: r.number, invoice_date: date, due_date: addDays(date, 14), total: fromC(net), currency: r.currency || 'XAF', branch_id: r.branch_id, lines, status: 'Approved' }, null, t);
    if (r.status === 'Paid') await autoPay(ap, { date, reference: `LEG-${r.number}`, method: r.method }, t); n++;
  });
  return n;
}
async function expenses() {
  const rows = await q(`SELECT e.*, u.name submitter FROM expenses e LEFT JOIN users u ON u.id = e.user_id WHERE e.status IN ('Approved','Paid') AND e.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM accounts_payable a WHERE a.source_type = 'expense' AND a.source_id = e.id) ORDER BY e.id`); let n = 0;
  for (const e of rows) await tx(async (t) => {
    const total = toC(e.amount) + toC(e.tax); if (total <= 0) return; const cat = A.EXPENSE_CATEGORIES[e.category] ? e.category : (LEGACY_EXPENSE[e.category] || 'Other'); const [acct] = A.EXPENSE_CATEGORIES[cat]; const date = day(e.spent_on);
    const ap = await Pay.createAp({ payee_type: 'other', payee_id: null, payee_name: e.description ? String(e.description).slice(0, 80) : `${e.category} expense ${e.number}`, source_type: 'expense', source_id: e.id, source_ref: e.number, invoice_date: date, due_date: addDays(date, 7), total: fromC(total), currency: e.currency || 'XAF', branch_id: e.branch_id, status: 'Approved',
      lines: Pay.compact([{ account: acct, debit: U.money(e.amount) }, toC(e.tax) ? { account: '2100', debit: U.money(e.tax) } : null, { account: '2000', credit: fromC(total) }]) }, null, t);
    if (e.status === 'Paid') await autoPay(ap, { date: e.paid_on ? String(e.paid_on).slice(0, 10) : date, reference: e.payment_ref || `LEG-${e.number}`, method: e.payment_method || 'Bank Transfer' }, t); n++;
  });
  return n;
}
async function agents() {
  const rows = await q(`SELECT s.*, a.name agent_name FROM agent_settlements s JOIN agents a ON a.id = s.agent_id WHERE s.status IN ('Approved','Payment Processing','Partially Paid','Paid') AND NOT EXISTS (SELECT 1 FROM accounts_payable p WHERE p.source_type = 'agent_settlement' AND p.source_id = s.id) ORDER BY s.id`); let n = 0;
  for (const s of rows) await tx(async (t) => {
    const net = toC(s.net_payable); if (net <= 0) return; const wht = toC(s.withholding); const date = day(s.updated_at || s.created_at);
    await Pay.createAp({ payee_type: 'agent', payee_id: s.agent_id, payee_name: s.agent_name, source_type: 'agent_settlement', source_id: s.id, source_ref: s.ref, invoice_date: date, due_date: addDays(date, 14), total: fromC(net), currency: s.currency || 'XAF', status: 'Approved',
      lines: Pay.compact([{ account: '5020', debit: fromC(net + wht) }, { account: '2030', credit: fromC(net), party_type: 'agent', party_id: s.agent_id }, Pay.dc('2110', -wht)]) }, null, t); n++;
  });
  const pays = await q(`SELECT p.*, ap.id ap_id FROM agent_payments p JOIN accounts_payable ap ON ap.source_type = 'agent_settlement' AND ap.source_id = p.settlement_id WHERE NOT EXISTS (SELECT 1 FROM payment_transactions x WHERE x.reference = p.reference) ORDER BY p.id`);
  for (const p of pays) await tx(async (t) => { const ap = await one('SELECT * FROM accounts_payable WHERE id = :i', { i: p.ap_id }, t); await autoPay(ap, { date: day(p.paid_on), reference: p.reference, method: p.method, amount: p.amount }, t); n++; });
  const aps = await q("SELECT id FROM accounts_payable WHERE source_type = 'agent_settlement' AND status NOT IN ('Paid','Cancelled')"); for (const a of aps) await Pay.refreshAp(a.id);
  return n;
}

/** Run every posting step. Safe to call often: throttled and single-flight. */
async function run({ force = false } = {}) {
  if (running) return running; if (!force && Date.now() - last < 4000) return { skipped: true };
  running = (async () => {
    await A.init(); const out = {};
    await step('revenue', async () => (await I.generateFromCompleted(null)).created, out); await step('invoices', invoices, out); await step('receipts', receipts, out); await step('transporter_payouts', () => payouts('transporter'), out); await step('driver_payouts', () => payouts('driver'), out);
    await step('expenses', expenses, out); await step('agent_settlements', agents, out); last = Date.now(); return out;
  })().finally(() => { running = null; });
  return running;
}
module.exports = { run, invoices, receipts, payouts, expenses, agents, autoPay };
