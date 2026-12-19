'use strict';
/**
 * Load Marketplace (full module). Builds on the existing marketplace_loads / marketplace_bids tables and adds
 * addresses, items, requirements, documents, bid versions, negotiations, counteroffers, comparisons, awards,
 * assignment / status history and audit logs. Load, bid, negotiation and award statuses are SEPARATE fields.
 * Awards approve inside one transaction (winning bid + award + load status + booking link); a unique index on
 * marketplace_awards(load_id, active_flag) guarantees a single active award per load.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const models = require('../models');
const k = require('../utils/serviceKit');
const { HttpError } = require('../utils/HttpError');

const { sequelize } = models;
const pg = () => sequelize.getDialect() === 'postgres';
const fail = (msg, status = 422) => { throw new HttpError(status, msg); };
const J = (v, d = null) => { if (v === null || v === undefined || v === '') return d; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch (_) { return d; } };
const S = (v) => (v === null || v === undefined ? '' : String(v).trim());
const N = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const bool = (v) => v === true || v === 1 || v === '1' || v === 'true' || v === 'on' || v === 'yes';
const now = () => new Date();
const day = (v) => { if (!v) return null; const d = new Date(v); return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10); };
const ts = (v, label) => { if (v === null || v === undefined || v === '') return null; const d = new Date(v); Number.isNaN(d.getTime()) && fail(`${label} is not a valid date/time.`); return d; };
const money = (v) => Math.round(Number(v) * 100) / 100;

async function q(sql, r = {}, t = null) { return sequelize.query(sql, { replacements: r, type: 'SELECT', transaction: t }); }
async function one(sql, r = {}, t = null) { return (await q(sql, r, t))[0] || null; }
async function run(sql, r = {}, t = null) { return sequelize.query(sql, { replacements: r, transaction: t }); }
async function ins(table, o, t = null) {
  const row = { ...o, created_at: now(), updated_at: now() }; const cols = Object.keys(row);
  const rep = {}; cols.forEach((c) => { const v = row[c]; rep[c] = (v && typeof v === 'object' && !(v instanceof Date)) ? JSON.stringify(v) : v; });
  const r = await sequelize.query(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map((c) => ':' + c).join(',')})${pg() ? ' RETURNING id' : ''}`, { replacements: rep, type: 'INSERT', transaction: t });
  return pg() ? r[0][0].id : r[0];
}
async function upd(table, id, o, t = null) {
  const row = { ...o, updated_at: now() }; const rep = { id };
  Object.keys(row).forEach((c) => { const v = row[c]; rep[c] = (v && typeof v === 'object' && !(v instanceof Date)) ? JSON.stringify(v) : v; });
  await run(`UPDATE ${table} SET ${Object.keys(row).map((c) => `${c} = :${c}`).join(', ')} WHERE id = :id`, rep, t);
}
const tx = (fn) => sequelize.transaction(fn);

const Hub = {};
module.exports = Hub;

// ───────────────────────────────────────────────────────── vocabularies & transitions
const LOAD = ['Draft', 'Pending Review', 'Published', 'Open for Bidding', 'Bidding Closed', 'Under Evaluation', 'Under Negotiation', 'Award Pending Approval', 'Awarded', 'Expired', 'Cancelled', 'Unpublished'];
const BID = ['Submitted', 'Under Review', 'Shortlisted', 'Counteroffer Received', 'Accepted', 'Rejected', 'Withdrawn', 'Expired', 'Awarded', 'Not Selected'];
const NEGO = ['Open', 'Counteroffer Sent', 'Counteroffer Received', 'Accepted', 'Rejected', 'Withdrawn', 'Expired'];
const AWARD = ['Pending Approval', 'Approved', 'Rejected', 'Confirmed', 'Cancelled', 'Reassigned'];
const OPEN_L = ['Open for Bidding', 'Open'];
const LOAD_T = {
  Draft: ['Pending Review', 'Published', 'Open for Bidding', 'Cancelled'],
  'Pending Review': ['Draft', 'Published', 'Open for Bidding', 'Cancelled'],
  Published: ['Open for Bidding', 'Unpublished', 'Cancelled', 'Expired'],
  'Open for Bidding': ['Bidding Closed', 'Under Evaluation', 'Under Negotiation', 'Award Pending Approval', 'Unpublished', 'Cancelled', 'Expired'],
  'Bidding Closed': ['Open for Bidding', 'Under Evaluation', 'Under Negotiation', 'Award Pending Approval', 'Cancelled', 'Expired'],
  'Under Evaluation': ['Open for Bidding', 'Bidding Closed', 'Under Negotiation', 'Award Pending Approval', 'Cancelled', 'Expired'],
  'Under Negotiation': ['Under Evaluation', 'Bidding Closed', 'Award Pending Approval', 'Cancelled', 'Expired'],
  'Award Pending Approval': ['Awarded', 'Under Evaluation', 'Cancelled'],
  Awarded: ['Under Evaluation'],
  Expired: ['Published', 'Open for Bidding', 'Draft'],
  Unpublished: ['Draft', 'Published', 'Open for Bidding', 'Cancelled'],
  Cancelled: [],
};
LOAD_T.Open = LOAD_T['Open for Bidding'];
const BID_T = {
  Submitted: ['Under Review', 'Shortlisted', 'Counteroffer Received', 'Accepted', 'Rejected', 'Withdrawn', 'Expired', 'Not Selected'],
  'Under Review': ['Submitted', 'Shortlisted', 'Counteroffer Received', 'Accepted', 'Rejected', 'Withdrawn', 'Expired', 'Not Selected'],
  Shortlisted: ['Under Review', 'Counteroffer Received', 'Accepted', 'Rejected', 'Withdrawn', 'Expired', 'Awarded', 'Not Selected'],
  'Counteroffer Received': ['Submitted', 'Under Review', 'Shortlisted', 'Accepted', 'Rejected', 'Withdrawn', 'Expired', 'Not Selected'],
  Accepted: ['Under Review', 'Shortlisted', 'Awarded', 'Rejected', 'Withdrawn', 'Not Selected'],
  Awarded: ['Shortlisted', 'Under Review', 'Accepted', 'Not Selected'],
  'Not Selected': ['Under Review'], Rejected: [], Withdrawn: [], Expired: [],
};
BID_T.Negotiating = BID_T['Counteroffer Received'];
const LIVE_BID = ['Submitted', 'Under Review', 'Shortlisted', 'Counteroffer Received', 'Accepted', 'Negotiating'];
const AWARD_ACTIVE = ['Pending Approval', 'Approved', 'Confirmed'];
const MODES = ['Road', 'Rail', 'Air', 'Sea', 'Multimodal'];
const PRIORITIES = ['Low', 'Normal', 'High', 'Urgent'];
const PRICING = ['Fixed Price', 'Negotiable', 'Request for Quotation'];
const VISIBILITY = ['Public', 'Invited Only', 'Private'];
const DOC_TYPES = ['Commercial Invoice', 'Packing List', 'Cargo Photograph', 'Supporting Document', 'Other'];
const MAX_ROUNDS = 6;
Hub.VOCAB = { LOAD, BID, NEGO, AWARD, MODES, PRIORITIES, PRICING, VISIBILITY, DOC_TYPES, LOAD_T, BID_T };

async function setStatus(entity, table, id, to, user, note, t) {
  const row = await one(`SELECT status FROM ${table} WHERE id = :id`, { id }, t); const from = row ? row.status : null;
  if (from === to) return;
  const map = entity === 'load' ? LOAD_T : entity === 'bid' ? BID_T : null;
  if (map && from && !(map[from] || []).includes(to)) fail(`Invalid ${entity} status change: ${from} → ${to}.`, 409);
  await run(`UPDATE ${table} SET status = :to, updated_at = :n WHERE id = :id`, { to, n: now(), id }, t);
  await ins('marketplace_status_history', { entity, entity_id: id, from_status: from, to_status: to, note: note || null, user_id: user ? user.id : null }, t);
}
async function audit(user, action, entity, id, detail, t) {
  const req = require('../support/requestContext').request();
  await ins('marketplace_audit_logs', { user_id: user ? user.id : null, action, entity, entity_id: id || null, detail: detail || null, ip: req && req.ip ? req.ip : null }, t);
}

// ───────────────────────────────────────────────────────── actor scope (role-based ownership)
/** staff: full marketplace; shipper: only own loads; transporter: only own bids / eligible loads. */
Hub.actor = async (user) => {
  const role = user && user.role;
  const a = { user, role, kind: 'staff', admin: role === 'super_admin', approver: ['super_admin', 'operations_manager'].includes(role), write: !['viewer', 'auditor'].includes(role) };
  if (role === 'shipper') { const c = await one('SELECT id FROM customers WHERE user_id = :u AND deleted_at IS NULL', { u: user.id }); if (!c) fail('Your account is not linked to a customer record.', 403); a.kind = 'shipper'; a.customer_id = c.id; a.approver = false; }
  if (role === 'transporter') { const tr = await one('SELECT id FROM transporters WHERE user_id = :u AND deleted_at IS NULL', { u: user.id }); if (!tr) fail('Your account is not linked to a transporter record.', 403); a.kind = 'transporter'; a.transporter_id = tr.id; a.approver = false; }
  return a;
};
const needWrite = (a) => { a.write || fail('You do not have permission to change marketplace records.', 403); };
const needApprover = (a) => { a.approver || fail('Only an authorised approver can perform this action.', 403); };
const needStaffOrShipper = (a) => { a.kind !== 'transporter' || fail('Transporters cannot perform this action.', 403); };
async function ownLoad(a, load) { if (a.kind === 'shipper' && String(load.customer_id) !== String(a.customer_id)) fail('You can only manage your own loads.', 403); }
async function ownBid(a, bid) { if (a.kind === 'transporter' && String(bid.transporter_id) !== String(a.transporter_id)) fail('You can only manage your own bids.', 403); }

// ───────────────────────────────────────────────────────── notifications
/** In-app notice + best-effort push to the transporter's registered devices. data carries the deep-link keys the Transporter app opens: load_id / opportunity_id (a load) and job_id (an awarded job; same id as /partner/jobs/{id}, which is the load id). */
async function notifyTransporter(id, title, body, t = null, data = null) {
  if (!id) return;
  const extra = {}; for (const [k, v] of Object.entries(data || {})) if (v !== null && v !== undefined) extra[k] = String(v);
  try { await ins('partner_records', { transporter_id: id, kind: 'notification', status: 'unread', scope: null, data: { type: 'jobs', title, body, ...extra } }, t); } catch (_) { /* best effort */ }
  Promise.resolve().then(async () => {
    const devs = await q("SELECT ref, data FROM partner_records WHERE transporter_id = :t AND kind = 'device' AND status = 'active'", { t: id }); if (!devs.length) return;
    const Push = require('./Push');
    await Promise.all(devs.map((d) => Push.send({ token: d.ref, platform: J(d.data, {}).platform }, title, String(body), null, { type: 'jobs', ...extra }).catch(() => false)));
  }).catch(() => {});
}
const lk = (l) => ({ load_id: l.id, opportunity_id: l.id });          // a load in the marketplace
const jk = (l) => ({ job_id: l.id });   // an awarded job: only job_id (= /partner/jobs/{id}, the load id); shipment_id is a different id and would open the wrong record
async function notifyShipper(customerId, title, body, data) { try { await require('./Notifier').notify(customerId, 'marketplace', title, body, data || {}); } catch (_) { /* best effort */ } }

// ───────────────────────────────────────────────────────── reference data
Hub.reference = async () => {
  const sil = (() => { try { return require('@sil/data'); } catch (_) { return null; } })();
  const countries = sil && Array.isArray(sil.countries) ? sil.countries.map((c) => c.name).sort() : ['Cameroon', 'Gabon', 'Central African Republic', 'Chad', 'Congo', 'Equatorial Guinea', 'Nigeria'];
  const [transporters, customers, vehicleTypes, categories, rcur] = await Promise.all([
    q("SELECT id, code, name, status, kyc_status, rating FROM transporters WHERE deleted_at IS NULL AND onboarding_status <> 'Draft' ORDER BY name"),
    q("SELECT id, code, name, phone, city, status, kyc_status FROM customers WHERE deleted_at IS NULL ORDER BY name"),
    q('SELECT DISTINCT type FROM vehicles WHERE deleted_at IS NULL AND type IS NOT NULL ORDER BY type'),
    q('SELECT DISTINCT cargo_category AS c FROM marketplace_loads WHERE cargo_category IS NOT NULL ORDER BY c'),
    q("SELECT DISTINCT currency FROM bookings WHERE currency IS NOT NULL"),
  ]);
  const cats = new Set(['General Cargo', 'Bulk Cargo', 'Containerised', 'Refrigerated', 'Hazardous', 'Fuel / Liquid', 'Fragile', 'Heavy Machinery', 'Perishables', 'Agricultural', 'Construction Materials']);
  categories.forEach((r) => cats.add(r.c));
  const cur = new Set(['XAF', 'USD', 'EUR']); rcur.forEach((r) => r.currency && cur.add(r.currency));
  const vt = new Set(['Flatbed Truck', 'Container Truck', 'Tanker', 'Refrigerated Truck', 'Box Truck', 'Tipper']); vehicleTypes.forEach((r) => vt.add(r.type));
  const prof = await q('SELECT transport_categories FROM transporter_profiles');
  const tcats = new Set(); prof.forEach((p) => (J(p.transport_categories, []) || []).forEach((c) => tcats.add(c)));
  return {
    statuses: { load: LOAD, bid: BID, negotiation: NEGO, award: AWARD }, modes: MODES, priorities: PRIORITIES, pricing: PRICING, visibility: VISIBILITY, docTypes: DOC_TYPES,
    cargoCategories: [...cats], currencies: [...cur], vehicleTypes: [...vt], transporterCategories: [...new Set([...tcats, ...cats])], countries, transporters, customers,
    loadTypes: ['Full Truck Load', 'Less Than Truck Load', 'Container', 'Bulk', 'Part Load'], shipperTypes: ['Individual', 'Company', 'Business Customer'],
    weightUnits: ['kg', 'tonne', 'lb'], dimUnits: ['cm', 'm', 'in', 'ft'], packaging: ['Pallet', 'Carton', 'Bag', 'Drum', 'Crate', 'Bulk', 'Container', 'Loose'],
    taxRate: Number((await one('SELECT tax_rate AS r FROM booking_pricing WHERE tax_rate > 0 ORDER BY id DESC LIMIT 1').catch(() => null) || {}).r || 0),
  };
};
Hub.geo = (country, state) => {
  const L = require('./Locations');
  const sl = L.states(country);
  if (!sl) return { states: [], cities: [] };
  const names = sl.map((x) => x.name);
  const ct = state ? L.cities(country, state) : L.cities(country);
  return { states: names, cities: (ct || []).map((x) => x.name).slice(0, 2000) };
};
Hub.referenceRate = async (origin, destination) => {
  const o = S(origin); const d = S(destination); if (!o || !d) return [];
  return q("SELECT id, lane, label, rate1, rate2, rate3, transit_days, min_load FROM rate_cards WHERE deleted_at IS NULL AND status = 'Active' AND lower(lane) LIKE :o AND lower(lane) LIKE :d LIMIT 5", { o: `%${o.toLowerCase()}%`, d: `%${d.toLowerCase()}%` });
};

// ───────────────────────────────────────────────────────── validation
function validateLoad(d, { publish = false } = {}) {
  const e = {}; const need = (f, label) => { if (!S(d[f])) e[f] = `${label} is required.`; };
  need('title', 'Load title');
  if (S(d.title).length > 190) e.title = 'Load title is too long.';
  if (d.transport_mode && !MODES.includes(d.transport_mode)) e.transport_mode = 'Choose a valid transport mode.';
  if (d.priority && !PRIORITIES.includes(d.priority)) e.priority = 'Choose a valid priority.';
  if (d.customer_id !== undefined && d.customer_id !== '' && d.customer_id !== null && !/^\d+$/.test(String(d.customer_id))) e.customer_id = 'Invalid customer.';
  if (d.pricing_type && !PRICING.includes(d.pricing_type)) e.pricing_type = 'Choose a valid pricing type.';
  if (d.visibility && !VISIBILITY.includes(d.visibility)) e.visibility = 'Choose a valid visibility.';
  for (const f of ['target_price', 'package_count', 'total_weight', 'length', 'width', 'height', 'volume', 'declared_value', 'capacity_t', 'bid_security', 'min_bid', 'additional_charges']) {
    if (d[f] !== undefined && d[f] !== '' && d[f] !== null && !(Number.isFinite(Number(d[f])) && Number(d[f]) >= 0)) e[f] = 'Must be a non-negative number.';
  }
  if (d.min_rating !== undefined && d.min_rating !== '' && d.min_rating !== null && !(Number(d.min_rating) >= 0 && Number(d.min_rating) <= 5)) e.min_rating = 'Rating must be between 0 and 5.';
  if (d.contact_email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(d.contact_email)) e.shipper_email = 'Invalid shipper email.';
  for (const f of ['shipper_email', 'delivery_email']) if (d[f] && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(d[f])) e[f] = 'Invalid email address.';
  const dt = {}; for (const f of ['pickup_date', 'delivery_date', 'expiry_date', 'bidding_start', 'closes_at']) { if (d[f]) { const v = new Date(d[f]); if (Number.isNaN(v.getTime())) e[f] = 'Invalid date.'; else dt[f] = v; } }
  if (dt.pickup_date && dt.delivery_date && dt.delivery_date < dt.pickup_date) e.delivery_date = 'Delivery date cannot be before the pickup date.';
  if (dt.bidding_start && dt.closes_at && dt.closes_at <= dt.bidding_start) e.closes_at = 'Bidding deadline must be after the bidding start.';
  if (dt.closes_at && dt.pickup_date && day(dt.closes_at) > day(dt.pickup_date)) e.closes_at = 'Bidding deadline cannot be after the pickup date.';
  if (dt.expiry_date && dt.closes_at && dt.expiry_date < dt.closes_at) e.expiry_date = 'Load expiry cannot be before the bidding deadline.';
  if (publish) {
    for (const [f, l] of [['customer_id', 'Shipper / customer'], ['pickup_city', 'Pickup city'], ['pickup_address', 'Pickup address'], ['delivery_city', 'Delivery city'], ['delivery_address', 'Delivery address'], ['cargo_description', 'Cargo description'], ['cargo_category', 'Cargo category'], ['pickup_date', 'Pickup date'], ['closes_at', 'Bidding deadline'], ['vehicle_type', 'Required vehicle type']]) need(f, l);
    if (!(Number(d.total_weight) > 0)) e.total_weight = 'Total weight must be greater than 0.';
    if (S(d.pickup_city).toLowerCase() === S(d.delivery_city).toLowerCase() && S(d.pickup_city) && S(d.pickup_country).toLowerCase() === S(d.delivery_country).toLowerCase() && S(d.pickup_state).toLowerCase() === S(d.delivery_state).toLowerCase()) e.delivery_city = 'Pickup and delivery locations must differ.';
    if (dt.closes_at && dt.closes_at <= now()) e.closes_at = 'Bidding deadline must be in the future.';
    if (d.pricing_type === 'Fixed Price' && !(Number(d.target_price) > 0)) e.target_price = 'A fixed price load needs a target freight price.';
    if (bool(d.hazardous) && !S(d.special_handling)) e.special_handling = 'Hazardous cargo needs handling instructions.';
  }
  if (Object.keys(e).length) { const err = new HttpError(422, Object.values(e)[0]); err.errors = e; throw err; }
}

function weightKg(v, unit) { const n = Number(v) || 0; return unit === 'tonne' ? n * 1000 : unit === 'lb' ? n * 0.453592 : n; }

// ───────────────────────────────────────────────────────── load create / update
async function nextNumber(prefix, table, base, t) {
  const m = await one(`SELECT COALESCE(MAX(id),0) AS m FROM ${table}`, {}, t);
  return `${prefix}-${base + Number(m.m) + 1}`;
}
async function writeLoadParts(id, d, t) {
  const wkg = weightKg(d.total_weight, d.weight_unit || 'kg');
  await run('DELETE FROM marketplace_load_addresses WHERE load_id = :id', { id }, t);
  const adr = (kind, o) => ins('marketplace_load_addresses', { load_id: id, kind, ...o }, t);
  await adr('shipper', { shipper_type: S(d.shipper_type) || null, contact_name: S(d.shipper_name) || null, company: S(d.company_name) || null, contact_person: S(d.shipper_contact) || null, phone: S(d.shipper_phone) || null, email: S(d.shipper_email) || null, country: S(d.shipper_country) || null, state: S(d.shipper_state) || null, city: S(d.shipper_city) || null, address: S(d.shipper_address) || null });
  await adr('pickup', { contact_name: S(d.pickup_contact) || null, phone: S(d.pickup_phone) || null, country: S(d.pickup_country) || null, state: S(d.pickup_state) || null, city: S(d.pickup_city) || null, address: S(d.pickup_address) || null, postal_code: S(d.pickup_postal) || null, on_date: day(d.pickup_date), at_time: S(d.pickup_time) || null, instructions: S(d.loading_instructions) || null });
  await adr('delivery', { contact_name: S(d.consignee_name) || null, contact_person: S(d.delivery_contact) || null, phone: S(d.delivery_phone) || null, email: S(d.delivery_email) || null, country: S(d.delivery_country) || null, state: S(d.delivery_state) || null, city: S(d.delivery_city) || null, address: S(d.delivery_address) || null, postal_code: S(d.delivery_postal) || null, on_date: day(d.delivery_date), instructions: S(d.delivery_instructions) || null });
  await run('DELETE FROM marketplace_load_items WHERE load_id = :id', { id }, t);
  await ins('marketplace_load_items', {
    load_id: id, description: S(d.cargo_description) || '-', category: S(d.cargo_category) || null, package_count: Math.max(1, parseInt(d.package_count, 10) || 1), weight: Number(d.total_weight) || 0, weight_unit: d.weight_unit || 'kg',
    length: N(d.length), width: N(d.width), height: N(d.height), dim_unit: d.dim_unit || 'cm', volume: N(d.volume), packaging: S(d.packaging) || null, declared_value: N(d.declared_value),
    fragile: bool(d.fragile), hazardous: bool(d.hazardous), temperature: S(d.temperature) || null, handling: S(d.special_handling) || null,
  }, t);
  const reqRow = await one('SELECT id FROM marketplace_load_requirements WHERE load_id = :id', { id }, t);
  const arr = (v) => (Array.isArray(v) ? v : S(v) ? S(v).split(',').map((x) => x.trim()).filter(Boolean) : []);
  const R = {
    load_id: id, vehicle_type: S(d.vehicle_type) || null, capacity_t: N(d.capacity_t) ?? (wkg ? money(wkg / 1000) : null), ftl_ltl: d.ftl_ltl === 'LTL' ? 'LTL' : 'FTL', preferred_route: S(d.preferred_route) || null,
    loading_equipment: S(d.loading_equipment) || null, unloading_equipment: S(d.unloading_equipment) || null, special_requirements: S(d.special_requirements) || null, route_restrictions: S(d.route_restrictions) || null,
    pricing_type: d.pricing_type || 'Negotiable', target_price: N(d.target_price), currency: S(d.currency) || 'XAF', tax_info: S(d.tax_info) || null, additional_charges: N(d.additional_charges) || 0,
    insurance: S(d.insurance) || null, payment_terms: S(d.payment_terms) || null, bid_security: N(d.bid_security), min_bid: N(d.min_bid), eligible_categories: arr(d.eligible_categories), service_areas: arr(d.service_areas),
    min_rating: N(d.min_rating), required_docs: arr(d.required_docs), visibility: d.visibility || 'Public', show_price: d.show_price === undefined ? true : bool(d.show_price),
  };
  if (reqRow) await upd('marketplace_load_requirements', reqRow.id, R, t); else await ins('marketplace_load_requirements', R, t);
}
function loadColumns(d, wkg) {
  return {
    title: S(d.title), load_type: S(d.load_type) || null, priority: d.priority || 'Normal', transport_mode: d.transport_mode || 'Road', cargo_category: S(d.cargo_category) || null,
    booking_ref: S(d.booking_ref) || null, shipment_ref: S(d.shipment_ref) || null, expiry_date: ts(d.expiry_date, 'Load expiry'), bidding_start: ts(d.bidding_start, 'Bidding start'), closes_at: ts(d.closes_at, 'Bidding deadline'),
    cargo: S(d.cargo_description) || S(d.title), origin: [S(d.pickup_city), S(d.pickup_country)].filter(Boolean).join(', ') || null, destination: [S(d.delivery_city), S(d.delivery_country)].filter(Boolean).join(', ') || null,
    weight_t: money(wkg / 1000), budget: N(d.target_price) || 0, vehicle_type: S(d.vehicle_type) || null, pickup_date: day(d.pickup_date), delivery_date: day(d.delivery_date), cargo_type: S(d.cargo_category) || null,
    packaging: S(d.packaging) || null, volume_m3: N(d.volume), special_instructions: S(d.special_handling) || null,
  };
}
async function resolveCustomer(d, a, t) {
  if (a.kind === 'shipper') return a.customer_id;
  if (d.customer_id) { const c = await one('SELECT id, status FROM customers WHERE id = :i AND deleted_at IS NULL', { i: d.customer_id }, t); c || fail('Selected customer does not exist.'); return c.id; }
  // new shipper: de-duplicate against existing customer master records (phone / name) instead of creating a duplicate
  const name = S(d.shipper_name) || S(d.company_name); const phone = S(d.shipper_phone);
  if (!name) return null;
  const dup = await one(`SELECT id, name FROM customers WHERE deleted_at IS NULL AND (lower(name) = :n ${phone ? 'OR phone = :p' : ''}) LIMIT 1`, { n: name.toLowerCase(), p: phone }, t);
  if (dup) fail(`A customer named "${dup.name}" already exists. Select the existing customer instead of creating a duplicate.`, 409);
  const code = await nextNumber('CUS', 'customers', 1000, t);
  return ins('customers', { code, name, phone: phone || null, city: S(d.shipper_city) || null, kyc_status: 'Pending', status: 'Active' }, t);
}

Hub.createLoad = async (user, d) => {
  const a = await Hub.actor(user); needWrite(a); needStaffOrShipper(a);
  const publish = d.action === 'publish';
  validateLoad(d, { publish });
  return tx(async (t) => {
    const customerId = await resolveCustomer(d, a, t);
    if (publish && !customerId) fail('Select the shipper / customer.');
    if (customerId) { const c = await one('SELECT status FROM customers WHERE id = :i', { i: customerId }, t); c.status === 'Active' || fail('Suspended customers cannot post loads.'); }
    const wkg = weightKg(d.total_weight, d.weight_unit || 'kg');
    const number = await nextNumber('LD', 'marketplace_loads', 40230, t);
    const cols = loadColumns(d, wkg);
    customerId || fail('Select an existing customer, or enter the new shipper details.');
    const id = await ins('marketplace_loads', { number, customer_id: customerId, ...cols, status: 'Draft', created_by: user.id, version: 1 }, t);
    await writeLoadParts(id, d, t);
    await ins('marketplace_status_history', { entity: 'load', entity_id: id, from_status: null, to_status: 'Draft', note: 'Load created', user_id: user.id }, t);
    await audit(user, 'load.create', 'load', id, { number }, t);
    if (publish) await doPublish(id, user, a, t);
    return Hub.loadRow(id, t);
  });
};

Hub.updateLoad = async (user, id, d) => {
  const a = await Hub.actor(user); needWrite(a); needStaffOrShipper(a);
  const l = await getLoadRow(id); await ownLoad(a, l);
  ['Draft', 'Pending Review', 'Unpublished', 'Expired'].includes(l.status) || fail(`A ${l.status} load cannot be edited. Unpublish it first.`, 409);
  validateLoad({ ...d, customer_id: d.customer_id ?? l.customer_id });
  return tx(async (t) => {
    const wkg = weightKg(d.total_weight, d.weight_unit || 'kg');
    const cols = loadColumns(d, wkg); const customerId = a.kind === 'shipper' ? a.customer_id : (d.customer_id ? (await resolveCustomer(d, a, t)) : l.customer_id);
    await upd('marketplace_loads', l.id, { ...cols, customer_id: customerId, version: Number(l.version || 1) + 1 }, t);
    await writeLoadParts(l.id, d, t);
    await audit(user, 'load.update', 'load', l.id, { version: Number(l.version || 1) + 1 }, t);
    if (d.action === 'publish') await doPublish(l.id, user, a, t);
    return Hub.loadRow(l.id, t);
  });
};

async function getLoadRow(id, t = null) { const l = await one('SELECT * FROM marketplace_loads WHERE id = :id', { id }, t); l || fail('Load not found.', 404); return l; }
Hub.loadRow = async (id, t = null) => getLoadRow(id, t);

async function eligibleCount(t) { return one("SELECT COUNT(*) AS c FROM transporters WHERE deleted_at IS NULL AND status = 'Active' AND kyc_status = 'Approved'", {}, t); }

async function doPublish(id, user, a, t) {
  const l = await getLoadRow(id, t);
  ['Draft', 'Pending Review', 'Unpublished', 'Expired'].includes(l.status) || fail(`A ${l.status} load cannot be published.`, 409);
  if (l.booking_id) { const g = await require('./Wallets').gate(l.booking_id, t); g.blocked && fail(g.reason, 409); }   // payment gate: no offers to transporters for an unpaid booking
  const full = await Hub.loadDetail(id, a, t, true);
  const d = flattenForValidation(full);
  validateLoad(d, { publish: true });
  const c = await one('SELECT status FROM customers WHERE id = :i', { i: l.customer_id }, t); c && c.status === 'Active' || fail('The shipper is not an active customer.');
  const start = l.bidding_start ? new Date(l.bidding_start) : null;
  const to = start && start > now() ? 'Published' : 'Open for Bidding';
  await upd('marketplace_loads', id, { published_at: now() }, t);
  await setStatus('load', 'marketplace_loads', id, to, user, 'Load published', t);
  await audit(user, 'load.publish', 'load', id, { to }, t);
  await notifyShipper(l.customer_id, 'Load published', `Your load ${l.number} (${l.title || l.cargo}) is now live in the marketplace.`, { load_id: id });
  // new eligible load alert to active, KYC-approved transporters that serve the route
  const trs = await q("SELECT t.id, p.service_areas FROM transporters t LEFT JOIN transporter_profiles p ON p.transporter_id = t.id WHERE t.deleted_at IS NULL AND t.status = 'Active' AND t.kyc_status = 'Approved'", {}, t);
  for (const tr of trs) { if (routeOk(J(tr.service_areas, []), full.addresses) && (await eligibleReason(tr.id, full, t)) === null) await notifyTransporter(tr.id, 'New eligible load available', `${l.number}: ${l.origin} → ${l.destination}, ${l.weight_t}t. Bid before ${day(l.closes_at)}.`, t, lk(l)); }
}
function flattenForValidation(f) {
  const L = f.load; const R = f.requirements || {}; const it = (f.items || [])[0] || {}; const ad = f.addresses || {};
  return {
    title: L.title, customer_id: L.customer_id, cargo_description: it.description || L.cargo, cargo_category: L.cargo_category, total_weight: it.weight, weight_unit: it.weight_unit, pickup_date: L.pickup_date, delivery_date: L.delivery_date,
    closes_at: L.closes_at, bidding_start: L.bidding_start, expiry_date: L.expiry_date, vehicle_type: R.vehicle_type, pricing_type: R.pricing_type, target_price: R.target_price, hazardous: it.hazardous, special_handling: it.handling,
    pickup_city: (ad.pickup || {}).city, pickup_state: (ad.pickup || {}).state, pickup_country: (ad.pickup || {}).country, pickup_address: (ad.pickup || {}).address,
    delivery_city: (ad.delivery || {}).city, delivery_state: (ad.delivery || {}).state, delivery_country: (ad.delivery || {}).country, delivery_address: (ad.delivery || {}).address, transport_mode: L.transport_mode,
  };
}

Hub.publish = async (user, id) => { const a = await Hub.actor(user); needWrite(a); needStaffOrShipper(a); const l = await getLoadRow(id); await ownLoad(a, l); return tx(async (t) => { await doPublish(l.id, user, a, t); return Hub.loadRow(l.id, t); }); };
Hub.submitReview = async (user, id) => { const a = await Hub.actor(user); needWrite(a); const l = await getLoadRow(id); await ownLoad(a, l); l.status !== 'Pending Review' || fail('This load is already pending review.', 409); return tx(async (t) => { await setStatus('load', 'marketplace_loads', l.id, 'Pending Review', user, 'Submitted for review', t); await audit(user, 'load.review', 'load', l.id, null, t); return Hub.loadRow(l.id, t); }); };
Hub.unpublish = async (user, id, reason) => {
  const a = await Hub.actor(user); needWrite(a); needStaffOrShipper(a); const l = await getLoadRow(id); await ownLoad(a, l);
  return tx(async (t) => {
    ['Published', 'Open for Bidding', 'Open'].includes(l.status) || fail(`A ${l.status} load cannot be unpublished.`, 409);
    const live = await one(`SELECT COUNT(*) AS c FROM marketplace_bids WHERE load_id = :i AND status IN ('Shortlisted','Counteroffer Received','Accepted','Negotiating')`, { i: l.id }, t);
    Number(live.c) === 0 || fail('This load has shortlisted or negotiated bids. Reject them or cancel the load instead.', 409);
    await expireBids(l.id, 'Load unpublished', t);
    await setStatus('load', 'marketplace_loads', l.id, 'Unpublished', user, S(reason) || 'Unpublished', t);
    await audit(user, 'load.unpublish', 'load', l.id, { reason }, t); return Hub.loadRow(l.id, t);
  });
};
async function expireBids(loadId, note, t) {
  const bids = await q(`SELECT id, transporter_id, number FROM marketplace_bids WHERE load_id = :i AND status IN ('Submitted','Under Review')`, { i: loadId }, t);
  for (const b of bids) { await setStatus('bid', 'marketplace_bids', b.id, 'Withdrawn', null, note, t); await notifyTransporter(b.transporter_id, 'Bid closed', `Bid ${b.number} was closed: ${note}.`, t); }
}
Hub.cancel = async (user, id, reason) => {
  const a = await Hub.actor(user); needWrite(a); needStaffOrShipper(a); const l = await getLoadRow(id); await ownLoad(a, l);
  S(reason) || fail('A cancellation reason is required.');
  return tx(async (t) => {
    (LOAD_T[l.status] || []).includes('Cancelled') || fail(`A ${l.status} load cannot be cancelled${l.status === 'Awarded' ? '; cancel the award first' : ''}.`, 409);
    const bids = await q(`SELECT id, transporter_id, number FROM marketplace_bids WHERE load_id = :i AND status IN ('Submitted','Under Review','Shortlisted','Counteroffer Received','Accepted','Negotiating')`, { i: l.id }, t);
    for (const b of bids) { await upd('marketplace_bids', b.id, { reject_reason: 'Load cancelled' }, t); await setStatus('bid', 'marketplace_bids', b.id, 'Rejected', user, 'Load cancelled', t); await notifyTransporter(b.transporter_id, 'Load cancelled', `Load ${l.number} was cancelled. Bid ${b.number} is closed.`, t); }
    await run("UPDATE marketplace_negotiations SET status = 'Withdrawn', updated_at = :n WHERE load_id = :i AND status IN ('Open','Counteroffer Sent','Counteroffer Received')", { n: now(), i: l.id }, t);
    await setStatus('load', 'marketplace_loads', l.id, 'Cancelled', user, S(reason), t);
    // a booking that the marketplace created for a (since cancelled) award must not stay open once the load itself is cancelled;
    // only bookings that are still awaiting review and have no shipment are closed here — anything further along is left to Bookings & Requests
    if (l.booking_id) {
      const bk = await one('SELECT id, number, status, source FROM bookings WHERE id = :i AND deleted_at IS NULL', { i: l.booking_id }, t);
      const sh = bk ? await one('SELECT id FROM shipments WHERE booking_id = :b AND deleted_at IS NULL', { b: bk.id }, t) : null;
      const liveAward = await one('SELECT id FROM marketplace_awards WHERE booking_id = :b AND active_flag = 1', { b: l.booking_id }, t);
      if (bk && !sh && !liveAward && bk.source === 'marketplace' && ['Draft', 'Submitted', 'Under Review', 'Additional Information Required'].includes(bk.status)) {
        await run("UPDATE bookings SET status = 'Cancelled', updated_at = :n WHERE id = :i", { n: now(), i: bk.id }, t);
        await upd('marketplace_loads', l.id, { booking_id: null }, t);
        await ins('marketplace_assignment_history', { load_id: l.id, award_id: null, event: 'Booking cancelled', amount: null, reason: `Load cancelled: ${S(reason)}`.slice(0, 255), user_id: user.id, detail: { booking: bk.number } }, t);
      }
    }
    await audit(user, 'load.cancel', 'load', l.id, { reason }, t); return Hub.loadRow(l.id, t);
  });
};
Hub.duplicate = async (user, id) => {
  const a = await Hub.actor(user); needWrite(a); needStaffOrShipper(a); const l = await getLoadRow(id); await ownLoad(a, l);
  return tx(async (t) => {
    const full = await Hub.loadDetail(id, a, t, true); const number = await nextNumber('LD', 'marketplace_loads', 40230, t);
    const nid = await ins('marketplace_loads', { number, customer_id: l.customer_id, title: `${l.title || l.cargo} (copy)`, load_type: l.load_type, priority: l.priority, transport_mode: l.transport_mode, cargo_category: l.cargo_category, cargo: l.cargo, origin: l.origin, destination: l.destination, weight_t: l.weight_t, budget: l.budget, vehicle_type: l.vehicle_type, packaging: l.packaging, volume_m3: l.volume_m3, special_instructions: l.special_instructions, status: 'Draft', created_by: user.id, version: 1 }, t);
    for (const [kind, ad] of Object.entries(full.addresses)) { const { id: _i, load_id: _l, created_at, updated_at, ...rest } = ad; await ins('marketplace_load_addresses', { ...rest, load_id: nid, kind, on_date: null }, t); }
    for (const it of full.items) { const { id: _i, load_id: _l, created_at, updated_at, ...rest } = it; await ins('marketplace_load_items', { ...rest, load_id: nid }, t); }
    if (full.requirements) { const { id: _i, load_id: _l, created_at, updated_at, ...rest } = full.requirements; await ins('marketplace_load_requirements', { ...rest, load_id: nid }, t); }
    await ins('marketplace_status_history', { entity: 'load', entity_id: nid, from_status: null, to_status: 'Draft', note: `Duplicated from ${l.number}`, user_id: user.id }, t);
    await audit(user, 'load.duplicate', 'load', nid, { from: l.number }, t); return Hub.loadRow(nid, t);
  });
};

// ───────────────────────────────────────────────────────── load detail & lists
Hub.loadDetail = async (id, a, t = null, raw = false) => {
  const l = await getLoadRow(id, t);
  if (a && a.kind === 'shipper') await ownLoad(a, l);
  const [adr, items, req, docs, cust] = await Promise.all([
    q('SELECT * FROM marketplace_load_addresses WHERE load_id = :i', { i: id }, t), q('SELECT * FROM marketplace_load_items WHERE load_id = :i ORDER BY id', { i: id }, t),
    one('SELECT * FROM marketplace_load_requirements WHERE load_id = :i', { i: id }, t), q('SELECT id, doc_type, original_name, mime, size, created_at FROM marketplace_load_documents WHERE load_id = :i ORDER BY id', { i: id }, t),
    one('SELECT id, code, name, phone, city, status, kyc_status FROM customers WHERE id = :i', { i: l.customer_id }, t),
  ]);
  const addresses = {}; adr.forEach((x) => { addresses[x.kind] = x; });
  const requirements = req ? { ...req, eligible_categories: J(req.eligible_categories, []), service_areas: J(req.service_areas, []), required_docs: J(req.required_docs, []) } : null;
  const out = { load: l, customer: cust, addresses, items, requirements, documents: docs };
  if (raw) return out;
  if (a && a.kind === 'transporter') {
    if (requirements) { if (!requirements.show_price) requirements.target_price = null; }
    if (requirements && requirements.visibility === 'Private') fail('Load not found.', 404);
    const why = await eligibleReason(a.transporter_id, out, t); out.eligibility = { eligible: why === null, reason: why };
    if (!OPEN_L.includes(l.status) && !(await one('SELECT id FROM marketplace_bids WHERE load_id = :l AND transporter_id = :t', { l: id, t: a.transporter_id }, t))) fail('Load not found.', 404);
    const fav = await one('SELECT id FROM marketplace_favourites WHERE load_id = :l AND transporter_id = :t', { l: id, t: a.transporter_id }, t); out.favourite = !!fav;
    out.my_bid = await one('SELECT * FROM marketplace_bids WHERE load_id = :l AND transporter_id = :t', { l: id, t: a.transporter_id }, t);
    delete out.customer;
  }
  out.bid_count = Number((await one(`SELECT COUNT(*) AS c FROM marketplace_bids WHERE load_id = :i AND status IN (${LIVE_BID.concat(['Awarded', 'Not Selected']).map((s) => `'${s}'`).join(',')})`, { i: id }, t)).c);
  if (!a || a.kind !== 'transporter') { out.status_history = await q('SELECT * FROM marketplace_status_history WHERE entity = :e AND entity_id = :i ORDER BY id', { e: 'load', i: id }, t); out.operational = await Hub.operational(id, t); out.active_award = await one(`SELECT * FROM marketplace_awards WHERE load_id = :i AND active_flag = 1`, { i: id }, t); }
  return out;
};

const SORTS = { id: 'l.id', number: 'l.number', title: 'l.title', closes_at: 'l.closes_at', pickup_date: 'l.pickup_date', weight_t: 'l.weight_t', budget: 'l.budget', status: 'l.status', bids: 'bid_count', created_at: 'l.created_at' };
Hub.listLoads = async (user, qs = {}, { available = false } = {}) => {
  await Hub.refresh();
  const a = await Hub.actor(user); const w = ['1=1']; const r = {};
  const page = Math.max(1, parseInt(qs.page, 10) || 1); const size = Math.min(100, Math.max(1, parseInt(qs.size, 10) || 15));
  if (a.kind === 'shipper') { w.push('l.customer_id = :own'); r.own = a.customer_id; }
  if (a.kind === 'transporter' || available) { w.push("l.status IN ('Open for Bidding','Open')"); w.push('(l.closes_at IS NULL OR l.closes_at > :now)'); w.push("(l.expiry_date IS NULL OR l.expiry_date > :now)"); r.now = now(); w.push("(rq.visibility IS NULL OR rq.visibility = 'Public' OR :isstaff = 1)"); r.isstaff = a.kind === 'transporter' ? 0 : 1; if (a.kind === 'transporter') w.push("(rq.visibility IS NULL OR rq.visibility <> 'Private')"); }
  if (qs.q) { w.push('(lower(l.number) LIKE :q OR lower(l.title) LIKE :q OR lower(l.cargo) LIKE :q OR lower(c.name) LIKE :q OR lower(l.origin) LIKE :q OR lower(l.destination) LIKE :q)'); r.q = `%${S(qs.q).toLowerCase()}%`; }
  const eq = (f, col) => { if (qs[f]) { w.push(`${col} = :${f}`); r[f] = qs[f]; } };
  if (!available && a.kind !== 'transporter') eq('status', 'l.status'); eq('cargo_category', 'l.cargo_category'); eq('transport_mode', 'l.transport_mode'); eq('vehicle_type', 'l.vehicle_type');
  if (qs.customer_id) { w.push('l.customer_id = :cid'); r.cid = qs.customer_id; }
  if (qs.shipper) { w.push('lower(c.name) LIKE :shp'); r.shp = `%${S(qs.shipper).toLowerCase()}%`; }
  if (qs.origin) { w.push('lower(l.origin) LIKE :org'); r.org = `%${S(qs.origin).toLowerCase()}%`; }
  if (qs.destination) { w.push('lower(l.destination) LIKE :dst'); r.dst = `%${S(qs.destination).toLowerCase()}%`; }
  if (qs.weight_min) { w.push('l.weight_t >= :wmin'); r.wmin = Number(qs.weight_min); } if (qs.weight_max) { w.push('l.weight_t <= :wmax'); r.wmax = Number(qs.weight_max); }
  if (qs.price_min) { w.push('l.budget >= :pmin'); r.pmin = Number(qs.price_min); } if (qs.price_max) { w.push('l.budget <= :pmax'); r.pmax = Number(qs.price_max); }
  if (qs.pickup_from) { w.push('l.pickup_date >= :pf'); r.pf = qs.pickup_from; } if (qs.pickup_to) { w.push('l.pickup_date <= :pt'); r.pt = qs.pickup_to; }
  if (qs.delivery_from) { w.push('l.delivery_date >= :df'); r.df = qs.delivery_from; } if (qs.delivery_to) { w.push('l.delivery_date <= :dt'); r.dt = qs.delivery_to; }
  if (qs.deadline_from) { w.push('l.closes_at >= :cf'); r.cf = new Date(qs.deadline_from); } if (qs.deadline_to) { const d = new Date(qs.deadline_to); d.setHours(23, 59, 59); w.push('l.closes_at <= :ct'); r.ct = d; }
  if (qs.date_from) { w.push('l.created_at >= :crf'); r.crf = new Date(qs.date_from); } if (qs.date_to) { const d = new Date(qs.date_to); d.setHours(23, 59, 59); w.push('l.created_at <= :crt'); r.crt = d; }
  if (qs.transporter_id) { w.push('EXISTS (SELECT 1 FROM marketplace_bids b WHERE b.load_id = l.id AND b.transporter_id = :tid)'); r.tid = qs.transporter_id; }
  if (qs.award_status) { w.push('EXISTS (SELECT 1 FROM marketplace_awards aw WHERE aw.load_id = l.id AND aw.status = :as)'); r.as = qs.award_status; }
  if (qs.with_bids === '1') w.push(`EXISTS (SELECT 1 FROM marketplace_bids b WHERE b.load_id = l.id AND b.status IN ('Submitted','Under Review','Shortlisted','Counteroffer Received','Accepted','Negotiating'))`);
  const from = 'FROM marketplace_loads l LEFT JOIN customers c ON c.id = l.customer_id LEFT JOIN marketplace_load_requirements rq ON rq.load_id = l.id';
  const where = w.join(' AND '); const total = Number((await one(`SELECT COUNT(*) AS c ${from} WHERE ${where}`, r)).c);
  const sort = SORTS[qs.sort] || 'l.id'; const dir = qs.dir === 'asc' ? 'ASC' : 'DESC';
  const rows = await q(`SELECT l.id, l.number, l.title, l.cargo, l.cargo_category, l.transport_mode, l.origin, l.destination, l.weight_t, l.vehicle_type, l.pickup_date, l.delivery_date, l.budget, l.closes_at, l.status, l.customer_id, l.priority,
      c.name AS shipper, rq.capacity_t, rq.currency, rq.pricing_type, rq.show_price, rq.target_price,
      (SELECT COUNT(*) FROM marketplace_bids b WHERE b.load_id = l.id AND b.status IN ('Submitted','Under Review','Shortlisted','Counteroffer Received','Accepted','Awarded','Not Selected','Negotiating')) AS bid_count
      ${from} WHERE ${where} ORDER BY ${sort} ${dir}, l.id DESC LIMIT ${size} OFFSET ${(page - 1) * size}`, r);
  let favs = new Set(); let mine = {};
  if (a.kind === 'transporter' && rows.length) {
    (await q('SELECT load_id FROM marketplace_favourites WHERE transporter_id = :t', { t: a.transporter_id })).forEach((f) => favs.add(String(f.load_id)));
    (await q('SELECT load_id, status, number FROM marketplace_bids WHERE transporter_id = :t', { t: a.transporter_id })).forEach((b) => { mine[String(b.load_id)] = b; });
  }
  const data = [];
  for (const x of rows) {
    const o = { ...x, budget_disclosed: x.show_price === undefined || x.show_price === null ? true : !!x.show_price };
    if (a.kind === 'transporter') { if (!o.budget_disclosed) { o.budget = null; o.target_price = null; } o.favourite = favs.has(String(x.id)); o.my_bid = mine[String(x.id)] || null; delete o.shipper; delete o.customer_id; o.bid_count = undefined; }
    data.push(o);
  }
  return { rows: data, total, page, size, pages: Math.max(1, Math.ceil(total / size)) };
};

// ───────────────────────────────────────────────────────── transporter eligibility
function routeOk(areas, addresses) {
  if (!areas || !areas.length) return true;
  const hay = ['pickup', 'delivery'].flatMap((k2) => { const x = (addresses || {})[k2] || {}; return [x.city, x.state, x.country]; }).filter(Boolean).map((s) => String(s).toLowerCase());
  return areas.some((ar) => { const s = String(ar).toLowerCase(); return hay.some((h) => h.includes(s) || s.includes(h)); });
}
const capNum = (v) => { const str = String(v || ''); const m = /([\d.]+)/.exec(str); if (!m) return null; const n = Number(m[1]); return /\bkg\b/i.test(str) ? n / 1000 : n; };
/** returns null when eligible, otherwise the reason */
async function eligibleReason(transporterId, full, t = null, bidData = null) {
  const tr = await one('SELECT t.*, p.service_areas, p.transport_categories, p.vehicle_types FROM transporters t LEFT JOIN transporter_profiles p ON p.transporter_id = t.id WHERE t.id = :i AND t.deleted_at IS NULL', { i: transporterId }, t);
  if (!tr) return 'Transporter not found.';
  if (tr.status !== 'Active') return `Transporter ${tr.name} is ${tr.status} and cannot bid.`;
  if (tr.kyc_status !== 'Approved') return `Transporter KYC is ${tr.kyc_status}; it must be Approved before bidding.`;
  const R = full.requirements || {};
  if (!routeOk(J(tr.service_areas, []), full.addresses)) return 'The route is outside this transporter\'s service areas.';
  if ((R.service_areas || []).length && !routeOk(J(tr.service_areas, []).length ? J(tr.service_areas, []) : R.service_areas, full.addresses) ) return 'Route not served.';
  if ((R.eligible_categories || []).length) {
    const cats = (J(tr.transport_categories, []) || []).map((c) => String(c).toLowerCase());
    if (!R.eligible_categories.some((c) => cats.includes(String(c).toLowerCase()))) return `This load requires one of the transport categories: ${R.eligible_categories.join(', ')}.`;
  }
  if (R.min_rating && Number(tr.rating || 0) < Number(R.min_rating)) return `Minimum transporter rating of ${R.min_rating} is required (yours: ${tr.rating || 'not rated'}).`;
  const fleet = await one("SELECT COUNT(*) AS c, MAX(CASE WHEN status IN ('Available','Active','On Trip','Assigned') THEN 1 ELSE 0 END) AS ok FROM vehicles WHERE transporter_id = :i AND deleted_at IS NULL", { i: transporterId }, t);
  if (Number(fleet.c) === 0) return 'The transporter has no registered vehicles in its fleet.';
  if (bidData) {
    const need = Number(R.capacity_t || full.load.weight_t || 0); const cap = Number(bidData.vehicle_capacity);
    if (need && !(cap >= need)) return `Vehicle capacity ${cap || 0}t does not satisfy the cargo requirement of ${need}t.`;
    if (R.vehicle_type && bidData.vehicle_type && String(R.vehicle_type).toLowerCase() !== String(bidData.vehicle_type).toLowerCase() && !(await vehicleCompatible(R.vehicle_type, bidData.vehicle_type))) return `Required vehicle type is ${R.vehicle_type}.`;
    const items = full.items || []; const special = items.some((i) => i.hazardous);
    if (bidData.vehicle_id) {
      const v = await one('SELECT * FROM vehicles WHERE id = :i AND deleted_at IS NULL', { i: bidData.vehicle_id }, t);
      if (!v) return 'Selected vehicle was not found.';
      if (String(v.transporter_id) !== String(transporterId)) return 'The selected vehicle does not belong to this transporter.';
      if (['Maintenance', 'Inactive', 'Suspended', 'Blocked'].includes(v.status)) return `The selected vehicle is ${v.status}.`;
      if (v.verification_status && v.verification_status !== 'Verified' && v.verification_status !== 'Approved' && v.verification_status !== 'Not Submitted' && v.verification_status !== 'Pending' ) { /* only block explicit rejections below */ }
      if (['Rejected', 'Expired'].includes(v.verification_status)) return `The selected vehicle verification is ${v.verification_status}.`;
      if (v.insurance_expiry && new Date(v.insurance_expiry) < now()) return 'The selected vehicle insurance has expired.';
      if (special && !Number(v.fuel_approved) && /tank|fuel|hazard/i.test(`${R.vehicle_type}`) && !v.fuel_approved) return 'The selected vehicle is not approved for hazardous / fuel cargo.';
      const vc = capNum(v.capacity); if (vc && cap > vc) return `The selected vehicle capacity is ${vc}t; the bid states ${cap}t.`;
    }
  }
  return null;
}
async function vehicleCompatible(required, offered) { const a = String(required).toLowerCase(); const b = String(offered).toLowerCase(); return a.includes(b) || b.includes(a); }

// ───────────────────────────────────────────────────────── bids
function bidTotals(d) {
  const freight = Number(d.freight_amount ?? d.amount); (Number.isFinite(freight) && freight > 0) || fail('Proposed freight amount must be greater than 0.');
  const extra = Number(d.additional_charges || 0); (Number.isFinite(extra) && extra >= 0) || fail('Additional charges must be a non-negative number.');
  let tax = d.tax_amount !== undefined && d.tax_amount !== '' && d.tax_amount !== null ? Number(d.tax_amount) : (d.tax_rate ? (freight + extra) * Number(d.tax_rate) / 100 : 0);
  (Number.isFinite(tax) && tax >= 0) || fail('Tax amount must be a non-negative number.');
  return { freight: money(freight), extra: money(extra), tax: money(tax), total: money(freight + extra + tax) };
}
async function validateBid(d, full, trId, t) {
  const R = full.requirements || {}; const l = full.load;
  const tot = bidTotals(d);
  const cur = S(d.currency) || R.currency || 'XAF'; cur === (R.currency || cur) || fail(`Bids must be quoted in ${R.currency}.`);
  if (R.min_bid && tot.total < Number(R.min_bid)) fail(`Minimum bid requirement is ${R.min_bid} ${R.currency}.`);
  if (R.pricing_type === 'Fixed Price' && R.target_price && Math.abs(tot.freight - Number(R.target_price)) > 0.005) fail(`This is a fixed price load; the freight amount must be ${R.target_price} ${R.currency}.`);
  const pd = day(d.pickup_date); const dd = day(d.delivery_date);
  pd || fail('Proposed pickup date is required.'); dd || fail('Estimated delivery date is required.');
  dd >= pd || fail('Delivery date cannot be before the pickup date.');
  if (l.pickup_date && pd > day(new Date(new Date(l.pickup_date).getTime() + 5 * 86400000))) fail('Proposed pickup is more than 5 days after the required pickup date.');
  const vt = S(d.vehicle_type); vt || fail('Vehicle type is required.');
  const cap = Number(d.vehicle_capacity); (Number.isFinite(cap) && cap > 0) || fail('Vehicle capacity (tonnes) is required.');
  const vd = d.validity_days ? Number(d.validity_days) : null; if (vd !== null) (Number.isInteger(vd) && vd >= 1 && vd <= 90) || fail('Quotation validity must be 1 to 90 days.');
  const why = await eligibleReason(trId, full, t, { vehicle_type: vt, vehicle_capacity: cap, vehicle_id: d.vehicle_id || null }); if (why) fail(why, 422);
  return { ...tot, currency: cur, pd, dd, vt, cap, vd };
}
const bidCols = (d, v, u) => ({
  currency: v.currency, freight_amount: v.freight, tax_amount: v.tax, additional_charges: v.extra, total_amount: v.total, amount: v.total, vehicle_type: v.vt, vehicle_capacity: v.cap, vehicle_id: d.vehicle_id || null,
  availability: S(d.availability) || null, pickup_date: v.pd, delivery_date: v.dd, transit_duration: S(d.transit_duration) || null, payment_terms: S(d.payment_terms) || null, special_conditions: S(d.special_conditions) || null,
  remarks: S(d.remarks) || null, note: S(d.remarks).slice(0, 250) || null, eta_days: Math.max(1, Math.round((new Date(v.dd) - new Date(v.pd)) / 86400000) || 1), valid_until: v.vd ? new Date(Date.now() + v.vd * 86400000) : null, submitted_by: u ? u.id : null,
});
async function bidItems(bidId, v, t) {
  await run('DELETE FROM marketplace_bid_items WHERE bid_id = :i', { i: bidId }, t);
  await ins('marketplace_bid_items', { bid_id: bidId, kind: 'freight', label: 'Freight', amount: v.freight }, t);
  if (v.extra) await ins('marketplace_bid_items', { bid_id: bidId, kind: 'charge', label: 'Additional charges', amount: v.extra }, t);
  if (v.tax) await ins('marketplace_bid_items', { bid_id: bidId, kind: 'tax', label: 'Tax', amount: v.tax }, t);
}
async function bidVersion(bid, reason, user, t) {
  const cur = await one('SELECT * FROM marketplace_bids WHERE id = :i', { i: bid }, t);
  await ins('marketplace_bid_versions', { bid_id: bid, version: Number(cur.version || 1), snapshot: cur, reason, changed_by: user ? user.id : null }, t);
}
async function openForBids(l) {
  OPEN_L.includes(l.status) || fail(`Load ${l.number} is ${l.status} and does not accept bids.`, 409);
  (!l.closes_at || new Date(l.closes_at) > now()) || fail(`Bidding on ${l.number} has closed.`, 409);
  (!l.expiry_date || new Date(l.expiry_date) > now()) || fail(`Load ${l.number} has expired.`, 409);
}
Hub.submitBid = async (user, loadId, d) => {
  const a = await Hub.actor(user); needWrite(a); a.kind !== 'shipper' || fail('Shippers cannot bid on loads.', 403);
  const trId = a.kind === 'transporter' ? a.transporter_id : parseInt(d.transporter_id, 10); trId || fail('Select the bidding transporter.');
  return tx(async (t) => {
    const l = await one('SELECT * FROM marketplace_loads WHERE id = :i', { i: loadId }, t); l || fail('Load not found.', 404);
    await openForBids(l);
    const full = await Hub.loadDetail(loadId, null, t, true);
    if (full.requirements && full.requirements.visibility === 'Private' && a.kind === 'transporter') fail('Load not found.', 404);
    const v = await validateBid(d, full, trId, t);
    const prior = await one('SELECT * FROM marketplace_bids WHERE load_id = :l AND transporter_id = :t', { l: loadId, t: trId }, t);
    if (prior) {
      if (['Withdrawn', 'Rejected', 'Expired'].includes(prior.status)) {
        if (prior.status === 'Rejected') fail('Your bid on this load was rejected and cannot be resubmitted.', 409);
        await bidVersion(prior.id, 'Resubmitted after withdrawal', user, t);
        await upd('marketplace_bids', prior.id, { ...bidCols(d, v, user), version: Number(prior.version || 1) + 1, reject_reason: null, status: 'Submitted' }, t);
        await run("INSERT INTO marketplace_status_history (entity, entity_id, from_status, to_status, note, user_id, created_at, updated_at) VALUES ('bid', :i, :f, 'Submitted', 'Resubmitted', :u, :n, :n)", { i: prior.id, f: prior.status, u: user.id, n: now() }, t);
        await bidItems(prior.id, v, t); await audit(user, 'bid.resubmit', 'bid', prior.id, { total: v.total }, t); return Hub.bidRow(prior.id, t);
      }
      fail(`${prior.status === 'Awarded' ? 'This load is already awarded to you.' : 'You already have an active bid on this load. Edit it instead of submitting a duplicate.'}`, 409);
    }
    const number = await nextNumber('BID', 'marketplace_bids', 70300, t);
    const id = await ins('marketplace_bids', { number, load_id: loadId, transporter_id: trId, ...bidCols(d, v, user), status: 'Submitted', version: 1, rounds: 0 }, t);
    await bidItems(id, v, t); await bidVersion(id, 'Original submission', user, t);
    await ins('marketplace_status_history', { entity: 'bid', entity_id: id, from_status: null, to_status: 'Submitted', note: 'Bid submitted', user_id: user.id }, t);
    await audit(user, 'bid.submit', 'bid', id, { total: v.total, load: l.number }, t);
    const tr = await one('SELECT name FROM transporters WHERE id = :i', { i: trId }, t);
    await notifyShipper(l.customer_id, 'New bid submitted', `${tr.name} bid ${v.total} ${v.currency} on ${l.number}.`, { load_id: l.id, bid_id: id });
    await attachBidDocs(id, d.documents, t);
    return Hub.bidRow(id, t);
  });
};
async function attachBidDocs(id, docs, t) { if (Array.isArray(docs) && docs.length) await upd('marketplace_bids', id, { documents: docs }, t); }
Hub.bidRow = async (id, t = null) => { const b = await one('SELECT * FROM marketplace_bids WHERE id = :i', { i: id }, t); b || fail('Bid not found.', 404); return b; };

Hub.editBid = async (user, id, d) => {
  const a = await Hub.actor(user); needWrite(a); const b0 = await Hub.bidRow(id); await ownBid(a, b0); a.kind !== 'shipper' || fail('Shippers cannot edit transporter bids.', 403);
  return tx(async (t) => {
    const b = await Hub.bidRow(id, t); const l = await getLoadRow(b.load_id, t);
    ['Submitted', 'Under Review', 'Shortlisted'].includes(b.status) || fail(`A ${b.status} bid cannot be edited. Use the negotiation to revise terms.`, 409);
    await openForBids(l);
    const full = await Hub.loadDetail(l.id, null, t, true); const merged = { ...b, freight_amount: b.freight_amount, ...d };
    merged.pickup_date = d.pickup_date || b.pickup_date; merged.delivery_date = d.delivery_date || b.delivery_date;
    const v = await validateBid(merged, full, b.transporter_id, t);
    await bidVersion(id, S(d.reason) || 'Bid edited', user, t);
    await upd('marketplace_bids', id, { ...bidCols(merged, v, user), version: Number(b.version || 1) + 1, status: b.status === 'Under Review' || b.status === 'Shortlisted' ? 'Submitted' : b.status }, t);
    if (['Under Review', 'Shortlisted'].includes(b.status)) await run("INSERT INTO marketplace_status_history (entity, entity_id, from_status, to_status, note, user_id, created_at, updated_at) VALUES ('bid', :i, :f, 'Submitted', 'Edited by transporter — back to Submitted', :u, :n, :n)", { i: id, f: b.status, u: user.id, n: now() }, t);
    await bidItems(id, v, t); await audit(user, 'bid.edit', 'bid', id, { total: v.total }, t);
    await notifyShipper(l.customer_id, 'Bid revised', `Bid ${b.number} on ${l.number} was revised to ${v.total} ${v.currency}.`, { load_id: l.id, bid_id: id });
    return Hub.bidRow(id, t);
  });
};
Hub.withdrawBid = async (user, id, reason) => {
  const a = await Hub.actor(user); needWrite(a); const b0 = await Hub.bidRow(id); await ownBid(a, b0);
  return tx(async (t) => {
    const b = await Hub.bidRow(id, t); const l = await getLoadRow(b.load_id, t);
    ['Submitted', 'Under Review', 'Shortlisted', 'Counteroffer Received', 'Negotiating'].includes(b.status) || fail(`A ${b.status} bid cannot be withdrawn.`, 409);
    const aw = await one('SELECT id FROM marketplace_awards WHERE bid_id = :i AND active_flag = 1', { i: id }, t); aw && fail('This bid is part of an active award. Cancel the award first.', 409);
    await upd('marketplace_bids', id, { reject_reason: S(reason) || 'Withdrawn by transporter' }, t); await setStatus('bid', 'marketplace_bids', id, 'Withdrawn', user, S(reason) || 'Withdrawn', t);
    await run("UPDATE marketplace_negotiations SET status = 'Withdrawn', updated_at = :n WHERE bid_id = :i AND status IN ('Open','Counteroffer Sent','Counteroffer Received')", { n: now(), i: id }, t);
    await run("UPDATE marketplace_counteroffers SET status = 'Withdrawn', updated_at = :n WHERE bid_id = :i AND status = 'Pending'", { n: now(), i: id }, t);
    await audit(user, 'bid.withdraw', 'bid', id, { reason }, t);
    await notifyShipper(l.customer_id, 'Bid withdrawn', `Bid ${b.number} on ${l.number} was withdrawn.`, { load_id: l.id });
    return Hub.bidRow(id, t);
  });
};
Hub.favourite = async (user, loadId, on) => {
  const a = await Hub.actor(user); a.kind === 'transporter' || fail('Only transporters can save favourite loads.', 403); await getLoadRow(loadId);
  const ex = await one('SELECT id FROM marketplace_favourites WHERE load_id = :l AND transporter_id = :t', { l: loadId, t: a.transporter_id });
  if (on && !ex) await ins('marketplace_favourites', { load_id: loadId, transporter_id: a.transporter_id }); if (!on && ex) await run('DELETE FROM marketplace_favourites WHERE id = :i', { i: ex.id });
  return { favourite: !!on };
};
Hub.checkEligibility = async (user, loadId, transporterId, bid) => {
  const a = await Hub.actor(user); const trId = a.kind === 'transporter' ? a.transporter_id : transporterId; trId || fail('Select a transporter.');
  const full = await Hub.loadDetail(loadId, null, null, true); const why = await eligibleReason(trId, full, null, bid || null);
  const vehicles = await q("SELECT id, plate, type, capacity, status FROM vehicles WHERE transporter_id = :i AND deleted_at IS NULL ORDER BY plate", { i: trId });
  return { eligible: why === null, reason: why, vehicles };
};
Hub.listBids = async (user, qs = {}) => {
  await Hub.refresh();
  const a = await Hub.actor(user); const w = ['1=1']; const r = {}; const page = Math.max(1, parseInt(qs.page, 10) || 1); const size = Math.min(100, Math.max(1, parseInt(qs.size, 10) || 15));
  if (a.kind === 'transporter') { w.push('b.transporter_id = :own'); r.own = a.transporter_id; } if (a.kind === 'shipper') { w.push('l.customer_id = :cu'); r.cu = a.customer_id; }
  if (qs.load_id) { w.push('b.load_id = :ld'); r.ld = qs.load_id; } if (qs.status) { w.push('b.status = :st'); r.st = qs.status; } if (qs.transporter_id && a.kind !== 'transporter') { w.push('b.transporter_id = :tr'); r.tr = qs.transporter_id; }
  if (qs.q) { w.push('(lower(b.number) LIKE :q OR lower(l.number) LIKE :q OR lower(t.name) LIKE :q)'); r.q = `%${S(qs.q).toLowerCase()}%`; }
  if (qs.date_from) { w.push('b.created_at >= :f'); r.f = new Date(qs.date_from); } if (qs.date_to) { const d = new Date(qs.date_to); d.setHours(23, 59, 59); w.push('b.created_at <= :tt'); r.tt = d; }
  const from = 'FROM marketplace_bids b JOIN marketplace_loads l ON l.id = b.load_id JOIN transporters t ON t.id = b.transporter_id'; const where = w.join(' AND ');
  const total = Number((await one(`SELECT COUNT(*) AS c ${from} WHERE ${where}`, r)).c);
  const sorts = { number: 'b.number', amount: 'b.total_amount', created_at: 'b.created_at', status: 'b.status', pickup_date: 'b.pickup_date' };
  const rows = await q(`SELECT b.id, b.number, b.load_id, l.number AS load_number, l.title AS load_title, b.transporter_id, t.name AS transporter, t.code AS transporter_code, COALESCE(b.total_amount, b.amount) AS total_amount, b.currency, b.vehicle_type, b.pickup_date, b.delivery_date, b.created_at AS submitted_at, b.valid_until, b.status, b.version, b.counter_amount, l.status AS load_status, l.closes_at ${from} WHERE ${where} ORDER BY ${sorts[qs.sort] || 'b.id'} ${qs.dir === 'asc' ? 'ASC' : 'DESC'} LIMIT ${size} OFFSET ${(page - 1) * size}`, r);
  return { rows, total, page, size, pages: Math.max(1, Math.ceil(total / size)) };
};
Hub.bidDetail = async (user, id) => {
  const a = await Hub.actor(user); const b = await Hub.bidRow(id); await ownBid(a, b); const l = await getLoadRow(b.load_id); await ownLoad(a, l);
  const [items, versions, tr, nego, status] = await Promise.all([
    q('SELECT * FROM marketplace_bid_items WHERE bid_id = :i ORDER BY id', { i: id }), q('SELECT id, version, snapshot, reason, created_at FROM marketplace_bid_versions WHERE bid_id = :i ORDER BY id', { i: id }),
    one('SELECT id, code, name, status, kyc_status, rating, city, phone FROM transporters WHERE id = :i', { i: b.transporter_id }), Hub.negotiationFor(id), q("SELECT * FROM marketplace_status_history WHERE entity = 'bid' AND entity_id = :i ORDER BY id", { i: id }),
  ]);
  return { bid: { ...b, documents: J(b.documents, []) }, items, versions: versions.map((v) => ({ ...v, snapshot: J(v.snapshot, {}) })), transporter: tr, load: { id: l.id, number: l.number, title: l.title, status: l.status, closes_at: l.closes_at, currency: undefined }, negotiation: nego, status_history: status };
};

// ───────────────────────────────────────────────────────── comparison (shipper / admin only: competitor bids are confidential)
async function performance(trId, t = null) {
  const [bids, wins, done, avgDelay, tr, contract] = await Promise.all([
    one("SELECT COUNT(*) AS c FROM marketplace_bids WHERE transporter_id = :i", { i: trId }, t), one("SELECT COUNT(*) AS c FROM marketplace_awards WHERE transporter_id = :i AND status IN ('Approved','Confirmed')", { i: trId }, t),
    one("SELECT COUNT(*) AS c FROM dispatches WHERE transporter_id = :i AND status IN ('Completed','Delivered')", { i: trId }, t),
    one("SELECT COUNT(*) AS c, SUM(CASE WHEN s.delivered_at IS NOT NULL AND s.eta IS NOT NULL AND s.delivered_at <= s.eta THEN 1 ELSE 0 END) AS ontime FROM shipments s WHERE s.transporter_id = :i AND s.delivered_at IS NOT NULL AND s.deleted_at IS NULL", { i: trId }, t),
    one('SELECT id, code, name, status, kyc_status, rating, city, phone FROM transporters WHERE id = :i', { i: trId }, t),
    one("SELECT number, status, end_date, payment_terms FROM transporter_contracts WHERE transporter_id = :i AND deleted_at IS NULL ORDER BY (CASE WHEN status = 'Active' THEN 0 ELSE 1 END), id DESC LIMIT 1", { i: trId }, t),
  ]);
  const delivered = Number(avgDelay.c);
  return {
    rating: tr.rating === null || Number(tr.rating) === 0 ? null : Number(tr.rating), total_bids: Number(bids.c), awards_won: Number(wins.c), completed_jobs: Number(done.c), delivered_shipments: delivered,
    on_time_pct: delivered ? Math.round(Number(avgDelay.ontime || 0) * 100 / delivered) : null, win_rate_pct: Number(bids.c) ? Math.round(Number(wins.c) * 100 / Number(bids.c)) : null,
    contract: contract ? { number: contract.number, status: contract.status === 'Active' && contract.end_date && new Date(contract.end_date) < now() ? 'Expired' : contract.status, end_date: contract.end_date, payment_terms: contract.payment_terms } : null,
  };
}
Hub.transporterProfile = async (user, id) => {
  const a = await Hub.actor(user); a.kind !== 'transporter' || fail('Not permitted.', 403);
  const tr = await one('SELECT t.*, p.service_areas, p.transport_categories, p.vehicle_types, p.fleet_size FROM transporters t LEFT JOIN transporter_profiles p ON p.transporter_id = t.id WHERE t.id = :i AND t.deleted_at IS NULL', { i: id }); tr || fail('Transporter not found.', 404);
  const fleet = await q("SELECT id, plate, type, capacity, status FROM vehicles WHERE transporter_id = :i AND deleted_at IS NULL ORDER BY plate", { i: id });
  const drivers = await one("SELECT COUNT(*) AS total, SUM(CASE WHEN licence_expiry IS NOT NULL AND licence_expiry >= :d THEN 1 ELSE 0 END) AS licence_valid FROM drivers WHERE transporter_id = :i AND deleted_at IS NULL", { i: id, d: day(now()) });
  return { transporter: { id: tr.id, code: tr.code, name: tr.name, company_name: tr.company_name, status: tr.status, kyc_status: tr.kyc_status, rating: tr.rating, city: tr.city, country: tr.country, phone: tr.phone, email: tr.email, service_areas: J(tr.service_areas, []), transport_categories: J(tr.transport_categories, []) }, performance: await performance(id), fleet, drivers: { total: Number(drivers.total), licence_valid: Number(drivers.licence_valid || 0) }, award_history: await q('SELECT a.number, l.number AS load_number, a.final_amount, a.currency, a.status, a.awarded_at FROM marketplace_awards a JOIN marketplace_loads l ON l.id = a.load_id WHERE a.transporter_id = :i ORDER BY a.id DESC LIMIT 20', { i: id }) };
};
Hub.compare = async (user, loadId, qs = {}) => {
  const a = await Hub.actor(user); a.kind !== 'transporter' || fail('Transporters cannot view competing bids.', 403);
  await Hub.refresh(); const l = await getLoadRow(loadId); await ownLoad(a, l);
  const full = await Hub.loadDetail(loadId, null, null, true);
  let bids = await q(`SELECT b.* FROM marketplace_bids b WHERE b.load_id = :l AND b.status NOT IN ('Withdrawn','Expired') ORDER BY b.id`, { l: loadId });
  const decisions = await q('SELECT * FROM marketplace_bid_comparisons WHERE load_id = :l ORDER BY id', { l: loadId }); const lastDec = {}; decisions.forEach((d) => { lastDec[d.bid_id] = d; });
  const rows = [];
  for (const b of bids) {
    const tr = await one('SELECT t.id, t.code, t.name, t.rating, t.status, t.kyc_status, p.service_areas FROM transporters t LEFT JOIN transporter_profiles p ON p.transporter_id = t.id WHERE t.id = :i', { i: b.transporter_id });
    const perf = await performance(b.transporter_id); const why = await eligibleReason(b.transporter_id, full, null, { vehicle_type: b.vehicle_type, vehicle_capacity: b.vehicle_capacity, vehicle_id: b.vehicle_id });
    const nego = await Hub.negotiationFor(b.id); const dec = lastDec[b.id];
    rows.push({
      bid_id: b.id, bid_number: b.number, status: b.status, transporter_id: tr.id, transporter_code: tr.code, transporter: tr.name, freight_amount: Number(b.freight_amount ?? b.amount), tax_amount: Number(b.tax_amount || 0), additional_charges: Number(b.additional_charges || 0),
      total_amount: Number(b.total_amount ?? b.amount), final_amount: nego && nego.agreed_amount ? Number(nego.agreed_amount) : null, currency: b.currency || 'XAF', vehicle_type: b.vehicle_type, vehicle_capacity: b.vehicle_capacity === null ? null : Number(b.vehicle_capacity), pickup_date: b.pickup_date, delivery_date: b.delivery_date,
      transit_days: b.pickup_date && b.delivery_date ? Math.round((new Date(b.delivery_date) - new Date(b.pickup_date)) / 86400000) : b.eta_days, transit_duration: b.transit_duration, rating: perf.rating, performance: perf, kyc_status: tr.kyc_status, transporter_status: tr.status,
      contract_status: perf.contract ? perf.contract.status : 'No contract', route_eligible: routeOk(J(tr.service_areas, []), full.addresses), eligible: why === null, eligibility_note: why, payment_terms: b.payment_terms, valid_until: b.valid_until, expired: !!(b.valid_until && new Date(b.valid_until) < now()),
      shortlisted: b.status === 'Shortlisted' || (dec && dec.decision === 'Shortlisted'), preferred: !!(dec && (dec.preferred === true || dec.preferred === 1) && b.status !== 'Rejected'), reject_reason: b.reject_reason, negotiation_status: nego ? nego.status : null, version: b.version,
    });
  }
  let out = rows;
  if (qs.vehicle_type) out = out.filter((x) => String(x.vehicle_type || '').toLowerCase() === String(qs.vehicle_type).toLowerCase());
  const key = { price: (x) => x.total_amount, delivery: (x) => (x.transit_days === null || x.transit_days === undefined ? 1e9 : x.transit_days), rating: (x) => -(x.rating || 0) }[qs.sort || 'price'] || ((x) => x.total_amount);
  out = out.slice().sort((x, y) => key(x) - key(y));
  const valid = rows.filter((x) => x.eligible && !x.expired && !['Rejected', 'Not Selected'].includes(x.status));
  const amounts = valid.map((x) => x.total_amount);
  return { load: { id: l.id, number: l.number, title: l.title, status: l.status, closes_at: l.closes_at, currency: (full.requirements || {}).currency, target_price: (full.requirements || {}).target_price, vehicle_type: l.vehicle_type }, bids: out, summary: { total: rows.length, valid: valid.length, lowest: amounts.length ? Math.min(...amounts) : null, highest: amounts.length ? Math.max(...amounts) : null, average: amounts.length ? money(amounts.reduce((s, x) => s + x, 0) / amounts.length) : null }, note: 'The lowest bid is not awarded automatically; eligibility, rating, route, capacity and delivery commitments must be weighed.' };
};
async function logDecision(loadId, bidId, decision, reason, user, t, preferred = false) {
  const full = await Hub.bidRow(bidId, t);
  await ins('marketplace_bid_comparisons', { load_id: loadId, bid_id: bidId, decision, preferred, reason: reason || null, decided_by: user.id, snapshot: { total_amount: full.total_amount, currency: full.currency, status: full.status, vehicle_type: full.vehicle_type, delivery_date: full.delivery_date } }, t);
}
Hub.shortlist = async (user, loadId, bidIds, on = true) => {
  const a = await Hub.actor(user); needWrite(a); needStaffOrShipper(a); const l = await getLoadRow(loadId); await ownLoad(a, l);
  Array.isArray(bidIds) && bidIds.length || fail('Select at least one bid to shortlist.');
  ['Open for Bidding', 'Open', 'Bidding Closed', 'Under Evaluation', 'Under Negotiation'].includes(l.status) || fail(`Bids cannot be shortlisted while the load is ${l.status}.`, 409);
  return tx(async (t) => {
    for (const id of bidIds) {
      const b = await Hub.bidRow(id, t); String(b.load_id) === String(loadId) || fail('A selected bid does not belong to this load.');
      if (on) { ['Submitted', 'Under Review', 'Counteroffer Received'].includes(b.status) || (b.status === 'Shortlisted') || fail(`Bid ${b.number} is ${b.status} and cannot be shortlisted.`, 409); if (b.status !== 'Shortlisted') await setStatus('bid', 'marketplace_bids', b.id, 'Shortlisted', user, 'Shortlisted', t); await logDecision(loadId, b.id, 'Shortlisted', null, user, t); await notifyTransporter(b.transporter_id, 'Bid shortlisted', `Your bid ${b.number} on ${l.number} was shortlisted.`, t); }
      else { b.status === 'Shortlisted' || fail(`Bid ${b.number} is not shortlisted.`, 409); await setStatus('bid', 'marketplace_bids', b.id, 'Under Review', user, 'Removed from shortlist', t); await logDecision(loadId, b.id, 'Reviewed', 'Removed from shortlist', user, t); }
    }
    if (OPEN_L.includes(l.status) || l.status === 'Bidding Closed') { if (!OPEN_L.includes(l.status)) await setStatus('load', 'marketplace_loads', loadId, 'Under Evaluation', user, 'Bids under evaluation', t); }
    await audit(user, on ? 'bids.shortlist' : 'bids.unshortlist', 'load', loadId, { bidIds }, t); return { shortlisted: bidIds.length };
  });
};
Hub.markReviewed = async (user, loadId) => { // moves a closed load into evaluation
  const a = await Hub.actor(user); needWrite(a); const l = await getLoadRow(loadId); await ownLoad(a, l);
  return tx(async (t) => { await setStatus('load', 'marketplace_loads', loadId, 'Under Evaluation', user, 'Evaluation started', t); const bs = await q("SELECT id FROM marketplace_bids WHERE load_id = :l AND status = 'Submitted'", { l: loadId }, t); for (const b of bs) await setStatus('bid', 'marketplace_bids', b.id, 'Under Review', user, 'Evaluation started', t); return Hub.loadRow(loadId, t); });
};
Hub.rejectBid = async (user, id, reason) => {
  const a = await Hub.actor(user); needWrite(a); needStaffOrShipper(a); S(reason) || fail('A rejection reason is required.');
  return tx(async (t) => {
    const b = await Hub.bidRow(id, t); const l = await getLoadRow(b.load_id, t); await ownLoad(a, l);
    (BID_T[b.status] || []).includes('Rejected') || fail(`A ${b.status} bid cannot be rejected.`, 409);
    const aw = await one('SELECT id FROM marketplace_awards WHERE bid_id = :i AND active_flag = 1', { i: id }, t); aw && fail('This bid is part of an active award.', 409);
    await upd('marketplace_bids', id, { reject_reason: S(reason) }, t); await setStatus('bid', 'marketplace_bids', id, 'Rejected', user, S(reason), t); await logDecision(l.id, id, 'Rejected', S(reason), user, t);
    await run("UPDATE marketplace_negotiations SET status = 'Rejected', updated_at = :n WHERE bid_id = :i AND status IN ('Open','Counteroffer Sent','Counteroffer Received')", { n: now(), i: id }, t);
    await run("UPDATE marketplace_counteroffers SET status = 'Rejected', updated_at = :n WHERE bid_id = :i AND status = 'Pending'", { n: now(), i: id }, t);
    await notifyTransporter(b.transporter_id, 'Bid rejected', `Your bid ${b.number} on ${l.number} was rejected: ${S(reason)}.`, t, lk(l)); await audit(user, 'bid.reject', 'bid', id, { reason }, t);
    return Hub.bidRow(id, t);
  });
};
Hub.selectPreferred = async (user, loadId, bidId) => {
  const a = await Hub.actor(user); needWrite(a); needStaffOrShipper(a); const l = await getLoadRow(loadId); await ownLoad(a, l);
  return tx(async (t) => {
    const b = await Hub.bidRow(bidId, t); String(b.load_id) === String(loadId) || fail('That bid does not belong to this load.'); LIVE_BID.includes(b.status) || fail(`Bid ${b.number} is ${b.status}.`, 409);
    await run('UPDATE marketplace_bid_comparisons SET preferred = :f, updated_at = :n WHERE load_id = :l', { f: false, n: now(), l: loadId }, t);
    if (!['Shortlisted', 'Accepted'].includes(b.status)) await setStatus('bid', 'marketplace_bids', b.id, 'Shortlisted', user, 'Selected as preferred bid', t);
    await logDecision(loadId, bidId, 'Preferred', 'Preferred bid', user, t, true); await audit(user, 'bid.preferred', 'bid', bidId, null, t); return Hub.bidRow(bidId, t);
  });
};

// ───────────────────────────────────────────────────────── negotiation
Hub.negotiationFor = async (bidId, t = null) => {
  const n = await one('SELECT * FROM marketplace_negotiations WHERE bid_id = :i', { i: bidId }, t); if (!n) return null;
  const offers = await q('SELECT * FROM marketplace_counteroffers WHERE negotiation_id = :i ORDER BY seq', { i: n.id }, t);
  return { ...n, agreed_terms: J(n.agreed_terms, null), offers: offers.map((o) => ({ ...o, documents: J(o.documents, []) })) };
};
Hub.listNegotiations = async (user, qs = {}) => {
  await Hub.refresh(); const a = await Hub.actor(user); const w = ['1=1']; const r = {}; const page = Math.max(1, parseInt(qs.page, 10) || 1); const size = Math.min(100, Math.max(1, parseInt(qs.size, 10) || 15));
  if (a.kind === 'transporter') { w.push('n.transporter_id = :tr'); r.tr = a.transporter_id; } if (a.kind === 'shipper') { w.push('l.customer_id = :cu'); r.cu = a.customer_id; }
  if (qs.status) { w.push('n.status = :st'); r.st = qs.status; } if (qs.load_id) { w.push('n.load_id = :ld'); r.ld = qs.load_id; } if (qs.q) { w.push('(lower(n.number) LIKE :q OR lower(l.number) LIKE :q OR lower(b.number) LIKE :q OR lower(t.name) LIKE :q)'); r.q = `%${S(qs.q).toLowerCase()}%`; }
  const from = 'FROM marketplace_negotiations n JOIN marketplace_loads l ON l.id = n.load_id JOIN marketplace_bids b ON b.id = n.bid_id JOIN transporters t ON t.id = n.transporter_id'; const where = w.join(' AND ');
  const total = Number((await one(`SELECT COUNT(*) AS c ${from} WHERE ${where}`, r)).c);
  const rows = await q(`SELECT n.id, n.number, n.status, n.load_id, l.number AS load_number, n.bid_id, b.number AS bid_number, n.transporter_id, t.name AS transporter, n.original_amount, n.current_amount, n.agreed_amount, n.currency, n.expires_at, n.updated_at,
    (SELECT COUNT(*) FROM marketplace_counteroffers c WHERE c.negotiation_id = n.id) AS rounds, l.status AS load_status ${from} WHERE ${where} ORDER BY n.updated_at DESC, n.id DESC LIMIT ${size} OFFSET ${(page - 1) * size}`, r);
  return { rows, total, page, size, pages: Math.max(1, Math.ceil(total / size)) };
};
async function negoGuard(l) {
  ['Open for Bidding', 'Open', 'Bidding Closed', 'Under Evaluation', 'Under Negotiation'].includes(l.status) || fail(`Negotiation is not possible while load ${l.number} is ${l.status}.`, 409);
}
function offerFields(d, bid) {
  const amount = Number(d.amount); (Number.isFinite(amount) && amount > 0) || fail('Counteroffer amount must be greater than 0.');
  const extra = Number(d.additional_charges || 0); (Number.isFinite(extra) && extra >= 0) || fail('Additional charges must be non-negative.');
  const pd = d.pickup_date ? day(d.pickup_date) : null; const dd = d.delivery_date ? day(d.delivery_date) : null; if (d.pickup_date && !pd) fail('Invalid pickup date.'); if (d.delivery_date && !dd) fail('Invalid delivery date.');
  if (pd && dd && dd < pd) fail('Revised delivery date cannot be before the pickup date.');
  return { amount: money(amount), currency: bid.currency || 'XAF', pickup_date: pd, delivery_date: dd, payment_terms: S(d.payment_terms) || null, additional_charges: money(extra), remarks: S(d.remarks).slice(0, 500) || null, documents: Array.isArray(d.documents) ? d.documents : [] };
}
/** Shipper (or staff on its behalf) opens / continues a negotiation; the transporter answers with its own counteroffer. */
Hub.counteroffer = async (user, bidId, d) => {
  const a = await Hub.actor(user); needWrite(a); const b0 = await Hub.bidRow(bidId); await ownBid(a, b0); const party = a.kind === 'transporter' ? 'transporter' : (d.as_party === 'transporter' && a.kind === 'staff' ? 'transporter' : 'shipper');
  return tx(async (t) => {
    const b = await Hub.bidRow(bidId, t); const l = await getLoadRow(b.load_id, t); if (party === 'shipper') await ownLoad(a, l); await negoGuard(l);
    ['Submitted', 'Under Review', 'Shortlisted', 'Counteroffer Received', 'Negotiating'].includes(b.status) || fail(`Bid ${b.number} is ${b.status} and cannot be negotiated.`, 409);
    (!b.valid_until || new Date(b.valid_until) > now()) || fail('The quotation validity has expired.', 409);
    if (await one("SELECT id FROM marketplace_awards WHERE load_id = :l AND active_flag = 1", { l: l.id }, t)) fail('An award is already pending/active for this load.', 409);
    const f = offerFields(d, b); let n = await one('SELECT * FROM marketplace_negotiations WHERE bid_id = :i', { i: bidId }, t);
    const original = Number(b.total_amount ?? b.amount);
    if (!n) {
      party === 'shipper' || fail('The shipper must open the negotiation with a counteroffer.', 409);
      const number = await nextNumber('NEG', 'marketplace_negotiations', 5000, t);
      const nid = await ins('marketplace_negotiations', { number, load_id: l.id, bid_id: b.id, shipper_id: l.customer_id, transporter_id: b.transporter_id, status: 'Open', original_amount: original, current_amount: original, currency: b.currency || 'XAF', expires_at: new Date(Date.now() + 72 * 3600000) }, t);
      n = await one('SELECT * FROM marketplace_negotiations WHERE id = :i', { i: nid }, t);
    }
    ['Open', 'Counteroffer Sent', 'Counteroffer Received'].includes(n.status) || fail(`This negotiation is ${n.status}.`, 409);
    const last = await one("SELECT * FROM marketplace_counteroffers WHERE negotiation_id = :n ORDER BY seq DESC LIMIT 1", { n: n.id }, t);
    if (last && last.status === 'Pending') {
      last.by_party !== party || fail('Your previous offer is still awaiting a response. Withdraw it before sending a new one.', 409);
      await run("UPDATE marketplace_counteroffers SET status = 'Superseded', responded_at = :n2, updated_at = :n2 WHERE id = :i", { n2: now(), i: last.id }, t);
    }
    const seq = last ? Number(last.seq) + 1 : 1; seq <= MAX_ROUNDS || fail(`The maximum of ${MAX_ROUNDS} negotiation rounds has been reached.`, 409);
    if (party === 'shipper') f.amount <= (last && last.by_party === 'transporter' ? Number(last.amount) : original) || fail('A shipper counteroffer cannot exceed the transporter\'s current offer.');
    else {
      // the transporter's revised offer must sit between the shipper's latest counteroffer and the original quotation
      const shipperLast = await one("SELECT amount FROM marketplace_counteroffers WHERE negotiation_id = :n AND by_party = 'shipper' ORDER BY seq DESC LIMIT 1", { n: n.id }, t);
      (shipperLast && f.amount >= Number(shipperLast.amount) && f.amount <= original) || fail('A revised offer must lie between the shipper\'s counteroffer and your original quotation.');
    }
    await ins('marketplace_counteroffers', { negotiation_id: n.id, bid_id: b.id, seq, by_party: party, submitted_by: user.id, ...f, status: 'Pending' }, t);
    const ns = party === 'shipper' ? 'Counteroffer Sent' : 'Counteroffer Received';
    await upd('marketplace_negotiations', n.id, { status: ns, current_amount: f.amount, expires_at: new Date(Date.now() + 72 * 3600000) }, t);
    await ins('marketplace_status_history', { entity: 'negotiation', entity_id: n.id, from_status: n.status, to_status: ns, note: `Round ${seq} by ${party}: ${f.amount}`, user_id: user.id }, t);
    if (party === 'shipper') { await setStatus('bid', 'marketplace_bids', b.id, 'Counteroffer Received', user, `Counteroffer ${f.amount}`, t); await upd('marketplace_bids', b.id, { counter_amount: f.amount, rounds: seq }, t); if (['Open for Bidding', 'Open', 'Bidding Closed', 'Under Evaluation'].includes(l.status)) await setStatus('load', 'marketplace_loads', l.id, 'Under Negotiation', user, 'Negotiation started', t); await notifyTransporter(b.transporter_id, 'Counteroffer received', `Counteroffer of ${f.amount} ${f.currency} on ${l.number} (bid ${b.number}).`, t); }
    else { await upd('marketplace_bids', b.id, { counter_amount: f.amount, rounds: seq }, t); await notifyShipper(l.customer_id, 'Revised offer received', `Transporter revised bid ${b.number} on ${l.number} to ${f.amount} ${f.currency}.`, { load_id: l.id, bid_id: b.id }); }
    await audit(user, 'negotiation.counter', 'negotiation', n.id, { seq, party, amount: f.amount }, t);
    return Hub.negotiationFor(bidId, t);
  });
};
async function respond(user, offerId, action, d = {}) {
  const a = await Hub.actor(user); needWrite(a);
  return tx(async (t) => {
    const o = await one('SELECT * FROM marketplace_counteroffers WHERE id = :i', { i: offerId }, t); o || fail('Counteroffer not found.', 404);
    const b = await Hub.bidRow(o.bid_id, t); await ownBid(a, b); const l = await getLoadRow(b.load_id, t); const party = a.kind === 'transporter' ? 'transporter' : (d.as_party === 'transporter' && a.kind === 'staff' ? 'transporter' : 'shipper'); if (party === 'shipper') await ownLoad(a, l);
    const n = await one('SELECT * FROM marketplace_negotiations WHERE id = :i', { i: o.negotiation_id }, t);
    o.status === 'Pending' || fail(`This counteroffer is already ${o.status}.`, 409);
    ['Open', 'Counteroffer Sent', 'Counteroffer Received'].includes(n.status) || fail(`This negotiation is ${n.status}.`, 409);
    if (action === 'withdraw') { o.by_party === party || fail('Only the party that made an offer can withdraw it.', 403); }
    else o.by_party !== party || fail('You cannot respond to your own offer.', 403);
    if (action !== 'withdraw') { await negoGuard(l); if (await one("SELECT id FROM marketplace_awards WHERE load_id = :l AND active_flag = 1", { l: l.id }, t)) fail('An award is already active for this load.', 409); }
    const map = { accept: 'Accepted', reject: 'Rejected', withdraw: 'Withdrawn' };
    await run('UPDATE marketplace_counteroffers SET status = :s, responded_by = :u, responded_at = :n, response_note = :r, updated_at = :n WHERE id = :i', { s: map[action], u: user.id, n: now(), r: S(d.remarks).slice(0, 255) || null, i: o.id }, t);
    const other = o.by_party === 'shipper' ? 'transporter' : 'shipper';
    if (action === 'accept') {
      await upd('marketplace_negotiations', n.id, { status: 'Accepted', agreed_amount: o.amount, current_amount: o.amount, agreed_terms: { pickup_date: o.pickup_date || b.pickup_date, delivery_date: o.delivery_date || b.delivery_date, payment_terms: o.payment_terms || b.payment_terms, additional_charges: o.additional_charges, counteroffer_id: o.id } }, t);
      await setStatus('bid', 'marketplace_bids', b.id, 'Accepted', user, `Counteroffer ${o.amount} accepted`, t);
    } else if (action === 'reject') {
      await upd('marketplace_negotiations', n.id, { status: 'Rejected' }, t); await setStatus('bid', 'marketplace_bids', b.id, o.by_party === 'shipper' ? 'Under Review' : 'Under Review', user, 'Counteroffer rejected', t);
      await upd('marketplace_bids', b.id, { counter_amount: null }, t);
    } else { await upd('marketplace_negotiations', n.id, { status: 'Withdrawn' }, t); await setStatus('bid', 'marketplace_bids', b.id, 'Under Review', user, 'Offer withdrawn', t); await upd('marketplace_bids', b.id, { counter_amount: null }, t); }
    await ins('marketplace_status_history', { entity: 'negotiation', entity_id: n.id, from_status: n.status, to_status: map[action], note: `Offer #${o.seq} ${map[action].toLowerCase()} by ${party}`, user_id: user.id }, t);
    const title = { accept: 'Counteroffer accepted', reject: 'Counteroffer rejected', withdraw: 'Offer withdrawn' }[action]; const text = `${title}: ${l.number}, bid ${b.number}, ${o.amount} ${o.currency}.`;
    if (other === 'transporter' || (action === 'withdraw' && party === 'shipper')) await notifyTransporter(b.transporter_id, title, text, t);
    if (other === 'shipper' || party === 'transporter') await notifyShipper(l.customer_id, title, text, { load_id: l.id, bid_id: b.id });
    if (action === 'accept') { if (party === 'shipper') await notifyTransporter(b.transporter_id, title, text, t); }
    await audit(user, `negotiation.${action}`, 'negotiation', n.id, { offer: o.id }, t);
    return Hub.negotiationFor(b.id, t);
  });
}
Hub.acceptOffer = (u, id, d) => respond(u, id, 'accept', d); Hub.rejectOffer = (u, id, d) => respond(u, id, 'reject', d); Hub.withdrawOffer = (u, id, d) => respond(u, id, 'withdraw', d);
Hub.respondOffer = async (user, id, d) => {
  const act = S(d.action).toLowerCase();
  if (act === 'accept') return Hub.acceptOffer(user, id, d); if (act === 'reject') return Hub.rejectOffer(user, id, d); if (act === 'withdraw') return Hub.withdrawOffer(user, id, d);
  if (act === 'counter' || act === 'revise') { const o = await one('SELECT bid_id FROM marketplace_counteroffers WHERE id = :i', { i: id }); o || fail('Counteroffer not found.', 404); return Hub.counteroffer(user, o.bid_id, d); }
  return fail('Action must be accept, reject, withdraw or counter.');
};

// ───────────────────────────────────────────────────────── awarding
const aw = {
  async detail(id, t = null) { const x = await one('SELECT a.*, tr.name AS transporter, b.number AS bid_number, l.number AS load_number, l.title AS load_title FROM marketplace_awards a JOIN transporters tr ON tr.id = a.transporter_id JOIN marketplace_bids b ON b.id = a.bid_id JOIN marketplace_loads l ON l.id = a.load_id WHERE a.id = :i', { i: id }, t); x || fail('Award not found.', 404); return x; },
};
async function dec(awardId, load, event, user, reason, extra, t) {
  const x = await one('SELECT * FROM marketplace_awards WHERE id = :i', { i: awardId }, t);
  await ins('marketplace_assignment_history', { load_id: load, award_id: awardId, event, to_transporter_id: x.transporter_id, amount: x.final_amount, reason: reason || null, user_id: user ? user.id : null, detail: extra || null, from_transporter_id: (extra && extra.from_transporter_id) || null }, t);
}
Hub.award = async (user, loadId, d) => {
  const a = await Hub.actor(user); needWrite(a); needStaffOrShipper(a); const l0 = await getLoadRow(loadId); await ownLoad(a, l0); d.bid_id || fail('Select the winning bid.');
  return tx(async (t) => {
    const l = await one(`SELECT * FROM marketplace_loads WHERE id = :i ${pg() ? 'FOR UPDATE' : ''}`, { i: loadId }, t);
    ['Open for Bidding', 'Open', 'Bidding Closed', 'Under Evaluation', 'Under Negotiation'].includes(l.status) || fail(`Load ${l.number} is ${l.status} and cannot be awarded.`, 409);
    (await one('SELECT id FROM marketplace_awards WHERE load_id = :l AND active_flag = 1', { l: loadId }, t)) && fail('This load already has an active award.', 409);
    return createAward(user, l, d.bid_id, S(d.remarks), t);
  });
};
async function createAward(user, l, bidId, remarks, t, { reassignOf = null } = {}) {
  const b = await Hub.bidRow(bidId, t); String(b.load_id) === String(l.id) || fail('That bid does not belong to this load.');
  ['Submitted', 'Under Review', 'Shortlisted', 'Accepted', 'Counteroffer Received', 'Not Selected', 'Negotiating'].includes(b.status) || fail(`Bid ${b.number} is ${b.status} and cannot be awarded.`, 409);
  (!b.valid_until || new Date(b.valid_until) > now()) || fail(`Bid ${b.number} quotation validity has expired.`, 409);
  const full = await Hub.loadDetail(l.id, null, t, true);
  const why = await eligibleReason(b.transporter_id, full, t, { vehicle_type: b.vehicle_type, vehicle_capacity: b.vehicle_capacity, vehicle_id: b.vehicle_id }); why && fail(`Transporter is not eligible: ${why}`);
  const nego = await one('SELECT * FROM marketplace_negotiations WHERE bid_id = :i', { i: b.id }, t);
  if (nego && ['Open', 'Counteroffer Sent', 'Counteroffer Received'].includes(nego.status)) fail('This bid has an open negotiation. Accept, reject or withdraw the pending counteroffer before awarding.', 409);
  if (nego && nego.status === 'Rejected' && b.status === 'Rejected') fail('Rejected bids cannot be awarded.', 409);
  const original = Number(b.total_amount ?? b.amount); const final = nego && nego.status === 'Accepted' ? Number(nego.agreed_amount) : original;
  const terms = nego && nego.status === 'Accepted' ? J(nego.agreed_terms, {}) : {};
  (final > 0) || fail('The final agreed amount must be greater than 0.');
  const R = full.requirements || {}; if (R.pricing_type === 'Fixed Price' && R.target_price && Math.abs(final - Number(R.target_price)) > Number(R.target_price) && false) fail('Final amount deviates from fixed price.');
  const number = await nextNumber('AWD', 'marketplace_awards', 9000, t);
  const id = await ins('marketplace_awards', { number, load_id: l.id, bid_id: b.id, transporter_id: b.transporter_id, negotiation_id: nego ? nego.id : null, original_amount: original, final_amount: final, currency: b.currency || 'XAF', payment_terms: terms.payment_terms || b.payment_terms || R.payment_terms || null, pickup_date: terms.pickup_date ? day(terms.pickup_date) : b.pickup_date, delivery_date: terms.delivery_date ? day(terms.delivery_date) : b.delivery_date, status: 'Pending Approval', active_flag: 1, awarded_by: user.id, awarded_at: now(), remarks: remarks || null }, t);
  await ins('marketplace_status_history', { entity: 'award', entity_id: id, from_status: null, to_status: 'Pending Approval', note: 'Submitted for approval', user_id: user.id }, t);
  await setStatus('load', 'marketplace_loads', l.id, 'Award Pending Approval', user, `Award ${number} submitted`, t);
  if (!['Accepted'].includes(b.status)) await setStatus('bid', 'marketplace_bids', b.id, b.status === 'Not Selected' ? 'Under Review' : b.status, user, null, t);
  await logDecision(l.id, b.id, 'Awarded', 'Submitted for award approval', user, t, true);
  await dec(id, l.id, reassignOf ? 'Reassignment submitted' : 'Award submitted', user, remarks, reassignOf ? { from_transporter_id: reassignOf } : null, t);
  await audit(user, 'award.submit', 'award', id, { load: l.number, bid: b.number, final }, t);
  return aw.detail(id, t);
}
Hub.approveAward = async (user, id, d = {}) => {
  const a = await Hub.actor(user); needApprover(a); needWrite(a);
  /* The booking is prepared BEFORE the award is marked Approved: if it cannot be created the request fails and the award stays 'Pending Approval' (nothing is half-approved). */
  let booking = null; let created = false;
  const x0 = await one('SELECT * FROM marketplace_awards WHERE id = :i', { i: id });
  if (x0 && x0.status === 'Pending Approval' && (a.admin || String(x0.awarded_by) !== String(user.id))) { const l0 = await getLoadRow(x0.load_id); booking = await findBooking(l0, x0); if (!booking) { booking = await createBookingViaModule(user, l0, x0); created = true; } }
  try {
  await tx(async (t) => {
    const x = await one('SELECT * FROM marketplace_awards WHERE id = :i', { i: id }, t); x || fail('Award not found.', 404);
    x.status === 'Pending Approval' || fail(`A ${x.status} award cannot be approved.`, 409);
    if (!a.admin && String(x.awarded_by) === String(user.id)) fail('Maker-checker: the award must be approved by a different authorised user.', 403);
    const l = await one(`SELECT * FROM marketplace_loads WHERE id = :i ${pg() ? 'FOR UPDATE' : ''}`, { i: x.load_id }, t);
    l.status === 'Award Pending Approval' || fail(`Load ${l.number} is ${l.status}.`, 409);
    const rival = await one("SELECT id FROM marketplace_awards WHERE load_id = :l AND id <> :i AND active_flag = 1 AND status IN ('Approved','Confirmed')", { l: l.id, i: id }, t); rival && fail('Another award is already approved for this load.', 409);
    const b = await Hub.bidRow(x.bid_id, t);
    ['Submitted', 'Under Review', 'Shortlisted', 'Accepted', 'Counteroffer Received', 'Not Selected'].includes(b.status) || fail(`Winning bid ${b.number} is ${b.status}.`, 409);
    const full = await Hub.loadDetail(l.id, null, t, true);
    const why = await eligibleReason(x.transporter_id, full, t, { vehicle_type: b.vehicle_type, vehicle_capacity: b.vehicle_capacity, vehicle_id: b.vehicle_id }); why && fail(`Transporter is no longer eligible: ${why}`);
    await run("UPDATE marketplace_awards SET status = 'Approved', approved_by = :u, approved_at = :n, decision_note = :r, updated_at = :n WHERE id = :i", { u: user.id, n: now(), r: S(d.remarks) || null, i: id }, t);
    await ins('marketplace_status_history', { entity: 'award', entity_id: id, from_status: 'Pending Approval', to_status: 'Approved', note: S(d.remarks) || 'Approved', user_id: user.id }, t);
    await setStatus('bid', 'marketplace_bids', b.id, 'Accepted', user, null, t).catch(() => {});
    await setStatus('bid', 'marketplace_bids', b.id, 'Awarded', user, `Award ${x.number} approved`, t);
    const others = await q(`SELECT id, transporter_id, number FROM marketplace_bids WHERE load_id = :l AND id <> :b AND status IN ('Submitted','Under Review','Shortlisted','Counteroffer Received','Accepted','Negotiating')`, { l: l.id, b: b.id }, t);
    for (const o of others) { await setStatus('bid', 'marketplace_bids', o.id, 'Not Selected', user, 'Another bid was awarded', t); await notifyTransporter(o.transporter_id, 'Load awarded to another transporter', `Load ${l.number} was awarded to another bidder. Bid ${o.number} was not selected.`, t); }
    await run("UPDATE marketplace_negotiations SET status = 'Withdrawn', updated_at = :n WHERE load_id = :l AND status IN ('Open','Counteroffer Sent','Counteroffer Received')", { n: now(), l: l.id }, t);
    await setStatus('load', 'marketplace_loads', l.id, 'Awarded', user, `Award ${x.number} approved`, t);
    await upd('marketplace_loads', l.id, { awarded_bid_id: x.bid_id }, t);
    await dec(id, l.id, 'Award approved', user, S(d.remarks), null, t);
    await audit(user, 'award.approve', 'award', id, null, t);
    await notifyTransporter(x.transporter_id, 'Load awarded', `You won load ${l.number} at ${x.final_amount} ${x.currency}. Award ${x.number}.`, t, jk(l));
    await notifyShipper(l.customer_id, 'Load awarded', `Load ${l.number} was awarded (${x.final_amount} ${x.currency}), award ${x.number}.`, { load_id: l.id });
    return aw.detail(id, t);
  });
  } catch (e) { if (created && booking) await run("UPDATE bookings SET status = 'Cancelled', updated_at = :n WHERE id = :i", { n: now(), i: booking.id }).catch(() => {}); throw e; }
  await Hub.linkOperational(user, id, booking, created);
  return aw.detail(id);
};
/** Retry the booking/shipment step for an award that is Approved but has no booking (e.g. approved before the booking step was made atomic). */
Hub.relink = async (user, id) => {
  const a = await Hub.actor(user); needApprover(a); needWrite(a); const x = await one('SELECT * FROM marketplace_awards WHERE id = :i', { i: id }); x || fail('Award not found.', 404);
  (x.status === 'Approved' || (x.status === 'Confirmed' && !x.booking_id)) || fail(`A ${x.status} award has nothing to link.`, 409);
  await Hub.linkOperational(user, id); return aw.detail(id);
};
/** Links the award    return aw.detail(id, t);
  });
};
/** Links the award to an existing booking (booking_ref) or creates one through the normal booking workflow; the booking keeps its own approval step. */
async function findBooking(l, x, t = null) {
  let booking = null;
  if (l.booking_id) booking = await one('SELECT * FROM bookings WHERE id = :i AND deleted_at IS NULL', { i: l.booking_id }, t);
  if (!booking && l.booking_ref) booking = await one('SELECT * FROM bookings WHERE number = :n AND deleted_at IS NULL', { n: l.booking_ref }, t);
  if (booking) {
    String(booking.customer_id) === String(l.customer_id) || fail(`Booking ${booking.number} belongs to a different customer.`, 409);
    const used = await one('SELECT id FROM marketplace_awards WHERE booking_id = :b AND active_flag = 1 AND id <> :i', { b: booking.id, i: x.id }, t); used && fail(`Booking ${booking.number} is already linked to another award.`, 409);
    ['Rejected', 'Cancelled'].includes(booking.status) && fail(`Booking ${booking.number} is ${booking.status}.`, 409);
    return booking;
  }
  const prior = await one('SELECT booking_id FROM marketplace_awards WHERE load_id = :l AND booking_id IS NOT NULL AND id <> :i ORDER BY id DESC LIMIT 1', { l: l.id, i: x.id }, t);
  return prior ? one("SELECT * FROM bookings WHERE id = :b AND status NOT IN ('Rejected','Cancelled') AND deleted_at IS NULL", { b: prior.booking_id }, t) : null;
}
/** Creates the booking through the existing Bookings & Requests workflow (it then follows that module's review / approval steps). */
async function createBookingViaModule(user, l, x) {
  const BookingOps = require('./BookingOps'); const cu = await one('SELECT name, phone FROM customers WHERE id = :i', { i: l.customer_id });
  const full = await Hub.loadDetail(l.id, null, null, true); const A = full.addresses; const p = A.pickup || {}; const d = A.delivery || {}; const it = (full.items || [])[0] || {}; const sh = A.shipper || {};
  const tail = (txt) => { const parts = S(txt).split(',').map((x) => x.trim()).filter(Boolean); return parts.length > 1 ? parts[parts.length - 1] : ''; }; /* "Adoni, India" -> India */ const pc = S(p.country) || tail(l.origin) || 'Cameroon'; const dc = S(d.country) || tail(l.destination) || 'Cameroon'; const country = (v) => S(v) || ''; /* booking type follows the countries: the same country at both ends is domestic, different countries are international */ const domestic = pc.toLowerCase() === dc.toLowerCase();
  const payload = {
    customer_id: l.customer_id, booking_type: domestic ? 'Domestic Freight' : 'International Freight', transport_mode: ['Road', 'Rail', 'Sea', 'Air'].includes(l.transport_mode) ? l.transport_mode : 'Road', priority: PRIORITIES.includes(l.priority) ? l.priority : 'Normal',
    booking_date: day(now()), pickup_date: day(x.pickup_date || l.pickup_date) || day(new Date(Date.now() + 86400000)), expected_delivery_date: day(x.delivery_date || l.delivery_date) || day(new Date(Date.now() + 4 * 86400000)), cargo_category: l.cargo_category || undefined,
    special_instructions: `Marketplace load ${l.number}, award ${x.number}, bid ${x.bid_id}, transporter #${x.transporter_id}. Payment terms: ${x.payment_terms || 'as agreed'}.`,
    pickup: { name: S(p.contact_name) || S(sh.contact_name) || cu.name, phone: S(p.phone) || S(sh.phone) || S(cu.phone) || 'N/A', country: pc, state: p.state || undefined, city: p.city || (l.origin || '').split(',')[0], address: p.address || '-', postal_code: p.postal_code || undefined, scheduled_date: day(p.on_date) || undefined },
    delivery: { name: S(d.contact_name) || S(d.contact_person) || 'Consignee', phone: S(d.phone) || S(cu.phone) || 'N/A', country: dc, state: d.state || undefined, city: d.city || (l.destination || '').split(',')[0], address: d.address || '-', postal_code: d.postal_code || undefined },
    cargo: { description: it.description || l.cargo, category: l.cargo_category || undefined, weight: Number(l.weight_t) * 1000, weight_unit: 'kg', packages: it.package_count || 1, declared_value: it.declared_value || undefined },
    source: 'marketplace', transport: { transporter_id: x.transporter_id }, pricing: { freight: Number(x.final_amount), use_tariff: false },
  };
  const r = await BookingOps.create(payload, { user, ip: null });
  return one('SELECT * FROM bookings WHERE id = :i', { i: r.id });
}
Hub.linkOperational = async (user, awardId, preBooking = null, preCreated = false) => {
  const x = await one('SELECT * FROM marketplace_awards WHERE id = :i', { i: awardId }); const l = await getLoadRow(x.load_id);
  let booking = preBooking || await findBooking(l, x); let created = preCreated;
  if (!booking) { booking = await createBookingViaModule(user, l, x); created = true; }
  return tx(async (t) => {
    const b = await Hub.bidRow(x.bid_id, t); const link = await finalizeBooking(user, l, x, b, booking, created, t);
    await run("UPDATE marketplace_awards SET status = 'Confirmed', booking_id = :b, shipment_id = :s, updated_at = :n WHERE id = :i", { b: link.booking.id, s: link.shipment ? link.shipment.id : null, n: now(), i: awardId }, t);
    await ins('marketplace_status_history', { entity: 'award', entity_id: awardId, from_status: 'Approved', to_status: 'Confirmed', note: `Linked to booking ${link.booking.number}`, user_id: user.id }, t);
    await upd('marketplace_loads', l.id, { awarded_bid_id: x.bid_id, booking_id: link.booking.id, shipment_id: link.shipment ? link.shipment.id : null }, t);
    await ins('marketplace_assignment_history', { load_id: l.id, award_id: awardId, event: 'Booking linked', to_transporter_id: x.transporter_id, amount: x.final_amount, reason: null, user_id: user.id, detail: { booking: link.booking.number, created } }, t);
    await audit(user, 'award.link', 'award', awardId, { booking: link.booking.number, created }, t);
    await notifyTransporter(x.transporter_id, 'Booking created for your award', `Load ${l.number} is linked to booking ${link.booking.number}.`, t, jk(l));
    await notifyShipper(l.customer_id, 'Booking linked to awarded load', `Load ${l.number} is linked to booking ${link.booking.number}.`, { load_id: l.id, booking_id: link.booking.id });
  });
};
async function finalizeBooking(user, l, x, b, booking, created, t) {
  const addr = await q('SELECT kind, address, city FROM marketplace_load_addresses WHERE load_id = :l', { l: l.id }, t); const A = {}; addr.forEach((r2) => { A[r2.kind] = r2; });
  await run('UPDATE bookings SET amount = :a, cargo_category = COALESCE(cargo_category, :c), currency = :cu, source = :src, details = :d, pickup_address = COALESCE(pickup_address, :pa), delivery_address = COALESCE(delivery_address, :da), expected_delivery_date = :ed, transport_mode = :tm, updated_at = :n WHERE id = :i',
    { a: x.final_amount, c: l.cargo_category, cu: x.currency, src: 'marketplace', d: JSON.stringify({ marketplace: { load_id: l.id, load: l.number, bid_id: x.bid_id, award: x.number, transporter_id: x.transporter_id, final_amount: x.final_amount, payment_terms: x.payment_terms, pickup_date: x.pickup_date, delivery_date: x.delivery_date } }), pa: A.pickup ? `${A.pickup.address || ''}, ${A.pickup.city || ''}` : null, da: A.delivery ? `${A.delivery.address || ''}, ${A.delivery.city || ''}` : null, ed: x.delivery_date, tm: l.transport_mode, n: now(), i: booking.id }, t);
  // approved commercial terms are preserved as a new locked pricing version (earlier versions stay as history)
  const ver = await one('SELECT COALESCE(MAX(version),0) AS v FROM booking_pricing WHERE booking_id = :b', { b: booking.id }, t);
  const bidRow = await Hub.bidRow(x.bid_id, t); const same = Number(x.final_amount) === Number(x.original_amount);
  await run('UPDATE booking_pricing SET is_current = :f, updated_at = :n WHERE booking_id = :b', { f: false, n: now(), b: booking.id }, t);
  await ins('booking_pricing', { booking_id: booking.id, version: Number(ver.v) + 1, is_current: true, freight: same ? Number(bidRow.freight_amount || x.final_amount) : Number(x.final_amount), additional: same ? Number(bidRow.additional_charges || 0) : 0, tax: same ? Number(bidRow.tax_amount || 0) : 0, total: x.final_amount, currency: x.currency, payment_terms: S(x.payment_terms).slice(0, 40) || null, source: 'marketplace', locked: true, note: `Award ${x.number} / bid ${bidRow.number}`.slice(0, 250), created_by: user ? user.id : null }, t);
  booking = await one('SELECT * FROM bookings WHERE id = :i', { i: booking.id }, t);
  const shipment = await syncShipment(booking, x, t);
  return { booking, shipment, created };
}
/** The shipment only exists once the booking passed its own approval; then the awarded transporter is passed on to Dispatch & Allocation. */
async function syncShipment(booking, x, t = null) {
  const s = await one('SELECT * FROM shipments WHERE booking_id = :b AND deleted_at IS NULL', { b: booking.id }, t); if (!s) return null;
  if (!s.transporter_id || String(s.transporter_id) !== String(x.transporter_id)) {
    if (['Pending', 'Approved', 'Ready'].includes(s.status) || !s.transporter_id) await run('UPDATE shipments SET transporter_id = :tr, updated_at = :n WHERE id = :i', { tr: x.transporter_id, n: now(), i: s.id }, t);
  }
  return s;
}
Hub.operational = async (loadId, t = null) => {
  const x = await one("SELECT * FROM marketplace_awards WHERE load_id = :l AND active_flag = 1 ORDER BY id DESC LIMIT 1", { l: loadId }, t); if (!x || !x.booking_id) return { booking: null, shipment: null, dispatch: null };
  const booking = await one('SELECT id, number, status, approval_status, amount, currency, source FROM bookings WHERE id = :i', { i: x.booking_id }, t);
  const full = await one('SELECT * FROM bookings WHERE id = :i', { i: x.booking_id }, t);
  const shipment = full ? await syncShipment(full, x, t) : null;
  if (shipment && String(x.shipment_id || '') !== String(shipment.id)) { await run('UPDATE marketplace_awards SET shipment_id = :s, updated_at = :n WHERE id = :i', { s: shipment.id, n: now(), i: x.id }, t); await run('UPDATE marketplace_loads SET shipment_id = :s, updated_at = :n WHERE id = :i', { s: shipment.id, n: now(), i: loadId }, t); }
  const dispatch = shipment ? await one('SELECT id, status, vehicle_id, driver_id, transporter_id, dispatched_at FROM dispatches WHERE shipment_id = :s', { s: shipment.id }, t) : null;
  return { booking, shipment: shipment ? { id: shipment.id, number: shipment.number, status: shipment.status, transporter_id: shipment.transporter_id || x.transporter_id } : null, dispatch, dispatch_ready: !!shipment && !dispatch, award: x.number };
};
Hub.rejectAward = async (user, id, reason) => {
  const a = await Hub.actor(user); needApprover(a); S(reason) || fail('A rejection reason is required.');
  return tx(async (t) => {
    const x = await one('SELECT * FROM marketplace_awards WHERE id = :i', { i: id }, t); x || fail('Award not found.', 404); x.status === 'Pending Approval' || fail(`A ${x.status} award cannot be rejected.`, 409);
    const l = await getLoadRow(x.load_id, t);
    await run("UPDATE marketplace_awards SET status = 'Rejected', active_flag = NULL, approved_by = :u, approved_at = :n, decision_note = :r, updated_at = :n WHERE id = :i", { u: user.id, n: now(), r: S(reason), i: id }, t);
    await ins('marketplace_status_history', { entity: 'award', entity_id: id, from_status: 'Pending Approval', to_status: 'Rejected', note: S(reason), user_id: user.id }, t);
    await setStatus('load', 'marketplace_loads', l.id, 'Under Evaluation', user, `Award ${x.number} rejected`, t);
    await dec(id, l.id, 'Award rejected', user, S(reason), null, t); await audit(user, 'award.reject', 'award', id, { reason }, t);
    await notifyShipper(l.customer_id, 'Award rejected', `Award ${x.number} for ${l.number} was rejected: ${S(reason)}.`, { load_id: l.id });
    const b = await Hub.bidRow(x.bid_id, t); await notifyTransporter(b.transporter_id, 'Award rejected', `The award for load ${l.number} was not approved.`, t, jk(l));
    return aw.detail(id, t);
  });
};
async function cancelOperational(x, user, t) {
  if (!x.booking_id) return { booking: null };
  const booking = await one('SELECT * FROM bookings WHERE id = :i', { i: x.booking_id }, t); const s = await one('SELECT * FROM shipments WHERE booking_id = :b AND deleted_at IS NULL', { b: x.booking_id }, t);
  if (s) { ['In Transit', 'Dispatched', 'Delivered', 'Picked Up', 'Out for Delivery'].includes(s.status) && fail(`Shipment ${s.number} is ${s.status}; the award can no longer be cancelled here.`, 409); const d = await one("SELECT id, status FROM dispatches WHERE shipment_id = :s AND status NOT IN ('Cancelled','Rejected')", { s: s.id }, t); d && ['Dispatched', 'In Transit', 'Completed', 'Delivered'].includes(d.status) && fail('The dispatch has already started; cancel it in Dispatch & Allocation first.', 409); }
  return { booking, shipment: s };
}
Hub.cancelAward = async (user, id, reason) => {
  const a = await Hub.actor(user); needApprover(a); S(reason) || fail('A cancellation reason is required.');
  return tx(async (t) => {
    const x = await one('SELECT * FROM marketplace_awards WHERE id = :i', { i: id }, t); x || fail('Award not found.', 404); AWARD_ACTIVE.includes(x.status) || fail(`A ${x.status} award cannot be cancelled.`, 409);
    const l = await getLoadRow(x.load_id, t); const op = await cancelOperational(x, user, t);
    await run("UPDATE marketplace_awards SET status = 'Cancelled', active_flag = NULL, cancel_reason = :r, updated_at = :n WHERE id = :i", { r: S(reason), n: now(), i: id }, t);
    await ins('marketplace_status_history', { entity: 'award', entity_id: id, from_status: x.status, to_status: 'Cancelled', note: S(reason), user_id: user.id }, t);
    if (op.shipment && op.shipment.transporter_id && String(op.shipment.transporter_id) === String(x.transporter_id)) await run('UPDATE shipments SET transporter_id = NULL, updated_at = :n WHERE id = :i', { n: now(), i: op.shipment.id }, t);
    await reopenLoad(l, x, user, S(reason), t);
    await dec(id, l.id, 'Award cancelled', user, S(reason), null, t); await audit(user, 'award.cancel', 'award', id, { reason }, t);
    await notifyTransporter(x.transporter_id, 'Award cancelled', `The award for load ${l.number} (${x.number}) was cancelled: ${S(reason)}.`, t, jk(l));
    await notifyShipper(l.customer_id, 'Award cancelled', `Award ${x.number} for ${l.number} was cancelled: ${S(reason)}.`, { load_id: l.id });
    return aw.detail(id, t);
  });
};
async function reopenLoad(l, x, user, reason, t) {
  const cur = (await getLoadRow(l.id, t)).status;
  if (cur === 'Awarded' || cur === 'Award Pending Approval') await setStatus('load', 'marketplace_loads', l.id, 'Under Evaluation', user, reason, t);
  await upd('marketplace_loads', l.id, { awarded_bid_id: null }, t);
  const b = await Hub.bidRow(x.bid_id, t); if (b.status === 'Awarded') await setStatus('bid', 'marketplace_bids', b.id, 'Shortlisted', user, `Award cancelled: ${reason}`, t);
  const others = await q("SELECT id FROM marketplace_bids WHERE load_id = :l AND status = 'Not Selected'", { l: l.id }, t);
  for (const o of others) await setStatus('bid', 'marketplace_bids', o.id, 'Under Review', user, 'Award cancelled — bid reopened', t);
}
Hub.reassign = async (user, id, d) => {
  const a = await Hub.actor(user); needApprover(a); needWrite(a); d.bid_id || fail('Select the replacement bid.'); S(d.reason) || fail('A reassignment reason is required.');
  return tx(async (t) => {
    const x = await one('SELECT * FROM marketplace_awards WHERE id = :i', { i: id }, t); x || fail('Award not found.', 404); AWARD_ACTIVE.includes(x.status) || fail(`A ${x.status} award cannot be reassigned.`, 409);
    String(d.bid_id) !== String(x.bid_id) || fail('Choose a different bid for reassignment.');
    const l = await getLoadRow(x.load_id, t); const op = await cancelOperational(x, user, t);
    await run("UPDATE marketplace_awards SET status = 'Reassigned', active_flag = NULL, cancel_reason = :r, updated_at = :n WHERE id = :i", { r: S(d.reason), n: now(), i: id }, t);
    await ins('marketplace_status_history', { entity: 'award', entity_id: id, from_status: x.status, to_status: 'Reassigned', note: S(d.reason), user_id: user.id }, t);
    if (op.shipment) await run('UPDATE shipments SET transporter_id = NULL, updated_at = :n WHERE id = :i', { n: now(), i: op.shipment.id }, t);
    await reopenLoad(l, x, user, `Reassigned: ${S(d.reason)}`, t); await upd('marketplace_loads', l.id, { status: 'Under Evaluation' }, t).catch(() => {});
    await run("UPDATE marketplace_loads SET status = 'Under Evaluation' WHERE id = :i AND status = 'Awarded'", { i: l.id }, t);
    await dec(id, l.id, 'Award reassigned', user, S(d.reason), null, t);
    const fresh = await getLoadRow(l.id, t); const n = await createAward(user, fresh, d.bid_id, S(d.remarks) || `Reassigned from ${x.number}`, t, { reassignOf: x.transporter_id });
    await upd('marketplace_awards', id, { replaced_by: n.id }, t);
    await notifyTransporter(x.transporter_id, 'Award reassigned', `Load ${l.number} was reassigned to another transporter: ${S(d.reason)}.`, t, jk(l)); await audit(user, 'award.reassign', 'award', id, { to: n.id }, t);
    return n;
  });
};
Hub.confirmationText = async (user, id) => {
  const a = await Hub.actor(user); const x = await aw.detail(id); const l = await getLoadRow(x.load_id); await ownLoad(a, l); if (a.kind === 'transporter') String(x.transporter_id) === String(a.transporter_id) || fail('Not permitted.', 403);
  ['Approved', 'Confirmed'].includes(x.status) || fail('An award confirmation can only be generated for an approved award.', 409);
  const lines = [`ASHIA LOGISTICS - LOAD AWARD CONFIRMATION`, ``, `Award:        ${x.number}`, `Load:         ${x.load_number} (${x.load_title || ''})`, `Route:        ${l.origin} -> ${l.destination}`, `Transporter:  ${x.transporter}`, `Winning bid:  ${x.bid_number}`,
    `Quoted:       ${x.original_amount} ${x.currency}`, `Final amount: ${x.final_amount} ${x.currency}`, `Payment:      ${x.payment_terms || 'As per contract'}`, `Pickup:       ${day(x.pickup_date) || '-'}`, `Delivery:     ${day(x.delivery_date) || '-'}`, `Approved:     ${x.approved_at ? new Date(x.approved_at).toISOString() : '-'}`, `Booking:      ${x.booking_id || '-'}`, ``, `This confirmation is generated from the approved award record.`];
  return { filename: `${x.number}-confirmation.txt`, text: lines.join('\n') };
};
Hub.listAwards = async (user, qs = {}) => {
  const a = await Hub.actor(user); const w = ['1=1']; const r = {}; const page = Math.max(1, parseInt(qs.page, 10) || 1); const size = Math.min(100, Math.max(1, parseInt(qs.size, 10) || 15));
  if (a.kind === 'transporter') { w.push('a.transporter_id = :tr'); r.tr = a.transporter_id; } if (a.kind === 'shipper') { w.push('l.customer_id = :cu'); r.cu = a.customer_id; }
  if (qs.status) { w.push('a.status = :st'); r.st = qs.status; } if (qs.load_id) { w.push('a.load_id = :ld'); r.ld = qs.load_id; } if (qs.q) { w.push('(lower(a.number) LIKE :q OR lower(l.number) LIKE :q OR lower(t.name) LIKE :q)'); r.q = `%${S(qs.q).toLowerCase()}%`; }
  if (qs.date_from) { w.push('a.awarded_at >= :f'); r.f = new Date(qs.date_from); } if (qs.date_to) { const d = new Date(qs.date_to); d.setHours(23, 59, 59); w.push('a.awarded_at <= :tt'); r.tt = d; }
  const from = 'FROM marketplace_awards a JOIN marketplace_loads l ON l.id = a.load_id JOIN transporters t ON t.id = a.transporter_id JOIN marketplace_bids b ON b.id = a.bid_id LEFT JOIN bookings bk ON bk.id = a.booking_id LEFT JOIN shipments sh ON sh.id = a.shipment_id'; const where = w.join(' AND ');
  const total = Number((await one(`SELECT COUNT(*) AS c ${from} WHERE ${where}`, r)).c);
  const rows = await q(`SELECT a.id, a.number, a.load_id, l.number AS load_number, l.title AS load_title, a.bid_id, b.number AS bid_number, a.transporter_id, t.name AS transporter, a.original_amount, a.final_amount, a.currency, a.payment_terms, a.pickup_date, a.delivery_date, a.status, a.awarded_at, a.approved_at, a.booking_id, bk.number AS booking_number, a.shipment_id, sh.number AS shipment_number, a.cancel_reason, a.active_flag, a.awarded_by ${from} WHERE ${where} ORDER BY a.id DESC LIMIT ${size} OFFSET ${(page - 1) * size}`, r);
  return { rows, total, page, size, pages: Math.max(1, Math.ceil(total / size)) };
};
Hub.awardDetail = async (user, id) => {
  const a = await Hub.actor(user); const x = await aw.detail(id); const l = await getLoadRow(x.load_id); await ownLoad(a, l); if (a.kind === 'transporter') String(x.transporter_id) === String(a.transporter_id) || fail('Not permitted.', 403);
  const op = await Hub.operational(l.id);
  const [history, st, user_rows] = await Promise.all([Hub.awardHistory(user, id), q("SELECT * FROM marketplace_status_history WHERE entity = 'award' AND entity_id = :i ORDER BY id", { i: id }), q('SELECT id, name FROM users WHERE id IN (:a, :b)', { a: x.awarded_by || 0, b: x.approved_by || 0 })]);
  const nm = {}; user_rows.forEach((u) => { nm[u.id] = u.name; });
  const rbooking = x.booking_id ? await one('SELECT id, number, status, amount, currency FROM bookings WHERE id = :i', { i: x.booking_id }) : null;
  const rship = x.shipment_id ? await one('SELECT id, number, status FROM shipments WHERE id = :i', { i: x.shipment_id }) : null;
  return { award: { ...x, awarded_by_name: nm[x.awarded_by] || null, approved_by_name: nm[x.approved_by] || null }, operational: { ...op, booking: rbooking || op.booking, shipment: rship || op.shipment }, history, status_history: st };
};
Hub.awardHistory = async (user, id) => {
  const a = await Hub.actor(user); const x = await one('SELECT load_id, transporter_id FROM marketplace_awards WHERE id = :i', { i: id }); x || fail('Award not found.', 404); const l = await getLoadRow(x.load_id); await ownLoad(a, l);
  if (a.kind === 'transporter') String(x.transporter_id) === String(a.transporter_id) || fail('Not permitted.', 403);
  return q('SELECT h.*, f.name AS from_transporter, tt.name AS to_transporter, u.name AS user_name FROM marketplace_assignment_history h LEFT JOIN transporters f ON f.id = h.from_transporter_id LEFT JOIN transporters tt ON tt.id = h.to_transporter_id LEFT JOIN users u ON u.id = h.user_id WHERE h.load_id = :l ORDER BY h.id', { l: x.load_id });
};
Hub.loadAwards = async (user, loadId) => { const a = await Hub.actor(user); const l = await getLoadRow(loadId); await ownLoad(a, l); a.kind !== 'transporter' || fail('Not permitted.', 403); return q('SELECT a.*, t.name AS transporter FROM marketplace_awards a JOIN transporters t ON t.id = a.transporter_id WHERE a.load_id = :l ORDER BY a.id DESC', { l: loadId }); };
/** Complete assignment history for a load: original load, every bid, comparison decisions, negotiations, awards, approvals, reassignment and cancellation history. */
Hub.assignmentHistory = async (user, loadId) => {
  const a = await Hub.actor(user); a.kind !== 'transporter' || fail('Not permitted.', 403); const l = await getLoadRow(loadId); await ownLoad(a, l);
  const detail = await Hub.loadDetail(loadId, a);
  const bids = await q('SELECT b.id, b.number, t.name AS transporter, COALESCE(b.total_amount,b.amount) AS total_amount, b.currency, b.status, b.version, b.created_at, b.reject_reason FROM marketplace_bids b JOIN transporters t ON t.id = b.transporter_id WHERE b.load_id = :l ORDER BY b.id', { l: loadId });
  const comparisons = await q('SELECT c.*, b.number AS bid_number FROM marketplace_bid_comparisons c JOIN marketplace_bids b ON b.id = c.bid_id WHERE c.load_id = :l ORDER BY c.id', { l: loadId });
  const negotiations = await q('SELECT n.*, b.number AS bid_number FROM marketplace_negotiations n JOIN marketplace_bids b ON b.id = n.bid_id WHERE n.load_id = :l ORDER BY n.id', { l: loadId });
  for (const n of negotiations) n.offers = await q('SELECT * FROM marketplace_counteroffers WHERE negotiation_id = :n ORDER BY seq', { n: n.id });
  const awards = await Hub.loadAwards(user, loadId); const history = await q('SELECT h.*, f.name AS from_transporter, tt.name AS to_transporter, u.name AS user_name FROM marketplace_assignment_history h LEFT JOIN transporters f ON f.id = h.from_transporter_id LEFT JOIN transporters tt ON tt.id = h.to_transporter_id LEFT JOIN users u ON u.id = h.user_id WHERE h.load_id = :l ORDER BY h.id', { l: loadId });
  return { load: detail.load, addresses: detail.addresses, items: detail.items, requirements: detail.requirements, bids, comparisons: comparisons.map((c) => ({ ...c, snapshot: J(c.snapshot, {}) })), negotiations, awards, history, operational: detail.operational, status_history: detail.status_history };
};

// ───────────────────────────────────────────────────────── integration views
Hub.bookingsOf = async (user, loadId) => { const a = await Hub.actor(user); const l = await getLoadRow(loadId); await ownLoad(a, l); a.kind !== 'transporter' || fail('Not permitted.', 403); const ids = await q('SELECT DISTINCT booking_id FROM marketplace_awards WHERE load_id = :l AND booking_id IS NOT NULL', { l: loadId }); if (!ids.length) return []; return q(`SELECT id, number, status, approval_status, amount, currency, origin, destination, pickup_date, source FROM bookings WHERE id IN (${ids.map((i) => Number(i.booking_id)).join(',')})`); };
Hub.shipmentsOf = async (user, loadId) => { await Hub.operational(loadId); const bks = await Hub.bookingsOf(user, loadId); if (!bks.length) return []; return q(`SELECT s.id, s.number, s.status, s.booking_id, s.transporter_id, s.vehicle_id, s.driver_id, s.origin, s.destination, s.eta FROM shipments s WHERE s.deleted_at IS NULL AND s.booking_id IN (${bks.map((b) => Number(b.id)).join(',')})`); };

// ───────────────────────────────────────────────────────── documents
const MAGIC = { pdf: [0x25, 0x50, 0x44, 0x46], png: [0x89, 0x50, 0x4e, 0x47], jpg: [0xff, 0xd8, 0xff], jpeg: [0xff, 0xd8, 0xff], docx: [0x50, 0x4b], xlsx: [0x50, 0x4b] };
const ALLOWED = ['pdf', 'png', 'jpg', 'jpeg', 'docx', 'xlsx', 'txt', 'csv'];
const DIR = () => path.join(require('../config').paths.storage || path.join(process.cwd(), 'storage'), 'marketplace');
Hub.uploadDocument = async (user, loadId, docType, file) => {
  const a = await Hub.actor(user); needWrite(a); needStaffOrShipper(a); const l = await getLoadRow(loadId); await ownLoad(a, l);
  DOC_TYPES.includes(docType) || fail(`Document type must be one of: ${DOC_TYPES.join(', ')}.`); file || fail('Choose a file to upload.');
  ['Cancelled', 'Awarded'].includes(l.status) && fail(`Documents cannot be added to a ${l.status} load.`, 409);
  const ext = path.extname(file.originalname || '').slice(1).toLowerCase(); ALLOWED.includes(ext) || fail(`File type .${ext || '?'} is not allowed. Allowed: ${ALLOWED.join(', ')}.`);
  file.size > 0 || fail('The file is empty.'); file.size <= 10 * 1024 * 1024 || fail('The file exceeds the 10 MB limit.');
  if (docType === 'Cargo Photograph' && !['png', 'jpg', 'jpeg'].includes(ext)) fail('Cargo photographs must be PNG or JPG images.');
  const sig = MAGIC[ext]; if (sig && !sig.every((byte, i) => file.buffer[i] === byte)) fail('The file content does not match its extension.');
  const count = await one('SELECT COUNT(*) AS c FROM marketplace_load_documents WHERE load_id = :l', { l: loadId }); Number(count.c) < 25 || fail('A load can have at most 25 documents.');
  const stored = `${crypto.randomUUID()}.${ext}`; const dir = path.join(DIR(), String(loadId)); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, stored), file.buffer);
  const id = await ins('marketplace_load_documents', { load_id: loadId, doc_type: docType, original_name: path.basename(file.originalname).slice(0, 200), stored_name: stored, mime: ext, size: file.size, uploaded_by: user.id });
  await audit(user, 'document.upload', 'load', loadId, { docType, name: file.originalname }); return { id, doc_type: docType, original_name: file.originalname, size: file.size };
};
Hub.document = async (user, docId) => {
  const a = await Hub.actor(user); const d = await one('SELECT * FROM marketplace_load_documents WHERE id = :i', { i: docId }); d || fail('Document not found.', 404); const l = await getLoadRow(d.load_id); await ownLoad(a, l);
  if (a.kind === 'transporter') { OPEN_L.includes(l.status) || (await one('SELECT id FROM marketplace_bids WHERE load_id = :l AND transporter_id = :t', { l: l.id, t: a.transporter_id })) || fail('Document not found.', 404); }
  const p = path.join(DIR(), String(d.load_id), d.stored_name); fs.existsSync(p) || fail('The stored file is missing.', 404); return { path: p, name: d.original_name };
};
Hub.deleteDocument = async (user, docId) => {
  const a = await Hub.actor(user); needWrite(a); needStaffOrShipper(a); const d = await one('SELECT * FROM marketplace_load_documents WHERE id = :i', { i: docId }); d || fail('Document not found.', 404); const l = await getLoadRow(d.load_id); await ownLoad(a, l);
  ['Draft', 'Pending Review', 'Unpublished', 'Expired'].includes(l.status) || fail('Documents of a live load cannot be removed.', 409);
  await run('DELETE FROM marketplace_load_documents WHERE id = :i', { i: docId }); try { fs.unlinkSync(path.join(DIR(), String(d.load_id), d.stored_name)); } catch (_) { /* file already gone */ } await audit(user, 'document.delete', 'load', d.load_id, { name: d.original_name }); return { deleted: true };
};
Hub.publicationHistory = async (user, loadId) => { const a = await Hub.actor(user); a.kind !== 'transporter' || fail('Not permitted.', 403); const l = await getLoadRow(loadId); await ownLoad(a, l); return q("SELECT h.*, u.name AS user_name FROM marketplace_status_history h LEFT JOIN users u ON u.id = h.user_id WHERE h.entity = 'load' AND h.entity_id = :i ORDER BY h.id", { i: loadId }); };

// ───────────────────────────────────────────────────────── lifecycle sweeper (expiry, deadline closing, quotation validity, reminders)
let lastRefresh = 0;
Hub.refresh = async (force = false) => {
  if (!force && Date.now() - lastRefresh < 15000) return; lastRefresh = Date.now();
  try {
    const n = now();
    const started = await q("SELECT id FROM marketplace_loads WHERE status = 'Published' AND bidding_start IS NOT NULL AND bidding_start <= :n", { n });
    for (const l of started) await tx((t) => setStatus('load', 'marketplace_loads', l.id, 'Open for Bidding', null, 'Bidding window opened', t)).catch(() => {});
    const expired = await q("SELECT id, number, customer_id FROM marketplace_loads WHERE status IN ('Published','Open for Bidding','Open','Bidding Closed','Under Evaluation') AND expiry_date IS NOT NULL AND expiry_date <= :n", { n });
    for (const l of expired) await tx(async (t) => {
      const live = await one("SELECT COUNT(*) AS c FROM marketplace_awards WHERE load_id = :l AND active_flag = 1", { l: l.id }, t); if (Number(live.c)) return;
      const bids = await q("SELECT id, transporter_id, number FROM marketplace_bids WHERE load_id = :l AND status IN ('Submitted','Under Review','Shortlisted','Counteroffer Received','Accepted','Negotiating')", { l: l.id }, t);
      for (const b of bids) { await setStatus('bid', 'marketplace_bids', b.id, 'Expired', null, 'Load expired', t); await notifyTransporter(b.transporter_id, 'Load expired', `Load ${l.number} expired; bid ${b.number} is closed.`, t); }
      await run("UPDATE marketplace_negotiations SET status = 'Expired', updated_at = :n WHERE load_id = :l AND status IN ('Open','Counteroffer Sent','Counteroffer Received')", { n, l: l.id }, t);
      await setStatus('load', 'marketplace_loads', l.id, 'Expired', null, 'Load expiry date passed', t); await notifyShipper(l.customer_id, 'Load expired', `Load ${l.number} has expired.`, { load_id: l.id });
    }).catch(() => {});
    const closed = await q("SELECT id, number FROM marketplace_loads WHERE status IN ('Open for Bidding','Open') AND closes_at IS NOT NULL AND closes_at <= :n", { n });
    for (const l of closed) await tx((t) => setStatus('load', 'marketplace_loads', l.id, 'Bidding Closed', null, 'Bidding deadline passed', t)).catch(() => {});
    const stale = await q("SELECT id, transporter_id, number FROM marketplace_bids WHERE valid_until IS NOT NULL AND valid_until <= :n AND status IN ('Submitted','Under Review','Counteroffer Received','Negotiating') AND id NOT IN (SELECT bid_id FROM marketplace_awards WHERE active_flag = 1)", { n });
    for (const b of stale) await tx(async (t) => { await setStatus('bid', 'marketplace_bids', b.id, 'Expired', null, 'Quotation validity ended', t); await run("UPDATE marketplace_negotiations SET status = 'Expired', updated_at = :n WHERE bid_id = :i AND status IN ('Open','Counteroffer Sent','Counteroffer Received')", { n, i: b.id }, t); await notifyTransporter(b.transporter_id, 'Quotation expired', `Quotation ${b.number} has expired.`, t); }).catch(() => {});
    const nego = await q("SELECT id, bid_id FROM marketplace_negotiations WHERE status IN ('Open','Counteroffer Sent','Counteroffer Received') AND expires_at IS NOT NULL AND expires_at <= :n", { n });
    for (const x of nego) await tx(async (t) => { await run("UPDATE marketplace_negotiations SET status = 'Expired', updated_at = :n WHERE id = :i", { n, i: x.id }, t); await run("UPDATE marketplace_counteroffers SET status = 'Expired', updated_at = :n WHERE negotiation_id = :i AND status = 'Pending'", { n, i: x.id }, t); await ins('marketplace_status_history', { entity: 'negotiation', entity_id: x.id, from_status: null, to_status: 'Expired', note: 'Negotiation window ended', user_id: null }, t); const b = await Hub.bidRow(x.bid_id, t); if (b.status === 'Counteroffer Received') await setStatus('bid', 'marketplace_bids', b.id, 'Under Review', null, 'Negotiation expired', t); }).catch(() => {});
    const soon = await q("SELECT id, number, closes_at FROM marketplace_loads WHERE status IN ('Open for Bidding','Open') AND closes_at > :n AND closes_at <= :s", { n, s: new Date(n.getTime() + 24 * 3600000) });
    for (const l of soon) { const sent = await one("SELECT id FROM marketplace_audit_logs WHERE action = 'deadline.notice' AND entity = 'load' AND entity_id = :i", { i: l.id }); if (sent) continue; await audit(null, 'deadline.notice', 'load', l.id, null); const bs = await q("SELECT DISTINCT transporter_id FROM marketplace_bids WHERE load_id = :l AND status IN ('Submitted','Under Review','Shortlisted')", { l: l.id }); for (const b of bs) await notifyTransporter(b.transporter_id, 'Bidding deadline approaching', `Bidding on ${l.number} closes ${new Date(l.closes_at).toISOString()}.`); const ld = await getLoadRow(l.id); await notifyShipper(ld.customer_id, 'Bidding deadline approaching', `Bidding on ${l.number} closes within 24 hours.`, { load_id: l.id }); }
  } catch (e) { console.error('[marketplace] refresh failed', e.message); }
};

// ───────────────────────────────────────────────────────── dashboard
Hub.dashboard = async (user, qs = {}) => {
  await Hub.refresh(); const a = await Hub.actor(user); const w = ['1=1']; const r = {};
  if (a.kind === 'shipper') { w.push('l.customer_id = :cu'); r.cu = a.customer_id; }
  if (a.kind === 'transporter') { w.push("(l.status IN ('Open for Bidding','Open') OR EXISTS (SELECT 1 FROM marketplace_bids mb WHERE mb.load_id = l.id AND mb.transporter_id = :mt))"); r.mt = a.transporter_id; }
  if (qs.date_from) { w.push('l.created_at >= :df'); r.df = new Date(qs.date_from); } if (qs.date_to) { const d = new Date(qs.date_to); d.setHours(23, 59, 59); w.push('l.created_at <= :dt'); r.dt = d; }
  if (qs.status) { w.push('l.status = :st'); r.st = qs.status; } if (qs.cargo_category) { w.push('l.cargo_category = :cc'); r.cc = qs.cargo_category; } if (qs.transport_mode) { w.push('l.transport_mode = :tm'); r.tm = qs.transport_mode; }
  if (qs.origin) { w.push('lower(l.origin) LIKE :og'); r.og = `%${S(qs.origin).toLowerCase()}%`; } if (qs.destination) { w.push('lower(l.destination) LIKE :ds'); r.ds = `%${S(qs.destination).toLowerCase()}%`; }
  if (qs.transporter_id) { w.push('EXISTS (SELECT 1 FROM marketplace_bids fb WHERE fb.load_id = l.id AND fb.transporter_id = :ft)'); r.ft = qs.transporter_id; }
  if (qs.award_status) { w.push('EXISTS (SELECT 1 FROM marketplace_awards fa WHERE fa.load_id = l.id AND fa.status = :fas)'); r.fas = qs.award_status; }
  const W = w.join(' AND '); const LS = (sts) => `SUM(CASE WHEN l.status IN (${sts.map((s) => `'${s}'`).join(',')}) THEN 1 ELSE 0 END)`;
  const nw = now(); r.now = nw;
  const c = await one(`SELECT COUNT(*) AS total, ${LS(['Draft'])} AS draft, ${LS(['Published', 'Open for Bidding', 'Open', 'Bidding Closed', 'Under Evaluation', 'Under Negotiation', 'Award Pending Approval', 'Awarded'])} AS published,
    SUM(CASE WHEN l.status IN ('Open for Bidding','Open') AND (l.closes_at IS NULL OR l.closes_at > :now) THEN 1 ELSE 0 END) AS available, ${LS(['Under Negotiation'])} AS negotiation, ${LS(['Awarded'])} AS awarded, ${LS(['Expired'])} AS expired, ${LS(['Cancelled'])} AS cancelled,
    ${LS(['Award Pending Approval'])} AS pending_award FROM marketplace_loads l WHERE ${W}`, r);
  const bidScope = `FROM marketplace_bids b JOIN marketplace_loads l ON l.id = b.load_id WHERE ${W}`;
  const live = "b.status IN ('Submitted','Under Review','Shortlisted','Counteroffer Received','Accepted','Negotiating')";
  const withBids = await one(`SELECT COUNT(DISTINCT l.id) AS c ${bidScope} AND ${live}`, r); const pendingQ = await one(`SELECT COUNT(*) AS c ${bidScope} AND b.status IN ('Submitted','Under Review')`, r);
  const avgQ = await one(`SELECT AVG(COALESCE(b.total_amount,b.amount)) AS v, COUNT(*) AS c ${bidScope} AND b.status NOT IN ('Withdrawn','Rejected','Expired')`, r);
  const cur = await q(`SELECT b.currency AS cur, AVG(COALESCE(b.total_amount,b.amount)) AS v ${bidScope} AND b.status NOT IN ('Withdrawn','Rejected','Expired') GROUP BY b.currency`, r);
  const L = 'FROM marketplace_loads l WHERE ' + W;
  const sec = {
    recent_loads: await q(`SELECT l.id, l.number, l.title, l.origin, l.destination, l.status, l.published_at, l.created_at ${L} AND l.published_at IS NOT NULL ORDER BY l.published_at DESC LIMIT 6`, r),
    latest_bids: await q(`SELECT b.id, b.number, l.number AS load_number, l.id AS load_id, t.name AS transporter, COALESCE(b.total_amount,b.amount) AS total_amount, b.currency, b.status, b.created_at ${bidScope.replace('WHERE', 'JOIN transporters t ON t.id = b.transporter_id WHERE')} ORDER BY b.id DESC LIMIT 6`, r),
    highest_bids: await q(`SELECT l.id, l.number, l.title, COUNT(b.id) AS bids, MAX(COALESCE(b.total_amount,b.amount)) AS highest, MIN(COALESCE(b.total_amount,b.amount)) AS lowest FROM marketplace_loads l JOIN marketplace_bids b ON b.load_id = l.id WHERE ${W} AND ${live} GROUP BY l.id, l.number, l.title ORDER BY bids DESC, highest DESC LIMIT 6`, r),
    deadlines: await q(`SELECT l.id, l.number, l.title, l.closes_at, l.status ${L} AND l.status IN ('Open for Bidding','Open') AND l.closes_at > :now ORDER BY l.closes_at ASC LIMIT 6`, r),
    negotiations: await q(`SELECT n.id, n.number, n.status, l.number AS load_number, l.id AS load_id, t.name AS transporter, n.current_amount, n.currency FROM marketplace_negotiations n JOIN marketplace_loads l ON l.id = n.load_id JOIN transporters t ON t.id = n.transporter_id WHERE ${W} AND n.status IN ('Open','Counteroffer Sent','Counteroffer Received') ORDER BY n.updated_at DESC LIMIT 6`, r),
    pending_awards: a.kind === 'transporter' ? [] : await q(`SELECT a.id, a.number, l.number AS load_number, t.name AS transporter, a.final_amount, a.currency, a.awarded_at FROM marketplace_awards a JOIN marketplace_loads l ON l.id = a.load_id JOIN transporters t ON t.id = a.transporter_id WHERE ${W} AND a.status = 'Pending Approval' ORDER BY a.id DESC LIMIT 6`, r),
    recent_awards: await q(`SELECT a.id, a.number, l.number AS load_number, t.name AS transporter, a.final_amount, a.currency, a.approved_at, a.status FROM marketplace_awards a JOIN marketplace_loads l ON l.id = a.load_id JOIN transporters t ON t.id = a.transporter_id WHERE ${W} AND a.status IN ('Approved','Confirmed') ORDER BY a.id DESC LIMIT 6`, r),
    by_mode: await q(`SELECT l.transport_mode AS label, COUNT(*) AS value ${L} GROUP BY l.transport_mode ORDER BY value DESC`, r),
    by_category: await q(`SELECT COALESCE(l.cargo_category,'Uncategorised') AS label, COUNT(*) AS value ${L} GROUP BY l.cargo_category ORDER BY value DESC`, r),
    by_route: await q(`SELECT l.origin AS origin, l.destination AS destination, COUNT(*) AS value ${L} AND l.origin IS NOT NULL GROUP BY l.origin, l.destination ORDER BY value DESC LIMIT 8`, r),
    by_status: await q(`SELECT l.status AS label, COUNT(*) AS value ${L} GROUP BY l.status ORDER BY value DESC`, r),
    activity: a.kind === 'transporter' ? [] : (await q('SELECT a.id, a.action, a.entity, a.entity_id, a.detail, a.created_at, u.name AS user_name FROM marketplace_audit_logs a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT 15')).map((x) => ({ ...x, detail: J(x.detail, null) })),
  };
  const days = await q(`SELECT l.created_at AS d ${L} AND l.created_at >= :since`, { ...r, since: new Date(Date.now() - 29 * 86400000) });
  const bdays = await q(`SELECT b.created_at AS d ${bidScope} AND b.created_at >= :since`, { ...r, since: new Date(Date.now() - 29 * 86400000) });
  const series = []; for (let i = 29; i >= 0; i--) { const key = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10); series.push({ date: key, loads: 0, bids: 0 }); }
  const idx = {}; series.forEach((s2, i) => { idx[s2.date] = i; }); days.forEach((x) => { const k2 = new Date(x.d).toISOString().slice(0, 10); if (idx[k2] !== undefined) series[idx[k2]].loads++; }); bdays.forEach((x) => { const k2 = new Date(x.d).toISOString().slice(0, 10); if (idx[k2] !== undefined) series[idx[k2]].bids++; });
  const n0 = (v) => Number(v || 0);
  return {
    stats: { total_loads: n0(c.total), draft_loads: n0(c.draft), published_loads: n0(c.published), available_loads: n0(c.available), loads_with_active_bids: n0(withBids.c), pending_quotations: n0(pendingQ.c), loads_under_negotiation: n0(c.negotiation), awarded_loads: n0(c.awarded), expired_loads: n0(c.expired), cancelled_loads: n0(c.cancelled), pending_award_approvals: n0(c.pending_award), average_quotation: avgQ.v === null ? null : money(avgQ.v), quotation_count: n0(avgQ.c), average_by_currency: cur.map((x) => ({ currency: x.cur, value: money(x.v) })) },
    ...sec, series, role: a.kind,
  };
};
Hub.activities = async (user, qs = {}) => { const a = await Hub.actor(user); a.kind !== 'transporter' || fail('Not permitted.', 403); const lim = Math.min(100, parseInt(qs.limit, 10) || 30); return (await q(`SELECT a.id, a.action, a.entity, a.entity_id, a.detail, a.created_at, u.name AS user_name FROM marketplace_audit_logs a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT ${lim}`)).map((x) => ({ ...x, detail: J(x.detail, null) })); };

/** Legacy direct award (customer / partner app flow): mirror it into the award tables so history and the one-active-award rule hold. */
Hub.recordLegacyAward = async (l, b, price, booking, shipment, user, t) => {
  const number = await nextNumber('AWD', 'marketplace_awards', 9000, t);
  const id = await ins('marketplace_awards', { number, load_id: l.id, bid_id: b.id, transporter_id: b.transporter_id, original_amount: Number(b.amount), final_amount: price, currency: b.currency || 'XAF', payment_terms: b.payment_terms || null, pickup_date: b.pickup_date || null, delivery_date: b.delivery_date || null, status: 'Confirmed', active_flag: 1, awarded_by: user ? user.id : null, awarded_at: now(), approved_by: user ? user.id : null, approved_at: now(), booking_id: booking.id, shipment_id: shipment.id, remarks: 'Awarded directly (legacy flow)' }, t);
  await ins('marketplace_status_history', { entity: 'award', entity_id: id, from_status: null, to_status: 'Confirmed', note: 'Awarded directly', user_id: user ? user.id : null }, t);
  await ins('marketplace_status_history', { entity: 'load', entity_id: l.id, from_status: 'Open for Bidding', to_status: 'Awarded', note: `Award ${number}`, user_id: user ? user.id : null }, t);
  await ins('marketplace_assignment_history', { load_id: l.id, award_id: id, event: 'Award approved', to_transporter_id: b.transporter_id, amount: price, reason: 'Direct award', user_id: user ? user.id : null }, t);
};

/** Supporting documents for bids and counteroffers: validated, stored securely, referenced from the bid / offer JSON. */
Hub.uploadSupport = async (user, file) => {
  const a = await Hub.actor(user); needWrite(a); file || fail('Choose a file to upload.');
  const ext = path.extname(file.originalname || '').slice(1).toLowerCase(); ALLOWED.includes(ext) || fail(`File type .${ext || '?'} is not allowed. Allowed: ${ALLOWED.join(', ')}.`);
  file.size > 0 || fail('The file is empty.'); file.size <= 10 * 1024 * 1024 || fail('The file exceeds the 10 MB limit.');
  const sig = MAGIC[ext]; if (sig && !sig.every((byte, i) => file.buffer[i] === byte)) fail('The file content does not match its extension.');
  const stored = `${crypto.randomUUID()}.${ext}`; const dir = path.join(DIR(), 'support'); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, stored), file.buffer);
  await audit(user, 'support.upload', 'document', null, { name: file.originalname, stored });
  return { name: path.basename(file.originalname).slice(0, 200), file: stored, size: file.size };
};
Hub.supportFile = async (user, stored) => {
  await Hub.actor(user); /^[0-9a-f-]{36}\.[a-z0-9]{2,5}$/.test(stored) || fail('Document not found.', 404);
  const p = path.join(DIR(), 'support', stored); fs.existsSync(p) || fail('Document not found.', 404);
  const ref = await one("SELECT id FROM marketplace_bids WHERE documents LIKE :f UNION SELECT id FROM marketplace_counteroffers WHERE documents LIKE :f", { f: `%${stored}%` });
  ref || fail('Document not found.', 404); return { path: p, name: stored };
};
