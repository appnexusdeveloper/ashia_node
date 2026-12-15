'use strict';
/**
 * Finance endpoints for the Customer, Driver and Transporter apps (same backend, same database, strictly own-records access) + the payment-provider webhook.
 *   /api/v1/customer/finance/*   /api/v1/driver/finance/*   /api/v1/partner/finance/*   /api/v1/finance/webhooks/payments
 * No internal revenue, ledger, other parties' payments, commissions or bank details are ever returned.
 */
const express = require('express');
const crypto = require('node:crypto');
const { ApiError, ok } = require('../utils/apiResponse');
const U = require('../finance/util');
const I = require('../finance/Invoices');
const Pay = require('../finance/Payables');
const Pdf = require('../finance/Pdf');
const { toC, fromC, q, one } = U;

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch((e) => (e instanceof U.FinanceError ? next(new ApiError(e.status, e.message, Object.fromEntries(Object.entries(e.errors || {}).map(([k, v]) => [k, [].concat(v)])))) : next(e)));
const pager = (req) => { const p = Math.max(1, parseInt(req.query.page, 10) || 1); const n = Math.min(100, Math.max(1, parseInt(req.query.per_page, 10) || 20)); return { p, n, off: (p - 1) * n }; };
const paged = (req, rows) => { const { p, n, off } = pager(req); return { items: rows.slice(off, off + n), meta: { page: p, per_page: n, total: rows.length, last_page: Math.max(1, Math.ceil(rows.length / n)) } }; };
const pdf = (res, buf, name) => { res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${name}"`, 'Cache-Control': 'no-store' }); res.send(buf); };
const idp = (req) => { const n = parseInt(req.params.id, 10); if (!(n > 0)) throw new ApiError(404, 'Not found.'); return n; };
const notes = (audience, id) => q("SELECT id, type, title, body, ref, read_at, created_at FROM finance_notifications WHERE audience = :a AND recipient_id = :i ORDER BY id DESC LIMIT 100", { a: audience, i: id });

/* ── customer ── */
function customer(authApi) {
  const r = express.Router(); const { customerOf } = require('../controllers/Api/CustomerAppController'); const mineC = async (req) => { const c = await customerOf(req.apiUser); return c.id; };
  const safeInvoice = (v) => { const { created_by, approved_by, approved_at, revenue_id, is_legacy, branch_id, cancel_reason, deleted_at, history, ...rest } = v; return { ...rest, payments: (v.payments || []).filter((p) => p.status === 'Success').map((p) => ({ id: p.id, number: p.number, amount: p.amount, method: p.method, paid_on: p.paid_on, reference: p.reference })), credit_notes: (v.credit_notes || []).filter((n) => n.status === 'Posted').map((n) => ({ id: n.id, number: n.number, kind: n.kind, amount: n.amount, tax: n.tax, reason: n.reason, posted_at: n.posted_at })) }; };
  const own = async (req) => { const cid = await mineC(req); const inv = await one("SELECT * FROM invoices WHERE id = :i AND customer_id = :c AND deleted_at IS NULL AND workflow_status = 'Issued'", { i: idp(req), c: cid }); if (!inv) throw new ApiError(404, 'Invoice not found.'); return inv; };
  r.get('/summary', authApi, wrap(async (req, res) => { const cid = await mineC(req); const l = await I.listInvoices({ per_page: 100000 }, null, cid); const open = l.rows.filter((x) => ['Issued', 'Overdue', 'Partially Paid'].includes(x.status)); const cn = await q("SELECT amount, tax FROM credit_notes WHERE customer_id = :c AND status = 'Posted' AND kind = 'credit'", { c: cid });
    ok(res, { outstanding_balance: l.totals.outstanding, overdue: l.totals.overdue, total_invoiced: l.totals.invoiced, total_paid: fromC(l.rows.reduce((a, x) => a + toC(x.paid), 0)), open_invoices: open.length, credit_notes_total: fromC(cn.reduce((a, x) => a + toC(x.amount) + toC(x.tax), 0)), currency: U.BASE() }); }));
  r.get('/invoices', authApi, wrap(async (req, res) => { const cid = await mineC(req); const l = await I.listInvoices({ status: req.query.status, from: req.query.from, to: req.query.to, q: req.query.q, per_page: 100000 }, null, cid); ok(res, paged(req, l.rows.map((x) => ({ id: x.id, number: x.number, issued_on: x.issued_on, due_on: x.due_on, amount: x.amount, paid: x.paid, outstanding: x.outstanding, currency: x.currency, status: x.status, days_overdue: x.days_overdue })))); }));
  r.get('/invoices/:id', authApi, wrap(async (req, res) => { const inv = await own(req); ok(res, safeInvoice(await I.getInvoice(inv.id))); }));
  r.get('/invoices/:id/pdf', authApi, wrap(async (req, res) => { const inv = await own(req); const v = await I.getInvoice(inv.id); pdf(res, await Pdf.invoice(v), `${v.number}.pdf`); }));
  r.get('/payments', authApi, wrap(async (req, res) => { const cid = await mineC(req); const rows = await q("SELECT p.id, p.number, p.method, p.amount, p.paid_on, p.status, p.reference, i.number invoice_number, i.currency FROM payments p JOIN invoices i ON i.id = p.invoice_id WHERE p.customer_id = :c AND p.deleted_at IS NULL AND i.deleted_at IS NULL ORDER BY p.id DESC", { c: cid }); ok(res, paged(req, rows)); }));
  r.get('/payments/:id/receipt', authApi, wrap(async (req, res) => { const cid = await mineC(req); const p = await one("SELECT * FROM payments WHERE id = :i AND customer_id = :c AND status = 'Success' AND deleted_at IS NULL", { i: idp(req), c: cid }); if (!p) throw new ApiError(404, 'Receipt not found.'); const v = await I.getInvoice(p.invoice_id); pdf(res, await Pdf.receipt(p, v, v.customer), `receipt-${p.number}.pdf`); }));
  r.get('/credit-notes', authApi, wrap(async (req, res) => { const cid = await mineC(req); ok(res, paged(req, await q("SELECT n.id, n.number, n.kind, n.amount, n.tax, n.reason, n.currency, n.posted_at, i.number invoice_number FROM credit_notes n JOIN invoices i ON i.id = n.invoice_id WHERE n.customer_id = :c AND n.status = 'Posted' ORDER BY n.id DESC", { c: cid }))); }));
  r.get('/statement', authApi, wrap(async (req, res) => { const cid = await mineC(req); ok(res, await I.customerStatement(cid, { from: req.query.from, to: req.query.to })); }));
  r.get('/notifications', authApi, wrap(async (req, res) => { ok(res, await notes('customer', await mineC(req))); }));
  return r;
}

/* ── driver ── */
function driver(authApi) {
  const r = express.Router(); const H = require('../controllers/Api/DriverAppController'); const mineD = async (req) => (await H.driverOf(req)).id;
  const rowOut = (p) => ({ id: p.id, number: p.number, period: p.period, trip_ref: p.trip_ref, status: p.display_status, base_salary: p.base_salary, trip_allowance: p.trip_allowance, daily_allowance: p.daily_allowance, night_allowance: p.night_allowance, food_allowance: p.food_allowance, accommodation_allowance: p.accommodation_allowance,
    fuel_reimbursement: p.fuel_reimbursement, other_allowance: p.other_allowance, deductions: p.deductions, advance_recovery: p.advance_recovery, net_payable: p.net_payable, paid_amount: p.paid_amount, outstanding: p.outstanding, paid_on: p.paid_on, currency: p.currency, created_at: p.created_at });
  r.get('/summary', authApi, wrap(async (req, res) => { const id = await mineD(req); const s = await Pay.driverStatement(id, {}); const rows = s.payments; const sum = (st) => fromC(rows.filter((x) => st.includes(x.status)).reduce((a, x) => a + toC(x.net_payable) - toC(x.paid_amount), 0)); ok(res, { total_earned: s.totals.earned, total_paid: s.totals.paid, pending_approval: sum(['Pending']), approved_unpaid: sum(['Approved', 'Scheduled', 'Partially Paid']), advance_balance: s.advance_balance, currency: 'XAF' }); }));
  r.get('/payments', authApi, wrap(async (req, res) => { const s = await Pay.driverStatement(await mineD(req), { from: req.query.from }); ok(res, paged(req, s.payments.filter((x) => !req.query.status || x.display_status === req.query.status || x.status === req.query.status).map(rowOut))); }));
  const own = async (req) => { const id = await mineD(req); const p = await one('SELECT * FROM driver_payouts WHERE id = :i AND driver_id = :d AND deleted_at IS NULL', { i: idp(req), d: id }); if (!p) throw new ApiError(404, 'Payment not found.'); return p; };
  r.get('/payments/:id', authApi, wrap(async (req, res) => { const p = await own(req); const g = await Pay.getSettlement('driver', p.id); ok(res, { ...rowOut(g), trips: g.trips.map((t) => ({ shipment_number: t.shipment_number, origin: t.origin, destination: t.destination })), payments: g.payments.map((x) => ({ reference: x.reference, amount: x.amount, method: x.method, paid_on: x.paid_on, status: x.status })) }); }));
  r.get('/payments/:id/statement', authApi, wrap(async (req, res) => { const p = await own(req); const g = await Pay.getSettlement('driver', p.id); pdf(res, await Pdf.advice('driver', g), `statement-${g.number}.pdf`); }));
  r.get('/advances', authApi, wrap(async (req, res) => { const id = await mineD(req); ok(res, (await Pay.listAdvances({ driver_id: id })).map((a) => ({ id: a.id, ref: a.ref, amount: a.amount, recovered: a.recovered, reason: a.reason, status: a.status, created_at: a.created_at }))); }));
  r.get('/notifications', authApi, wrap(async (req, res) => { ok(res, await notes('driver', await mineD(req))); }));
  return r;
}

/* ── transporter ── */
function partner(authApi) {
  const r = express.Router(); const H = require('../controllers/Api/PartnerAppController'); const mineT = async (req) => (await H.partnerOf(req)).id;
  const rowOut = (p) => ({ id: p.id, number: p.number, trip_ref: p.trip_ref, status: p.display_status, agreed_amount: p.agreed_amount === '0.00' && p.net_payable ? p.gross : p.agreed_amount, additional_charges: p.additional_charges, platform_commission: p.commission, deductions: p.deductions, penalties: p.penalties, tax_withholding: p.withholding, gross: p.gross, net_payable: p.net_payable, paid_amount: p.paid_amount, outstanding: p.outstanding, scheduled_on: p.scheduled_on, paid_on: p.paid_on, payment_ref: p.payment_ref, currency: p.currency, created_at: p.created_at });
  r.get('/summary', authApi, wrap(async (req, res) => { const s = await Pay.transporterStatement(await mineT(req), {}); const sum = (st) => fromC(s.settlements.filter((x) => st.includes(x.status)).reduce((a, x) => a + toC(x.net_payable) - toC(x.paid_amount), 0)); ok(res, { total_net_earnings: s.totals.net, total_paid: s.totals.paid, total_deductions: s.totals.deductions, outstanding: s.totals.outstanding, pending_approval: sum(['Pending']), approved_unpaid: sum(['Approved', 'Scheduled', 'Partially Paid']), currency: 'XAF' }); }));
  r.get('/settlements', authApi, wrap(async (req, res) => { const s = await Pay.transporterStatement(await mineT(req), { from: req.query.from }); ok(res, paged(req, s.settlements.filter((x) => !req.query.status || x.display_status === req.query.status || x.status === req.query.status).map(rowOut))); }));
  const own = async (req) => { const id = await mineT(req); const p = await one('SELECT * FROM transporter_payouts WHERE id = :i AND transporter_id = :t AND deleted_at IS NULL', { i: idp(req), t: id }); if (!p) throw new ApiError(404, 'Settlement not found.'); return p; };
  r.get('/settlements/:id', authApi, wrap(async (req, res) => { const p = await own(req); const g = await Pay.getSettlement('transporter', p.id); ok(res, { ...rowOut(g), trips: g.trips.map((t) => ({ shipment_number: t.shipment_number, origin: t.origin, destination: t.destination })), payments: g.payments.map((x) => ({ reference: x.reference, amount: x.amount, method: x.method, paid_on: x.paid_on, status: x.status })) }); }));
  r.get('/settlements/:id/advice', authApi, wrap(async (req, res) => { const p = await own(req); const g = await Pay.getSettlement('transporter', p.id); if (!g.payments.length) throw new ApiError(409, 'A payment advice is available once a payment has been made.'); pdf(res, await Pdf.advice('transporter', g), `advice-${g.number}.pdf`); }));
  r.get('/statement', authApi, wrap(async (req, res) => { ok(res, await Pay.transporterStatement(await mineT(req), { from: req.query.from }).then((s) => ({ transporter: s.transporter, totals: s.totals, settlements: s.settlements.map(rowOut) }))); }));
  r.get('/payments', authApi, wrap(async (req, res) => { const id = await mineT(req); ok(res, paged(req, await q("SELECT reference, amount, method, paid_on, status, currency, source_id FROM payment_transactions WHERE payee_type = 'transporter' AND payee_id = :i ORDER BY id DESC", { i: id }))); }));
  r.get('/notifications', authApi, wrap(async (req, res) => { ok(res, await notes('transporter', await mineT(req))); }));
  return r;
}

/* ── payment-provider webhook: signature verified, event stored once, status taken only from this trusted callback ── */
function webhook() {
  const r = express.Router();
  r.post('/payments', wrap(async (req, res) => {
    const secret = process.env.FINANCE_WEBHOOK_SECRET; if (!secret) throw new ApiError(503, 'Webhook receiver is not configured.');
    const raw = req.rawBody || Buffer.from(JSON.stringify(req.body || {})); const sig = String(req.get('X-Signature') || '').replace(/^sha256=/, ''); const expect = crypto.createHmac('sha256', secret).update(raw).digest('hex');
    const okSig = sig.length === expect.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect)); const ev = req.body || {}; const eventId = String(ev.id || '').slice(0, 80);
    if (!okSig) { if (eventId) await U.ins('payment_webhook_events', { provider: String(req.get('X-Provider') || 'unknown').slice(0, 30), event_id: `bad:${eventId}:${Date.now()}`, signature_ok: 0, event_type: ev.type || null, payload: JSON.stringify(ev).slice(0, 4000), outcome: 'rejected: bad signature' }).catch(() => {}); throw new ApiError(401, 'Invalid signature.'); }
    if (!eventId || !ev.type || !ev.data) throw new ApiError(422, 'Malformed event.');
    if (await one('SELECT id FROM payment_webhook_events WHERE event_id = :e', { e: eventId })) return ok(res, { duplicate: true }, 'Event already processed');
    const wid = await U.ins('payment_webhook_events', { provider: String(req.get('X-Provider') || ev.provider || 'provider').slice(0, 30), event_id: eventId, signature_ok: 1, event_type: String(ev.type).slice(0, 40), payload: JSON.stringify(ev).slice(0, 4000), outcome: 'received' });
    const d = ev.data; let outcome = 'ignored';
    try {
      const inv = await one("SELECT * FROM invoices WHERE number = :n AND deleted_at IS NULL AND workflow_status = 'Issued'", { n: String(d.invoice_number || '') }); if (!inv) throw new U.FinanceError(422, 'Unknown invoice reference.');
      if (ev.type === 'payment.succeeded') { const out = await I.recordPayment(inv.id, { amount: d.amount, method: d.method || 'Mobile Money', reference: String(d.reference || `WH-${eventId}`).slice(0, 60), idempotency_key: `wh:${eventId}`, notes: 'Confirmed by provider webhook' }, null); outcome = `recorded ${out.number}`; }
      else if (ev.type === 'payment.failed') { await U.notify('payment_failed', `Payment failed for ${inv.number}`, String(d.reason || 'The provider reported a failure.').slice(0, 200), { audience: 'customer', recipient_id: inv.customer_id, ref: inv.number, customer_id: inv.customer_id }); await require('../services/Notifier').notify(inv.customer_id, 'payment', 'Payment failed', `Payment for invoice ${inv.number} failed: ${String(d.reason || 'the provider reported a failure').slice(0, 150)}.`, { invoice: inv.number, status: 'Failed', booking_id: inv.booking_id || '' }).catch(() => {}); outcome = 'failure notified'; }
    } catch (e) { await U.upd('payment_webhook_events', wid, { outcome: `error: ${e.message}`.slice(0, 60) }); throw (e instanceof U.FinanceError ? new ApiError(e.status, e.message) : e); }
    await U.upd('payment_webhook_events', wid, { outcome: outcome.slice(0, 60) }); ok(res, { processed: true, outcome });
  }));
  return r;
}
module.exports = { customer, driver, partner, webhook };
