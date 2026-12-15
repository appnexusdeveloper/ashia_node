'use strict';
/** Bank & mobile-money accounts, statement import (CSV / XLSX), automatic + manual matching, adjustments and reconciliation sign-off. Statement rows are never edited. */
const crypto = require('node:crypto');
const U = require('./util');
const A = require('./Accounting');
const P = require('./Perms');
const X = require('./Xlsx');
const { fail, toC, fromC, q, one, ex, ins, upd, tx, today, audit, notify, need } = U;

const mask = (n) => { const s = String(n || ''); return s.length <= 4 ? '****' : `${'*'.repeat(Math.max(4, s.length - 4))}${s.slice(-4)}`; };
const NEW_KEY = () => 'TMP' + Math.random().toString(36).slice(2, 12);
const OPEN = ['Unmatched', 'Partially Matched', 'Under Investigation'];

/* ── accounts ── */
async function createAccount(b, u) {
  await A.init(); const kind = b.kind === 'mobile_money' ? 'mobile_money' : 'bank'; need(b.provider, 'Bank / provider name'); need(b.account_name, 'Account name'); need(b.account_number, kind === 'mobile_money' ? 'Registered phone number' : 'Account number');
  const cur = (b.currency || U.BASE()).toUpperCase(); await A.fxRate(cur); const ob = toC(b.opening_balance || 0); if (ob < 0) fail(422, 'Opening balance cannot be negative.'); const od = b.opening_date || today(); if (!U.isDate(od)) fail(422, 'Opening date is not valid.');
  if (await one('SELECT id FROM bank_accounts WHERE provider = :p AND account_number = :n', { p: b.provider, n: String(b.account_number) })) fail(409, 'This account is already registered.');
  return tx(async (t) => {
    const id = await ins('bank_accounts', { kind, provider: String(b.provider).slice(0, 80), account_name: String(b.account_name).slice(0, 160), account_number: String(b.account_number).replace(/\s+/g, '').slice(0, 40), account_type: b.account_type || (kind === 'mobile_money' ? 'Mobile Money Wallet' : 'Current'), currency: cur, branch_id: b.branch_id || null, opening_balance: fromC(ob), opening_date: od, status: 'Active', created_by: u.id }, t);
    const gl = await A.ensureBankGl(id, t);
    if (ob > 0) await A.post({ date: od, memo: `Opening balance – ${b.provider} ${b.account_name}`, source_type: 'bank_account', source_id: id, event: 'opening', currency: cur, branch_id: b.branch_id, user: u, allowClosed: true, lines: [{ account: gl.code, debit: fromC(ob) }, { account: '3900', credit: fromC(ob), memo: 'Opening balance equity' }] }, t);
    await audit(u, 'bank_account', id, 'created', { provider: b.provider, kind }, t); return view(await one('SELECT * FROM bank_accounts WHERE id = :i', { i: id }, t), t);
  });
}
async function view(a, t) {
  const gl = a.gl_account_id ? await one('SELECT code FROM chart_of_accounts WHERE id = :i', { i: a.gl_account_id }, t) : null; let book = 0;
  if (gl) { const r = await one(`SELECT COALESCE(SUM(l.debit),0) d, COALESCE(SUM(l.credit),0) c FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE l.account_id = :a AND e.status IN ('posted','reversed')`, { a: a.gl_account_id }, t); book = toC(r.d) - toC(r.c); }
  const { account_number, ...rest } = a; return { ...rest, account_number_masked: mask(account_number), gl_code: gl ? gl.code : null, book_balance: fromC(book), opening_balance: U.money(a.opening_balance) };
}
async function listAccounts(qs) { const w = ['1=1']; const r = {}; if (qs.kind) { w.push('kind = :k'); r.k = qs.kind; } const rows = await q(`SELECT * FROM bank_accounts WHERE ${w.join(' AND ')} ORDER BY id`, r); return Promise.all(rows.map((a) => view(a))); }
async function setAccountStatus(id, status, u) { if (!['Active', 'Inactive', 'Closed'].includes(status)) fail(422, 'Status must be Active, Inactive or Closed.'); const a = await one('SELECT id FROM bank_accounts WHERE id = :i', { i: id }); if (!a) fail(404, 'Account not found.'); await upd('bank_accounts', id, { status }); await audit(u, 'bank_account', id, 'status', { status }); return view(await one('SELECT * FROM bank_accounts WHERE id = :i', { i: id })); }

/* ── statement import ── */
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z]/g, '');
const ALIAS = { date: ['date', 'transactiondate', 'txndate', 'valuedate', 'bookingdate', 'postingdate'], reference: ['reference', 'ref', 'transactionreference', 'transactionid', 'txnid', 'narrative', 'chequeno'], description: ['description', 'details', 'narration', 'particulars', 'memo', 'remarks'],
  debit: ['debit', 'withdrawal', 'withdrawals', 'moneyout', 'paidout', 'dr'], credit: ['credit', 'deposit', 'deposits', 'moneyin', 'paidin', 'cr'], amount: ['amount'], balance: ['balance', 'runningbalance', 'closingbalance'] };
function parseRows(rows) {
  if (rows.length < 2) fail(422, 'The statement has no transaction rows.'); const head = rows[0].map(norm); const idx = {};
  for (const [k, names] of Object.entries(ALIAS)) { const i = head.findIndex((h) => names.includes(h)); if (i >= 0) idx[k] = i; }
  if (idx.date === undefined) fail(422, 'The statement needs a Date column.'); if (idx.debit === undefined && idx.credit === undefined && idx.amount === undefined) fail(422, 'The statement needs Debit/Credit columns (or a signed Amount column).');
  return rows.slice(1).filter((r) => r.some((c) => String(c).trim() !== '')).map((r, i) => {
    const line = i + 2; const raw = String(r[idx.date] || '').trim(); let date = raw; const dm = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/.exec(raw); if (dm) date = `${dm[3]}-${dm[2].padStart(2, '0')}-${dm[1].padStart(2, '0')}`; else if (/^\d{5}$/.test(raw)) date = new Date(Date.UTC(1899, 11, 30) + Number(raw) * 864e5).toISOString().slice(0, 10);
    if (!U.isDate(date)) fail(422, `Row ${line}: "${raw}" is not a valid date (use YYYY-MM-DD or DD/MM/YYYY).`); const cell = (k) => (idx[k] === undefined ? '' : String(r[idx[k]] === undefined ? '' : r[idx[k]]).trim());
    let debit = 0; let credit = 0;
    try { if (idx.amount !== undefined && idx.debit === undefined && idx.credit === undefined) { const a = toC(cell('amount')); if (a < 0) debit = -a; else credit = a; } else { debit = Math.abs(toC(cell('debit'))); credit = Math.abs(toC(cell('credit'))); } } catch (e) { fail(422, `Row ${line}: ${e.message}`); }
    if (debit > 0 && credit > 0) fail(422, `Row ${line}: a row cannot have both a debit and a credit.`); if (debit === 0 && credit === 0) fail(422, `Row ${line}: amount is zero.`);
    let balance = null; if (cell('balance') !== '') { try { balance = toC(cell('balance')); } catch (e) { fail(422, `Row ${line}: ${e.message}`); } }
    return { date, reference: cell('reference').slice(0, 80) || null, description: cell('description').slice(0, 255) || null, debit, credit, balance };
  });
}
async function importStatement(accountId, b, file, u) {
  await A.init(); const acc = await one('SELECT * FROM bank_accounts WHERE id = :i', { i: accountId }); if (!acc) fail(404, 'Bank account not found.'); if (acc.status !== 'Active') fail(409, 'The account is not active.');
  if (!U.isDate(b.period_start) || !U.isDate(b.period_end) || b.period_end < b.period_start) fail(422, 'Select a valid statement period.', { period: 'Invalid.' });
  let rows; let hash; let name = b.file_name || null;
  if (file && file.buffer) { name = file.originalname; hash = crypto.createHash('sha256').update(file.buffer).digest('hex'); try { rows = /\.xlsx$/i.test(file.originalname || '') || (file.buffer[0] === 0x50 && file.buffer[1] === 0x4b) ? X.read(file.buffer) : X.parseCsv(file.buffer.toString('utf8')); } catch (e) { fail(422, e.message); } }
  else if (typeof b.csv === 'string' && b.csv.trim()) { hash = crypto.createHash('sha256').update(b.csv).digest('hex'); rows = X.parseCsv(b.csv); }
  else if (Array.isArray(b.rows)) { hash = crypto.createHash('sha256').update(JSON.stringify(b.rows)).digest('hex'); rows = [['date', 'reference', 'description', 'debit', 'credit', 'balance'], ...b.rows.map((r) => [r.date, r.reference, r.description, r.debit || '', r.credit || '', r.balance === undefined ? '' : r.balance])]; }
  else fail(422, 'Upload a CSV or Excel statement.');
  if (await one('SELECT id FROM bank_statement_imports WHERE account_id = :a AND file_hash = :h', { a: accountId, h: hash })) fail(409, 'This statement has already been imported for this account.');
  const tx_ = parseRows(rows); const open = toC(b.opening_balance); const close = toC(b.closing_balance); const dr = tx_.reduce((a, r) => a + r.debit, 0); const cr = tx_.reduce((a, r) => a + r.credit, 0);
  if (b.opening_balance === undefined || b.closing_balance === undefined || b.opening_balance === '' || b.closing_balance === '') fail(422, 'Opening and closing balances from the statement are required.');
  if (open + cr - dr !== close) fail(422, `The statement does not foot: opening ${fromC(open)} + credits ${fromC(cr)} − debits ${fromC(dr)} = ${fromC(open + cr - dr)}, but the closing balance is ${fromC(close)}. Check the figures or the file.`, { closing_balance: 'Does not foot.' });
  const outside = tx_.filter((r) => r.date < b.period_start || r.date > b.period_end); if (outside.length) fail(422, `${outside.length} transaction(s) fall outside the statement period (first: ${outside[0].date}).`);
  return tx(async (t) => {
    const id = await ins('bank_statement_imports', { account_id: accountId, period_start: b.period_start, period_end: b.period_end, opening_balance: fromC(open), closing_balance: fromC(close), file_name: name ? String(name).slice(0, 160) : null, file_hash: hash, row_count: tx_.length, duplicates: 0, status: 'Imported', imported_by: u.id }, t);
    const seen = new Set(); let dups = 0;
    for (const r of tx_) {
      const key = `${r.date}|${r.reference || ''}|${r.debit}|${r.credit}`; const prior = r.reference ? await one('SELECT id FROM bank_statement_transactions WHERE account_id = :a AND txn_date = :d AND reference = :r AND debit = :db AND credit = :cr', { a: accountId, d: r.date, r: r.reference, db: fromC(r.debit), cr: fromC(r.credit) }, t) : null;
      const dup = seen.has(key) || !!prior; seen.add(key); if (dup) dups++;
      await ins('bank_statement_transactions', { import_id: id, account_id: accountId, txn_date: r.date, reference: r.reference, description: r.description, debit: fromC(r.debit), credit: fromC(r.credit), balance: r.balance === null ? null : fromC(r.balance), match_status: dup ? 'Duplicate' : 'Unmatched', notes: dup ? 'Possible duplicate of an earlier statement line' : null }, t);
    }
    await upd('bank_statement_imports', id, { duplicates: dups }, t); await audit(u, 'bank_statement_import', id, 'imported', { rows: tx_.length, duplicates: dups, file: name }, t); return { import_id: id, rows: tx_.length, duplicates: dups, opening_balance: fromC(open), closing_balance: fromC(close) };
  });
}
async function listImports(qs) { const w = ['1=1']; const r = {}; if (qs.account_id) { w.push('i.account_id = :a'); r.a = qs.account_id; } return q(`SELECT i.*, a.account_name, a.provider FROM bank_statement_imports i JOIN bank_accounts a ON a.id = i.account_id WHERE ${w.join(' AND ')} ORDER BY i.id DESC`, r); }
async function listTransactions(qs) {
  const w = ['1=1']; const r = {}; const { per, p, off } = U.page(qs, 50); if (qs.import_id) { w.push('t.import_id = :i'); r.i = qs.import_id; } if (qs.account_id) { w.push('t.account_id = :a'); r.a = qs.account_id; } if (qs.status) { w.push('t.match_status = :s'); r.s = qs.status; }
  if (qs.q) { w.push("(LOWER(COALESCE(t.reference,'')) LIKE :q OR LOWER(COALESCE(t.description,'')) LIKE :q)"); r.q = `%${String(qs.q).toLowerCase()}%`; }
  const total = Number((await one(`SELECT COUNT(*) n FROM bank_statement_transactions t WHERE ${w.join(' AND ')}`, r)).n); const counts = await q(`SELECT match_status, COUNT(*) n FROM bank_statement_transactions t WHERE ${w.join(' AND ')} GROUP BY match_status`, r);
  return { total, page: p, per_page: per, counts: Object.fromEntries(counts.map((c) => [c.match_status, Number(c.n)])), rows: await q(`SELECT t.* FROM bank_statement_transactions t WHERE ${w.join(' AND ')} ORDER BY t.txn_date, t.id LIMIT ${per} OFFSET ${off}`, r) };
}

/* ── matching ── */
async function candidates(txn, t) {
  const credit = toC(txn.credit) > 0; const amt = credit ? toC(txn.credit) : toC(txn.debit); const acc = await one('SELECT * FROM bank_accounts WHERE id = :i', { i: txn.account_id }, t); const out = [];
  const taken = new Set((await q("SELECT matched_type, matched_id FROM bank_statement_transactions WHERE matched_id IS NOT NULL AND match_status IN ('Matched','Reconciled') AND id <> :i", { i: txn.id }, t)).map((x) => `${x.matched_type}:${x.matched_id}`));
  if (credit) for (const p of await q("SELECT p.*, i.number inv FROM payments p JOIN invoices i ON i.id = p.invoice_id WHERE p.status = 'Success' AND p.deleted_at IS NULL AND (p.bank_account_id = :a OR p.bank_account_id IS NULL) AND COALESCE(p.currency,'XAF') = :c", { a: acc.id, c: acc.currency }, t))
    out.push({ type: 'payment', id: p.id, ref: p.reference || p.number, label: `${p.number} · ${p.inv}`, amount: toC(p.amount) - toC(p.fee), gross: toC(p.amount), date: String(p.paid_on).slice(0, 10), assigned: Number(p.bank_account_id) === Number(acc.id) });
  else for (const p of await q("SELECT * FROM payment_transactions WHERE direction = 'out' AND status = 'Completed' AND (bank_account_id = :a OR bank_account_id IS NULL) AND currency = :c", { a: acc.id, c: acc.currency }, t))
    out.push({ type: 'payment_transaction', id: p.id, ref: p.reference, label: `${p.reference} · ${p.payee_name}`, amount: toC(p.amount), gross: toC(p.amount), date: String(p.paid_on).slice(0, 10), assigned: Number(p.bank_account_id) === Number(acc.id) });
  return out.filter((c) => !taken.has(`${c.type}:${c.id}`)).map((c) => ({ ...c, amount_str: fromC(c.amount), exact: c.amount === amt || c.gross === amt, ref_match: !!(txn.reference && c.ref && (String(txn.reference).toLowerCase().includes(String(c.ref).toLowerCase()) || String(c.ref).toLowerCase().includes(String(txn.reference).toLowerCase()))), days: Math.abs(U.daysBetween(c.date, String(txn.txn_date).slice(0, 10))) }));
}
async function logMatch(txnId, recId, action, type, id, method, amount, remarks, u, t) { await ins('reconciliation_matches', { txn_id: txnId, record_id: recId || null, action, matched_type: type, matched_id: id, method, amount: U.money(amount), remarks: remarks || null, user_id: u ? u.id : null }, t); }
/** Pay-ments recorded without a bank account sit in the control account; once matched to a statement they move to that account's own ledger account. */
async function assignAccount(type, id, acc, u, t) {
  const table = type === 'payment' ? 'payments' : 'payment_transactions'; const row = await one(`SELECT * FROM ${table} WHERE id = :i`, { i: id }, t); if (Number(row.bank_account_id) === Number(acc.id)) return;
  const gl = await one('SELECT code FROM chart_of_accounts WHERE id = :i', { i: acc.gl_account_id }, t); const control = await A.cashAccountFor({ method: row.method }, t); const amount = type === 'payment' ? toC(row.amount) - toC(row.fee) : toC(row.amount);
  if (gl.code !== control && amount > 0) await A.post({ date: today(), memo: `Reconciliation: assign ${row.number || row.reference} to ${acc.provider}`, source_type: `assign_${type}`, source_id: id, event: 'assign', currency: acc.currency, user: u, lines: type === 'payment' ? [{ account: gl.code, debit: fromC(amount) }, { account: control, credit: fromC(amount) }] : [{ account: control, debit: fromC(amount) }, { account: gl.code, credit: fromC(amount) }] }, t);
  await ex(`UPDATE ${table} SET bank_account_id = :a WHERE id = :i`, { a: acc.id, i: id }, t);
}
async function autoMatch(b, u) {
  const w = ['t.match_status IN (\'Unmatched\',\'Partially Matched\')']; const r = {}; if (b.import_id) { w.push('t.import_id = :i'); r.i = b.import_id; } if (b.account_id) { w.push('t.account_id = :a'); r.a = b.account_id; } if (!b.import_id && !b.account_id) fail(422, 'Select an account or statement import.');
  const txns = await q(`SELECT t.* FROM bank_statement_transactions t WHERE ${w.join(' AND ')} ORDER BY t.txn_date, t.id`, r); const res = { matched: 0, partial: 0, unmatched: 0 }; const used = new Set();
  for (const txn of txns) await tx(async (t) => {
    const amt = toC(txn.credit) > 0 ? toC(txn.credit) : toC(txn.debit); const all = (await candidates(txn, t)).filter((c) => !used.has(`${c.type}:${c.id}`)); const exact = all.filter((c) => c.exact);
    let pick = exact.filter((c) => c.ref_match); if (pick.length !== 1) pick = exact.filter((c) => c.days <= 5); const unique = pick.length === 1 ? pick[0] : (exact.length === 1 ? exact[0] : null);
    if (unique && (unique.ref_match || unique.days <= 5)) {
      const acc = await one('SELECT * FROM bank_accounts WHERE id = :i', { i: txn.account_id }, t); await assignAccount(unique.type, unique.id, acc, u, t); used.add(`${unique.type}:${unique.id}`);
      await upd('bank_statement_transactions', txn.id, { match_status: 'Matched', matched_type: unique.type, matched_id: unique.id, notes: `Auto-matched to ${unique.label}` }, t); await logMatch(txn.id, null, 'match', unique.type, unique.id, 'auto', amt, 'automatic match (amount + reference/date)', u, t); res.matched++;
    } else if (exact.length > 1 || all.some((c) => c.ref_match)) { await upd('bank_statement_transactions', txn.id, { match_status: 'Partially Matched', notes: exact.length > 1 ? `${exact.length} possible internal records – choose manually` : 'Reference matches but the amount differs' }, t); res.partial++; }
    else res.unmatched++;
  });
  await audit(u, 'bank_reconciliation', null, 'auto_match', res); return res;
}
async function manualMatch(txnId, b, u) {
  return tx(async (t) => {
    const txn = await one('SELECT * FROM bank_statement_transactions WHERE id = :i', { i: txnId }, t); if (!txn) fail(404, 'Statement transaction not found.'); if (['Matched', 'Reconciled', 'Duplicate'].includes(txn.match_status)) fail(409, `This transaction is ${txn.match_status}.`);
    if (!['payment', 'payment_transaction'].includes(b.matched_type)) fail(422, 'Match against a customer payment or a payment transaction.'); const c = (await candidates(txn, t)).find((x) => x.type === b.matched_type && Number(x.id) === Number(b.matched_id)); if (!c) fail(422, 'That internal record is not available to match (wrong account, currency, direction or already matched).');
    const amt = toC(txn.credit) > 0 ? toC(txn.credit) : toC(txn.debit); const partial = !c.exact; if (partial && !b.remarks) fail(422, 'The amounts differ – enter remarks explaining the difference.', { remarks: 'Required.' });
    const acc = await one('SELECT * FROM bank_accounts WHERE id = :i', { i: txn.account_id }, t); await assignAccount(c.type, c.id, acc, u, t);
    await upd('bank_statement_transactions', txnId, { match_status: partial ? 'Partially Matched' : 'Matched', matched_type: c.type, matched_id: c.id, notes: partial ? `Manual match with difference: ${b.remarks}` : `Manually matched to ${c.label}` }, t); await logMatch(txnId, null, 'match', c.type, c.id, 'manual', amt, b.remarks, u, t); await audit(u, 'bank_reconciliation', txnId, 'manual_match', { to: c.label }, t);
    return one('SELECT * FROM bank_statement_transactions WHERE id = :i', { i: txnId }, t);
  });
}
async function unmatch(txnId, reason, u) {
  if (!reason) fail(422, 'A reason is required.', { reason: 'Required.' });
  return tx(async (t) => { const txn = await one('SELECT * FROM bank_statement_transactions WHERE id = :i', { i: txnId }, t); if (!txn) fail(404, 'Statement transaction not found.'); if (txn.match_status === 'Reconciled') fail(409, 'A reconciled transaction cannot be changed.'); if (!['Matched', 'Partially Matched'].includes(txn.match_status)) fail(409, 'The transaction is not matched.'); if (txn.matched_type === 'journal') fail(409, 'This line was resolved by a journal adjustment; reverse the journal instead.');
    await logMatch(txnId, null, 'unmatch', txn.matched_type, txn.matched_id, 'manual', toC(txn.credit) || toC(txn.debit), reason, u, t); await upd('bank_statement_transactions', txnId, { match_status: 'Unmatched', matched_type: null, matched_id: null, notes: `Unmatched: ${reason}` }, t); return one('SELECT * FROM bank_statement_transactions WHERE id = :i', { i: txnId }, t); });
}
async function setStatus(txnId, status, notes, u) {
  if (!['Under Investigation', 'Unmatched'].includes(status)) fail(422, 'Status must be Under Investigation or Unmatched.'); const txn = await one('SELECT * FROM bank_statement_transactions WHERE id = :i', { i: txnId }); if (!txn) fail(404, 'Statement transaction not found.'); if (!['Unmatched', 'Under Investigation', 'Partially Matched'].includes(txn.match_status)) fail(409, `A ${txn.match_status} transaction cannot be changed.`);
  if (status === 'Under Investigation' && !notes) fail(422, 'Add a note describing the discrepancy.', { notes: 'Required.' }); await upd('bank_statement_transactions', txnId, { match_status: status, notes: notes || txn.notes }); await logMatch(txnId, null, 'status', null, null, 'manual', 0, `${status}: ${notes || ''}`, u); await audit(u, 'bank_reconciliation', txnId, 'status', { status, notes });
  if (status === 'Under Investigation') await notify('reconciliation_discrepancy', 'Reconciliation discrepancy under investigation', `${txn.reference || txn.description || 'Statement line'} ${txn.credit > 0 ? txn.credit : txn.debit}`, {}); return one('SELECT * FROM bank_statement_transactions WHERE id = :i', { i: txnId });
}
const ADJ = { bank_charge: ['6200', 'out'], transaction_fee: ['6210', 'out'], interest_income: ['4950', 'in'] };
/** An item that exists only on the statement (bank charge, fee, interest): record the journal and resolve the line. */
async function recordAdjustment(txnId, b, u) {
  if (!P.can(u, 'approve_recon')) fail(403, 'Only an authorised reconciliation approver can record bank adjustments.'); const spec = ADJ[b.kind]; if (!spec) fail(422, `Adjustment kind must be one of: ${Object.keys(ADJ).join(', ')}.`); if (!b.remarks) fail(422, 'Remarks are required for an adjustment.', { remarks: 'Required.' });
  return tx(async (t) => {
    const txn = await one('SELECT * FROM bank_statement_transactions WHERE id = :i', { i: txnId }, t); if (!txn) fail(404, 'Statement transaction not found.'); if (!OPEN.includes(txn.match_status)) fail(409, `A ${txn.match_status} transaction cannot be adjusted.`);
    const isOut = toC(txn.debit) > 0; if ((spec[1] === 'out') !== isOut) fail(422, spec[1] === 'out' ? 'Bank charges and fees must be statement debits.' : 'Interest income must be a statement credit.');
    const acc = await one('SELECT * FROM bank_accounts WHERE id = :i', { i: txn.account_id }, t); const gl = await one('SELECT code FROM chart_of_accounts WHERE id = :i', { i: acc.gl_account_id }, t); const amt = isOut ? toC(txn.debit) : toC(txn.credit);
    const je = await A.post({ date: String(txn.txn_date).slice(0, 10), memo: `${b.kind.replace(/_/g, ' ')} – ${txn.reference || txn.description || ''}: ${b.remarks}`, source_type: 'bank_adjustment', source_id: txnId, event: b.kind, currency: acc.currency, user: u, allowClosed: false, lines: isOut ? [{ account: spec[0], debit: fromC(amt) }, { account: gl.code, credit: fromC(amt) }] : [{ account: gl.code, debit: fromC(amt) }, { account: spec[0], credit: fromC(amt) }] }, t);
    await upd('bank_statement_transactions', txnId, { match_status: 'Matched', matched_type: 'journal', matched_id: je.id, notes: `Adjustment ${b.kind}: ${b.remarks}` }, t); await logMatch(txnId, null, 'match', 'journal', je.id, 'manual', amt, `${b.kind}: ${b.remarks}`, u, t); await audit(u, 'bank_reconciliation', txnId, 'adjustment', { kind: b.kind, journal: je.number }, t); return { transaction: await one('SELECT * FROM bank_statement_transactions WHERE id = :i', { i: txnId }, t), journal: je.number };
  });
}

/* ── reconciliation records ── */
async function bookBalance(glId, asOf, t) { const r = await one(`SELECT COALESCE(SUM(l.debit),0) d, COALESCE(SUM(l.credit),0) c FROM journal_entry_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE l.account_id = :a AND e.status IN ('posted','reversed') AND e.entry_date <= :d`, { a: glId, d: asOf }, t); return toC(r.d) - toC(r.c); }
async function computeRec(rec, t) {
  const acc = await one('SELECT * FROM bank_accounts WHERE id = :i', { i: rec.account_id }, t); const book = await bookBalance(acc.gl_account_id, String(rec.period_end).slice(0, 10), t); const stmt = toC(rec.statement_closing);
  const matchedP = new Set((await q("SELECT matched_id FROM bank_statement_transactions WHERE account_id = :a AND matched_type = 'payment' AND match_status IN ('Matched','Reconciled','Partially Matched')", { a: acc.id }, t)).map((x) => Number(x.matched_id)));
  const matchedT = new Set((await q("SELECT matched_id FROM bank_statement_transactions WHERE account_id = :a AND matched_type = 'payment_transaction' AND match_status IN ('Matched','Reconciled','Partially Matched')", { a: acc.id }, t)).map((x) => Number(x.matched_id)));
  const inTransit = (await q("SELECT id, amount, fee, number, paid_on FROM payments WHERE bank_account_id = :a AND status = 'Success' AND deleted_at IS NULL AND paid_on <= :d", { a: acc.id, d: String(rec.period_end).slice(0, 10) }, t)).filter((p) => !matchedP.has(Number(p.id)));
  const outstanding = (await q("SELECT id, amount, reference, paid_on FROM payment_transactions WHERE bank_account_id = :a AND direction = 'out' AND status = 'Completed' AND paid_on <= :d", { a: acc.id, d: String(rec.period_end).slice(0, 10) }, t)).filter((p) => !matchedT.has(Number(p.id)));
  const dep = inTransit.reduce((a, p) => a + toC(p.amount) - toC(p.fee), 0); const out = outstanding.reduce((a, p) => a + toC(p.amount), 0); const adjusted = stmt + dep - out; const stmtOpenImp = await one('SELECT opening_balance FROM bank_statement_imports WHERE id = :i', { i: rec.import_id }, t);
  const bookAtOpen = await bookBalance(acc.gl_account_id, require('./util').addDays(String(rec.period_start).slice(0, 10), -1), t);
  return { acc, book, stmt, deposits_in_transit: dep, outstanding_payments: out, adjusted_statement: adjusted, difference: adjusted - book, opening_difference: stmtOpenImp ? toC(stmtOpenImp.opening_balance) - bookAtOpen : 0, in_transit_items: inTransit, outstanding_items: outstanding };
}
async function startReconciliation(b, u) {
  const imp = await one('SELECT * FROM bank_statement_imports WHERE id = :i', { i: need(b.import_id, 'Statement import') }); if (!imp) fail(404, 'Statement import not found.');
  const live = await one("SELECT id FROM reconciliation_records WHERE import_id = :i AND status IN ('In Progress','Reconciled')", { i: imp.id }); if (live) fail(409, 'A reconciliation already exists for this statement.');
  return tx(async (t) => {
    const id = await ins('reconciliation_records', { ref: NEW_KEY(), account_id: imp.account_id, import_id: imp.id, period_start: imp.period_start, period_end: imp.period_end, opening_balance: imp.opening_balance, statement_closing: imp.closing_balance, book_closing: 0, difference: 0, status: 'In Progress', created_by: u.id }, t);
    await upd('reconciliation_records', id, { ref: `REC-${1000 + id}` }, t); await audit(u, 'reconciliation', id, 'started', { import: imp.id }, t); return getReconciliation(id, t);
  });
}
async function getReconciliation(id, t) {
  const rec = await one('SELECT r.*, a.account_name, a.provider, a.currency, a.kind FROM reconciliation_records r JOIN bank_accounts a ON a.id = r.account_id WHERE r.id = :i', { i: id }, t); if (!rec) fail(404, 'Reconciliation not found.');
  const c = rec.status === 'Reconciled' ? null : await computeRec(rec, t); const counts = await q('SELECT match_status, COUNT(*) n FROM bank_statement_transactions WHERE import_id = :i GROUP BY match_status', { i: rec.import_id }, t);
  const live = c ? { book_closing: fromC(c.book), deposits_in_transit: fromC(c.deposits_in_transit), outstanding_payments: fromC(c.outstanding_payments), adjusted_statement: fromC(c.adjusted_statement), difference: fromC(c.difference), opening_difference: fromC(c.opening_difference), in_transit_items: c.in_transit_items, outstanding_items: c.outstanding_items } : {};
  return { ...rec, opening_balance: U.money(rec.opening_balance), statement_closing: U.money(rec.statement_closing), book_closing: c ? fromC(c.book) : U.money(rec.book_closing), difference: c ? fromC(c.difference) : U.money(rec.difference), ...live, counts: Object.fromEntries(counts.map((x) => [x.match_status, Number(x.n)])), history: await q('SELECT m.*, u.name user_name FROM reconciliation_matches m LEFT JOIN users u ON u.id = m.user_id WHERE m.txn_id IN (SELECT id FROM bank_statement_transactions WHERE import_id = :i) ORDER BY m.id DESC LIMIT 200', { i: rec.import_id }, t) };
}
async function listReconciliations(qs) { const w = ['1=1']; const r = {}; if (qs.account_id) { w.push('r.account_id = :a'); r.a = qs.account_id; } if (qs.status) { w.push('r.status = :s'); r.s = qs.status; } return q(`SELECT r.*, a.account_name, a.provider, a.kind, a.currency FROM reconciliation_records r JOIN bank_accounts a ON a.id = r.account_id WHERE ${w.join(' AND ')} ORDER BY r.id DESC`, r); }
async function completeReconciliation(id, b, u) {
  if (!P.can(u, 'approve_recon')) fail(403, 'Only an authorised approver can complete a reconciliation.');
  return tx(async (t) => {
    const rec = await U.lockRow('reconciliation_records', id, t); if (!rec) fail(404, 'Reconciliation not found.'); if (rec.status === 'Reconciled') fail(409, 'This reconciliation is already complete.');
    const open = await q("SELECT id, match_status FROM bank_statement_transactions WHERE import_id = :i AND match_status IN ('Unmatched','Partially Matched','Under Investigation')", { i: rec.import_id }, t);
    if (open.length) { await notify('reconciliation_discrepancy', `Reconciliation ${rec.ref} has ${open.length} unresolved line(s)`, null, { ref: rec.ref }, t); fail(409, `${open.length} statement line(s) are still unmatched, partially matched or under investigation. Match them or record an authorised adjustment first.`, { unresolved: open.length }); }
    const c = await computeRec(rec, t); if (c.difference !== 0 || c.opening_difference !== 0) { await notify('reconciliation_discrepancy', `Reconciliation ${rec.ref} does not balance`, `Difference ${fromC(c.difference)}`, { ref: rec.ref }, t); fail(409, `The reconciliation does not balance: adjusted statement balance ${fromC(c.adjusted_statement)} vs book balance ${fromC(c.book)} (difference ${fromC(c.difference)}; opening difference ${fromC(c.opening_difference)}). Investigate before completing.`, { difference: fromC(c.difference) }); }
    await P.authorize('reconciliation', Math.abs(c.stmt), u, rec.created_by, t);
    await ex("UPDATE bank_statement_transactions SET match_status = 'Reconciled', updated_at = :n WHERE import_id = :i AND match_status = 'Matched'", { i: rec.import_id, n: new Date() }, t);
    await upd('reconciliation_records', id, { status: 'Reconciled', book_closing: fromC(c.book), difference: '0.00', notes: b.notes || rec.notes, completed_by: u.id, completed_at: new Date() }, t); await upd('bank_statement_imports', rec.import_id, { status: 'Reconciled' }, t);
    await audit(u, 'reconciliation', id, 'completed', { book: fromC(c.book), statement: fromC(c.stmt) }, t); await notify('reconciliation_completed', `Reconciliation ${rec.ref} completed`, `Closing balance ${fromC(c.stmt)}`, { ref: rec.ref }, t); return getReconciliation(id, t);
  });
}
async function dashboard() {
  const accounts = await listAccounts({}); const t = await q("SELECT match_status, COUNT(*) n FROM bank_statement_transactions GROUP BY match_status"); const cnt = Object.fromEntries(t.map((x) => [x.match_status, Number(x.n)])); const total = Object.values(cnt).reduce((a, b) => a + b, 0);
  const un = await one("SELECT COALESCE(SUM(debit),0) d, COALESCE(SUM(credit),0) c FROM bank_statement_transactions WHERE match_status IN ('Unmatched','Partially Matched','Under Investigation')");
  return { accounts: accounts.length, counts: cnt, total_transactions: total, reconciled_pct: total ? Math.round(((cnt.Reconciled || 0) + (cnt.Matched || 0)) * 1000 / total) / 10 : 0, unmatched_value: fromC(toC(un.d) + toC(un.c)), by_kind: { bank: fromC(accounts.filter((a) => a.kind === 'bank').reduce((a, x) => a + toC(x.book_balance), 0)), mobile_money: fromC(accounts.filter((a) => a.kind === 'mobile_money').reduce((a, x) => a + toC(x.book_balance), 0)) } };
}
module.exports = { mask, createAccount, listAccounts, setAccountStatus, view, importStatement, listImports, listTransactions, candidates, autoMatch, manualMatch, unmatch, setStatus, recordAdjustment, startReconciliation, getReconciliation, listReconciliations, completeReconciliation, dashboard, bookBalance };
