'use strict';
/**
 * Smart WMS ↔ existing modules. Nothing here duplicates a master record: bookings, shipments, transporters, vehicles and drivers
 * stay owned by their own modules; the WMS stores foreign keys, validates eligibility and pushes status/history back.
 */
const C = require('./core');
const Ship = require('../ShipmentOps');

const { q, one, run, ts, bad, conflict } = C;
const BLOCKED_V = ['inactive', 'suspended', 'blocked', 'maintenance', 'under maintenance', 'rejected'];

/** Receipts/dispatches: validate booking + shipment, derive the booking/customer from the shipment, auto-link a PO reference that is a booking number. */
async function resolveOrderLinks(head, t) {
  if (head.shipment_id) {
    const s = await one('SELECT id, booking_id, customer_id, status FROM shipments WHERE id=:i AND deleted_at IS NULL', { i: head.shipment_id }, t);
    if (!s) throw bad('Shipment not found.', { shipment_id: 'Select an existing shipment.' });
    if (head.booking_id && s.booking_id && Number(head.booking_id) !== Number(s.booking_id)) throw bad('The shipment belongs to a different booking.', { shipment_id: 'Booking mismatch.' });
    head.booking_id = head.booking_id || s.booking_id || null;
    if (head.customer_id && s.customer_id && Number(head.customer_id) !== Number(s.customer_id)) throw bad('The shipment belongs to a different customer.', { shipment_id: 'Customer mismatch.' });
    head.customer_id = head.customer_id || s.customer_id || null;
  }
  if (!head.booking_id && (head.po_ref || head.order_ref)) {
    const b = await one('SELECT id FROM bookings WHERE number=:n AND deleted_at IS NULL', { n: head.po_ref || head.order_ref }, t);
    if (b) head.booking_id = b.id;
  }
  if (head.booking_id) {
    const b = await one('SELECT id, customer_id, status FROM bookings WHERE id=:i AND deleted_at IS NULL', { i: head.booking_id }, t);
    if (!b) throw bad('Booking not found.', { booking_id: 'Select an existing booking.' });
    if (head.customer_id && b.customer_id && Number(head.customer_id) !== Number(b.customer_id)) throw bad('The booking belongs to a different customer.', { booking_id: 'Customer mismatch.' });
    head.customer_id = head.customer_id || b.customer_id || null;
  }
}

/** Transporter / vehicle / driver eligibility (same rules as Dispatch & Allocation); fills the plain-text vehicle/driver fields from the master records. */
async function checkFleet(head, t) {
  const why = [];
  let tr = null; let v = null; let d = null;
  if (head.transporter_id) { tr = await one('SELECT id, name, status FROM transporters WHERE id=:i AND deleted_at IS NULL', { i: head.transporter_id }, t); if (!tr) throw bad('Transporter not found.', { transporter_id: 'Invalid.' }); if (tr.status !== 'Active') why.push(`Transporter ${tr.name} is ${tr.status}.`); }
  if (head.vehicle_id) {
    v = await one('SELECT id, plate, status, verification_status, transporter_id FROM vehicles WHERE id=:i AND deleted_at IS NULL', { i: head.vehicle_id }, t); if (!v) throw bad('Vehicle not found.', { vehicle_id: 'Invalid.' });
    if (head.transporter_id && v.transporter_id && Number(v.transporter_id) !== Number(head.transporter_id)) why.push(`Vehicle ${v.plate} does not belong to the selected transporter.`);
    if (v.verification_status && v.verification_status !== 'Verified') why.push(`Vehicle ${v.plate} is ${v.verification_status}, not verified.`);
    if (BLOCKED_V.includes(String(v.status || '').toLowerCase())) why.push(`Vehicle ${v.plate} is ${v.status}.`);
    head.vehicle_no = head.vehicle_no || v.plate;
    if (!head.transporter_id && v.transporter_id) head.transporter_id = v.transporter_id;
  }
  if (head.driver_id) {
    d = await one('SELECT id, name, phone, status, verification_status, licence, licence_expiry, transporter_id FROM drivers WHERE id=:i AND deleted_at IS NULL', { i: head.driver_id }, t); if (!d) throw bad('Driver not found.', { driver_id: 'Invalid.' });
    if (head.transporter_id && d.transporter_id && Number(d.transporter_id) !== Number(head.transporter_id)) why.push(`Driver ${d.name} does not belong to the selected transporter.`);
    if (d.verification_status && d.verification_status !== 'Verified') why.push(`Driver ${d.name} is ${d.verification_status}, not verified.`);
    if (!d.licence) why.push(`Driver ${d.name} has no driving licence on record.`);
    else if (d.licence_expiry && String(d.licence_expiry).slice(0, 10) < ts().slice(0, 10)) why.push(`Driver ${d.name}'s licence expired on ${String(d.licence_expiry).slice(0, 10)}.`);
    head.driver_name = head.driver_name || d.name; head.driver_phone = head.driver_phone || d.phone;
  }
  if (why.length) throw bad('Not operationally eligible: ' + why.join(' '), { fleet: why.join(' ') });
}

/** Push a status to the linked shipment through the shipment module's own state machine. Never marks a shipment Delivered. Best effort: a shipment in another state is left alone. */
async function syncShipment(shipmentId, to, note, user, t, fleet = {}) {
  if (!shipmentId || to === 'Delivered') return null;
  const s = await one('SELECT id, status FROM shipments WHERE id=:i AND deleted_at IS NULL', { i: shipmentId }, t);
  if (!s || s.status === to) return null;
  // shortest valid path through the shipment module's own state machine (never via Delivered)
  const prev = { [s.status]: null }; const queue = [s.status]; let found = false;
  while (queue.length && !found) { const cur = queue.shift(); for (const n of Ship.allowedNext(cur)) { if (n === 'Delivered' || n in prev) continue; prev[n] = cur; if (n === to) { found = true; break; } queue.push(n); } }
  if (!found) return { skipped: `Shipment is ${s.status}; ${to} is not reachable from there.` };
  const path = []; for (let c = to; c !== s.status; c = prev[c]) path.unshift(c);
  if (path.includes('Dispatched')) {   // ShipmentOps requires these before Dispatched; adopt the fleet already validated by the WMS
    const cur = await one('SELECT transporter_id, vehicle_id, driver_id, picked_up_at FROM shipments WHERE id=:i', { i: s.id }, t);
    const fill = {}; for (const k of ['transporter_id', 'vehicle_id', 'driver_id']) if (!cur[k] && fleet[k]) fill[k] = fleet[k];
    if (Object.keys(fill).length) { await run(`UPDATE shipments SET ${Object.keys(fill).map((k) => `${k}=:${k}`).join(', ')}, updated_at=:u WHERE id=:i`, { ...fill, u: ts(), i: s.id }, t); Object.assign(cur, fill); }
    if (!cur.transporter_id || !cur.vehicle_id || !cur.driver_id) return { skipped: 'Shipment has no transporter, vehicle and driver; assign them in Dispatch & Allocation.' };
    if (!cur.picked_up_at && !path.includes('Picked Up')) return { skipped: 'Shipment has not been picked up yet.' };
  }
  for (const step of path) await Ship.applyStatus(t, s.id, step, { user }, { at: new Date(), remarks: note });
  return { from: s.status, to, path };
}

/** Low-stock and capacity alerts for staff (the customer is notified separately). Idempotent: an open alert of the same kind is reused. */
async function raiseStockAlerts(warehouseId, t) {
  const A = require('./assets');
  const low = await q(`SELECT p.id, p.sku, p.reorder_level, COALESCE(SUM(s.quantity - s.reserved_qty),0) avail FROM wms_products p
    LEFT JOIN wms_stock s ON s.product_id=p.id AND s.warehouse_id=:w AND s.deleted_at IS NULL AND s.status IN ('Available','Reserved')
    WHERE p.deleted_at IS NULL AND p.reorder_level > 0 AND EXISTS (SELECT 1 FROM wms_stock x WHERE x.product_id=p.id AND x.warehouse_id=:w AND x.deleted_at IS NULL)
    GROUP BY p.id, p.sku, p.reorder_level HAVING COALESCE(SUM(s.quantity - s.reserved_qty),0) <= p.reorder_level`, { w: warehouseId }, t);
  for (const p of low) await A.raise(t, { warehouse_id: warehouseId, kind: 'low_stock', severity: 'warning', ref_type: 'product', ref_id: p.id, message: `${p.sku}: ${p.avail} available, at or below the reorder level ${p.reorder_level}.` });
  const w = await one('SELECT name, capacity FROM warehouses WHERE id=:i', { i: warehouseId }, t);
  if (w && Number(w.capacity) > 0) {
    const occ = Number((await one("SELECT COALESCE(SUM(quantity),0) n FROM wms_stock WHERE warehouse_id=:w AND deleted_at IS NULL AND status NOT IN ('Dispatched')", { w: warehouseId }, t)).n);
    const pct = Math.round((occ / Number(w.capacity)) * 100);
    if (pct >= 90) await A.raise(t, { warehouse_id: warehouseId, kind: 'capacity', severity: pct >= 100 ? 'critical' : 'warning', ref_type: 'warehouse', ref_id: warehouseId, message: `${w.name} is ${pct}% full (${occ}/${w.capacity}).` });
  }
}

/** Dropdown sources for the receiving / dispatch forms. */
async function sources(kind, f = {}) {
  const cust = f.customer_id ? ' AND b.customer_id = :c' : '';
  if (kind === 'bookings') return q(`SELECT b.id, b.number, b.status, b.customer_id, b.origin, b.destination, b.cargo_description FROM bookings b WHERE b.deleted_at IS NULL AND b.status NOT IN ('Cancelled','Rejected','Draft')${cust} ORDER BY b.id DESC LIMIT 200`, { c: f.customer_id });
  if (kind === 'shipments') return q(`SELECT s.id, s.number, s.status, s.booking_id, s.customer_id, s.origin, s.destination, s.receiver_name FROM shipments s WHERE s.deleted_at IS NULL AND s.status NOT IN ('Cancelled','Delivered','Returned')${cust.replace('b.', 's.')} ORDER BY s.id DESC LIMIT 200`, { c: f.customer_id });
  if (kind === 'transporters') return q("SELECT id, code, name, status FROM transporters WHERE deleted_at IS NULL AND status='Active' ORDER BY name LIMIT 300");
  if (kind === 'vehicles') return q(`SELECT id, plate, type, status, verification_status, transporter_id FROM vehicles WHERE deleted_at IS NULL${f.transporter_id ? ' AND transporter_id=:t' : ''} ORDER BY plate LIMIT 300`, { t: f.transporter_id });
  if (kind === 'drivers') return q(`SELECT id, code, name, phone, status, verification_status, licence_expiry, transporter_id FROM drivers WHERE deleted_at IS NULL${f.transporter_id ? ' AND transporter_id=:t' : ''} ORDER BY name LIMIT 300`, { t: f.transporter_id });
  throw C.notFound();
}

module.exports = { resolveOrderLinks, checkFleet, syncShipment, raiseStockAlerts, sources, run, conflict };
