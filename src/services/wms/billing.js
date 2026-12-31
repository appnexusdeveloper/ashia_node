'use strict';
/** Warehouse billing: configurable pricing rules → charges from real stock movements → invoice in the core finance tables. */
const C = require('./core');
const { q, one, val, run, tx, insert, update, ts, today, bad, conflict, notFound, audit } = C;

const BASES = ['pallet_day', 'pallet_month', 'sqm_day', 'sqm_month', 'container_day', 'unit_day', 'unit_month', 'ton_day', 'ton_month', 'per_receipt', 'per_dispatch', 'per_unit_in', 'per_unit_out', 'flat'];
const TYPES = ['storage', 'handling', 'loading', 'unloading', 'receiving', 'dispatch', 'service'];
C.hooks.wms_pricing = { before(data) {
  if (data.basis && !BASES.includes(data.basis)) throw bad('Unknown basis. Use: ' + BASES.join(', '), { basis: 'Invalid.' });
  if (data.charge_type && !TYPES.includes(data.charge_type)) throw bad('Unknown charge type. Use: ' + TYPES.join(', '), { charge_type: 'Invalid.' });
  for (const k of ['tax_pct', 'discount_pct']) if (data[k] != null && (data[k] < 0 || data[k] > 100)) throw bad('Must be 0–100.', { [k]: 'Invalid.' });
  return data; } };

const D = 864e5; const day = (s) => new Date(s + 'T00:00:00Z');
const daysBetween = (a, b) => Math.round((day(b) - day(a)) / D) + 1;

/** Daily on-hand balance (units and tons) for a customer in a warehouse, rebuilt from the movement ledger. */
async function dailyBalances(customer_id, warehouse_id, start, end, freeDays = 0) {
  const where = 'm.deleted_at IS NULL AND m.type IN (\'receipt\',\'dispatch\',\'adjust\') AND m.customer_id = :c' + (warehouse_id ? ' AND m.warehouse_id = :w' : '');
  const r = { c: customer_id, w: warehouse_id };
  const before = await one(`SELECT COALESCE(SUM(m.quantity),0) u, COALESCE(SUM(m.quantity * COALESCE(p.weight,0)),0) kg FROM wms_movements m LEFT JOIN wms_products p ON p.id=m.product_id WHERE ${where} AND m.created_at < :s`, { ...r, s: start + ' 00:00:00' });
  const mv = await q(`SELECT SUBSTR(CAST(m.created_at AS CHAR(30)),1,10) d, SUM(m.quantity) u, SUM(m.quantity * COALESCE(p.weight,0)) kg FROM wms_movements m LEFT JOIN wms_products p ON p.id=m.product_id WHERE ${where} AND m.created_at >= :s AND m.created_at <= :e GROUP BY SUBSTR(CAST(m.created_at AS CHAR(30)),1,10)`, { ...r, s: start + ' 00:00:00', e: end + ' 23:59:59' });
  const byDay = Object.fromEntries(mv.map((x) => [x.d, x]));
  // free days: units received within the last N days are not yet chargeable
  const recv = !freeDays ? [] : await q(`SELECT SUBSTR(CAST(m.created_at AS CHAR(30)),1,10) d, SUM(m.quantity) u, SUM(m.quantity * COALESCE(p.weight,0)) kg FROM wms_movements m LEFT JOIN wms_products p ON p.id=m.product_id WHERE ${where} AND m.type='receipt' AND m.created_at >= :s AND m.created_at <= :e GROUP BY SUBSTR(CAST(m.created_at AS CHAR(30)),1,10)`, { ...r, s: new Date(+day(start) - freeDays * D).toISOString().slice(0, 10) + ' 00:00:00', e: end + ' 23:59:59' });
  const freeOn = (d, k) => recv.reduce((n, x) => { const age = (d - day(x.d)) / D; return age >= 0 && age < freeDays ? n + Number(x[k]) : n; }, 0); let u = Number(before.u); let kg = Number(before.kg); let unitDays = 0; let tonDays = 0;
  for (let d = day(start); d <= day(end); d = new Date(+d + D)) { const k = d.toISOString().slice(0, 10); if (byDay[k]) { u += Number(byDay[k].u); kg += Number(byDay[k].kg); } unitDays += Math.max(0, u - freeOn(d, 'u')); tonDays += Math.max(0, kg - freeOn(d, 'kg')) / 1000; }
  return { unitDays, tonDays };
}
const overlapDays = (from, to, start, end) => { const a = from > start ? from : start; const b = to < end ? to : end; return a > b ? 0 : daysBetween(a, b); };

async function pickRules(customer_id, warehouse_id) {
  const all = await q('SELECT * FROM wms_pricing WHERE CAST(active AS INTEGER)=1 AND deleted_at IS NULL AND (customer_id=:c OR customer_id IS NULL) AND (warehouse_id=:w OR warehouse_id IS NULL)', { c: customer_id, w: warehouse_id });
  const best = {}; const spec = (r) => (r.customer_id ? 2 : 0) + (r.warehouse_id ? 1 : 0);
  for (const r of all) { const k = r.charge_type + '|' + r.basis; if (!best[k] || spec(r) > spec(best[k])) best[k] = r; }
  return Object.values(best);
}

async function quantityFor(rule, ctx) {
  const { customer_id, warehouse_id, start, end, days } = ctx; const w = warehouse_id ? ' AND warehouse_id = :w' : ''; const r = { c: customer_id, w: warehouse_id, s: start + ' 00:00:00', e: end + ' 23:59:59' };
  switch (rule.basis) {
    case 'unit_day': return ctx.bal.unitDays;
    case 'unit_month': return ctx.bal.unitDays / 30;
    case 'ton_day': return ctx.bal.tonDays;
    case 'ton_month': return ctx.bal.tonDays / 30;
    case 'pallet_day': case 'pallet_month': {
      const ps = await q(`SELECT created_at, status, updated_at FROM wms_pallets WHERE customer_id=:c${w} AND deleted_at IS NULL`, r); let pd = 0;
      for (const p of ps) pd += overlapDays(String(p.created_at).slice(0, 10), p.status === 'Dispatched' ? String(p.updated_at).slice(0, 10) : '9999-12-31', start, end);
      return rule.basis === 'pallet_day' ? pd : pd / 30; }
    case 'container_day': {
      const cs = await q(`SELECT arrival_date, departure_date FROM wms_containers WHERE customer_id=:c${w} AND arrival_date IS NOT NULL AND deleted_at IS NULL`, r); let cd = 0;
      for (const c of cs) cd += overlapDays(String(c.arrival_date).slice(0, 10), c.departure_date ? String(c.departure_date).slice(0, 10) : '9999-12-31', start, end);
      return cd; }
    case 'sqm_day': case 'sqm_month': {
      // customer's share of warehouse area = its share of stored units (average over the period)
      const wh = warehouse_id ? await one('SELECT area_sqm FROM warehouses WHERE id=:w', { w: warehouse_id }) : null; if (!wh || !wh.area_sqm) return 0;
      const tot = await dailyTotalUnits(warehouse_id, start, end); if (!tot) return 0;
      const sqmDays = (ctx.bal.unitDays / tot) * wh.area_sqm; return rule.basis === 'sqm_day' ? sqmDays : sqmDays / 30; }
    case 'per_receipt': return Number(await val(`SELECT COUNT(*) FROM wms_receipts WHERE customer_id=:c${w} AND status='Completed' AND received_at BETWEEN :s AND :e AND deleted_at IS NULL`, r));
    case 'per_dispatch': return Number(await val(`SELECT COUNT(*) FROM wms_dispatches WHERE customer_id=:c${w} AND dispatched_at BETWEEN :s AND :e AND deleted_at IS NULL`, r));
    case 'per_unit_in': return Number(await val(`SELECT COALESCE(SUM(quantity),0) FROM wms_movements WHERE customer_id=:c${w} AND type='receipt' AND created_at BETWEEN :s AND :e`, r));
    case 'per_unit_out': return -Number(await val(`SELECT COALESCE(SUM(quantity),0) FROM wms_movements WHERE customer_id=:c${w} AND type='dispatch' AND created_at BETWEEN :s AND :e`, r));
    case 'flat': return 1;
    default: return days * 0;
  }
}
async function dailyTotalUnits(warehouse_id, start, end) {
  const x = await q('SELECT DISTINCT customer_id FROM wms_movements WHERE warehouse_id=:w AND customer_id IS NOT NULL', { w: warehouse_id }); let sum = 0;
  for (const c of x) sum += (await dailyBalances(c.customer_id, warehouse_id, start, end)).unitDays;
  return sum;
}

/** Compute (without saving) the charge lines for a period. */
async function compute({ customer_id, warehouse_id, period_start, period_end, extras = [] }) {
  if (!customer_id) throw bad('Customer is required.', { customer_id: 'Required.' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(period_start || '') || !/^\d{4}-\d{2}-\d{2}$/.test(period_end || '') || period_end < period_start) throw bad('A valid period is required.', { period_start: 'Invalid.' });
  const days = daysBetween(period_start, period_end);
  const ctx = { customer_id, warehouse_id: warehouse_id || null, start: period_start, end: period_end, days, bal: await dailyBalances(customer_id, warehouse_id || null, period_start, period_end) };
  const items = []; let subtotal = 0; let discount = 0; let tax = 0;
  for (const rule of await pickRules(customer_id, warehouse_id || null)) {
    const bal = Number(rule.free_days) > 0 ? await dailyBalances(customer_id, ctx.warehouse_id, period_start, period_end, Number(rule.free_days)) : ctx.bal;
    const qty = Math.round((await quantityFor(rule, { ...ctx, bal })) * 1000) / 1000; if (!(qty > 0)) continue;
    let amount = Math.max(Number(rule.min_charge) || 0, qty * Number(rule.rate)); amount = Math.round(amount * 100) / 100;
    const disc = Math.round(amount * (rule.discount_pct || 0)) / 100; const tx_ = Math.round((amount - disc) * (rule.tax_pct || 0)) / 100;
    items.push({ description: `${rule.name} (${rule.basis.replace(/_/g, ' ')})`, charge_type: rule.charge_type, quantity: qty, unit_price: Number(rule.rate), amount }); subtotal += amount; discount += disc; tax += tx_;
  }
  for (const e of extras) { const a = Number(e.amount); if (!e.description || !(a > 0)) throw bad('Extra charges need a description and positive amount.', { extras: 'Invalid.' }); items.push({ description: e.description, charge_type: 'service', quantity: 1, unit_price: a, amount: a }); subtotal += a; }
  const r2 = (n) => Math.round(n * 100) / 100;
  return { items, subtotal: r2(subtotal), discount: r2(discount), tax: r2(tax), total: r2(subtotal - discount + tax), days };
}

async function generate(body, user) {
  await C.need(user, 'billing', 'w');
  const calc = await compute(body); if (!calc.items.length) throw conflict('No billable activity or matching pricing rules for this period.');
  return tx(async (t) => {
    const dup = await one("SELECT id FROM wms_invoices WHERE customer_id=:c AND COALESCE(warehouse_id,0)=:w AND period_start=:s AND period_end=:e AND status != 'Void' AND deleted_at IS NULL", { c: body.customer_id, w: body.warehouse_id || 0, s: body.period_start, e: body.period_end }, t);
    if (dup) throw conflict('An invoice already exists for this customer/warehouse/period.');
    const n = Number(await val('SELECT COUNT(*) FROM wms_invoices', {}, t)) + 1;
    const number = `WH-${today().replace(/-/g, '').slice(2)}-${String(n).padStart(4, '0')}`;
    const coreId = await insert('invoices', { number, customer_id: body.customer_id, issued_on: today(), due_on: ts(new Date(Date.now() + 30 * D)).slice(0, 10), amount: calc.total, paid: 0 }, t);
    const id = await insert('wms_invoices', { invoice_id: coreId, number, warehouse_id: body.warehouse_id || null, customer_id: body.customer_id, period_start: body.period_start, period_end: body.period_end, subtotal: calc.subtotal, discount: calc.discount, tax: calc.tax, total: calc.total, paid: 0, status: 'Unpaid', cycle: body.cycle || 'monthly' }, t);
    for (const it of calc.items) await insert('wms_invoice_items', { wms_invoice_id: id, ...it }, t);
    await require('./bookings').applyDeposits(t, { customer_id: body.customer_id, warehouse_id: body.warehouse_id || null, invoice: { id, core_id: coreId, total: calc.total } });
    await insert('wms_documents', { warehouse_id: body.warehouse_id || null, customer_id: body.customer_id, ref_type: 'invoice', ref_id: id, doc_type: 'Invoice', title: `Invoice ${number}`, uploaded_by: user?.id }, t);
    await require('./inventory').notify(body.customer_id, 'Warehouse invoice', `Invoice ${number} for ${calc.total} XAF.`, t);
    await audit(user, 'invoice', 'wms_invoices', id, { number, total: calc.total });
    return id;
  }).then((id) => invoiceDetail(id));
}
async function invoiceDetail(id, scope = {}) {
  const i = await C.get('wms_invoices', id, scope);
  i.items = await q('SELECT * FROM wms_invoice_items WHERE wms_invoice_id=:i AND deleted_at IS NULL', { i: id });
  i.outstanding = Math.round((Number(i.total) - Number(i.paid) - Number(i.credited || 0)) * 100) / 100;
  i.payments = i.invoice_id ? await q('SELECT number, method, amount, paid_on, status FROM payments WHERE invoice_id=:i ORDER BY id', { i: i.invoice_id }) : [];
  return i;
}
async function recordPayment(id, { amount, method }, user) {
  await C.need(user, 'billing', 'w');
  const a = Math.round(Number(amount) * 100) / 100; if (!(a > 0)) throw bad('Amount must be positive.', { amount: 'Invalid.' });
  return tx(async (t) => {
    const i = await one('SELECT * FROM wms_invoices WHERE id=:i AND deleted_at IS NULL', { i: id }, t); if (!i) throw notFound();
    if (i.status === 'Void') throw conflict('Invoice is void.');
    const out = Math.round((i.total - i.paid - (i.credited || 0)) * 100) / 100; if (a > out) throw conflict(`Payment exceeds outstanding balance (${out}).`);
    const paid = Math.round((Number(i.paid) + a) * 100) / 100; const status = paid + Number(i.credited || 0) >= i.total ? 'Paid' : 'Partial';
    const pn = 'WP' + Date.now().toString(36).toUpperCase().slice(-8) + Math.floor(Math.random() * 90 + 10);
    await insert('payments', { number: pn, invoice_id: i.invoice_id, customer_id: i.customer_id, method: String(method || 'Bank Transfer').slice(0, 30), amount: a, fee: 0, paid_on: today(), status: 'Success' }, t);
    await run('UPDATE invoices SET paid = :p, updated_at=:n WHERE id=:i', { p: paid, n: ts(), i: i.invoice_id }, t);
    await update('wms_invoices', id, { paid, status }, t); await audit(user, 'payment', 'wms_invoices', id, { amount: a });
    return id;
  }).then((i) => invoiceDetail(i));
}
async function voidInvoice(id, user) {
  await C.need(user, 'billing', 'a'); const i = await C.get('wms_invoices', id);
  if (Number(i.paid) > 0) throw conflict('Invoices with payments cannot be voided.');
  await update('wms_invoices', id, { status: 'Void' }); await run('UPDATE invoices SET amount=0, updated_at=:n WHERE id=:i', { n: ts(), i: i.invoice_id }); return invoiceDetail(id);
}
/** Credit note against the outstanding balance; the original invoice lines are kept. */
async function creditNote(id, { amount, reason }, user) {
  await C.need(user, 'billing', 'a');
  const a = Math.round(Number(amount) * 100) / 100;
  if (!(a > 0) || !reason) throw bad('Amount and reason are required.', { amount: 'Required.' });
  await tx(async (t) => {
    const i = await one('SELECT * FROM wms_invoices WHERE id=:i AND deleted_at IS NULL', { i: id }, t); if (!i) throw notFound();
    const out = Math.round((i.total - i.paid - (i.credited || 0)) * 100) / 100;
    if (i.status === 'Void' || a > out) throw conflict(`A credit note cannot exceed the outstanding balance (${out}).`);
    await update('wms_invoices', id, { credited: Math.round((Number(i.credited || 0) + a) * 100) / 100, status: a === out ? 'Paid' : i.status, dispute_status: i.dispute_status === 'Open' ? 'Resolved' : i.dispute_status }, t);
    await run('UPDATE invoices SET amount = amount - :a, updated_at=:n WHERE id=:i', { a, n: ts(), i: i.invoice_id }, t);
    await audit(user, 'credit_note', 'wms_invoices', id, { amount: a, reason });
  });
  return invoiceDetail(id);
}
async function dispute(id, { reason, resolve }, user, scope = {}) {
  const i = await C.get('wms_invoices', id, scope);
  if (!reason) throw bad('A reason is required.', { reason: 'Required.' });
  if (resolve) await C.need(user, 'billing', 'w');
  else if (i.status === 'Void' || i.dispute_status === 'Open') throw conflict('This invoice cannot be disputed now.');
  await update('wms_invoices', id, { dispute_status: resolve ? 'Resolved' : 'Open', dispute_reason: String(reason).slice(0, 1000) });
  await audit(user, resolve ? 'dispute_resolved' : 'dispute_opened', 'wms_invoices', id, { reason });
  return invoiceDetail(id, scope);
}
/** Automated billing: for every active customer-warehouse link, bill the last completed month once (generate() blocks duplicates). */
async function runScheduled(user, asOf) {
  const now = asOf ? new Date(asOf + 'T00:00:00Z') : new Date(); const y = now.getUTCFullYear(); const m = now.getUTCMonth();
  const start = new Date(Date.UTC(y, m - 1, 1)).toISOString().slice(0, 10); const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const links = await q("SELECT warehouse_id, customer_id FROM wms_customers WHERE status='Active' AND deleted_at IS NULL"); const out = { period: [start, end], created: [], skipped: [] };
  for (const l of links) {
    try { const inv = await generate({ customer_id: l.customer_id, warehouse_id: l.warehouse_id, period_start: start, period_end: end, cycle: 'monthly' }, user); out.created.push(inv.number); }
    catch (e) { out.skipped.push({ ...l, reason: e.message }); }
  }
  await audit(user, 'scheduled_billing', 'wms_invoices', null, { period: out.period, created: out.created.length, skipped: out.skipped.length }); return out;
}
/** Opt-in (WMS_AUTO_BILLING=true): runs on the 1st of each month at 02:00 UTC. */
function startScheduler() {
  if (process.env.WMS_AUTO_BILLING !== 'true') return null;
  return setInterval(async () => { const d = new Date(); if (d.getUTCDate() !== 1 || d.getUTCHours() !== 2) return; try { await runScheduled({ id: null, role: 'super_admin', is_active: true }); } catch (e) { console.error('[wms] scheduled billing failed:', e.message); } }, 3600e3);
}
module.exports = { creditNote, dispute, pickRules, runScheduled, startScheduler, compute, generate, invoiceDetail, recordPayment, voidInvoice, BASES, TYPES };
