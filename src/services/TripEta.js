'use strict';
/**
 * ONE ETA for a road trip, read by the Customer, Driver and Transporter apps (so they can never disagree).
 *   basis 'schedule'     : the planned delivery date on the shipment.
 *   basis 'delay_update' : the latest ETA the driver reported for a trip still under way.
 * `eta_at` is the one value every app shows; `remaining_minutes` counts down to it. The GPS estimate is separate information
 * (`live_eta_at`, `live_minutes`, `distance_km`) and never replaces the ETA.
 */
const { sequelize } = require('../models');

const one = async (sql, r) => (await sequelize.query(sql, { replacements: r || {}, type: 'SELECT' }))[0] || null;
const iso = (d) => (d ? new Date(d).toISOString() : null);

/** { eta_at, remaining_minutes, distance_km, basis, scheduled_eta, position_at, delivered } for a shipment row (never throws; null without a shipment). */
async function forShipment(s) {
  try {
    if (!s) return null; const sched = s.eta ? new Date(s.eta) : null; const scheduled = sched && !Number.isNaN(sched.getTime()) ? sched : null;
    const left = (t) => (t ? Math.max(0, Math.round((t.getTime() - Date.now()) / 60000)) : null);
    const base = { eta_at: iso(scheduled), remaining_minutes: left(scheduled), distance_km: null, basis: 'schedule', scheduled_eta: iso(scheduled), position_at: null, delivered: false, live_eta_at: null, live_minutes: null };
    if (['Delivered', 'Completed'].includes(s.status)) return { ...base, remaining_minutes: 0, delivered: true };
    const d = await one('SELECT id, driver_id, vehicle_id FROM dispatches WHERE shipment_id = :i ORDER BY id DESC LIMIT 1', { i: s.id }); if (!d) return base;
    const u = await one("SELECT data FROM driver_records WHERE dispatch_id = :d AND kind = 'eta_update' ORDER BY id DESC LIMIT 1", { d: d.id });
    const said = u ? new Date((typeof u.data === 'string' ? JSON.parse(u.data) : u.data).eta) : null;
    if (said && !Number.isNaN(said.getTime())) Object.assign(base, { eta_at: iso(said), remaining_minutes: left(said), basis: 'delay_update' });
    const FG = require('./FleetGeo'); const GP = require('./GeoPoints');
    const fix = await FG.fixOf(d.driver_id, d.vehicle_id); if (!fix || !Number.isFinite(fix.lat)) return base;
    const pts = s.booking_id ? await GP.bookingPoints(s.booking_id).catch(() => null) : null; const to = pts && pts.delivery_point; const e = GP.eta(fix, to, fix.speed); if (!e) return base;
    const live = await require('./ShipmentOps').liveSeconds().catch(() => 120); const age = Math.max(0, Math.round((Date.now() - fix.at.getTime()) / 1000));
    return { ...base, distance_km: e.distance_km, live_eta_at: e.arrival_at, live_minutes: e.minutes, position_source: age <= live && !fix.set_by_admin ? 'live' : 'last_known', position_at: iso(fix.at) };
  } catch (e) { return null; }
}
async function forBooking(bookingId) { const s = bookingId ? await one('SELECT * FROM shipments WHERE booking_id = :b AND deleted_at IS NULL ORDER BY id DESC LIMIT 1', { b: bookingId }) : null; return forShipment(s); }
async function forShipmentId(id) { const s = id ? await one('SELECT * FROM shipments WHERE id = :i', { i: id }) : null; return forShipment(s); }

module.exports = { forShipment, forBooking, forShipmentId };
