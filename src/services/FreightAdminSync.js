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

/** Fill/refresh the admin cargo + transport rows of an air/sea booking from the customer's details (ports, container, volume, category label, dimensions). Idempotent. */
async function syncDetails(b, t) {
  if (!isFreight(b)) return null; const d = parse(b.details); const F = require('../support/FreightConfig'); const sea = b.mode === 'sea';
  const cat = F.CATEGORIES[d.category]; const dim = str(d.dimensions); const m = dim.match(/^(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)/i);
  const info = { trade_type: b.trade_type && b.trade_type !== 'none' ? b.trade_type : null, supplier_name: d.supplier_name || null, origin_country: d.origin_country || null, destination_country: d.destination_country || null, hs_code: d.hs_code || null, load_type: d.load_type || null, volume_cbm: d.volume_cbm || null, dimensions: dim || null };
  await run('UPDATE booking_cargo_details SET category=:c, volume=COALESCE(:v, volume), length=:l, width=:w, height=:h, dim_unit=:u, extra=:x WHERE booking_id=:i', { i: b.id, c: cat ? cat.label : d.category || null, v: Number(d.volume_cbm) > 0 ? Number(d.volume_cbm) : null, l: m ? Number(m[1]) : null, w: m ? Number(m[2]) : null, h: m ? Number(m[3]) : null, u: 'cm', x: JSON.stringify({ freight: info }) }, t);
  await run('UPDATE booking_transport_requirements SET vehicle_type=:vt, container_type=:ct, container_qty=:cq, origin_port=:op, destination_port=:dp, freight_type=:ft WHERE booking_id=:i', { i: b.id, vt: sea ? 'Vessel' : 'Aircraft', ct: sea && d.load_type === 'FCL' ? d.container_size || null : null, cq: sea && d.load_type === 'FCL' ? 1 : null, op: sea ? d.port_of_loading || null : d.origin_airport || null, dp: sea ? d.port_of_discharge || null : d.destination_airport || null, ft: sea ? d.load_type || null : null }, t);
  return info;
}

/** Air and sea bookings (international or domestic) are airport/port based and handled by this service. */
const isFreight = (b) => !!b && ['international', 'domestic'].includes(b.scope) && ['air', 'sea'].includes(b.mode);

async function ensureRecords(bookingId, t) {
  const b = await one('SELECT * FROM bookings WHERE id=:i AND deleted_at IS NULL', { i: bookingId }, t);
  if (!isFreight(b)) return null;
  const d = parse(b.details); const now = new Date();
  const cu = await one('SELECT name, phone, email FROM customers WHERE id=:i', { i: b.customer_id }, t) || {};
  const exp = b.trade_type === 'export';
  const supplier = str(d.supplier_name) || null;
  const label = (b.scope === 'domestic' ? 'Domestic ' : '') + (b.mode === 'air' ? 'Air Freight' : 'Sea Freight');

  // currency: the booking's own, else the one the currency rule gives for its route (INR for India, XAF for Cameroon, USD for international) - never a blanket XAF
  let cdef = 'XAF'; try { cdef = require('../support/CurrencyRule').forBooking(b, null).currency; } catch (e) { /* keep the legacy default */ }
  await run(`UPDATE bookings SET booking_type = COALESCE(booking_type, :btype), currency = COALESCE(currency, :cdef), approval_status = COALESCE(approval_status, 'Not Submitted'),
    service_type = COALESCE(service_type, :lb), transport_mode = COALESCE(transport_mode, :tm), payment_status = COALESCE(payment_status, 'Unpaid'), booking_date = COALESCE(booking_date, :bd), total_packages = COALESCE(total_packages, :pk), updated_at = :t WHERE id = :i`,
  { cdef, lb: label, btype: b.scope === 'domestic' ? (b.mode === 'air' ? 'Domestic Air Freight' : 'Domestic Sea Freight') : 'International Freight', tm: b.mode === 'air' ? 'Air' : 'Sea', bd: now.toISOString().slice(0, 10), pk: Number(d.packages) || 1, t: now, i: b.id }, t);

  if (b.scope === 'domestic' && b.booking_type === 'Domestic Freight') await run('UPDATE bookings SET booking_type=:bt, service_type=COALESCE(service_type, :lb) WHERE id=:i', { bt: label, lb: label, i: b.id }, t);   // older domestic air/sea rows were typed like road freight
  // Pickup/Delivery fall back to the origin/destination text the customer entered; the contact is the customer for pickup (export) / delivery (import).
  const stops = [
    { type: 'Pickup', name: exp ? cu.name : supplier || cu.name, phone: cu.phone, country: d.origin_country || null, city: b.origin, address: b.pickup_address || (b.mode === 'air' && d.origin_airport ? `${b.origin} (${d.origin_airport} airport)` : b.origin), date: b.pickup_date },
    { type: 'Delivery', name: exp ? supplier || cu.name : cu.name, phone: cu.phone, country: d.destination_country || null, city: b.destination, address: b.delivery_address || (b.mode === 'air' && d.destination_airport ? `${b.destination} (${d.destination_airport} airport)` : b.destination), date: null },
    { type: 'Exporter', name: exp ? cu.name : supplier || cu.name, phone: cu.phone, country: d.origin_country || null, city: b.origin, address: b.pickup_address || b.origin, date: null },
    { type: 'Importer', name: exp ? supplier || cu.name : cu.name, phone: cu.phone, country: d.destination_country || null, city: b.destination, address: b.delivery_address || b.destination, date: null },
  ];
  for (const s of stops) {
    if (await one('SELECT id FROM booking_addresses WHERE booking_id=:i AND type=:ty', { i: b.id, ty: s.type }, t)) continue;
    // sea/air: the port or airport gives the point (flagged approximate); otherwise the city-centre estimate
    const pickupSide = /^(Pickup|Exporter)$/.test(s.type); const portName = b.mode === 'air' ? (pickupSide ? d.origin_airport : d.destination_airport) : (pickupSide ? d.port_of_loading : d.port_of_discharge);
    const pt = await require('./GeoPoints').geocode({ address: s.address, city: s.city, country: s.country, port: portName }).catch(() => null);
    await run('INSERT INTO booking_addresses (booking_id,type,name,phone,country,city,address,scheduled_date,scheduled_time,latitude,longitude,geo_source,created_at,updated_at) VALUES (:i,:ty,:n,:p,:co,:ci,:a,:sd,NULL,:la,:lo,:gs,:t,:t)',
      { i: b.id, ty: s.type, n: s.name || 'Customer', p: s.phone || null, co: s.country, ci: str(s.city).slice(0, 80), a: str(s.address).slice(0, 255), sd: s.date || null, la: pt ? pt.lat : null, lo: pt ? pt.lng : null, gs: pt ? pt.source : null, t: now }, t);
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
    await run("INSERT INTO quotations (number, customer_id, service, route, amount, margin, valid_until, status, booking_id, currency, lines, created_at, updated_at) VALUES (:n,:c,:s,:r,0,0,:v,'Under Review',:b,:cur,:l,:t,:t)",
      { cur: b.currency || cdef, n: number, c: b.customer_id, s: label.slice(0, 30), r: `${b.origin} → ${b.destination}`.slice(0, 120), v: plusDays(14), b: b.id, l: lines, t: now }, t);
    const q = await one('SELECT id FROM quotations WHERE number=:n', { n: number }, t);
    await run("INSERT INTO quote_events (quotation_id, kind, amount, note, created_at, updated_at) VALUES (:q,'request',NULL,:n,:t,:t)",
      { q: q.id, n: `Booking ${b.number}: ${str(b.cargo_description).slice(0, 120)} · ${b.weight_kg} kg`, t: now }, t);
    // once per request (this branch only runs when the quote row is first created): the customer is told pricing is under review - no price, no quotation number
    const tm = setTimeout(() => { require('./Notifier').notify(b.customer_id, 'booking', 'Booking request received', `Booking ${b.number} was received. Pricing is under review; we will send your quotation soon.`, { booking_id: b.id, booking_number: b.number }).catch(() => {}); }, 400); if (tm.unref) tm.unref();   // after the caller's transaction (if any) has committed
  }
  const lq = await one('SELECT id FROM quotations WHERE booking_id=:i AND deleted_at IS NULL ORDER BY id DESC', { i: b.id }, t);
  if (lq && !b.quotation_id) await run('UPDATE bookings SET quotation_id=:q WHERE id=:i', { q: lq.id, i: b.id }, t); await syncDetails(b, t);
  return b.id;
}

/** A priced quote becomes the booking price. Safe for any booking: only international air/sea bookings are touched. */
async function applyQuotePrice(quotation, t, anyBooking) {
  if (!quotation || !quotation.booking_id) return;
  const b = await one('SELECT * FROM bookings WHERE id=:i AND deleted_at IS NULL', { i: quotation.booking_id }, t);
  if (!b || (!anyBooking && !isFreight(b))) return;   // anyBooking: the customer accepted an admin quotation for a road booking
  const total = Number(quotation.amount) || 0; if (!(total > 0)) return;
  const cur = quotation.currency || b.currency || 'XAF'; const now = new Date();
  const lines = parse(quotation.lines); const items = Array.isArray(lines.line_items) ? lines.line_items : [];
  const amt = (c) => items.filter((x) => x.code === c).reduce((s, x) => s + (Number(x.amount) || 0), 0);
  // Same line items as the quote: base -> freight, handling -> handling, fuel (+ option / other surcharges) -> additional, agreed discount -> discount, VAT -> tax.
  const tax = amt('tax'); const known = ['base', 'fuel', 'handling', 'tax', 'offer_adjustment', 'discount'];
  const other = items.filter((x) => !known.includes(x.code)).reduce((s, x) => s + (Number(x.amount) || 0), 0); const adj = amt('offer_adjustment');
  const handling = amt('handling'); const additional = amt('fuel') + other + (adj > 0 ? adj : 0); const discount = (adj < 0 ? -adj : 0) + Math.abs(amt('discount'));   // 'discount' = the admin's discount on the total (stored as a negative line)
  const freight = items.length ? amt('base') : total - tax;
  const sub = freight + handling + additional - discount;
  const rate = Number.isFinite(Number(lines.vat_rate)) && lines.vat_rate !== undefined && lines.vat_rate !== null ? Number(lines.vat_rate) : (sub > 0 ? Math.round((tax / sub) * 10000) / 100 : 0);
  const vals = { f: freight, h: handling, ad: additional, d: discount, r: rate, x: tax, tot: total, c: cur, q: quotation.id || null, t: now };
  const cur_ = await one('SELECT id, locked FROM booking_pricing WHERE booking_id=:i AND is_current=:y', { i: b.id, y: true }, t);
  if (cur_ && cur_.locked) return;
  if (cur_) await run("UPDATE booking_pricing SET freight=:f, handling=:h, additional=:ad, discount=:d, tax_rate=:r, tax=:x, total=:tot, currency=:c, quotation_id=:q, source='quote', updated_at=:t WHERE id=:id", { ...vals, id: cur_.id }, t);
  else await run("INSERT INTO booking_pricing (booking_id,version,is_current,freight,loading,unloading,handling,insurance,additional,discount,tax_rate,tax,total,currency,quotation_id,source,locked,created_at,updated_at) VALUES (:i,1,:y,:f,0,0,:h,0,:ad,:d,:r,:x,:tot,:c,:q,'quote',:l,:t,:t)", { ...vals, i: b.id, y: true, l: false }, t);
  await run('UPDATE bookings SET amount=:a, currency=:c, quotation_id=COALESCE(:q, quotation_id), updated_at=:t WHERE id=:i', { a: total, c: cur, q: quotation.id || null, t: now, i: b.id }, t);
}

/** Booking history entry written by the system / customer (staff actions go through BookingOps.hist). */
async function logEvent(bookingId, action, remarks, actor, t) {
  const b = await one('SELECT status FROM bookings WHERE id=:i', { i: bookingId }, t); if (!b) return;
  await run("INSERT INTO booking_status_history (booking_id, kind, from_status, to_status, action, remarks, performed_by, user_name, user_role, created_at) VALUES (:b,:k,:s,:s,:a,:r,(SELECT id FROM users WHERE id = :u),:un,:ur,:t)",   // app customers have no users row: keep the name/role, not an id that breaks the FK
   
    { b: bookingId, k: (actor && actor.kind) || 'event', s: b.status, a: action, r: remarks ? String(remarks).slice(0, 500) : null, u: (actor && actor.id) || null, un: (actor && actor.name) || 'System', ur: (actor && actor.role) || 'system', t: new Date() }, t);
}

/** VAT pre-filled in Price & send: international air / sea freight is 0% (service catalogue base_tax), everything else 19.25%. */
const defaultVatRate = (b) => (b && b.scope === 'international' ? 0 : 19.25);
/** One customer-facing text per quote status (the app shows these; admin screens use the same words). */
const QUOTE_LABEL = { Pending: 'Under review', 'Under Review': 'Under review', Approved: 'Quoted', Accepted: 'Accepted', Declined: 'Declined', Rejected: 'Rejected', Expired: 'Expired' };
const quoteLabel = (st) => QUOTE_LABEL[st] || st || null;

/** Quote accepted + booking approved => invoice. Paying the invoice confirms the booking. */
async function raiseInvoiceIfReady(bookingId, t) {
  const b = await one('SELECT * FROM bookings WHERE id=:i AND deleted_at IS NULL', { i: bookingId }, t);
  if (!isFreight(b) || ['Rejected', 'Cancelled'].includes(b.status) || (b.status !== 'Approved' && !require('./Wallets').enforced())) return null;   // payment gate on: the invoice exists as soon as the quote is accepted
  const q = await one("SELECT * FROM quotations WHERE booking_id=:i AND status='Accepted' AND deleted_at IS NULL ORDER BY id DESC", { i: b.id }, t);
  if (!q || !(Number(q.amount) > 0)) return null;
  const ex = await one('SELECT id, number FROM invoices WHERE booking_id=:i AND deleted_at IS NULL', { i: b.id }, t); if (ex) return ex;
  const number = code('INV'); const now = new Date();
  await run('INSERT INTO invoices (number, customer_id, booking_id, issued_on, due_on, amount, paid, created_at, updated_at) VALUES (:n,:c,:b,:d,:due,:a,0,:t,:t)',
    { n: number, c: b.customer_id, b: b.id, d: new Date().toISOString().slice(0, 10), due: plusDays(7), a: q.amount, t: now }, t);
  try { const ni = await one('SELECT id FROM invoices WHERE number=:n', { n: number }, t); if (ni) await fillInvoice(ni.id, t); } catch (e) { /* best effort */ }
  try { await require('./Notifier').notify(b.customer_id, 'booking', 'Invoice ready', `Booking ${b.number} is approved. Pay invoice ${number} to confirm it.`, { booking_id: b.id }); } catch (e) { /* best effort */ }
  return { number };
}

/** A fixed-price domestic, parcel or warehousing booking is payable as soon as it is submitted. */
async function raiseInvoiceForPriced(bookingId, t) {
  const b = await one('SELECT * FROM bookings WHERE id=:i AND deleted_at IS NULL', { i: bookingId }, t);
  const eligible = b && ['Road Freight', 'Road Freight FTL', 'Road Freight LTL', 'Parcel Express', 'Express Courier', 'Cold Chain', 'Warehousing'].includes(b.service);
  if (!eligible || isFreight(b) || b.source === 'marketplace' || ['Rejected', 'Cancelled', 'Draft'].includes(b.status) || !(Number(b.amount) > 0)) return null;
  const invoiceView = (inv, created) => ({
    id: inv.id, number: inv.number, booking_id: b.id, booking_number: b.number,
    amount: Number(inv.amount), currency: inv.currency || b.currency || 'XAF',
    balance: Math.max(0, Number(inv.amount) - Number(inv.paid || 0)),
    due_on: inv.due_on, issued_on: inv.issued_on,
    status: Number(inv.paid || 0) >= Number(inv.amount) ? 'Paid' : Number(inv.paid || 0) > 0 ? 'Partially Paid' : 'Unpaid',
    created,
  });
  const ex = await one('SELECT id, number, amount, paid, currency, due_on, issued_on FROM invoices WHERE booking_id=:i AND deleted_at IS NULL ORDER BY id LIMIT 1', { i: b.id }, t);
  if (ex) return invoiceView(ex, false);
  const number = code('INV'); const now = new Date();
  await run('INSERT INTO invoices (number, customer_id, booking_id, issued_on, due_on, amount, paid, currency, subtotal, tax_total, created_at, updated_at) VALUES (:n,:c,:b,:d,:due,:a,0,:cur,:a,0,:t,:t)',
    { n: number, c: b.customer_id, b: b.id, d: now.toISOString().slice(0, 10), due: plusDays(7), a: b.amount, cur: b.currency || 'XAF', t: now }, t);
  const inv = await one('SELECT id, number, amount, paid, currency, due_on, issued_on FROM invoices WHERE number=:n AND booking_id=:b', { n: number, b: b.id }, t);
  await run("INSERT INTO invoice_items (invoice_id, description, quantity, unit_price, tax_rate, discount, line_total, created_at, updated_at) VALUES (:i,:d,1,:a,0,0,:a,:t,:t)",
    { i: inv.id, d: `Booking ${b.number} charges`, a: b.amount, t: now }, t);
  return invoiceView(inv, true);
}

/** Customer-facing stage of ANY booking (one function for the customer API and the admin panel): Submitted > Under Review > Quoted > Awaiting payment > Paid > Confirmed. */
const STEPS = {
  submitted: ['Submitted', 'Booking submitted. Our team will review it shortly.'],
  quote_under_review: ['Quote under review', 'Pricing is under review. We are preparing your quotation; the price will appear here once it is sent.'],
  quoted: ['Quoted', 'Your quote is ready. Review and accept it to continue.'],
  awaiting_payment: ['Awaiting payment', 'Quote accepted. Pay now to move your booking forward.'],
  approved: ['Approved', 'Booking approved. Pay the invoice to confirm it.'],
  paid: ['Paid — awaiting approval', 'Payment received. Your booking is waiting for the required approval.'],
  awaiting_quotations: ['Waiting for quotations', 'Transporters have been asked for quotations. They will appear here as they arrive.'],
  quotations_received: ['Quotations received', 'Quotations received. Choose the transporter you want.'],
  awaiting_transporter: ['Waiting for transporter to confirm', 'You can pay as soon as your transporter confirms.'],
  confirmed: ['Confirmed', 'Booking confirmed.'],
  in_transit: ['In transit', 'Your shipment is on its way.'],
  delivered: ['Delivered', 'Your shipment has been delivered.'],
  completed: ['Completed', 'Your booking is complete.'],
  info_requested: ['Information needed', 'We need more information to continue. Please check the request.'],
  rejected: ['Rejected', 'Booking rejected.'],
  cancelled: ['Cancelled', 'Booking cancelled.'],
};
/** Ids of bookings whose chosen transporter has not confirmed yet: nothing is payable until they do. */
async function awaitingTransporter(ids) {
  const list = ids.map(Number).filter(Boolean); if (!list.length) return new Set();
  const rows = await sequelize.query(`SELECT o.booking_id FROM booking_offers o JOIN booking_commissions c ON c.booking_id = o.booking_id AND c.status = 'ACTIVE' WHERE o.partner_confirmed_at IS NULL AND o.booking_id IN (${list.join(',')})`, { type: 'SELECT' });
  return new Set(rows.map((x) => Number(x.booking_id)));
}
/** Refuses (409) a payment or trip step while the chosen transporter has not confirmed. */
async function assertTransporterConfirmed(bookingId) {
  if ((await awaitingTransporter([bookingId])).size) throw Object.assign(new Error('The transporter has not confirmed this booking yet.'), { status: 409, code: 'TRANSPORTER_NOT_CONFIRMED' });
}
/** Returns a function adding to a booking row what customerStatus needs: whether transporters are bidding and whether the chosen one has confirmed. */
async function stageFlags(ids) {
  const list = ids.map(Number).filter(Boolean); const waiting = await awaitingTransporter(list); const bids = new Map();
  if (list.length) for (const x of await sequelize.query(`SELECT b.booking_id, (SELECT COUNT(*) FROM smart_quotations sq WHERE sq.bid_id = b.id AND sq.status IN ('SUBMITTED','UNDER_REVIEW','SHORTLISTED')) quotes FROM transporter_bids b WHERE b.status = 'BID_OPEN' AND b.booking_id IN (${list.join(',')})`, { type: 'SELECT' })) bids.set(Number(x.booking_id), Number(x.quotes) > 0 ? 'quotations_received' : 'awaiting_quotations');
  // bookings.status can stay 'Confirmed' while the truck is moving: the trip (TripControl) says where it really is
  const trips = new Map();
  if (list.length) for (const x of await sequelize.query(`SELECT booking_id FROM booking_offers WHERE booking_id IN (${list.join(',')}) AND booking_status IN ('DRIVER_ASSIGNED','PICKED_UP','IN_TRANSIT','DELIVERED','COMPLETED')`, { type: 'SELECT' })) {
    try { const s = (await require('./TripControl').stageOf(x.booking_id)).stage; const k = s === 'completed' ? 'completed' : s === 'delivered' ? 'delivered' : ['loaded', 'in_transit', 'at_delivery', 'unloading'].includes(s) ? 'in_transit' : null; if (k) trips.set(Number(x.booking_id), k); } catch (e) { /* booking status decides */ }
  }
  return (b) => ({ ...b, awaiting_transporter: waiting.has(Number(b.id)), bid_stage: bids.get(Number(b.id)) || null, trip_key: trips.get(Number(b.id)) || null });
}
/** `b.awaiting_transporter` (from awaitingTransporter) holds payment back. */
function customerStatus(b, quote) {
  const st = b.status === 'Submitted' ? 'Pending' : b.status;   // admin "Submitted" and the customer-side "Pending" are the same moment
  const unpaid = b.payment_status !== 'Paid' && b.payment_status !== 'Refunded';
  const key = (() => {
    if (st === 'Rejected') return 'rejected'; if (st === 'Cancelled') return 'cancelled'; if (st === 'Additional Information Required' || st === 'Info Requested') return 'info_requested';
    // once the goods move, the stage follows the trip; an unpaid balance is reported separately (payment_required / balance)
    if (st === 'Completed') return 'completed'; if (st === 'Delivered') return 'delivered'; if (st === 'In Transit' || st === 'Dispatched') return 'in_transit';
    if (st === 'Confirmed' || st === 'Shipment Created') return 'confirmed'; if (b.payment_status === 'Paid') return st === 'Approved' || b.approval_status === 'Approved' ? 'confirmed' : 'paid';   // paid AND approved = nothing left to wait for
    if (quote && quote.status === 'Accepted') return unpaid && st === 'Approved' ? 'approved' : 'awaiting_payment';
    if (st === 'Approved') return quote && quote.status === 'Approved' ? 'quoted' : (Number(b.amount) > 0 ? 'awaiting_payment' : 'approved');
    if (quote && quote.status === 'Approved') return 'quoted';
    if (st === 'Pending') return 'submitted';
    if (quote) return 'quote_under_review';
    return st === 'Under Review' ? 'quote_under_review' : 'submitted';
  })();
  const shown = b.awaiting_transporter && (key === 'awaiting_payment' || key === 'approved') ? 'awaiting_transporter' : (b.bid_stage && (key === 'submitted' || key === 'quote_under_review') ? b.bid_stage : key);
  const now = b.trip_key && ['confirmed', 'paid', 'in_transit', 'delivered'].includes(shown) ? b.trip_key : shown;
  return { key: now, label: STEPS[now][0], text: STEPS[now][1] };
}
/** Fields every customer booking endpoint adds. `quote` = latest quotation row (or null). */
function stageFields(b, quote) {
  const cs = customerStatus(b, quote);
  return { customer_status: cs.label, customer_status_key: cs.key, customer_status_text: cs.text, quotation_status_text: quote ? quoteLabel(quote.status) : null, payment_required: cs.key === 'awaiting_payment' || cs.key === 'approved' || cs.key === 'quoted' || (['in_transit', 'delivered', 'completed'].includes(cs.key) && b.payment_status !== 'Paid' && b.payment_status !== 'Refunded' && Number(b.amount) > 0) };
}
/** Customer-safe timeline (UTC, sorted): submitted, documents, quote ready / accepted, status changes. No staff names or internal remarks. */
const SAFE = { 'Booking submitted': 'Submitted', 'Document uploaded': 'Document uploaded', 'Quote sent': 'Quote ready', 'Quote accepted': 'Quote accepted', 'Payment received': 'Payment received', 'Wallet payment': 'Payment received', 'Transporter assigned': 'Transporter assigned', 'Dispatch scheduled': 'Dispatch scheduled', 'Dispatch released': 'Dispatch released', Dispatched: 'Dispatched', 'In transit': 'In transit', 'Trip picked up': 'Picked up', 'Trip in transit': 'In transit', 'Trip delivered': 'Delivered' };
async function customerTimeline(b, t) {
  const { utcIso, byTime } = require('../utils/time');
  const rows = await sequelize.query("SELECT action, kind, from_status, to_status, remarks, created_at FROM booking_status_history WHERE booking_id=:i AND kind <> 'edit' ORDER BY id", { replacements: { i: b.id }, type: 'SELECT', transaction: t }).catch(() => []);
  const out = [];
  for (const r of rows) {
    if (SAFE[r.action]) out.push({ status: SAFE[r.action], at: utcIso(r.created_at) });
    else if (r.kind === 'status' && r.to_status && r.to_status !== r.from_status) out.push({ status: r.to_status, at: utcIso(r.created_at) });
  }
  if (!out.some((x) => x.status === 'Submitted')) out.unshift({ status: 'Submitted', at: utcIso(b.created_at) });
  return out.filter((x) => x.at).sort(byTime('at'));
}

/** The admin's information requests for a booking. `info_request` = latest question while the booking waits for an answer (null otherwise); `info_requests` = full history, kept after the customer responds. */
async function infoRequestFields(b) {
  const rows = await require('../models').sequelize.query("SELECT id, message, missing_fields, status, created_at, resolved_at FROM booking_reviews WHERE booking_id=:b AND kind='info_request' ORDER BY id DESC", { replacements: { b: b.id }, type: 'SELECT' }).catch(() => []);
  const iso = (v) => (v ? new Date(v).toISOString() : null); const mf = (v) => { try { const x = typeof v === 'string' ? JSON.parse(v) : v; return Array.isArray(x) ? x : []; } catch (e) { return []; } };
  const list = rows.map((r) => ({ id: r.id, message: r.message, missing_fields: mf(r.missing_fields), asked_at: iso(r.created_at), answered_at: iso(r.resolved_at), status: r.status === 'Open' ? 'open' : 'answered' }));
  const waiting = b.status === 'Additional Information Required' || b.status === 'Info Requested'; const open = list.find((x) => x.status === 'open') || list[0];
  return { info_request: waiting ? ((open && open.message) || b.info_request || null) : null, info_request_at: waiting && open ? open.asked_at : null, info_request_fields: waiting && open ? open.missing_fields : [], info_requests: list };
}
/** Gives a booking's invoice its currency (accepted/priced quote, else booking) and line items (the quote's charge lines, else one freight line), subtotal and tax. Idempotent; never overwrites existing items. */
/** Invoice lines for a booking without quote lines (domestic / parcel / storage priced from a tariff): the freight line named after the route, the add-ons, and an adjustment so the lines always add up to the invoice amount. */
async function bookingLines(inv, t) {
  const total = Number(inv.amount) || 0; const b = await one('SELECT origin, destination, service, transport_mode, booking_type FROM bookings WHERE id=:b', { b: inv.booking_id }, t);
  const p = await one('SELECT freight, additional FROM booking_pricing WHERE booking_id=:b AND is_current=:c', { b: inv.booking_id, c: true }, t).catch(() => null);
  const svc = str(b && b.service); const mode = str(b && b.transport_mode) || 'Road';
  const kind = /warehous|storage/i.test(svc) ? 'Warehousing' : /parcel|express|courier/i.test(svc) ? 'Parcel delivery' : `${mode} freight`;
  const route = b && b.origin && b.destination && !/warehous|storage/i.test(svc) ? ` ${b.origin} → ${b.destination}` : (/warehous|storage/i.test(svc) && b && b.destination ? ` ${b.destination}` : '');
  const freight = Number(p && p.freight) || 0; const extra = Number(p && p.additional) || 0; const lines = [];
  if (freight > 0) { lines.push({ label: `${kind}${route}`, amount: freight }); if (extra > 0) lines.push({ label: 'Additional services', amount: extra }); } else lines.push({ label: `${kind}${route}`, amount: total });
  const sum = lines.reduce((s, x) => s + x.amount, 0); if (Math.round(sum * 100) !== Math.round(total * 100) && total > 0) lines.push({ label: 'Adjustment', amount: Math.round((total - sum) * 100) / 100 });
  return lines.filter((x) => Number(x.amount) !== 0);
}
async function fillInvoice(invoiceId, t) {
  const inv = await one('SELECT id, booking_id, shipment_id, amount, currency FROM invoices WHERE id=:i', { i: invoiceId }, t); if (!inv) return null;
  if (!inv.booking_id && inv.shipment_id) { const sh = await one('SELECT booking_id FROM shipments WHERE id=:s', { s: inv.shipment_id }, t); if (sh && sh.booking_id) inv.booking_id = sh.booking_id; }   // a delivery invoice only knows its shipment
  if (!inv.booking_id) return null;
  const q = await one('SELECT currency, amount, lines FROM quotations WHERE booking_id=:b AND amount > 0 ORDER BY (status=\'Accepted\') DESC, id DESC', { b: inv.booking_id }, t);
  const b = await one('SELECT currency FROM bookings WHERE id=:b', { b: inv.booking_id }, t);
  const cur = String((q && q.currency) || (b && b.currency) || inv.currency || 'XAF').toUpperCase();
  let items = await one('SELECT COUNT(*) n FROM invoice_items WHERE invoice_id=:i', { i: inv.id }, t);
  if (!Number(items.n)) {
    let l = q && q.lines; if (typeof l === 'string') { try { l = JSON.parse(l); } catch (_) { l = null; } }
    let li = l && Array.isArray(l.line_items) ? l.line_items.filter((x) => x && x.code !== 'tax' && (Number(x.amount) > 0 || x.code === 'discount')) : [];
    if (!li.length) li = await bookingLines(inv, t);
    const rate = l && Number(l.vat_rate) > 0 ? Number(l.vat_rate) : 0; const now = new Date();
    for (const x of li) await run('INSERT INTO invoice_items (invoice_id, description, quantity, unit_price, tax_rate, discount, line_total, created_at, updated_at) VALUES (:i,:d,1,:a,:r,0,:a,:t,:t)', { i: inv.id, d: String(x.label || x.description || 'Charge').slice(0, 255), a: Number(x.amount), r: x.code === 'discount' ? 0 : rate, t: now }, t);   // the discount is taken off the total price after tax, so it carries no tax rate
  }
  const [sum] = await sequelize.query('SELECT COALESCE(SUM(line_total),0) sub, COALESCE(SUM(line_total*tax_rate/100),0) tax FROM invoice_items WHERE invoice_id=:i', { replacements: { i: inv.id }, type: 'SELECT', transaction: t });
  await run('UPDATE invoices SET currency=:c, subtotal=:s, tax_total=:x WHERE id=:i', { c: cur, s: Number(sum.sub), x: Number(sum.tax), i: inv.id }, t);
  return { currency: cur };
}

module.exports = {
  STEPS, fillInvoice, infoRequestFields, syncDetails, ensureRecords, applyQuotePrice, raiseInvoiceIfReady, raiseInvoiceForPriced, customerStatus, awaitingTransporter, stageFlags, assertTransporterConfirmed, stageFields, customerTimeline, logEvent, defaultVatRate, quoteLabel, STEPS, isFreight };
