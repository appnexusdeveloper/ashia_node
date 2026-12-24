'use strict';
/**
 * DEMO / QA ONLY - manual trip control for the admin "Live Shipment Tracking Map".
 * An Admin moves a live trip's truck forward / back along its planned route in fixed steps (km); each move records a driver position
 * through ShipmentOps.simulatePosition (flagged "simulated": true), so the admin map, ETA and the customer app map all follow.
 * Disabled in production unless ALLOW_SIMULATED_POSITIONS=1; only super admin / operations manager.
 */
const { sequelize } = require('../models');
const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });

const enabled = () => process.env.NODE_ENV !== 'production' || process.env.ALLOW_SIMULATED_POSITIONS === '1';
const err = (status, message) => Object.assign(new Error(message), { status });
const guard = (c) => {
  if (!enabled()) throw err(403, 'Manual trip control is disabled in production.');
  const role = c && c.user && c.user.role; if (!require('./ShipmentOps').APPROVERS.includes(role)) throw err(403, 'Only a super admin or operations manager can move a demo trip.');
};

const decode = (str) => { const out = []; let i = 0, lat = 0, lng = 0; while (i < str.length) { for (const axis of [0, 1]) { let b, shift = 0, res = 0; do { b = str.charCodeAt(i++) - 63; res |= (b & 31) << shift; shift += 5; } while (b >= 32); const d = res & 1 ? ~(res >> 1) : res >> 1; if (axis === 0) lat += d; else lng += d; } out.push([lat / 1e5, lng / 1e5]); } return out; };
const hav = (a, b) => { const R = 6371, rad = (x) => (x * Math.PI) / 180, dLat = rad(b[0] - a[0]), dLng = rad(b[1] - a[1]); const x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLng / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(x)); };

const STATE = new Map();   // shipment id -> { pts, cum (km at each point), total, km }   (in memory: a restart simply re-reads the route)

async function liveTrips() {
  const pos = await require('./FleetGeo').allPositions();
  const withTrip = pos.filter((p) => p.booking_id && p.route && p.route.polyline);
  if (!withTrip.length) return [];
  const sh = await q(`SELECT id, number, booking_id, status FROM shipments WHERE deleted_at IS NULL AND booking_id IN (${withTrip.map((p) => Number(p.booking_id)).join(',')}) ORDER BY id`);
  const byBooking = {}; sh.forEach((s) => { byBooking[s.booking_id] = s; });   // the latest shipment of each booking
  return withTrip.map((p) => ({ p, s: byBooking[p.booking_id] })).filter((x) => x.s && !['Delivered', 'Cancelled', 'Completed', 'Closed'].includes(x.s.status));
}

async function load(shipmentId) {
  if (STATE.has(Number(shipmentId))) return STATE.get(Number(shipmentId));
  const hit = (await liveTrips()).find((x) => Number(x.s.id) === Number(shipmentId));
  if (!hit) throw err(404, 'That trip has no planned route yet (it needs a pickup, a delivery point and a first driver position).');
  const pts = decode(hit.p.route.polyline); if (pts.length < 2) throw err(422, 'The planned route is empty.');
  const cum = [0]; for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + hav(pts[i - 1], pts[i]));
  const st = { pts, cum, total: cum[cum.length - 1], km: 0 }; STATE.set(Number(shipmentId), st); return st;
}
const pointAt = (st, km) => {
  if (km <= 0) return st.pts[0]; if (km >= st.total) return st.pts[st.pts.length - 1];
  let i = 1; while (i < st.cum.length && st.cum[i] < km) i++;
  const f = (km - st.cum[i - 1]) / Math.max(1e-9, st.cum[i] - st.cum[i - 1]); return [st.pts[i - 1][0] + (st.pts[i][0] - st.pts[i - 1][0]) * f, st.pts[i - 1][1] + (st.pts[i][1] - st.pts[i - 1][1]) * f];
};
const view = (shipmentId, st) => ({ shipment_id: Number(shipmentId), km: Math.round(st.km * 10) / 10, total_km: Math.round(st.total * 10) / 10, percent: st.total ? Math.round((st.km / st.total) * 100) : 0 });

/** Trips that can be moved (live route + shipment), with their current manual progress. */
async function trips(c) {
  guard(c);
  return (await liveTrips()).map(({ p, s }) => ({ shipment_id: Number(s.id), number: s.number, booking_id: Number(p.booking_id), status: s.status, plate: p.plate, driver: p.driver ? p.driver.name : null, destination: p.next_checkpoint ? p.next_checkpoint.name : null, ...(STATE.has(Number(s.id)) ? view(s.id, STATE.get(Number(s.id))) : { km: 0, total_km: p.route.distance_km, percent: 0 }) }));
}

const bearing = (a, b) => { const r = (x) => (x * Math.PI) / 180, y = Math.sin(r(b[1] - a[1])) * Math.cos(r(b[0])), x = Math.cos(r(a[0])) * Math.sin(r(b[0])) - Math.sin(r(a[0])) * Math.cos(r(b[0])) * Math.cos(r(b[1] - a[1])); return Math.round(((Math.atan2(y, x) * 180) / Math.PI + 360) % 360); };
const ACTIVE_MS = 30 * 60 * 1000;   // after the last click the truck keeps reporting (and phone pings stay pinned) for 30 minutes
let timer = null;
const PIN = new Map();   // dispatch id -> { lat, lng, driverId, label, at }  (position set by Admin: kept alive and phone pings pinned to it)
function pinTo(dispatchId, driverId, lat, lng, label) { if (!enabled()) return; PIN.set(Number(dispatchId), { lat, lng, driverId, label: label || null, at: Date.now() }); ensureTimer(); }

/** The demo position of a dispatch while an admin is driving it by hand, else null (used to pin the phone's own GPS pings to it). */
function pinned(dispatchId) {
  const pn = PIN.get(Number(dispatchId)); if (pn && Date.now() - pn.at < ACTIVE_MS) return { lat: pn.lat, lng: pn.lng, heading: null, speed: 0, admin_set: true, label: pn.label };
  for (const st of STATE.values()) if (st.dispatchId && Number(st.dispatchId) === Number(dispatchId) && Date.now() - st.lastAt < ACTIVE_MS) return { lat: st.lat, lng: st.lng, heading: st.heading, speed: Date.now() - st.movedAt < 25000 ? 45 : 0 };
  return null;
}
/** Re-send the current spot (no timeline entry) so the truck stays "live" in every app, even with the admin page closed. */
async function beat() {
  for (const [did, pn] of PIN) {
    if (Date.now() - pn.at > ACTIVE_MS) { PIN.delete(did); continue; }
    await sequelize.query("INSERT INTO driver_records (driver_id, dispatch_id, kind, status, data, created_at, updated_at) VALUES (:dr,:d,'location','synced',:data,:n,:n)", { replacements: { dr: pn.driverId, d: did, data: JSON.stringify({ lat: pn.lat, lng: pn.lng, speed: 0, accuracy: 5, recorded_at: new Date().toISOString(), simulated: true, admin_set: true, label: pn.label, keepalive: true }), n: new Date() } }).catch(() => {});
  }
  for (const [id, st] of STATE) {
    if (!st.dispatchId || Date.now() - st.lastAt > ACTIVE_MS) continue;
    const data = JSON.stringify({ lat: st.lat, lng: st.lng, speed: Date.now() - st.movedAt < 25000 ? 45 : 0, accuracy: 8, ...(st.heading != null ? { heading: st.heading } : {}), recorded_at: new Date().toISOString(), simulated: true, keepalive: true });
    await sequelize.query("INSERT INTO driver_records (driver_id, dispatch_id, kind, status, data, created_at, updated_at) VALUES (:dr,:d,'location','synced',:data,:n,:n)", { replacements: { dr: st.driverId, d: st.dispatchId, data, n: new Date() } }).catch(() => {});
  }
}
const ensureTimer = () => { if (timer || !enabled()) return; timer = setInterval(() => { beat().catch(() => {}); }, 20000); if (timer.unref) timer.unref(); };

/** action: forward | back (km, default 10) | start | end. Each move records a position like the driver app would, so admin map, customer app, transporter app and driver app all follow. */
async function move(shipmentId, b, c) {
  guard(c); b = b || {};
  const st = await load(shipmentId); const km = Math.min(500, Math.max(0.1, Number(b.km) || 10)); const a = String(b.action || 'forward');
  const next = a === 'start' ? 0 : a === 'end' ? st.total : a === 'back' ? Math.max(0, st.km - km) : a === 'hold' ? st.km : Math.min(st.total, st.km + km);
  const [lat, lng] = pointAt(st, next); const ahead = pointAt(st, Math.min(st.total, next + 0.3)); const behind = pointAt(st, Math.max(0, next - 0.3));
  const heading = bearing(a === 'back' ? ahead : behind, a === 'back' ? behind : ahead);
  const moving = a !== 'hold' && next !== st.km && next < st.total;
  await require('./ShipmentOps').simulatePosition(shipmentId, { latitude: lat, longitude: lng, speed: moving ? 45 : 0, accuracy: 8, heading }, c);
  const [d] = await q('SELECT id, driver_id FROM dispatches WHERE shipment_id = :s ORDER BY id DESC LIMIT 1', { s: Number(shipmentId) });
  Object.assign(st, { km: next, lat, lng, heading, dispatchId: d ? d.id : null, driverId: d ? d.driver_id : null, lastAt: Date.now(), movedAt: moving ? Date.now() : st.movedAt || 0 });
  ensureTimer();
  return { ...view(shipmentId, st), latitude: lat, longitude: lng, heading, action: a };
}

module.exports = { trips, move, enabled, pinned, pinTo };
