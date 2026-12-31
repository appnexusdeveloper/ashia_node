'use strict';
/**
 * Storage booking workflow: request → validation → quote → acceptance + capacity hold → verified payment → active → closed.
 * The backend alone moves a booking between states; every move is written to wms_booking_events.
 */
const crypto = require('node:crypto');
const C = require('./core');
const S = require('./spec');
const B = require('./billing');
const Inv = require('./inventory');
const { q, one, val, run, tx, insert, update, ts, today, bad, conflict, notFound, audit } = C;

const SERVICE_MODELS = ['storage', 'fulfilment', 'crossdock', 'bonded'];
const HOLDING = "('AWAITING_PAYMENT','CONFIRMED','ACTIVE','CLOSING')";
const money = (n) => Math.round(Number(n) * 100) / 100;

/** Business-policy values are configured in Warehouse Settings (wms_settings), never hard-coded per booking. */
const DEFAULTS = { booking_hold_hours: 24, quote_valid_days: 7, deposit_pct: 100, dual_approval_units: 100, block_release_on_overdue: 0, restricted_goods: '' };
async function setting(key) {
  const v = await val('SELECT svalue FROM wms_settings WHERE skey=:k AND deleted_at IS NULL', { k: key });
  if (v === null || v === undefined || v === '') return DEFAULTS[key];
  return typeof DEFAULTS[key] === 'number' ? (Number.isFinite(Number(v)) ? Number(v) : DEFAULTS[key]) : String(v);
}

async function event(t, b, to, note, user) {
  await insert('wms_booking_events', { booking_id: b.id, from_status: b.status, to_status: to, note: note || null, user_id: user?.id || null }, t);
  b.status = to;
}
/** Takes the warehouse row's write lock so two concurrent holds are serialised (PostgreSQL and SQLite). */
const lockWarehouse = (id, t) => run('UPDATE warehouses SET updated_at=:n WHERE id=:i', { n: ts(), i: id }, t);
async function load(id, t, scope = {}) {
  const b = await one(`SELECT * FROM wms_bookings WHERE id=:i AND deleted_at IS NULL${scope.customerId ? ' AND customer_id=:c' : ''}`, { i: id, c: scope.customerId }, t);
  if (!b) throw notFound('Booking not found.');
  return b;
}

/** Expired, unpaid holds release their capacity. */
async function expireHolds(t) {
  const rows = await q("SELECT * FROM wms_bookings WHERE status='AWAITING_PAYMENT' AND hold_expires_at < :n AND deleted_at IS NULL", { n: ts() }, t);
  for (const b of rows) { await event(t, b, 'EXPIRED', 'Capacity hold expired before payment.'); await update('wms_bookings', b.id, { status: 'EXPIRED' }, t); }
  return rows.length;
}

/** usable = configured leaf locations (else registered capacity); committed = overlapping bookings + stock not covered by a booking. */
async function capacity(warehouseId, start, end, t, excludeId = 0) {
  const w = await one('SELECT capacity FROM warehouses WHERE id=:i', { i: warehouseId }, t);
  const leaf = Number(await val('SELECT COALESCE(SUM(capacity),0) FROM wms_locations l WHERE l.warehouse_id=:i AND l.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM wms_locations c WHERE c.parent_id=l.id AND c.deleted_at IS NULL)', { i: warehouseId }, t));
  const usable = leaf || Number(w?.capacity) || 0;
  const booked = Number(await val(`SELECT COALESCE(SUM(quantity),0) FROM wms_bookings WHERE warehouse_id=:w AND id != :x AND deleted_at IS NULL AND status IN ${HOLDING}
      AND (status != 'AWAITING_PAYMENT' OR hold_expires_at >= :n) AND start_date <= :e AND end_date >= :s`, { w: warehouseId, x: excludeId, n: ts(), s: start, e: end }, t));
  const unbooked = Number(await val('SELECT COALESCE(SUM(s.quantity),0) FROM wms_stock s LEFT JOIN wms_receipts r ON r.id=s.receipt_id WHERE s.warehouse_id=:w AND s.deleted_at IS NULL AND r.storage_booking_id IS NULL', { w: warehouseId }, t));
  return { usable, committed: booked + unbooked, free: Math.max(0, usable - booked - unbooked) };
}

async function detail(id, scope = {}) {
  const b = await C.get('wms_bookings', id, scope);
  b.events = await q('SELECT from_status, to_status, note, created_at FROM wms_booking_events WHERE booking_id=:i ORDER BY id', { i: id });
  b.payments = await q('SELECT id, gateway_ref, amount, currency, method, status, created_at FROM wms_payments WHERE booking_id=:i AND deleted_at IS NULL ORDER BY id', { i: id });
  b.deposit_balance = money(Number(b.amount_paid) - Number(b.amount_applied) - Number(b.amount_refunded));
  return b;
}

async function create(body, user, scope = {}) {
  const d = C.coerce(S.T.wms_bookings, { ...body, customer_id: scope.customerId || body.customer_id });
  if (!SERVICE_MODELS.includes(d.service_model)) throw bad('Choose a service model: ' + SERVICE_MODELS.join(', '), { service_model: 'Invalid.' });
  if (!(d.quantity >= 1)) throw bad('Quantity must be at least 1.', { quantity: 'Invalid.' });
  if (d.start_date < today()) throw bad('The start date cannot be in the past.', { start_date: 'Past date.' });
  if (d.end_date < d.start_date) throw bad('The end date must be on or after the start date.', { end_date: 'Invalid.' });
  if (!(await one('SELECT id FROM customers WHERE id=:i AND deleted_at IS NULL', { i: d.customer_id }))) throw bad('Unknown customer.', { customer_id: 'Invalid.' });
  if (!(await one('SELECT id FROM warehouses WHERE id=:i AND deleted_at IS NULL', { i: d.warehouse_id }))) throw bad('Unknown warehouse.', { warehouse_id: 'Invalid.' });
  // only request fields are taken from the caller: status, price, payment and hold fields are backend-owned
  const keep = ['warehouse_id', 'customer_id', 'core_booking_id', 'service_model', 'goods', 'quantity', 'weight', 'declared_value', 'start_date', 'end_date', 'needs_cold', 'pickup_required'];
  const row = Object.fromEntries(keep.filter((k) => d[k] !== undefined).map((k) => [k, d[k]]));
  const id = await tx(async (t) => {
    const ref = await C.seqNo('STB', 'wms_bookings');
    const nid = await insert('wms_bookings', { ...row, ref_no: ref, status: 'SUBMITTED', created_by: user?.id }, t);
    await insert('wms_booking_events', { booking_id: nid, to_status: 'SUBMITTED', user_id: user?.id }, t);
    return nid;
  });
  await audit(user, 'create', 'wms_bookings', id, row);
  return detail(id);
}

/** Stage 2: restricted goods, suitability, customer eligibility, warehouse status and capacity. */
async function validate(b, t) {
  const why = [];
  const w = await one('SELECT * FROM warehouses WHERE id=:i', { i: b.warehouse_id }, t);
  if (!w || w.reg_status !== 'Active') why.push('The warehouse is not active.');
  const c = await one('SELECT status, kyc_status FROM customers WHERE id=:i', { i: b.customer_id }, t);
  if (!c || /suspend|block|inactive/i.test(c.status || '') || /reject/i.test(c.kyc_status || '')) why.push('The customer account is not eligible to book.');
  if (b.service_model === 'bonded' && w?.wtype !== 'bonded') why.push('Bonded storage needs a bonded warehouse.');
  if (w?.wtype === 'bonded' && b.service_model !== 'bonded') why.push('A bonded warehouse only accepts bonded bookings.');
  if (Number(b.needs_cold) && w?.wtype !== 'cold' && !Number(w?.temp_control)) why.push('These goods need temperature-controlled storage.');
  const banned = String(await setting('restricted_goods')).split(',').map((x) => x.trim().toLowerCase()).filter(Boolean).filter((x) => String(b.goods).toLowerCase().includes(x));
  if (banned.length) why.push('Restricted goods: ' + banned.join(', ') + '.');
  const bond = await require('./controls').bondExpiry(b.warehouse_id, t);
  if (bond && b.end_date > bond) why.push(`The warehouse bond licence expires ${bond}, before the end of the booking.`);
  const cap = await capacity(b.warehouse_id, b.start_date, b.end_date, t, b.id);
  if (cap.free < b.quantity) why.push(`Not enough capacity: ${cap.free} unit(s) free, ${b.quantity} requested.`);
  return why;
}

/** Itemised price from the configured rate cards; the rates used are saved with the quote. */
async function priceLines(b, extras) {
  const days = Math.round((new Date(b.end_date) - new Date(b.start_date)) / 864e5) + 1;
  const tons = (Number(b.weight) || 0) / 1000;
  const basis = { unit_day: b.quantity * days, unit_month: (b.quantity * days) / 30, ton_day: tons * days, ton_month: (tons * days) / 30, per_receipt: 1, per_dispatch: 1, per_unit_in: b.quantity, per_unit_out: b.quantity, flat: 1 };
  const lines = [];
  for (const r of await B.pickRules(b.customer_id, b.warehouse_id)) {
    const perDay = { unit_day: b.quantity, unit_month: b.quantity / 30, ton_day: tons, ton_month: tons / 30 }[r.basis];
    const billable = Math.max(Number(r.min_days) || 0, days - (Number(r.free_days) || 0));
    const qty = Math.round((perDay !== undefined ? perDay * billable : basis[r.basis] || 0) * 1000) / 1000; if (!(qty > 0)) continue;
    const amount = money(Math.max(Number(r.min_charge) || 0, qty * Number(r.rate)));
    const discount = money((amount * (r.discount_pct || 0)) / 100);
    const tax = money(((amount - discount) * (r.tax_pct || 0)) / 100);
    lines.push({ description: `${r.name} (${r.basis.replace(/_/g, ' ')})`, quantity: qty, unit_price: Number(r.rate), amount, discount, tax, rate_id: r.id, rate_updated_at: r.updated_at, currency: r.currency });
  }
  for (const e of extras || []) { const a = money(e.amount); if (!e.description || !(a > 0)) throw bad('Extra charges need a description and positive amount.', { extras: 'Invalid.' }); lines.push({ description: String(e.description).slice(0, 120), quantity: 1, unit_price: a, amount: a, discount: 0, tax: 0 }); }
  return lines;
}

async function quote(id, body, user, scope = {}) {
  const b = await load(id, undefined, scope);
  if (!['SUBMITTED', 'QUOTED'].includes(b.status)) throw conflict(`A ${b.status} booking cannot be quoted.`);
  const why = await validate(b);
  if (why.length) {
    await tx(async (t) => { await event(t, b, 'REJECTED', why.join(' '), user); await update('wms_bookings', id, { status: 'REJECTED', reasons: why.join(' ') }, t); });
    return detail(id);
  }
  const lines = await priceLines(b, scope.customerId ? [] : body.extras);       // customers cannot add their own lines
  if (!lines.length) throw conflict('No rate card applies to this warehouse. Add a pricing rule under Warehouse Billing first.');
  const currencies = [...new Set(lines.map((l) => l.currency).filter(Boolean))];
  if (currencies.length > 1) throw conflict('The applicable rate cards use different currencies; fix the pricing rules.');
  const total = money(lines.reduce((a, l) => a + l.amount - l.discount + l.tax, 0));
  const expires = ts(new Date(Date.now() + (await setting('quote_valid_days')) * 864e5));
  await tx(async (t) => {
    await event(t, b, 'QUOTED', `Quote v${b.quote_version + 1}: ${total}`, user);
    await update('wms_bookings', id, { status: 'QUOTED', quote: JSON.stringify(lines), quote_version: b.quote_version + 1, quote_total: total, currency: currencies[0] || 'XAF', quote_expires_at: expires }, t);
  });
  await Inv.notify(b.customer_id, 'Storage quotation', `${b.ref_no}: ${total} ${currencies[0] || 'XAF'}.`);
  await audit(user, 'quote', 'wms_bookings', id, { total, version: b.quote_version + 1 });
  return detail(id);
}

/** Stages 4-5: acceptance revalidates capacity and creates an expiring hold. Retrying returns the same hold. */
async function accept(id, body, user, scope = {}) {
  const first = await load(id, undefined, scope);
  if (first.status === 'AWAITING_PAYMENT') return detail(id);
  await tx(async (t) => {
    await lockWarehouse(first.warehouse_id, t); await expireHolds(t);
    const b = await load(id, t, scope);
    if (b.status === 'AWAITING_PAYMENT') return;
    if (b.status !== 'QUOTED') throw conflict(`A ${b.status} booking cannot be accepted.`);
    if (!(await one('SELECT id FROM wms_bookings WHERE id=:i AND quote_expires_at >= :n', { i: id, n: ts() }, t))) throw conflict('The quote has expired. Request a new quote.');
    if (body.quote_version !== undefined && Number(body.quote_version) !== Number(b.quote_version)) throw conflict('The quote changed. Review the latest version before accepting.');
    const cap = await capacity(b.warehouse_id, b.start_date, b.end_date, t, b.id);
    if (cap.free < b.quantity) throw conflict(`Capacity is no longer available (${cap.free} unit(s) free). Choose another date or warehouse.`);
    const hold = ts(new Date(Date.now() + (await setting('booking_hold_hours')) * 3600e3));
    const payRef = 'WPR-' + crypto.randomBytes(6).toString('hex').toUpperCase();
    await event(t, b, 'ACCEPTED', `Quote v${b.quote_version} accepted`, user);
    await event(t, b, 'CAPACITY_HELD', `${b.quantity} unit(s) held until ${hold} UTC`, user);
    await event(t, b, 'AWAITING_PAYMENT', `Payment reference ${payRef}`, user);
    await update('wms_bookings', id, { status: 'AWAITING_PAYMENT', accepted_at: ts(), hold_expires_at: hold, payment_ref: payRef, payment_status: 'INITIATED' }, t);
  });
  await audit(user, 'accept', 'wms_bookings', id, {});
  return detail(id);
}

/** Records a payment claim. It stays PENDING until verified by finance or a signed gateway callback. */
async function submitPayment(id, { gateway_ref, amount, method }, user, scope = {}) {
  const ref = String(gateway_ref || '').trim().slice(0, 100); const a = money(amount);
  if (!ref) throw bad('The transaction reference is required.', { gateway_ref: 'Required.' });
  if (!(a > 0)) throw bad('Amount must be positive.', { amount: 'Invalid.' });
  await tx(async (t) => {
    await expireHolds(t);
    const b = await load(id, t, scope);
    const prior = await one('SELECT booking_id FROM wms_payments WHERE gateway_ref=:r', { r: ref }, t);
    if (prior) { if (Number(prior.booking_id) !== Number(id)) throw conflict('That transaction reference was already used.'); return; }
    if (b.status !== 'AWAITING_PAYMENT') throw conflict(`A ${b.status} booking is not awaiting payment.`);
    await insert('wms_payments', { booking_id: id, customer_id: b.customer_id, gateway_ref: ref, amount: a, currency: b.currency, method: String(method || 'Bank Transfer').slice(0, 30), status: 'PENDING', source: scope.customerId ? 'customer' : 'staff' }, t);
    await update('wms_bookings', id, { payment_status: 'PENDING' }, t);
  });
  return detail(id, scope);
}

async function confirm(t, b, note, user, patch) {
  await event(t, b, 'CONFIRMED', note, user);
  await update('wms_bookings', b.id, { status: 'CONFIRMED', confirmed_at: ts(), ...patch }, t);
  if (!(await one('SELECT id FROM wms_customers WHERE warehouse_id=:w AND customer_id=:c', { w: b.warehouse_id, c: b.customer_id }, t))) await insert('wms_customers', { warehouse_id: b.warehouse_id, customer_id: b.customer_id, status: 'Active' }, t);
}

/** Server-side verification of one PENDING payment (finance user, or `source: gateway` from the signed webhook). */
async function settlePayment(paymentId, approve, user) {
  const p = await one('SELECT * FROM wms_payments WHERE id=:i AND deleted_at IS NULL', { i: paymentId });
  if (!p) throw notFound('Payment not found.');
  await tx(async (t) => {
    const b = await load(p.booking_id, t);
    await lockWarehouse(b.warehouse_id, t);
    const cur = await one('SELECT status FROM wms_payments WHERE id=:i', { i: p.id }, t);
    if (cur.status !== 'PENDING') { if ((cur.status === 'VERIFIED') === approve) return; throw conflict(`Payment is already ${cur.status}.`); }
    if (!approve) { await update('wms_payments', p.id, { status: 'FAILED', verified_by: user?.id }, t); await update('wms_bookings', b.id, { payment_status: 'FAILED' }, t); return; }
    const required = money((Number(b.quote_total) * (await setting('deposit_pct'))) / 100);
    const paid = money(Number(b.amount_paid) + Number(p.amount));
    if (Number(p.amount) > money(Number(b.quote_total) - Number(b.amount_paid))) throw conflict('Payment exceeds the amount due on this booking.');
    await update('wms_payments', p.id, { status: 'VERIFIED', verified_by: user?.id }, t);
    // money is always recorded; the booking is only confirmed if it still has (or can regain) its capacity
    let canConfirm = b.status === 'AWAITING_PAYMENT' && paid >= required;
    if (b.status === 'EXPIRED' && paid >= required) canConfirm = (await capacity(b.warehouse_id, b.start_date, b.end_date, t, b.id)).free >= b.quantity;
    const patch = { amount_paid: paid, payment_status: 'VERIFIED' };
    if (canConfirm) await confirm(t, b, `Payment ${p.gateway_ref} verified`, user, patch);
    else await update('wms_bookings', b.id, patch, t);
  });
  await audit(user, approve ? 'payment_verified' : 'payment_rejected', 'wms_payments', p.id, { gateway_ref: p.gateway_ref, amount: p.amount });
  return detail(p.booking_id);
}
async function verifyPayment(paymentId, body, user) {
  await C.need(user, 'billing', 'w');
  return settlePayment(paymentId, body.approve !== false && body.approve !== 'false', user);
}

/** Gateway callback: HMAC-SHA256 of the raw body in X-Signature; amount, currency and reference are checked; duplicates are harmless. */
async function gatewayCallback(signature, raw, body) {
  const secret = process.env.WMS_PAYMENT_SECRET;
  if (!secret) throw new C.WmsError(503, 'The warehouse payment gateway is not configured.');
  const expect = crypto.createHmac('sha256', secret).update(raw || Buffer.alloc(0)).digest('hex');
  const got = String(signature || '');
  if (got.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expect))) throw new C.WmsError(401, 'Invalid signature.');
  const b = await one('SELECT * FROM wms_bookings WHERE payment_ref=:r AND deleted_at IS NULL', { r: String(body.reference || '') });
  if (!b) throw notFound('Unknown payment reference.');
  const ref = String(body.transaction_id || '').slice(0, 100); if (!ref) throw bad('transaction_id is required.', { transaction_id: 'Required.' });
  if (String(body.currency) !== String(b.currency)) throw conflict('Currency does not match the booking.');
  let p = await one('SELECT * FROM wms_payments WHERE gateway_ref=:r', { r: ref });
  if (p && Number(p.booking_id) !== Number(b.id)) throw conflict('That transaction reference belongs to another booking.');
  if (p && money(p.amount) !== money(body.amount)) throw conflict('Amount does not match the recorded transaction.');
  if (!p) {
    if (!(money(body.amount) > 0)) throw bad('Amount must be positive.', { amount: 'Invalid.' });
    const pid = await insert('wms_payments', { booking_id: b.id, customer_id: b.customer_id, gateway_ref: ref, amount: money(body.amount), currency: b.currency, method: 'Gateway', status: 'PENDING', source: 'gateway' });
    p = { id: pid, status: 'PENDING' };
  }
  if (p.status === 'PENDING') await settlePayment(p.id, body.status === 'success', null);
  return { accepted: true, booking: b.ref_no };
}

async function approveCredit(id, { note }, user) {
  await C.need(user, 'billing', 'a');
  if (!note || String(note).trim().length < 5) throw bad('Record the basis of the credit approval.', { note: 'Required.' });
  await tx(async (t) => {
    await expireHolds(t);
    const b = await load(id, t);
    if (b.status !== 'AWAITING_PAYMENT') throw conflict(`A ${b.status} booking is not awaiting payment.`);
    await confirm(t, b, 'Credit approved: ' + note, user, { payment_status: 'CREDIT' });
  });
  await audit(user, 'credit_approval', 'wms_bookings', id, { note });
  return detail(id);
}

async function cancel(id, { reason }, user, scope = {}) {
  await tx(async (t) => {
    const b = await load(id, t, scope);
    if (!['SUBMITTED', 'QUOTED', 'AWAITING_PAYMENT', 'CONFIRMED'].includes(b.status)) throw conflict(`A ${b.status} booking cannot be cancelled.`);
    if (await one("SELECT id FROM wms_receipts WHERE storage_booking_id=:i AND status != 'Rejected' AND deleted_at IS NULL", { i: id }, t)) throw conflict('Goods are already inbound against this booking.');
    await event(t, b, 'CANCELLED', reason, user);
    await update('wms_bookings', id, { status: 'CANCELLED' }, t);
  });
  await audit(user, 'cancel', 'wms_bookings', id, { reason });
  return detail(id);
}

async function refund(id, { amount, reason }, user) {
  await C.need(user, 'billing', 'a');
  const a = money(amount);
  if (!(a > 0) || !reason) throw bad('Amount and reason are required.', { amount: 'Required.' });
  await tx(async (t) => {
    const b = await load(id, t);
    const balance = money(Number(b.amount_paid) - Number(b.amount_applied) - Number(b.amount_refunded));
    if (a > balance) throw conflict(`Refund exceeds the unused deposit (${balance}).`);
    await update('wms_bookings', id, { amount_refunded: money(Number(b.amount_refunded) + a), payment_status: a === balance ? 'REFUNDED' : b.payment_status }, t);
    await insert('wms_booking_events', { booking_id: id, from_status: b.status, to_status: b.status, note: `Refund ${a}: ${reason}`, user_id: user.id }, t);
  });
  await audit(user, 'refund', 'wms_bookings', id, { amount: a, reason });
  return detail(id);
}

/** Verified deposits are credited against the warehouse invoice, so storage is never billed twice. Runs inside the invoice transaction. */
async function applyDeposits(t, { customer_id, warehouse_id, invoice }) {
  const rows = await q(`SELECT * FROM wms_bookings WHERE customer_id=:c ${warehouse_id ? 'AND warehouse_id=:w' : ''} AND deleted_at IS NULL AND amount_paid - amount_applied - amount_refunded > 0 ORDER BY id`, { c: customer_id, w: warehouse_id }, t);
  let due = money(invoice.total);
  for (const b of rows) {
    if (due <= 0) break;
    const use = money(Math.min(due, Number(b.amount_paid) - Number(b.amount_applied) - Number(b.amount_refunded)));
    await update('wms_bookings', b.id, { amount_applied: money(Number(b.amount_applied) + use) }, t);
    await insert('payments', { number: 'WD' + Date.now().toString(36).toUpperCase().slice(-8) + crypto.randomBytes(2).toString('hex').toUpperCase(), invoice_id: invoice.core_id, customer_id, method: 'Deposit', amount: use, fee: 0, paid_on: today(), status: 'Success' }, t);
    due = money(due - use);
  }
  const paid = money(invoice.total - due);
  if (paid > 0) {
    await run('UPDATE invoices SET paid=:p, updated_at=:n WHERE id=:i', { p: paid, n: ts(), i: invoice.core_id }, t);
    await update('wms_invoices', invoice.id, { paid, status: due <= 0 ? 'Paid' : 'Partial' }, t);
  }
}

/** Stage 19: close only when stock is zero, exceptions and claims are handled and money is settled. */
async function close(id, user) {
  await C.need(user, 'warehouse', 'w');
  await tx(async (t) => {
    const b = await load(id, t);
    if (!['CONFIRMED', 'ACTIVE', 'CLOSING'].includes(b.status)) throw conflict(`A ${b.status} booking cannot be closed.`);
    const n = async (sql) => Number(await val(sql, { i: id, c: b.customer_id, w: b.warehouse_id }, t)) || 0;
    const open = [];
    const stock = await n('SELECT COALESCE(SUM(s.quantity),0) FROM wms_stock s JOIN wms_receipts r ON r.id=s.receipt_id WHERE r.storage_booking_id=:i AND s.deleted_at IS NULL');
    if (stock) open.push(`${stock} unit(s) still in stock`);
    if (await n("SELECT COUNT(*) FROM wms_receipts WHERE storage_booking_id=:i AND status='Open' AND deleted_at IS NULL")) open.push('an inbound receipt is still open');
    if (await n("SELECT COUNT(*) FROM wms_discrepancies d JOIN wms_receipts r ON r.id=d.receipt_id WHERE r.storage_booking_id=:i AND d.status='Open' AND d.deleted_at IS NULL")) open.push('unresolved discrepancies');
    if (await n("SELECT COUNT(*) FROM wms_claims WHERE booking_id=:i AND status != 'RESOLVED' AND deleted_at IS NULL")) open.push('unresolved claims');
    if (await n("SELECT COUNT(*) FROM wms_invoices WHERE customer_id=:c AND warehouse_id=:w AND status IN ('Unpaid','Partial') AND deleted_at IS NULL")) open.push('unpaid warehouse invoices');
    const balance = money(Number(b.amount_paid) - Number(b.amount_applied) - Number(b.amount_refunded));
    if (balance > 0) open.push(`an unused deposit of ${balance} must be invoiced against or refunded`);
    if (open.length) throw conflict('The booking cannot be closed: ' + open.join('; ') + '.');
    await event(t, b, 'CLOSING', null, user); await event(t, b, 'CLOSED', 'Stock, claims and finances settled', user);
    await update('wms_bookings', id, { status: 'CLOSED', closed_at: ts() }, t);
  });
  await audit(user, 'close', 'wms_bookings', id, {});
  return detail(id);
}

/** Brings a warehousing booking made in the customer app into this workflow. Staff give the quantity in storage units (the app books m²/pallets). */
async function fromApp(coreId, { quantity }, user) {
  const b = await one("SELECT * FROM bookings WHERE id=:i AND service='Warehousing' AND deleted_at IS NULL", { i: coreId });
  if (!b) throw notFound('Warehousing booking not found.');
  if (await one("SELECT id FROM wms_bookings WHERE core_booking_id=:i AND status NOT IN ('CANCELLED','REJECTED','EXPIRED') AND deleted_at IS NULL", { i: coreId })) throw conflict('This booking was already imported.');
  const x = C.jget(await val('SELECT extra FROM booking_cargo_details WHERE booking_id=:i ORDER BY id DESC', { i: coreId }), {}) || {};
  const w = x.warehouse || {}; const s = x.storage || {};
  const start = s.start_date && s.start_date >= today() ? s.start_date : today();
  const end = new Date(Date.parse(start) + Math.max(1, Number(s.duration_months) || 1) * 30 * 864e5 - 864e5).toISOString().slice(0, 10);
  return create({ warehouse_id: w.warehouse_id, customer_id: b.customer_id, core_booking_id: coreId, service_model: 'storage', goods: `App booking ${b.number}: ${s.space || ''} ${s.space_unit || ''} ${(s.conditions || []).join(', ')}`.trim(), quantity, start_date: start, end_date: end, needs_cold: (s.conditions || []).includes('temperature_controlled') }, user);
}

module.exports = { fromApp, SERVICE_MODELS, setting, capacity, expireHolds, create, quote, accept, submitPayment, verifyPayment, gatewayCallback, approveCredit, cancel, refund, applyDeposits, close, detail };
