'use strict';
/** Booking closure rules (SRS 7.5), border alerts (SRS 7.4) and customer notifications (SRS 14). */
const { sequelize } = require('../models');
const { HttpError } = require('../utils/HttpError');
const Ops = require('./CrossBorderOps');
const St = require('./CrossBorderSettlement');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const WARN_DAYS = () => (process.env.XB_EXPIRY_WARN_DAYS || '30,14,7').split(',').map(Number).filter(Boolean).sort((a, b) => b - a);

/** Everything still blocking closure; empty list = may close. */
async function closureBlockers(bookingId) {
  const shipments = await q('SELECT id FROM shipments WHERE booking_id = :b', { b: bookingId }); const out = [];
  if (!shipments.length) out.push('The booking has no shipment.');
  for (const { id } of shipments) {
    const legs = await q('SELECT id, seq, status FROM xb_shipment_legs WHERE shipment_id = :s', { s: id });
    if (!legs.length) out.push(`Shipment ${id} has no legs.`);
    if (legs.some((l) => l.status !== 'done')) out.push(`Shipment ${id}: not every leg is complete.`);
    if (!(await q("SELECT 1 FROM xb_border_events WHERE shipment_id = :s AND type = 'POD_APPROVED' LIMIT 1", { s: id })).length) out.push(`Shipment ${id}: proof of delivery is not accepted.`);
    if ((await q("SELECT 1 FROM xb_customs_filings WHERE shipment_id = :s AND status NOT IN ('approved','released') LIMIT 1", { s: id })).length) out.push(`Shipment ${id}: customs filings are not closed.`);
    if ((await q("SELECT 1 FROM xb_extra_charges WHERE shipment_id = :s AND status IN ('requested','paid_pending','awaiting_customer','disputed') LIMIT 1", { s: id })).length) out.push(`Shipment ${id}: extra charges are undecided.`);
    if ((await q("SELECT 1 FROM xb_pass_through_charges WHERE shipment_id = :s AND status <> 'settled' AND holds_delivery = :t LIMIT 1", { s: id, t: true })).length) out.push(`Shipment ${id}: duties are unsettled.`);
    try { if ((await q("SELECT 1 FROM claims WHERE shipment_id = :s AND status NOT IN ('Resolved','Closed','Rejected','Settled') LIMIT 1", { s: id })).length) out.push(`Shipment ${id}: claims are not cleared.`); } catch (e) { /* optional */ }
  }
  return out;
}
async function closeBooking(bookingId, user) {
  const b = await closureBlockers(bookingId); if (b.length) throw new HttpError(409, 'Cannot close: ' + b.join(' '));
  await require('./CrossBorderFlow').closeBookingStatus(bookingId);
  return { booking_id: Number(bookingId), status: (await q('SELECT status FROM bookings WHERE id = :b', { b: bookingId }))[0].status };
}

/** Live alerts: dwell above threshold, closed/restricted border with shipments, permit expiry within warn windows (blocks when expired), overdue border arrival. */
async function alerts() {
  const out = [];
  for (const r of await Ops.borderBoard()) {
    if (r.over_threshold) out.push({ severity: 'warning', code: 'DWELL', shipment_id: r.shipment_id, message: `${r.shipment_number || r.shipment_id} has waited ${r.dwell_hours}h at ${r.border_post} (typical ${r.typical_dwell_hours}h).` });
    if (r.hold_minutes > 0) out.push({ severity: 'info', code: 'HOLD', shipment_id: r.shipment_id, message: `${r.shipment_number || r.shipment_id} has ${r.hold_minutes} min of customs hold at ${r.border_post}.` });
  }
  for (const p of await q("SELECT id, name, status FROM xb_border_posts WHERE status <> 'open'")) {
    const n = (await q("SELECT COUNT(*) AS n FROM xb_border_dwell WHERE border_post_id = :b AND departure_at IS NULL", { b: p.id }))[0].n;
    out.push({ severity: p.status === 'closed' ? 'critical' : 'warning', code: 'BORDER_' + p.status.toUpperCase(), message: `${p.name} is ${p.status}; ${n} shipment(s) at the border.` });
  }
  const today = new Date(); const horizon = new Date(today.getTime() + Math.max(...WARN_DAYS(), 30) * 864e5).toISOString().slice(0, 10);
  for (const x of await q('SELECT pp.id, pp.transporter_id, pp.number, pp.expires_on, t.name AS permit FROM xb_provider_permits pp JOIN xb_permit_types t ON t.id = pp.permit_type_id WHERE pp.expires_on <= :h ORDER BY pp.expires_on', { h: horizon })) {
    const days = Math.ceil((new Date(String(x.expires_on).slice(0, 10)) - today) / 864e5);
    const w = WARN_DAYS().filter((d) => days <= d).pop();
    out.push({ severity: days < 0 ? 'critical' : days <= 7 ? 'warning' : 'info', code: days < 0 ? 'PERMIT_EXPIRED' : 'PERMIT_EXPIRING', transporter_id: x.transporter_id, message: days < 0 ? `${x.permit} ${x.number} expired ${-days} day(s) ago; assignment is blocked.` : `${x.permit} ${x.number} expires in ${days} day(s)${w ? ` (≤${w}d window)` : ''}.` });
  }
  for (const f of await q("SELECT shipment_id, type, status FROM xb_customs_filings WHERE status = 'rejected'")) out.push({ severity: 'warning', code: 'DOC_REJECTED', shipment_id: f.shipment_id, message: `${f.type} filing on shipment ${f.shipment_id} was rejected; the crossing is on hold.` });
  return out;
}

/** Customer notification after a border event (arrived, hold, cleared, delivered). Never throws. */
const TEXT = { BORDER_ARRIVED_EXPORT: ['Arrived at border', 'Your shipment arrived at the border post.'], BORDER_ARRIVED_IMPORT: ['Arrived at border', 'Your shipment arrived at the border post.'], CUSTOMS_HOLD: ['Customs hold', 'Your shipment is held for inspection. We will update you.'], EXPORT_CLEARED: ['Cleared at border', 'Your shipment has been cleared and is moving.'], IMPORT_CLEARED: ['Cleared at border', 'Your shipment has been cleared and is moving.'], RELAY_HANDOVER_DONE: ['Relay handover done', 'Your shipment was handed over to the next transporter.'] };
const CODES = { BORDER_ARRIVED_EXPORT: 'border_arrived', BORDER_ARRIVED_IMPORT: 'border_arrived', CUSTOMS_HOLD: 'customs_hold', EXPORT_CLEARED: 'border_cleared', IMPORT_CLEARED: 'border_cleared', RELAY_HANDOVER_DONE: 'relay_handover_done' };
async function notifyEvent(shipmentId, type) {
  try {
    const t = TEXT[type];
    const OPS = /^(BORDER_ARRIVED_|CUSTOMS_HOLD|EXPORT_CLEARED|IMPORT_CLEARED|DELIVERED)/.test(type);
    if (OPS) { const [x] = await q('SELECT s.number, s.booking_id, (SELECT transporter_id FROM xb_shipment_legs WHERE shipment_id = s.id AND transporter_id IS NOT NULL ORDER BY seq LIMIT 1) AS tid FROM shipments s WHERE s.id = :s', { s: shipmentId });
      if (x) { const F = require('./CrossBorderFlow'); const msg = `${x.number}: ${type.replace(/_/g, ' ').toLowerCase()}`; await F.toAdmins('Border update', msg, x.booking_id); if (x.tid) await F.toPartner(x.tid, 'Border update', msg, { booking_id: x.booking_id, shipment_id: shipmentId }); } }
    if (!t) return;
    const [r] = await q('SELECT s.booking_id, s.customer_id FROM shipments s WHERE s.id = :s', { s: shipmentId }); if (!r || !r.customer_id) return;
    await require('./Notifier').notify(r.customer_id, 'shipment', t[0], t[1], { code: CODES[type], booking_id: r.booking_id, shipment_id: shipmentId });
  } catch (e) { console.error('[cross-border] notify failed:', e.message); }
}
module.exports = { closureBlockers, closeBooking, alerts, notifyEvent };
