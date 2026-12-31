'use strict';
/**
 * Shipments Management: lifecycle state machine, assignments, tracking, documents, cancellation / failure / return,
 * proof of delivery and the append-only audit trail. Reuses customers, bookings, transporters, vehicles, drivers,
 * dispatches, invoices; delivery goes through the existing ShipmentDelivered event (fleet release + invoicing).
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const models = require('../models');
const Access = require('../support/Access');

const sq = models.sequelize;
const rows = (sql, r, t) => sq.query(sql, { replacements: r || {}, type: 'SELECT', transaction: t });
const one = async (sql, r, t) => (await rows(sql, r, t))[0] || null;
const run = (sql, r, t) => sq.query(sql, { replacements: r || {}, transaction: t });
const err = (status, message, errors) => Object.assign(new Error(message), { status, errors });
const now = () => new Date();
const ymd = (v) => (v ? String(v).slice(0, 10) : null);
let FAIL_INV = null;   // true once migration 000092 (investigator columns) has run; checked lazily so the app keeps working before `npm run migrate`
const hasInvestigation = async () => { if (FAIL_INV === true) return true; try { const d = await sq.getQueryInterface().describeTable('shipment_failures'); FAIL_INV = !!d.investigator_id || null; } catch (_) { FAIL_INV = null; } return FAIL_INV === true; };
const todayYmd = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };   // server-local calendar day
const UPLOAD_ROOT = path.resolve(__dirname, '..', '..', 'storage', 'app', 'private', 'shipments');

const S = {};
S.STATUSES = ['Draft', 'Created', 'Confirmed', 'Pending Pickup', 'Picked Up', 'Dispatched', 'In Transit', 'Arrived at Hub', 'Out for Delivery', 'Delivered', 'On Hold', 'Delivery Attempted', 'Failed', 'Cancelled', 'Return Initiated', 'Returned', 'Delayed'];
S.TYPES = ['Domestic', 'International', 'Express', 'Freight', 'Container', 'Parcel'];
S.CATEGORIES = ['General Cargo', 'Perishable', 'Fragile', 'Hazardous', 'Heavy / Oversized', 'Electronics', 'Documents', 'Fuel / Liquid'];
S.PRIORITIES = ['Low', 'Normal', 'High', 'Urgent'];
S.MODES = ['Road', 'Rail', 'Sea', 'Air'];
S.SHIPPER_TYPES = ['Individual', 'Business', 'Corporate'];
S.DOC_TYPES = ['Commercial Invoice', 'Packing List', 'Consignment Note', 'E-way Bill', 'Other Supporting Document', 'Proof of Delivery', 'Evidence', 'Cancellation Document'];
S.CANCEL_REASONS = ['Customer Requested Cancellation', 'Duplicate Shipment', 'Incorrect Shipment Information', 'Transporter Unavailable', 'Payment Issue', 'Booking Cancelled', 'Other'];
S.FAIL_REASONS = ['Recipient Unavailable', 'Incorrect Delivery Address', 'Vehicle Breakdown', 'Accident', 'Cargo Damaged', 'Shipment Lost', 'Delivery Refused', 'Customs Issue', 'Documentation Issue', 'Other'];
S.RESOLUTIONS = ['Open', 'Rescheduled', 'Reassigned', 'Return Initiated', 'Resolved', 'Closed'];
S.NEXT_ACTIONS = ['Investigate', 'Reschedule Delivery', 'Reassign Driver', 'Reassign Transporter', 'Correct Delivery Address', 'Return to Warehouse', 'Return to Sender', 'Escalate', 'Cancel Shipment', 'No Further Action'];
S.APPROVERS = ['super_admin', 'operations_manager'];
const TERMINAL = ['Delivered', 'Cancelled', 'Returned'];
const POST_PICKUP = ['Picked Up', 'Dispatched', 'In Transit', 'Arrived at Hub', 'Out for Delivery', 'Delivery Attempted'];
const ACTIVE_SQL = "('Delivered','Cancelled','Returned','Draft')";
const IN_FLIGHT = ['Dispatched', 'In Transit', 'Arrived at Hub', 'Out for Delivery', 'Delivery Attempted', 'Failed', 'Return Initiated'];

/** Legacy statuses written by booking approval / dispatch are folded into the lifecycle. */
const norm = (s) => ({ Pending: 'Confirmed', Delayed: 'In Transit' }[s] || s);
const NEXT = {
  Draft: ['Created', 'Cancelled'],
  Created: ['Confirmed', 'On Hold', 'Cancelled'],
  Confirmed: ['Pending Pickup', 'On Hold', 'Cancelled'],
  'Pending Pickup': ['Picked Up', 'On Hold', 'Failed', 'Cancelled'],
  'Picked Up': ['Dispatched', 'On Hold', 'Failed', 'Cancelled'],
  Dispatched: ['In Transit', 'On Hold', 'Failed', 'Cancelled'],
  'In Transit': ['Arrived at Hub', 'Out for Delivery', 'On Hold', 'Failed', 'Cancelled'],
  'Arrived at Hub': ['In Transit', 'Out for Delivery', 'On Hold', 'Failed', 'Cancelled'],
  'Out for Delivery': ['Delivered', 'Delivery Attempted', 'On Hold', 'Failed', 'Cancelled'],
  'Delivery Attempted': ['Out for Delivery', 'Delivered', 'Failed', 'Return Initiated', 'On Hold', 'Cancelled'],
  'On Hold': ['Created', 'Confirmed', 'Pending Pickup', 'Picked Up', 'Dispatched', 'In Transit', 'Arrived at Hub', 'Out for Delivery', 'Cancelled'],
  Failed: ['Out for Delivery', 'Return Initiated', 'Cancelled'],
  'Return Initiated': ['Returned'],
  Delivered: [], Returned: [], Cancelled: [],
};
// "Delayed" is a flag-like status staff can set on a shipment that is on the road (the customer app shows it red) and resume from by setting In Transit again.
const ON_ROAD = ['Dispatched', 'In Transit', 'Arrived at Hub', 'Out for Delivery'];
S.allowedNext = (from, holdFrom) => { if (from === 'On Hold' && holdFrom) return [norm(holdFrom), 'Cancelled'];   // a held shipment resumes only at the stage it was held from
  const n = NEXT[norm(from)] || []; if (from === 'Delayed') return ['In Transit', ...n]; return ON_ROAD.includes(from) ? [...n, 'Delayed'] : n; };
/** Statuses an operator may set through the plain status form (the rest have dedicated, data-collecting actions). */
const PLAIN = ['Created', 'Confirmed', 'Pending Pickup', 'Picked Up', 'Dispatched', 'In Transit', 'Arrived at Hub', 'Out for Delivery', 'On Hold', 'Delayed'];
const ACTIVITY = { Created: 'Shipment Updated', Confirmed: 'Shipment Confirmed', 'Pending Pickup': 'Pickup Scheduled', 'Picked Up': 'Pickup Confirmed', Dispatched: 'Shipment Dispatched', 'In Transit': 'Transit Update', 'Arrived at Hub': 'Shipment Arrived at Hub', 'Out for Delivery': 'Out for Delivery', 'On Hold': 'Shipment On Hold', Delayed: 'Transit Delay' };
const TRACK_ACTIVITY = { Delay: 'Transit Delay', 'Customs Hold': 'Customs Update', 'Border Crossing': 'Transit Update', Checkpoint: 'Transit Update' };
S.ACTIVITY_TYPES = ['Shipment Created', 'Shipment Updated', 'Shipment Confirmed', 'Pickup Scheduled', 'Transit Update', 'Transit Delay', 'Customs Update', 'Out for Delivery', 'Shipment On Hold', 'Resolution Recorded', 'Booking Linked', 'Transporter Assigned', 'Vehicle Assigned', 'Driver Assigned', 'Pickup Confirmed', 'Shipment Dispatched', 'Location Updated', 'Shipment Arrived at Hub', 'Delivery Attempted', 'Shipment Delivered', 'Shipment Cancelled', 'Cancellation Requested', 'Cancellation Rejected', 'Shipment Failed', 'Return Initiated', 'Shipment Returned', 'Shipment Reopened', 'Delivery Rescheduled', 'Document Uploaded', 'Shipment Deleted'];

const ctxOf = (c) => ({ user: c && c.user ? c.user : null, ip: c && c.ip ? c.ip : null });

// ───────────── audit (append-only: this is the only writer; the DB also rejects UPDATE/DELETE)
async function audit(t, shipmentId, type, c, o = {}) {
  const { user, ip } = ctxOf(c);
  await run(`INSERT INTO shipment_audit_logs (shipment_id, activity_type, previous_status, new_status, description, old_values, new_values, performed_by, user_name, user_role, location, ip_address, document_id, created_at)
    VALUES (:sid,:type,:prev,:next,:desc,:old,:new,:uid,:uname,:role,:loc,:ip,:doc,:at)`, {
    sid: shipmentId, type, prev: o.prev || null, next: o.next || null, desc: String(o.desc || type).slice(0, 500), old: o.old ? JSON.stringify(o.old) : null, new: o.new ? JSON.stringify(o.new) : null,
    uid: user ? user.id : null, uname: user ? user.name : 'System', role: user ? user.role : null, loc: o.location || null, ip, doc: o.doc || null, at: now(),
  }, t);
}
const track = (t, sid, type, c, o) => run('INSERT INTO shipment_tracking_events (shipment_id, event_type, location, latitude, longitude, description, source, occurred_at, recorded_by, created_at) VALUES (:sid,:type,:loc,:lat,:lng,:d,:src,:at,:u,:now)',
  { sid, type, loc: o.location || null, lat: o.latitude || null, lng: o.longitude || null, d: o.description ? String(o.description).slice(0, 500) : null, src: o.source || 'Manual', at: o.at || now(), u: ctxOf(c).user ? ctxOf(c).user.id : null, now: now() }, t);

// ───────────── reference data (everything the forms need, from real records)
S.reference = async () => ({
  statuses: S.STATUSES, nextActions: S.NEXT_ACTIONS, types: S.TYPES, categories: S.CATEGORIES, priorities: S.PRIORITIES, modes: S.MODES, shipperTypes: S.SHIPPER_TYPES, docTypes: S.DOC_TYPES, cancelReasons: S.CANCEL_REASONS, failReasons: S.FAIL_REASONS, resolutions: S.RESOLUTIONS, activityTypes: S.ACTIVITY_TYPES,
  customers: await rows("SELECT id, code, name FROM customers WHERE deleted_at IS NULL AND status = 'Active' ORDER BY name"),
  bookings: await rows(`SELECT b.id, b.number, b.customer_id, b.service, b.origin, b.destination, b.pickup_date, b.cargo_description, b.weight_kg, b.pickup_address, b.delivery_address FROM bookings b
    WHERE b.deleted_at IS NULL AND b.status IN ('Approved','Confirmed') AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.booking_id = b.id AND s.deleted_at IS NULL) ORDER BY b.id DESC LIMIT 200`),
  transporters: await rows("SELECT id, code, name FROM transporters WHERE deleted_at IS NULL AND status = 'Active' AND kyc_status = 'Approved' AND onboarding_status = 'Approved' ORDER BY name"),
  vehicles: await rows(`SELECT id, plate, type, transporter_id FROM vehicles v WHERE deleted_at IS NULL AND status = 'Available' AND verification_status = 'Verified' AND (v.transporter_id IS NULL OR EXISTS (SELECT 1 FROM transporters tt WHERE tt.id = v.transporter_id AND tt.deleted_at IS NULL AND tt.status = 'Active' AND tt.kyc_status = 'Approved' AND tt.onboarding_status = 'Approved')) AND NOT EXISTS (SELECT 1 FROM shipments x WHERE x.vehicle_id = v.id AND x.deleted_at IS NULL AND x.status NOT IN ${ACTIVE_SQL}) ORDER BY plate`),
  drivers: await rows(`SELECT id, code, name, transporter_id FROM drivers d WHERE deleted_at IS NULL AND status = 'Available' AND verification_status = 'Verified' AND (d.transporter_id IS NULL OR EXISTS (SELECT 1 FROM transporters tt WHERE tt.id = d.transporter_id AND tt.deleted_at IS NULL AND tt.status = 'Active' AND tt.kyc_status = 'Approved' AND tt.onboarding_status = 'Approved')) AND NOT EXISTS (SELECT 1 FROM shipments x WHERE x.driver_id = d.id AND x.deleted_at IS NULL AND x.status NOT IN ${ACTIVE_SQL}) ORDER BY name`),
  warehouses: await rows('SELECT id, name FROM warehouses WHERE deleted_at IS NULL ORDER BY name').catch(() => []),
  users: await rows("SELECT id, name FROM users WHERE is_active ORDER BY name").catch(() => []),
});

// ───────────── booking prefill (full booking → shipment form values; read-only)
const BOOKING_TYPE_MAP = { 'Domestic Freight': 'Domestic', 'International Freight': 'International', 'Special Cargo': 'Freight', 'Heavy Transport': 'Freight' };
const CARGO_CAT_MAP = { 'General Cargo': 'General Cargo', Electronics: 'Electronics', 'Food & Beverages': 'Perishable', 'Agricultural Produce': 'Perishable', 'Fuel & Chemicals': 'Fuel / Liquid', Machinery: 'Heavy / Oversized', 'Construction Materials': 'Heavy / Oversized' };
S.bookingPrefill = async (bid) => {
  if (!/^\d+$/.test(String(bid || ''))) throw err(404, 'Booking not found.');
  const b = await one('SELECT * FROM bookings WHERE id = :id AND deleted_at IS NULL', { id: bid });
  if (!b) throw err(404, 'Booking not found.');
  const addr = {}; for (const a of await rows('SELECT * FROM booking_addresses WHERE booking_id = :id ORDER BY id', { id: bid })) addr[a.type] = a;
  const cg = (await one('SELECT * FROM booking_cargo_details WHERE booking_id = :id ORDER BY id DESC LIMIT 1', { id: bid }).catch(() => null)) || {};
  const tr = (await one('SELECT * FROM booking_transport_requirements WHERE booking_id = :id ORDER BY id DESC LIMIT 1', { id: bid }).catch(() => null)) || {};
  const party = (a) => (a ? { name: a.name, company: a.company, phone: a.phone, email: a.email, country: a.country, state: a.state, city: a.city, address: a.address, postal_code: a.postal_code } : {});
  const type = BOOKING_TYPE_MAP[b.booking_type] || (S.TYPES.includes(b.service) ? b.service : null);
  const cat = CARGO_CAT_MAP[cg.category || b.cargo_category] || (cg.fragile ? 'Fragile' : null);
  return {
    id: b.id, number: b.number, customer_id: b.customer_id, status: b.status,
    shipment_type: type, category: cat, priority: S.PRIORITIES.includes(b.priority) ? b.priority : 'Normal',
    expected_pickup_date: ymd(b.pickup_date), expected_delivery_date: ymd(b.expected_delivery_date),
    transport_mode: S.MODES.includes(b.transport_mode || tr.transport_mode) ? (b.transport_mode || tr.transport_mode) : null,
    route: tr.preferred_route || null, pickup_location: b.origin || null, destination: b.destination || null,
    shipper: party(addr.Pickup), consignee: party(addr.Delivery),
    cargo: {
      description: cg.description || b.cargo_description || null, category: cat, packages: cg.packages || b.total_packages || null, weight: cg.weight || b.weight_kg || null, weight_unit: cg.weight_unit || 'kg',
      length: cg.length, width: cg.width, height: cg.height, dim_unit: cg.dim_unit, volume: cg.volume, packaging: cg.packaging, declared_value: cg.declared_value,
      handling: [tr.handling, cg.loading_requirements].filter(Boolean).join('; ') || null, fragile: !!cg.fragile, hazardous: !!cg.hazardous, temperature: cg.temperature || null,
    },
  };
};

// ───────────── dashboard
S.stats = async () => {
  const c = (...st) => `SUM(CASE WHEN status IN (${st.map((x) => `'${x}'`).join(',')}) THEN 1 ELSE 0 END)`;
  const r = await one(`SELECT COUNT(*) total, ${c('Created')} created, ${c('Pending Pickup', 'Pending', 'Confirmed')} pending_pickup, ${c('Picked Up')} picked_up, ${c('Dispatched')} dispatched,
    ${c('In Transit', 'Delayed', 'Arrived at Hub')} in_transit, ${c('Out for Delivery')} out_for_delivery, ${c('Delivered')} delivered, ${c('Cancelled')} cancelled, ${c('Failed')} failed, ${c('On Hold')} on_hold, ${c('Draft')} draft
    FROM shipments WHERE deleted_at IS NULL`);
  return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Number(v || 0)]));
};

// ───────────── listing
const SORT = { number: 's.number', created_at: 's.created_at', shipment_date: 's.shipment_date', expected_delivery_date: 's.expected_delivery_date', status: 's.status', customer: 'c.name', origin: 's.origin', destination: 's.destination', id: 's.id' };
const BASE = `FROM shipments s LEFT JOIN customers c ON c.id = s.customer_id LEFT JOIN bookings b ON b.id = s.booking_id LEFT JOIN transporters t ON t.id = s.transporter_id
  LEFT JOIN vehicles v ON v.id = s.vehicle_id LEFT JOIN drivers d ON d.id = s.driver_id`;
const COLS = `s.id, s.number, s.booking_id, b.number booking_number, s.customer_id, c.name customer_name, COALESCE(s.shipper_name, c.name) shipper_name, COALESCE(s.consignee_name, s.receiver_name) consignee_name,
  s.origin, s.destination, COALESCE(s.shipment_type, s.service) shipment_type, s.service, COALESCE(s.cargo_description, b.cargo_description) cargo_description, s.transporter_id, t.name transporter_name, s.vehicle_id, v.plate vehicle_number,
  s.driver_id, d.name driver_name, s.shipment_date, s.expected_delivery_date, s.eta, s.status, s.priority, s.current_location, s.created_at`;
// escape LIKE wildcards (not strip them) so names such as QA_SHIPMENTS_… are searchable (backslash is the default LIKE escape in PostgreSQL)
const like = (v) => `%${String(v).toLowerCase().replace(/[\\%_]/g, (m) => '\\' + m)}%`;

function listWhere(qs = {}) {
  const w = ['s.deleted_at IS NULL']; const r = {};
  if (qs.q) { r.q = like(qs.q); w.push('(LOWER(s.number) LIKE :q OR LOWER(b.number) LIKE :q OR LOWER(c.name) LIKE :q OR LOWER(t.name) LIKE :q OR LOWER(v.plate) LIKE :q OR LOWER(s.shipper_name) LIKE :q OR LOWER(s.consignee_name) LIKE :q)'); }
  for (const [k, col] of [['number', 's.number'], ['booking', 'b.number'], ['customer', 'c.name'], ['transporter', 't.name'], ['vehicle', 'v.plate']]) if (qs[k]) { r[k] = like(qs[k]); w.push(`LOWER(${col}) LIKE :${k}`); }
  if (qs.status) { r.status = qs.status; w.push(qs.status === 'Pending Pickup' ? "s.status IN ('Pending Pickup','Pending','Confirmed')" : qs.status === 'In Transit' ? "s.status IN ('In Transit','Delayed')" : 's.status = :status'); }
  if (qs.type) { r.type = qs.type; w.push('COALESCE(s.shipment_type, s.service) = :type'); }
  if (qs.origin) { r.origin = like(qs.origin); w.push('LOWER(s.origin) LIKE :origin'); }
  if (qs.destination) { r.destination = like(qs.destination); w.push('LOWER(s.destination) LIKE :destination'); }
  if (qs.from) { r.from = qs.from; w.push('s.shipment_date >= :from'); } if (qs.to) { r.to = qs.to; w.push('s.shipment_date <= :to'); }
  if (qs.eta_from) { r.ef = qs.eta_from; w.push('COALESCE(s.expected_delivery_date, s.eta) >= :ef'); } if (qs.eta_to) { r.et = qs.eta_to; w.push('COALESCE(s.expected_delivery_date, s.eta) <= :et'); }
  const order = `${SORT[qs.sort] || 's.id'} ${String(qs.dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC'}, s.id DESC`;
  return { where: w.join(' AND '), r, order };
}
S.list = async (qs = {}) => {
  const { where, r, order } = listWhere(qs);
  const size = Math.min(100, Math.max(1, Number(qs.size) || 15)); const page = Math.max(1, Number(qs.page) || 1);
  const total = Number((await one(`SELECT COUNT(*) n ${BASE} WHERE ${where}`, r)).n);
  const data = await rows(`SELECT ${COLS} ${BASE} WHERE ${where} ORDER BY ${order} LIMIT ${size} OFFSET ${(page - 1) * size}`, r);
  return { rows: data, total, page, size, pages: Math.max(1, Math.ceil(total / size)) };
};
/** CSV of the shipment list with the same filters/sort as the grid (read-only, capped at 20 000 rows). */
S.listCsv = async (qs = {}) => {
  const { where, r, order } = listWhere(qs);
  const data = await rows(`SELECT ${COLS} ${BASE} WHERE ${where} ORDER BY ${order} LIMIT 20000`, r);
  const q = (v) => '"' + String(v == null ? '' : (v instanceof Date ? v.toISOString().slice(0, 10) : v)).replace(/"/g, '""').replace(/^([=+\-@])/, "'$1") + '"';
  const cols = [['Shipment ID', 'number'], ['Booking ID', 'booking_number'], ['Customer', 'customer_name'], ['Shipper', 'shipper_name'], ['Consignee', 'consignee_name'], ['Origin', 'origin'], ['Destination', 'destination'], ['Type', 'shipment_type'], ['Priority', 'priority'], ['Cargo', 'cargo_description'], ['Transporter', 'transporter_name'], ['Vehicle', 'vehicle_number'], ['Driver', 'driver_name'], ['Ship date', 'shipment_date'], ['Expected pickup', 'expected_pickup_date'], ['Expected delivery', 'expected_delivery_date'], ['Status', 'status'], ['Created', 'created_at']];
  return '\ufeff' + [cols.map((c) => c[0]), ...data.map((d) => cols.map((c) => d[c[1]]))].map((x) => x.map(q).join(',')).join('\r\n');
};

// ───────────── single shipment
const mustShip = async (id, t) => { const s = await one('SELECT * FROM shipments WHERE id = :id AND deleted_at IS NULL', { id }, t); if (!s) throw err(404, 'Shipment not found.'); return s; };
S.exists = (id) => mustShip(id);

S.get = async (id, c) => {
  const s = await one(`SELECT ${COLS}, s.value, s.category, s.transport_mode, s.route, s.est_transit_hours, s.expected_pickup_date, s.last_tracked_at, s.picked_up_at, s.pickup_confirmed_by, s.dispatched_at, s.delivered_at,
    s.receiver_name, s.receiver_phone, s.hold_from_status, s.created_by, s.milestone, c.code customer_code ${BASE} WHERE s.id = :id AND s.deleted_at IS NULL`, { id });
  if (!s) throw err(404, 'Shipment not found.');
  const [addr, items, docs, assignments, attempts, pod, cancels, fails, returns, invoice] = await Promise.all([
    rows('SELECT * FROM shipment_addresses WHERE shipment_id = :id', { id }), rows('SELECT * FROM shipment_items WHERE shipment_id = :id ORDER BY id', { id }),
    rows('SELECT d.id, d.doc_type, d.original_name, d.mime, d.size, d.context, d.created_at, u.name uploaded_by FROM shipment_documents d LEFT JOIN users u ON u.id = d.uploaded_by WHERE d.shipment_id = :id ORDER BY d.id DESC', { id }),
    rows('SELECT a.*, u.name assigned_by_name FROM shipment_assignments a LEFT JOIN users u ON u.id = a.assigned_by WHERE a.shipment_id = :id ORDER BY a.id DESC', { id }),
    rows('SELECT * FROM shipment_delivery_attempts WHERE shipment_id = :id ORDER BY attempt_no', { id }), one('SELECT * FROM shipment_proof_of_deliveries WHERE shipment_id = :id', { id }),
    rows('SELECT * FROM shipment_cancellations WHERE shipment_id = :id ORDER BY id DESC', { id }), (async () => rows((await hasInvestigation()) ? 'SELECT f.*, u.name investigator_name FROM shipment_failures f LEFT JOIN users u ON u.id = f.investigator_id WHERE f.shipment_id = :id ORDER BY f.id DESC' : 'SELECT * FROM shipment_failures WHERE shipment_id = :id ORDER BY id DESC', { id }))(),
    rows('SELECT * FROM shipment_returns WHERE shipment_id = :id ORDER BY id DESC', { id }), one('SELECT id, number, amount, paid FROM invoices WHERE shipment_id = :id AND deleted_at IS NULL', { id }),
  ]);
  const masked = !c || !c.user || !Access.canWrite(c.user);   // read-only roles do not see personal contact details
  const mask = (a) => (masked ? { ...a, phone: a.phone ? a.phone.slice(0, 4) + '•••••' : null, email: a.email ? a.email.replace(/^(.).*(@.*)$/, '$1•••$2') : null } : a);
  const status = norm(s.status);
  return { ...s, lifecycle_status: status, addresses: Object.fromEntries(addr.map((a) => [a.type.toLowerCase(), mask(a)])), items, documents: docs, assignments, attempts, pod, cancellations: cancels, failures: fails, returns, invoice, next_statuses: S.allowedNext(s.status, s.hold_from_status), masked };
};

// ───────────── create / update
const req = (errors, o, keys) => keys.forEach(([k, label]) => { if (o[k] === undefined || o[k] === null || String(o[k]).trim() === '') errors[k] = `${label} is required.`; });
const num = (v) => (v === '' || v === undefined || v === null ? null : Number(v));
const bool = (v) => v === true || v === 'true' || v === '1' || v === 1 || v === 'on';
const isDate = (v) => !v || /^\d{4}-\d{2}-\d{2}/.test(String(v)) && !isNaN(new Date(String(v).slice(0, 10)));

function validate(b, draft) {
  const e = {}; const sh = b.shipper || {}; const co = b.consignee || {}; const it = (b.items && b.items[0]) || b.cargo || {};
  req(e, b, [['customer_id', 'Customer']]);
  if (!draft) {
    req(e, b, [['shipment_type', 'Shipment type'], ['expected_delivery_date', 'Expected delivery date']]);
    for (const [k, l] of [['name', 'Shipper name'], ['phone', 'Shipper contact number'], ['city', 'Shipper city'], ['address', 'Pickup address']]) if (!String(sh[k] || '').trim()) e['shipper.' + k] = `${l} is required.`;
    for (const [k, l] of [['name', 'Consignee name'], ['phone', 'Consignee contact number'], ['city', 'Consignee city'], ['address', 'Delivery address']]) if (!String(co[k] || '').trim()) e['consignee.' + k] = `${l} is required.`;
    if (!String(it.description || '').trim()) e['cargo.description'] = 'Cargo description is required.';
    if (!(Number(it.weight) > 0)) e['cargo.weight'] = 'Total weight must be greater than zero.';
    if (!(Number(it.packages) >= 1)) e['cargo.packages'] = 'Number of packages must be at least 1.';
  } else if (!String(sh.city || b.origin || '').trim() || !String(co.city || b.destination || '').trim()) e['shipper.city'] = 'A draft needs at least an origin and destination city.';
  if (b.shipment_type && !S.TYPES.includes(b.shipment_type)) e.shipment_type = 'Unknown shipment type.';
  if (b.priority && !S.PRIORITIES.includes(b.priority)) e.priority = 'Unknown priority.';
  for (const k of ['shipment_date', 'expected_pickup_date', 'expected_delivery_date']) if (!isDate(b[k])) e[k] = 'Invalid date.';
  if (b.expected_pickup_date && b.expected_delivery_date && ymd(b.expected_delivery_date) < ymd(b.expected_pickup_date)) e.expected_delivery_date = 'Delivery date cannot be before pickup date.';
  for (const [k, v] of Object.entries({ weight: it.weight, packages: it.packages, declared_value: it.declared_value, length: it.length, width: it.width, height: it.height })) if (v !== undefined && v !== '' && v !== null && !(Number(v) >= 0)) e['cargo.' + k] = 'Must be a non-negative number.';
  for (const p of [sh, co]) if (p.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(p.email)) e[(p === sh ? 'shipper' : 'consignee') + '.email'] = 'Invalid email address.';
  if (Object.keys(e).length) throw err(422, 'Please correct the highlighted fields.', e);
}

async function nextNumber(t) {
  for (let i = 0; i < 20; i++) {
    const m = await one('SELECT COALESCE(MAX(id), 0) m FROM shipments', {}, t);
    const n = `TRP-${78000 + Number(m.m) + 1 + i}`;
    if (!(await one('SELECT id FROM shipments WHERE number = :n', { n }, t))) return n;
  }
  throw err(409, 'Could not allocate a unique shipment number. Try again.');
}

async function writeParties(t, id, b) {
  for (const [type, p] of [['Shipper', b.shipper || {}], ['Consignee', b.consignee || {}]]) {
    const v = { sid: id, type, pt: p.party_type || p.type || null, name: String(p.name || '').trim() || '—', co: p.company || null, ph: p.phone || null, em: p.email || null, country: p.country || null, state: p.state || null, city: p.city || null, addr: p.address || null, pc: p.postal_code || null, at: now() };
    const ex = await one('SELECT id FROM shipment_addresses WHERE shipment_id = :sid AND type = :type', v, t);
    if (ex) await run('UPDATE shipment_addresses SET party_type=:pt,name=:name,company=:co,phone=:ph,email=:em,country=:country,state=:state,city=:city,address=:addr,postal_code=:pc,updated_at=:at WHERE id = :id', { ...v, id: ex.id }, t);
    else await run('INSERT INTO shipment_addresses (shipment_id,type,party_type,name,company,phone,email,country,state,city,address,postal_code,created_at,updated_at) VALUES (:sid,:type,:pt,:name,:co,:ph,:em,:country,:state,:city,:addr,:pc,:at,:at)', v, t);
  }
}
async function writeItems(t, id, b) {
  const list = (b.items && b.items.length ? b.items : [b.cargo || {}]).filter((i) => i && String(i.description || '').trim());
  await run('DELETE FROM shipment_items WHERE shipment_id = :id', { id }, t);
  for (const i of list) {
    const vol = num(i.volume) ?? (num(i.length) && num(i.width) && num(i.height) ? +((num(i.length) * num(i.width) * num(i.height)) / (i.dim_unit === 'm' ? 1 : 1e6)).toFixed(3) : null);
    await run(`INSERT INTO shipment_items (shipment_id,description,category,packages,weight,weight_unit,length,width,height,dim_unit,volume,packaging,declared_value,handling,fragile,hazardous,temperature,created_at,updated_at)
      VALUES (:sid,:d,:cat,:p,:w,:wu,:l,:wd,:h,:du,:vol,:pk,:dv,:hd,:fr,:hz,:tp,:at,:at)`, { sid: id, d: String(i.description).slice(0, 255), cat: i.category || null, p: Number(i.packages) || 1, w: Number(i.weight) || 0, wu: i.weight_unit || 'kg', l: num(i.length), wd: num(i.width), h: num(i.height), du: i.dim_unit || 'cm', vol, pk: i.packaging || null, dv: Number(i.declared_value) || 0, hd: i.handling || null, fr: bool(i.fragile), hz: bool(i.hazardous), tp: i.temperature || null, at: now() }, t);
  }
}

S.create = async (b, c) => {
  b = b || {}; const draft = bool(b.draft) || b.status === 'Draft'; validate(b, draft);
  const user = ctxOf(c).user;
  return sq.transaction(async (t) => {
    const cust = await one('SELECT id, name FROM customers WHERE id = :id AND deleted_at IS NULL', { id: b.customer_id }, t); if (!cust) throw err(422, 'Customer not found.', { customer_id: 'Select an existing customer.' });
    let booking = null;
    if (b.booking_id) {
      booking = await one('SELECT * FROM bookings WHERE id = :id AND deleted_at IS NULL', { id: b.booking_id }, t); if (!booking) throw err(422, 'Booking not found.', { booking_id: 'Select an existing booking.' });
      if (String(booking.customer_id) !== String(cust.id)) throw err(422, 'The booking belongs to a different customer.', { booking_id: 'Booking does not belong to the selected customer.' });
      const dup = await one('SELECT number FROM shipments WHERE booking_id = :id AND deleted_at IS NULL', { id: booking.id }, t);
      if (dup) throw err(409, `Booking ${booking.number} already has shipment ${dup.number}.`, { booking_id: `Already linked to ${dup.number}.` });
    }
    const sh = b.shipper || {}; const co = b.consignee || {}; const it = (b.items && b.items[0]) || b.cargo || {}; const number = await nextNumber(t);
    const status = draft ? 'Draft' : 'Created'; const origin = String(b.pickup_location || sh.city || (booking && booking.origin) || '').slice(0, 80); const destination = String(b.destination || co.city || (booking && booking.destination) || '').slice(0, 80);
    await run(`INSERT INTO shipments (number, booking_id, customer_id, service, origin, destination, eta, value, status, shipment_date, shipment_type, category, priority, shipper_name, consignee_name, cargo_description, transport_mode, route, est_transit_hours,
      expected_pickup_date, expected_delivery_date, created_by, branch_id, created_at, updated_at) VALUES (:number,:booking,:cust,:service,:origin,:dest,:eta,:value,:status,:sdate,:type,:cat,:prio,:shipper,:consignee,:cargo,:mode,:route,:hrs,:epd,:edd,:by,:branch,:at,:at)`, {
      number, booking: booking ? booking.id : null, cust: cust.id, service: b.shipment_type || (booking && booking.service) || 'Domestic', origin, dest: destination, eta: ymd(b.expected_delivery_date), value: Number(it.declared_value) || 0, status,
      sdate: ymd(b.shipment_date) || ymd(now().toISOString()), type: b.shipment_type || null, cat: b.category || null, prio: b.priority || 'Normal', shipper: sh.name || null, consignee: co.name || null, cargo: it.description ? String(it.description).slice(0, 255) : null,
      mode: b.transport_mode || null, route: b.route || null, hrs: num(b.est_transit_hours), epd: ymd(b.expected_pickup_date), edd: ymd(b.expected_delivery_date), by: user ? user.id : null, branch: booking ? booking.branch_id || null : null, at: now(),
    }, t);
    const id = (await one('SELECT id FROM shipments WHERE number = :n', { n: number }, t)).id;
    await writeParties(t, id, b); await writeItems(t, id, b);
    await run('INSERT INTO shipment_status_history (shipment_id, from_status, to_status, status_at, remarks, updated_by, created_at) VALUES (:id,NULL,:st,:at,:r,:u,:at)', { id, st: status, at: now(), r: draft ? 'Saved as draft' : 'Shipment created', u: user ? user.id : null }, t);
    await audit(t, id, 'Shipment Created', c, { next: status, desc: `Shipment ${number} ${draft ? 'saved as draft' : 'created'} for ${cust.name}` });
    if (booking) { await audit(t, id, 'Booking Linked', c, { desc: `Linked to booking ${booking.number}` }); await require('./BookingOps').linkShipment(t, booking.id, number, c); }   // booking lifecycle follows (Approved → Confirmed → Shipment Created)
    if (!draft) await track(t, id, 'Created', c, { location: origin, description: 'Shipment created' });
    for (const [kind, key] of [['Transporter', 'transporter_id'], ['Vehicle', 'vehicle_id'], ['Driver', 'driver_id']]) if (b[key]) await assignTx(t, id, kind, b[key], c, true);
    return { id, number, status };
  });
};

const EDITABLE = ['shipment_type', 'category', 'priority', 'shipment_date', 'expected_pickup_date', 'expected_delivery_date', 'transport_mode', 'route', 'est_transit_hours'];
S.update = async (id, b, c) => {
  b = b || {};
  return sq.transaction(async (t) => {
    const s = await mustShip(id, t);
    if (TERMINAL.includes(s.status) || ['Failed', 'Return Initiated'].includes(s.status)) throw err(409, `A ${s.status} shipment can no longer be edited.`);
    const merged = { ...b }; if (!merged.customer_id) merged.customer_id = s.customer_id;
    const hasParties = b.shipper || b.consignee || b.items || b.cargo;
    if (hasParties) validate({ ...merged, shipment_type: merged.shipment_type || s.shipment_type || s.service, expected_delivery_date: merged.expected_delivery_date || s.expected_delivery_date }, s.status === 'Draft');
    else { const e = {}; for (const k of ['shipment_date', 'expected_pickup_date', 'expected_delivery_date']) if (!isDate(b[k])) e[k] = 'Invalid date.'; if (b.shipment_type && !S.TYPES.includes(b.shipment_type)) e.shipment_type = 'Unknown shipment type.'; if (b.priority && !S.PRIORITIES.includes(b.priority)) e.priority = 'Unknown priority.'; if (Object.keys(e).length) throw err(422, 'Please correct the highlighted fields.', e); }
    if (POST_PICKUP.includes(norm(s.status)) && (b.customer_id && String(b.customer_id) !== String(s.customer_id))) throw err(409, 'The customer cannot be changed once cargo has been picked up.');
    const set = {}; const old = {};
    for (const k of EDITABLE) if (b[k] !== undefined) { const v = k.includes('date') ? ymd(b[k]) : (b[k] === '' ? null : b[k]); if (String(v ?? '') !== String(s[k] == null ? '' : (k.includes('date') ? ymd(s[k]) : s[k]))) { old[k] = s[k]; set[k] = v; } }
    if (b.shipper) { set.shipper_name = b.shipper.name || null; set.origin = String(b.pickup_location || b.shipper.city || s.origin).slice(0, 80); }
    if (b.consignee) { set.consignee_name = b.consignee.name || null; set.destination = String(b.destination || b.consignee.city || s.destination).slice(0, 80); }
    if (b.expected_delivery_date) set.eta = ymd(b.expected_delivery_date);
    const it = (b.items && b.items[0]) || b.cargo; if (it && it.description) { set.cargo_description = String(it.description).slice(0, 255); set.value = Number(it.declared_value) || 0; }
    if (b.customer_id && String(b.customer_id) !== String(s.customer_id)) { if (!(await one('SELECT id FROM customers WHERE id = :id AND deleted_at IS NULL', { id: b.customer_id }, t))) throw err(422, 'Customer not found.', { customer_id: 'Select an existing customer.' }); set.customer_id = b.customer_id; }
    for (const k of Object.keys(set)) {   // keep only real changes so the audit diff shows what actually changed
      if (EDITABLE.includes(k)) continue;
      const cur = s[k], nv = set[k];
      const same = k === 'eta' ? ymd(cur) === ymd(nv) : k === 'value' ? Number(cur || 0) === Number(nv || 0) : String(cur ?? '') === String(nv ?? '');
      if (same) delete set[k]; else if (!(k in old)) old[k] = cur;
    }
    if (hasParties) { await writeParties(t, id, b); await writeItems(t, id, b); }
    const keys = Object.keys(set);
    if (keys.length) await run(`UPDATE shipments SET ${keys.map((k) => `${k} = :${k}`).join(', ')}, updated_at = :at WHERE id = :id`, { ...set, at: now(), id }, t);
    await audit(t, id, 'Shipment Updated', c, { prev: s.status, next: s.status, desc: `Shipment details updated${keys.length ? ' (' + keys.join(', ') + ')' : ''}`, old, new: set });
    if (s.status === 'Draft' && bool(b.submit)) { validate({ ...merged, shipper: b.shipper || (await partyObj(t, id, 'Shipper')), consignee: b.consignee || (await partyObj(t, id, 'Consignee')), items: b.items || (await rows('SELECT * FROM shipment_items WHERE shipment_id = :id', { id }, t)), shipment_type: merged.shipment_type || s.shipment_type, expected_delivery_date: merged.expected_delivery_date || s.expected_delivery_date }, false); await applyStatus(t, id, 'Created', c, { remarks: 'Draft submitted' }); }
    return { id, changed: keys };
  });
};
const partyObj = async (t, id, type) => (await one('SELECT * FROM shipment_addresses WHERE shipment_id = :id AND type = :type', { id, type }, t)) || {};

S.remove = async (id, c) => sq.transaction(async (t) => {
  const s = await mustShip(id, t);
  if (s.status !== 'Draft') throw err(409, 'Only draft shipments can be deleted. Cancel the shipment instead.');
  await run('UPDATE shipments SET deleted_at = :at WHERE id = :id', { at: now(), id }, t);
  await audit(t, id, 'Shipment Deleted', c, { prev: 'Draft', desc: `Draft ${s.number} deleted` });
  return { id };
});

// ───────────── state machine
async function releaseFleet(t, vehicleId, driverId) {
  if (vehicleId) await run("UPDATE vehicles SET status = 'Available' WHERE id = :id AND status = 'On Trip'", { id: vehicleId }, t);
  if (driverId) await run("UPDATE drivers SET status = 'Available' WHERE id = :id AND status = 'On Trip'", { id: driverId }, t);
}
/** Mirror the shipment's vehicle/driver into the fleet module's dispatch record once cargo is on the road. */
async function syncDispatch(t, s) {
  if (!s.vehicle_id || !s.driver_id) return;
  const d = await one('SELECT * FROM dispatches WHERE shipment_id = :id', { id: s.id }, t);
  if (d) { if (d.vehicle_id && String(d.vehicle_id) !== String(s.vehicle_id)) await releaseFleet(t, d.vehicle_id, null); if (d.driver_id && String(d.driver_id) !== String(s.driver_id)) await releaseFleet(t, null, d.driver_id); }
  const v = { id: s.id, veh: s.vehicle_id, drv: s.driver_id, tr: s.transporter_id, at: now() };
  if (d) await run("UPDATE dispatches SET vehicle_id=:veh, driver_id=:drv, transporter_id=:tr, status='Assigned', dispatched_at=COALESCE(dispatched_at,:at), updated_at=:at WHERE shipment_id=:id", v, t);
  else await run("INSERT INTO dispatches (shipment_id, vehicle_id, driver_id, transporter_id, status, dispatched_at, created_at, updated_at) VALUES (:id,:veh,:drv,:tr,'Assigned',:at,:at,:at)", v, t);
  await run("UPDATE vehicles SET status = 'On Trip' WHERE id = :id", { id: s.vehicle_id }, t); await run("UPDATE drivers SET status = 'On Trip' WHERE id = :id", { id: s.driver_id }, t);
}
async function closeDispatch(t, s, status) {
  await releaseFleet(t, s.vehicle_id, s.driver_id);
  await run('UPDATE dispatches SET status = :st, completed_at = :at, updated_at = :at WHERE shipment_id = :id AND status = \'Assigned\'', { st: status, at: now(), id: s.id }, t);
}

const NOTIFY = { Confirmed: 'Shipment confirmed', 'Pending Pickup': 'Pickup scheduled', Delayed: 'Shipment delayed', 'Picked Up': 'Cargo picked up', 'In Transit': 'Shipment in transit', 'Arrived at Hub': 'Arrived at hub', 'Out for Delivery': 'Out for delivery', 'Delivery Attempted': 'Delivery attempted', Failed: 'Delivery failed', Cancelled: 'Shipment cancelled', 'Return Initiated': 'Return to sender initiated', Returned: 'Shipment returned', 'On Hold': 'Shipment on hold' };
/** The single place where a shipment's status changes: validates the transition, stamps history, tracking, legacy history and audit. */
async function applyStatus(t, id, to, c, o = {}) {
  const s = await mustShip(id, t); const from = s.status; const user = ctxOf(c).user;
  if (norm(from) === to && !o.force && from !== 'Delayed') throw err(409, `Shipment is already ${to}.`);   // a Delayed shipment resumes by being set to In Transit
  if (!o.bypass && !S.allowedNext(from).includes(to)) throw err(422, `Invalid status change: a ${from} shipment cannot be set to ${to}.`, { status: `Allowed next: ${S.allowedNext(from).join(', ') || 'none'}.` });
  if (from === 'On Hold' && to !== 'Cancelled' && s.hold_from_status && norm(s.hold_from_status) !== to) throw err(422, `A held shipment can only resume at its previous stage (${s.hold_from_status}).`, { status: `Resume at ${s.hold_from_status}.` });
  const set = { status: to }; const at = o.at || now();
  if (!o.location && o.latitude != null && o.longitude != null) o.location = `${Number(o.latitude).toFixed(5)}, ${Number(o.longitude).toFixed(5)}`;   // a bare position still needs a label
  if (to === 'On Hold') set.hold_from_status = from; else if (from === 'On Hold') set.hold_from_status = null;
  if (to === 'Picked Up') {
    if (!String(o.confirmed_by || '').trim()) throw err(422, 'Pickup confirmation is required.', { confirmed_by: 'Enter who confirmed the pickup (shipper contact / driver).' });
    set.picked_up_at = at; set.pickup_confirmed_by = String(o.confirmed_by).slice(0, 160);
  }
  if (to === 'Dispatched') {
    if (!s.transporter_id || !s.vehicle_id || !s.driver_id) throw err(422, 'Assign a transporter, vehicle and driver before dispatch.', { status: 'Transporter, vehicle and driver are all required.' });
    if (!s.picked_up_at) throw err(422, 'Cargo must be picked up before dispatch.');
    set.dispatched_at = at;
  }
  if (o.location) { set.current_location = String(o.location).slice(0, 160); set.last_tracked_at = at; }
  const cols = Object.keys(set);
  await run(`UPDATE shipments SET ${cols.map((k) => `${k} = :${k}`).join(', ')}, updated_at = :now WHERE id = :id`, { ...set, now: now(), id }, t);
  await run('INSERT INTO shipment_status_history (shipment_id, from_status, to_status, status_at, location, remarks, updated_by, evidence_doc_id, created_at) VALUES (:id,:from,:to,:at,:loc,:rem,:u,:doc,:now)', { id, from, to, at, loc: o.location || null, rem: o.remarks ? String(o.remarks).slice(0, 500) : null, u: user ? user.id : null, doc: o.doc || null, now: now() }, t);
  await run('INSERT INTO status_histories (subject_type, subject_id, from_status, to_status, note, user_id, created_at) VALUES (:ty,:id,:from,:to,:note,:u,:now)', { ty: 'App\\Models\\Shipment', id, from, to, note: o.remarks || null, u: user ? user.id : null, now: now() }, t);   // keeps customer-app tracking in sync
  await track(t, id, to, c, { location: o.location, latitude: o.latitude, longitude: o.longitude, description: o.remarks || `Status changed to ${to}`, at });
  await audit(t, id, o.activity || ACTIVITY[to] || 'Shipment Updated', c, { prev: from, next: to, desc: o.description || `Status changed from ${from} to ${to}${o.remarks ? ' — ' + o.remarks : ''}`, location: o.location, doc: o.doc, old: { status: from }, new: { status: to } });
  if (NOTIFY[to] && s.customer_id && t.afterCommit) t.afterCommit(() => Promise.resolve().then(() => require('./Notifier').notify(s.customer_id, 'shipment', NOTIFY[to], `Shipment ${s.number} (${s.origin} → ${s.destination}): ${NOTIFY[to].toLowerCase()}.`, { shipment_id: id, status: to })).catch(() => {}));
  if (to === 'Dispatched') { await syncDispatch(t, { ...s, ...set }); const { dispatchEvent } = require('../utils/serviceKit'); const d = await sq.models.Dispatch.findOne({ where: { shipment_id: id }, transaction: t }); if (d) await dispatchEvent('ShipmentDispatched', d, t); }
  return { ...s, ...set, from };
}

/** Optional latitude/longitude pair from a request body: both or neither, within range. Returns { latitude, longitude } (null when absent). */
const coords = (b) => {
  const has = (v) => v !== undefined && v !== null && String(v).trim() !== ''; const e = {};
  if (!has(b.latitude) && !has(b.longitude)) return { latitude: null, longitude: null };
  if (!has(b.latitude)) e.latitude = 'Latitude is required when longitude is given.'; if (!has(b.longitude)) e.longitude = 'Longitude is required when latitude is given.';
  if (has(b.latitude) && !(Math.abs(Number(b.latitude)) <= 90)) e.latitude = 'Latitude must be between -90 and 90.';
  if (has(b.longitude) && !(Math.abs(Number(b.longitude)) <= 180)) e.longitude = 'Longitude must be between -180 and 180.';
  if (Object.keys(e).length) throw err(422, 'Please correct the highlighted fields.', e);
  return { latitude: Number(b.latitude), longitude: Number(b.longitude) };
};
const LIVE_KEY = 'tracking_live_seconds', LIVE_DEFAULT = 120;
/** Seconds within which a driver position counts as "live" in the customer app (older = stale). Setting kept in push_settings (generic key/text store). */
S.liveSeconds = async () => { try { const r = await one('SELECT value FROM push_settings WHERE key = :k', { k: LIVE_KEY }); const n = r ? parseInt(r.value, 10) : NaN; return n >= 10 && n <= 3600 ? n : LIVE_DEFAULT; } catch (_) { return LIVE_DEFAULT; } };
S.setLiveSeconds = async (v) => {
  const n = Number(v); if (!Number.isInteger(n) || n < 10 || n > 3600) throw err(422, 'The live cutoff must be a whole number of seconds between 10 and 3600.', { live_seconds: 'Enter 10 to 3600.' });
  const t = now(); if (await one('SELECT key FROM push_settings WHERE key = :k', { k: LIVE_KEY })) await run('UPDATE push_settings SET value = :v, updated_at = :t WHERE key = :k', { v: String(n), t, k: LIVE_KEY });
  else await run('INSERT INTO push_settings (key, value, created_at, updated_at) VALUES (:k,:v,:t,:t)', { k: LIVE_KEY, v: String(n), t });
  return { live_seconds: n, default: LIVE_DEFAULT };
};
S.trackingSettings = async () => ({ live_seconds: await S.liveSeconds(), default: LIVE_DEFAULT, simulator_enabled: simOn() });
const simOn = () => process.env.NODE_ENV !== 'production' || process.env.ALLOW_SIMULATED_POSITIONS === '1';
/** QA: record a driver position for a shipment as if the driver app sent it, so the customer map marker, route line and live/stale states can be tested.
 *  recorded_at may be in the past (to test "stale"). Flagged simulated:true. Disabled in production unless ALLOW_SIMULATED_POSITIONS=1. */
S.simulatePosition = async (id, b, c) => {
  if (!simOn()) throw err(403, 'Position simulation is disabled in production.');
  b = b || {}; if (b.latitude === undefined && b.lat !== undefined) b = { ...b, latitude: b.lat, longitude: b.lng };
  const g = coords(b); if (g.latitude == null) throw err(422, 'Latitude and longitude are required.', { latitude: 'Required.', longitude: 'Required.' });
  const at = b.recorded_at ? new Date(b.recorded_at) : now(); if (isNaN(at) || at.getTime() > Date.now() + 60000) throw err(422, 'recorded_at must be a valid time, not in the future.', { recorded_at: 'Invalid date/time.' });
  const speed = b.speed == null || b.speed === '' ? null : Number(b.speed); if (speed !== null && !(speed >= 0 && speed <= 300)) throw err(422, 'Speed must be 0 to 300.', { speed: 'Invalid speed.' });
  return sq.transaction(async (t) => {
    const s = await mustShip(id, t); if (['Draft', ...TERMINAL].includes(norm(s.status))) throw err(409, `Shipment is ${s.status}.`);
    const d = await one('SELECT id, driver_id FROM dispatches WHERE shipment_id = :i ORDER BY id DESC', { i: s.id }, t);
    if (!d) throw err(409, 'This shipment has no dispatch yet, so there is no driver to send a position for.');
    const data = JSON.stringify({ lat: g.latitude, lng: g.longitude, speed, accuracy: b.accuracy == null || b.accuracy === '' ? 10 : Number(b.accuracy), ...(b.heading != null && b.heading !== '' && Number.isFinite(Number(b.heading)) ? { heading: Math.round(Number(b.heading)) } : {}), recorded_at: at.toISOString(), simulated: true });
    await run("INSERT INTO driver_records (driver_id, dispatch_id, kind, status, data, created_at, updated_at) VALUES (:dr,:d,'location','synced',:data,:n,:n)", { dr: d.driver_id || s.driver_id || null, d: d.id, data, n: now() }, t);
    await track(t, s.id, 'GPS Position', c, { latitude: g.latitude, longitude: g.longitude, description: 'Simulated position (QA)', source: 'Simulated', at });
    if (!s.last_tracked_at || new Date(s.last_tracked_at) <= at) await run('UPDATE shipments SET current_location = :l, last_tracked_at = :at WHERE id = :id', { l: `${g.latitude.toFixed(5)}, ${g.longitude.toFixed(5)}`, at, id: s.id }, t);
    const live = await S.liveSeconds(); const age = Math.max(0, Math.round((Date.now() - at.getTime()) / 1000));
    return { id: s.id, latitude: g.latitude, longitude: g.longitude, recorded_at: at.toISOString(), age_seconds: age, freshness: age <= live ? 'live' : 'stale', live_seconds: live };
  });
};

S.changeStatus = async (id, b, c, file) => {
  b = b || {};
  if (!S.STATUSES.includes(b.status)) throw err(422, 'Select a valid status.', { status: 'Unknown status.' });
  if (!PLAIN.includes(b.status)) throw err(422, `"${b.status}" has its own workflow: use the ${{ Delivered: 'Deliver', 'Delivery Attempted': 'Delivery Attempt', Failed: 'Report Failure', Cancelled: 'Cancel', 'Return Initiated': 'Return', Returned: 'Return', Draft: 'Draft' }[b.status]} action.`, { status: 'Use the dedicated action.' });
  if (!isDate(b.status_at)) throw err(422, 'Invalid update date.', { status_at: 'Invalid date/time.' });
  const geo = coords(b);
  if (['On Hold', 'Picked Up', 'Delayed'].includes(b.status) && !String(b.remarks || '').trim()) throw err(422, 'Remarks are required for this update.', { remarks: 'Remarks are required.' });
  return sq.transaction(async (t) => {
    const doc = file ? await saveDoc(t, id, file, file.doc_type || 'Evidence', c, 'Status Update') : null;
    let location = b.location;
    if (b.warehouse_id) { const w = await one('SELECT name FROM warehouses WHERE id = :id AND deleted_at IS NULL', { id: b.warehouse_id }, t); if (!w) throw err(422, 'Warehouse not found.', { warehouse_id: 'Select an existing warehouse.' }); location = w.name; }
    const r = await applyStatus(t, id, b.status, c, { at: b.status_at ? new Date(b.status_at) : now(), location, latitude: geo.latitude, longitude: geo.longitude, remarks: b.remarks, confirmed_by: b.confirmed_by, doc });
    return { id, status: b.status, previous: r.from };
  });
};

/** Record verified international movement on the shipment timeline. A departure recorded by
 * an assigned international leg is an operational source event, so it can advance early-stage
 * shipment states directly to In Transit while still using the normal history/audit pipeline. */
S.recordInternationalProgress = async (id, { status, location, remarks, description } = {}, c) => {
  if (!['In Transit', 'Arrived at Hub'].includes(status)) throw err(422, 'Unsupported international shipment milestone.');
  return sq.transaction(async (t) => {
    const s = await mustShip(id, t);
    const terminal = ['Delivered', 'Cancelled', 'Returned', 'Failed'];
    if (terminal.includes(s.status) || s.status === 'On Hold') return { id, status: s.status, unchanged: true };
    const rank = (x) => ['Draft', 'Created', 'Confirmed', 'Pending Pickup', 'Picked Up', 'Dispatched', 'In Transit', 'Arrived at Hub', 'Out for Delivery'].indexOf(x);
    if (rank(s.status) >= rank(status)) return { id, status: s.status, unchanged: true };
    const result = await applyStatus(t, id, status, c, { bypass: true, location, remarks, description, activity: 'International Transit' });
    return { id, status, previous: result.from };
  });
};

S.lifecycle = async (id) => {
  const s = await mustShip(id); const history = await rows('SELECT h.*, u.name updated_by_name FROM shipment_status_history h LEFT JOIN users u ON u.id = h.updated_by WHERE h.shipment_id = :id ORDER BY h.id', { id });
  const flow = ['Draft', 'Created', 'Confirmed', 'Pending Pickup', 'Picked Up', 'Dispatched', 'In Transit', 'Arrived at Hub', 'Out for Delivery', 'Delivered'];
  return { status: s.status, lifecycle_status: norm(s.status), flow, reached: flow.filter((f) => history.some((h) => h.to_status === f)), next_statuses: S.allowedNext(s.status, s.hold_from_status), alternatives: ['On Hold', 'Delivery Attempted', 'Failed', 'Cancelled', 'Return Initiated', 'Returned'], history };
};

// ───────────── assignments
async function assignTx(t, id, kind, refId, c, initial) {
  const s = await mustShip(id, t); const st = norm(s.status);
  if (['Delivered', 'Cancelled', 'Returned', 'Return Initiated'].includes(st)) throw err(409, `Cannot change assignments of a ${s.status} shipment.`);
  const col = { Transporter: 'transporter_id', Vehicle: 'vehicle_id', Driver: 'driver_id' }[kind]; const f = {}; let label; const key = kind.toLowerCase() + '_id';
  if (kind === 'Transporter') {
    const x = await one('SELECT id, name, status, kyc_status, onboarding_status FROM transporters WHERE id = :id AND deleted_at IS NULL', { id: refId }, t); if (!x) throw err(422, 'Transporter not found.', { [key]: 'Select an existing transporter.' });
    if (x.status !== 'Active' || x.kyc_status !== 'Approved' || x.onboarding_status !== 'Approved') throw err(422, `${x.name} is not eligible: the transporter must be Active with approved KYC.`, { [key]: `Status ${x.status}, KYC ${x.kyc_status}.` });
    if (s.vehicle_id) { const v = await one('SELECT transporter_id FROM vehicles WHERE id = :id', { id: s.vehicle_id }, t); if (v && v.transporter_id && String(v.transporter_id) !== String(x.id)) { f.vehicle_id = null; if (['Dispatched', 'In Transit', 'Arrived at Hub', 'Out for Delivery'].includes(st)) throw err(409, 'The shipment is on the road; reassign the vehicle first.'); } }
    label = x.name;
  } else if (kind === 'Vehicle') {
    await require('./VehicleClasses').assertFits(s.booking_id, refId, t);
    const x = await one('SELECT id, plate, status, verification_status, transporter_id FROM vehicles WHERE id = :id AND deleted_at IS NULL', { id: refId }, t); if (!x) throw err(422, 'Vehicle not found.', { [key]: 'Select an existing vehicle.' });
    if (x.verification_status !== 'Verified') throw err(422, `Vehicle ${x.plate} is not verified (${x.verification_status}).`, { [key]: 'Vehicle is not verified.' });
    if (String(s.vehicle_id) !== String(x.id) && x.status !== 'Available') throw err(422, `Vehicle ${x.plate} is ${x.status}, not available.`, { [key]: `Vehicle is ${x.status}.` });
    if (s.transporter_id && x.transporter_id && String(x.transporter_id) !== String(s.transporter_id)) throw err(422, `Vehicle ${x.plate} does not belong to the assigned transporter.`, { [key]: 'Vehicle belongs to a different transporter.' });
    const busy = await one(`SELECT number FROM shipments WHERE vehicle_id = :v AND id <> :id AND deleted_at IS NULL AND status NOT IN ${ACTIVE_SQL} LIMIT 1`, { v: x.id, id }, t); if (busy) throw err(422, `Vehicle ${x.plate} is already assigned to shipment ${busy.number}.`, { [key]: `Already assigned to ${busy.number}.` });
    if (!s.transporter_id && x.transporter_id) {   // the vehicle's owner becomes the transporter: it must pass the same eligibility check as a direct assignment
      const o = await one('SELECT id, name, status, kyc_status, onboarding_status FROM transporters WHERE id = :id AND deleted_at IS NULL', { id: x.transporter_id }, t);
      if (!o || o.status !== 'Active' || o.kyc_status !== 'Approved' || o.onboarding_status !== 'Approved') throw err(422, `Vehicle ${x.plate} belongs to ${o ? o.name : 'a transporter'} that is not eligible (must be Active with approved KYC).`, { [key]: 'Vehicle owner is not an eligible transporter.' });
      f.transporter_id = x.transporter_id;
    }
    label = x.plate;
  } else {
    const x = await one('SELECT id, name, status, verification_status, transporter_id FROM drivers WHERE id = :id AND deleted_at IS NULL', { id: refId }, t); if (!x) throw err(422, 'Driver not found.', { [key]: 'Select an existing driver.' });
    if (x.verification_status !== 'Verified') throw err(422, `Driver ${x.name} is not verified (${x.verification_status}).`, { [key]: 'Driver is not verified.' });
    if (String(s.driver_id) !== String(x.id) && x.status !== 'Available') throw err(422, `Driver ${x.name} is ${x.status}, not available.`, { [key]: `Driver is ${x.status}.` });
    if (s.transporter_id && x.transporter_id && String(x.transporter_id) !== String(s.transporter_id)) throw err(422, `Driver ${x.name} belongs to a different transporter.`, { [key]: 'Driver belongs to a different transporter.' });
    const busy = await one(`SELECT number FROM shipments WHERE driver_id = :d AND id <> :id AND deleted_at IS NULL AND status NOT IN ${ACTIVE_SQL} LIMIT 1`, { d: x.id, id }, t); if (busy) throw err(422, `Driver ${x.name} is already assigned to shipment ${busy.number}.`, { [key]: `Already assigned to ${busy.number}.` });
    label = x.name;
  }
  if (String(s[col]) === String(refId)) { if (initial) return; throw err(409, `${kind} is already assigned.`); }
  f[col] = refId;
  await run(`UPDATE shipments SET ${Object.keys(f).map((k) => `${k} = :${k}`).join(', ')}, updated_at = :at WHERE id = :id`, { ...f, at: now(), id }, t);
  await run('UPDATE shipment_assignments SET active = :f, released_at = :at WHERE shipment_id = :id AND kind = :k AND active = :tr', { f: false, tr: true, at: now(), id, k: kind }, t);
  await run('INSERT INTO shipment_assignments (shipment_id, kind, ref_id, label, active, assigned_by, created_at, updated_at) VALUES (:id,:k,:ref,:label,:tr,:u,:at,:at)', { id, k: kind, ref: refId, label, tr: true, u: ctxOf(c).user ? ctxOf(c).user.id : null, at: now() }, t);
  if (f.vehicle_id === null) await run('UPDATE shipment_assignments SET active = :f, released_at = :at WHERE shipment_id = :id AND kind = \'Vehicle\' AND active = :tr', { f: false, tr: true, at: now(), id }, t);
  await audit(t, id, `${kind} Assigned`, c, { prev: s.status, next: s.status, desc: `${kind} ${s[col] ? 're' : ''}assigned: ${label}`, old: { [col]: s[col] }, new: { [col]: refId } });
  if (['Dispatched', 'In Transit', 'Arrived at Hub', 'Out for Delivery', 'Delivery Attempted'].includes(st)) await syncDispatch(t, { ...s, ...f });
  if (s.status === 'Failed') await run("UPDATE shipment_failures SET resolution_status = 'Reassigned' WHERE shipment_id = :id AND resolution_status = 'Open'", { id }, t);
}
S.assign = async (id, kind, refId, c) => { const sh = await one('SELECT booking_id FROM shipments WHERE id = :id', { id }); if (sh && sh.booking_id) await require('./Wallets').assertPaid(sh.booking_id); return S.assign0(id, kind, refId, c); };
S.assign0 = (id, kind, refId, c) => { if (!refId) return Promise.reject(err(422, `${kind} is required.`, { [kind.toLowerCase() + '_id']: `Select a ${kind.toLowerCase()}.` })); return sq.transaction(async (t) => { await assignTx(t, id, kind, refId, c); return { id, kind, ref_id: refId }; }); };

// ───────────── tracking
S.tracking = async (id) => {
  const s = await one(`SELECT s.id, s.number, s.status, s.origin, s.destination, s.current_location, s.last_tracked_at, s.picked_up_at, s.pickup_confirmed_by, s.dispatched_at, s.delivered_at, COALESCE(s.expected_delivery_date, s.eta) eta, t.name transporter, v.plate vehicle, d.name driver, d.phone driver_phone
    FROM shipments s LEFT JOIN transporters t ON t.id = s.transporter_id LEFT JOIN vehicles v ON v.id = s.vehicle_id LEFT JOIN drivers d ON d.id = s.driver_id WHERE s.id = :id AND s.deleted_at IS NULL`, { id });
  if (!s) throw err(404, 'Shipment not found.');
  const events = await rows('SELECT e.*, u.name recorded_by_name FROM shipment_tracking_events e LEFT JOIN users u ON u.id = e.recorded_by WHERE e.shipment_id = :id ORDER BY e.occurred_at DESC, e.id DESC', { id });
  // Real GPS fixes recorded by the driver app against this shipment's dispatch (no simulated positions).
  const fixes = await rows("SELECT r.id, r.data, r.created_at FROM driver_records r JOIN dispatches d ON d.id = r.dispatch_id WHERE d.shipment_id = :id AND r.kind = 'location' ORDER BY r.id DESC LIMIT 50", { id }).catch(() => []);
  const gps = fixes.map((f) => { let d = f.data; try { if (typeof d === 'string') d = JSON.parse(d); } catch (_) { d = null; } return d && d.lat != null ? { id: 'gps' + f.id, event_type: 'GPS Position', location: null, latitude: d.lat, longitude: d.lng, description: d.speed != null ? 'Speed ' + d.speed : null, source: 'GPS', occurred_at: d.recorded_at || d.at || f.created_at } : null; }).filter(Boolean);
  const all = events.concat(gps).sort((a, b) => String(b.occurred_at).localeCompare(String(a.occurred_at)));
  return { ...s, delivery_status: norm(s.status), gps: gps[0] || null, source: gps.length ? 'Manual events plus GPS fixes from the driver app' : 'Manual tracking events (no GPS fixes received from the driver app for this shipment)', events: all };
};
S.addTracking = async (id, b, c) => {
  b = b || {}; const e = {};
  if (!String(b.location || '').trim()) e.location = 'Current location is required.';
  if (!isDate(b.occurred_at)) e.occurred_at = 'Invalid date/time.';
  if (b.latitude && !(Math.abs(Number(b.latitude)) <= 90)) e.latitude = 'Latitude must be between -90 and 90.'; if (b.longitude && !(Math.abs(Number(b.longitude)) <= 180)) e.longitude = 'Longitude must be between -180 and 180.';
  if (Object.keys(e).length) throw err(422, 'Please correct the highlighted fields.', e);
  return sq.transaction(async (t) => {
    const s = await mustShip(id, t); if (['Draft', ...TERMINAL].includes(norm(s.status))) throw err(409, `Tracking cannot be updated for a ${s.status} shipment.`);
    const at = b.occurred_at ? new Date(b.occurred_at) : now();
    await track(t, id, b.event_type || 'Location Update', c, { location: b.location, latitude: num(b.latitude), longitude: num(b.longitude), description: b.description, at });
    await run('UPDATE shipments SET current_location = :l, last_tracked_at = :at, updated_at = :now WHERE id = :id', { l: String(b.location).slice(0, 160), at, now: now(), id }, t);
    await audit(t, id, TRACK_ACTIVITY[b.event_type] || 'Location Updated', c, { prev: s.status, next: s.status, desc: `${b.event_type && b.event_type !== 'Location Update' ? b.event_type + ' — ' : ''}Location updated: ${b.location}${b.description ? ' — ' + b.description : ''}`, location: b.location, old: { current_location: s.current_location }, new: { current_location: b.location } });
    return { id, location: b.location };
  });
};

// ───────────── documents (validated by size, extension, declared type and file signature)
const SIGS = { pdf: (b) => b.slice(0, 4).toString() === '%PDF', png: (b) => b.slice(0, 8).toString('hex') === '89504e470d0a1a0a', jpg: (b) => b[0] === 0xff && b[1] === 0xd8, jpeg: (b) => b[0] === 0xff && b[1] === 0xd8 };
const MIME = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg' };
S.MAX_UPLOAD = 8 * 1024 * 1024;
async function saveDoc(t, id, file, docType, c, context) {
  if (!S.DOC_TYPES.includes(docType)) throw err(422, 'Select a valid document type.', { doc_type: 'Unknown document type.' });
  if (!file || !file.buffer || !file.size) throw err(422, 'Choose a file to upload.', { file: 'File is required.' });
  if (file.size > S.MAX_UPLOAD) throw err(422, 'File is too large (max 8 MB).', { file: 'Maximum size is 8 MB.' });
  const ext = path.extname(file.originalname || '').slice(1).toLowerCase();
  if (!MIME[ext]) throw err(422, 'Only PDF, JPG and PNG files are accepted.', { file: 'Unsupported file type.' });
  if (!SIGS[ext](file.buffer) || (file.mimetype && file.mimetype !== MIME[ext] && file.mimetype !== 'application/octet-stream')) throw err(422, 'The file content does not match its type.', { file: 'Corrupt or mislabelled file.' });
  const rel = path.join(String(id), crypto.randomBytes(24).toString('hex') + '.' + ext); const dest = path.join(UPLOAD_ROOT, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, file.buffer);
  const orig = path.basename(file.originalname).replace(/[^\w.\- ()]/g, '_').slice(0, 200);
  await run('INSERT INTO shipment_documents (shipment_id, doc_type, original_name, path, mime, size, context, uploaded_by, created_at, updated_at) VALUES (:id,:dt,:n,:p,:m,:sz,:ctx,:u,:at,:at)', { id, dt: docType, n: orig, p: rel.replace(/\\/g, '/'), m: MIME[ext], sz: file.size, ctx: context || null, u: ctxOf(c).user ? ctxOf(c).user.id : null, at: now() }, t);
  return (await one('SELECT id FROM shipment_documents WHERE path = :p', { p: rel.replace(/\\/g, '/') }, t)).id;
}
S.documents = async (id) => { await mustShip(id); return rows('SELECT d.id, d.doc_type, d.original_name, d.mime, d.size, d.context, d.created_at, u.name uploaded_by FROM shipment_documents d LEFT JOIN users u ON u.id = d.uploaded_by WHERE d.shipment_id = :id ORDER BY d.id DESC', { id }); };
S.addDocument = (id, docType, file, c) => sq.transaction(async (t) => {
  await mustShip(id, t); const doc = await saveDoc(t, id, file, docType, c, 'Upload');
  await audit(t, id, 'Document Uploaded', c, { desc: `${docType} uploaded: ${file.originalname}`, doc }); return { id: doc };
});
S.documentFile = async (docId) => {
  const d = await one('SELECT d.* FROM shipment_documents d JOIN shipments s ON s.id = d.shipment_id WHERE d.id = :id AND s.deleted_at IS NULL', { id: docId }); if (!d) throw err(404, 'Document not found.');
  const file = path.resolve(UPLOAD_ROOT, d.path); if (!file.startsWith(UPLOAD_ROOT + path.sep) || !fs.existsSync(file)) throw err(404, 'Document file is missing.');
  return { file, name: d.original_name, mime: d.mime };
};

// ───────────── cancellation / failure / delivery attempt / delivery / return / reopen
const oneOf = (v, list, label, key) => { if (!list.includes(v)) throw err(422, `Select a valid ${label}.`, { [key]: `Select a valid ${label}.` }); };
const needOther = (reason, notes) => { if (reason === 'Other' && !String(notes || '').trim()) throw err(422, 'Please describe the reason.', { notes: 'Details are required when the reason is "Other".' }); };

async function doCancel(t, s, cancelId, c, o) {
  const inv = await one('SELECT id, amount, paid FROM invoices WHERE shipment_id = :id AND deleted_at IS NULL', { id: s.id }, t);
  const refund = inv && Number(inv.paid) > 0;   // only flags the eligible refund; the payment module issues any refund itself — no payment rows are invented here
  await run('UPDATE shipment_cancellations SET status = \'Approved\', decided_by = :u, decided_at = :at, invoice_id = :inv, refund_status = :rs, refund_amount = :ra, updated_at = :at WHERE id = :cid',
    { u: ctxOf(c).user ? ctxOf(c).user.id : null, at: now(), inv: inv ? inv.id : null, rs: refund ? 'Review Required' : 'Not Applicable', ra: refund ? Number(inv.paid) : 0, cid: cancelId }, t);
  await closeDispatch(t, s, 'Cancelled');
  await applyStatus(t, s.id, 'Cancelled', c, { remarks: o.reason + (o.notes ? ': ' + o.notes : ''), activity: 'Shipment Cancelled', description: `Shipment cancelled — ${o.reason}${refund ? ` (refund review: ${inv.paid} paid on invoice)` : ''}` });
}
S.cancel = async (id, b, c, file) => {
  b = b || {}; oneOf(b.reason, S.CANCEL_REASONS, 'cancellation reason', 'reason'); needOther(b.reason, b.notes);
  return sq.transaction(async (t) => {
    const s = await mustShip(id, t); const st = norm(s.status);
    if (!S.allowedNext(s.status).includes('Cancelled')) throw err(422, `A ${s.status} shipment cannot be cancelled.`);
    if (await one("SELECT id FROM shipment_cancellations WHERE shipment_id = :id AND status = 'Pending'", { id }, t)) throw err(409, 'A cancellation request is already pending for this shipment.');
    const user = ctxOf(c).user; const approver = user && S.APPROVERS.includes(user.role);
    await run('INSERT INTO shipment_cancellations (shipment_id, reason, notes, status, requested_by, created_at, updated_at) VALUES (:id,:r,:n,\'Pending\',:u,:at,:at)', { id, r: b.reason, n: b.notes || null, u: user ? user.id : null, at: now() }, t);
    const cid = (await one('SELECT MAX(id) m FROM shipment_cancellations WHERE shipment_id = :id', { id }, t)).m;
    if (file) await saveDoc(t, id, file, 'Cancellation Document', c, 'Cancellation');
    if (POST_PICKUP.includes(st) && !approver) { await audit(t, id, 'Cancellation Requested', c, { prev: s.status, next: s.status, desc: `Cancellation requested — ${b.reason}` }); return { id, pending: true, status: s.status }; }
    await doCancel(t, s, cid, c, b); return { id, pending: false, status: 'Cancelled' };
  });
};
S.decideCancel = async (cid, b, c) => {
  b = b || {}; if (!['approve', 'reject'].includes(b.decision)) throw err(422, 'Decision must be approve or reject.', { decision: 'approve or reject' });
  if (!c.user || !S.APPROVERS.includes(c.user.role)) throw err(403, 'You are not authorised to decide cancellation requests.');
  return sq.transaction(async (t) => {
    const x = await one("SELECT * FROM shipment_cancellations WHERE id = :id AND status = 'Pending'", { id: cid }, t); if (!x) throw err(404, 'Pending cancellation request not found.');
    const s = await mustShip(x.shipment_id, t);
    if (b.decision === 'reject') { await run("UPDATE shipment_cancellations SET status='Rejected', decided_by=:u, decided_at=:at, updated_at=:at WHERE id=:id", { u: c.user.id, at: now(), id: cid }, t); await audit(t, s.id, 'Cancellation Rejected', c, { prev: s.status, next: s.status, desc: `Cancellation request rejected${b.notes ? ' — ' + b.notes : ''}` }); return { id: s.id, status: s.status }; }
    await doCancel(t, s, cid, c, x); return { id: s.id, status: 'Cancelled' };
  });
};

/** Finance confirms a refund was actually paid out through the payment channel; the reference is stored and audited. Invoices/payments are not altered. */
S.settleRefund = async (cid, b, c) => {
  b = b || {}; if (!String(b.reference || '').trim()) throw err(422, 'Enter the refund transaction reference.', { reference: 'Reference is required.' });
  const done = await sq.transaction(async (t) => {
    const x = await one("SELECT * FROM shipment_cancellations WHERE id = :id AND status = 'Approved' AND refund_status = 'Review Required'", { id: cid }, t); if (!x) throw err(404, 'No refund awaiting settlement for this cancellation.');
    await run("UPDATE shipment_cancellations SET refund_status='Refunded', refund_reference=:r, refunded_at=:at, refunded_by=:u, updated_at=:at WHERE id=:id", { r: String(b.reference).slice(0, 80), at: now(), u: c.user.id, id: cid }, t);
    await audit(t, x.shipment_id, 'Shipment Updated', c, { desc: `Refund of ${x.refund_amount} settled (ref ${b.reference})`, old: { refund_status: 'Review Required' }, new: { refund_status: 'Refunded', refund_reference: b.reference } });
    return { id: x.shipment_id, refund_status: 'Refunded', _amount: Number(x.refund_amount) };
  });
  const sh = await one('SELECT s.customer_id, s.booking_id, b.currency FROM shipments s LEFT JOIN bookings b ON b.id = s.booking_id WHERE s.id = :id', { id: done.id });
  if (sh) await require('./Wallets').testMove('customer', sh.customer_id, 'credit', done._amount, sh.currency || 'XAF', { bookingId: sh.booking_id, source: 'refund', reference: String(b.reference).slice(0, 80), note: 'Refund of cancelled shipment' });
  const { _amount, ...out } = done; return out;
};

S.reportFailure = async (id, b, c, file) => {
  b = b || {}; oneOf(b.reason, S.FAIL_REASONS, 'failure reason', 'reason'); needOther(b.reason, b.notes);
  return sq.transaction(async (t) => {
    const doc = file ? await saveDoc(t, id, file, 'Evidence', c, 'Failure') : null;
    await applyStatus(t, id, 'Failed', c, { remarks: b.reason + (b.notes ? ': ' + b.notes : ''), location: b.location, activity: 'Shipment Failed', description: `Shipment failed — ${b.reason}`, doc });
    await run('INSERT INTO shipment_failures (shipment_id, failure_type, notes, reported_by, resolution_status, created_at, updated_at) VALUES (:id,:r,:n,:u,\'Open\',:at,:at)', { id, r: b.reason, n: b.notes || null, u: ctxOf(c).user ? ctxOf(c).user.id : null, at: now() }, t);
    const s = await mustShip(id, t); await closeDispatch(t, s, 'Failed');
    return { id, status: 'Failed' };
  });
};

S.deliveryAttempt = async (id, b, c, file) => {
  b = b || {}; oneOf(b.reason, S.FAIL_REASONS, 'reason', 'reason'); needOther(b.reason, b.notes);
  if (!isDate(b.reschedule_date)) throw err(422, 'Invalid reschedule date.', { reschedule_date: 'Invalid date.' });
  if (b.reschedule_date && ymd(b.reschedule_date) < todayYmd()) throw err(422, 'The reschedule date cannot be in the past.', { reschedule_date: 'Choose today or a later date.' });
  return sq.transaction(async (t) => {
    const doc = file ? await saveDoc(t, id, file, 'Evidence', c, 'Delivery Attempt') : null;
    const n = Number((await one('SELECT COUNT(*) n FROM shipment_delivery_attempts WHERE shipment_id = :id', { id }, t)).n) + 1;
    await applyStatus(t, id, 'Delivery Attempted', c, { remarks: `Attempt ${n}: ${b.reason}${b.notes ? ' — ' + b.notes : ''}`, location: b.location, activity: 'Delivery Attempted', doc });   // a failed attempt never cancels the shipment
    await run('INSERT INTO shipment_delivery_attempts (shipment_id, attempt_no, attempted_at, outcome, reason, notes, reschedule_date, recorded_by, created_at) VALUES (:id,:n,:at,\'Failed\',:r,:nt,:rd,:u,:at)', { id, n, at: now(), r: b.reason, nt: b.notes || null, rd: ymd(b.reschedule_date), u: ctxOf(c).user ? ctxOf(c).user.id : null }, t);
    if (b.reschedule_date) await run('UPDATE shipments SET expected_delivery_date = :d, eta = :d WHERE id = :id', { d: ymd(b.reschedule_date), id }, t);
    return { id, attempt_no: n, status: 'Delivery Attempted', suggest_failure: n >= 3 };
  });
};

S.reschedule = async (id, b, c) => {
  b = b || {}; if (!b.date || !isDate(b.date)) throw err(422, 'Choose the new delivery date.', { date: 'A valid date is required.' });
  if (ymd(b.date) < todayYmd()) throw err(422, 'The new delivery date cannot be in the past.', { date: 'Choose today or a later date.' });
  return sq.transaction(async (t) => {
    const s = await mustShip(id, t); if (!['Failed', 'Delivery Attempted'].includes(s.status)) throw err(422, 'Only failed or attempted deliveries can be rescheduled.');
    if (s.status === 'Failed') { const sv = await one('SELECT * FROM shipments WHERE id = :id', { id }, t); if (!sv.transporter_id || !sv.vehicle_id || !sv.driver_id) throw err(422, 'Reassign a transporter, vehicle and driver before rescheduling.'); await syncDispatch(t, sv); }
    await run('UPDATE shipments SET expected_delivery_date = :d, eta = :d WHERE id = :id', { d: ymd(b.date), id }, t);
    if (s.status === 'Failed') { await applyStatus(t, id, 'Out for Delivery', c, { remarks: b.remarks || 'Delivery rescheduled', activity: 'Delivery Rescheduled', description: `Delivery rescheduled to ${ymd(b.date)}` }); await run("UPDATE shipment_failures SET resolution_status = 'Rescheduled' WHERE shipment_id = :id AND resolution_status IN ('Open','Reassigned')", { id }, t); }
    else await audit(t, id, 'Delivery Rescheduled', c, { prev: s.status, next: s.status, desc: `Delivery rescheduled to ${ymd(b.date)}`, old: { expected_delivery_date: s.expected_delivery_date }, new: { expected_delivery_date: ymd(b.date) } });
    return { id, expected_delivery_date: ymd(b.date) };
  });
};

S.deliver = async (id, b, c, file) => {
  b = b || {}; const e = {};
  if (!String(b.receiver_name || '').trim()) e.receiver_name = 'Receiver name is required for proof of delivery.';
  if (!isDate(b.delivered_at)) e.delivered_at = 'Invalid date/time.';
  else if (b.delivered_at && new Date(b.delivered_at).getTime() > Date.now() + 5 * 60 * 1000) e.delivered_at = 'Delivery time cannot be in the future.';
  if (Object.keys(e).length) throw err(422, 'Proof of delivery details are required.', e);
  return sq.transaction(async (t) => {
    const s = await mustShip(id, t); if (!['Out for Delivery', 'Delivery Attempted'].includes(s.status)) throw err(422, `A ${s.status} shipment cannot be marked Delivered; it must be Out for Delivery.`, { status: 'Shipment has not reached Out for Delivery.' });
    const sm = await models.Shipment.findByPk(id, { transaction: t }); await require('./Customs').assertDeliverable(sm, sm.service, 'Delivered', t);
    const doc = file ? await saveDoc(t, id, file, 'Proof of Delivery', c, 'Delivery') : null; const at = b.delivered_at ? new Date(b.delivered_at) : now(); const user = ctxOf(c).user;
    await applyStatus(t, id, 'Delivered', c, { at, remarks: `Received by ${b.receiver_name}`, location: s.destination, activity: 'Shipment Delivered', doc, description: `Delivered — received by ${b.receiver_name}` });
    await run('UPDATE shipments SET delivered_at = :at, receiver_name = :rn, receiver_phone = :rp, delivery_confirmed_by = :u, pod_path = COALESCE((SELECT path FROM shipment_documents WHERE id = :doc), pod_path) WHERE id = :id', { at, rn: String(b.receiver_name).trim().slice(0, 120), rp: b.receiver_phone || null, u: user ? user.id : null, doc: doc || 0, id }, t);
    await run('INSERT INTO shipment_proof_of_deliveries (shipment_id, receiver_name, receiver_phone, receiver_id_no, delivered_at, document_id, notes, recorded_by, created_at, updated_at) VALUES (:id,:rn,:rp,:ri,:at,:doc,:n,:u,:now,:now)', { id, rn: String(b.receiver_name).trim(), rp: b.receiver_phone || null, ri: b.receiver_id_no || null, at, doc, n: b.notes || null, u: user ? user.id : null, now: now() }, t);
    await run("UPDATE shipment_failures SET resolution_status = 'Resolved', resolved_at = :at WHERE shipment_id = :id AND resolution_status NOT IN ('Resolved','Closed')", { at: now(), id }, t);
    await require('../utils/serviceKit').dispatchEvent('ShipmentDelivered', await models.Shipment.findByPk(id, { transaction: t }), t);   // fleet release, invoice, commission, customer notification
    return { id, status: 'Delivered' };
  });
};

S.initiateReturn = async (id, b, c) => {
  b = b || {}; if (!String(b.reason || '').trim()) throw err(422, 'Return reason is required.', { reason: 'Reason is required.' });
  return sq.transaction(async (t) => {
    await applyStatus(t, id, 'Return Initiated', c, { remarks: b.reason, activity: 'Return Initiated', description: `Return to sender initiated — ${b.reason}` });
    const f = await one('SELECT id FROM shipment_failures WHERE shipment_id = :id ORDER BY id DESC LIMIT 1', { id }, t);
    const addr = await partyObj(t, id, 'Shipper');
    await run('INSERT INTO shipment_returns (shipment_id, failure_id, reason, return_address, status, initiated_by, created_at, updated_at) VALUES (:id,:f,:r,:a,\'Initiated\',:u,:at,:at)', { id, f: f ? f.id : null, r: String(b.reason).slice(0, 255), a: b.return_address || addr.address || null, u: ctxOf(c).user ? ctxOf(c).user.id : null, at: now() }, t);
    if (f) await run("UPDATE shipment_failures SET resolution_status = 'Return Initiated' WHERE shipment_id = :id AND resolution_status IN ('Open','Reassigned','Rescheduled')", { id }, t);
    return { id, status: 'Return Initiated' };
  });
};
S.completeReturn = async (id, b, c) => sq.transaction(async (t) => {
  const s = await mustShip(id, t); await applyStatus(t, id, 'Returned', c, { remarks: (b && b.remarks) || 'Returned to sender', activity: 'Shipment Returned', location: (b && b.location) || null });
  await run("UPDATE shipment_returns SET status='Returned', completed_at=:at, updated_at=:at WHERE shipment_id=:id AND status='Initiated'", { at: now(), id }, t);
  await run("UPDATE shipment_failures SET resolution_status='Resolved', resolved_at=:at WHERE shipment_id=:id AND resolution_status <> 'Closed'", { at: now(), id }, t); await closeDispatch(t, s, 'Completed');
  return { id, status: 'Returned' };
});

S.setResolution = async (id, b, c) => {
  b = b || {}; oneOf(b.resolution_status, S.RESOLUTIONS, 'resolution status', 'resolution_status');
  if (b.next_action) oneOf(b.next_action, S.NEXT_ACTIONS, 'next action', 'next_action');
  const inv2 = await hasInvestigation();
  if (!inv2 && (b.investigator_id || b.next_action)) throw err(503, 'Investigator tracking needs the latest database migration. Run `npm run migrate` and restart.');
  return sq.transaction(async (t) => {
    const f = await one('SELECT * FROM shipment_failures WHERE shipment_id = :id ORDER BY id DESC LIMIT 1', { id }, t); if (!f) throw err(404, 'This shipment has no recorded failure.');
    let inv = null;
    if (b.investigator_id) { inv = await one('SELECT id, name FROM users WHERE id = :u AND is_active', { u: b.investigator_id }, t); if (!inv) throw err(422, 'Investigator not found.', { investigator_id: 'Select an active user.' }); }
    const done = ['Resolved', 'Closed'].includes(b.resolution_status);
    const set = { r: b.resolution_status, at: done ? now() : null, now: now(), id: f.id, inv: inv ? inv.id : f.investigator_id ?? null, na: b.next_action || f.next_action || null, notes: b.notes ? String(b.notes).slice(0, 4000) : f.investigation_notes ?? null };
    await run(inv2 ? 'UPDATE shipment_failures SET resolution_status = :r, resolved_at = :at, investigator_id = :inv, next_action = :na, investigation_notes = :notes, updated_at = :now WHERE id = :id' : 'UPDATE shipment_failures SET resolution_status = :r, resolved_at = :at, updated_at = :now WHERE id = :id', set, t);
    const s = await mustShip(id, t);
    const bits = [`resolution ${f.resolution_status} → ${b.resolution_status}`]; if (inv) bits.push(`investigator: ${inv.name}`); if (b.next_action) bits.push(`next action: ${b.next_action}`);
    await audit(t, id, 'Resolution Recorded', c, { prev: s.status, next: s.status, desc: `Failure ${bits.join('; ')}${b.notes ? ' — ' + b.notes : ''}`, old: { resolution_status: f.resolution_status, investigator_id: f.investigator_id ?? null, next_action: f.next_action ?? null }, new: { resolution_status: b.resolution_status, investigator_id: set.inv, next_action: set.na } });
    return { id, resolution_status: b.resolution_status, investigator_id: set.inv, next_action: set.na };
  });
};

S.reopen = async (id, b, c) => {
  if (!c.user || !S.APPROVERS.includes(c.user.role)) throw err(403, 'Only a super admin or operations manager can reopen a shipment.');
  if (!String((b || {}).reason || '').trim()) throw err(422, 'A reason is required to reopen a shipment.', { reason: 'Reason is required.' });
  return sq.transaction(async (t) => {
    const s = await mustShip(id, t); if (s.status !== 'Cancelled') throw err(422, 'Only cancelled shipments can be reopened.');
    await run("UPDATE shipment_cancellations SET status = 'Reopened', updated_at = :at WHERE shipment_id = :id AND status = 'Approved'", { at: now(), id }, t);
    await applyStatus(t, id, 'Confirmed', c, { bypass: true, remarks: b.reason, activity: 'Shipment Reopened', description: `Shipment reopened by ${c.user.name} — ${b.reason}` });
    return { id, status: 'Confirmed' };
  });
};

// ───────────── Cancelled & Failed module
const CF_STATUS = ['Cancelled', 'Failed', 'Delivery Attempted', 'Return Initiated', 'Returned'];
S.cfStats = async () => {
  const st = await one(`SELECT SUM(CASE WHEN status='Cancelled' THEN 1 ELSE 0 END) cancelled, SUM(CASE WHEN status='Failed' THEN 1 ELSE 0 END) failed, SUM(CASE WHEN status='Return Initiated' THEN 1 ELSE 0 END) return_initiated, SUM(CASE WHEN status='Returned' THEN 1 ELSE 0 END) returned FROM shipments WHERE deleted_at IS NULL`);
  const p = await one("SELECT COUNT(*) n FROM shipment_cancellations WHERE status = 'Pending'"); const a = await one("SELECT COUNT(*) n FROM shipment_delivery_attempts WHERE outcome = 'Failed'");
  return { total_cancelled: Number(st.cancelled || 0), total_failed: Number(st.failed || 0), pending_cancellation_requests: Number(p.n), failed_delivery_attempts: Number(a.n), return_initiated: Number(st.return_initiated || 0), returned: Number(st.returned || 0) };
};
S.cfList = async (qs = {}, only) => {
  const w = ['s.deleted_at IS NULL']; const r = {};
  if (only === 'cancelled') w.push("(s.status = 'Cancelled' OR EXISTS (SELECT 1 FROM shipment_cancellations x WHERE x.shipment_id = s.id AND x.status = 'Pending'))");
  else if (only === 'failed') w.push("s.status IN ('Failed','Delivery Attempted','Return Initiated','Returned')");
  else w.push("(s.status IN ('Cancelled','Failed','Delivery Attempted','Return Initiated','Returned') OR EXISTS (SELECT 1 FROM shipment_cancellations x WHERE x.shipment_id = s.id AND x.status = 'Pending'))");
  if (qs.type) { if (qs.type === 'Pending Cancellation') w.push("EXISTS (SELECT 1 FROM shipment_cancellations x WHERE x.shipment_id = s.id AND x.status = 'Pending')"); else if (CF_STATUS.includes(qs.type)) { r.type = qs.type; w.push('s.status = :type'); } }
  if (qs.q) { r.q = like(qs.q); w.push('(LOWER(s.number) LIKE :q OR LOWER(b.number) LIKE :q OR LOWER(c.name) LIKE :q OR LOWER(t.name) LIKE :q)'); }
  if (qs.reason) { r.reason = qs.reason; w.push('(EXISTS (SELECT 1 FROM shipment_cancellations x WHERE x.shipment_id = s.id AND x.reason = :reason) OR EXISTS (SELECT 1 FROM shipment_failures f WHERE f.shipment_id = s.id AND f.failure_type = :reason))'); }
  if (qs.from) { r.from = qs.from; w.push('s.updated_at >= :from'); } if (qs.to) { r.to = qs.to + ' 23:59:59'; w.push('s.updated_at <= :to'); }
  const size = Math.min(100, Math.max(1, Number(qs.size) || 15)); const page = Math.max(1, Number(qs.page) || 1); const where = w.join(' AND ');
  const lc = (tbl, col, extra = '') => `(SELECT ${col} FROM ${tbl} x WHERE x.shipment_id = s.id ${extra} ORDER BY x.id DESC LIMIT 1)`;
  const total = Number((await one(`SELECT COUNT(*) n ${BASE} WHERE ${where}`, r)).n);
  const data = await rows(`SELECT s.id, s.number, b.number booking_number, c.name customer_name, t.name transporter_name, s.origin, s.destination, s.status, s.updated_at reported_date,
    CASE WHEN s.status = 'Cancelled' THEN 'Cancelled' WHEN EXISTS (SELECT 1 FROM shipment_cancellations x WHERE x.shipment_id = s.id AND x.status = 'Pending') AND s.status NOT IN ('Failed','Returned') THEN 'Pending Cancellation' ELSE s.status END failure_type,
    ${lc('shipment_cancellations', 'reason', "AND x.status IN ('Pending','Approved')")} cancellation_reason, ${lc('shipment_failures', 'failure_type')} failure_reason,
    COALESCE(${lc('shipment_cancellations', '(SELECT name FROM users u WHERE u.id = x.requested_by)')}, ${lc('shipment_failures', '(SELECT name FROM users u WHERE u.id = x.reported_by)')}) reported_by,
    CASE WHEN s.status = 'Cancelled' THEN 'Cancelled' ELSE COALESCE(${lc('shipment_failures', 'resolution_status')}, 'Open') END resolution_status,
    ${lc('shipment_cancellations', 'refund_status', "AND x.status = 'Approved'")} refund_status, ${lc('shipment_cancellations', 'id', "AND x.status = 'Approved'")} approved_cancellation_id, (SELECT COUNT(*) FROM shipment_delivery_attempts a WHERE a.shipment_id = s.id) attempts
    ${BASE} WHERE ${where} ORDER BY s.updated_at DESC, s.id DESC LIMIT ${size} OFFSET ${(page - 1) * size}`, r);
  const pend = await rows("SELECT id, shipment_id FROM shipment_cancellations WHERE status = 'Pending'"); const pm = Object.fromEntries(pend.map((p) => [p.shipment_id, p.id]));
  return { rows: data.map((d) => ({ ...d, pending_cancellation_id: pm[d.id] || null })), total, page, size, pages: Math.max(1, Math.ceil(total / size)) };
};

// ───────────── activity & audit
const ACT_SELECT = 'SELECT a.id, a.shipment_id, s.number shipment_number, a.activity_type, a.previous_status, a.new_status, a.description, a.old_values, a.new_values, a.performed_by, a.user_name, a.user_role, a.location, a.ip_address, a.document_id, a.created_at FROM shipment_audit_logs a JOIN shipments s ON s.id = a.shipment_id';
function actWhere(qs, id) {
  const w = []; const r = {};
  if (id) { w.push('a.shipment_id = :sid'); r.sid = id; }
  if (qs.shipment) { r.sh = like(qs.shipment); w.push('LOWER(s.number) LIKE :sh'); }
  if (qs.type) { r.ty = qs.type; w.push('a.activity_type = :ty'); }
  if (qs.user) { if (/^\d+$/.test(qs.user)) { r.us = qs.user; w.push('a.performed_by = :us'); } else { r.un = like(qs.user); w.push('LOWER(a.user_name) LIKE :un'); } }
  if (qs.from) { r.from = qs.from; w.push('a.created_at >= :from'); } if (qs.to) { r.to = qs.to + ' 23:59:59'; w.push('a.created_at <= :to'); }
  return { where: w.length ? 'WHERE ' + w.join(' AND ') : '', r };
}
S.activity = async (qs = {}, id = null) => {
  const { where, r } = actWhere(qs, id); const size = Math.min(200, Math.max(1, Number(qs.size) || 25)); const page = Math.max(1, Number(qs.page) || 1);
  const total = Number((await one(`SELECT COUNT(*) n FROM shipment_audit_logs a JOIN shipments s ON s.id = a.shipment_id ${where}`, r)).n);
  const data = await rows(`${ACT_SELECT} ${where} ORDER BY a.id ${String(qs.dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC'} LIMIT ${size} OFFSET ${(page - 1) * size}`, r);
  const docs = data.filter((d) => d.document_id).length ? await rows(`SELECT id, original_name FROM shipment_documents WHERE id IN (${data.filter((d) => d.document_id).map((d) => Number(d.document_id)).join(',')})`) : [];
  const dm = Object.fromEntries(docs.map((d) => [d.id, d.original_name]));
  return { rows: data.map((d) => ({ ...d, old_values: d.old_values ? JSON.parse(d.old_values) : null, new_values: d.new_values ? JSON.parse(d.new_values) : null, document_name: d.document_id ? dm[d.document_id] : null })), total, page, size, pages: Math.max(1, Math.ceil(total / size)) };
};
S.activityStats = async () => {
  const r = await one("SELECT COUNT(*) total, COUNT(DISTINCT shipment_id) shipments, COUNT(DISTINCT performed_by) users, SUM(CASE WHEN created_at >= :d THEN 1 ELSE 0 END) last_24h FROM shipment_audit_logs", { d: new Date(Date.now() - 864e5) });
  return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Number(v || 0)]));
};
S.activityCsv = async (qs) => {
  const { where, r } = actWhere(qs, null); const data = await rows(`${ACT_SELECT} ${where} ORDER BY a.id DESC LIMIT 20000`, r);
  const q = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""').replace(/^([=+\-@])/, "'$1") + '"';
  const head = ['Activity ID', 'Shipment ID', 'Activity Type', 'Previous Status', 'New Status', 'Description', 'Performed By', 'Role', 'Date/Time', 'Location', 'IP Address', 'Old Values', 'New Values'];
  return '﻿' + [head, ...data.map((d) => [d.id, d.shipment_number, d.activity_type, d.previous_status, d.new_status, d.description, d.user_name, d.user_role, d.created_at, d.location, d.ip_address, d.old_values, d.new_values])].map((x) => x.map(q).join(',')).join('\r\n');
};
/** Called by Workflow.record for shipment status changes made outside ShipmentOps (dispatch, legacy status/deliver screens). */
S.mirrorLegacy = async (id, from, to, note, user, tx) => {
  const ip = (require('../support/requestContext').request() || {}).ip || null; const c = { user, ip };
  await run('INSERT INTO shipment_status_history (shipment_id, from_status, to_status, status_at, remarks, updated_by, created_at) VALUES (:id,:f,:t,:at,:n,:u,:at)', { id, f: from, t: to, at: now(), n: note ? String(note).slice(0, 500) : null, u: user ? user.id : null }, tx);
  await audit(tx, id, to === 'Delivered' ? 'Shipment Delivered' : to === 'In Transit' ? 'Shipment Dispatched' : 'Shipment Updated', c, { prev: from, next: to, desc: `Status changed from ${from || '—'} to ${to}${note ? ' — ' + note : ''}` });
};
/** One position from an external GPS tracker, matched by shipment number or by the vehicle plate of its in-flight shipment. Stored as a source=GPS tracking event. */
S.ingestGps = async (p, ip) => {
  p = p || {}; const lat = Number(p.lat), lng = Number(p.lng);
  if (!(Math.abs(lat) <= 90) || !(Math.abs(lng) <= 180) || p.lat == null || p.lng == null) throw err(422, 'lat/lng are required and must be valid coordinates.');
  const at = p.recorded_at ? new Date(p.recorded_at) : now(); if (isNaN(at) || at.getTime() > Date.now() + 36e5) throw err(422, 'recorded_at is invalid.');
  return sq.transaction(async (t) => {
    const s = p.shipment_number ? await one('SELECT * FROM shipments WHERE number = :n AND deleted_at IS NULL', { n: String(p.shipment_number) }, t)
      : p.plate ? await one(`SELECT s.* FROM shipments s JOIN vehicles v ON v.id = s.vehicle_id WHERE v.plate = :p AND s.deleted_at IS NULL AND s.status IN ('Dispatched','In Transit','Delayed','Arrived at Hub','Out for Delivery','Delivery Attempted') ORDER BY s.id DESC`, { p: String(p.plate) }, t) : null;
    if (!s) throw err(404, 'No matching in-flight shipment.');
    if (['Draft', ...TERMINAL].includes(norm(s.status))) throw err(409, `Shipment is ${s.status}.`);
    const dup = await one("SELECT id FROM shipment_tracking_events WHERE shipment_id = :id AND source = 'GPS' AND occurred_at = :at AND latitude = :lat AND longitude = :lng", { id: s.id, at, lat, lng }, t); if (dup) return { id: s.id, duplicate: true };
    await track(t, s.id, 'GPS Position', { user: null }, { latitude: lat, longitude: lng, description: p.speed != null ? 'Speed ' + Number(p.speed) : null, source: 'GPS', at });
    if (!s.last_tracked_at || new Date(s.last_tracked_at) <= at) await run('UPDATE shipments SET current_location = :l, last_tracked_at = :at WHERE id = :id', { l: `${lat.toFixed(5)}, ${lng.toFixed(5)}`, at, id: s.id }, t);
    return { id: s.id };
  });
};
S.timeline = async (id) => { await mustShip(id); const hist = await rows('SELECT h.*, u.name updated_by_name FROM shipment_status_history h LEFT JOIN users u ON u.id = h.updated_by WHERE h.shipment_id = :id ORDER BY h.id', { id }); return hist; };

S.applyStatus = applyStatus; S.audit = audit; S.track = track; S.norm = norm; S.NEXT = NEXT;
module.exports = S;
