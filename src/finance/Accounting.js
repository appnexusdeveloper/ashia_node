'use strict';
/** Central accounting engine: chart of accounts, financial periods, balanced double-entry journals (immutable once posted; reversals only). */
const U = require('./util');
const { fail, toC, fromC, q, one, ex, ins, upd, tx, today, audit } = U;

// [code, name, type, subtype, parent]
const COA = [
  ['1000', 'Cash on Hand', 'asset', 'cash'], ['1010', 'Bank Accounts', 'asset', 'bank'], ['1020', 'Mobile Money Accounts', 'asset', 'mobile_money'],
  ['1100', 'Accounts Receivable', 'asset', 'receivable'], ['1300', 'Unbilled Revenue', 'asset', 'receivable'], ['1400', 'Driver Advances', 'asset', 'other_asset'],
  ['1500', 'Fixed Assets', 'asset', 'fixed_asset'], ['1900', 'Other Assets', 'asset', 'other_asset'], ['1200', 'Inventory', 'asset', 'inventory'],
  ['2000', 'Accounts Payable – Vendors & Suppliers', 'liability', 'payable'], ['2010', 'Transporter Payables', 'liability', 'transporter_payable'], ['2020', 'Driver Payables', 'liability', 'driver_payable'],
  ['2030', 'Agent Commission Payables', 'liability', 'agent_payable'], ['2100', 'Taxes Payable (VAT / output tax)', 'liability', 'tax_payable'], ['2110', 'Withholding Tax Payable', 'liability', 'tax_payable'],
  ['2200', 'Loans and Other Liabilities', 'liability', 'loan'], ['2300', 'Customer Credit Balances', 'liability', 'other_liability'], ['2040', 'Employee Reimbursements Payable', 'liability', 'payable'],
  ['3000', 'Share Capital', 'equity', 'share_capital'], ['3100', 'Retained Earnings', 'equity', 'retained_earnings'], ['3900', 'Other Equity', 'equity', 'other_equity'],
  ['4000', 'Domestic Freight Revenue', 'revenue', 'operating_revenue'], ['4010', 'International Freight Revenue', 'revenue', 'operating_revenue'], ['4020', 'Regional Fuel Transportation Revenue', 'revenue', 'operating_revenue'],
  ['4030', 'In-City Fuel Transportation Revenue', 'revenue', 'operating_revenue'], ['4040', 'Commodity Transportation Revenue', 'revenue', 'operating_revenue'], ['4050', 'Construction Material Transportation Revenue', 'revenue', 'operating_revenue'],
  ['4060', 'Special Cargo Transportation Revenue', 'revenue', 'operating_revenue'], ['4100', 'Warehouse Services Revenue', 'revenue', 'operating_revenue'], ['4200', 'Additional Logistics Services Revenue', 'revenue', 'operating_revenue'],
  ['4800', 'Credit Notes & Sales Adjustments', 'revenue', 'operating_revenue'], ['4900', 'Other Operating Revenue', 'revenue', 'operating_revenue'], ['4950', 'Other Income', 'revenue', 'other_income'],
  ['5000', 'Transporter Costs', 'cost_of_services', 'cost_of_services'], ['5010', 'Driver Costs & Allowances', 'cost_of_services', 'cost_of_services'], ['5020', 'Agent Commissions', 'cost_of_services', 'cost_of_services'],
  ['5030', 'Fuel Expenses', 'cost_of_services', 'cost_of_services'], ['5040', 'Vehicle Maintenance & Spare Parts', 'cost_of_services', 'cost_of_services'], ['5050', 'Tolls & Parking', 'cost_of_services', 'cost_of_services'],
  ['5060', 'Loading & Unloading', 'cost_of_services', 'cost_of_services'], ['5070', 'Warehouse Expenses', 'cost_of_services', 'cost_of_services'], ['5080', 'Other Transportation Expenses', 'cost_of_services', 'cost_of_services'],
  ['6000', 'Salaries & Wages', 'expense', 'employee'], ['6010', 'Travel Expenses', 'expense', 'employee'], ['6020', 'Food Allowances', 'expense', 'employee'], ['6030', 'Accommodation', 'expense', 'employee'],
  ['6040', 'Employee Reimbursements', 'expense', 'employee'], ['6050', 'Office Expenses', 'expense', 'employee'],
  ['6100', 'Rent', 'expense', 'admin'], ['6110', 'Electricity', 'expense', 'admin'], ['6120', 'Internet & Telecom', 'expense', 'admin'], ['6130', 'Office Supplies', 'expense', 'admin'],
  ['6140', 'Software Subscriptions', 'expense', 'admin'], ['6150', 'Professional Services', 'expense', 'admin'], ['6160', 'Insurance', 'expense', 'admin'],
  ['6200', 'Bank Charges', 'expense', 'finance_cost'], ['6210', 'Payment Gateway Charges', 'expense', 'finance_cost'], ['6220', 'Legal Expenses', 'expense', 'admin'], ['6230', 'Marketing Expenses', 'expense', 'admin'],
  ['6900', 'Other Expenses', 'expense', 'other_expense'], ['6950', 'Depreciation', 'expense', 'depreciation'], ['7000', 'Interest & Finance Costs', 'expense', 'finance_cost'], ['8000', 'Income Tax Expense', 'expense', 'tax_expense'],
];
const REVENUE_CATEGORIES = {
  'Domestic Freight': '4000', 'International Freight': '4010', 'Regional Fuel Transportation': '4020', 'In-City Fuel Transportation': '4030', 'Commodity Transportation': '4040',
  'Construction Material Transportation': '4050', 'Special Cargo Transportation': '4060', 'Warehouse Services': '4100', 'Additional Logistics Services': '4200', 'Other': '4900',
};
// expense category -> [account code, subtype group]
const EXPENSE_CATEGORIES = {
  'Fuel Expenses': ['5030', 'Operational'], 'Vehicle Maintenance': ['5040', 'Operational'], 'Spare Parts': ['5040', 'Operational'], 'Toll Charges': ['5050', 'Operational'], 'Parking Charges': ['5050', 'Operational'],
  'Loading and Unloading': ['5060', 'Operational'], 'Warehouse Expenses': ['5070', 'Operational'], 'Transportation Expenses': ['5080', 'Operational'],
  'Travel Expenses': ['6010', 'Employee'], 'Food Allowances': ['6020', 'Employee'], 'Accommodation': ['6030', 'Employee'], 'Employee Reimbursements': ['6040', 'Employee'], 'Office Expenses': ['6050', 'Employee'],
  'Rent': ['6100', 'Administrative'], 'Electricity': ['6110', 'Administrative'], 'Internet': ['6120', 'Administrative'], 'Office Supplies': ['6130', 'Administrative'], 'Software Subscriptions': ['6140', 'Administrative'],
  'Professional Services': ['6150', 'Administrative'], 'Insurance': ['6160', 'Administrative'],
  'Bank Charges': ['6200', 'Other'], 'Payment Gateway Charges': ['6210', 'Other'], 'Legal Expenses': ['6220', 'Other'], 'Marketing Expenses': ['6230', 'Other'], 'Other': ['6900', 'Other'],
};

let ready = null; let idCache = new Map();
async function init() {
  if (!ready) ready = (async () => {
    const have = new Set((await q('SELECT code FROM chart_of_accounts')).map((r) => r.code));
    for (const [code, name, type, subtype] of COA) if (!have.has(code)) await ins('chart_of_accounts', { code, name, type, subtype, is_system: 1, is_active: 1 });
    if (!(await one('SELECT id FROM fx_rates LIMIT 1'))) for (const [c, r] of [['XAF', 1], ['USD', 600], ['EUR', 655.957]]) await ins('fx_rates', { currency: c, rate: r, note: c === 'XAF' ? 'Base currency' : 'Default rate – maintain in Finance settings' });
    if (!(await one('SELECT id FROM approval_policies LIMIT 1'))) for (const e of ['invoice', 'credit_note', 'expense', 'transporter_payment', 'driver_payment', 'agent_commission', 'payable', 'reconciliation', 'journal_reversal', 'period_close', 'journal'])
      await ins('approval_policies', { entity_type: e, min_amount: 0, max_amount: null, approver_roles: 'super_admin,finance_manager', require_separation: 1, is_active: 1 });
  })().catch((e) => { ready = null; throw e; });
  return ready;
}
const reset = () => { ready = null; idCache = new Map(); };
async function account(ref, t) {
  await init();
  const k = String(ref); if (idCache.has(k) && !t) return idCache.get(k);
  const a = /^\d+$/.test(k) && k.length > 4 ? await one('SELECT * FROM chart_of_accounts WHERE id = :i', { i: k }, t) : (await one('SELECT * FROM chart_of_accounts WHERE code = :c', { c: k }, t)) || (/^\d+$/.test(k) ? await one('SELECT * FROM chart_of_accounts WHERE id = :i', { i: k }, t) : null);
  if (!a) fail(422, `Account ${ref} does not exist in the chart of accounts.`);
  if (!a.is_active) fail(422, `Account ${a.code} – ${a.name} is inactive.`);
  if (!t) idCache.set(k, a); return a;
}

/* ── periods ── */
async function periodFor(date, t) {
  const code = String(date).slice(0, 7); let p = await one('SELECT * FROM financial_periods WHERE code = :c', { c: code }, t);
  if (!p) {
    const [y, m] = code.split('-').map(Number); const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
    try { await ins('financial_periods', { code, start_date: `${code}-01`, end_date: end, status: 'open' }, t); } catch (e) { /* concurrent create */ }
    p = await one('SELECT * FROM financial_periods WHERE code = :c', { c: code }, t);
  }
  return p;
}
async function listPeriods() { await init(); return q('SELECT * FROM financial_periods ORDER BY code DESC'); }
async function closePeriod(id, u, outer) {
  return tx(async (t) => {
    const p = await one('SELECT * FROM financial_periods WHERE id = :i', { i: id }, t); if (!p) fail(404, 'Financial period not found.');
    if (p.status === 'closed') fail(409, 'The period is already closed.');
    const draft = await one("SELECT COUNT(*) n FROM journal_entries WHERE period_id = :p AND status = 'draft'", { p: id }, t);
    if (Number(draft.n)) fail(409, `${draft.n} draft journal entr${Number(draft.n) === 1 ? 'y' : 'ies'} must be posted or deleted before closing the period.`);
    await upd('financial_periods', id, { status: 'closed', closed_by: u.id, closed_at: new Date() }, t); await audit(u, 'financial_period', id, 'closed', { code: p.code }, t);
    await require('./util').notify('period_closed', `Financial period ${p.code} closed`, null, {}, t); return one('SELECT * FROM financial_periods WHERE id = :i', { i: id }, t);
  }, outer);
}
async function reopenPeriod(id, u) {
  const p = await one('SELECT * FROM financial_periods WHERE id = :i', { i: id }); if (!p) fail(404, 'Financial period not found.');
  await upd('financial_periods', id, { status: 'open', closed_by: null, closed_at: null }); await audit(u, 'financial_period', id, 'reopened', { code: p.code }); return one('SELECT * FROM financial_periods WHERE id = :i', { i: id });
}
async function fxRate(currency, t, date) {
  if (currency === U.BASE()) return 1;
  // Master Data > Currency & Exchange Rates is the primary source (dated history); the finance fx_rates table is the fallback for currencies not configured there
  try { const C = require('../services/Currencies'); const [c, b] = await Promise.all([C.rateOn(currency, date), C.rateOn(U.BASE(), date)]); if (c && b && c.rate_to_usd > 0 && b.rate_to_usd > 0) return c.rate_to_usd / b.rate_to_usd; } catch (e) { /* fall back */ }
  const r = await one('SELECT rate FROM fx_rates WHERE currency = :c', { c: currency }, t);
  if (!r) fail(422, `No exchange rate is configured for ${currency}. Add one in Finance settings.`); return Number(r.rate);
}

/**
 * post({date, memo, source_type, source_id, event, currency, fx_rate, branch_id, lines:[{account, debit, credit, party_type, party_id, branch_id, memo}], user, status})
 * Amounts are in the transaction currency; the base-currency amounts are stored on the lines. Duplicate posting_keys return the existing entry.
 */
async function post(spec, outer) {
  await init();
  return tx(async (t) => {
    const key = spec.source_type && spec.event ? `${spec.source_type}:${spec.source_id || 0}:${spec.event}` : (spec.posting_key || null);
    if (key) { const dup = await one('SELECT * FROM journal_entries WHERE posting_key = :k', { k: key }, t); if (dup) return { ...dup, duplicate: true }; }
    const date = spec.date || today(); if (!U.isDate(date)) fail(422, 'Journal date is not valid.');
    const status = spec.status || 'posted'; const currency = (spec.currency || U.BASE()).toUpperCase(); const rate = spec.fx_rate ? Number(spec.fx_rate) : await fxRate(currency, t, spec.date);
    const period = await periodFor(date, t);
    if (status === 'posted' && period.status === 'closed' && !spec.allowClosed) fail(409, `Financial period ${period.code} is closed. Post an adjustment in an open period.`);
    const lines = []; let dr = 0; let cr = 0;
    for (const [i, l] of (spec.lines || []).entries()) {
      const acc = await account(l.account, t); const d = toC(l.debit); const c = toC(l.credit);
      if (d < 0 || c < 0) fail(422, 'Debit and credit amounts cannot be negative.'); if ((d > 0) === (c > 0)) { if (d === 0 && c === 0) continue; fail(422, `Line ${i + 1}: a line must be either a debit or a credit.`); }
      const bd = currency === U.BASE() ? d : Math.round(d * rate); const bc = currency === U.BASE() ? c : Math.round(c * rate); dr += bd; cr += bc;
      lines.push({ acc, bd, bc, txn: d || c, l });
    }
    if (lines.length < 2) fail(422, 'A journal entry needs at least two non-zero lines.');
    if (dr !== cr) {   // foreign-currency rounding only: absorb ≤ 1 cent per line into the largest line on the short side
      const diff = Math.abs(dr - cr); if (diff > lines.length) fail(422, `Journal entry is not balanced: debits ${fromC(dr)} ≠ credits ${fromC(cr)}.`, { debit: fromC(dr), credit: fromC(cr) });
      const side = dr < cr ? 'bd' : 'bc'; const target = lines.filter((x) => x[side] > 0).sort((a, b) => b[side] - a[side])[0]; target[side] += diff; if (dr < cr) dr += diff; else cr += diff;
    }
    const eid = await ins('journal_entries', { number: 'TMP' + Math.random().toString(36).slice(2, 12), posting_key: key, entry_date: date, period_id: period.id, memo: (spec.memo || '').slice(0, 255) || null, source_type: spec.source_type || null, source_id: spec.source_id || null,
      status, currency, fx_rate: rate, branch_id: spec.branch_id || null, total_debit: fromC(dr), total_credit: fromC(cr), reversal_of: spec.reverseOf || null, created_by: spec.user ? spec.user.id : null, posted_by: status === 'posted' && spec.user ? spec.user.id : null, posted_at: status === 'posted' ? new Date() : null }, t);
    await upd('journal_entries', eid, { number: 'JE-' + String(eid).padStart(6, '0') }, t);
    for (const [i, x] of lines.entries()) await ins('journal_entry_lines', { entry_id: eid, line_no: i + 1, account_id: x.acc.id, debit: fromC(x.bd), credit: fromC(x.bc), txn_amount: fromC(x.txn), currency, party_type: x.l.party_type || null, party_id: x.l.party_id || null, branch_id: x.l.branch_id || spec.branch_id || null, memo: (x.l.memo || '').slice(0, 255) || null }, t);
    return one('SELECT * FROM journal_entries WHERE id = :i', { i: eid }, t);
  }, outer);
}
async function postDraft(id, u, outer) {
  return tx(async (t) => {
    const e = await one('SELECT * FROM journal_entries WHERE id = :i', { i: id }, t); if (!e) fail(404, 'Journal entry not found.');
    if (e.status !== 'draft') fail(409, `Only draft entries can be posted (this one is ${e.status}).`);
    const p = await one('SELECT * FROM financial_periods WHERE id = :p', { p: e.period_id }, t); if (p && p.status === 'closed') fail(409, `Financial period ${p.code} is closed.`);
    const ls = await q('SELECT debit, credit FROM journal_entry_lines WHERE entry_id = :i', { i: id }, t); const d = ls.reduce((a, l) => a + toC(l.debit), 0); const c = ls.reduce((a, l) => a + toC(l.credit), 0);
    if (d !== c || d === 0) fail(422, `Journal entry is not balanced: debits ${fromC(d)} ≠ credits ${fromC(c)}.`);
    await upd('journal_entries', id, { status: 'posted', posted_by: u.id, posted_at: new Date() }, t); await audit(u, 'journal_entry', id, 'posted', { number: e.number }, t); return one('SELECT * FROM journal_entries WHERE id = :i', { i: id }, t);
  }, outer);
}
async function reverse(id, u, { reason, date } = {}, outer) {
  return tx(async (t) => {
    const e = await one('SELECT * FROM journal_entries WHERE id = :i', { i: id }, t); if (!e) fail(404, 'Journal entry not found.');
    if (e.status !== 'posted') fail(409, `Only posted entries can be reversed (this one is ${e.status}).`); if (e.reversed_by) fail(409, 'This entry has already been reversed.');
    if (!reason || !String(reason).trim()) fail(422, 'A reversal reason is required.', { reason: 'Required.' });
    const ls = await q('SELECT l.*, a.code FROM journal_entry_lines l JOIN chart_of_accounts a ON a.id = l.account_id WHERE entry_id = :i ORDER BY line_no', { i: id }, t);
    const r = await post({ date: date || today(), memo: `Reversal of ${e.number}: ${reason}`, currency: e.currency, fx_rate: e.fx_rate, branch_id: e.branch_id, user: u, reverseOf: id, source_type: 'reversal', source_id: id, event: 'reverse',
      lines: ls.map((l) => ({ account: l.code, debit: l.credit, credit: l.debit, party_type: l.party_type, party_id: l.party_id, branch_id: l.branch_id, memo: l.memo })) }, t);
    await upd('journal_entries', id, { status: 'reversed', reversed_by: r.id }, t); await audit(u, 'journal_entry', id, 'reversed', { by: r.number, reason }, t); return r;
  }, outer);
}
async function createDraft(b, u, outer) {
  await init(); if (!Array.isArray(b.lines) || b.lines.length < 2) fail(422, 'A journal entry needs at least two lines.');
  return post({ date: b.date || today(), memo: b.memo, currency: b.currency, branch_id: b.branch_id, lines: b.lines, user: u, status: 'draft', source_type: 'manual', posting_key: null }, outer);
}

/* ── reads ── */
const LIVE = "e.status IN ('posted','reversed')";
async function balances({ from, to, branch_id, asOf, currency, region } = {}) {
  await init(); const w = [LIVE]; const r = {};
  if (currency) { w.push('e.currency = :cur'); r.cur = currency; }
  if (region) { w.push('l.branch_id IN (SELECT id FROM branches WHERE region_id = :reg)'); r.reg = region; }
  if (from) { w.push('e.entry_date >= :from'); r.from = from; } if (to || asOf) { w.push('e.entry_date <= :to'); r.to = to || asOf; } if (branch_id) { w.push('l.branch_id = :b'); r.b = branch_id; }
  const rows = await q(`SELECT a.id, a.code, a.name, a.type, a.subtype, COALESCE(SUM(l.debit),0) debit, COALESCE(SUM(l.credit),0) credit FROM chart_of_accounts a
    LEFT JOIN (SELECT l.* FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE ${w.join(' AND ')}) l ON l.account_id = a.id GROUP BY a.id, a.code, a.name, a.type, a.subtype ORDER BY a.code`, r);
  return rows.map((x) => { const d = toC(x.debit); const c = toC(x.credit); const natural = ['asset', 'expense', 'cost_of_services'].includes(x.type) ? d - c : c - d; return { ...x, debit: fromC(d), credit: fromC(c), balance: fromC(natural), balance_c: natural, debit_c: d, credit_c: c }; });
}
async function accountBalance(code, opts = {}) { const all = await balances(opts); const a = all.find((x) => x.code === code); return a ? a.balance_c : 0; }
async function ledger({ account, from, to, branch_id, page = 1, per = 50 } = {}) {
  await init(); const a = await account_(account); const w = [LIVE, 'l.account_id = :a']; const r = { a: a.id };
  if (to) { w.push('e.entry_date <= :to'); r.to = to; } if (branch_id) { w.push('l.branch_id = :b'); r.b = branch_id; }
  const rows = await q(`SELECT l.id, e.id entry_id, e.number, e.entry_date, e.memo, e.source_type, e.source_id, l.debit, l.credit, l.memo line_memo, l.party_type, l.party_id, l.branch_id FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE ${w.join(' AND ')} ORDER BY e.entry_date, e.id, l.line_no`, r);
  const sign = ['asset', 'expense', 'cost_of_services'].includes(a.type) ? 1 : -1; let run = 0; const out = [];
  for (const x of rows) { run += sign * (toC(x.debit) - toC(x.credit)); out.push({ ...x, running_balance: fromC(run) }); }
  const inRange = out.filter((x) => !from || String(x.entry_date).slice(0, 10) >= from); const opening = out.length - inRange.length ? out[out.length - inRange.length - 1].running_balance : '0.00';
  return { account: a, opening_balance: opening, closing_balance: fromC(run), total: inRange.length, rows: inRange.slice((page - 1) * per, page * per) };
}
const account_ = (ref) => account(ref);
async function entry(id) {
  const e = await one('SELECT * FROM journal_entries WHERE id = :i', { i: id }); if (!e) fail(404, 'Journal entry not found.');
  return { ...e, lines: await q('SELECT l.*, a.code account_code, a.name account_name FROM journal_entry_lines l JOIN chart_of_accounts a ON a.id = l.account_id WHERE entry_id = :i ORDER BY line_no', { i: id }) };
}
async function listEntries(qs) {
  await init(); const w = ['1=1']; const r = {}; const { per, p, off } = U.page(qs);
  if (qs.from) { w.push('entry_date >= :f'); r.f = qs.from; } if (qs.to) { w.push('entry_date <= :t'); r.t = qs.to; } if (qs.status) { w.push('status = :s'); r.s = qs.status; }
  if (qs.source_type) { w.push('source_type = :st'); r.st = qs.source_type; } if (qs.branch_id) { w.push('branch_id = :b'); r.b = qs.branch_id; }
  if (qs.q) { w.push('(LOWER(number) LIKE :q OR LOWER(COALESCE(memo,\'\')) LIKE :q)'); r.q = `%${String(qs.q).toLowerCase()}%`; }
  const total = Number((await one(`SELECT COUNT(*) n FROM journal_entries WHERE ${w.join(' AND ')}`, r)).n);
  return { total, page: p, per_page: per, rows: await q(`SELECT * FROM journal_entries WHERE ${w.join(' AND ')} ORDER BY entry_date DESC, id DESC LIMIT ${per} OFFSET ${off}`, r) };
}
async function createAccount(b, u) {
  await init(); const code = String(U.need(b.code, 'Account code')).trim(); const name = String(U.need(b.name, 'Account name')).trim();
  if (!['asset', 'liability', 'equity', 'revenue', 'cost_of_services', 'expense'].includes(b.type)) fail(422, 'Account type must be asset, liability, equity, revenue, cost_of_services or expense.');
  if (await one('SELECT id FROM chart_of_accounts WHERE code = :c', { c: code })) fail(409, `Account code ${code} already exists.`);
  let parent = null; if (b.parent_code) parent = (await account(b.parent_code)).id;
  const id = await ins('chart_of_accounts', { code, name, type: b.type, subtype: b.subtype || null, parent_id: parent, description: b.description || null, currency: b.currency || null, is_active: 1, is_system: 0 });
  await audit(u, 'chart_of_accounts', id, 'created', { code, name }); idCache.delete(code); return one('SELECT * FROM chart_of_accounts WHERE id = :i', { i: id });
}
async function listAccounts() { await init(); return q('SELECT * FROM chart_of_accounts ORDER BY code'); }
/** Cash/bank GL account for a payment: explicit bank account → its sub-ledger account; Cash → 1000; else a mobile-money / bank control account */
async function cashAccountFor({ method, bank_account_id, currency }, t) {
  await init();
  if (bank_account_id) { const b = await one('SELECT * FROM bank_accounts WHERE id = :i', { i: bank_account_id }, t); if (!b) fail(422, 'Bank account not found.'); if (b.status !== 'Active') fail(422, 'The selected bank account is not active.'); if (b.currency !== (currency || b.currency)) fail(422, `Bank account currency (${b.currency}) differs from the payment currency (${currency}).`); return (await account(b.gl_account_id, t)).code; }
  if (/cash/i.test(method || '')) return '1000'; if (/mobile|momo|orange|mtn/i.test(method || '')) return '1020'; return '1010';
}
async function ensureBankGl(bankId, t) {
  const b = await one('SELECT * FROM bank_accounts WHERE id = :i', { i: bankId }, t); const parent = b.kind === 'mobile_money' ? '1020' : '1010';
  const code = `${parent}-${String(bankId).padStart(2, '0')}`; let a = await one('SELECT * FROM chart_of_accounts WHERE code = :c', { c: code }, t);
  if (!a) { const pid = (await account(parent, t)).id; const id = await ins('chart_of_accounts', { code, name: `${b.provider} – ${b.account_name}`, type: 'asset', subtype: b.kind === 'mobile_money' ? 'mobile_money' : 'bank', parent_id: pid, currency: b.currency, is_active: 1, is_system: 0, bank_account_id: bankId }, t); a = await one('SELECT * FROM chart_of_accounts WHERE id = :i', { i: id }, t); }
  await upd('bank_accounts', bankId, { gl_account_id: a.id }, t); return a;
}

module.exports = { COA, REVENUE_CATEGORIES, EXPENSE_CATEGORIES, init, reset, account, periodFor, listPeriods, closePeriod, reopenPeriod, fxRate, post, postDraft, reverse, createDraft, balances, accountBalance, ledger, entry, listEntries, createAccount, listAccounts, cashAccountFor, ensureBankGl };
