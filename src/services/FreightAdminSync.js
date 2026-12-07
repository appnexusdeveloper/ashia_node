'use strict';
/** International air/sea freight bookings are created by the customer app straight into `bookings`. The admin Bookings module (review, send for
 *  approval, approve) works on the detail tables, and pricing runs through the quote flow, so this service keeps them in step:
 *   - ensureRecords: pickup / delivery / exporter / importer / customer contacts, cargo and transport rows, booking_type + currency, and a linked
 *     quotation ("Under Review") so the customer sees "Quote under review" and staff can price it at /admin/quotes/:id/price.
 *   - applyQuotePrice: a priced quote becomes the booking's current price (booking_pricing + bookings.amount).
 *   - raiseInvoiceIfReady: once the quote is accepted AND the booking is approved, raise the invoice (paying it confirms the booking).
 *   - customerStatus: the customer-facing status for each step of the path. */
const { sequelize } = require('../models');

const str = (v) => (v == null ? '' : String(v).trim());
const one = async (sql, r, t) => (await sequelize.query(sql, { replacements: r || {}, type: 'SELECT', transaction: t }))[0];
const run = (sql, r, t) => sequelize.query(sql, { replacements: r || {}, transaction: t });
const parse = (v) => { if (!v) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return {}; } };
const code = (p) => `${p}-${Date.now().toString(36)}${Math.floor(Math.random() * 36 ** 2).toString(36)}`.toUpperCase().slice(0, 20);
const plusDays = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

const isFreight = (b) => !!b && b.scope === 'international' && ['air', 'sea'].includes(b.mode);

async function ensureRecords(bookingId, t) {
  const b = await one('SELECT * FROM bookings WHERE id=:i AND deleted_at IS NULL', { i: bookingId }, t);
  if (!isFreight(b)) return null;
  const d = parse(b.details); const now = new Date();
  const cu = await one('SELECT name, phone, email FROM customers WHERE id=:i', { i: b.customer_id }, t) || {};
  const exp = b.trade_type === 'export';
  const supplier = str(d.supplier_name) || null;
  const label = b.mode === 'air' ? 'Air Freight' : 'Sea Freight';

  await run(`UPDATE bookings SET booking_type = COALESCE(booking_type, 'International Freight'), currency = COALESCE(currency, 'XAF'), approval_status = COALESCE(approval_status, 'Not Submitted'),
    service_type = COALESCE(service_type, :lb), transport_mode = COALESCE(transport_mode, :tm), payment_status = COALESCE(payment_status, 'Unpaid'), booking_date = COALESCE(booking_date, :bd), total_packages = COALESCE(total_packages, :pk), updated_at = :t WHERE id = :i`,
  { lb: label, tm: b.mode === 'air' ? 'Air' : 'Sea', bd: now.toISOString().slice(0, 10), pk: Number(d.packages) || 1, t: now, i: b.id }, t);

  // Pickup/Delivery fall back to the origin/destination text the customer entered; the contact is the customer for pickup (export) / delivery (import).
  const stops = [
    { type: 'Pickup', name: exp ? cu.name : supplier || cu.name, phone: cu.phone, country: d.origin_country || null, city: b.origin, address: b.pickup_address || (b.mode === 'air' && d.origin_airport ? `${b.origin} (${d.origin_airport} airport)` : b.origin), date: b.pickup_date },
    { type: 'Delivery', name: exp ? supplier || cu.name : cu.name, phone: cu.phone, country: d.destination_country || null, city: b.destination, address: b.delivery_address || (b.mode === 'air' && d.destination_airport ? `${b.destination} (${d.destination_airport} airport)` : b.destination), date: null },
    { type: 'Exporter', name: exp ? cu.name : supplier || cu.name, phone: cu.phone, country: d.origin_country || null, city: b.origin, address: b.pickup_address || b.origin, date: null },
    { type: 'Importer', name: exp ? supplier || cu.name : cu.name, phone: cu.phone, country: d.destination_country || null, city: b.destination, address: b.delivery_address || b.destination, date: null },
  ];
  for (const s of stops) {
    if (await one('SELECT id FROM booking_addresses WHERE booking_id=:i AND type=:ty', { i: b.id, ty: s.type }, t)) continue;
    await run('INSERT INTO booking_addresses (booking_id,type,name,phone,country,city,address,scheduled_date,scheduled_time,created_at,updated_at) VALUES (:i,:ty,:n,:p,:co,:ci,:a,:sd,NULL,:t,:t)',
      { i: b.id, ty: s.type, n: s.name || 'Customer', p: s.phone || null, co: s.country, ci: str(s.city).slice(0, 80), a: str(s.address).slice(0, 255), sd: s.date || null, t: now }, t);
  }
  if (!(await one('SELECT id FROM booking_cargo_details WHERE booking_id=:i', { i: b.id }, t))) {
    await run("INSERT INTO booking_cargo_details (booking_id,description,category,packages,weight,weight_unit,extra,created_at,updated_at) VALUES (:i,:d,:c,:pk,:w,'kg',:x,:t,:t)",
      { i: b.id, d: b.cargo_description, c: d.category || null, pk: Number(d.packages) || 1, w: Number(b.weight_kg) || 0, x: JSON.stringify({ freight: { mode: b.mode, trade_type: b.trade_type, hs_code: d.hs_code || null, dimensions: d.dimensions || null, special_handling: d.special_handling || null } }), t: now }, t);
  }
  if (!(await one('SELECT id FROM booking_transport_requirements WHERE booking_id=:i', { i: b.id }, t))) {
    await run('INSERT INTO booking_transport_requirements (booking_id,transport_mode,vehicle_type,load_type,handling,created_at,updated_at) VALUES (:i,:m,:v,:l,:h,:t,:t)',
      { i: b.id, m: b.mode === 'air' ? 'Air' : 'Sea', v: label, l: b.mode === 'sea' ? d.load_type || null : null, h: d.special_handling || null, t: now }, t);
  }
  if (!(await one('SELECT id FROM quotations WHERE booking_id=:i AND deleted_at IS NULL', { i: b.id }, t))) {
    const lines = JSON.stringify({ cargo: { description: b.cargo_description, category: d.category || null, weight_kg: Number(b.weight_kg) || null, quantity: Number(d.packages) || null }, origin: b.origin, destination: b.destination, pickup_date: b.pickup_date, mode: b.mode, trade_type: b.trade_type });
    const number = code('QT');
    await run("INSERT INTO quotations (number, customer_id, service, route, amount, margin, valid_until, status, booking_id, currency, lines, created_at, updated_at) VALUES (:n,:c,:s,:r,0,0,:v,'Under Review',:b,'XAF',:l,:t,:t)",
      { n: number, c: b.customer_id, s: label.slice(0, 30), r: `${b.origin} → ${b.destination}`.slice(0, 120), v: plusDays(14), b: b.id, l: lines, t: now }, t);
    const q = await one('SELECT id FROM quotations WHERE number=:n', { n: number }, t);
    await run("INSERT INTO quote_events (quotation_id, kind, amount, note, created_at, updated_at) VALUES (:q,'request',NULL,:n,:t,:t)",
      { q: q.id, n: `Booking ${b.number}: ${str(b.cargo_description).slice(0, 120)} · ${b.weight_kg} kg`, t: now }, t);
  }
  const lq = await one('SELECT id FROM quotations WHERE booking_id=:i AND deleted_at IS NULL ORDER BY id DESC', { i: b.id }, t);
  if (lq && !b.quotation_id) await run('UPDATE bookings SET quotation_id=:q WHERE id=:i', { q: lq.id, i: b.id }, t);
  return b.id;
}

/** A priced quote becomes the booking price. Safe for any booking: only international air/sea bookings are touched. */
async function applyQuotePrice(quotation, t) {
  if (!quotation || !quotation.booking_id) return;
  const b = await one('SELECT * FROM bookings WHERE id=:i AND deleted_at IS NULL', { i: quotation.booking_id }, t);
  if (!isFreight(b)) return;
  const total = Number(quotation.amount) || 0; if (!(total > 0)) return;
  const cur = quotation.currency || b.currency || 'XAF'; const now = new Date();
  const lines = parse(quotation.lines); const items = Array.isArray(lines.line_items) ? lines.line_items : [];
  const amt = (c) => Number((items.find((x) => x.code === c) || {}).amount) || 0;
  const tax = amt('tax'); const freight = total - tax;
  const cur_ = await one('SELECT id, locked FROM booking_pricing WHERE booking_id=:i AND is_current=:y', { i: b.id, y: true }, t);
  if (cur_ && cur_.locked) return;
  if (cur_) await run("UPDATE booking_pricing SET freight=:f, tax=:x, total=:tot, currency=:c, source='quote', updated_at=:t WHERE id=:i", { f: freight, x: tax, tot: total, c: cur, t: now, i: cur_.id }, t);
  else await run("INSERT INTO booking_pricing (booking_id,version,is_current,freight,loading,unloading,handling,insurance,additional,discount,tax_rate,tax,total,currency,source,locked,created_at,updated_at) VALUES (:i,1,:y,:f,0,0,0,0,0,0,0,:x,:tot,:c,'quote',:l,:t,:t)", { i: b.id, y: true, f: freight, x: tax, tot: total, c: cur, l: false, t: now }, t);
  await run('UPDATE bookings SET amount=:a, currency=:c, updated_at=:t WHERE id=:i', { a: total, c: cur, t: now, i: b.id }, t);
}

/** Quote accepted + booking approved => invoice. Paying the invoice confirms the booking. */
async function raiseInvoiceIfReady(bookingId, t) {
  const b = await one('SELECT * FROM bookings WHERE id=:i AND deleted_at IS NULL', { i: bookingId }, t);
  if (!isFreight(b) || b.status !== 'Approved') return null;
  const q = await one("SELECT * FROM quotations WHERE booking_id=:i AND status='Accepted' AND deleted_at IS NULL ORDER BY id DESC", { i: b.id }, t);
  if (!q || !(Number(q.amount) > 0)) return null;
  const ex = await one('SELECT id, number FROM invoices WHERE booking_id=:i AND deleted_at IS NULL', { i: b.id }, t); if (ex) return ex;
  const number = code('INV'); const now = new Date();
  await run('INSERT INTO invoices (number, customer_id, booking_id, issued_on, due_on, amount, paid, created_at, updated_at) VALUES (:n,:c,:b,:d,:due,:a,0,:t,:t)',
    { n: number, c: b.customer_id, b: b.id, d: new Date().toISOString().slice(0, 10), due: plusDays(7), a: q.amount, t: now }, t);
  try { await require('./Notifier').notify(b.customer_id, 'booking', 'Invoice ready', `Booking ${b.number} is approved. Pay invoice ${number} to confirm it.`, { booking_id: b.id }); } catch (e) { /* best effort */ }
  return { number };
}

/** Customer-facing status of an international freight booking: Submitted > Under Review > Quoted > Approved > Paid > Confirmed. */
const STEPS = {
  submitted: ['Submitted', 'Booking submitted. Our team will review it shortly.'],
  quote_under_review: ['Quote under review', 'Quote under review. We are preparing your price.'],
  quoted: ['Quoted', 'Your quote is ready. Review and accept it to continue.'],
  quote_accepted: ['Quote accepted', 'Quote accepted. Waiting for final approval.'],
  approved: ['Approved', 'Booking approved. Pay the invoice to confirm it.'],
  paid: ['Paid', 'Payment received. Your booking is being confirmed.'],
  confirmed: ['Confirmed', 'Booking confirmed.'],
  info_requested: ['Information needed', 'We need more information to continue. Please check the request.'],
  rejected: ['Rejected', 'Booking rejected.'],
  cancelled: ['Cancelled', 'Booking cancelled.'],
};
function customerStatus(b, quote) {
  const st = b.status; const key = (() => {
    if (st === 'Rejected') return 'rejected'; if (st === 'Cancelled') return 'cancelled'; if (st === 'Additional Information Required' || st === 'Info Requested') return 'info_requested';
    if (st === 'Confirmed') return 'confirmed'; if (b.payment_status === 'Paid') return 'paid';
    if (st === 'Approved') return quote && quote.status === 'Accepted' ? 'approved' : 'quoted';
    if (quote && quote.status === 'Accepted') return 'quote_accepted';
    if (quote && quote.status === 'Approved') return 'quoted';
    if (quote) return st === 'Pending' ? 'submitted' : 'quote_under_review';
    return 'submitted';
  })();
  return { key, label: STEPS[key][0], text: STEPS[key][1] };
}

module.exports = { ensureRecords, applyQuotePrice, raiseInvoiceIfReady, customerStatus, STEPS, isFreight };
