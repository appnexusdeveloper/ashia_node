'use strict';
/** Revenue recognition, customer invoices, credit/debit notes, customer payments and accounts receivable. */
const U = require('./util');
const A = require('./Accounting');
const P = require('./Perms');
const { fail, toC, fromC, pctC, mulC, q, one, ex, ins, upd, tx, today, addDays, audit, approvalLog, notify, need } = U;

const INVOICE_STATES = ['Draft', 'Pending Approval', 'Approved', 'Issued', 'Partially Paid', 'Paid', 'Overdue', 'Cancelled', 'Void'];
const PRE_ISSUE = ['Draft', 'Pending Approval', 'Approved'];
const RECEIPT_METHODS = ['Bank Transfer', 'Mobile Money', 'Cash', 'Cheque', 'Wire Transfer', 'Orange Money', 'MTN MoMo', 'Card'];
const TERMS = { 'Due on receipt': 0, 'Net 7': 7, 'Net 15': 15, 'Net 30': 30, 'Net 45': 45, 'Net 60': 60 };
/** Draft / pending / approved / cancelled / void invoices are hidden from every other module (customer apps, balances, dashboards) through the existing soft-delete flag; only issued invoices are live. */
const HIDDEN_STATES = ['Draft', 'Pending Approval', 'Approved', 'Cancelled', 'Void'];
const NEW_KEY = () => 'TMP' + Math.random().toString(36).slice(2, 12);

/* ── settings: configurable tax rules ── */
const SETTING_DEFAULTS = { 'tax.default_rate': '19.25', 'tax.international_rate': '0' };
async function setting(key, def) { const r = await one('SELECT value FROM finance_settings WHERE key = :k', { k: key }); return r ? r.value : def; }
async function setSetting(key, value, u) {
  if (!(key in SETTING_DEFAULTS)) fail(422, `Unknown setting. Allowed: ${Object.keys(SETTING_DEFAULTS).join(', ')}.`);
  const n = Number(value); if (!(n >= 0 && n <= 100)) fail(422, 'A tax rate must be between 0 and 100.');
  if (await one('SELECT key FROM finance_settings WHERE key = :k', { k: key })) await ex('UPDATE finance_settings SET value = :v, updated_at = :n WHERE key = :k', { k: key, v: String(n), n: new Date() });
  else await ex('INSERT INTO finance_settings (key, value, created_at, updated_at) VALUES (:k,:v,:n,:n)', { k: key, v: String(n), n: new Date() });
  await audit(u, 'finance_settings', null, 'updated', { key, value: n }); return { key, value: String(n) };
}
async function settings() { const out = { ...SETTING_DEFAULTS }; for (const r of await q('SELECT key, value FROM finance_settings')) out[r.key] = r.value; return out; }
async function taxRateFor({ service_type, category, country, mode, date }) {
  // Master Data tax rules (country + service + effective date) win; the finance settings below remain the fallback when no rule applies.
  try { const t = await require('../services/MasterItems').taxFor({ country: country || 'CM', service: service_type || category, mode, date }); if (t) return t.rate; } catch (e) { /* fall back */ }
  const intl = /international|import|export|\bsea\b|\bair\b/i.test(`${service_type || ''} ${category || ''}`); const k = intl ? 'tax.international_rate' : 'tax.default_rate';
  return Number(await setting(k, SETTING_DEFAULTS[k]));
}

/* ── revenue ── */
function categoryFor(service, cargo, scope) {
  const s = `${service || ''} ${cargo || ''} ${scope || ''}`.toLowerCase();
  if (/warehous/.test(s)) return 'Warehouse Services'; if (/in-?city/.test(s) && /fuel/.test(s)) return 'In-City Fuel Transportation'; if (/fuel/.test(s)) return 'Regional Fuel Transportation';
  if (/commodit/.test(s)) return 'Commodity Transportation'; if (/construct/.test(s)) return 'Construction Material Transportation'; if (/special|hazard|oversize|abnormal/.test(s)) return 'Special Cargo Transportation';
  if (/international|import|export|\bsea\b|\bair\b|ocean|cross-?border/.test(s)) return 'International Freight'; return 'Domestic Freight';
}
const revenueAccount = (cat) => A.REVENUE_CATEGORIES[cat] || A.REVENUE_CATEGORIES.Other;

async function recordRevenue(b, u, outer) {
  await A.init();
  return tx(async (t) => {
    const key = b.source_key || (b.shipment_id ? `shipment:${b.shipment_id}` : b.booking_id ? `booking:${b.booking_id}` : `manual:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`);
    if (await one('SELECT id FROM revenue_records WHERE source_key = :k', { k: key }, t)) fail(409, 'Revenue has already been recorded for this billable service.');
    const category = b.category || 'Other'; if (!A.REVENUE_CATEGORIES[category]) fail(422, `Revenue category must be one of: ${Object.keys(A.REVENUE_CATEGORIES).join(', ')}.`);
    const base = toC(b.base_amount); const add = toC(b.additional_charges); const disc = toC(b.discount); const net = base + add - disc;
    if (base < 0 || add < 0 || disc < 0) fail(422, 'Amounts cannot be negative.'); if (net <= 0) fail(422, 'Net revenue must be greater than zero.');
    const rate = b.tax_rate !== undefined && b.tax_rate !== '' ? Number(b.tax_rate) : await taxRateFor({ service_type: b.service_type, category }); let fixedTax = 0; if (b.tax_rate === undefined || b.tax_rate === '') { try { const mt = await require('../services/MasterItems').taxFor({ country: b.country || 'CM', service: b.service_type || category, date: b.revenue_date }); if (mt && mt.fixed > 0) fixedTax = mt.fixed; } catch (e) { /* percentage path */ } }
    const tax = fixedTax > 0 ? toC(fixedTax) : pctC(net, rate);
    const date = b.revenue_date || today(); const currency = (b.currency || U.BASE()).toUpperCase(); await A.fxRate(currency, t);
    // an invoice already issued for this service recognised the revenue itself: link, never double count
    const inv = b.invoice_id ? await one('SELECT * FROM invoices WHERE id = :i', { i: b.invoice_id }, t) : (b.shipment_id ? await one("SELECT * FROM invoices WHERE shipment_id = :s AND workflow_status NOT IN ('Cancelled','Void') AND deleted_at IS NULL", { s: b.shipment_id }, t) : null);
    const issued = inv && !PRE_ISSUE.includes(inv.workflow_status);
    const id = await ins('revenue_records', { ref: NEW_KEY(), source_key: key, customer_id: b.customer_id || null, booking_id: b.booking_id || null, shipment_id: b.shipment_id || null, order_ref: b.order_ref || null, category, service_type: b.service_type || null,
      branch_id: b.branch_id || null, base_amount: fromC(base), additional_charges: fromC(add), discount: fromC(disc), taxes: fromC(tax), net_revenue: fromC(net), total: fromC(net + tax), currency, revenue_date: date, status: issued ? 'Invoiced' : 'Posted', invoice_id: inv ? inv.id : null, notes: b.notes || null, created_by: u ? u.id : null }, t);
    await upd('revenue_records', id, { ref: 'REV-' + String(100000 + id) }, t);
    if (!issued) {   // recognition event: Dr Unbilled revenue / Cr Revenue
      const je = await A.post({ date, memo: `Revenue recognised – ${category}`, source_type: 'revenue', source_id: id, event: 'recognize', currency, branch_id: b.branch_id, user: u, allowClosed: !u, lines: [{ account: '1300', debit: fromC(net), party_type: 'customer', party_id: b.customer_id }, { account: revenueAccount(category), credit: fromC(net), party_type: 'customer', party_id: b.customer_id }] }, t);
      await upd('revenue_records', id, { journal_entry_id: je.id }, t); if (inv) await upd('invoices', inv.id, { revenue_id: id }, t);
    } else if (!inv.revenue_id) await upd('invoices', inv.id, { revenue_id: id }, t);
    await audit(u, 'revenue', id, 'recorded', { key, net: fromC(net) }, t); return one('SELECT * FROM revenue_records WHERE id = :i', { i: id }, t);
  }, outer);
}
/** Recognise revenue for delivered shipments that have none yet (policy: revenue on confirmed delivery). */
async function generateFromCompleted(u) {
  await A.init(); const created = []; const skipped = [];
  const rows = await q(`SELECT s.id, s.number, s.customer_id, s.service, s.value, s.delivered_at, s.branch_id, b.amount bamount, b.id booking_id, b.number booking_no, b.currency, b.cargo_category, b.service_type bservice, b.transport_mode FROM shipments s LEFT JOIN bookings b ON b.id = s.booking_id
    WHERE s.status = 'Delivered' AND s.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM revenue_records r WHERE r.shipment_id = s.id) ORDER BY s.id`);
  for (const s of rows) {
    const amount = s.bamount !== null && s.bamount !== undefined && toC(s.bamount) > 0 ? s.bamount : s.value; if (toC(amount) <= 0) { skipped.push({ shipment: s.number, reason: 'No billable amount' }); continue; }
    try {
      created.push(await recordRevenue({ shipment_id: s.id, booking_id: s.booking_id, customer_id: s.customer_id, order_ref: s.booking_no || s.number, category: categoryFor(s.service, s.cargo_category, s.transport_mode || s.bservice), service_type: s.bservice || s.service, branch_id: s.branch_id, base_amount: amount, currency: s.currency || 'XAF',
        revenue_date: s.delivered_at ? new Date(s.delivered_at).toISOString().slice(0, 10) : today(), tax_rate: 0, notes: `Recognised on delivery of ${s.number}` }, u));
    } catch (e) { skipped.push({ shipment: s.number, reason: e.message }); }
  }
  return { created: created.length, skipped, records: created.map((r) => r.ref) };
}
async function listRevenue(qs, u) {
  const w = ['1=1']; const r = {}; const { per, p, off } = U.page(qs); const bs = P.branchScopeIds(u);
  if (qs.from) { w.push('r.revenue_date >= :f'); r.f = qs.from; } if (qs.to) { w.push('r.revenue_date <= :t'); r.t = qs.to; } if (qs.customer_id) { w.push('r.customer_id = :c'); r.c = qs.customer_id; } if (qs.category) { w.push('r.category = :cat'); r.cat = qs.category; }
  if (qs.status) { w.push('r.status = :s'); r.s = qs.status; } P.brW(bs, qs, 'r.branch_id', w, r); if (qs.currency) { w.push('r.currency = :cur'); r.cur = qs.currency; }
  if (qs.q) { w.push("(LOWER(r.ref) LIKE :q OR LOWER(COALESCE(c.name,'')) LIKE :q OR LOWER(COALESCE(r.order_ref,'')) LIKE :q)"); r.q = `%${String(qs.q).toLowerCase()}%`; }
  const base = `FROM revenue_records r LEFT JOIN customers c ON c.id = r.customer_id LEFT JOIN branches br ON br.id = r.branch_id WHERE ${w.join(' AND ')}`;
  const sum = await one(`SELECT COUNT(*) n, COALESCE(SUM(r.net_revenue),0) net, COALESCE(SUM(r.taxes),0) tax ${base}`, r);
  return { total: Number(sum.n), page: p, per_page: per, totals: { net_revenue: U.money(sum.net), taxes: U.money(sum.tax) }, rows: await q(`SELECT r.*, r.ref AS number, r.net_revenue AS net_amount, r.taxes AS tax_amount, c.name customer_name, br.name branch_name ${base} ORDER BY r.revenue_date DESC, r.id DESC LIMIT ${per} OFFSET ${off}`, r) };
}
async function getRevenue(id) {
  const r = await one('SELECT r.*, c.name customer_name FROM revenue_records r LEFT JOIN customers c ON c.id = r.customer_id WHERE r.id = :i', { i: id }); if (!r) fail(404, 'Revenue record not found.');
  const history = await q("SELECT * FROM financial_audit_logs WHERE entity = 'revenue' AND entity_id = :i ORDER BY id", { i: id });
  return { ...r, journal: r.journal_entry_id ? await A.entry(r.journal_entry_id) : null, invoice: r.invoice_id ? await one('SELECT id, number, amount, paid, workflow_status FROM invoices WHERE id = :i', { i: r.invoice_id }) : null, history };
}
async function reverseRevenue(id, u, reason) {
  return tx(async (t) => {
    const r = await one('SELECT * FROM revenue_records WHERE id = :i', { i: id }, t); if (!r) fail(404, 'Revenue record not found.'); if (r.status === 'Reversed') fail(409, 'Already reversed.'); if (r.status === 'Invoiced') fail(409, 'Revenue that has been invoiced must be adjusted with a credit note.');
    if (r.journal_entry_id) await A.reverse(r.journal_entry_id, u, { reason }, t); await upd('revenue_records', id, { status: 'Reversed' }, t); await audit(u, 'revenue', id, 'reversed', { reason }, t); return one('SELECT * FROM revenue_records WHERE id = :i', { i: id }, t);
  });
}

/* ── invoices ── */
const outstandingC = (inv, notes) => toC(inv.amount) - toC(inv.paid) - notes.credit + notes.debit;
async function noteTotals(invoiceId, t) {
  const rows = await q("SELECT kind, amount, tax FROM credit_notes WHERE invoice_id = :i AND status = 'Posted'", { i: invoiceId }, t); const o = { credit: 0, debit: 0 };
  for (const n of rows) o[n.kind === 'debit' ? 'debit' : 'credit'] += toC(n.amount) + toC(n.tax); return o;
}
function displayStatus(inv, out) {
  if (inv.workflow_status !== 'Issued') return inv.workflow_status || 'Issued';
  if (out <= 0) return 'Paid'; if (String(inv.due_on).slice(0, 10) < today()) return 'Overdue'; return toC(inv.paid) > 0 ? 'Partially Paid' : 'Issued';
}
async function view(inv, { items = false } = {}, t) {
  const n = await noteTotals(inv.id, t); const out = outstandingC(inv, n); const status = displayStatus(inv, out);
  const base = { ...inv, amount: fromC(toC(inv.amount)), paid: fromC(toC(inv.paid)), credit_notes_total: fromC(n.credit), debit_notes_total: fromC(n.debit), outstanding: fromC(inv.workflow_status === 'Issued' ? Math.max(0, out) : toC(inv.amount)), status, days_overdue: status === 'Overdue' ? Math.max(0, U.daysBetween(String(inv.due_on).slice(0, 10), today())) : 0 };
  if (!items) return base;
  const customer = await one('SELECT id, code, name, email, phone FROM customers WHERE id = :i', { i: inv.customer_id }, t).catch(() => null) || await one('SELECT id, name FROM customers WHERE id = :i', { i: inv.customer_id }, t);
  return { ...base, customer, items: await q('SELECT * FROM invoice_items WHERE invoice_id = :i ORDER BY id', { i: inv.id }, t), credit_notes: await q('SELECT * FROM credit_notes WHERE invoice_id = :i ORDER BY id', { i: inv.id }, t),
    payments: await q('SELECT id, number, amount, fee, method, paid_on, status, reference FROM payments WHERE invoice_id = :i AND deleted_at IS NULL ORDER BY id', { i: inv.id }, t), history: await q("SELECT * FROM financial_approval_records WHERE entity_type = 'invoice' AND entity_id = :i ORDER BY id", { i: inv.id }, t) };
}
function buildTotals(items, extra) {
  let subtotal = 0; let disc = 0; let tax = 0; const out = [];
  for (const [i, it] of items.entries()) {
    if (!it.description || !String(it.description).trim()) fail(422, `Item ${i + 1}: description is required.`);
    const qty = Number(it.quantity === undefined || it.quantity === null ? 1 : it.quantity); if (!(qty > 0)) fail(422, `Item ${i + 1}: quantity must be greater than zero.`);
    const price = toC(it.unit_price); if (price < 0) fail(422, `Item ${i + 1}: unit price cannot be negative.`);
    const gross = mulC(price, qty); const d = toC(it.discount); if (d < 0 || d > gross) fail(422, `Item ${i + 1}: discount must be between 0 and the line amount.`);
    const rate = Number(it.tax_rate || 0); if (rate < 0 || rate > 100) fail(422, `Item ${i + 1}: tax rate must be between 0 and 100.`);
    const taxable = gross - d; const t_ = pctC(taxable, rate); subtotal += gross; disc += d; tax += t_; out.push({ description: String(it.description).trim().slice(0, 255), quantity: qty, unit_price: fromC(price), tax_rate: rate, discount: fromC(d), line_total: fromC(taxable + t_) });
  }
  const add = toC(extra.additional_charges); const idisc = toC(extra.discount); if (add < 0 || idisc < 0) fail(422, 'Additional charges and discount cannot be negative.');
  const grand = subtotal - disc - idisc + add + tax; if (grand <= 0) fail(422, 'The invoice total must be greater than zero.');
  return { subtotal, disc: disc + idisc, tax, add, grand, items: out };
}
async function saveItems(id, items, t) { await ex('DELETE FROM invoice_items WHERE invoice_id = :i', { i: id }, t); for (const it of items) await ins('invoice_items', { invoice_id: id, ...it }, t); }

async function createInvoice(b, u, outer) {
  await A.init();
  if (!Array.isArray(b.items) || !b.items.length) fail(422, 'Add at least one invoice item.', { items: 'Required.' });
  return tx(async (t) => {
    const cust = await one('SELECT * FROM customers WHERE id = :i AND deleted_at IS NULL', { i: need(b.customer_id, 'Customer') }, t); if (!cust) fail(422, 'Customer not found.');
    let ship = null; let booking = null;
    if (b.shipment_id) { ship = await one('SELECT * FROM shipments WHERE id = :i AND deleted_at IS NULL', { i: b.shipment_id }, t); if (!ship) fail(422, 'Shipment not found.'); if (Number(ship.customer_id) !== Number(cust.id)) fail(422, 'The shipment belongs to a different customer.'); b.booking_id = b.booking_id || ship.booking_id; }
    if (b.booking_id) { booking = await one('SELECT * FROM bookings WHERE id = :i', { i: b.booking_id }, t); if (!booking) fail(422, 'Booking not found.'); if (Number(booking.customer_id) !== Number(cust.id)) fail(422, 'The booking belongs to a different customer.'); }
    // one billable service → one live invoice
    if (b.shipment_id) { const d = await one("SELECT number FROM invoices WHERE shipment_id = :s AND workflow_status NOT IN ('Cancelled','Void')", { s: b.shipment_id }, t); if (d) fail(409, `This shipment is already invoiced on ${d.number}. Use a credit/debit note for adjustments.`); }
    if (b.booking_id) { const d = await one("SELECT i.number FROM invoices i LEFT JOIN shipments s ON s.id = i.shipment_id WHERE (i.booking_id = :b OR s.booking_id = :b) AND i.workflow_status NOT IN ('Cancelled','Void')", { b: b.booking_id }, t); if (d) fail(409, `This booking is already invoiced on ${d.number}. Use a credit/debit note for adjustments.`); }
    const tt = buildTotals(b.items.map((it) => ({ ...it })), b); const date = b.invoice_date || today(); if (!U.isDate(date)) fail(422, 'Invoice date is not valid.');
    const terms = b.payment_terms ? (TERMS[b.payment_terms] !== undefined ? b.payment_terms : fail(422, `Payment terms must be one of: ${Object.keys(TERMS).join(', ')}.`)) : 'Net 30';
    const due = b.due_date || addDays(date, TERMS[terms]); if (!U.isDate(due) || due < date) fail(422, 'Due date cannot be before the invoice date.');
    const currency = (b.currency || (booking && booking.currency) || U.BASE()).toUpperCase(); await A.fxRate(currency, t);
    const id = await ins('invoices', { number: NEW_KEY(), customer_id: cust.id, shipment_id: b.shipment_id || null, booking_id: b.booking_id || null, issued_on: date, due_on: due, amount: fromC(tt.grand), paid: 0, deleted_at: new Date(), branch_id: b.branch_id || (ship && ship.branch_id) || (booking && booking.branch_id) || null, currency,
      workflow_status: 'Draft', subtotal: fromC(tt.subtotal), discount_total: fromC(tt.disc), tax_total: fromC(tt.tax), additional_charges: fromC(tt.add), payment_terms: terms, billing_period: b.billing_period || null, notes: b.notes || null, revenue_id: b.revenue_id || null, created_by: u.id,
      service_type: b.service_type || (booking && booking.service_type) || null, pickup_location: b.pickup_location || (ship && ship.origin) || null, delivery_location: b.delivery_location || (ship && ship.destination) || null, is_legacy: 0 }, t);
    await upd('invoices', id, { number: `INV-${date.slice(0, 4)}-${9000 + id}` }, t); await saveItems(id, tt.items, t);
    await approvalLog(u, 'invoice', id, 'created', null, 'Draft', fromC(tt.grand), null, t); await audit(u, 'invoice', id, 'created', { total: fromC(tt.grand) }, t);
    return view(await one('SELECT * FROM invoices WHERE id = :i', { i: id }, t), { items: true }, t);
  }, outer);
}
async function getInvoice(id) { const inv = await one("SELECT * FROM invoices WHERE id = :i AND (deleted_at IS NULL OR workflow_status IN ('Draft','Pending Approval','Approved','Cancelled','Void'))", { i: id }); if (!inv) fail(404, 'Invoice not found.'); return view(inv, { items: true }); }
async function editInvoice(id, b, u) {
  return tx(async (t) => {
    const inv = await U.lockRow('invoices', id, t); if (!inv) fail(404, 'Invoice not found.'); if (inv.workflow_status !== 'Draft') fail(409, 'Only draft invoices can be edited. Issued invoices are changed with credit or debit notes.');
    const items = Array.isArray(b.items) && b.items.length ? b.items : await q('SELECT * FROM invoice_items WHERE invoice_id = :i', { i: id }, t);
    const tt = buildTotals(items.map((x) => ({ ...x })), { additional_charges: b.additional_charges === undefined ? inv.additional_charges : b.additional_charges, discount: 0 });
    const date = b.invoice_date || String(inv.issued_on).slice(0, 10); const terms = b.payment_terms || inv.payment_terms || 'Net 30'; if (TERMS[terms] === undefined) fail(422, 'Unknown payment terms.');
    const due = b.due_date || (b.payment_terms || b.invoice_date ? addDays(date, TERMS[terms]) : String(inv.due_on).slice(0, 10)); if (due < date) fail(422, 'Due date cannot be before the invoice date.');
    await upd('invoices', id, { amount: fromC(tt.grand), subtotal: fromC(tt.subtotal), discount_total: fromC(tt.disc), tax_total: fromC(tt.tax), additional_charges: fromC(tt.add), issued_on: date, due_on: due, payment_terms: terms, notes: b.notes === undefined ? inv.notes : b.notes, billing_period: b.billing_period === undefined ? inv.billing_period : b.billing_period }, t);
    await saveItems(id, tt.items, t); await audit(u, 'invoice', id, 'edited', { total: fromC(tt.grand) }, t); return view(await one('SELECT * FROM invoices WHERE id = :i', { i: id }, t), { items: true }, t);
  });
}
async function submitInvoice(id, u) {
  return tx(async (t) => {
    const inv = await U.lockRow('invoices', id, t); if (!inv) fail(404, 'Invoice not found.'); if (inv.workflow_status !== 'Draft') fail(409, 'Only draft invoices can be submitted for approval.');
    await upd('invoices', id, { workflow_status: 'Pending Approval' }, t); await approvalLog(u, 'invoice', id, 'submitted', 'Draft', 'Pending Approval', inv.amount, null, t); return view(await one('SELECT * FROM invoices WHERE id = :i', { i: id }, t), {}, t);
  });
}
async function approveInvoice(id, u, { remarks, reject } = {}) {
  return tx(async (t) => {
    const inv = await U.lockRow('invoices', id, t); if (!inv) fail(404, 'Invoice not found.'); if (inv.workflow_status !== 'Pending Approval') fail(409, `Invoice is ${inv.workflow_status}; only invoices pending approval can be approved or rejected.`);
    await P.authorize('invoice', toC(inv.amount), u, inv.created_by, t);
    if (reject) { if (!remarks) fail(422, 'Rejection remarks are required.', { remarks: 'Required.' }); await upd('invoices', id, { workflow_status: 'Draft' }, t); await approvalLog(u, 'invoice', id, 'rejected', 'Pending Approval', 'Draft', inv.amount, remarks, t); }
    else { await upd('invoices', id, { workflow_status: 'Approved', approved_by: u.id, approved_at: new Date() }, t); await approvalLog(u, 'invoice', id, 'approved', 'Pending Approval', 'Approved', inv.amount, remarks, t); }
    return view(await one('SELECT * FROM invoices WHERE id = :i', { i: id }, t), {}, t);
  });
}
/** Issue: the invoice becomes a receivable (Dr AR / Cr unbilled-or-revenue / Cr tax payable). */
async function postInvoiceIssue(inv, u, t) {
  const legacy = toC(inv.subtotal) === 0 && toC(inv.tax_total) === 0; const netC = legacy ? toC(inv.amount) : toC(inv.subtotal) + toC(inv.additional_charges) - toC(inv.discount_total); const tax = legacy ? 0 : toC(inv.tax_total);
  if (netC + tax !== toC(inv.amount)) fail(422, 'Invoice components do not add up to the invoice total.');
  let cat; let rev = inv.revenue_id ? await one('SELECT * FROM revenue_records WHERE id = :i', { i: inv.revenue_id }, t) : null;
  if (!rev && inv.shipment_id) { rev = await one("SELECT * FROM revenue_records WHERE shipment_id = :s AND status = 'Posted' AND journal_entry_id IS NOT NULL", { s: inv.shipment_id }, t); if (rev) await upd('invoices', inv.id, { revenue_id: rev.id }, t); }
  if (rev) cat = rev.category; else if (inv.shipment_id) { const s = await one('SELECT s.service, b.cargo_category, b.transport_mode FROM shipments s LEFT JOIN bookings b ON b.id = s.booking_id WHERE s.id = :i', { i: inv.shipment_id }, t); cat = s ? categoryFor(s.service, s.cargo_category, s.transport_mode) : 'Domestic Freight'; } else cat = categoryFor(inv.service_type, '', '');
  const unbilled = rev && rev.journal_entry_id && rev.status === 'Posted' ? Math.min(toC(rev.net_revenue), netC) : 0;
  const lines = [{ account: '1100', debit: fromC(toC(inv.amount)), party_type: 'customer', party_id: inv.customer_id, memo: inv.number }];
  if (unbilled) lines.push({ account: '1300', credit: fromC(unbilled), party_type: 'customer', party_id: inv.customer_id }); if (netC - unbilled > 0) lines.push({ account: revenueAccount(cat), credit: fromC(netC - unbilled), party_type: 'customer', party_id: inv.customer_id });
  if (tax > 0) lines.push({ account: '2100', credit: fromC(tax), memo: 'Output tax' });
  const je = await A.post({ date: String(inv.issued_on).slice(0, 10), memo: `Invoice ${inv.number}`, source_type: 'invoice', source_id: inv.id, event: 'issue', currency: inv.currency || U.BASE(), branch_id: inv.branch_id, user: u, lines, allowClosed: !!inv.is_legacy || !u }, t);
  if (rev && unbilled) await upd('revenue_records', rev.id, { status: 'Invoiced', invoice_id: inv.id }, t); return je;
}
async function issueInvoice(id, u) {
  return tx(async (t) => {
    const inv = await U.lockRow('invoices', id, t); if (!inv) fail(404, 'Invoice not found.'); if (inv.workflow_status !== 'Approved') fail(409, `Invoice is ${inv.workflow_status}; only approved invoices can be issued.`);
    const je = await postInvoiceIssue(inv, u, t); await upd('invoices', id, { workflow_status: 'Issued', issued_at: new Date(), deleted_at: null }, t);
    await approvalLog(u, 'invoice', id, 'issued', 'Approved', 'Issued', inv.amount, je.number, t); await audit(u, 'invoice', id, 'issued', { journal: je.number }, t);
    await notify('invoice_created', `Invoice ${inv.number} issued`, `${U.money(inv.amount)} ${inv.currency} due ${String(inv.due_on).slice(0, 10)}`, { audience: 'customer', recipient_id: inv.customer_id, ref: inv.number, customer_id: inv.customer_id }, t);
    return view(await one('SELECT * FROM invoices WHERE id = :i', { i: id }, t), { items: true }, t);
  });
}
async function sendInvoice(id, u) {
  const inv = await getInvoice(id); if (!['Issued', 'Partially Paid', 'Paid', 'Overdue'].includes(inv.status)) fail(409, 'Only issued invoices can be sent to the customer.');
  await upd('invoices', id, { sent_at: new Date() }); await audit(u, 'invoice', id, 'sent', {});
  await notify('invoice_sent', `Invoice ${inv.number}`, `Your invoice for ${inv.amount} ${inv.currency} is ready.`, { audience: 'customer', recipient_id: inv.customer_id, ref: inv.number, customer_id: inv.customer_id }); return { sent: true, number: inv.number };
}
async function cancelInvoice(id, u, reason) {
  if (!reason || !String(reason).trim()) fail(422, 'A cancellation reason is required.', { reason: 'Required.' });
  return tx(async (t) => {
    const inv = await U.lockRow('invoices', id, t); if (!inv) fail(404, 'Invoice not found.'); if (['Cancelled', 'Void'].includes(inv.workflow_status)) fail(409, `Invoice is already ${inv.workflow_status}.`);
    await P.authorize('invoice', toC(inv.amount), u, inv.created_by, t); const note = `${reason}${inv.shipment_id ? ` (was linked to shipment ${inv.shipment_id})` : ''}`; let to = 'Cancelled';
    if (PRE_ISSUE.includes(inv.workflow_status)) await upd('invoices', id, { workflow_status: 'Cancelled', cancel_reason: note, shipment_id: null, deleted_at: inv.deleted_at || new Date() }, t);
    else {
      to = 'Void'; if (toC(inv.paid) > 0) fail(409, 'This invoice has payments. Issue a credit note (and refund the customer) instead of voiding it.');
      const n = await noteTotals(id, t); if (n.credit || n.debit) fail(409, 'This invoice has credit/debit notes; it cannot be voided.');
      const je = await one('SELECT id FROM journal_entries WHERE posting_key = :k', { k: `invoice:${id}:issue` }, t); if (je) await A.reverse(je.id, u, { reason: `Void ${inv.number}: ${reason}` }, t);
      await upd('invoices', id, { workflow_status: 'Void', cancel_reason: note, shipment_id: null, deleted_at: new Date() }, t);
      if (inv.revenue_id) { const rev = await one('SELECT * FROM revenue_records WHERE id = :i', { i: inv.revenue_id }, t); if (rev && rev.status === 'Invoiced' && rev.journal_entry_id) await upd('revenue_records', rev.id, { status: 'Reversed', invoice_id: null }, t); }
    }
    await approvalLog(u, 'invoice', id, to.toLowerCase(), inv.workflow_status, to, inv.amount, reason, t); await audit(u, 'invoice', id, to.toLowerCase(), { reason }, t); return view(await one('SELECT * FROM invoices WHERE id = :i', { i: id }, t), {}, t);
  });
}
async function listInvoices(qs, u, forCustomer) {
  const w = ["(i.deleted_at IS NULL OR i.workflow_status IN ('Draft','Pending Approval','Approved','Cancelled','Void'))"]; const r = {}; const { per, p, off } = U.page(qs); const bs = P.branchScopeIds(u);
  if (forCustomer) { w.push('i.customer_id = :cust'); r.cust = forCustomer; w.push("i.workflow_status NOT IN ('Draft','Pending Approval','Approved','Cancelled')"); }
  if (qs.customer_id) { w.push('i.customer_id = :c'); r.c = qs.customer_id; } if (qs.from) { w.push('i.issued_on >= :f'); r.f = qs.from; } if (qs.to) { w.push('i.issued_on <= :t'); r.t = qs.to; } P.brW(bs, qs, 'i.branch_id', w, r);
  if (qs.currency) { w.push('i.currency = :cur'); r.cur = qs.currency; } if (qs.q) { w.push("(LOWER(i.number) LIKE :q OR LOWER(COALESCE(c.name,'')) LIKE :q)"); r.q = `%${String(qs.q).toLowerCase()}%`; }
  const all = await q(`SELECT i.*, c.name customer_name FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id WHERE ${w.join(' AND ')} ORDER BY i.id DESC`, r);
  const notes = {}; for (const n of await q("SELECT invoice_id, kind, amount, tax FROM credit_notes WHERE status = 'Posted'")) { const o = notes[n.invoice_id] || (notes[n.invoice_id] = { credit: 0, debit: 0 }); o[n.kind === 'debit' ? 'debit' : 'credit'] += toC(n.amount) + toC(n.tax); }
  let rows = all.map((inv) => { const out = outstandingC(inv, notes[inv.id] || { credit: 0, debit: 0 }); const status = displayStatus(inv, out);
    return { ...inv, amount: fromC(toC(inv.amount)), paid: fromC(toC(inv.paid)), outstanding: fromC(inv.workflow_status === 'Issued' ? Math.max(0, out) : toC(inv.amount)), status, days_overdue: status === 'Overdue' ? Math.max(0, U.daysBetween(String(inv.due_on).slice(0, 10), today())) : 0 }; });
  if (qs.status) rows = rows.filter((x) => x.status === qs.status || (qs.status === 'Unpaid' && ['Issued', 'Overdue', 'Partially Paid'].includes(x.status)));
  const OPEN = ['Issued', 'Overdue', 'Partially Paid']; const LIVE = ['Issued', 'Overdue', 'Partially Paid', 'Paid'];
  const totals = { invoiced: fromC(rows.reduce((a, x) => a + (LIVE.includes(x.status) ? toC(x.amount) : 0), 0)), outstanding: fromC(rows.reduce((a, x) => a + (OPEN.includes(x.status) ? toC(x.outstanding) : 0), 0)), overdue: fromC(rows.reduce((a, x) => a + (x.status === 'Overdue' ? toC(x.outstanding) : 0), 0)) };
  return { total: rows.length, page: p, per_page: per, totals, rows: rows.slice(off, off + per) };
}

/* ── credit / debit notes ── */
async function createNote(invoiceId, b, u) {
  const kind = b.kind === 'debit' ? 'debit' : 'credit';
  return tx(async (t) => {
    const inv = await one('SELECT * FROM invoices WHERE id = :i AND deleted_at IS NULL', { i: invoiceId }, t); if (!inv) fail(404, 'Invoice not found.'); if (inv.workflow_status !== 'Issued') fail(409, 'Credit and debit notes apply to issued invoices only.');
    const amount = toC(b.amount); if (amount <= 0) fail(422, 'Amount must be greater than zero.', { amount: 'Required.' }); if (!b.reason || !String(b.reason).trim()) fail(422, 'A reason is required.', { reason: 'Required.' });
    const net = toC(inv.subtotal) + toC(inv.additional_charges) - toC(inv.discount_total); const rate = b.tax_rate !== undefined && b.tax_rate !== '' ? Number(b.tax_rate) : (net > 0 ? (toC(inv.tax_total) * 100) / net : 0); const tax = pctC(amount, rate);
    if (kind === 'credit') {
      const out = outstandingC(inv, await noteTotals(invoiceId, t)); const pend = (await q("SELECT amount, tax FROM credit_notes WHERE invoice_id = :i AND kind = 'credit' AND status = 'Pending Approval'", { i: invoiceId }, t)).reduce((a, n) => a + toC(n.amount) + toC(n.tax), 0);
      if (amount + tax + pend > out) fail(422, `A credit note cannot exceed the outstanding balance (${fromC(Math.max(0, out - pend))}). Amounts already paid are refunded to the customer separately.`);
    }
    const id = await ins('credit_notes', { number: NEW_KEY(), kind, invoice_id: invoiceId, customer_id: inv.customer_id, amount: fromC(amount), tax: fromC(tax), reason: String(b.reason).slice(0, 255), status: 'Pending Approval', currency: inv.currency || 'XAF', created_by: u.id }, t);
    await upd('credit_notes', id, { number: `${kind === 'debit' ? 'DN' : 'CN'}-${10000 + id}` }, t); await approvalLog(u, 'credit_note', id, 'created', null, 'Pending Approval', fromC(amount + tax), b.reason, t); await audit(u, 'credit_note', id, 'created', { kind, invoice: inv.number }, t);
    return one('SELECT * FROM credit_notes WHERE id = :i', { i: id }, t);
  });
}
async function approveNote(id, u, { reject, remarks } = {}) {
  return tx(async (t) => {
    const n = await one('SELECT * FROM credit_notes WHERE id = :i', { i: id }, t); if (!n) fail(404, 'Note not found.'); if (n.status !== 'Pending Approval') fail(409, `Note is ${n.status}.`);
    await P.authorize('credit_note', toC(n.amount) + toC(n.tax), u, n.created_by, t);
    if (reject) { if (!remarks) fail(422, 'Rejection remarks are required.'); await upd('credit_notes', id, { status: 'Rejected', approved_by: u.id }, t); await approvalLog(u, 'credit_note', id, 'rejected', n.status, 'Rejected', null, remarks, t); return one('SELECT * FROM credit_notes WHERE id = :i', { i: id }, t); }
    const inv = await one('SELECT * FROM invoices WHERE id = :i', { i: n.invoice_id }, t); const amt = toC(n.amount); const tax = toC(n.tax);
    if (n.kind === 'credit' && amt + tax > outstandingC(inv, await noteTotals(inv.id, t))) fail(422, 'The credit note now exceeds the outstanding balance.');
    const lines = n.kind === 'credit' ? [{ account: '4800', debit: fromC(amt) }, ...(tax ? [{ account: '2100', debit: fromC(tax) }] : []), { account: '1100', credit: fromC(amt + tax), party_type: 'customer', party_id: n.customer_id }]
      : [{ account: '1100', debit: fromC(amt + tax), party_type: 'customer', party_id: n.customer_id }, { account: '4200', credit: fromC(amt) }, ...(tax ? [{ account: '2100', credit: fromC(tax) }] : [])];
    const je = await A.post({ date: today(), memo: `${n.kind === 'debit' ? 'Debit' : 'Credit'} note ${n.number} on ${inv.number}`, source_type: 'credit_note', source_id: id, event: 'post', currency: n.currency, branch_id: inv.branch_id, user: u, lines }, t);
    await upd('credit_notes', id, { status: 'Posted', approved_by: u.id, posted_at: new Date() }, t); await approvalLog(u, 'credit_note', id, 'posted', n.status, 'Posted', fromC(amt + tax), je.number, t); await audit(u, 'credit_note', id, 'posted', { journal: je.number }, t);
    return one('SELECT * FROM credit_notes WHERE id = :i', { i: id }, t);
  });
}

/* ── customer payments ── */
async function syncBooking(invoiceId, t) { try { const M = require('../models'); const inv = await M.Invoice.findByPk(invoiceId, { transaction: t }); if (inv) await require('../services/Billing').recalc(inv, t); } catch (e) { /* the booking link is optional */ } }
async function postReceipt(p, u, t) {
  const lines = [{ account: p.cash, debit: fromC(p.amount - p.fee), memo: p.number }, { account: '1100', credit: fromC(p.amount), party_type: 'customer', party_id: p.invoice.customer_id, memo: p.invoice.number }];
  if (p.fee > 0) lines.splice(1, 0, { account: '6210', debit: fromC(p.fee), memo: 'Payment gateway fee' });
  return A.post({ date: p.date, memo: `Receipt ${p.number} for ${p.invoice.number}`, source_type: 'payment', source_id: p.id, event: 'receipt', currency: p.currency, branch_id: p.invoice.branch_id, user: u, lines, allowClosed: !u }, t);
}
async function recordPayment(invoiceId, b, u, outer) {
  await A.init();
  const res = await recordPaymentTx(invoiceId, b, u, outer);
  // 178: a back-office confirmed payment (e.g. a bank transfer) must also move a smart-alert offer to PAID / CONFIRMED. Skipped inside an outer transaction (not yet committed); idempotent on the payment number.
  if (!outer && res && !res.duplicate) { try { const inv = await one('SELECT booking_id FROM invoices WHERE id = :i', { i: invoiceId }); if (inv && inv.booking_id) await require('../services/SmartAlert').recordVerifiedPayment(inv.booking_id, res.number, res.amount); } catch (e) { /* no accepted smart-alert offer: nothing to update */ } }
  return res;
}
async function recordPaymentTx(invoiceId, b, u, outer) {
  return tx(async (t) => {
    const idem = b.idempotency_key ? String(b.idempotency_key).slice(0, 80) : null;
    if (idem) { const dup = await one('SELECT * FROM payments WHERE idempotency_key = :k', { k: idem }, t); if (dup) { if (Number(dup.invoice_id) !== Number(invoiceId)) fail(409, 'This idempotency key was used for a different invoice.'); return { ...dup, duplicate: true }; } }
    const inv = await U.lockRow('invoices', invoiceId, t); if (!inv) fail(404, 'Invoice not found.'); if (inv.workflow_status !== 'Issued') fail(409, `Payments can only be recorded against issued invoices (this one is ${inv.workflow_status}).`);
    const amount = toC(b.amount); if (amount <= 0) fail(422, 'Payment amount must be greater than zero.', { amount: 'Required.' }); const fee = toC(b.fee || 0); if (fee < 0 || fee >= amount) fail(422, 'Fee must be zero or more and less than the payment amount.');
    const out = outstandingC(inv, await noteTotals(invoiceId, t)); if (amount > out) fail(422, `Payment exceeds the outstanding balance (${fromC(out)} ${inv.currency || ''}).`, { amount: 'Exceeds balance.' });
    const ref = b.reference ? String(b.reference).trim().slice(0, 60) : null; if (ref && await one('SELECT id FROM payments WHERE reference = :r AND deleted_at IS NULL', { r: ref }, t)) fail(409, 'This payment reference has already been recorded.', { reference: 'Duplicate reference.' });
    const method = b.method || 'Bank Transfer'; if (!RECEIPT_METHODS.includes(method)) fail(422, `Payment method must be one of: ${RECEIPT_METHODS.join(', ')}.`, { method: 'Invalid method.' }); const date = b.paid_on || today(); if (!U.isDate(date) || date > today()) fail(422, 'Payment date must be a valid date that is not in the future.');
    const cash = await A.cashAccountFor({ method, bank_account_id: b.bank_account_id, currency: inv.currency || U.BASE() }, t);
    const m = await one('SELECT COALESCE(MAX(id),0) m FROM payments', {}, t); const number = 'TXN-' + (48900 + Number(m.m) + 1);
    const pid = await ins('payments', { number, invoice_id: invoiceId, customer_id: inv.customer_id, method, amount: fromC(amount), fee: fromC(fee), paid_on: date, status: 'Success', branch_id: inv.branch_id, currency: inv.currency || 'XAF', reference: ref, idempotency_key: idem, bank_account_id: b.bank_account_id || null, received_by: u ? u.id : null, notes: b.notes || null }, t);
    const sum = (await one("SELECT COALESCE(SUM(amount),0) s FROM payments WHERE invoice_id = :i AND status = 'Success' AND deleted_at IS NULL", { i: invoiceId }, t)).s; await ex('UPDATE invoices SET paid = :p, updated_at = :n WHERE id = :i', { p: U.money(sum), n: new Date(), i: invoiceId }, t);
    await postReceipt({ id: pid, number, invoice: inv, amount, fee, date, cash, currency: inv.currency || U.BASE() }, u, t);
    setImmediate(() => { try { require('../services/CrossBorderFlow').onPayment(pid).catch((e) => console.error('[xb] payment fx:', e.message)); } catch (e) { /* cross-border optional */ } });   // cross-border: record the FX difference vs the quote
    await syncBooking(invoiceId, t); await audit(u, 'payment', pid, 'recorded', { invoice: inv.number, amount: fromC(amount) }, t);
    const left = out - amount; await notify('payment_received', `Payment received ${number}`, `${fromC(amount)} ${inv.currency || ''} for ${inv.number}${left > 0 ? `; ${fromC(left)} outstanding` : '; fully paid'}`, { audience: 'customer', recipient_id: inv.customer_id, ref: number, customer_id: inv.customer_id }, t);
    return { ...(await one('SELECT * FROM payments WHERE id = :i', { i: pid }, t)), invoice_outstanding: fromC(left), duplicate: false };
  }, outer);
}
async function reversePayment(paymentId, u, reason) {
  if (!reason) fail(422, 'A reason is required.', { reason: 'Required.' });
  return tx(async (t) => {
    const p = await one('SELECT * FROM payments WHERE id = :i', { i: paymentId }, t); if (!p) fail(404, 'Payment not found.'); if (p.status !== 'Success') fail(409, 'Only successful payments can be reversed.');
    await P.authorize('journal_reversal', toC(p.amount), u, p.received_by, t); const je = await one('SELECT id FROM journal_entries WHERE posting_key = :k', { k: `payment:${paymentId}:receipt` }, t); if (je) await A.reverse(je.id, u, { reason }, t);
    await ex("UPDATE payments SET status = 'Failed', reversed_at = :n, notes = :r, updated_at = :n WHERE id = :i", { i: paymentId, n: new Date(), r: `Reversed: ${reason}`.slice(0, 255) }, t);
    const sum = (await one("SELECT COALESCE(SUM(amount),0) s FROM payments WHERE invoice_id = :i AND status = 'Success' AND deleted_at IS NULL", { i: p.invoice_id }, t)).s; await ex('UPDATE invoices SET paid = :p, updated_at = :n WHERE id = :i', { p: U.money(sum), n: new Date(), i: p.invoice_id }, t);
    await syncBooking(p.invoice_id, t); await audit(u, 'payment', paymentId, 'reversed', { reason }, t); await notify('payment_failed', `Payment ${p.number} reversed`, reason, { audience: 'customer', recipient_id: p.customer_id, customer_id: p.customer_id }, t); return one('SELECT * FROM payments WHERE id = :i', { i: paymentId }, t);
  });
}

/* ── accounts receivable ── */
const BUCKETS = ['Current', '1–30 Days', '31–60 Days', '61–90 Days', 'Above 90 Days'];
const bucketOf = (days) => (days <= 0 ? 0 : days <= 30 ? 1 : days <= 60 ? 2 : days <= 90 ? 3 : 4);
async function receivables(qs, u) {
  const r = await listInvoices({ ...qs, per_page: 100000, page: 1, status: undefined }, u); const asOf = qs.as_of || today();
  let rows = r.rows.filter((x) => x.workflow_status === 'Issued' && toC(x.outstanding) > 0).map((x) => { const days = Math.max(0, U.daysBetween(String(x.due_on).slice(0, 10), asOf));
    return { ar_id: `AR-${x.id}`, invoice_id: x.id, customer_id: x.customer_id, customer_name: x.customer_name, invoice_number: x.number, invoice_date: String(x.issued_on).slice(0, 10), due_date: String(x.due_on).slice(0, 10), invoice_amount: x.amount, amount_paid: x.paid, outstanding: x.outstanding, days_overdue: days, bucket: BUCKETS[bucketOf(days)], currency: x.currency || 'XAF', collection_status: days > 0 ? (toC(x.paid) > 0 ? 'Partially Paid – Overdue' : 'Overdue') : (toC(x.paid) > 0 ? 'Partially Paid' : 'Current') }; });
  if (qs.bucket) rows = rows.filter((x) => x.bucket === qs.bucket);
  const rm = Object.fromEntries((await q('SELECT invoice_id, COUNT(*) n FROM ar_reminders GROUP BY invoice_id')).map((x) => [x.invoice_id, Number(x.n)])); rows = rows.map((x) => ({ ...x, reminders: rm[x.invoice_id] || 0 }));
  const { per, p, off } = U.page(qs); return { total: rows.length, page: p, per_page: per, totals: { outstanding: fromC(rows.reduce((a, x) => a + toC(x.outstanding), 0)) }, rows: rows.slice(off, off + per) };
}
async function arAging(qs, u) {
  const all = (await receivables({ ...qs, per_page: 100000 }, u)).rows; const buckets = BUCKETS.map((b) => ({ bucket: b, count: 0, amount_c: 0 })); const byCust = {};
  for (const x of all) { const b = buckets[BUCKETS.indexOf(x.bucket)]; b.count++; b.amount_c += toC(x.outstanding); const c = byCust[x.customer_id] || (byCust[x.customer_id] = { customer_id: x.customer_id, customer_name: x.customer_name, total_c: 0, buckets: BUCKETS.map(() => 0) }); c.total_c += toC(x.outstanding); c.buckets[BUCKETS.indexOf(x.bucket)] += toC(x.outstanding); }
  return { as_of: qs.as_of || today(), buckets: buckets.map((b) => ({ bucket: b.bucket, count: b.count, amount: fromC(b.amount_c) })), total: fromC(buckets.reduce((a, b) => a + b.amount_c, 0)), customers: Object.values(byCust).map((c) => ({ customer_id: c.customer_id, customer_name: c.customer_name, total: fromC(c.total_c), buckets: c.buckets.map(fromC) })) };
}
async function customerStatement(customerId, qs) {
  const c = await one('SELECT id, name, email, phone FROM customers WHERE id = :i', { i: customerId }); if (!c) fail(404, 'Customer not found.'); const from = qs.from || '1900-01-01'; const to = qs.to || '2999-12-31'; const ev = [];
  for (const i of await q("SELECT * FROM invoices WHERE customer_id = :c AND deleted_at IS NULL AND workflow_status = 'Issued'", { c: customerId })) ev.push({ date: String(i.issued_on).slice(0, 10), type: 'Invoice', ref: i.number, debit: toC(i.amount), credit: 0, id: i.id });
  for (const p of await q("SELECT p.*, i.number inv FROM payments p JOIN invoices i ON i.id = p.invoice_id WHERE p.customer_id = :c AND p.status = 'Success' AND p.deleted_at IS NULL", { c: customerId })) ev.push({ date: String(p.paid_on).slice(0, 10), type: 'Payment', ref: `${p.number} (${p.inv})`, debit: 0, credit: toC(p.amount), id: p.id });
  for (const n of await q("SELECT n.*, i.number inv FROM credit_notes n JOIN invoices i ON i.id = n.invoice_id WHERE n.customer_id = :c AND n.status = 'Posted'", { c: customerId })) ev.push({ date: String(n.posted_at || n.created_at).slice(0, 10), type: n.kind === 'debit' ? 'Debit note' : 'Credit note', ref: `${n.number} (${n.inv})`, debit: n.kind === 'debit' ? toC(n.amount) + toC(n.tax) : 0, credit: n.kind === 'credit' ? toC(n.amount) + toC(n.tax) : 0, id: n.id });
  ev.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)); let run = 0; let opening = 0; const rows = [];
  for (const e of ev) { run += e.debit - e.credit; if (e.date < from) { opening = run; continue; } if (e.date > to) continue; rows.push({ ...e, debit: fromC(e.debit), credit: fromC(e.credit), balance: fromC(run) }); }
  return { customer: c, from, to, opening_balance: fromC(opening), closing_balance: fromC(run), rows };
}
async function remind(invoiceId, u, note) {
  const inv = await getInvoice(invoiceId); if (!['Overdue', 'Issued', 'Partially Paid'].includes(inv.status) || toC(inv.outstanding) <= 0) fail(409, 'This invoice has no outstanding balance to remind about.');
  await ins('ar_reminders', { invoice_id: invoiceId, customer_id: inv.customer_id, channel: 'in_app', note: note || null, sent_by: u.id });
  await notify(inv.status === 'Overdue' ? 'invoice_overdue' : 'invoice_due', `Payment reminder: ${inv.number}`, `${inv.outstanding} ${inv.currency} outstanding, due ${String(inv.due_on).slice(0, 10)}`, { audience: 'customer', recipient_id: inv.customer_id, ref: inv.number, customer_id: inv.customer_id }); await audit(u, 'invoice', invoiceId, 'reminder', { note }); return { reminded: true };
}
/** Sweep: due-soon / overdue notices, once per invoice per type. */
async function dueNotices() {
  const rows = await q("SELECT i.* FROM invoices i WHERE i.workflow_status = 'Issued' AND i.deleted_at IS NULL"); let n = 0; const soon = addDays(today(), 3);
  for (const i of rows) {
    if (toC(i.paid) >= toC(i.amount)) continue; const d = String(i.due_on).slice(0, 10); const type = d < today() ? 'invoice_overdue' : d <= soon ? 'invoice_due' : null; if (!type) continue;
    if (await one('SELECT id FROM finance_notifications WHERE type = :t AND ref = :r', { t: type, r: i.number })) continue;
    await notify(type, type === 'invoice_overdue' ? `Invoice ${i.number} is overdue` : `Invoice ${i.number} is due soon`, `${U.money(i.amount)} ${i.currency || ''} due ${d}`, { audience: 'customer', recipient_id: i.customer_id, ref: i.number, customer_id: i.customer_id }); n++;
  }
  return { notices: n };
}

module.exports = { INVOICE_STATES, HIDDEN_STATES, TERMS, setting, setSetting, settings, taxRateFor, categoryFor, revenueAccount, recordRevenue, generateFromCompleted, listRevenue, getRevenue, reverseRevenue, view, createInvoice, getInvoice, editInvoice, submitInvoice, approveInvoice, issueInvoice, sendInvoice, cancelInvoice, listInvoices,
  createNote, approveNote, recordPayment, postReceipt, postInvoiceIssue, reversePayment, receivables, arAging, customerStatement, remind, dueNotices, noteTotals, outstandingC, displayStatus, BUCKETS, bucketOf };
