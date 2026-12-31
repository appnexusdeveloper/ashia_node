'use strict';
/**
 * Customer app: quotations, booking change requests and payments (spec step 14).
 *  - Quotes: tariff-priced requests are offered immediately ('Approved'); others wait for admin pricing ('Pending').
 *    Customers can accept / decline / negotiate / request a revision; terminal states are final.
 *  - Booking cancel / modify / reschedule create `booking_changes` rows the admin team approves (fees and refunds are theirs to set).
 *  - Payments: there is no payment gateway wired in, so an intent is recorded as 'Pending' against the invoice and is only
 *    settled to 'Success' by the back office / gateway callback. Nothing here marks money as received.
 */
const { sequelize } = require('../../models');
const { ApiError, ok } = require('../../utils/apiResponse');
const { CATALOGUE } = require('./ServiceCatalogueController');
const { customerOf } = require('./CustomerAppController');
const { price, VEHICLE_CLASSES, findTariff } = require('./BookingFlowController');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const one = async (sql, r) => (await q(sql, r))[0];
const str = (v) => (v == null ? '' : String(v).trim());
const num = (v) => Number(v || 0);
const E = (field, msg) => new ApiError(422, 'The given data was invalid.', { [field]: [msg] });
const conflict = (m) => new ApiError(409, m, {}, 'CONFLICT');
const wrap = (fn) => async (req, res) => fn(req, res, await customerOf(req.apiUser));
const code = (p) => `${p}-${Date.now().toString(36)}${Math.floor(Math.random() * 36 ** 2).toString(36)}`.toUpperCase().slice(0, 20);
const idOf = (req) => { const i = parseInt(req.params.id, 10); if (!i) throw new ApiError(404, 'Record not found.'); return i; };
const today = () => new Date().toISOString().slice(0, 10);
const plusDays = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const pageOf = (req) => { const per = Math.min(100, Math.max(1, parseInt(req.query.per_page, 10) || 20)); const pg = Math.max(1, parseInt(req.query.page, 10) || 1); return { per, pg, off: (pg - 1) * per }; };
const parseJ = (v) => { if (v && typeof v === 'object') return v; try { return v ? JSON.parse(v) : null; } catch (e) { return null; } };
const validAt = (v, cur) => require('../../support/Zone').endOfDay(v, cur);   // expiry = end of that day in the booking market's zone (INR: +05:30, XAF: +01:00), so every app shows the same day
const balanced = (items, total) => { const a = Array.isArray(items) ? items : []; if (!a.length) return []; const sum = a.reduce((t, x) => t + num(x.amount), 0); return Math.round(sum) === Math.round(total) ? a : [...a, { code: 'adjustment', label: 'Adjustment', amount: Math.round(total) - Math.round(sum) }]; };   // old quotes: the breakdown always adds up to the total
/** Tax is returned ONCE: in taxes[] when the quote has them, so line_items carries no tax line (a client summing both would count it twice). Legacy quotes without taxes[] keep the tax line. */
const itemsOnce = (ln, total) => {
  const items = Array.isArray(ln.line_items) ? ln.line_items : []; const hasTaxes = Array.isArray(ln.taxes) && ln.taxes.length > 0; if (!hasTaxes) return balanced(items, total);
  const taxLines = items.filter((x) => x.code === 'tax'); const rest = items.filter((x) => x.code !== 'tax'); const taxSum = taxLines.length ? taxLines.reduce((t, x) => t + num(x.amount), 0) : ln.taxes.reduce((t, x) => t + num(x.amount), 0);
  return balanced(rest, total - taxSum);
};
const quoteView = (r) => { const [origin, destination] = String(r.route || '').split(' → '); const ln = parseJ(r.lines) || {}; const priced = num(r.amount) > 0;
  const cur0 = r.currency || null; const pricing = priced ? { subtotal: ln.subtotal === undefined ? null : num(ln.subtotal), discount: ln.discount ? num(ln.discount) : 0, discount_label: ln.discount ? (ln.discount_label || 'Discount') : null, taxes: Array.isArray(ln.taxes) ? ln.taxes : [], tax_total: ln.tax_total === undefined ? null : num(ln.tax_total), rounding: ln.rounding === undefined ? 0 : num(ln.rounding), currency_symbol: ln.currency_symbol || null, terms: r.terms || null } : { subtotal: null, discount: 0, discount_label: null, taxes: [], tax_total: null, rounding: null, currency_symbol: null, terms: null };
  return { ...pricing, quotation_number: priced ? (r.official_number || null) : null, revision: priced && Number(r.current_revision) > 0 ? Number(r.current_revision) : null, pricing_under_review: !priced && !['Declined', 'Rejected', 'Accepted'].includes(r.status), pricing_message: priced ? null : 'Your booking request was received. Pricing is under review; your quotation will appear here once it is ready.', response_reason: r.response_reason || null,
    id: r.id, number: r.number, service: r.service, route: r.route, origin: origin || null, destination: destination || null, cargo: ln.cargo || null, amount: num(r.amount), currency: cur0 || 'XAF', valid_until: validAt(r.valid_until, cur0), valid_until_date: String(r.valid_until instanceof Date ? r.valid_until.toISOString() : r.valid_until || '').slice(0, 10), status: r.status === 'Approved' ? 'Quoted' : r.status === 'Pending' ? 'Under Review' : r.status, booking_id: r.booking_id || null, booking_no: r.booking_no || null, expired: r.status === 'Approved' && String(r.valid_until) < today(), requires_quote: !(num(r.amount) > 0), line_items: itemsOnce(ln, num(r.amount)), status_label: r.status === 'Approved' ? (String(r.valid_until) < today() ? 'Expired' : 'Quoted') : r.status === 'Pending' ? 'Under Review' : r.status, created_at: r.created_at }; };

async function myQuote(req, c) {
  const r = await one("SELECT q.*, b.number booking_no FROM quotations q LEFT JOIN bookings b ON b.id = q.booking_id WHERE q.id=:i AND q.customer_id=:c AND q.deleted_at IS NULL AND (q.workflow IS NULL OR q.workflow IN ('Sent to Customer','Customer Accepted','Customer Declined','Expired','Converted to Booking'))", { i: idOf(req), c: c.id });
  if (!r) throw new ApiError(404, 'Quote not found.');
  return r;
}
const setQuote = async (id, status) => { await sequelize.query('UPDATE quotations SET status=:s, updated_at=:t WHERE id=:i', { replacements: { s: status, t: new Date(), i: id } }); const wf = { Accepted: 'Customer Accepted', Declined: 'Customer Declined' }[status]; if (wf) await sequelize.query('UPDATE quotations SET workflow=:w, responded_at=:t WHERE id=:i AND workflow IS NOT NULL', { replacements: { w: wf, t: new Date(), i: id } }); };
const event = (id, kind, amount, note) => sequelize.query('INSERT INTO quote_events (quotation_id, kind, amount, note, created_at, updated_at) VALUES (:q,:k,:a,:n,:t,:t)', { replacements: { q: id, k: kind, a: amount, n: note || null, t: new Date() } });

async function myBooking(req, c) {
  const r = await one('SELECT * FROM bookings WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idOf(req), c: c.id });
  if (!r) throw new ApiError(404, 'Booking not found.');
  return r;
}
/** A booking whose price is not fixed gets a quote request, linked to the booking and waiting for staff to price it. */
async function createBookingQuote(c, booking, x, svc, extra) {
  const t = new Date(); const number = code('QT'); const cur = booking.currency || 'XAF';
  const lines = JSON.stringify({ cargo: { description: x.cargo.description, category: x.cargo.category || null, weight_kg: x.cargo.weight_kg, quantity: x.cargo.quantity || null }, origin: x.route.origin, destination: x.route.destination, pickup_date: x.schedule && x.schedule.pickup_date, ...(extra || {}) });
  await sequelize.query('INSERT INTO quotations (number, customer_id, service, route, amount, margin, valid_until, status, booking_id, currency, lines, created_at, updated_at) VALUES (:n,:c,:s,:r,0,0,:v,:st,:b,:cur,:l,:t,:t)',
    { replacements: { st: 'Under Review', n: number, c: c.id, s: svc.name.slice(0, 30), r: `${x.route.origin} → ${x.route.destination}`.slice(0, 120), v: plusDays(14), b: booking.id, cur, l: lines, t } });
  const row = await one('SELECT * FROM quotations WHERE number=:n', { n: number });
  await event(row.id, 'request', null, `Booking ${booking.number}: ${String(x.cargo.description).slice(0, 120)}${x.request || !(Number(x.cargo.weight_kg) > 0) ? '' : ` · ${x.cargo.weight_kg} kg`}`);
  return { id: row.id, number, status: row.status, booking_id: booking.id, booking_no: booking.number };
}

/** Raise a customer's modification/reschedule in the admin workflow (booking_modifications: approve / reject). Only for states the admin workflow accepts; otherwise the customer-side request stays on its own. */
async function raiseModification(booking, c, reason, changes) {
  if (!['Approved', 'Confirmed', 'Shipment Created'].includes(booking.status)) return;
  try { await require('../../services/BookingOps').requestModification(booking.id, { reason, changes }, { user: { id: null, name: c.name || 'Customer', role: 'super_admin' }, system: true }); }
  catch (e) { if (e && e.status && e.status < 500) throw new ApiError(e.status, e.message, e.errors || {}); throw e; }
}
async function changeRequest(res, booking, type, reason, extra = {}, afterCheck = null) {
  if (['Rejected', 'Cancelled'].includes(booking.status)) throw conflict(`A ${booking.status.toLowerCase()} booking cannot be changed.`);
  const open = await one("SELECT id FROM booking_changes WHERE booking_id=:b AND status='Requested' AND deleted_at IS NULL", { b: booking.id });
  if (open) throw conflict('There is already an open change request for this booking.');
  const ship = await one("SELECT status FROM shipments WHERE booking_id=:b AND deleted_at IS NULL", { b: booking.id });
  if (ship && (ship.status === 'Delivered' || (ship.status === 'In Transit' && type !== 'Cancellation'))) throw conflict(`The shipment is already ${ship.status.toLowerCase()}; contact support.`);
  if (afterCheck) await afterCheck();
  const t = new Date();
  await sequelize.query("INSERT INTO booking_changes (booking_id, change_type, reason, target, new_date, slot, fee, refund, status, created_at, updated_at) VALUES (:b,:c,:r,:tg,:nd,:sl,0,0,'Requested',:t,:t)", { replacements: { b: booking.id, c: type, r: reason.slice(0, 190), tg: extra.target || null, nd: extra.new_date || null, sl: extra.slot || null, t } });
  const row = await one('SELECT id, booking_id, change_type, reason, target, new_date, slot, status FROM booking_changes WHERE booking_id=:b ORDER BY id DESC LIMIT 1', { b: booking.id });
  const label = { Cancellation: 'Cancellation request', Reschedule: 'Reschedule request', Modification: 'Modification request' }[type] || 'Change request';
  require('../../services/Notifier').notify(booking.customer_id, 'booking', `${label} received`, `Your ${label.toLowerCase()} for booking ${booking.number} was received and is awaiting review.`, { booking_id: booking.id, change_id: row.id }).catch(() => {});
  ok(res, row, 'Request submitted. Our team will review it.', 201);
}

const METHODS = [
  { id: 'mobile_money', name: 'Mobile Money', sub_label: 'Airtel / Moov', icon: 'phone', currencies: ['XAF', 'XOF'] },   // central-African operators: not valid for an INR booking
  { id: 'upi', name: 'UPI', sub_label: 'Google Pay / PhonePe / Paytm', icon: 'phone', currencies: ['INR'] },
  { id: 'card', name: 'Credit / Debit Card', sub_label: 'Visa / Mastercard', icon: 'credit-card' },
  { id: 'bank_transfer', name: 'Bank Transfer', sub_label: 'Direct bank deposit', icon: 'bank' },
].map((m) => ({ ...m, code: m.id, label: m.name, is_enabled: true }));
// PAYMENT_MODE=fake (default for now): intents settle immediately as 'Success'. Set PAYMENT_MODE=live once a real gateway is wired in.
const PM = require('../../support/PaymentMode');
const FAKE_PAYMENTS = () => PM.mode() !== 'live';
const METHOD_LABEL = { ...Object.fromEntries(METHODS.map((m) => [m.id, m.name])), wallet: 'Wallet' };
async function myPayment(req, c) {
  const r = await one('SELECT * FROM payments WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idOf(req), c: c.id });
  if (!r) throw new ApiError(404, 'Payment not found.');
  return r;
}
const invCurrency = async (invoiceId) => { const x = await one('SELECT i.booking_id, i.currency, i.subtotal FROM invoices i WHERE i.id=:i', { i: invoiceId }); if (!x) return 'XAF'; if (x.booking_id && !(Number(x.subtotal) > 0)) { const f = await require('../../services/FreightAdminSync').fillInvoice(invoiceId).catch(() => null); if (f && f.currency) return f.currency; } return String(x.currency || 'XAF').toUpperCase(); };
const payFull = async (r) => { const x = await one('SELECT i.booking_id FROM invoices i WHERE i.id=:i', { i: r.invoice_id }); return { ...payView(r), booking_id: (x && x.booking_id) || null, currency: await invCurrency(r.invoice_id) }; };
const iso = (v) => { if (!v) return null; const d = new Date(v); return Number.isNaN(d.getTime()) ? null : d.toISOString(); };
// paid_at: full ISO-8601 time the payment settled (paid_on stays date-only for older clients)
/** "payment" push + in-app notice for a customer-app payment outcome (best effort). */
const notifyPayment = async (c, inv, pay, ok_, reason) => {
  try {
    // 177: a verified payment of any method must also move the smart-alert offer to PAID / CONFIRMED and tell the winning transporter (no-op when the booking has no accepted offer)
    if (ok_ && inv.booking_id) { try { await require('../../services/SmartAlert').recordVerifiedPayment(inv.booking_id, pay.number, pay.amount); } catch (e) { if (e && e.status !== 409) console.error('[payment] smart-alert offer not updated', inv.booking_id, e.message); } }
    const bk = inv.booking_id ? await one('SELECT id, number FROM bookings WHERE id=:i', { i: inv.booking_id }) : null; const cur = String((inv.booking_id && (await require('../../services/FreightAdminSync').fillInvoice(inv.id).catch(() => null) || {}).currency) || inv.currency || (bk && bk.currency) || '').trim();
    await require('../../services/Notifier').notify(c.id, 'payment', ok_ ? 'Payment received' : 'Payment failed', ok_ ? `${[num(pay.amount), cur].filter(Boolean).join(' ')} received for ${bk ? 'booking ' + bk.number : 'invoice ' + inv.number} (${pay.number}).` : `Payment ${pay.number} for ${bk ? 'booking ' + bk.number : 'invoice ' + inv.number} failed${reason ? ': ' + reason : ''}.`, { invoice: inv.number, receipt: pay.number, booking_id: bk ? bk.id : '', status: ok_ ? 'Success' : 'Failed' });
  } catch (e) { /* best effort */ }
};
const payView = (r) => ({ id: r.id, number: r.number, invoice_id: r.invoice_id, method: r.method, amount: num(r.amount), fee: num(r.fee), paid_on: r.paid_on, paid_at: r.status === 'Success' ? iso(r.updated_at || r.created_at) : null, status: r.status === 'Success' ? 'Paid' : r.status });

/** Options the customer can compare: the quoted price (Standard) plus alternatives staff added in lines.options [{label, amount, transit_days, inclusions}]. */
function quoteChoices(r) {
  let lines = {}; try { lines = typeof r.lines === 'object' && r.lines ? r.lines : JSON.parse(r.lines || '{}'); } catch (e) { lines = {}; }
  const cur = r.currency || 'XAF'; const valid = validAt(r.valid_until, cur);
  const inc = balanced(lines.line_items, num(r.amount)).filter((x) => num(x.amount) > 0).map((x) => x.label);
  const out = [{ id: 'standard', label: lines.label || 'Standard', amount: num(r.amount), currency: cur, transit_days: lines.transit_days || null, validity: valid, recommended: true, inclusions: inc }];
  (Array.isArray(lines.options) ? lines.options : []).forEach((o, i) => { if (num(o.amount) > 0) out.push({ id: String(o.id || (o.label || `option_${i + 1}`)).toLowerCase().replace(/[^a-z0-9]+/g, '_'), label: o.label || `Option ${i + 2}`, amount: num(o.amount), currency: cur, transit_days: o.transit_days || null, validity: valid, recommended: false, inclusions: Array.isArray(o.inclusions) ? o.inclusions : [] }); });
  return out;
}

module.exports = { validAt,
  // ── quotes ─────────────────────────────────────────────────────────────────────────
  requestQuote: wrap(async (req, res, c) => {
    const b = req.body || {}; const svc = CATALOGUE.find((s) => s.id === b.service || s.code === b.service_code);
    if (!svc) throw E('service', 'A valid service (or service_code) is required.');
    const origin = str(b.origin); const destination = str(b.destination);
    if (!origin) throw E('origin', 'The origin field is required.');
    if (!destination) throw E('destination', 'The destination field is required.');
    if (origin.toLowerCase() === destination.toLowerCase()) throw E('destination', 'The destination must differ from the origin.');
    let amount = 0; let status = 'Pending';
    if (b.vehicle_class) {
      const p = await price(origin, destination, str(b.vehicle_class), Array.isArray(b.addons) ? b.addons : []);
      amount = p.total; status = 'Approved';
    }
    const t = new Date();
    await sequelize.query('INSERT INTO quotations (number, customer_id, service, route, amount, margin, valid_until, status, created_at, updated_at) VALUES (:n,:c,:s,:r,:a,0,:v,:st,:t,:t)',
      { replacements: { n: code('QT'), c: c.id, s: svc.name.slice(0, 30), r: `${origin} → ${destination}`.slice(0, 120), a: amount, v: plusDays(7), st: status, t } });
    const row = await one('SELECT * FROM quotations WHERE customer_id=:c ORDER BY id DESC LIMIT 1', { c: c.id });
    if (str(b.notes)) await event(row.id, 'request', null, str(b.notes).slice(0, 255));
    ok(res, quoteView(row), status === 'Approved' ? 'Quote ready.' : 'Quote requested. Our team will price it shortly.', 201);
  }),

  listQuotes: wrap(async (req, res, c) => {
    await require('../../services/QuoteWorkflow').expireDue();
    const p = pageOf(req); const w = ['q.customer_id=:c', 'q.deleted_at IS NULL', "(q.workflow IS NULL OR q.workflow IN ('Sent to Customer','Customer Accepted','Customer Declined','Expired','Converted to Booking'))"]; const r = { c: c.id };
    if (req.query.status) { w.push('q.status=:s'); const st = str(req.query.status); r.s = st === 'Quoted' ? 'Approved' : st === 'Under Review' ? 'Under Review' : st; }
    const [{ n }] = await q(`SELECT COUNT(*) n FROM quotations q WHERE ${w.join(' AND ')}`, r);
    const rows = await q(`SELECT q.*, b.number booking_no FROM quotations q LEFT JOIN bookings b ON b.id = q.booking_id WHERE ${w.join(' AND ')} ORDER BY q.id DESC LIMIT ${p.per} OFFSET ${p.off}`, r);
    ok(res, { items: rows.map(quoteView), meta: { page: p.pg, per_page: p.per, total: Number(n), last_page: Math.max(1, Math.ceil(Number(n) / p.per)) } });
  }),

  getQuote: wrap(async (req, res, c) => {
    await require('../../services/QuoteWorkflow').expireDue();
    const r = await myQuote(req, c);
    const bk = r.booking_id ? await one('SELECT service FROM bookings WHERE id=:i', { i: r.booking_id }) : null;
    const quoteOnly = !!bk && ['Project & Heavy Lift', 'Specialised & Hazardous', 'Bulk Cargo'].includes(bk.service);
    const KIND = { negotiate: ['offer', 'customer'], request: ['request', 'customer'], quote: ['quote', 'staff'], revision: ['revision', 'customer'], accept: ['accept', 'customer'], decline: ['decline', 'customer'] };
    const events = (await q('SELECT kind, amount, note, created_at FROM quote_events WHERE quotation_id=:i ORDER BY id', { i: r.id })).map((e) => { const [kind, sender] = KIND[e.kind] || [e.kind, 'staff']; let note = e.note; if (quoteOnly && e.kind === 'request' && note) note = note.replace(/s·s[d.,]+s*kg$/i, '');   // the kg of a quote-only booking is server-derived: not shown to customers
      return { kind, sender, amount: e.amount === null ? null : num(e.amount), note, created_at: e.created_at }; });
    ok(res, { ...quoteView(r), events });
  }),

  /** Compare: the price of the same route in every vehicle class that has an Active tariff. */
  quoteOptions: wrap(async (req, res, c) => {
    const r = await myQuote(req, c); const [origin, destination] = String(r.route).split(' → ');
    const options = [];
    for (const [id, [name, cap]] of Object.entries(VEHICLE_CLASSES)) {
      try { const t = await findTariff(origin, destination, id); options.push({ vehicle_class: id, name, capacity_tonnes: cap, distance_km: t.distance_km, freight: num(t.base_rate) + num(t.per_km) * num(t.distance_km) }); } catch (e) { /* class not offered on this route */ }
    }
    // priced: options = the quoted price plus any alternatives staff added; vehicle_options = the tariff comparison by vehicle class
    ok(res, { quote_id: r.id, route: r.route, options: num(r.amount) > 0 ? quoteChoices(r) : options, vehicle_options: options });
  }),

  acceptQuote: wrap(async (req, res, c) => {
    const QW = require('../../services/QuoteWorkflow'); await QW.expireDue();
    const r = await myQuote(req, c);
    try { QW.assertCurrent(r, req.body && req.body.revision); } catch (e) { throw new ApiError(409, e.message, e.errors || {}, e.code || 'CONFLICT'); }
    const pick = req.body && (req.body.option_id || req.body.option);   // the customer chose one of the options: that price becomes the quote price
    if (pick && r.status === 'Approved') { const o = quoteChoices(r).find((x) => x.id === String(pick)); if (!o) throw new ApiError(422, 'Unknown option.', { option_id: ['Unknown option.'] }); if (o.amount !== num(r.amount)) {
      // keep the breakdown adding up to the chosen price: Standard lines + one line for the difference of the chosen option
      let ln = {}; try { ln = typeof r.lines === 'object' && r.lines ? r.lines : JSON.parse(r.lines || '{}'); } catch (e) { ln = {}; }
      const base = (ln.line_items || []).filter((x) => !String(x.code).endsWith('_option')); const std = base.reduce((t, x) => t + num(x.amount), 0);
      ln.line_items = [...base, { code: `${o.id}_option`, label: `${o.label} service`, amount: o.amount - std }]; ln.selected_option = o.id;
      await sequelize.query('UPDATE quotations SET amount=:a, lines=:l, updated_at=:t WHERE id=:i', { replacements: { a: o.amount, l: JSON.stringify(ln), t: new Date(), i: r.id } }); r.amount = o.amount; r.lines = JSON.stringify(ln);
    } }
    if (r.status !== 'Approved') throw conflict(r.status === 'Pending' || r.status === 'Under Review' ? 'This quote has not been priced yet.' : `This quote is already ${r.status.toLowerCase()}.`);
    if (String(r.valid_until) < today()) throw conflict('This quote has expired; request a new one.');
    // compare-and-set: two taps / two devices accept once
    const won = await sequelize.query("UPDATE quotations SET status='Accepted', updated_at=:t WHERE id=:i AND status='Approved' RETURNING id", { replacements: { t: new Date(), i: r.id }, type: 'SELECT' });
    if (!won.length) throw conflict('This quote is already accepted or no longer open.');
    const accepted = await QW.onAccepted(r, c);   // acceptance time + revision recorded; admin sees it in the quote history and dashboard
    // For the legacy customer-freight flow, accepting the priced quote is the customer's explicit
    // confirmation. Only then activate its linked shipment; the newer Bookings & Requests flow has
    // its own confirm and shipment actions.
    if (r.booking_id) {
      const booking = await require('../../models').Booking.findByPk(r.booking_id);
      const legacy = await one('SELECT scope FROM bookings WHERE id = :id', { id: r.booking_id });
      if (booking && legacy && legacy.scope && booking.status === 'Approved' && !(await require('../../services/Wallets').gate(booking.id)).blocked) await require('../../services/Workflow').approveBooking(booking, req.apiUser);
    }
    // New booking flow (manual pricing): the accepted quote sets the booking price, approves it and raises its invoice. Paying that invoice confirms the booking.
    if (r.booking_id && num(r.amount) > 0) {
      const bk = await one("SELECT * FROM bookings WHERE id=:i AND deleted_at IS NULL", { i: r.booking_id });
      if (bk && ['Pending', 'Under Review', 'Submitted'].includes(bk.status) && !bk.scope) {
        const t = new Date(); const cur = r.currency || bk.currency || 'XAF';
        await sequelize.transaction(async (tx) => {
          await sequelize.query("UPDATE bookings SET amount=:a, currency=:cu, status='Approved', approved_at=:t, updated_at=:t WHERE id=:i", { transaction: tx, replacements: { a: r.amount, cu: cur, t, i: bk.id } });
          await sequelize.query("UPDATE booking_pricing SET freight=:a, total=:a, currency=:cu, source='quote', updated_at=:t WHERE booking_id=:i AND is_current=:y", { transaction: tx, replacements: { a: r.amount, cu: cur, t, i: bk.id, y: true } });
          if (!(await one('SELECT id FROM invoices WHERE booking_id=:b AND deleted_at IS NULL', { b: bk.id }))) await sequelize.query('INSERT INTO invoices (number, customer_id, booking_id, issued_on, due_on, amount, paid, created_at, updated_at) VALUES (:n,:c,:b,:d,:due,:a,0,:t,:t)', { transaction: tx, replacements: { n: code('INV'), c: c.id, b: bk.id, d: today(), due: plusDays(7), a: r.amount, t } });
        });
        await require('../../services/FreightAdminSync').applyQuotePrice({ ...r, currency: cur }, null, true).catch((e) => console.error('[quote] booking pricing sync failed:', e.message));   // itemised price on the booking (admin Pricing & Charges)
        require('../../services/Notifier').notify(c.id, 'booking', 'Quote accepted', `Quote ${r.number} was accepted. Booking ${bk.number} is approved; pay the invoice to confirm it.`, { booking_id: bk.id, quote_id: r.id }).catch(() => {});
      }
    }
    if (r.booking_id) {
      const FS = require('../../services/FreightAdminSync');
      await FS.applyQuotePrice({ ...r, status: 'Accepted' }).catch(() => {});   // keep the booking price in step if the customer picked another option
      await FS.logEvent(r.booking_id, 'Quote accepted', `Quote ${r.number} accepted by the customer: ${num(r.amount)} ${r.currency || 'XAF'}.`, { id: null, name: c.name || 'Customer', role: 'customer', kind: 'quote' }).catch((e) => console.error('[quote] booking timeline entry failed:', e.message));
      await FS.raiseInvoiceIfReady(r.booking_id);   // international air/sea: invoice once the booking is also approved
    }
    ok(res, { ...quoteView({ ...r, status: 'Accepted' }), accepted_at: accepted.accepted_at, accepted_revision: accepted.revision }, 'Quote accepted.');
  }),

  declineQuote: wrap(async (req, res, c) => {
    const QW = require('../../services/QuoteWorkflow'); await QW.expireDue();
    let r = await myQuote(req, c);
    try { QW.assertCurrent(r, req.body && req.body.revision); } catch (e) { throw new ApiError(409, e.message, e.errors || {}, e.code || 'CONFLICT'); }
    if (['Accepted', 'Declined', 'Rejected'].includes(r.status)) throw conflict(`This quote is already ${r.status.toLowerCase()}.`);
    await setQuote(r.id, 'Declined'); const why = str((req.body || {}).reason); if (why) await event(r.id, 'decline', null, why.slice(0, 255));
    await QW.onDeclined(r, why);
    ok(res, quoteView({ ...r, status: 'Declined', response_reason: why || null }), 'Quote declined.');
  }),

  revisionQuote: wrap(async (req, res, c) => {
    const r = await myQuote(req, c); if (r.workflow) throw conflict('This quotation cannot be negotiated here. Accept or decline it, or request a new quotation.'); const note = str((req.body || {}).note);
    if (!note) throw E('note', 'Tell us what should change.');
    if (['Accepted', 'Declined', 'Rejected'].includes(r.status)) throw conflict(`This quote is already ${r.status.toLowerCase()}.`);
    await event(r.id, 'revision', null, note.slice(0, 255)); await setQuote(r.id, 'Under Review');
    ok(res, quoteView({ ...r, status: 'Under Review' }), 'Revision requested.');
  }),

  negotiateQuote: wrap(async (req, res, c) => {
    const r = await myQuote(req, c); if (r.workflow) throw conflict('This quotation cannot be negotiated here. Accept or decline it, or request a new quotation.'); const amt = Number((req.body || {}).offered_amount);
    if (!(amt > 0)) throw E('offered_amount', 'The offered amount must be a positive number.');
    if (r.status !== 'Approved') throw conflict('Only a priced quote can be negotiated.');
    if (num(r.amount) > 0 && amt >= num(r.amount)) throw E('offered_amount', 'The offer must be lower than the quoted amount; accept the quote instead.');
    await event(r.id, 'negotiate', amt, str(req.body.note || req.body.message || req.body.comment || req.body.reason || req.body.text || req.body.remarks).slice(0, 255)); await setQuote(r.id, 'Under Review');
    ok(res, quoteView({ ...r, status: 'Under Review' }), 'Offer sent for review.');
  }),

  // ── booking change requests ─────────────────────────────────────────────────────────
  cancelBooking: wrap(async (req, res, c) => {
    const reason = str((req.body || {}).reason); if (!reason) throw E('reason', 'A reason is required.');
    const bk = await myBooking(req, c);
    { const SAc = require('../../services/SmartAlert'); const off = await one('SELECT transporter_id, booking_status, customer_status FROM booking_offers WHERE booking_id=:b', { b: bk.id }).catch(() => null); if (SAc.isAssignedOffer(off)) throw conflict(SAc.CANCEL_LOCKED_TEXT); }   // enforced here too, not only hidden in the app
    await changeRequest(res, bk, 'Cancellation', reason, {}, async () => {   // also raise it in the admin cancellation workflow (approve / reject / refund)
      try { const Bk = require('../../services/BookingOps'); await Bk.requestCancellation(bk.id, { reason: 'Customer Requested', description: reason.slice(0, 1000) }, { user: { id: null, name: c.name || 'Customer', role: 'super_admin' }, system: true }); }
      catch (e) { if (e && e.status && e.status < 500) throw new ApiError(e.status, e.message, e.errors || {}); throw e; }
    });
  }),
  modifyBooking: wrap(async (req, res, c) => {
    const reason = str((req.body || {}).reason); if (!reason) throw E('reason', 'Describe the change you need.');
    const bk = await myBooking(req, c); const given = req.body.changes && typeof req.body.changes === 'object' ? req.body.changes : null;
    await changeRequest(res, bk, 'Modification', reason, {}, () => raiseModification(bk, c, reason, given || { special_instructions: `Customer change request: ${reason}`.slice(0, 500) }));
  }),
  rescheduleBooking: wrap(async (req, res, c) => {
    const d = str((req.body || {}).new_date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d))) throw E('new_date', 'A valid new_date (YYYY-MM-DD) is required.');
    if (d < today()) throw E('new_date', 'The new date cannot be in the past.');
    const target = str(req.body.target).toLowerCase() || 'pickup'; if (!['pickup', 'delivery'].includes(target)) throw E('target', 'The target must be pickup or delivery.');
    const slot = str(req.body.slot).slice(0, 30) || null;
    const bk = await myBooking(req, c); const why = str(req.body.reason) || `Reschedule ${target} to ${d}`;
    await changeRequest(res, bk, 'Reschedule', why, { target, new_date: d, slot }, () => raiseModification(bk, c, why, target === 'delivery' ? { expected_delivery_date: d } : { pickup_date: d }));
  }),
  changeRequests: wrap(async (req, res, c) => {
    const b = await myBooking(req, c);
    ok(res, await q('SELECT id, booking_id, change_type, reason, target, new_date, slot, status, fee, refund, created_at FROM booking_changes WHERE booking_id=:b AND deleted_at IS NULL ORDER BY id DESC', { b: b.id }));
  }),
  withdrawChange: wrap(async (req, res, c) => {
    const b = await myBooking(req, c); const id = parseInt(req.params.rid, 10) || 0;
    const r = await one('SELECT id, status, change_type FROM booking_changes WHERE id=:i AND booking_id=:b AND deleted_at IS NULL', { i: id, b: b.id }); if (!r) throw new ApiError(404, 'Change request not found.');
    if (r.status !== 'Requested') throw conflict(`Only an open request can be withdrawn (this one is ${r.status}).`);
    try { const m = await one("SELECT id FROM booking_modifications WHERE booking_id=:b AND status='Pending'", { b: b.id }); if (m && r.change_type !== 'Cancellation') await require('../../services/BookingOps').decideModification(b.id, m.id, 'reject', { note: 'Withdrawn by the customer' }, { user: { id: null, name: 'Customer', role: 'super_admin' } }); } catch (e) { /* already decided */ }
    if (r.change_type === 'Cancellation') { try { const x = await one("SELECT id FROM booking_cancellations WHERE booking_id=:b AND status='Pending'", { b: b.id }); if (x) await require('../../services/BookingOps').decideCancellation(b.id, 'reject', { note: 'Withdrawn by the customer' }, { user: { id: null, name: 'Customer', role: 'super_admin' } }); } catch (e) { /* admin side already decided */ } }
    await sequelize.query("UPDATE booking_changes SET status='Withdrawn', updated_at=:t WHERE id=:i", { replacements: { i: id, t: new Date() } });
    require('../../services/Notifier').notify(b.customer_id, 'booking', 'Request withdrawn', `Your change request for booking ${b.number} was withdrawn.`, { booking_id: b.id, change_id: id }).catch(() => {});
    ok(res, await one('SELECT id, booking_id, change_type, status FROM booking_changes WHERE id=:i', { i: id }), 'Request withdrawn.');
  }),

  // ── payments ───────────────────────────────────────────────────────────────────────
  /** The list of methods (array, unchanged) with the gateway mode in headers-free form: use GET /payments/mode for the object, or the `mode` field on every method. */
  async methods(req, res) {
    // only the methods valid for the currency being paid: ?currency=INR, or the currency of ?booking_id= / ?invoice_id= (no hint = all, as before)
    let want = String(req.query.currency || '').trim().toUpperCase();
    if (!want && req.apiUser && (req.query.booking_id || req.query.invoice_id)) { try { const cu = await customerOf(req.apiUser); if (req.query.booking_id) { const bk = await one('SELECT currency FROM bookings WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: parseInt(req.query.booking_id, 10) || 0, c: cu.id }); want = String((bk && bk.currency) || '').toUpperCase(); } else { want = String((await invCurrency(parseInt(req.query.invoice_id, 10) || 0)) || '').toUpperCase(); } } catch (e) { want = ''; } }
    const mode = PM.mode(); const data = METHODS.filter((m) => !want || !m.currencies || m.currencies.includes(want)).map((m) => ({ ...m, mode, sandbox: mode === 'test', collects: m.id === 'mobile_money' ? ['phone', 'operator'] : [] }));
    let wallet = { id: 'wallet', code: 'wallet', name: 'Wallet', label: 'Wallet', sub_label: 'Sign in to see your balance', icon: 'wallet', is_enabled: false, reason: 'Sign in to use your wallet.', balance: null, mode, sandbox: mode === 'test', collects: [] };
    if (req.apiUser) { try { const cu = await customerOf(req.apiUser); const w = await require('../../services/Wallets').get('customer', cu.id); const bal = num(w.balance); const wcur = String(w.currency || 'XAF').toUpperCase(); if (want && wcur !== want) { let conv = false; try { conv = (await require('../../services/Currencies').convert(1, want, wcur)) > 0; } catch (e) { conv = false; } if (!conv) { res.set('X-Payment-Mode', mode); return ok(res, mode === 'test' ? [{ ...wallet, reason: `No exchange rate from ${wcur} to ${want}.` }] : data); } } /* an XAF wallet cannot pay an INR booking unless a rate is configured */ const formatted = new Intl.NumberFormat('en').format(bal); wallet = { ...wallet, balance: bal, currency: w.currency || 'XAF', test_money: mode === 'test', sub_label: `Balance ${formatted} ${w.currency || 'XAF'}${mode === 'test' ? ' (test money)' : ''}`, is_enabled: bal > 0, reason: bal > 0 ? null : 'Your wallet balance is too low.' }; } catch (e) { wallet = { ...wallet, reason: 'Wallet is available to customer accounts only.', sub_label: 'Customers only' }; } }
    res.set('X-Payment-Mode', mode); ok(res, mode === 'test' ? [wallet] : [...data, wallet]);
  },
  mode(req, res) { const mode = PM.mode(); const pl = PM.providersFor(req.query.country); ok(res, { mode, sandbox: mode === 'test', operators: pl ? pl.map((x) => x.split('_')[0]) : PM.OPERATORS, checkout: 'none', note: mode === 'test' ? 'Test mode: no real money moves; payments settle immediately.' : 'Live mode.' }); },

  createIntent: wrap(async (req, res, c) => {
    const b = req.body || {}; let inv;
    if (b.invoice_id) inv = await one('SELECT * FROM invoices WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: parseInt(b.invoice_id, 10) || 0, c: c.id });
    else if (b.booking_id) {
      const bk = await one('SELECT * FROM bookings WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: parseInt(b.booking_id, 10) || 0, c: c.id });
      if (!bk) throw new ApiError(404, 'Booking not found.');
      if ((await require('../../services/FreightAdminSync').awaitingTransporter([bk.id])).has(Number(bk.id))) throw conflict('Your transporter has not confirmed yet. You can pay as soon as they do.');
      inv = await one('SELECT * FROM invoices WHERE booking_id=:b AND customer_id=:c AND deleted_at IS NULL ORDER BY id DESC', { b: bk.id, c: c.id });
      if (!inv && bk.source === 'air_freight') throw conflict('Payment opens after the provider confirms price and space.');
      if (!inv) {   // raise the invoice on demand (e.g. booking approved from the admin portal)
        const acc = require('../../services/Wallets').enforced() && await one("SELECT id FROM quotations WHERE booking_id=:b AND status='Accepted' AND deleted_at IS NULL", { b: bk.id });
        if (!acc && !['Approved', 'Confirmed', 'Shipment Created'].includes(bk.status)) throw conflict(`Booking is ${bk.status}; it can be paid once approved.`);
        if (!(num(bk.amount) > 0)) throw conflict('This booking has no price yet.');
        const t = new Date();
        await sequelize.query('INSERT INTO invoices (number, customer_id, booking_id, issued_on, due_on, amount, paid, created_at, updated_at) VALUES (:n,:c,:b,:d,:due,:a,0,:t,:t)', { replacements: { n: code('INV'), c: c.id, b: bk.id, d: today(), due: plusDays(7), a: bk.amount, t } });
        inv = await one('SELECT * FROM invoices WHERE booking_id=:b AND customer_id=:c AND deleted_at IS NULL ORDER BY id DESC', { b: bk.id, c: c.id });
      }
    }
    {   // nothing is payable until the chosen transporter confirms, however the payment was started
      const bid = b.booking_id && !b.invoice_id ? parseInt(b.booking_id, 10) : inv && inv.booking_id;
      if (bid && (await require('../../services/FreightAdminSync').awaitingTransporter([bid])).has(Number(bid))) throw conflict('Your transporter has not confirmed yet. You can pay as soon as they do.');
    }
    if (!inv) throw new ApiError(404, 'Invoice not found.');
    if (!METHOD_LABEL[b.method]) throw E('method', `The method must be one of: ${[...METHODS.map((m) => m.id), 'wallet'].join(', ')}.`);
    if (PM.mode() === 'test' && b.method !== 'wallet') throw E('method', 'Test mode: pay from the test wallet (method "wallet"). No card, Mobile Money or bank payment is taken.');
    { const mm = METHODS.find((m) => m.id === b.method); if (mm && mm.currencies) { const ic = String(await invCurrency(inv.id)).toUpperCase(); if (!mm.currencies.includes(ic)) throw E('method', `${mm.name} cannot be used to pay in ${ic}. Choose another method.`); } }
    // a payment is only created on an explicit confirm: the customer must have chosen the method and ticked "I accept the terms" (set PAYMENT_REQUIRE_TERMS=0 to switch this off)
    if (process.env.PAYMENT_REQUIRE_TERMS !== '0' && !(b.terms_accepted === true || b.terms_accepted === 'true' || b.terms_accepted === 1 || b.terms_accepted === '1')) throw E('terms_accepted', 'Accept the terms and confirm to pay. No payment was created.');
    const balance = num(inv.amount) - num(inv.paid);
    if (balance <= 0) throw new ApiError(409, 'This invoice is already fully paid.', { payment_status: ['paid'], balance_due: ['0'] }, 'ALREADY_PAID');   // the app treats ALREADY_PAID as success and refreshes GET /customer/bookings/{id}
    const amount = b.amount === undefined ? balance : Number(b.amount);
    if (!(amount > 0)) throw E('amount', 'The amount must be a positive number.');
    if (amount > balance) throw E('amount', `The amount cannot exceed the outstanding balance (${balance}).`);
    if (await one("SELECT id FROM payments WHERE invoice_id=:i AND status='Pending' AND deleted_at IS NULL", { i: inv.id })) throw new ApiError(409, 'A payment for this invoice is already awaiting confirmation.', { payment_status: ['payment_pending'] }, 'PAYMENT_PENDING');
    if (b.method === 'wallet') {
      const Wl = require('../../services/Wallets'); const number = code('PAY'); const w = await Wl.get('customer', c.id);
      let debit = amount; let fx = null;
      if (inv.booking_id) { const bkc = await one('SELECT currency FROM bookings WHERE id=:i', { i: inv.booking_id }); const bc = String((bkc && bkc.currency) || '').toUpperCase(); const wc = String(w.currency || 'XAF').toUpperCase(); if (bc && wc !== bc) { try { debit = await require('../../services/Currencies').convert(amount, bc, wc); } catch (e) { throw new ApiError(422, `Your wallet is in ${wc} but this booking is in ${bc}, and no exchange rate is configured. Pay with another method.`, { method: [`Wallet currency (${wc}) does not match the booking (${bc}).`] }); } fx = { from: bc, to: wc, rate: Math.round((debit / amount) * 1e6) / 1e6, converted_amount: debit }; } }
      if (num(w.balance) < debit) throw new ApiError(422, `Your wallet balance (${num(w.balance)} ${w.currency || 'XAF'}) is too low for this payment (${debit} ${w.currency || 'XAF'} needed${fx ? ` for ${amount} ${fx.from}` : ''}).`, { amount: [`Insufficient wallet balance (${num(w.balance)}).`], balance: [String(num(w.balance))], amount_needed: [String(debit)], currency: [w.currency || 'XAF'] }, 'INSUFFICIENT_BALANCE');
      try { await Wl.move('customer', c.id, 'debit', debit, { bookingId: inv.booking_id || null, source: 'payment', reference: number, original: fx ? { amount, currency: fx.from } : null, actor: { id: req.apiUser.id, name: c.name, role: 'customer' }, note: `Payment of invoice ${inv.number}${fx ? ` (converted ${amount} ${fx.from} at ${fx.rate} ${fx.to}/${fx.from})` : ''}` }); } catch (e) { throw new ApiError(e.status || 409, e.message, e.errors || {}); }
      await sequelize.query("INSERT INTO payments (number, invoice_id, customer_id, method, amount, currency, fee, paid_on, status, created_at, updated_at) VALUES (:n,:i,:c,'Wallet',:a,:cur,0,:d,'Success',:t,:t)", { replacements: { cur: fx ? fx.from : (w.currency || 'XAF'), n: number, i: inv.id, c: c.id, a: amount, d: today(), t: new Date() } });
      const M = require('../../models'); await require('../../services/Billing').recalc(await M.Invoice.findByPk(inv.id));
      if (inv.booking_id) await require('../../services/FreightAdminSync').logEvent(inv.booking_id, 'Wallet payment', `Paid ${amount} ${fx ? fx.from : w.currency || 'XAF'}${fx ? ` (${debit} ${fx.to} at ${fx.rate})` : ''} from wallet (${number}).`, { id: req.apiUser.id, name: c.name || 'Customer', role: 'customer', kind: 'payment' }).catch(() => {});
      const row = await one('SELECT * FROM payments WHERE number=:n', { n: number }); const after = await Wl.get('customer', c.id); await notifyPayment(c, inv, row, true);
      return ok(res, { ...(await payFull(row)), status: 'succeeded', payment_status: 'Paid', fx_conversion: fx, mode: PM.mode(), test_payment: PM.mode() === 'test', test_money: PM.mode() === 'test', checkout_url: null, wallet_balance: num(after.balance), receipt_url: `/api/v1/customer/payments/${row.id}/receipt` }, PM.mode() === 'test' ? 'Paid from wallet (test money).' : 'Paid from wallet.', 201);
    }
    // Test mode settles card / mobile money immediately. A bank transfer is NEVER auto-paid: it stays Pending until the back office verifies the deposit (Payments > mark Success).
    const fake = FAKE_PAYMENTS() && b.method !== 'bank_transfer'; let payer = null;
    if (b.method === 'mobile_money') {   // no hosted gateway page exists, so the payer number and operator are collected here
      const fe = {}; const op = str(b.operator).toLowerCase(); const ph = str(b.phone).replace(/[\s-]/g, '');
      if (b.phone !== undefined || b.operator !== undefined || process.env.PAYMENT_REQUIRE_PAYER === '1') {
        if (!/^\+?\d{9,15}$/.test(ph)) fe.phone = ['Enter a valid mobile money number (digits, optional leading +).'];
        if (!['airtel', 'moov', 'mtn', 'orange'].includes(op)) fe.operator = ['The operator must be one of: airtel, moov, mtn, orange.'];
      }
      if (Object.keys(fe).length) throw new ApiError(422, 'The given data was invalid.', fe);
      if (ph) payer = { phone: ph, operator: op };
    }
    const t = new Date();
    await sequelize.query("INSERT INTO payments (number, invoice_id, customer_id, method, amount, fee, paid_on, status, created_at, updated_at) VALUES (:n,:i,:c,:m,:a,0,:d,:st,:t,:t)",
      { replacements: { n: code('PAY'), i: inv.id, c: c.id, m: METHOD_LABEL[b.method], a: amount, d: today(), st: fake ? 'Success' : 'Pending', t } });
    if (fake) { const M = require('../../models'); await require('../../services/Billing').recalc(await M.Invoice.findByPk(inv.id)); }   // settles the invoice; full payment confirms the booking
    const row = await one('SELECT * FROM payments WHERE customer_id=:c ORDER BY id DESC LIMIT 1', { c: c.id });
    if (fake) await notifyPayment(c, inv, row, true);
    const extra = { test_payment: fake, mode: PM.mode(), checkout_url: null, payer };   // no hosted checkout page exists yet: card/mobile money settle in-app (test) or are confirmed by the back office
    if (b.method === 'bank_transfer') { extra.bank_details = PM.bank(); extra.reference = row.number; }
    ok(res, { ...(await payFull(row)), ...extra }, fake ? 'Test payment successful.' : 'Payment initiated; awaiting confirmation.', 201);
  }),

  /** Terms / declaration acceptance before payment; recorded in the booking history. */
  declarations: wrap(async (req, res, c) => {
    const bk = await myBooking(req, c); const b = req.body || {};
    if (!(b.accepted === true || b.accepted === 'true' || b.accepted === 1 || b.accepted === '1')) throw E('accepted', 'You must accept the declaration to continue.');
    await sequelize.query("INSERT INTO booking_status_history (booking_id, kind, from_status, to_status, action, remarks, user_name, user_role, ip_address, created_at) VALUES (:b,'declaration',:s,:s,'Terms accepted',:r,:u,'customer',:ip,:t)", { replacements: { b: bk.id, s: bk.status, r: str(b.note).slice(0, 500) || 'Customer accepted the terms and declaration.', u: c.name || null, ip: req.ip || null, t: new Date() } });
    ok(res, { booking_id: bk.id, accepted: true, accepted_at: new Date().toISOString() }, 'Declaration accepted.', 201);
  }),

  /** POST /customer/bookings/:id/info-response {message}: the customer answers an "Additional information required" request (upload any files first via /customer/freight/bookings/:id/documents); the booking goes back to Under Review. */
  infoResponse: wrap(async (req, res, c) => {
    const bk = await myBooking(req, c); const msg = str((req.body || {}).message).slice(0, 2000);
    if (bk.status !== 'Additional Information Required') throw conflict(`No information is being requested for this booking (status: ${bk.status}).`);
    if (!msg) throw E('message', 'Enter your answer to the information request.');
    const t = new Date();
    await sequelize.query("UPDATE bookings SET status='Under Review', approval_status='Not Submitted', updated_at=:t WHERE id=:b", { replacements: { b: bk.id, t } });
    await sequelize.query("UPDATE booking_reviews SET status='Resolved', resolved_at=:t WHERE booking_id=:b AND kind='info_request' AND status='Open'", { replacements: { b: bk.id, t } }).catch(() => {});
    await sequelize.query("INSERT INTO booking_status_history (booking_id, kind, from_status, to_status, action, remarks, user_name, user_role, created_at) VALUES (:b,'status',:f,'Under Review','Information provided by customer',:r,:u,'customer',:t)", { replacements: { b: bk.id, f: bk.status, r: msg, u: c.name || 'Customer', t } });
    ok(res, { booking_id: bk.id, status: 'Under Review' }, 'Thanks. Your answer was sent and the booking is back under review.');
  }),

  /** Booking Confirmation screen: GET /customer/bookings/:id/confirmation */
  confirmation: wrap(async (req, res, c) => {
    const b = await myBooking(req, c);
    const [tot] = await q('SELECT COALESCE(SUM(i.amount),0) a, COALESCE(SUM(i.paid),0) p, COUNT(i.id) n FROM invoices i LEFT JOIN shipments s ON s.id = i.shipment_id WHERE (i.booking_id=:b OR s.booking_id=:b) AND i.deleted_at IS NULL', { b: b.id });
    const pay = await one("SELECT p.* FROM payments p JOIN invoices i ON i.id = p.invoice_id LEFT JOIN shipments s ON s.id = i.shipment_id WHERE (i.booking_id=:b OR s.booking_id=:b) AND p.status='Success' AND p.deleted_at IS NULL ORDER BY p.id DESC", { b: b.id });
    const tr = await one('SELECT vehicle_type FROM booking_transport_requirements WHERE booking_id=:i', { i: b.id });
    const paid = num(tot.p); const total = num(b.amount); const owed = Number(tot.n) > 0 ? num(tot.a) : total;
    let ps = String(b.payment_status || 'Unpaid'); if (!/^refund/i.test(ps) && Number(tot.n) > 0) ps = num(tot.a) > 0 && paid >= num(tot.a) ? 'Paid' : paid > 0 ? 'Partially Paid' : 'Unpaid';
    ok(res, {
      booking_kind: ({ warehousing: 'warehousing', parcel_express: 'parcel', express_courier: 'parcel' })[(CATALOGUE.find((x) => x.name === b.service) || {}).id] || 'freight', route_label: b.service === 'Warehousing' ? `${b.destination}, ${b.origin}` : `${b.origin} → ${b.destination}`,
      booking_id: b.id, booking_number: b.number, number: b.number, status: b.status, payment_status: ps.toLowerCase().replace(/\s+/g, '_'),
      service: b.service, origin: b.origin, destination: b.destination, route: { origin: b.origin, destination: b.destination }, pickup_date: b.pickup_date, vehicle: (tr && tr.vehicle_type) || b.load_type || null,
      currency: b.currency || 'XAF', total, amount_paid: paid, balance_due: Math.max(0, owed - paid), confirmed_at: iso(b.updated_at),
      receipt: pay ? { id: pay.id, receipt_no: `RCT-${pay.number}`, payment_number: pay.number, method: pay.method, amount: num(pay.amount), currency: b.currency || 'XAF', paid_at: iso(pay.updated_at || pay.created_at), receipt_url: `/api/v1/customer/payments/${pay.id}/receipt` } : null,
    });
  }),

  getPayment: wrap(async (req, res, c) => ok(res, await payFull(await myPayment(req, c)))),

  retryPayment: wrap(async (req, res, c) => {
    const p = await myPayment(req, c);
    if (PM.mode() === 'test') throw conflict('Test mode: start a new payment from the test wallet instead.');
    if (p.status !== 'Failed') throw conflict(`Only a failed payment can be retried (this one is ${p.status.toLowerCase()}).`);
    await sequelize.query("UPDATE payments SET status='Pending', paid_on=:d, updated_at=:t WHERE id=:i", { replacements: { d: today(), t: new Date(), i: p.id } });
    ok(res, await payFull({ ...p, status: 'Pending' }), 'Payment retried; awaiting confirmation.');
  }),

  receipt: wrap(async (req, res, c) => {
    const p = await myPayment(req, c);
    if (p.status !== 'Success') throw conflict('A receipt is available only for successful payments.');
    const inv = await one('SELECT number, amount, paid, booking_id FROM invoices WHERE id=:i', { i: p.invoice_id }); const currency = await invCurrency(p.invoice_id);
    const bk = inv.booking_id ? await one('SELECT number FROM bookings WHERE id=:i', { i: inv.booking_id }) : null;
    const paidFrom = await require('../../services/Wallets').paymentDebit(p.number);
    ok(res, { ...paidFrom, receipt_no: `RCT-${p.number}`, paid_at: payView(p).paid_at, currency, amount: num(p.amount), status: 'Paid', booking_number: bk ? bk.number : null, payment: { ...payView(p), currency }, invoice: { number: inv.number, total: num(inv.amount), paid: num(inv.paid), currency }, customer: { id: c.id, name: c.name, code: c.code } });
  }),
};
module.exports.createBookingQuote = createBookingQuote;
