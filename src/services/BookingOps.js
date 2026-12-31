'use strict';
/**
 * Bookings & Requests: one booking service for manual / domestic / international / special-cargo bookings.
 * Lifecycle, approval and payment are separate fields. Reuses customers, quotations/tariffs (pricing), transporters/vehicles/drivers (eligibility),
 * shipments (ShipmentOps.create — one shipment per booking), invoices/payments (read-only link), notifications (Notifier) and document_rules.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const models = require('../models');
const Access = require('../support/Access');
const C = require('../support/BookingConfig');

const sq = models.sequelize;
const rows = (sql, r, t) => sq.query(sql, { replacements: r || {}, type: 'SELECT', transaction: t });
const one = async (sql, r, t) => (await rows(sql, r, t))[0] || null;
const run = (sql, r, t) => sq.query(sql, { replacements: r || {}, transaction: t });
const err = (status, message, errors) => Object.assign(new Error(message), { status, errors });
const now = () => new Date();
const ymd = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const num = (v, d = 0) => (v === '' || v === null || v === undefined || Number.isNaN(Number(v)) ? d : Number(v));
const r2 = (v) => Math.round((Number(v) + Number.EPSILON) * 100) / 100;
const str = (v, n = 255) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim().slice(0, n));
const bool = (v) => v === true || v === 1 || v === '1' || v === 'true' || v === 'on';
const js = (v) => { if (!v) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return null; } };
const isDate = (v) => v === undefined || v === null || v === '' || /^\d{4}-\d{2}-\d{2}/.test(String(v)) && !Number.isNaN(Date.parse(String(v).slice(0, 10)));
const like = (v) => `%${String(v).toLowerCase().replace(/[%_\\]/g, '')}%`;
const ctxOf = (c) => ({ user: c && c.user ? c.user : null, ip: c && c.ip ? c.ip : null });
const UPLOAD_ROOT = path.resolve(__dirname, '..', '..', 'storage', 'app', 'private', 'bookings');

const S = { ...C };
S.STATUS_SQL = "CASE WHEN b.status = 'Pending' THEN 'Submitted' ELSE b.status END";
const SERVICE_TYPES = ['Warehousing', 'Parcel Express', 'Project & Heavy Lift', 'Specialised & Hazardous', 'Bulk Cargo'];   // customer-app services: shown under their own name, not as Domestic Freight
S.MODE_SQL = "COALESCE(b.transport_mode, CASE b.mode WHEN 'air' THEN 'Air' WHEN 'sea' THEN 'Sea' END, 'Road')";
// Wording shared with the customer app: international air/sea bookings read 'Air Freight' / 'Sea Freight'.
S.LABEL_SQL = "CASE WHEN b.scope = 'international' AND b.mode = 'air' THEN 'Air Freight' WHEN b.scope = 'international' AND b.mode = 'sea' THEN 'Sea Freight' ELSE b.service END";
S.TYPE_SQL = `CASE WHEN b.service IN (${SERVICE_TYPES.map((x) => `'${x}'`).join(', ')}) THEN REPLACE(b.service, 'Parcel Express', 'Parcel & Express') ELSE COALESCE(CASE WHEN b.booking_type IN ('Domestic Air Freight', 'Domestic Sea Freight') THEN 'Domestic Freight' ELSE b.booking_type END, CASE WHEN b.service = 'International' OR b.scope = 'international' THEN 'International Freight' ELSE 'Domestic Freight' END) END`;
// Keep both COALESCE operands the same type on PostgreSQL (booking_date is DATE,
// while the created_at fallback is sliced text). The ISO text still sorts and
// compares correctly for the yyyy-mm-dd filters used by this API.
S.DATE_SQL = 'COALESCE(CAST(b.booking_date AS TEXT), SUBSTR(CAST(b.created_at AS TEXT), 1, 10))';
const normStatus = (s) => (s === 'Pending' ? 'Submitted' : s);
/** warehousing and parcel bookings have their own data and checks; every other service uses the road-freight ones. */
const QUOTE_ONLY_SERVICES = ['Project & Heavy Lift', 'Specialised & Hazardous', 'Bulk Cargo'];
const kindOf = (service) => (service === 'Warehousing' ? 'warehousing' : service === 'Parcel Express' ? 'parcel' : 'freight');
function serviceDetails(kind, b, a, price) {
  const ex = js(a.cargo && a.cargo.extra) || {}; const cur = b.currency || 'XAF';
  if (kind === 'warehousing') {
    const WB = require('../support/WarehouseBooking'); const w = ex.warehouse || {}; const st = ex.storage || {};
    const storageFee = Math.round(num(st.space_m2) * num(w.rate_per_m2) * num(st.duration_months));
    const handling = (st.handling_requests || []).map((id) => ({ id, name: WB.HANDLING[id] ? WB.HANDLING[id][0] : id, amount: WB.HANDLING[id] ? WB.HANDLING[id][1] : 0 }));
    return { warehouse: w, storage: st, breakdown: { currency: cur, rate_per_m2: num(w.rate_per_m2), space_m2: num(st.space_m2), months: num(st.duration_months), storage_fee: storageFee, handling, handling_total: handling.reduce((t, h) => t + h.amount, 0), total: num(price && price.total) } };
  }
  if (kind === 'parcel') {
    const pc = ex.parcel || {}; const pr = ex.pricing || {}; const pk = (ex.packages && ex.packages[0]) || {}; const d = a.addr.Delivery || {};
    const dims = pc.dimensions || (pk.length_m ? { length_cm: Math.round(num(pk.length_m) * 100), width_cm: Math.round(num(pk.width_m) * 100), height_cm: Math.round(num(pk.height_m) * 100) } : null);
    const sn = a.addr.Pickup || {};
    return { sender_name: sn.name || null, sender_phone: sn.phone || null, sender_address: sn.address || null, receiver_address: d.address || null, receiver_name: pc.receiver_name || d.name || null, receiver_phone: pc.receiver_phone || d.phone || null, category: (a.cargo && a.cargo.category) || pc.category || null, weight_kg: num(a.cargo && a.cargo.weight), chargeable_kg: pr.chargeable_kg || null, dimensions: dims, service_level: pc.service_level || pr.service_level || null, zone: pr.zone || null, weight_band_kg: pr.weight_band_kg || null, distance_km: pr.distance_km || null, base_rate: pr.base_rate || null, level_multiplier: pr.level_multiplier || null, declared_value: pc.declared_value || null, currency: cur, total: num(price && price.total) };
  }
  if (SERVICE_TYPES.includes(b.service) && ex.service_details) return { fields: ex.service_details };   // project / hazardous / bulk request details
  return null;
}
const isApprover = (u, level = 1) => !!u && (level >= 2 ? C.APPROVAL.level2_roles : C.APPROVAL.level1_roles).includes(u.role);
const canWrite = (u) => Access.can(u, 'bookings') && Access.canWrite(u);
const needWrite = (c) => { const u = ctxOf(c).user; if (!canWrite(u)) throw err(403, 'You are not permitted to change bookings.'); return u; };
const notify = async (customerId, type, title, body, data) => { try { await require('./Notifier').notify(customerId, type, title, body, data); } catch (e) { /* best effort */ } };
/** "Shipment created" notice for the customer app: sent ONCE per shipment, whether it was created from the booking, from the Shipments module, automatically when the driver was assigned, or already existed when Admin pressed Create shipment. Carries the assigned transporter / driver / vehicle. */
async function notifyShipmentCreated(bookingId, shipmentId, shipmentNumber) {
  try {
    const bk = await one('SELECT id, number, customer_id FROM bookings WHERE id = :id', { id: bookingId }); if (!bk || !bk.customer_id) return;
    const sh = shipmentId ? { id: shipmentId, number: shipmentNumber } : await one('SELECT id, number FROM shipments WHERE booking_id = :b AND deleted_at IS NULL ORDER BY id DESC', { b: bookingId }); if (!sh) return;
    const sent = await one("SELECT id FROM notifications WHERE customer_id = :c AND type = 'shipment' AND title = 'Shipment created' AND (CAST(data AS TEXT) LIKE :p1 OR CAST(data AS TEXT) LIKE :p2)", { c: bk.customer_id, p1: '%"shipment_id":' + sh.id + '%', p2: '%"shipment_id": ' + sh.id + '%' });
    if (sent) return;
    const extra = await require('./SmartAlert').assignmentData(bookingId).catch(() => ({}));
    await notify(bk.customer_id, 'shipment', 'Shipment created', `Shipment ${sh.number || ''} was created for booking ${bk.number}.`.replace('  ', ' '), { booking_id: bookingId, shipment_id: sh.id, shipment_number: sh.number || null, status: 'SHIPMENT_CREATED', reference: bk.number, ...extra });
  } catch (e) { /* best effort */ }
}
const weightKg = (w, unit) => r2(num(w) * ({ kg: 1, t: 1000, lb: 0.45359237 }[String(unit || 'kg').toLowerCase()] || 1));

// ───────────── reference data
S.reference = async () => ({
  statuses: C.STATUSES, approvalStatuses: C.APPROVAL_STATUSES, paymentStatuses: C.PAYMENT_STATUSES, bookingTypes: C.BOOKING_TYPES, transportModes: C.TRANSPORT_MODES, priorities: C.PRIORITIES, serviceTypes: C.SERVICE_TYPES,
  cargoCategories: C.CARGO_CATEGORIES, specialCategories: C.SPECIAL_CATEGORIES, vehicleTypes: C.VEHICLE_TYPES, packaging: C.PACKAGING, incoterms: C.INCOTERMS, currencies: C.CURRENCIES, freightTypes: C.FREIGHT_TYPES,
  containerTypes: C.CONTAINER_TYPES, paymentTerms: C.PAYMENT_TERMS, customerTypes: C.CUSTOMER_TYPES, docTypes: C.DOC_TYPES, docStatuses: C.DOC_STATUSES, rejectionCategories: C.REJECTION_CATEGORIES, cancelReasons: C.CANCEL_REASONS,
  modifiable: C.MODIFIABLE, domesticCountry: C.DOMESTIC_COUNTRY, geo: C.GEO, ports: C.PORTS, approval: C.APPROVAL, cancelRules: C.CANCEL_RULES,
  taxRate: num(process.env.BOOKING_TAX_RATE, 0),
  warehouses: await rows("SELECT id, name FROM warehouses WHERE deleted_at IS NULL AND status = 'Operational' ORDER BY name").catch(() => []),
});
S.customers = async (qs = {}) => {
  const r = {}; let w = 'deleted_at IS NULL'; if (qs.q) { r.q = like(qs.q); w += ' AND (LOWER(name) LIKE :q OR LOWER(code) LIKE :q OR LOWER(phone) LIKE :q)'; }
  return rows(`SELECT id, code, name, phone, city, status, kyc_status FROM customers WHERE ${w} ORDER BY name LIMIT 100`, r);
};
/** Saved addresses = distinct addresses the customer used on earlier bookings. */
S.customerProfile = async (id) => {
  const cu = await one('SELECT id, code, name, phone, city, status, kyc_status FROM customers WHERE id = :id AND deleted_at IS NULL', { id }); if (!cu) throw err(404, 'Customer not found.');
  const addr = await rows(`SELECT a.type, a.name, a.company, a.phone, a.email, a.country, a.state, a.city, a.address, a.postal_code, MAX(a.id) last_id FROM booking_addresses a JOIN bookings b ON b.id = a.booking_id
    WHERE b.customer_id = :id AND b.deleted_at IS NULL AND a.type IN ('Pickup','Delivery') AND a.address IS NOT NULL GROUP BY a.type, a.name, a.company, a.phone, a.email, a.country, a.state, a.city, a.address, a.postal_code ORDER BY last_id DESC LIMIT 20`, { id });
  const [{ n }] = await rows('SELECT COUNT(*) n FROM bookings WHERE customer_id = :id AND deleted_at IS NULL', { id });
  const quotations = await rows("SELECT id, number, route, amount, valid_until FROM quotations WHERE customer_id = :id AND deleted_at IS NULL AND status IN ('Approved','Accepted') ORDER BY id DESC LIMIT 50", { id });
  return { ...cu, saved_addresses: addr, bookings_count: Number(n), quotations };
};
/** Eligible fleet: Active + KYC-approved transporters, verified/available vehicles that fit the load, verified/available drivers. */
S.fleet = async (qs = {}) => {
  const cap = num(qs.capacity, 0); let tr = await rows("SELECT id, code, name FROM transporters WHERE deleted_at IS NULL AND status = 'Active' AND kyc_status = 'Approved' AND onboarding_status = 'Approved' ORDER BY name");
  // Master Data > Partner Options by Country: when the country has partner rules, only eligible active partners are offered
  try { const MI = require('./MasterItems'); if (qs.country && await MI.hasPartnerRules(qs.country)) { const ok = new Set((await MI.eligiblePartners({ country: qs.country, service: qs.service, mode: qs.mode })).map((p) => String(p.partner_id))); tr = tr.filter((x) => ok.has(String(x.id))); } } catch (e) { /* master data unavailable: no restriction */ }
  let vs = await rows("SELECT id, plate, type, transporter_id, capacity FROM vehicles WHERE deleted_at IS NULL AND status = 'Available' AND verification_status = 'Verified' ORDER BY plate").catch(async () => rows("SELECT id, plate, type, transporter_id FROM vehicles WHERE deleted_at IS NULL AND status = 'Available' AND verification_status = 'Verified' ORDER BY plate"));
  if (cap > 0 && vs.length && 'capacity' in vs[0]) vs = vs.filter((v) => v.capacity === null || num(v.capacity) >= cap);
  if (qs.vehicle_type) { const t = String(qs.vehicle_type).toLowerCase(); const m = vs.filter((v) => String(v.type || '').toLowerCase().includes(t)); if (m.length) vs = m; }
  if (qs.transporter_id) vs = vs.filter((v) => String(v.transporter_id) === String(qs.transporter_id));
  if (qs.country && tr.length >= 0) { const allowed = new Set(tr.map((x) => String(x.id))); try { if (await require('./MasterItems').hasPartnerRules(qs.country)) vs = vs.filter((v) => allowed.has(String(v.transporter_id))); } catch (e) { /* no restriction */ } }
  let dr = await rows("SELECT id, code, name, transporter_id FROM drivers WHERE deleted_at IS NULL AND status = 'Available' AND verification_status = 'Verified' ORDER BY name");
  if (qs.transporter_id) dr = dr.filter((d) => !d.transporter_id || String(d.transporter_id) === String(qs.transporter_id));
  return { transporters: tr, vehicles: vs, drivers: dr };
};

// ───────────── validation
function validate(b, draft) {
  const e = {}; const p = b.pickup || {}; const d = b.delivery || {}; const cg = b.cargo || {}; const tr = b.transport || {}; const type = b.booking_type;
  if (!b.customer_id && !b.customer_new) e.customer_id = 'Select an existing customer.';
  if (!C.BOOKING_TYPES.includes(type)) e.booking_type = 'Select a booking type.';
  if (b.transport_mode && !C.TRANSPORT_MODES.includes(b.transport_mode)) e.transport_mode = 'Unknown transport mode.';
  if (b.priority && !C.PRIORITIES.includes(b.priority)) e.priority = 'Unknown priority.';
  if (b.customer_type && !C.CUSTOMER_TYPES.includes(b.customer_type)) e.customer_type = 'Unknown customer type.';
  for (const k of ['booking_date', 'pickup_date', 'expected_delivery_date']) if (!isDate(b[k])) e[k] = 'Invalid date.';
  if (b.pickup_date && b.expected_delivery_date && ymd(b.expected_delivery_date) < ymd(b.pickup_date)) e.expected_delivery_date = 'Delivery date cannot be before pickup date.';
  for (const [k, v] of Object.entries({ weight: cg.weight, packages: cg.packages, declared_value: cg.declared_value, length: cg.length, width: cg.width, height: cg.height, volume: cg.volume })) if (v !== undefined && v !== '' && v !== null && !(Number(v) >= 0)) e['cargo.' + k] = 'Must be a non-negative number.';
  for (const [k, pe] of [['pickup', p], ['delivery', d]]) if (pe.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(pe.email)) e[k + '.email'] = 'Invalid email address.';
  if (draft) { if (!String(p.city || '').trim() || !String(d.city || '').trim()) e['pickup.city'] = 'A draft needs at least pickup and delivery cities.'; } else {
    if (!b.transport_mode) e.transport_mode = 'Transport mode is required.';
    if (!b.pickup_date) e.pickup_date = 'Preferred pickup date is required.';
    // optional: bookings made in the Customer app have none; downstream code falls back to the pickup date
    for (const [k, l] of [['name', 'Pickup contact name'], ['phone', 'Pickup mobile number'], ['country', 'Pickup country'], ['city', 'Pickup city'], ['address', 'Pickup address']]) if (!String(p[k] || '').trim()) e['pickup.' + k] = `${l} is required.`;
    for (const [k, l] of [['name', 'Consignee name'], ['phone', 'Consignee mobile number'], ['country', 'Delivery country'], ['city', 'Delivery city'], ['address', 'Delivery address']]) if (!String(d[k] || '').trim()) e['delivery.' + k] = `${l} is required.`;
    if (!String(cg.description || '').trim()) e['cargo.description'] = 'Cargo description is required.';
    if (!(Number(cg.weight) > 0)) e['cargo.weight'] = 'Total weight must be greater than zero.';
    if (!(Number(cg.packages) >= 1)) e['cargo.packages'] = 'Number of packages must be at least 1.';
    if (String(d.address || '').trim() && String(p.city || '').trim().toLowerCase() === String(d.city || '').trim().toLowerCase() && String(p.country || '') === String(d.country || '') && String(p.address || '').trim().toLowerCase() === String(d.address || '').trim().toLowerCase()) e['delivery.address'] = 'Pickup and delivery locations must differ.';
  }
  if (type === 'Domestic Freight') {
    const domCountry = p.country && p.country === d.country && (b.source === 'marketplace' || C.GEO[p.country]) ? p.country : C.DOMESTIC_COUNTRY;   /* a domestic booking stays inside ONE country (its own), never rewritten to the home country */ /* a marketplace load keeps its own country; other bookings stay limited to the home country */
    for (const [k, pe] of [['pickup', p], ['delivery', d]]) if (pe.country && pe.country !== domCountry) e[k + '.country'] = `Domestic bookings are limited to ${domCountry}.`;
    if (b.transport_mode && !draft && b.transport_mode !== 'Road' && b.transport_mode !== 'Rail') e.transport_mode = 'Domestic freight moves by road or rail.';
  }
  if (type === 'International Freight' && !draft) {
    if (p.country && d.country && p.country === d.country) e['delivery.country'] = 'International bookings need different origin and destination countries.';
    const ex = b.exporter || {}; const im = b.importer || {};
    for (const [k, l] of [['name', 'Exporter name'], ['country', 'Exporter country'], ['address', 'Exporter address'], ['phone', 'Exporter contact number']]) if (!String(ex[k] || '').trim()) e['exporter.' + k] = `${l} is required.`;
    for (const [k, l] of [['name', 'Importer name'], ['country', 'Importer country'], ['address', 'Importer address'], ['phone', 'Importer contact number']]) if (!String(im[k] || '').trim()) e['importer.' + k] = `${l} is required.`;
    if (!tr.incoterm) e['transport.incoterm'] = 'Select an Incoterm.'; else if (!C.INCOTERMS.includes(tr.incoterm)) e['transport.incoterm'] = 'Unknown Incoterm.';
    if (!tr.freight_type) e['transport.freight_type'] = 'Select a freight type.';
    if (!tr.origin_port) e['transport.origin_port'] = 'Origin port / airport is required.';
    if (!tr.destination_port) e['transport.destination_port'] = 'Destination port / airport is required.';
    if (!b.currency || !C.CURRENCIES.includes(b.currency)) e.currency = 'Select a currency.';
    if (['FCL', 'LCL'].includes(tr.freight_type) && tr.container_type && !(num(tr.container_qty) >= 1)) e['transport.container_qty'] = 'Container quantity is required.';
  }
  if ((type === 'Special Cargo' || type === 'Heavy Transport') && !draft) {
    if (!cg.special_category || !C.SPECIAL_CATEGORIES.includes(cg.special_category)) e['cargo.special_category'] = 'Select a special cargo category.';
    if (!tr.vehicle_type) e['transport.vehicle_type'] = 'Required vehicle type is required.';
    if (cg.special_category === 'Hazardous Cargo' && !String(cg.hazard_class || '').trim()) e['cargo.hazard_class'] = 'Hazardous material classification is required.';
    if (cg.special_category === 'Temperature-Controlled Cargo' && !String(cg.temperature || '').trim()) e['cargo.temperature'] = 'Temperature requirement is required.';
    if (!(num(cg.length) > 0 && num(cg.width) > 0 && num(cg.height) > 0)) e['cargo.length'] = 'Cargo dimensions are required for special cargo.';
  }
  if (Object.keys(e).length) throw err(422, 'Please correct the highlighted fields.', e);
}

// ───────────── pricing (tariff engine / approved quotation / staff-entered charges; never invented)
async function calcPricing(b, t) {
  const p = b.pricing || {}; const tr = b.transport || {}; const o = (b.pickup || {}).city; const d = (b.delivery || {}).city; let freight = num(p.freight); let source = 'manual'; let tariffId = null; let quotationId = null; const notes = [];
  if (p.quotation_id) {
    const q = await one('SELECT id, customer_id, amount, status, valid_until FROM quotations WHERE id = :id AND deleted_at IS NULL', { id: p.quotation_id }, t);
    if (!q) throw err(422, 'Quotation not found.', { 'pricing.quotation_id': 'Select an existing quotation.' });
    if (b.customer_id && String(q.customer_id) !== String(b.customer_id)) throw err(422, 'The quotation belongs to a different customer.', { 'pricing.quotation_id': 'Quotation does not belong to this customer.' });
    if (q.status !== 'Approved' && q.status !== 'Accepted') throw err(422, `Quotation is ${q.status}; only approved quotations can be applied.`, { 'pricing.quotation_id': `Quotation is ${q.status}.` });
    freight = num(q.amount); source = 'quotation'; quotationId = q.id;
  } else if (p.use_tariff !== false && b.booking_type !== 'International Freight' && (!b.transport_mode || b.transport_mode === 'Road') && C.VEHICLE_CLASS[tr.vehicle_type] && o && d) {
    try { const pr = await require('../controllers/Api/BookingFlowController').price(o, d, C.VEHICLE_CLASS[tr.vehicle_type], []); freight = pr.freight; source = 'tariff'; tariffId = pr.tariff_id; notes.push(`Tariff: ${pr.distance_km} km`); } catch (e) { notes.push('No active tariff for this route and vehicle class; freight entered manually.'); }
  } else if (b.booking_type === 'International Freight') notes.push('International freight is quoted manually or from an approved quotation.');
  const lines = { freight: r2(freight), loading: r2(num(p.loading)), unloading: r2(num(p.unloading)), handling: r2(num(p.handling)), insurance: r2(num(p.insurance)), additional: r2(num(p.additional)), discount: r2(num(p.discount)) };
  for (const [k, v] of Object.entries(lines)) if (v < 0) throw err(422, 'Charges cannot be negative.', { ['pricing.' + k]: 'Must be zero or more.' });
  const gross = lines.freight + lines.loading + lines.unloading + lines.handling + lines.insurance + lines.additional;
  if (lines.discount > gross) throw err(422, 'Discount cannot exceed the charges.', { 'pricing.discount': 'Discount exceeds charges.' });
  const taxRate = num(p.tax_rate, num(process.env.BOOKING_TAX_RATE, 0)); if (taxRate < 0 || taxRate > 100) throw err(422, 'Invalid tax rate.', { 'pricing.tax_rate': '0 - 100' });
  const sub = r2(gross - lines.discount); const tax = r2(sub * taxRate / 100);
  return { ...lines, tax_rate: taxRate, tax, total: r2(sub + tax), currency: b.currency || p.currency || 'XAF', payment_terms: str(p.payment_terms, 40), source, tariff_id: tariffId, quotation_id: quotationId, note: notes.join(' ') || null };
}
S.price = async (b) => calcPricing(b || {});
async function savePricing(t, id, pr, user) {
  const cur = await one('SELECT MAX(version) v FROM booking_pricing WHERE booking_id = :id', { id }, t);
  await run('UPDATE booking_pricing SET is_current = :f WHERE booking_id = :id', { f: false, id }, t);
  await run(`INSERT INTO booking_pricing (booking_id, version, is_current, freight, loading, unloading, handling, insurance, additional, discount, tax_rate, tax, total, currency, payment_terms, source, tariff_id, quotation_id, locked, note, created_by, created_at, updated_at)
    VALUES (:id,:v,:t,:freight,:loading,:unloading,:handling,:insurance,:additional,:discount,:tax_rate,:tax,:total,:currency,:payment_terms,:source,:tariff_id,:quotation_id,:f,:note,:u,:at,:at)`,
  { ...pr, id, v: Number(cur && cur.v || 0) + 1, t: true, f: false, u: user ? user.id : null, at: now() }, t);
  await run('UPDATE bookings SET amount = :a, currency = :cur, quotation_id = :q, updated_at = :at WHERE id = :id', { a: pr.total, cur: pr.currency, q: pr.quotation_id, at: now(), id }, t);
}

// ───────────── history / numbering
async function hist(t, id, c, o) {
  const { user, ip } = ctxOf(c);
  await run(`INSERT INTO booking_status_history (booking_id, kind, from_status, to_status, action, remarks, old_values, new_values, performed_by, user_name, user_role, ip_address, created_at)
    VALUES (:id,:kind,:from,:to,:action,:rem,:old,:new,:u,:un,:ur,:ip,:at)`, { id, kind: o.kind || 'status', from: o.from || null, to: o.to || null, action: o.action, rem: o.remarks ? String(o.remarks).slice(0, 500) : null, old: o.old ? JSON.stringify(o.old) : null, new: o.new ? JSON.stringify(o.new) : null, u: user ? user.id : null, un: user ? user.name : null, ur: user ? user.role : null, ip, at: now() }, t);
}
async function nextNumber(t) {
  for (let i = 0; i < 20; i++) {
    const m = await one('SELECT COALESCE(MAX(id), 0) m FROM bookings', {}, t); const n = `BKG-${92000 + Number(m.m) + 1 + i}`;
    if (!(await one('SELECT id FROM bookings WHERE number = :n', { n }, t))) return n;
  }
  throw err(409, 'Could not allocate a unique booking ID. Try again.');
}
const mustBook = async (id, t) => { const b = await one('SELECT * FROM bookings WHERE id = :id AND deleted_at IS NULL', { id }, t); if (!b) throw err(404, 'Booking not found.'); b.status = normStatus(b.status); return b; };
S.exists = (id) => mustBook(id);

/** Move the lifecycle status through the transition table. */
async function move(t, b, to, c, o = {}) {
  if (!(C.NEXT[b.status] || []).includes(to)) throw err(409, `A booking that is "${b.status}" cannot move to "${to}".`);
  const patch = { status: to, updated_at: now(), ...(o.patch || {}) };
  const park = ['Modification Requested', 'Cancellation Requested'].includes(to); if (park) patch.prev_status = b.status;
  const keys = Object.keys(patch); const rep = { id: b.id }; keys.forEach((k) => { rep['p_' + k] = patch[k]; });
  await run(`UPDATE bookings SET ${keys.map((k) => `${k} = :p_${k}`).join(', ')} WHERE id = :id`, rep, t);
  await hist(t, b.id, c, { from: b.status, to, action: o.action || `Status changed to ${to}`, remarks: o.remarks });
  return { ...b, ...patch };
}
async function resume(t, b, c, action, remarks) {   // back to the status a modification/cancellation request interrupted
  const to = b.prev_status || 'Approved';
  await run('UPDATE bookings SET status = :s, prev_status = NULL, updated_at = :at WHERE id = :id', { s: to, at: now(), id: b.id }, t);
  await hist(t, b.id, c, { from: b.status, to, action, remarks });
}

// ───────────── completeness / required documents
async function requiredDocs(b, cargo, tr, addr, t) {
  if (b.load_kind === 'household') return [];   // household moves need no cargo documents
  const type = b.booking_type || 'Domestic Freight'; const req = []; const add = (d, verify) => { if (d && !req.find((x) => x.doc_type === d)) req.push({ doc_type: d, verify: !!verify }); };
  if (type === 'International Freight') {
    for (const d of C.BASE_DOCS.International) add(d); for (const d of C.METHOD_DOCS[b.transport_mode] || []) add(d);
    // country-specific rules (admin-editable table): require / waive per jurisdiction
    const OC = require('../support/OrderConfig');
    const label = (k) => OC.DOCS[k] || k;
    const dest = addr.Delivery && addr.Delivery.country; const org = addr.Pickup && addr.Pickup.country;
    for (const [jur, dir] of [[dest, 'import'], [org, 'export']]) {
      if (!jur) continue;
      const rules = await rows("SELECT doc_type, action FROM document_rules WHERE active = :a AND LOWER(jurisdiction) = :j AND (direction IS NULL OR direction = :d)", { a: true, j: jur.toLowerCase(), d: dir }, t).catch(() => []);
      for (const r of rules) { const lb = label(r.doc_type); if (r.action === 'require') add(lb); else { const i = req.findIndex((x) => x.doc_type === lb); if (i >= 0) req.splice(i, 1); } }
    }
  }
  if (type === 'International Freight' && b.scope === 'international' && ['air', 'sea'].includes(b.mode)) {   // same list the customer app shows
    const FC = require('../support/FreightConfig'); const d = js(b.details) || {};
    if (FC.MODES[b.mode]) for (const id of FC.requiredDocs({ scope: b.scope, mode: b.mode, trade_type: b.trade_type, category: d.category })) add(FC.DOCS[id] || id);
  }
  if ((type === 'Special Cargo' || type === 'Heavy Transport') && cargo) {
    for (const d of C.SPECIAL_DOCS[cargo.special_category] || []) add(d, true);
    if (cargo.permit_required) add('Route Permit', true);
    if (cargo.insurance_required) add('Insurance Certificate', false);
  }
  // Master Data > Document Types: mandatory documents whose country / service / mode / cargo-classification scope matches this booking
  try {
    const dest = (addr.Delivery && addr.Delivery.country) || (addr.Pickup && addr.Pickup.country) || 'CM';
    for (const d of await require('./MasterItems').requiredDocuments({ country: dest, service: b.booking_type || b.service, mode: b.transport_mode, cargo: cargo && cargo.category, date: b.pickup_date })) if (d.mandatory) add(d.name, d.verification);
  } catch (e) { /* master data unavailable: keep built-in rules */ }
  return req;
}
async function assess(id, t) {
  await require('./FreightAdminSync').ensureRecords(id, t);   // international air/sea bookings made in the customer app: build the admin detail records + quote once
  const b = await mustBook(id, t); const cargo = await one('SELECT * FROM booking_cargo_details WHERE booking_id = :id', { id }, t); const tr = await one('SELECT * FROM booking_transport_requirements WHERE booking_id = :id', { id }, t);
  const addr = {}; for (const a of await rows('SELECT * FROM booking_addresses WHERE booking_id = :id', { id }, t)) addr[a.type] = { ...a, time: a.scheduled_time, point: require('./GeoPoints').view(a.latitude, a.longitude, a.geo_source) };   // the details page reads the same saved point as the edit form
  const docs = await rows('SELECT doc_type, status FROM booking_documents WHERE booking_id = :id', { id }, t); const kind = kindOf(b.service);
  if (b.scope === 'international') {   // documents the customer uploaded on the freight booking count towards the admin checklist
    const FD = require('../support/FreightConfig').DOCS;
    for (const d of await rows("SELECT doc_type, status FROM freight_documents WHERE owner_type = 'booking' AND owner_id = :id AND deleted_at IS NULL", { id }, t)) docs.push({ doc_type: FD[d.doc_type] || d.doc_type, status: /^(approved|verified|accepted)$/i.test(d.status) ? 'Verified' : d.status });
  } const ex = js(cargo && cargo.extra) || {}; const req = kind === 'freight' ? await requiredDocs(b, cargo, tr, addr, t) : [];
  const missing = [];
  try {   // System Settings > Booking Rules (0 = off)
    const SS = require('./SystemSettings'); const minKg = Number(await SS.get('booking.min_weight_kg')) || 0; const wkg = cargo && num(cargo.weight) > 0 ? weightKg(cargo.weight, cargo.weight_unit) : num(b.weight_kg);
    if (minKg > 0 && wkg > 0 && wkg < minKg) missing.push('Cargo weight is below the minimum of ' + minKg + ' kg.');
    const adv = Number(await SS.get('booking.max_advance_days')) || 0; if (adv > 0 && b.pickup_date && new Date(b.pickup_date) > new Date(Date.now() + adv * 86400000)) missing.push('Pickup date is more than ' + adv + ' days ahead.');
  } catch (e) { /* settings unavailable */ }
  try {   // Master Data geography: the state/region must belong to the selected country
    const G = require('./GeoMaster'); for (const k of ['Pickup', 'Delivery']) { const x = addr[k]; if (x && x.country && x.state && !Object.keys(C.GEO[x.country] || {}).includes(x.state)) { try { await G.validate({ country: x.country, state: x.state }); } catch (e) { if (e.status === 422 && /State/.test(e.message)) missing.push(k + ' state/region does not belong to ' + x.country + '.'); } } }
  } catch (e) { /* geography unavailable */ }
  const cu = await one('SELECT status, kyc_status FROM customers WHERE id = :id', { id: b.customer_id }, t); if (!cu || cu.status !== 'Active') missing.push('Customer account is not active.');
  if (kind === 'warehousing') {
    const w = ex.warehouse || {}; const st = ex.storage || {};
    if (!w.warehouse_id) missing.push('Warehouse is not selected.'); if (!w.storage_type) missing.push('Storage type is missing.');
    if (!(num(st.space) > 0) || !st.space_unit) missing.push('Storage space and unit are required.');
    if (!st.duration && !(num(st.duration_months) > 0)) missing.push('Storage duration is missing.');
    if (!st.start_date && !b.pickup_date) missing.push('Storage start date is missing.');
  } else if (kind === 'parcel') {
    const d = addr.Delivery || {}; const p = addr.Pickup || {}; const pc = ex.parcel || {}; const pk = (ex.packages && ex.packages[0]) || {}; const dm = pc.dimensions || { length_cm: num(pk.length_m) * 100, width_cm: num(pk.width_m) * 100, height_cm: num(pk.height_m) * 100 };
    if (!(pc.receiver_name || d.name)) missing.push('Receiver name is missing.'); if (!(pc.receiver_phone || d.phone)) missing.push('Receiver phone is missing.');
    if (!cargo || !cargo.category) missing.push('Parcel category is missing.');
    if (!cargo || !(num(cargo.weight) > 0)) missing.push('Parcel weight is required.');
    if (!(num(dm.length_cm) > 0 && num(dm.width_cm) > 0 && num(dm.height_cm) > 0)) missing.push('Parcel dimensions are required.');
    if (!(pc.service_level || (ex.pricing && ex.pricing.service_level))) missing.push('Service level is missing.');
    if (!p.address) missing.push('Pickup address is missing.'); if (!p.city && !b.origin) missing.push('Pickup city is missing.');
    if (!d.address) missing.push('Delivery address is missing.'); if (!d.city && !b.destination) missing.push('Delivery city is missing.');
    if (!b.pickup_date) missing.push('Pickup date is missing.');
  } else {
    const FA = require('./FreightAdminSync');
    if (FA.isFreight(b)) {   // air/sea freight is airport/port based: the form collects origin/destination (+ airports), not pickup/delivery contacts or street addresses
      if (!str(b.origin) || !str(b.destination)) missing.push('Origin and destination are required.');
      const fd = js(b.details) || {};
      if (b.mode === 'air' && (!fd.origin_airport || !fd.destination_airport)) missing.push('Origin and destination airports are required.');
      if (b.mode === 'sea' && (!fd.port_of_loading || !fd.port_of_discharge)) missing.push('Port of loading and discharge are required.');
    } else for (const [k, l] of [['Pickup', 'Pickup'], ['Delivery', 'Delivery']]) { const a = addr[k]; if (!a || !a.address || !a.city || !a.name || !a.phone) missing.push(`${l} contact, city and address are incomplete.`); }
    if (b.load_kind !== 'household' && (!(cargo && cargo.description || b.cargo_description) || !(num(cargo && cargo.weight) > 0 || num(b.weight_kg) > 0))) missing.push('Cargo description and weight are required.');   // freight bookings keep these on the booking itself
    if (!b.pickup_date) missing.push('Preferred pickup date is missing.');
  }
  if (b.service === 'Specialised & Hazardous') { const f = ex.service_details || {}; if (/hazard|dangerous|explosive|flammable|toxic/i.test(String(f.nature || ''))) { const have = Array.isArray(f.compliance_documents) ? f.compliance_documents : []; for (const k of ['un_classification', 'msds']) if (!have.includes(k)) missing.push(`Hazardous cargo: ${k === 'msds' ? 'MSDS' : 'UN classification'} is missing.`); } }
  const price = await one('SELECT total FROM booking_pricing WHERE booking_id = :id AND is_current = :c', { id, c: true }, t); if (!price || !(num(price.total) > 0)) {
    // Road pricing: a locked ASHIA price (or a price-on-request snapshot, which goes out for quotations) needs no typed price.
    let snap = null; try { if (b.price_snapshot_id) snap = await one('SELECT status, price_on_request, total FROM road_price_snapshots WHERE reference = :s', { s: b.price_snapshot_id }, t); } catch (e) { snap = null; }
    const okSnap = snap && (snap.price_on_request || (snap.status === 'Locked' && num(snap.total) > 0) || num(b.amount) > 0);
    if (!okSnap) missing.push('Pricing has not been calculated (total must be greater than zero).');
  }
  for (const r of req) {
    const have = docs.filter((d) => d.doc_type === r.doc_type);
    if (!have.length) missing.push(`Required document missing: ${r.doc_type}.`);
    else if (r.verify && !have.some((d) => d.status === 'Verified')) missing.push(`${r.doc_type} must be verified before approval.`);
    else if (have.every((d) => d.status === 'Rejected')) missing.push(`${r.doc_type} was rejected; upload a valid copy.`);
  }
  if (b.booking_type === 'International Freight') for (const k of ['Exporter', 'Importer']) if (!addr[k] || !addr[k].name) missing.push(`${k} details are missing.`);
  return { booking: b, cargo, transport: tr, addr, required: req, missing };
}

// ───────────── dashboard / list
S.stats = async (qs = {}) => {
  const T = S.TYPE_SQL; const ST = S.STATUS_SQL;
  const types = String(qs.booking_type || '').split(',').map((x) => x.trim()).filter(Boolean); const rep = {}; let tw = '';   // optional per-type scope (typed booking screens)
  if (types.length) { tw = ` AND ${T} IN (${types.map((x, i) => { rep['t' + i] = x; return ':t' + i; }).join(',')})`; }
  const r = await one(`SELECT COUNT(*) total,
    SUM(CASE WHEN ${ST} = 'Submitted' THEN 1 ELSE 0 END) new_requests, SUM(CASE WHEN ${ST} = 'Under Review' THEN 1 ELSE 0 END) pending_review, SUM(CASE WHEN ${ST} = 'Pending Approval' THEN 1 ELSE 0 END) pending_approval,
    SUM(CASE WHEN ${ST} = 'Approved' THEN 1 ELSE 0 END) approved, SUM(CASE WHEN ${ST} = 'Rejected' THEN 1 ELSE 0 END) rejected, SUM(CASE WHEN ${ST} = 'Confirmed' THEN 1 ELSE 0 END) confirmed,
    SUM(CASE WHEN ${T} = 'Domestic Freight' THEN 1 ELSE 0 END) domestic, SUM(CASE WHEN ${T} = 'International Freight' THEN 1 ELSE 0 END) international, SUM(CASE WHEN ${T} IN ('Special Cargo','Heavy Transport') THEN 1 ELSE 0 END) special
    FROM bookings b WHERE b.deleted_at IS NULL${tw}`, rep);
  const sub = (tbl) => `SELECT COUNT(*) n FROM ${tbl} x JOIN bookings b ON b.id = x.booking_id WHERE x.status = 'Pending' AND b.deleted_at IS NULL${tw}`;
  const m = await one(sub('booking_modifications'), rep); const cn = await one(sub('booking_cancellations'), rep);
  const o = {}; for (const [k, v] of Object.entries(r)) o[k] = Number(v || 0); o.modification_requests = Number(m.n); o.cancellation_requests = Number(cn.n); return o;
};
const SORT = { number: 'b.number', booking_date: S.DATE_SQL, customer: 'c.name', amount: 'b.amount', status: S.STATUS_SQL, weight: 'b.weight_kg', origin: 'b.origin', destination: 'b.destination', created_at: 'b.created_at', booking_type: S.TYPE_SQL };
const BASE = 'FROM bookings b LEFT JOIN customers c ON c.id = b.customer_id LEFT JOIN users u ON u.id = b.created_by';
const COLS = `b.id, b.number, b.booking_reference, b.customer_id, c.code customer_code, c.name customer_name, COALESCE(b.customer_type, 'Individual') customer_type, ${S.DATE_SQL} booking_date, ${S.TYPE_SQL} booking_type,
  b.cargo_category, b.origin pickup_location, b.destination, CASE WHEN b.service IN ('Project & Heavy Lift', 'Specialised & Hazardous', 'Bulk Cargo') THEN NULL ELSE b.weight_kg END total_weight, ${S.MODE_SQL} transport_mode, ${S.LABEL_SQL} service_label, b.amount quoted_amount, b.currency, b.payment_status, ${S.STATUS_SQL} status, b.approval_status, b.priority,
  b.pickup_date, b.expected_delivery_date, b.move_type, COALESCE(u.name, CASE WHEN b.source = 'customer_app' OR b.created_by IS NULL THEN 'Customer / System' END) created_by_name, b.created_at`;
S.list = async (qs = {}) => {
  const w = ['b.deleted_at IS NULL']; const r = {};
  if (qs.q) { r.q = like(qs.q); w.push('(LOWER(b.number) LIKE :q OR LOWER(c.name) LIKE :q OR LOWER(c.code) LIKE :q OR LOWER(b.booking_reference) LIKE :q)'); }
  const multi = (v, sql, key) => { const a = String(v).split(',').map((x) => x.trim()).filter(Boolean); if (!a.length) return; w.push(`${sql} IN (${a.map((x, i) => { r[key + i] = x; return ':' + key + i; }).join(',')})`); };
  if (qs.move_type) multi(qs.move_type, 'b.move_type', 'mt'); if (qs.booking_type) multi(qs.booking_type, S.TYPE_SQL, 'bt'); if (qs.status) multi(qs.status, S.STATUS_SQL, 'st');
  if (qs.approval_status) { r.as = qs.approval_status; w.push('b.approval_status = :as'); } if (qs.payment_status) { r.ps = qs.payment_status; w.push('b.payment_status = :ps'); }
  if (qs.category) { const m = { domestic: ['Domestic Freight'], international: ['International Freight'], special: ['Special Cargo', 'Heavy Transport'] }[qs.category]; if (m) multi(m.join(','), S.TYPE_SQL, 'cat'); }
  if (qs.customer_id) { r.cid = qs.customer_id; w.push('b.customer_id = :cid'); } if (qs.pending_approval) w.push("b.status = 'Pending Approval'");
  if (qs.origin) { r.o = like(qs.origin); w.push('LOWER(b.origin) LIKE :o'); } if (qs.destination) { r.d = like(qs.destination); w.push('LOWER(b.destination) LIKE :d'); }
  if (qs.from) { r.from = qs.from; w.push(`${S.DATE_SQL} >= :from`); } if (qs.to) { r.to = qs.to; w.push(`${S.DATE_SQL} <= :to`); }
  const size = Math.min(100, Math.max(1, Number(qs.size) || 15)); const page = Math.max(1, Number(qs.page) || 1);
  const order = `${SORT[qs.sort] || 'b.id'} ${String(qs.dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC'}, b.id DESC`; const where = w.join(' AND ');
  const total = Number((await one(`SELECT COUNT(*) n ${BASE} WHERE ${where}`, r)).n);
  const data = await rows(`SELECT ${COLS} ${BASE} WHERE ${where} ORDER BY ${order} LIMIT ${size} OFFSET ${(page - 1) * size}`, r);
  for (const x of data) x.booking_type_label = x.service_label && /^(Domestic )?(Air|Sea) Freight$/.test(x.service_label) ? x.service_label : x.booking_type;   // same service name as the detail header
  return { rows: data, total, page, size, pages: Math.max(1, Math.ceil(total / size)) };
};
S.pendingApproval = async (qs = {}) => S.list({ ...qs, pending_approval: 1 });

// ───────────── single booking
async function paymentSnapshot(t, b) {
  const inv = await rows(`SELECT DISTINCT i.id, i.number, i.amount, i.paid, i.shipment_id FROM invoices i LEFT JOIN shipments s ON s.id = i.shipment_id WHERE (i.booking_id = :id OR s.booking_id = :id) AND i.deleted_at IS NULL ORDER BY i.id`, { id: b.id }, t).then((l) => l.map((i) => ({ ...i, status: num(i.paid) >= num(i.amount) && num(i.amount) > 0 ? 'Paid' : num(i.paid) > 0 ? 'Partially Paid' : 'Unpaid' })));
  const pay = inv.length ? await rows(`SELECT p.number, p.invoice_id, p.method, p.amount, p.paid_on, p.status FROM payments p WHERE p.invoice_id IN (${inv.map((i) => Number(i.id)).join(',')}) ORDER BY p.id`, {}, t).catch(() => []) : [];
  const amount = inv.reduce((s, i) => s + num(i.amount), 0); const paid = inv.reduce((s, i) => s + num(i.paid), 0);
  let status = b.payment_status; if (!['Refund Pending', 'Refunded'].includes(status) && inv.length) status = paid >= amount && amount > 0 ? 'Paid' : paid > 0 ? 'Partially Paid' : 'Unpaid';
  // price, balance and the "On credit" release (who / when / why: the reason is kept in the booking history)
  const pr = await one('SELECT total, currency FROM booking_pricing WHERE booking_id = :id AND is_current = :c', { id: b.id, c: true }, t).catch(() => null);
  const total = r2(num(pr && pr.total, num(b.amount))); const currency = String(b.currency || (pr && pr.currency) || 'XAF').toUpperCase();
  const onCredit = b.on_credit === true || b.on_credit === 1;
  const who = onCredit && b.on_credit_by ? await one('SELECT id, name FROM users WHERE id = :i', { i: b.on_credit_by }, t).catch(() => null) : null;
  const why = onCredit ? await one("SELECT remarks FROM booking_status_history WHERE booking_id = :id AND action = 'Marked on credit' ORDER BY id DESC", { id: b.id }, t).catch(() => null) : null;
  const priced = total > 0 && !['Rejected', 'Cancelled', 'Draft'].includes(normStatus(b.status));
  return { invoices: inv, payments: pay, invoiced: r2(amount), paid: r2(paid), status,
    total, balance: r2(Math.max(0, total - paid)), currency,
    on_credit: onCredit, on_credit_by: b.on_credit_by || null, on_credit_by_name: who ? who.name : null, on_credit_at: b.on_credit_at || null, on_credit_reason: why ? why.remarks : null,
    needs_invoice: priced && !inv.length && !['international'].includes(b.scope || '') && b.booking_type !== 'International Freight' && !['International Freight'].includes(b.booking_type_v || '') };   // priced but nothing invoiced yet: staff can create the invoice
}
/** Staff view of a booking's documents: staff uploads (booking_documents) plus the files the customer uploaded in the app (freight_documents, ids "f<id>"). */
const FSTATUS = { approved: 'Verified', verified: 'Verified', accepted: 'Verified', rejected: 'Rejected', pending: 'Pending' };
const DRIVER_ROOT = path.resolve(UPLOAD_ROOT, '..', 'driver');
const DRIVER_DOC_LABEL = { loading_photo: 'Loading photo', arrival_photo: 'Arrival photo', loading_document: 'Loading document', seal: 'Seal', pod: 'Proof of delivery', unloading: 'Unloading record', unloading_photo: 'Unloading photo', delivery_photo: 'Delivery photo', cargo_discrepancy: 'Cargo discrepancy', inspection_photo: 'Pre-trip inspection photo' };
const DRIVER_DOC_MIME = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };
/** What the driver captured on the trip (seal number, loading / arrival photos, loading documents, POD ...), shown with the booking's documents. Ids: d<record>-<n> (a file) and d<record>-s (a seal / container number, no file). */
async function driverDocuments(id, t) {
  const recs = await rows("SELECT r.id, r.kind, r.status, r.data, r.created_at, dv.name driver_name FROM driver_records r JOIN dispatches d ON d.id = r.dispatch_id JOIN shipments s ON s.id = d.shipment_id LEFT JOIN drivers dv ON dv.id = r.driver_id WHERE s.booking_id = :id AND r.kind NOT IN ('location','route_cache','notification','state','location_sharing','instructions_ack','readiness_ack','message') ORDER BY r.id DESC", { id }, t).catch(() => []);
  const out = [];
  for (const r of recs) {
    const x = js(r.data) || {}; const label = DRIVER_DOC_LABEL[r.kind] || String(r.kind).replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()); const base = { doc_type: label, context: 'Driver app', status: 'Received', review_note: null, created_at: r.created_at, uploaded_by: r.driver_name ? `Driver ${r.driver_name}` : 'Driver', source: 'driver' };
    (Array.isArray(x.files) ? x.files : []).forEach((f, i) => { const ext = String(f.path || f.name || '').split('.').pop().toLowerCase(); out.push({ ...base, id: `d${r.id}-${i}`, original_name: f.name || path.basename(String(f.path || label)), mime: f.mime || DRIVER_DOC_MIME[ext] || 'application/octet-stream', size: Number(f.size) || 0 }); });
    if (x.seal_number || x.container_number) out.push({ ...base, id: `d${r.id}-s`, original_name: [x.seal_number && `Seal ${x.seal_number}`, x.container_number && `Container ${x.container_number}`].filter(Boolean).join(' · '), mime: 'text/plain', size: 0, no_file: true, seal_number: x.seal_number || null, container_number: x.container_number || null });
  }
  return out;
}
async function allDocuments(id, b, t) {
  const own = [...(await rows('SELECT d.id, d.doc_type, d.original_name, d.mime, d.size, d.context, d.status, d.review_note, d.created_at, u.name uploaded_by FROM booking_documents d LEFT JOIN users u ON u.id = d.uploaded_by WHERE d.booking_id = :id ORDER BY d.id DESC', { id }, t)), ...(await driverDocuments(id, t))].sort((x, y) => new Date(y.created_at) - new Date(x.created_at));
  if (!(b && b.scope === 'international')) return own;
  const FD = require('../support/FreightConfig').DOCS;
  const cust = (await rows("SELECT d.id, d.doc_type, d.original_name, d.mime, d.size, d.status, d.reviewer_note, d.created_at FROM freight_documents d WHERE d.owner_type = 'booking' AND d.owner_id = :id AND d.deleted_at IS NULL ORDER BY d.id DESC", { id }, t))
    .map((d) => ({ id: `f${d.id}`, doc_type: FD[d.doc_type] || d.doc_type, doc_key: d.doc_type, original_name: d.original_name, mime: d.mime, size: d.size, context: 'Customer app', status: FSTATUS[String(d.status).toLowerCase()] || d.status, review_note: d.reviewer_note || null, created_at: d.created_at, uploaded_by: 'Customer', source: 'customer' }));
  return [...cust, ...own].sort((x, y) => new Date(y.created_at) - new Date(x.created_at));
}
/** One real state per required document: missing / uploaded_pending / verified / rejected, with the file to open. */
function docChecklist(required, docs, bid) {
  return required.map((r) => {
    const have = docs.filter((x) => x.doc_type === r.doc_type); const pick = have.find((x) => x.status === 'Verified') || have.find((x) => x.status === 'Pending') || have[0] || null;
    const state = !pick ? 'missing' : pick.status === 'Verified' ? 'verified' : pick.status === 'Rejected' ? 'rejected' : 'uploaded_pending';
    return { ...r, state, status: { missing: 'Missing', uploaded_pending: 'Uploaded - pending verification', verified: 'Verified', rejected: 'Rejected' }[state], document_id: pick ? pick.id : null, file_name: pick ? pick.original_name : null, file_url: pick ? `/admin/bookings-api/${bid}/documents/${pick.id}/file?inline=1` : null, review_note: pick ? pick.review_note : null };
  });
}
S.get = async (id, c) => {
  const b = await one(`SELECT b.*, ${S.TYPE_SQL} booking_type_v, ${S.DATE_SQL} booking_date_v, ${S.MODE_SQL} transport_mode_v, ${S.LABEL_SQL} service_label, c.code customer_code, c.name customer_name, c.phone customer_phone, c.city customer_city, c.kyc_status customer_kyc, u.name created_by_name ${BASE} WHERE b.id = :id AND b.deleted_at IS NULL`, { id });
  if (!b) throw err(404, 'Booking not found.');
  try { await require('./SmartAlert').healAssignment(id); } catch (e) { /* never block the page */ }
  try { await require('./SmartAlert').syncShipmentEta(id); } catch (e) { /* ETA follows the accepted quotation */ }
  try { await require('./TripControl').catchUp(id); } catch (e) { /* the page never waits on the trip sync */ }   // trip moved by the driver app but not yet written to the booking / shipment / history   // self-heal: copy a smart-alert assignment onto the booking if an older version never did (no dependency on a one-off migration)
  if (['Approved', 'Confirmed', 'Shipment Created', 'Picked Up', 'In Transit', 'Delivered', 'Completed'].includes(normStatus(b.status)) && (!b.approval_status || /^not.?submitted$/i.test(String(b.approval_status)))) {   // a booking the smart flow approved (quotation accepted) must not read "Not Submitted"
    await run("UPDATE bookings SET approval_status = 'Approved', approved_at = COALESCE(approved_at, :n) WHERE id = :id", { n: now(), id }).catch(() => {}); b.approval_status = 'Approved';
  }
  b.status = normStatus(b.status); b.booking_type = b.booking_type_v; b.booking_date = b.booking_date_v; b.transport_mode = b.transport_mode_v; b.booking_type_label = b.service_label && require('./FreightAdminSync').isFreight(b) ? b.service_label : b.booking_type; if (!b.service_type && require('./FreightAdminSync').isFreight(b)) b.service_type = b.service_label; delete b.transport_mode_v; delete b.booking_type_v; delete b.booking_date_v;
  { const FS0 = require('./FreightAdminSync'); b.freight_info = await FS0.syncDetails(b);
    if (b.freight_info) {   // everything the customer app sent, plus the 4 (category-dependent) required documents with their upload status
      const FC = require('../support/FreightConfig'); const dd = js(b.details) || {};
      const up = await rows("SELECT id, doc_type, original_name, status, created_at FROM freight_documents WHERE owner_type = 'booking' AND owner_id = :id AND deleted_at IS NULL ORDER BY id DESC", { id: b.id }).catch(() => []);
      Object.assign(b.freight_info, { mode: b.mode, scope: b.scope, pickup_date: b.pickup_date, weight_kg: b.weight_kg, packages: dd.packages || b.total_packages || null, container_size: dd.container_size || null, port_of_loading: dd.port_of_loading || null, port_of_discharge: dd.port_of_discharge || null,
        transit_country: dd.transit_country || null, final_destination_country: dd.final_destination_country || null, category: (FC.CATEGORIES[dd.category] || {}).label || dd.category || null,
        required_documents: FC.docList(FC.requiredDocs({ scope: b.scope, mode: b.mode, trade_type: b.trade_type, category: dd.category })).map((r) => { const f = up.find((x) => x.doc_type === r.id); return { id: r.id, label: r.label, uploaded: !!f, status: f ? f.status : 'Not uploaded', file: f ? f.original_name : null, uploaded_at: f ? f.created_at : null }; }) });
    } }
  b.load = await require('./Household').view(b.id); delete b.household_details;
  const a = await assess(id); const ps = await paymentSnapshot(null, b);
  const lq = await one('SELECT id, number, status, amount FROM quotations WHERE booking_id = :id AND deleted_at IS NULL ORDER BY id DESC', { id });
  if (lq) { b.quotation_id = b.quotation_id || lq.id; b.quotation_number = lq.number; b.quotation_status = lq.status; b.quoted_amount = lq.amount; }
  if (ps.status !== b.payment_status) { await run('UPDATE bookings SET payment_status = :s WHERE id = :id', { s: ps.status, id }); b.payment_status = ps.status; }
  const addr = a.addr;
  for (const key of ['Pickup', 'Delivery']) if (addr[key] && addr[key].warehouse_id) {
    const wh = await one('SELECT name, status FROM warehouses WHERE id = :id AND deleted_at IS NULL', { id: addr[key].warehouse_id });
    if (wh) { addr[key].warehouse_name = wh.name; addr[key].warehouse_status = wh.status; }
  }
  const shipment = await one('SELECT s.id, s.number, s.status FROM shipments s WHERE s.booking_id = :id AND s.deleted_at IS NULL', { id });
  const user = ctxOf(c).user; const level = Number(b.approval_level || 1);
  let trn = a.transport; let fleet = null;
  if (trn && trn.vehicle_type && (trn.load_capacity_tonnes === null || trn.load_capacity_tonnes === undefined || trn.load_capacity_tonnes === '')) {   // blank capacity: take it from the vehicle class the price assumed
    try { const vc = await one('SELECT capacity_kg FROM rp_vehicle_classes WHERE LOWER(name) = LOWER(:n) OR LOWER(code) = LOWER(:n)', { n: String(trn.vehicle_type) }); if (vc && Number(vc.capacity_kg) > 0) trn = { ...trn, load_capacity_tonnes: +(Number(vc.capacity_kg) / 1000).toFixed(2) }; } catch (e) { /* rp tables may not exist */ }
  }
  if (trn && (trn.transporter_id || trn.vehicle_id || trn.driver_id)) fleet = await one(`SELECT (SELECT name FROM transporters WHERE id = :t) transporter, (SELECT plate FROM vehicles WHERE id = :v) vehicle, (SELECT name FROM drivers WHERE id = :d) driver`, { t: trn.transporter_id || 0, v: trn.vehicle_id || 0, d: trn.driver_id || 0 });
  const st = b.status; const w = canWrite(user);
  const smartFlow = !!(await one('SELECT id FROM booking_distributions WHERE booking_id = :id LIMIT 1', { id }));   // smart-alert booking: confirmation comes only from the customer's accepted and paid offer
  const kind = kindOf(b.service); const curPrice = await one('SELECT total FROM booking_pricing WHERE booking_id = :id AND is_current = :c', { id, c: true });
  const docsAll = await allDocuments(id, b); const FSY = require('./FreightAdminSync');
  if (lq) b.quotation_status_text = FSY.quoteLabel(lq.status);
  { const cs = FSY.customerStatus((await FSY.stageFlags([id]))(b), lq); b.customer_status = cs.label; b.customer_status_key = cs.key; b.customer_status_text = cs.text; }
  const qo = QUOTE_ONLY_SERVICES.includes(b.service);   // project / hazardous / bulk: the kg and package count are server-derived, so staff do not see them
  const autoFlow = await require('./AutoFlow').isAuto(id);
  const detail = {
    booking: qo ? { ...b, weight_kg: null, total_weight: null } : b, service_kind: qo ? 'quote_only' : kind, service_details: serviceDetails(kind, b, a, curPrice), addresses: addr, cargo: a.cargo ? { ...a.cargo, extra: js(a.cargo.extra), ...(qo ? { weight: null, weight_kg: null, quantity: null, total_packages: null } : {}) } : null, transport: trn, fleet,
    pricing: await (async () => { const pl = await rows('SELECT * FROM booking_pricing WHERE booking_id = :id ORDER BY version DESC', { id }); const q = pl.some((p) => p.quotation_id) ? await one('SELECT lines FROM quotations WHERE id = :q', { q: pl.find((p) => p.quotation_id).quotation_id }) : null; const li = q ? (js(q.lines) || {}).line_items || [] : []; return pl.map((p) => ({ ...p, line_items: p.quotation_id && p.is_current ? li : undefined })); })(), documents: docsAll,
    services: await rows('SELECT code, name, amount, currency, rule, note FROM booking_services WHERE booking_id = :id ORDER BY id', { id }).catch(() => []),
    required_documents: docChecklist(a.required, docsAll, id), missing: autoFlow ? [] : a.missing, auto_flow: autoFlow, payment: ps,
    history: (await rows("SELECT * FROM booking_status_history WHERE booking_id = :id AND kind <> 'edit' ORDER BY created_at DESC, id DESC", { id })), shipment,
    modifications: (await rows('SELECT m.*, u.name requested_by_name, d.name decided_by_name FROM booking_modifications m LEFT JOIN users u ON u.id = m.requested_by LEFT JOIN users d ON d.id = m.decided_by WHERE m.booking_id = :id ORDER BY m.id DESC', { id })).map((m) => ({ ...m, old_values: js(m.old_values), new_values: js(m.new_values) })),
    cancellations: await rows('SELECT x.*, u.name requested_by_name FROM booking_cancellations x LEFT JOIN users u ON u.id = x.requested_by WHERE x.booking_id = :id ORDER BY x.id DESC', { id }),
    approvals: await rows('SELECT * FROM booking_approvals WHERE booking_id = :id ORDER BY id DESC', { id }), reviews: await rows('SELECT r.*, u.name created_by_name FROM booking_reviews r LEFT JOIN users u ON u.id = r.created_by WHERE r.booking_id = :id ORDER BY r.id DESC', { id }),
    actions: {
      edit: w && kind === 'freight' && ['Draft', 'Submitted', 'Under Review', 'Additional Information Required'].includes(st), submit: w && st === 'Draft', review: w && st === 'Submitted', requestInfo: w && ['Submitted', 'Under Review', 'Pending Approval'].includes(st),
      override: w && !['Cancelled', 'Rejected', 'Completed', 'Delivered', 'Draft'].includes(st),
      sendForApproval: w && st === 'Under Review', approve: st === 'Pending Approval' && isApprover(user, level), reject: st === 'Pending Approval' && isApprover(user, level), confirm: w && st === 'Approved' && isApprover(user) && !smartFlow,
      generateReference: w && ['Approved', 'Confirmed', 'Shipment Created'].includes(st) && !b.booking_reference && !smartFlow, createShipment: w && st === 'Confirmed' && isApprover(user),
      modify: w && ['Approved', 'Confirmed', 'Shipment Created'].includes(st), cancel: w && !['Cancelled', 'Closed', 'Rejected', 'Modification Requested', 'Modification Pending Approval', 'Cancellation Requested', 'Cancellation Pending Approval'].includes(st),
      remark: w, upload: w && !['Cancelled', 'Closed'].includes(st), verifyDocs: w && isApprover(user), close: w && ['Rejected', 'Shipment Created'].includes(st), decideChange: isApprover(user),
    },
    delivery_record: await (async () => { const r = await one("SELECT r.data, r.created_at FROM driver_records r JOIN dispatches d ON d.id = r.dispatch_id JOIN shipments s ON s.id = d.shipment_id WHERE s.booking_id = :id AND r.kind = 'unloading' ORDER BY r.id DESC LIMIT 1", { id }).catch(() => null); if (!r) return null; let x = {}; try { x = typeof r.data === 'string' ? JSON.parse(r.data) : r.data || {}; } catch (e) { x = {}; } return { delivered_quantity: x.delivered_quantity != null ? Number(x.delivered_quantity) : null, condition: x.condition || null, recorded_at: r.created_at }; })(),   // what the driver recorded at unloading
    trip_stage: await (async () => {   // ONE trip stage (TripControl): the same wording the shipment, the apps and the history use
      const o = smartFlow ? await one('SELECT booking_status FROM booking_offers WHERE booking_id = :id', { id }) : null; if (!o) return null;
      const L = { VEHICLE_ASSIGNED: 'Vehicle assigned', DRIVER_ASSIGNED: 'Driver assigned', PICKED_UP: 'Picked up', IN_TRANSIT: 'In transit', DELIVERED: 'Delivered, POD pending validation', COMPLETED: 'Completed' };
      try { const TC = require('./TripControl'); const s = await TC.stageOf(id); if (s.stage === 'delivered') return s.pod_status === 'pending' ? 'Delivered, POD pending validation' : 'Delivered'; if (s.stage === 'completed') return 'Completed'; if (TC.KEY.indexOf(s.stage) >= TC.KEY.indexOf('assigned')) return s.on_hold ? `${s.stage_label} (on hold)` : s.stage_label; } catch (e) { /* fall back to the offer */ }
      return L[o.booking_status] || null; })(),   // separate from bookings.status
    approval_level: level, level2_required: level >= 2, ...(await (async () => { const g = await require('./Wallets').gate(id); return { payment_required: g.required, balance_due: g.balance_due, on_credit: g.on_credit, payment_gate_reason: g.blocked ? g.reason : null, payment_gate_enforced: require('./Wallets').enforced() }; })()),
  };
  // the customer-facing stage on the admin page shows the current trip stage
  if (detail.trip_stage && ['confirmed', 'in_transit', 'delivered'].includes(b.customer_status_key)) b.customer_status = detail.trip_stage;
  // 119/120: automatic road bookings have no review, approval, pricing or manual actions here (they are under "Admin override")
  if (autoFlow) for (const k of ['edit', 'review', 'requestInfo', 'override', 'sendForApproval', 'approve', 'reject', 'confirm', 'generateReference', 'createShipment', 'modify', 'cancel', 'close']) detail.actions[k] = false;
  // one wording for a delivered booking: the lifecycle status stays as is, the label shown to staff follows the trip
  detail.display_status = ['Delivered, POD pending validation', 'Completed'].includes(detail.trip_stage) ? detail.trip_stage : (detail.booking && detail.booking.status) || null;
  detail.lifecycle_status = detail.booking && detail.booking.status;
  return detail;
};

// ───────────── customer resolution (no duplicates; new customers only by authorised roles)
async function resolveCustomer(t, b, user) {
  if (b.customer_id) { const cu = await one('SELECT id, name, status FROM customers WHERE id = :id AND deleted_at IS NULL', { id: b.customer_id }, t); if (!cu) throw err(422, 'Customer not found.', { customer_id: 'Select an existing customer.' }); if (cu.status !== 'Active') throw err(422, `Customer ${cu.name} is ${cu.status}; bookings cannot be created.`, { customer_id: 'Customer is not active.' }); return cu; }
  const n = b.customer_new || {}; if (!isApprover(user)) throw err(403, 'Only a super admin or operations manager can create a new customer from a booking. Select an existing customer.', { customer_id: 'Select an existing customer.' });
  if (!String(n.name || '').trim() || !String(n.phone || '').trim()) throw err(422, 'New customer name and mobile number are required.', { 'customer_new.name': 'Name and mobile number are required.' });
  const dup = await one('SELECT id, code, name FROM customers WHERE deleted_at IS NULL AND (REPLACE(phone, \' \', \'\') = :ph OR LOWER(name) = :nm)', { ph: require('./PhoneNumbers').clean(require('./PhoneNumbers').store(n.phone, n.country)), nm: String(n.name).trim().toLowerCase() }, t);
  if (dup) throw err(409, `A customer already exists: ${dup.code} ${dup.name}. Select it instead of creating a duplicate.`, { customer_id: `Existing customer ${dup.code} ${dup.name}.`, existing_customer_id: dup.id });
  const m = await one('SELECT COALESCE(MAX(id), 0) m FROM customers', {}, t); let code; for (let i = 1; i < 30; i++) { code = `CUS-${1000 + Number(m.m) + i}`; if (!(await one('SELECT id FROM customers WHERE code = :c', { c: code }, t))) break; }
  await run("INSERT INTO customers (code, name, phone, city, kyc_status, status, created_at, updated_at) VALUES (:c,:n,:p,:ci,'Pending','Active',:at,:at)", { c: code, n: String(n.name).trim().slice(0, 255), p: String(require('./PhoneNumbers').store(n.phone, n.country)).slice(0, 40), ci: str(n.city, 80), at: now() }, t);
  return one('SELECT id, name, status FROM customers WHERE code = :c', { c: code }, t);
}

async function writeChildren(t, id, b) {
  const at = now(); const parties = [['Pickup', b.pickup || {}], ['Delivery', b.delivery || {}]]; if (b.booking_type === 'International Freight') parties.push(['Exporter', b.exporter || {}], ['Importer', b.importer || {}]);
  if (b.customer_contact && Object.values(b.customer_contact).some((x) => String(x || '').trim())) parties.push(['Customer', b.customer_contact]);
  for (const [type, p] of parties) {
    if (p.warehouse_id) {
      const wh = await one('SELECT id, name, status FROM warehouses WHERE id = :id AND deleted_at IS NULL', { id: p.warehouse_id }, t);
      if (!wh) throw err(422, `${type} warehouse was not found.`, { [`${type.toLowerCase()}.warehouse_id`]: 'Select an existing warehouse.' });
      if (wh.status !== 'Operational') throw err(422, `${wh.name} is ${wh.status}; only operational warehouses can be linked.`, { [`${type.toLowerCase()}.warehouse_id`]: 'Warehouse is not operational.' });
    }
    const v = { id, type, name: str(p.name, 160), co: str(p.company, 160), ph: str(p.phone, 40), em: str(p.email, 160), country: str(p.country, 60), state: str(p.state, 80), city: str(p.city, 80), addr: str(p.address), pc: str(p.postal_code, 20), sd: ymd(p.scheduled_date || (type === 'Pickup' ? b.pickup_date : type === 'Delivery' ? b.expected_delivery_date : null)), st: str(p.time || p.scheduled_time, 10), ins: str(p.instructions, 500), tax: str(p.tax_id, 60), port: str(p.port, 120), wh: p.warehouse_id || null, at };
    const ex = await one('SELECT id, latitude FROM booking_addresses WHERE booking_id = :id AND type = :type', v, t);
    // map point: staff-entered coordinates win; otherwise look the address up (port / geocoder / city estimate) when the row has none yet
    const GP = require('./GeoPoints'); let pt = null; const key = type.toLowerCase();
    if ((p.latitude !== undefined && p.latitude !== null && p.latitude !== '') || (p.longitude !== undefined && p.longitude !== null && p.longitude !== '')) {
      try { pt = { ...GP.parse(p.latitude, p.longitude), source: 'manual' }; } catch (e) { throw err(422, `${type} coordinates are invalid.`, { [`${key}.latitude`]: (e.errors && (e.errors.lat || e.errors.lng) || ['Invalid coordinates.'])[0] }); }
    } else if (!ex || ex.latitude == null || p.regeocode) pt = await GP.geocode({ address: v.addr, city: v.city, state: v.state, country: v.country, port: p.port }).catch(() => null);
    // item 123: a submitted booking must have a pickup map point (picked on the map or found by the geocoder), never a silent blank
    if (type === 'Pickup' && !pt && !(ex && ex.latitude != null) && (b.draft === false || b.draft === 'false')) throw err(422, 'Pick the pickup point on the map: the pickup needs coordinates.', { 'pickup.latitude': 'Pickup latitude and longitude are required.' });
    v.la = pt ? pt.lat : null; v.lo = pt ? pt.lng : null; v.gs = pt ? pt.source : null;
    if (ex) await run('UPDATE booking_addresses SET latitude=COALESCE(:la, latitude), longitude=COALESCE(:lo, longitude), geo_source=COALESCE(:gs, geo_source), name=:name, company=:co, phone=:ph, email=:em, country=:country, state=:state, city=:city, address=:addr, postal_code=:pc, scheduled_date=:sd, scheduled_time=:st, instructions=:ins, tax_id=:tax, port=:port, warehouse_id=:wh, updated_at=:at WHERE id=:eid', { ...v, eid: ex.id }, t);
    else await run('INSERT INTO booking_addresses (booking_id, type, name, company, phone, email, country, state, city, address, postal_code, scheduled_date, scheduled_time, instructions, tax_id, port, warehouse_id, latitude, longitude, geo_source, created_at, updated_at) VALUES (:id,:type,:name,:co,:ph,:em,:country,:state,:city,:addr,:pc,:sd,:st,:ins,:tax,:port,:wh,:la,:lo,:gs,:at,:at)', v, t);
  }
  await require('./LocalMoves').setMoveType(id, t);
  const g = b.cargo || {}; const cv = { id, d: str(g.description), cat: str(g.category || b.cargo_category, 60), pk: Math.max(1, Math.round(num(g.packages, 1))), w: num(g.weight), wu: ['kg', 't', 'lb'].includes(g.weight_unit) ? g.weight_unit : 'kg', l: g.length === '' ? null : g.length ?? null, wd: g.width === '' ? null : g.width ?? null, h: g.height === '' ? null : g.height ?? null, du: ['cm', 'm', 'in'].includes(g.dim_unit) ? g.dim_unit : 'cm',
    vol: g.volume === '' ? null : g.volume ?? null, pack: str(g.packaging, 60), dv: num(g.declared_value), fr: !!bool(g.fragile), hz: !!bool(g.hazardous) || g.special_category === 'Hazardous Cargo', hc: str(g.hazard_class, 60), tmp: str(g.temperature, 60), lr: str(g.loading_requirements, 500), ur: str(g.unloading_requirements, 500),
    sc: str(g.special_category, 40), pr: !!bool(g.permit_required), rr: str(g.route_restrictions, 500), ins: !!bool(g.insurance_required), ex: g.extra ? JSON.stringify(g.extra) : null, at };
  if (cv.vol === null && cv.l && cv.wd && cv.h) { const f = { cm: 1e-6, m: 1, in: 1.6387e-5 }[cv.du]; cv.vol = r2(num(cv.l) * num(cv.wd) * num(cv.h) * f * 1000) / 1000; }
  const eg = await one('SELECT id FROM booking_cargo_details WHERE booking_id = :id', { id }, t);
  if (eg) await run('UPDATE booking_cargo_details SET description=:d, category=:cat, packages=:pk, weight=:w, weight_unit=:wu, length=:l, width=:wd, height=:h, dim_unit=:du, volume=:vol, packaging=:pack, declared_value=:dv, fragile=:fr, hazardous=:hz, hazard_class=:hc, temperature=:tmp, loading_requirements=:lr, unloading_requirements=:ur, special_category=:sc, permit_required=:pr, route_restrictions=:rr, insurance_required=:ins, extra=:ex, updated_at=:at WHERE booking_id=:id', cv, t);
  else await run('INSERT INTO booking_cargo_details (booking_id, description, category, packages, weight, weight_unit, length, width, height, dim_unit, volume, packaging, declared_value, fragile, hazardous, hazard_class, temperature, loading_requirements, unloading_requirements, special_category, permit_required, route_restrictions, insurance_required, extra, created_at, updated_at) VALUES (:id,:d,:cat,:pk,:w,:wu,:l,:wd,:h,:du,:vol,:pack,:dv,:fr,:hz,:hc,:tmp,:lr,:ur,:sc,:pr,:rr,:ins,:ex,:at,:at)', cv, t);
  const tr = b.transport || {}; const tv = { id, mode: b.transport_mode || null, vt: str(tr.vehicle_type, 30), cap: tr.load_capacity_tonnes === '' ? null : tr.load_capacity_tonnes ?? null, lt: ['FTL', 'LTL'].includes(tr.load_type) ? tr.load_type : null, route: str(tr.preferred_route), hd: str(tr.handling, 500), le: str(tr.loading_equipment, 120), ue: str(tr.unloading_equipment, 120), inc: str(tr.incoterm, 10), ft: str(tr.freight_type, 20), ct: str(tr.container_type, 30), cq: tr.container_qty === '' ? null : tr.container_qty ?? null, op: str(tr.origin_port, 120), dp: str(tr.destination_port, 120), tid: tr.transporter_id || null, vid: tr.vehicle_id || null, did: tr.driver_id || null, at };
  const et = await one('SELECT id FROM booking_transport_requirements WHERE booking_id = :id', { id }, t);
  if (et) await run('UPDATE booking_transport_requirements SET transport_mode=:mode, vehicle_type=:vt, load_capacity_tonnes=:cap, load_type=:lt, preferred_route=:route, handling=:hd, loading_equipment=:le, unloading_equipment=:ue, incoterm=:inc, freight_type=:ft, container_type=:ct, container_qty=:cq, origin_port=:op, destination_port=:dp, transporter_id=:tid, vehicle_id=:vid, driver_id=:did, updated_at=:at WHERE booking_id=:id', tv, t);
  else await run('INSERT INTO booking_transport_requirements (booking_id, transport_mode, vehicle_type, load_capacity_tonnes, load_type, preferred_route, handling, loading_equipment, unloading_equipment, incoterm, freight_type, container_type, container_qty, origin_port, destination_port, transporter_id, vehicle_id, driver_id, created_at, updated_at) VALUES (:id,:mode,:vt,:cap,:lt,:route,:hd,:le,:ue,:inc,:ft,:ct,:cq,:op,:dp,:tid,:vid,:did,:at,:at)', tv, t);
}
/** Fleet references must exist and be eligible (Active + KYC-approved transporter, verified & available vehicle / driver). */
async function checkFleet(t, tr) {
  const e = {};
  if (tr.transporter_id) { const x = await one('SELECT name, status, kyc_status, onboarding_status FROM transporters WHERE id = :id AND deleted_at IS NULL', { id: tr.transporter_id }, t); if (!x) e['transport.transporter_id'] = 'Transporter not found.'; else if (x.status !== 'Active' || x.kyc_status !== 'Approved' || x.onboarding_status !== 'Approved') e['transport.transporter_id'] = `${x.name} is not eligible (status ${x.status}, KYC ${x.kyc_status}).`; }
  if (tr.vehicle_id) { const x = await one('SELECT plate, status, verification_status, transporter_id FROM vehicles WHERE id = :id AND deleted_at IS NULL', { id: tr.vehicle_id }, t); if (!x) e['transport.vehicle_id'] = 'Vehicle not found.'; else if (x.verification_status !== 'Verified' || x.status !== 'Available') e['transport.vehicle_id'] = `Vehicle ${x.plate} is not available / verified.`; else if (tr.transporter_id && x.transporter_id && String(x.transporter_id) !== String(tr.transporter_id)) e['transport.vehicle_id'] = 'Vehicle belongs to a different transporter.'; }
  if (tr.driver_id) { const x = await one('SELECT name, status, verification_status FROM drivers WHERE id = :id AND deleted_at IS NULL', { id: tr.driver_id }, t); if (!x) e['transport.driver_id'] = 'Driver not found.'; else if (x.verification_status !== 'Verified' || x.status !== 'Available') e['transport.driver_id'] = `Driver ${x.name} is not available / verified.`; }
  if (Object.keys(e).length) throw err(422, 'Selected transport resources are not eligible.', e);
}
const level = (b, total) => (C.APPROVAL.level2_types.includes(b.booking_type) || num(total) >= C.APPROVAL.level2_amount ? 2 : 1);

// ───────────── create / update / submit
S.create = async (b, c) => {
  b = b || {}; const user = needWrite(c); const draft = bool(b.draft) || b.status === 'Draft'; validate(b, draft);
  const id = await sq.transaction(async (t) => {
    const cu = await resolveCustomer(t, b, user); b.customer_id = cu.id; await checkFleet(t, b.transport || {});
    const dup = b.request_key ? await one('SELECT id FROM bookings WHERE request_key = :k AND customer_id = :c AND deleted_at IS NULL', { k: String(b.request_key).slice(0, 64), c: cu.id }, t) : null; if (dup) throw err(409, 'This booking was already submitted.', { id: dup.id });
    const number = await nextNumber(t); const pr = await calcPricing(b, t);
    if (!draft && !(num(pr.total) > 0)) throw err(422, 'Pricing must be calculated before the booking can be submitted.', { 'pricing.freight': 'Enter or calculate charges with a total greater than zero.' });
    if (!draft) await require('./CustomerMgmt').assertCanBook(cu.id, pr.total, t); const p = b.pickup || {}; const d = b.delivery || {}; const g = b.cargo || {}; const status = draft ? 'Draft' : 'Submitted';
    const service = b.booking_type === 'International Freight' ? 'International' : 'Road Freight';
    await run(`INSERT INTO bookings (number, customer_id, service, origin, destination, pickup_date, amount, status, cargo_description, weight_kg, pickup_address, delivery_address, booking_type, booking_date, approval_status, payment_status, customer_type, cargo_category, transport_mode, priority, service_type,
      expected_delivery_date, special_instructions, currency, total_packages, created_by, source, request_key, created_at, updated_at) VALUES (:number,:cid,:service,:o,:d,:pd,:amt,:status,:cd,:wk,:pa,:da,:bt,:bd,'Not Submitted','Unpaid',:ct,:cc,:tm,:pri,:st,:edd,:si,:cur,:pk,:u,:src,:rk,:at,:at)`,
    { number, cid: cu.id, service, o: str(p.city, 80) || '—', d: str(d.city, 80) || '—', pd: ymd(b.pickup_date) || ymd(now()), amt: pr.total, status, cd: str(g.description), wk: weightKg(g.weight, g.weight_unit), pa: str(p.address), da: str(d.address), bt: b.booking_type, bd: ymd(b.booking_date) || ymd(now()),
      ct: b.customer_type || null, cc: str(g.category || b.cargo_category, 60), tm: b.transport_mode || null, pri: b.priority || 'Normal', st: str(b.service_type, 40), edd: ymd(b.expected_delivery_date), si: str(b.special_instructions, 2000), cur: pr.currency, pk: Math.round(num(g.packages, 1)), u: user.id, src: str(b.source, 20) || 'portal', rk: b.request_key ? String(b.request_key).slice(0, 64) : null, at: now() }, t);
    const id = (await one('SELECT id FROM bookings WHERE number = :n', { n: number }, t)).id;
    await writeChildren(t, id, b); await savePricing(t, id, pr, user);
    await hist(t, id, c, { to: status, action: draft ? 'Booking saved as draft' : 'Booking submitted', remarks: `Created for customer ${cu.name} (${b.booking_type})` });
    return { id, number, status, customer_id: cu.id };
  });
  if (id.status === 'Submitted') await notify(id.customer_id, 'booking', 'Booking submitted', `Booking ${id.number} was submitted and is awaiting review.`, { booking_id: id.id });
  return id;
};
const EDITABLE_STATUS = ['Draft', 'Submitted', 'Under Review', 'Additional Information Required'];
S.update = async (id, b, c) => {
  b = b || {}; const user = needWrite(c);
  const out = await sq.transaction(async (t) => {
    const cur = await mustBook(id, t); if (!EDITABLE_STATUS.includes(cur.status)) throw err(409, `A ${cur.status} booking is protected. Raise a modification request instead.`);
    const full = await assembled(id, cur, b, t); validate(full, cur.status === 'Draft' && bool(b.draft !== false));
    await checkFleet(t, full.transport || {}); const pr = await calcPricing(full, t);
    if ((cur.status !== 'Draft' || b.draft === false) && !(num(pr.total) > 0)) throw err(422, 'Pricing must be calculated before the booking can be submitted.', { 'pricing.freight': 'Enter or calculate charges with a total greater than zero.' });
    const p = full.pickup || {}; const d = full.delivery || {}; const g = full.cargo || {};
    await run(`UPDATE bookings SET booking_type=:bt, origin=:o, destination=:d, pickup_date=:pd, cargo_description=:cd, weight_kg=:wk, pickup_address=:pa, delivery_address=:da, customer_type=:ct, cargo_category=:cc, transport_mode=:tm, priority=:pri, service_type=:st, expected_delivery_date=:edd,
      special_instructions=:si, total_packages=:pk, service=:sv, updated_at=:at WHERE id=:id`, { id, bt: full.booking_type, o: str(p.city, 80) || '—', d: str(d.city, 80) || '—', pd: ymd(full.pickup_date) || ymd(cur.pickup_date), cd: str(g.description), wk: weightKg(g.weight, g.weight_unit), pa: str(p.address), da: str(d.address), ct: full.customer_type || null, cc: str(g.category || full.cargo_category, 60), tm: full.transport_mode || null,
      pri: full.priority || 'Normal', st: str(full.service_type, 40), edd: ymd(full.expected_delivery_date), si: str(full.special_instructions, 2000), pk: Math.round(num(g.packages, 1)), sv: full.booking_type === 'International Freight' ? 'International' : 'Road Freight', at: now() }, t);
    await writeChildren(t, id, full); await savePricing(t, id, pr, user);
    let status = cur.status; if (cur.status === 'Additional Information Required') { await move(t, cur, 'Under Review', c, { action: 'Information provided — back to review', patch: { approval_status: 'Not Submitted' } }); status = 'Under Review'; await run("UPDATE booking_reviews SET status = 'Resolved', resolved_at = :at WHERE booking_id = :id AND kind = 'info_request' AND status = 'Open'", { at: now(), id }, t); }
    await hist(t, id, c, { kind: 'edit', action: 'Booking updated', remarks: `Edited by ${user.name}` });
    return { id, number: cur.number, status, customer_id: cur.customer_id };
  });
  return out;
};
/** Merge a partial update over the stored booking so validation sees the complete picture. */
async function assembled(id, cur, b, t) {
  const addr = {}; for (const a of await rows('SELECT * FROM booking_addresses WHERE booking_id = :id', { id }, t)) addr[a.type] = { ...a, time: a.scheduled_time, point: require('./GeoPoints').view(a.latitude, a.longitude, a.geo_source) };   // point.in_service_area=false flags an address outside CM/GA/CF/TD/CG/CD
  const cargo = (await one('SELECT * FROM booking_cargo_details WHERE booking_id = :id', { id }, t)) || {}; const tr = (await one('SELECT * FROM booking_transport_requirements WHERE booking_id = :id', { id }, t)) || {}; const pr = (await one('SELECT * FROM booking_pricing WHERE booking_id = :id AND is_current = :c', { id, c: true }, t)) || {};
  const base = { source: cur.source, customer_id: cur.customer_id, booking_type: cur.booking_type || (cur.service === 'International' ? 'International Freight' : 'Domestic Freight'), customer_type: cur.customer_type, transport_mode: cur.transport_mode, priority: cur.priority, service_type: cur.service_type, booking_date: ymd(cur.booking_date), pickup_date: ymd(cur.pickup_date), expected_delivery_date: ymd(cur.expected_delivery_date), special_instructions: cur.special_instructions, currency: cur.currency, cargo_category: cur.cargo_category,
    pickup: addr.Pickup || {}, delivery: addr.Delivery || {}, exporter: addr.Exporter || {}, importer: addr.Importer || {}, customer_contact: addr.Customer || {}, cargo, transport: tr, pricing: { freight: pr.freight, loading: pr.loading, unloading: pr.unloading, handling: pr.handling, insurance: pr.insurance, additional: pr.additional, discount: pr.discount, tax_rate: pr.tax_rate, payment_terms: pr.payment_terms, quotation_id: pr.quotation_id, use_tariff: pr.source === 'tariff' ? true : undefined } };
  const out = { ...base, ...b }; for (const k of ['pickup', 'delivery', 'exporter', 'importer', 'customer_contact', 'cargo', 'transport', 'pricing']) out[k] = { ...base[k], ...(b[k] || {}) };
  out.source = cur.source; /* the stored origin decides the marketplace exemption, never the request body */
  if (b.pricing && b.pricing.freight !== undefined && b.pricing.use_tariff === undefined) out.pricing.use_tariff = false;
  if (cur.status !== 'Draft' || b.draft === false) out.draft = false; return out;
}
S.submit = async (id, b, c) => {
  const user = needWrite(c);
  const r = await sq.transaction(async (t) => {
    const cur = await mustBook(id, t); if (cur.status !== 'Draft') throw err(409, `Only a draft can be submitted (this booking is ${cur.status}).`);
    const full = await assembled(id, cur, {}, t); validate(full, false); const pr = await calcPricing(full, t);
    if (!(num(pr.total) > 0)) throw err(422, 'Pricing must be calculated before the booking can be submitted.', { 'pricing.freight': 'Enter or calculate charges with a total greater than zero.' });
    await savePricing(t, id, pr, user);
    await move(t, cur, 'Submitted', c, { action: 'Booking submitted' }); return { id, number: cur.number, status: 'Submitted', customer_id: cur.customer_id };
  });
  await notify(r.customer_id, 'booking', 'Booking submitted', `Booking ${r.number} was submitted and is awaiting review.`, { booking_id: id }); return r;
};

// ───────────── review workflow
S.review = async (id, b, c) => {
  b = b || {}; const user = needWrite(c); const action = b.action || 'start';
  const out = await sq.transaction(async (t) => {
    const cur = await mustBook(id, t);
    if (action === 'remark') { if (!String(b.message || '').trim()) throw err(422, 'Enter the remark.', { message: 'Remark is required.' }); await run("INSERT INTO booking_reviews (booking_id, kind, message, status, created_by, created_at, updated_at) VALUES (:id,'remark',:m,'Closed',:u,:at,:at)", { id, m: String(b.message).trim().slice(0, 2000), u: user.id, at: now() }, t); await hist(t, id, c, { kind: 'remark', action: 'Internal remark added', remarks: b.message }); return { id, status: cur.status }; }
    if (action !== 'start') throw err(422, 'Unknown review action.', { action: 'Use start or remark.' });
    if (cur.status === 'Under Review') return { id, status: 'Under Review', number: null, customer_id: cur.customer_id };   // already under review: do not notify again
    await move(t, cur, 'Under Review', c, { action: 'Review started', remarks: b.message }); return { id, status: 'Under Review', number: cur.number, customer_id: cur.customer_id };
  });
  if (out.number) await notify(out.customer_id, 'booking', 'Booking under review', `Booking ${out.number} is now under review.`, { booking_id: id }); return { id, status: out.status };
};
S.requestInfo = async (id, b, c) => {
  b = b || {}; const user = needWrite(c); if (!String(b.message || '').trim()) throw err(422, 'Describe the information required.', { message: 'Message is required.' });
  const out = await sq.transaction(async (t) => {
    const cur = await mustBook(id, t);
    await move(t, cur, 'Additional Information Required', c, { action: 'Additional information requested', remarks: b.message, patch: { approval_status: 'Information Required' } });
    await run("INSERT INTO booking_reviews (booking_id, kind, message, missing_fields, status, created_by, created_at, updated_at) VALUES (:id,'info_request',:m,:mf,'Open',:u,:at,:at)", { id, m: String(b.message).trim().slice(0, 2000), mf: Array.isArray(b.missing_fields) ? JSON.stringify(b.missing_fields) : null, u: user.id, at: now() }, t);
    return { number: cur.number, customer_id: cur.customer_id };
  });
  await notify(out.customer_id, 'booking', 'Additional information required', `Booking ${out.number}: ${String(b.message).trim().slice(0, 200)}`, { booking_id: id }); return { id, status: 'Additional Information Required' };
};
/** Admin price override: new locked price version with a mandatory reason; a change above 10% needs a level-2 approver. */
S.overridePrice = async (id, b, c) => {
  b = b || {}; const user = needWrite(c); const total = Math.round(Number(b.total) * 100) / 100; const reason = str(b.reason, 500);
  if (!(total > 0)) throw err(422, 'Enter the new total price.', { total: 'Must be greater than zero.' });
  if (!reason || reason.length < 5) throw err(422, 'A reason is required for a price override.', { reason: 'Required.' });
  const out = await sq.transaction(async (t) => {
    const cur = await mustBook(id, t); if (['Cancelled', 'Rejected', 'Completed', 'Delivered'].includes(cur.status)) throw err(409, `A ${cur.status} booking cannot be re-priced.`);
    const p = await one('SELECT * FROM booking_pricing WHERE booking_id = :id AND is_current = :c', { id, c: true }, t); const old = p ? Number(p.total) : Number(cur.amount || 0);
    let thr = 10; try { const st = await one("SELECT value FROM smart_alert_settings WHERE name = 'pricing.override_threshold_pct'", {}, t); const tv = st ? Number(typeof st.value === 'string' ? JSON.parse(st.value) : st.value) : NaN; if (Number.isFinite(tv) && tv >= 0) thr = tv; } catch (_) { /* default 10% */ }   // Admin setting, default 10
    if (old > 0 && Math.abs(total - old) / old > thr / 100 && !isApprover(user, 2)) throw err(403, `A price change above ${thr}% needs a level-2 approver.`);
    const diff = Math.round((total - old) * 100) / 100; const ver = Number((await one('SELECT MAX(version) v FROM booking_pricing WHERE booking_id = :id', { id }, t) || {}).v || 0) + 1;
    await run('UPDATE booking_pricing SET is_current = :f WHERE booking_id = :id', { f: false, id }, t);
    const g = (k) => (p ? Number(p[k] || 0) : 0);
    await run(`INSERT INTO booking_pricing (booking_id, version, is_current, freight, loading, unloading, handling, insurance, additional, discount, tax_rate, tax, total, currency, payment_terms, source, locked, note, created_by, created_at, updated_at)
      VALUES (:id,:ver,:t,:fr,:lo,:un,:ha,:ins,:ad,:di,:tr,:tx,:tot,:cu,:pt,'admin_override',:t,:note,:u,:at,:at)`,
    { id, ver, t: true, fr: g('freight'), lo: g('loading'), un: g('unloading'), ha: g('handling'), ins: g('insurance'), ad: Math.round((g('additional') + diff) * 100) / 100, di: g('discount'), tr: g('tax_rate'), tx: g('tax'), tot: total, cu: (p && p.currency) || cur.currency || 'INR', pt: p ? p.payment_terms : null, note: `Override: ${reason}`.slice(0, 255), u: user.id, at: now() }, t);
    await run('UPDATE bookings SET amount = :a, updated_at = :at WHERE id = :id', { a: total, at: now(), id }, t);
    await hist(t, id, c, { kind: 'pricing', action: 'Price overridden', remarks: reason, old: { total: old }, new: { total } });
    return { number: cur.number, customer_id: cur.customer_id, old, currency: (p && p.currency) || cur.currency };
  });
  await notify(out.customer_id, 'booking', 'Price updated by ASHIA', `Booking ${out.number}: the price changed from ${out.old} to ${total} ${out.currency || ''}.`.trim(), { booking_id: id });
  return { id, old_total: out.old, total, version_note: 'Price updated by ASHIA' };
};
/** Staff edit of the declared goods value (it drives insurance). A reason is required and the change is written to the booking history. */
S.setDeclaredValue = async (id, b, c) => {
  b = b || {}; needWrite(c); const reason = str(b.reason, 500);
  const empty = b.declared_value === null || b.declared_value === '' || b.declared_value === undefined; const val = empty ? 0 : Math.round(Number(b.declared_value) * 100) / 100;
  if (!empty && !(val >= 0)) throw err(422, 'Enter a valid declared value.', { declared_value: 'Must be zero or more.' });
  if (!reason || reason.length < 5) throw err(422, 'A reason is required to change the declared value.', { reason: 'Required.' });
  return sq.transaction(async (t) => {
    const cur = await mustBook(id, t); if (['Cancelled', 'Rejected', 'Completed', 'Delivered'].includes(cur.status)) throw err(409, `A ${cur.status} booking cannot be changed.`);
    const cg = await one('SELECT declared_value FROM booking_cargo_details WHERE booking_id = :id', { id }, t); if (!cg) throw err(404, 'This booking has no cargo details.');
    await run('UPDATE booking_cargo_details SET declared_value = :v, updated_at = :at WHERE booking_id = :id', { v: val, at: now(), id }, t);
    await hist(t, id, c, { kind: 'cargo', action: 'Declared goods value changed', remarks: reason, old: { declared_value: cg.declared_value }, new: { declared_value: val } });
    return { id, declared_value: val };
  });
};
S.sendForApproval = async (id, b, c) => {
  needWrite(c);
  return sq.transaction(async (t) => {
    const cur = await mustBook(id, t); const a = await assess(id, t); if (a.missing.length) throw err(422, 'The booking is incomplete and cannot be sent for approval.', { missing: a.missing });
    if (cur.status !== 'Under Review') throw err(409, `Only a booking that is Under Review can be sent for approval (this one is "${cur.status}").`);
    const pr = await one('SELECT total FROM booking_pricing WHERE booking_id = :id AND is_current = :c', { id, c: true }, t);
    if (!pr || !(Number(pr.total) > 0)) throw err(422, 'This booking has no price yet. Price the quotation first (Pricing > Quotation approval), then send the booking for approval.', { missing: ['price'] });
    const total = pr.total; const lv = level({ booking_type: cur.booking_type || 'Domestic Freight' }, total);
    await move(t, cur, 'Pending Approval', c, { action: 'Sent for approval', remarks: lv >= 2 ? 'Level 2 (super admin) approval required' : (b && b.message), patch: { approval_status: 'Pending', approval_level: lv } }); return { id, status: 'Pending Approval', approval_level: lv };
  });
};
const authorise = (user, b) => { const lv = Number(b.approval_level || 1); if (!isApprover(user, lv)) throw err(403, lv >= 2 ? 'This booking needs level-2 approval by a super admin.' : 'You are not authorised to approve or reject bookings.'); };
S.approve = async (id, b, c) => {
  b = b || {}; const user = ctxOf(c).user; if (!user || !Access.can(user, 'bookings')) throw err(403, 'You are not permitted to approve bookings.');
  /* Smart-alert flow: approval only sends the booking to nearby transporters; the customer pays after accepting the final offer.
     So the payment gate applies at approval only if the customer already accepted an offer (legacy/non-smart-alert path). */
  const accepted = await one("SELECT id FROM booking_offers WHERE booking_id = :id AND customer_status = 'ACCEPTED'", { id }).catch(() => null);
  if (accepted) await require('./Wallets').assertPaid(id);   // payment gate (ENFORCE_PAYMENT_GATE=1)
  const out = await sq.transaction(async (t) => {
    const cur = await mustBook(id, t); authorise(user, cur); if (cur.status !== 'Pending Approval') throw err(409, `Only bookings pending approval can be approved (this one is ${cur.status}).`);
    const a = await assess(id, t); if (a.missing.length) throw err(422, 'The booking does not pass pre-approval validation.', { missing: a.missing });
    await run("INSERT INTO booking_approvals (booking_id, level, decision, remarks, decided_by, decided_by_name, decided_at, created_at, updated_at) VALUES (:id,:lv,'Approved',:r,:u,:un,:at,:at,:at)", { id, lv: cur.approval_level || 1, r: str(b.remarks, 2000), u: user.id, un: user.name, at: now() }, t);
    await run('UPDATE booking_pricing SET locked = :l WHERE booking_id = :id AND is_current = :c', { l: true, id, c: true }, t);
    await move(t, cur, 'Approved', c, { action: 'Booking approved', remarks: b.remarks, patch: { approval_status: 'Approved', approved_at: now() } }); return { number: cur.number, customer_id: cur.customer_id };
  });
  const approved = await models.Booking.findByPk(id);
  if (approved) await require('../utils/serviceKit').dispatchEvent('BookingApproved', approved);
  require('./SmartAlert').distributeAfterApproval(id, c);   // after commit: radius match + transporter alerts (idempotent)
  await require('./FreightAdminSync').raiseInvoiceIfReady(id);   // international freight: invoice once the customer has also accepted the quote
  return { id, status: 'Approved' };
};
S.reject = async (id, b, c) => {
  b = b || {}; const user = ctxOf(c).user; if (!user || !Access.can(user, 'bookings')) throw err(403, 'You are not permitted to reject bookings.');
  const e = {}; if (!String(b.reason || '').trim()) e.reason = 'Rejection reason is required.'; if (!C.REJECTION_CATEGORIES.includes(b.category)) e.category = 'Select a rejection category.'; if (Object.keys(e).length) throw err(422, 'Please complete the rejection form.', e);
  const out = await sq.transaction(async (t) => {
    const cur = await mustBook(id, t); authorise(user, cur); if (cur.status !== 'Pending Approval') throw err(409, `Only bookings pending approval can be rejected (this one is ${cur.status}).`);
    await run("INSERT INTO booking_approvals (booking_id, level, decision, remarks, rejection_reason, rejection_category, decided_by, decided_by_name, decided_at, created_at, updated_at) VALUES (:id,:lv,'Rejected',:r,:rr,:rc,:u,:un,:at,:at,:at)", { id, lv: cur.approval_level || 1, r: str(b.remarks, 2000), rr: String(b.reason).trim().slice(0, 255), rc: b.category, u: user.id, un: user.name, at: now() }, t);
    await move(t, cur, 'Rejected', c, { action: 'Booking rejected', remarks: `${b.category}: ${b.reason}`, patch: { approval_status: 'Rejected' } }); return { number: cur.number, customer_id: cur.customer_id };
  });
  await notify(out.customer_id, 'booking', 'Booking rejected', `Booking ${out.number} was rejected: ${String(b.reason).trim().slice(0, 200)}`, { booking_id: id }); return { id, status: 'Rejected' };
};
S.approvalHistory = async (id) => { await mustBook(id); return rows('SELECT * FROM booking_approvals WHERE booking_id = :id ORDER BY id DESC', { id }); };
S.approvalDashboard = async () => {
  const ST = S.STATUS_SQL; const r = await one(`SELECT SUM(CASE WHEN ${ST} = 'Pending Approval' THEN 1 ELSE 0 END) pending, SUM(CASE WHEN ${ST} = 'Approved' THEN 1 ELSE 0 END) approved, SUM(CASE WHEN ${ST} = 'Rejected' THEN 1 ELSE 0 END) rejected, SUM(CASE WHEN ${ST} = 'Additional Information Required' THEN 1 ELSE 0 END) info FROM bookings b WHERE b.deleted_at IS NULL`);
  const byLevel = await rows("SELECT approval_level lv, COUNT(*) n FROM bookings WHERE deleted_at IS NULL AND status = 'Pending Approval' GROUP BY approval_level");
  const by = await rows(`SELECT COALESCE(h.user_name, 'Unknown') who, COUNT(*) n FROM bookings b JOIN booking_status_history h ON h.booking_id = b.id AND h.to_status = 'Pending Approval' AND h.id = (SELECT MAX(id) FROM booking_status_history WHERE booking_id = b.id AND to_status = 'Pending Approval') WHERE b.deleted_at IS NULL AND b.status = 'Pending Approval' GROUP BY h.user_name`);
  const recent = await rows(`SELECT a.id, a.booking_id, b.number, c.name customer_name, a.decision, a.decided_by_name, a.decided_at, a.remarks FROM booking_approvals a JOIN bookings b ON b.id = a.booking_id LEFT JOIN customers c ON c.id = b.customer_id ORDER BY a.id DESC LIMIT 10`);
  return { pending: Number(r.pending || 0), approved: Number(r.approved || 0), rejected: Number(r.rejected || 0), info_required: Number(r.info || 0), pending_by_level: byLevel.map((x) => ({ level: Number(x.lv), count: Number(x.n) })), pending_by_submitter: by.map((x) => ({ user: x.who, count: Number(x.n) })), recent };
};

// ───────────── confirm / reference / shipment
const genRef = async (t, b) => {
  for (let i = 0; i < 20; i++) { const ref = `BR-${new Date().getFullYear()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`; if (!(await one('SELECT id FROM bookings WHERE booking_reference = :r', { r: ref }, t))) return ref; }
  throw err(409, 'Could not generate a unique reference.');
};
S.generateReference = async (id, b, c) => {
  needWrite(c);
  return sq.transaction(async (t) => {
    const cur = await mustBook(id, t); if (!['Approved', 'Confirmed', 'Shipment Created'].includes(cur.status)) throw err(409, 'A reference is generated once the booking is approved.');
    if (cur.booking_reference) return { id, booking_reference: cur.booking_reference }; const ref = await genRef(t, cur);
    await run('UPDATE bookings SET booking_reference = :r, updated_at = :at WHERE id = :id', { r: ref, at: now(), id }, t); await hist(t, id, c, { kind: 'status', action: 'Booking reference generated', remarks: ref, from: cur.status, to: cur.status }); return { id, booking_reference: ref };
  });
};
S.confirm = async (id, b, c) => {
  const user = needWrite(c); if (!isApprover(user)) throw err(403, 'Only a super admin or operations manager can confirm bookings.');
  await require('./Wallets').assertPaid(id);   // payment is required before a booking can be confirmed (unless on credit)
  const out = await sq.transaction(async (t) => {
    const cur = await mustBook(id, t); const a = await assess(id, t); if (a.missing.length) throw err(422, 'The booking no longer passes validation.', { missing: a.missing });
    const patch = {}; if (!cur.booking_reference) patch.booking_reference = await genRef(t, cur);
    await move(t, cur, 'Confirmed', c, { action: 'Booking confirmed', remarks: b && b.remarks, patch }); return { number: cur.number, customer_id: cur.customer_id, booking_reference: patch.booking_reference || cur.booking_reference };
  });
  await notify(out.customer_id, 'booking', 'Booking confirmed', `Booking ${out.number} is confirmed (ref ${out.booking_reference}).`, { booking_id: id }); return { id, status: 'Confirmed', booking_reference: out.booking_reference };
};
S.createShipment = async (id, b, c) => {
  const user = needWrite(c); if (!isApprover(user)) throw err(403, 'Only a super admin or operations manager can create shipments from bookings.');
  await require('./Wallets').assertPaid(id);
  const Ship = require('./ShipmentOps'); const cur = await mustBook(id); const existing = await one('SELECT id, number, status FROM shipments WHERE booking_id = :id AND deleted_at IS NULL', { id });
  if (existing) { // never a second shipment: just reconcile the booking state
    if (cur.status === 'Confirmed') await sq.transaction(async (t) => move(t, await mustBook(id, t), 'Shipment Created', c, { action: 'Linked to existing shipment', remarks: existing.number })); await notifyShipmentCreated(id, existing.id, existing.number); return { id, shipment: existing, already: true };
  }
  if (cur.status !== 'Confirmed') throw err(409, `A shipment can only be created from a confirmed booking (this one is ${cur.status}).`);
  const d = await S.get(id, c); const a = d.addresses; const g = d.cargo || {}; const tr = d.transport || {}; const lastPrice = d.pricing.find((p) => p.is_current) || {};
  const party = (x) => ({ name: x.name, phone: x.phone, email: x.email, company: x.company, country: x.country, state: x.state, city: x.city, address: x.address, postal_code: x.postal_code });
  // customer-app bookings carry their route on the booking itself; the address rows can be stale
  const payload = { customer_id: cur.customer_id, booking_id: id, shipment_type: C.SHIPMENT_TYPE[d.booking.booking_type] || 'Domestic', category: g.special_category ? 'Heavy / Oversized' : 'General Cargo', priority: d.booking.priority || 'Normal', expected_pickup_date: ymd(cur.pickup_date), expected_delivery_date: ymd(cur.expected_delivery_date) || ymd(cur.pickup_date),
    transport_mode: d.booking.transport_mode || 'Road', pickup_location: (cur.scope ? cur.origin : null) || (a.Pickup && a.Pickup.city) || cur.origin, destination: (cur.scope ? cur.destination : null) || (a.Delivery && a.Delivery.city) || cur.destination, shipper: party(a.Exporter || a.Pickup || {}), consignee: party(a.Delivery || {}),
    items: [{ description: g.description, packages: g.packages, weight: g.weight, weight_unit: g.weight_unit, length: g.length, width: g.width, height: g.height, dim_unit: g.dim_unit, volume: g.volume, packaging: g.packaging, declared_value: lastPrice.total ? g.declared_value : g.declared_value, fragile: !!g.fragile, hazardous: !!g.hazardous, temperature: g.temperature }],
    transporter_id: tr.transporter_id || undefined, vehicle_id: tr.vehicle_id || undefined, driver_id: tr.driver_id || undefined };
  if (!payload.shipper.name) payload.shipper = party(a.Pickup || {});
  const sh = await Ship.create(payload, c);   // ShipmentOps enforces eligibility of transporter/vehicle/driver and the one-shipment-per-booking rule
  if (cur.source === 'marketplace') { await run('UPDATE marketplace_loads SET shipment_id = :s, updated_at = :n WHERE booking_id = :b', { s: sh.id, n: now(), b: id }); await run('UPDATE marketplace_awards SET shipment_id = :s, updated_at = :n WHERE booking_id = :b AND active_flag = 1', { s: sh.id, n: now(), b: id }); }   // keep the marketplace load/award pointing at the shipment
  await run('UPDATE shipments SET value = :v WHERE id = :id', { v: num(lastPrice.total), id: sh.id });
  await sq.transaction(async (t) => { const nb = await mustBook(id, t); if (nb.status === 'Confirmed') await move(t, nb, 'Shipment Created', c, { action: 'Shipment created', remarks: sh.number }); });   // ShipmentOps.create may already have moved it (linkShipment)
  await notifyShipmentCreated(id, sh.id, sh.number);
  return { id, shipment: sh };
};
/** Called by ShipmentOps.create inside its transaction when a shipment is created for this booking from the Shipments module:
 *  keeps the booking lifecycle in step (Approved → Confirmed → Shipment Created) using the same transition rules as the Bookings screens. */
S.linkShipment = async (t, bookingId, shipmentNumber, c) => {
  let cur = await mustBook(bookingId, t);
  if (cur.status === 'Approved') { const patch = {}; if (!cur.booking_reference) patch.booking_reference = await genRef(t, cur); cur = await move(t, cur, 'Confirmed', c, { action: 'Booking confirmed (shipment created)', remarks: shipmentNumber, patch }); }
  if (cur.status === 'Confirmed') await move(t, cur, 'Shipment Created', c, { action: 'Shipment created', remarks: shipmentNumber });
  setImmediate(() => notifyShipmentCreated(bookingId, null, shipmentNumber));   // after the transaction commits
  setImmediate(() => { try { require('./CrossBorderFlow').afterShipmentCreated(bookingId, shipmentNumber).catch((e) => console.error('[xb] plan failed:', e.message)); } catch (e) { /* cross-border optional */ } });   // cross-border: legs, filings, consignment note
};
S.shipments = async (id) => { await mustBook(id); return rows('SELECT id, number, status, origin, destination, transporter_id, vehicle_id, driver_id, created_at FROM shipments WHERE booking_id = :id AND deleted_at IS NULL', { id }); };
S.close = async (id, b, c) => { needWrite(c); return sq.transaction(async (t) => { const cur = await mustBook(id, t); await move(t, cur, 'Closed', c, { action: 'Booking closed', remarks: b && b.remarks }); return { id, status: 'Closed' }; }); };
S.remove = async (id, c) => { const user = needWrite(c); return sq.transaction(async (t) => { const cur = await mustBook(id, t); if (cur.status !== 'Draft') throw err(409, 'Only drafts can be deleted. Cancel the booking instead.'); await run('UPDATE bookings SET deleted_at = :at WHERE id = :id', { at: now(), id }, t); await hist(t, id, c, { action: 'Draft deleted', from: 'Draft', remarks: user.name }); return { id }; }); };

// ───────────── documents (stored privately, validated by type and signature)
const SIGS = { pdf: (b) => b.slice(0, 4).toString() === '%PDF', png: (b) => b.slice(0, 8).toString('hex') === '89504e470d0a1a0a', jpg: (b) => b[0] === 0xff && b[1] === 0xd8, jpeg: (b) => b[0] === 0xff && b[1] === 0xd8 };
const MIME = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg' }; S.MAX_UPLOAD = 8 * 1024 * 1024;
async function saveDoc(t, id, file, docType, c, context) {
  if (!C.DOC_TYPES.includes(docType)) throw err(422, 'Select a valid document type.', { doc_type: 'Unknown document type.' });
  if (!file || !file.buffer || !file.size) throw err(422, 'Choose a file to upload.', { file: 'File is required.' });
  if (file.size > S.MAX_UPLOAD) throw err(422, 'File is too large (max 8 MB).', { file: 'Maximum size is 8 MB.' });
  const ext = path.extname(file.originalname || '').slice(1).toLowerCase(); if (!MIME[ext]) throw err(422, 'Only PDF, JPG and PNG files are accepted.', { file: 'Unsupported file type.' });
  if (!SIGS[ext](file.buffer) || (file.mimetype && file.mimetype !== MIME[ext] && file.mimetype !== 'application/octet-stream')) throw err(422, 'The file content does not match its type.', { file: 'Corrupt or mislabelled file.' });
  const rel = path.join(String(id), crypto.randomBytes(24).toString('hex') + '.' + ext); const dest = path.join(UPLOAD_ROOT, rel); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, file.buffer);
  const orig = path.basename(file.originalname).replace(/[^\w.\- ()]/g, '_').slice(0, 200); const user = ctxOf(c).user;
  await run('INSERT INTO booking_documents (booking_id, doc_type, original_name, path, mime, size, context, status, uploaded_by, created_at, updated_at) VALUES (:id,:dt,:n,:p,:m,:sz,:ctx,\'Pending\',:u,:at,:at)', { id, dt: docType, n: orig, p: rel.replace(/\\/g, '/'), m: MIME[ext], sz: file.size, ctx: context || null, u: user ? user.id : null, at: now() }, t);
  return (await one('SELECT id FROM booking_documents WHERE path = :p', { p: rel.replace(/\\/g, '/') }, t)).id;
}
S.documents = async (id) => { const b = await mustBook(id); return allDocuments(id, b); };
S.addDocument = async (id, docType, file, c, context) => { needWrite(c); return sq.transaction(async (t) => { const b = await mustBook(id, t); if (['Cancelled', 'Closed'].includes(b.status)) throw err(409, `Documents cannot be added to a ${b.status} booking.`); const doc = await saveDoc(t, id, file, docType, c, context || 'Upload'); await hist(t, id, c, { kind: 'document', action: 'Document uploaded', remarks: `${docType}: ${file.originalname}` }); return { id: doc }; }); };
S.verifyDocument = async (id, docId, b, c) => {
  const out = await verifyDocumentCore(id, docId, b, c);
  try {   // push + in-app notice to the booking's customer
    const bk = await one('SELECT id, number, customer_id FROM bookings WHERE id = :id', { id });
    if (bk) { const rej = out.status === 'Rejected'; const note = String((b || {}).note || '').trim().slice(0, 150);
      await notify(bk.customer_id, 'document', rej ? 'Document rejected' : 'Document verified', `Booking ${bk.number}: ${out.label || 'a document'} was ${rej ? 'rejected' : 'verified'}${note ? ' - ' + note : ''}.`, { booking: bk.number, booking_id: bk.id, status: out.status }); }
  } catch (e) { /* best effort */ }
  return { id: out.id, status: out.status };
};
const verifyDocumentCore = async (id, docId, b, c) => {
  const user = needWrite(c); if (!isApprover(user)) throw err(403, 'Only a super admin or operations manager can verify documents.'); b = b || {};
  if (!['Verified', 'Rejected'].includes(b.status)) throw err(422, 'Status must be Verified or Rejected.', { status: 'Verified or Rejected' }); if (b.status === 'Rejected' && !String(b.note || '').trim()) throw err(422, 'Enter the reason for rejecting the document.', { note: 'Reason is required.' });
  if (/^f\d+$/.test(String(docId))) return sq.transaction(async (t) => {   // a file the customer uploaded in the app
    const d = await one("SELECT * FROM freight_documents WHERE id = :d AND owner_type = 'booking' AND owner_id = :b AND deleted_at IS NULL", { d: String(docId).slice(1), b: id }, t); if (!d) throw err(404, 'Document not found.');
    await run('UPDATE freight_documents SET status = :s, reviewer_note = :n, reviewed_by = :u, reviewed_at = :at, updated_at = :at WHERE id = :d', { s: b.status === 'Verified' ? 'Approved' : 'Rejected', n: str(b.note) || null, u: user.id, at: now(), d: d.id }, t);
    const lbl = require('../support/FreightConfig').DOCS[d.doc_type] || d.doc_type; await hist(t, id, c, { kind: 'document', action: `Document ${b.status.toLowerCase()}`, remarks: `${lbl}${b.note ? ': ' + b.note : ''}` }); return { id: docId, status: b.status, label: lbl };
  });
  return sq.transaction(async (t) => { const d = await one('SELECT * FROM booking_documents WHERE id = :d AND booking_id = :b', { d: docId, b: id }, t); if (!d) throw err(404, 'Document not found.'); await run('UPDATE booking_documents SET status = :s, review_note = :n, reviewed_by = :u, reviewed_at = :at, updated_at = :at WHERE id = :d', { s: b.status, n: str(b.note), u: user.id, at: now(), d: docId }, t); await hist(t, id, c, { kind: 'document', action: `Document ${b.status.toLowerCase()}`, remarks: `${d.doc_type}${b.note ? ': ' + b.note : ''}` }); return { id: docId, status: b.status, label: d.doc_type }; });
};
S.documentFile = async (id, docId) => {
  const dm = /^d(\d+)-(\d+)$/.exec(String(docId));
  if (dm) {   // a file the driver uploaded on the trip (photo / loading document / POD)
    const r = await one("SELECT r.data FROM driver_records r JOIN dispatches d ON d.id = r.dispatch_id JOIN shipments s ON s.id = d.shipment_id WHERE r.id = :r AND s.booking_id = :b", { r: dm[1], b: id }); if (!r) throw err(404, 'Document not found.');
    const f = (((js(r.data) || {}).files) || [])[Number(dm[2])]; if (!f || !f.path) throw err(404, 'Document not found.');
    const abs = path.resolve(DRIVER_ROOT, String(f.path)); if (!abs.startsWith(DRIVER_ROOT + path.sep) || !fs.existsSync(abs)) throw err(404, 'Document file is missing.');
    const ext = path.extname(abs).slice(1).toLowerCase(); return { file: abs, name: f.name || path.basename(abs), mime: f.mime || DRIVER_DOC_MIME[ext] || 'application/octet-stream' };
  }
  if (/^f\d+$/.test(String(docId))) {   // customer-app upload
    const d = await one("SELECT d.* FROM freight_documents d JOIN bookings b ON b.id = d.owner_id WHERE d.id = :d AND d.owner_type = 'booking' AND d.owner_id = :b AND d.deleted_at IS NULL AND b.deleted_at IS NULL", { d: String(docId).slice(1), b: id }); if (!d) throw err(404, 'Document not found.');
    const abs = require('../controllers/Api/CustomerDocumentController').resolveFile(d.file_path); if (!fs.existsSync(abs)) throw err(404, 'Document file is missing.'); return { file: abs, name: d.original_name, mime: d.mime };
  }
  const d = await one('SELECT d.* FROM booking_documents d JOIN bookings b ON b.id = d.booking_id WHERE d.id = :d AND d.booking_id = :b AND b.deleted_at IS NULL', { d: docId, b: id }); if (!d) throw err(404, 'Document not found.');
  const file = path.resolve(UPLOAD_ROOT, d.path); if (!file.startsWith(UPLOAD_ROOT + path.sep) || !fs.existsSync(file)) throw err(404, 'Document file is missing.'); return { file, name: d.original_name, mime: d.mime };
};
/** Finance releases an unpaid booking ("On credit"): logged in the booking history. */
S.markOnCredit = async (id, b, c) => {
  const user = needWrite(c); if (!(user.role === 'super_admin' || user.role === 'finance_manager' || user.role === 'finance_billing')) throw err(403, 'Only super admin or finance can put a booking on credit.');
  const reason = String((b || {}).reason || '').trim(); if (!reason) throw err(422, 'Enter the reason for releasing this booking on credit.', { reason: 'Reason is required.' });
  return sq.transaction(async (t) => { const cur = await mustBook(id, t); await run('UPDATE bookings SET on_credit = :y, on_credit_by = :u, on_credit_at = :at, updated_at = :at WHERE id = :id', { y: true, u: user.id, at: now(), id }, t); await hist(t, id, c, { kind: 'payment', action: 'Marked on credit', remarks: reason }); return { id, number: cur.number, on_credit: true }; });
};
/** Raise the invoice for a priced booking that has none (so the customer can pay in the app). Super admin / finance / booking staff with write access. */
S.createInvoice = async (id, b, c) => {
  const user = needWrite(c); const bk = await mustBook(id);
  if (await one('SELECT id FROM invoices WHERE booking_id = :id AND deleted_at IS NULL', { id })) throw err(409, 'This booking already has an invoice.');
  if (!(num(bk.amount) > 0)) throw err(422, 'This booking has no price yet; price it (or accept a quotation) before invoicing.');
  const r = await require('./FreightAdminSync').raiseInvoiceForPriced(id);
  if (!r) throw err(422, 'An invoice cannot be created here for this booking (air/sea freight is invoiced when its quote is accepted; rejected or cancelled bookings are not invoiced).');
  await hist(null, id, c, { kind: 'payment', action: 'Invoice created', remarks: `Invoice ${r.number} created by ${user.name}.` });
  return { id, number: bk.number, invoice: r.number };
};
S.history = async (id) => { await mustBook(id); return rows('SELECT * FROM booking_status_history WHERE booking_id = :id ORDER BY created_at DESC, id DESC', { id }); };

// ───────────── modification requests
const fieldsOf = async (t, id, b) => {
  const a = {}; for (const x of await rows('SELECT * FROM booking_addresses WHERE booking_id = :id', { id }, t)) a[x.type] = x; const cg = (await one('SELECT * FROM booking_cargo_details WHERE booking_id = :id', { id }, t)) || {}; const tr = (await one('SELECT * FROM booking_transport_requirements WHERE booking_id = :id', { id }, t)) || {};
  return { pickup_address: a.Pickup && a.Pickup.address, delivery_address: a.Delivery && a.Delivery.address, pickup_date: ymd(b.pickup_date), expected_delivery_date: ymd(b.expected_delivery_date), cargo_description: cg.description, packages: cg.packages, weight: cg.weight, vehicle_type: tr.vehicle_type, transport_mode: b.transport_mode, special_instructions: b.special_instructions, consignee_name: a.Delivery && a.Delivery.name, consignee_phone: a.Delivery && a.Delivery.phone };
};
const norm2 = (v) => (v === null || v === undefined ? '' : String(v));
S.requestModification = async (id, b, c) => {
  b = b || {}; const user = c && c.system ? c.user : needWrite(c); const e = {};
  if (!String(b.reason || '').trim()) e.reason = 'Modification reason is required.'; const ch = b.changes && typeof b.changes === 'object' ? b.changes : {}; const keys = Object.keys(ch).filter((k) => k in C.MODIFIABLE);
  if (!keys.length) e.changes = 'Provide at least one change.'; if (Object.keys(ch).some((k) => !(k in C.MODIFIABLE))) e.changes = 'One or more fields cannot be modified.'; if (Object.keys(e).length) throw err(422, 'Please correct the request.', e);
  const out = await sq.transaction(async (t) => {
    const cur = await mustBook(id, t); if (!['Approved', 'Confirmed', 'Shipment Created'].includes(cur.status)) throw err(409, cur.status === 'Modification Requested' || cur.status === 'Modification Pending Approval' ? 'A modification is already pending for this booking.' : `A ${cur.status} booking is edited directly or cannot be modified.`);
    const sh = await one('SELECT number, status FROM shipments WHERE booking_id = :id AND deleted_at IS NULL', { id }, t);
    if (sh && C.SHIPMENT_NO_MODIFY.includes(sh.status) && keys.some((k) => k !== 'special_instructions')) throw err(409, `Shipment ${sh.number} is already ${sh.status}; only special instructions can still be changed.`);
    const before = await fieldsOf(t, id, cur); const oldV = {}; const newV = {};
    for (const k of keys) { let v = ch[k]; if (['pickup_date', 'expected_delivery_date'].includes(k) && !isDate(v)) throw err(422, 'Invalid date.', { changes: `${k}: invalid date` }); if (['packages', 'weight'].includes(k) && !(num(v, -1) > 0)) throw err(422, 'Quantity and weight must be greater than zero.', { changes: `${k}: must be > 0` }); if (k === 'transport_mode' && !C.TRANSPORT_MODES.includes(v)) throw err(422, 'Unknown transport mode.', { changes: 'transport_mode' }); if (norm2(before[k]) === norm2(v)) continue; oldV[k] = before[k] ?? null; newV[k] = v; }
    if (!Object.keys(newV).length) throw err(422, 'None of the proposed values differ from the current booking.', { changes: 'No differences found.' });
    if (newV.pickup_date && newV.expected_delivery_date === undefined && ymd(newV.pickup_date) > ymd(cur.expected_delivery_date || newV.pickup_date)) throw err(422, 'Pickup date cannot be after the delivery date.', { changes: 'pickup_date' });
    // pricing impact: re-run the tariff engine with the proposed values; manual/quotation freight is flagged for finance review instead of being guessed
    const full = await assembled(id, cur, {}, t); const cp = await one('SELECT * FROM booking_pricing WHERE booking_id = :id AND is_current = :c', { id, c: true }, t); let after = num(cp && cp.total); let note = 'No pricing impact.';
    const pricing = ['weight', 'vehicle_type', 'transport_mode', 'pickup_address', 'delivery_address', 'packages'].some((k) => k in newV);
    if (pricing) { if (cp && cp.source === 'tariff') { const f2 = JSON.parse(JSON.stringify(full)); if ('vehicle_type' in newV) f2.transport.vehicle_type = newV.vehicle_type; if ('transport_mode' in newV) f2.transport_mode = newV.transport_mode; f2.pricing = { ...f2.pricing, use_tariff: true }; try { after = (await calcPricing(f2, t)).total; note = 'Re-priced from the tariff engine.'; } catch (x) { note = 'Re-pricing failed; finance review required.'; } } else note = `Charges are ${cp ? cp.source : 'manual'}; finance must review the price impact.`; }
    const n = await one('SELECT COALESCE(MAX(id),0) m FROM booking_modifications', {}, t); const rn = `MOD-${1000 + Number(n.m) + 1}`;
    await run("INSERT INTO booking_modifications (booking_id, request_no, status, reason, old_values, new_values, price_before, price_after, price_note, prev_booking_status, requested_by, created_at, updated_at) VALUES (:id,:rn,'Pending',:r,:o,:n,:pb,:pa,:pn,:ps,:u,:at,:at)", { id, rn, r: String(b.reason).trim().slice(0, 500), o: JSON.stringify(oldV), n: JSON.stringify(newV), pb: num(cp && cp.total), pa: after, pn: note, ps: cur.status, u: user.id, at: now() }, t);
    const c1 = await move(t, cur, 'Modification Requested', c, { action: 'Modification requested', remarks: `${rn}: ${b.reason}` }); await move(t, c1, 'Modification Pending Approval', c, { action: 'Modification pending approval', remarks: rn });
    return { id, request_no: rn, price_before: num(cp && cp.total), price_after: after, price_note: note, number: cur.number, customer_id: cur.customer_id };
  });
  await notify(out.customer_id, 'booking', 'Modification requested', `A change to booking ${out.number} was requested and is pending approval.`, { booking_id: id }); return out;
};
S.modifications = async (id) => { await mustBook(id); return (await rows('SELECT m.*, u.name requested_by_name, d.name decided_by_name FROM booking_modifications m LEFT JOIN users u ON u.id = m.requested_by LEFT JOIN users d ON d.id = m.decided_by WHERE m.booking_id = :id ORDER BY m.id DESC', { id })).map((m) => ({ ...m, old_values: js(m.old_values), new_values: js(m.new_values) })); };
S.allModifications = async (qs = {}) => {
  const w = ['b.deleted_at IS NULL']; const r = {}; if (qs.status) { r.s = qs.status; w.push('m.status = :s'); }
  return (await rows(`SELECT m.*, b.currency booking_currency, b.number booking_number, c.name customer_name, u.name requested_by_name FROM booking_modifications m JOIN bookings b ON b.id = m.booking_id LEFT JOIN customers c ON c.id = b.customer_id LEFT JOIN users u ON u.id = m.requested_by WHERE ${w.join(' AND ')} ORDER BY m.id DESC LIMIT 200`, r)).map((m) => ({ ...m, old_values: js(m.old_values), new_values: js(m.new_values) }));
};
S.allCancellations = async (qs = {}) => {
  const w = ['b.deleted_at IS NULL']; const r = {}; if (qs.status) { r.s = qs.status; w.push('x.status = :s'); }
  return rows(`SELECT x.*, b.currency booking_currency, b.number booking_number, c.name customer_name, u.name requested_by_name FROM booking_cancellations x JOIN bookings b ON b.id = x.booking_id LEFT JOIN customers c ON c.id = b.customer_id LEFT JOIN users u ON u.id = x.requested_by WHERE ${w.join(' AND ')} ORDER BY x.id DESC LIMIT 200`, r);
};
S.decideModification = async (id, rid, decision, b, c) => {
  b = b || {}; const user = ctxOf(c).user; if (!isApprover(user)) throw err(403, 'You are not authorised to decide modification requests.');
  if (decision === 'reject' && !String(b.note || '').trim()) throw err(422, 'Enter the reason for rejecting the modification.', { note: 'Reason is required.' });
  const out = await sq.transaction(async (t) => {
    const cur = await mustBook(id, t); const m = await one("SELECT * FROM booking_modifications WHERE id = :r AND booking_id = :id AND status = 'Pending'", { r: rid, id }, t); if (!m) throw err(404, 'Pending modification request not found.');
    if (Number(cur.approval_level || 1) >= 2 && !isApprover(user, 2) && decision === 'approve') throw err(403, 'This booking needs level-2 approval by a super admin.');
    const nv = js(m.new_values) || {}; const ov = js(m.old_values) || {};
    if (decision === 'reject') { await run("UPDATE booking_modifications SET status='Rejected', decided_by=:u, decision_note=:n, decided_at=:at, updated_at=:at WHERE id=:r", { u: user.id, n: str(b.note, 500), at: now(), r: rid }, t); await resume(t, cur, c, 'Modification rejected', `${m.request_no}: ${b.note}`); return { number: cur.number, customer_id: cur.customer_id, status: 'Rejected' }; }
    const sh = await one('SELECT id, number, status FROM shipments WHERE booking_id = :id AND deleted_at IS NULL', { id }, t); if (sh && C.SHIPMENT_NO_MODIFY.includes(sh.status) && Object.keys(nv).some((k) => k !== 'special_instructions')) throw err(409, `Shipment ${sh.number} is already ${sh.status}; this change can no longer be applied.`);
    const full = await assembled(id, cur, {}, t); const upd = { ...full, pickup: { ...full.pickup }, delivery: { ...full.delivery }, cargo: { ...full.cargo }, transport: { ...full.transport } };
    const oldPu = await one("SELECT latitude, longitude FROM booking_addresses WHERE booking_id = :id AND type = 'Pickup'", { id }, t);
    if ('pickup_address' in nv) upd.pickup.regeocode = true; if ('delivery_address' in nv) upd.delivery.regeocode = true;   // a changed address text must not keep the old map point
    for (const [k, v] of Object.entries(nv)) { if (k === 'pickup_address') upd.pickup.address = v; else if (k === 'delivery_address') upd.delivery.address = v; else if (k === 'cargo_description') upd.cargo.description = v; else if (k === 'packages') upd.cargo.packages = v; else if (k === 'weight') upd.cargo.weight = v; else if (k === 'vehicle_type') upd.transport.vehicle_type = v; else if (k === 'transport_mode') { upd.transport_mode = v; upd.transport.transport_mode = v; } else if (k === 'consignee_name') upd.delivery.name = v; else if (k === 'consignee_phone') upd.delivery.phone = v; else upd[k] = v; }
    upd.pricing = { ...upd.pricing, use_tariff: undefined }; const cp = await one('SELECT source FROM booking_pricing WHERE booking_id = :id AND is_current = :c', { id, c: true }, t);
    if (!cp || cp.source !== 'tariff') upd.pricing.use_tariff = false; let pr; try { pr = await calcPricing(upd, t); } catch (x) { pr = null; }
    await writeChildren(t, id, upd); const p = upd.pickup; const d = upd.delivery; const g = upd.cargo;
    let pickupMoved = false; { const np = await one("SELECT latitude, longitude FROM booking_addresses WHERE booking_id = :id AND type = 'Pickup'", { id }, t); pickupMoved = !!(oldPu && np && (Number(oldPu.latitude) !== Number(np.latitude) || Number(oldPu.longitude) !== Number(np.longitude))); if (pickupMoved) await hist(t, id, c, { kind: 'modification', action: 'Pickup point changed', remarks: `${m.request_no}: ${oldPu.latitude},${oldPu.longitude} -> ${np.latitude},${np.longitude}`, old: { lat: oldPu.latitude, lng: oldPu.longitude }, new: { lat: np.latitude, lng: np.longitude } }); }
    await run('UPDATE bookings SET pickup_date=:pd, expected_delivery_date=:edd, cargo_description=:cd, weight_kg=:wk, pickup_address=:pa, delivery_address=:da, transport_mode=:tm, special_instructions=:si, total_packages=:pk, updated_at=:at WHERE id=:id', { id, pd: ymd(upd.pickup_date), edd: ymd(upd.expected_delivery_date), cd: str(g.description), wk: weightKg(g.weight, g.weight_unit), pa: str(p.address), da: str(d.address), tm: upd.transport_mode, si: str(upd.special_instructions, 2000), pk: Math.round(num(g.packages, 1)), at: now() }, t);
    if (pr) { const prev = await one('SELECT * FROM booking_pricing WHERE booking_id = :id AND is_current = :c', { id, c: true }, t); if (!prev || num(prev.total) !== num(pr.total) || prev.source !== pr.source) await savePricing(t, id, { ...pr, note: `Modification ${m.request_no}` }, user); }
    if (sh) { // keep the linked shipment in step (only fields the shipment owns; history stays in the shipment audit)
      const sets = []; const rep = { sid: sh.id, at: now() }; if ('expected_delivery_date' in nv) { sets.push('expected_delivery_date = :edd'); rep.edd = ymd(nv.expected_delivery_date); } if ('pickup_date' in nv) { sets.push('expected_pickup_date = :epd'); rep.epd = ymd(nv.pickup_date); } if ('consignee_name' in nv) { sets.push('consignee_name = :cn'); rep.cn = nv.consignee_name; } if ('transport_mode' in nv) { sets.push('transport_mode = :tm'); rep.tm = nv.transport_mode; }
      if (sets.length) await run(`UPDATE shipments SET ${sets.join(', ')}, updated_at = :at WHERE id = :sid`, rep, t);
    }
    await run("UPDATE booking_modifications SET status='Approved', decided_by=:u, decision_note=:n, decided_at=:at, price_after=:pa, updated_at=:at WHERE id=:r", { u: user.id, n: str(b.note, 500), at: now(), pa: pr ? pr.total : m.price_after, r: rid }, t);
    await hist(t, id, c, { kind: 'modification', action: 'Modification applied', remarks: m.request_no, old: ov, new: nv }); await resume(t, cur, c, 'Modification approved', m.request_no); return { number: cur.number, customer_id: cur.customer_id, status: 'Approved', pickupMoved };
  });
  if (out.pickupMoved && await one('SELECT id FROM booking_distributions WHERE booking_id = :id LIMIT 1', { id }).catch(() => null)) require('./SmartAlert').distribute(id, { redistribute: true, note: 'Pickup point changed' }, c).catch((e) => console.error('[booking] redistribute failed', id, e.message));   // the alert radius is measured from the pickup: restart the distribution (audited in the history above)
  await run("UPDATE booking_changes SET status = :s, updated_at = :at WHERE booking_id = :id AND change_type IN ('Modification','Reschedule') AND status = 'Requested'", { s: out.status === 'Approved' ? 'Approved' : 'Rejected', at: now(), id }).catch(() => {});
  await notify(out.customer_id, 'booking', out.status === 'Approved' ? 'Booking modified' : 'Modification rejected', `The change request on booking ${out.number} was ${out.status.toLowerCase()}.`, { booking_id: id }); return { id, status: out.status };
};

// ───────────── cancellation
async function cancelFinance(t, b) {
  const ps = await paymentSnapshot(t, b); const total = num((await one('SELECT total FROM booking_pricing WHERE booking_id = :id AND is_current = :c', { id: b.id, c: true }, t) || {}).total, num(b.amount));
  const stage = b.status === 'Shipment Created' ? 'shipment_created' : ['Confirmed'].includes(b.status) ? 'confirmed' : 'before_confirmation'; const pct = C.CANCEL_RULES[stage]; const charge = r2(total * pct / 100);
  const eligible = ps.paid > 0; return { stage, pct, charge, paid: ps.paid, refund: eligible ? r2(Math.max(0, ps.paid - charge)) : 0, eligible };
}
S.cancellationQuote = async (id) => { const b = await mustBook(id); return cancelFinance(null, b); };
S.requestCancellation = async (id, b, c) => {
  b = b || {}; const user = c && c.system ? c.user : needWrite(c); const e = {}; if (!C.CANCEL_REASONS.includes(b.reason)) e.reason = 'Select a cancellation reason.'; if (b.reason === 'Other' && !String(b.description || '').trim()) e.description = 'Describe the reason when selecting "Other".'; if (Object.keys(e).length) throw err(422, 'Please complete the cancellation request.', e);
  const out = await sq.transaction(async (t) => {
    const cur = await mustBook(id, t); if (['Cancelled', 'Closed', 'Rejected'].includes(cur.status)) throw err(409, `A ${cur.status} booking cannot be cancelled.`);
    if (cur.status === 'Draft') { await move(t, cur, 'Cancelled', c, { action: 'Draft cancelled', remarks: b.reason }); return { id, status: 'Cancelled', direct: true, number: cur.number, customer_id: cur.customer_id }; }
    if (!(C.NEXT[cur.status] || []).includes('Cancellation Requested')) throw err(409, `A booking that is "${cur.status}" cannot be cancelled right now.`);
    const f = await cancelFinance(t, cur); const sh = await one('SELECT id, number, status FROM shipments WHERE booking_id = :id AND deleted_at IS NULL', { id }, t);
    const n = await one('SELECT COALESCE(MAX(id),0) m FROM booking_cancellations', {}, t); const rn = `CAN-${1000 + Number(n.m) + 1}`;
    await run("INSERT INTO booking_cancellations (booking_id, request_no, status, reason, description, prev_booking_status, refund_eligible, charge_pct, charge_amount, paid_amount, refund_amount, refund_status, shipment_id, requested_by, created_at, updated_at) VALUES (:id,:rn,'Pending',:r,:d,:ps,:el,:pct,:ch,:pd,:rf,:rs,:sid,:u,:at,:at)", { id, rn, r: b.reason, d: str(b.description, 1000), ps: cur.status, el: f.eligible, pct: f.pct, ch: f.charge, pd: f.paid, rf: f.refund, rs: f.eligible ? 'Review Required' : 'Not Applicable', sid: sh ? sh.id : null, u: user.id, at: now() }, t);
    const c1 = await move(t, cur, 'Cancellation Requested', c, { action: 'Cancellation requested', remarks: `${rn}: ${b.reason}` }); await move(t, c1, 'Cancellation Pending Approval', c, { action: 'Cancellation pending approval', remarks: rn });
    return { id, request_no: rn, status: 'Cancellation Pending Approval', charge_amount: f.charge, refund_amount: f.refund, refund_eligible: f.eligible, number: cur.number, customer_id: cur.customer_id };
  });
  await notify(out.customer_id, 'booking', 'Cancellation requested', `Cancellation of booking ${out.number} was requested.`, { booking_id: id }); return out;
};
S.decideCancellation = async (id, decision, b, c) => {
  b = b || {}; const user = ctxOf(c).user; if (!isApprover(user)) throw err(403, 'You are not authorised to decide cancellation requests.');
  if (decision === 'reject' && !String(b.note || '').trim()) throw err(422, 'Enter the reason for rejecting the cancellation.', { note: 'Reason is required.' });
  const cur0 = await mustBook(id); const x0 = await one("SELECT * FROM booking_cancellations WHERE booking_id = :id AND status = 'Pending' ORDER BY id DESC", { id }); if (!x0) throw err(404, 'No pending cancellation request for this booking.');
  const out = await (async () => {
    if (decision === 'approve' && x0.shipment_id) { // follow the shipment cancellation workflow; never leave a live shipment behind
      const Ship = require('./ShipmentOps'); const sh = await one('SELECT id, number, status FROM shipments WHERE id = :id', { id: x0.shipment_id });
      if (sh && !['Cancelled'].includes(sh.status)) {
        if (!Ship.allowedNext(sh.status).includes('Cancelled')) throw err(409, `Shipment ${sh.number} is ${sh.status} and cannot be cancelled; the booking cancellation cannot be approved.`);
        const map = { 'Customer Requested': 'Customer Requested Cancellation', 'Duplicate Booking': 'Duplicate Shipment', 'Incorrect Booking Information': 'Incorrect Shipment Information', 'Transporter Unavailable': 'Transporter Unavailable', 'Payment Issue': 'Payment Issue' };
        const sc = await Ship.cancel(sh.id, { reason: map[x0.reason] || 'Booking Cancelled', notes: `Booking ${cur0.number} cancelled (${x0.request_no})` }, c); if (sc.pending) throw err(409, `Shipment ${sh.number} requires its own cancellation approval first.`);
      }
    }
    return sq.transaction(async (t) => {
      const cur = await mustBook(id, t); const x = await one("SELECT * FROM booking_cancellations WHERE id = :r AND status = 'Pending'", { r: x0.id }, t); if (!x) throw err(409, 'The cancellation request was already decided.');
      if (decision === 'reject') { await run("UPDATE booking_cancellations SET status='Rejected', decided_by=:u, decision_note=:n, decided_at=:at, updated_at=:at WHERE id=:r", { u: user.id, n: str(b.note, 500), at: now(), r: x.id }, t); await resume(t, cur, c, 'Cancellation rejected', `${x.request_no}: ${b.note}`); return { number: cur.number, customer_id: cur.customer_id, status: 'Rejected' }; }
      const charge = b.charge_amount !== undefined && b.charge_amount !== null && b.charge_amount !== '' ? r2(num(b.charge_amount, -1)) : num(x.charge_amount); if (charge < 0) throw err(422, 'Invalid cancellation charge.', { charge_amount: 'Must be zero or more.' });
      const refund = x.refund_eligible ? r2(Math.max(0, num(x.paid_amount) - charge)) : 0;
      await run("UPDATE booking_cancellations SET status='Approved', charge_amount=:ch, refund_amount=:rf, refund_status=:rs, decided_by=:u, decision_note=:n, decided_at=:at, updated_at=:at WHERE id=:r", { ch: charge, rf: refund, rs: x.refund_eligible ? (refund > 0 ? 'Review Required' : 'Not Applicable') : 'Not Applicable', u: user.id, n: str(b.note, 500), at: now(), r: x.id }, t);
      await run('UPDATE bookings SET prev_status = NULL, status = :s, payment_status = :ps, updated_at = :at WHERE id = :id', { s: 'Cancelled', ps: x.refund_eligible && refund > 0 ? 'Refund Pending' : cur.payment_status, at: now(), id }, t);
      await hist(t, id, c, { from: cur.status, to: 'Cancelled', action: 'Cancellation approved', remarks: `${x.request_no}; charge ${charge}, refund due ${refund}` }); return { number: cur.number, customer_id: cur.customer_id, status: 'Approved', refund };
    });
  })();
  await run("UPDATE booking_changes SET status = :s, updated_at = :at WHERE booking_id = :id AND change_type = 'Cancellation' AND status = 'Requested'", { s: out.status === 'Approved' ? 'Approved' : 'Rejected', at: now(), id }).catch(() => {});
  await notify(out.customer_id, 'booking', out.status === 'Approved' ? 'Cancellation approved' : 'Cancellation rejected', `The cancellation request for booking ${out.number} was ${out.status.toLowerCase()}.`, { booking_id: id }); return { id, status: out.status === 'Approved' ? 'Cancelled' : cur0.prev_status || 'Approved', refund_amount: out.refund || 0 };
};
/** Finance confirms the refund was actually paid through the payment channel (no payment rows are invented here). */
S.settleRefund = async (id, b, c) => {
  const user = needWrite(c); b = b || {}; if (!isApprover(user) && user.role !== 'finance_manager') throw err(403, 'Only finance or an approver can settle refunds.'); if (!String(b.reference || '').trim()) throw err(422, 'Enter the refund transaction reference.', { reference: 'Reference is required.' });
  // the refund is in the booking's currency, the wallet may not be: check the rate exists before anything is marked refunded
  const bkCur = String(((await one('SELECT currency FROM bookings WHERE id = :id', { id })) || {}).currency || '').toUpperCase();
  const owner = (await one('SELECT customer_id FROM bookings WHERE id = :id', { id })) || {};
  const walCur = owner.customer_id ? String((await require('./Wallets').get('customer', owner.customer_id)).currency || 'XAF').toUpperCase() : 'XAF';
  const wal = require('../support/PaymentMode').mode() === 'test' || (b.to_wallet === true || b.to_wallet === 'true') || (await rows("SELECT p.id FROM payments p JOIN invoices i ON i.id = p.invoice_id WHERE i.booking_id = :id AND p.method = 'Wallet' AND p.status = 'Success'", { id })).length > 0;
  if (wal && bkCur && bkCur !== walCur) await require('./Currencies').convert(1, bkCur, walCur);
  return sq.transaction(async (t) => { const x = await one("SELECT * FROM booking_cancellations WHERE booking_id = :id AND status = 'Approved' AND refund_status = 'Review Required' ORDER BY id DESC", { id }, t); if (!x) throw err(404, 'No refund awaiting settlement for this booking.');
    await run("UPDATE booking_cancellations SET refund_status='Refunded', refund_reference=:r, updated_at=:at WHERE id=:id", { r: String(b.reference).slice(0, 80), at: now(), id: x.id }, t); await run("UPDATE bookings SET payment_status='Refunded', updated_at=:at WHERE id=:id", { at: now(), id }, t);
    await hist(t, id, c, { kind: 'status', action: 'Refund settled', remarks: `${x.refund_amount} (ref ${b.reference})` }); return { id, refund_status: 'Refunded', _refund: num(x.refund_amount), _customer: (await mustBook(id, t)).customer_id }; }).then(async (r) => {
    const out = { id: r.id, refund_status: r.refund_status };
    if (wal && r._refund > 0) { const credit = bkCur && bkCur !== walCur ? await require('./Wallets').refundValue('customer', r._customer, id, r._refund, bkCur, walCur) : r._refund;
      const w = await require('./Wallets').move('customer', r._customer, 'credit', credit, { bookingId: id, source: 'refund', original: credit !== r._refund ? { amount: r._refund, currency: bkCur } : null, reference: String(b.reference).slice(0, 80), actor: { id: user.id, name: user.name, role: user.role }, note: `Refund of cancelled booking${credit !== r._refund ? ` (converted ${r._refund} ${bkCur} to ${walCur})` : ''}` }); out.wallet_credited = credit; out.wallet_balance = w.wallet.balance; }
    return out;
  });
};
S.cancellations = async (id) => { await mustBook(id); return rows('SELECT x.*, u.name requested_by_name FROM booking_cancellations x LEFT JOIN users u ON u.id = x.requested_by WHERE x.booking_id = :id ORDER BY x.id DESC', { id }); };

module.exports = S;
