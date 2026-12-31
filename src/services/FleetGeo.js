'use strict';
/** Transporter fleet map: live vehicle positions, depots (geofences), enter/exit events with push, and pickup/delivery coordinates for loads and trips. */
const { models, sequelize } = require('../models');
const J = (v) => { if (v && typeof v === 'object') return v; try { return JSON.parse(v || '{}'); } catch (_) { return {}; } };
const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const FRESH_MS = Number(process.env.FLEET_FRESH_MS || 10 * 60 * 1000);   // no fix for 10 min -> offline
const MOVING_KMH = 5;   // above this speed: moving; at or below: idle once it has been stationary for IDLE_MS
const IDLE_MS = Number(process.env.FLEET_IDLE_MS || 5 * 60 * 1000);
const rad = (x) => (x * Math.PI) / 180;
const meters = (a, b, c, d) => { const R = 6371000; const dp = rad(c - a); const dl = rad(d - b); const h = Math.sin(dp / 2) ** 2 + Math.cos(rad(a)) * Math.cos(rad(c)) * Math.sin(dl / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); };
const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const iso = (d) => (d ? new Date(d).toISOString() : null);

const F = { meters };

/** Latest GPS fix of a driver (app pings, any trip), else of the GPS device bound to the vehicle: { lat, lng, heading, speed, accuracy, at: Date } or null. */
F.fixOf = async (driverId, vehicleId) => {
  if (driverId) {
    const [r] = await q("SELECT data, created_at FROM driver_records WHERE driver_id = :d AND kind = 'location' ORDER BY id DESC LIMIT 1", { d: driverId });
    const x = r ? J(r.data) : null;
    if (x && x.lat !== undefined && x.lng !== undefined) { const at = new Date(x.recorded_at || x.device_time || x.timestamp || r.created_at); return { lat: Number(x.lat), lng: Number(x.lng), heading: num(x.heading), speed: num(x.speed), accuracy: num(x.accuracy), set_by_admin: !!x.admin_set, label: x.admin_set ? (x.label || null) : null, at: Number.isNaN(at.getTime()) || at.getTime() > Date.now() + 60000 ? new Date(r.created_at) : at }; }
  }
  if (vehicleId) { const [g] = await q('SELECT last_latitude, last_longitude, last_speed, last_seen_at FROM driver_gps_devices WHERE vehicle_id = :v AND deleted_at IS NULL AND last_latitude IS NOT NULL ORDER BY last_seen_at DESC LIMIT 1', { v: vehicleId }); if (g) return { lat: Number(g.last_latitude), lng: Number(g.last_longitude), heading: null, speed: num(g.last_speed), accuracy: null, at: new Date(g.last_seen_at) }; }
  return null;
};
/** Latest GPS fix per vehicle: from the assigned driver's app pings, else the GPS device bound to the vehicle. */
F.positions = async (transporterId, tripOf = {}) => {
  const vehicles = await q('SELECT id, plate FROM vehicles WHERE transporter_id = :t AND deleted_at IS NULL ORDER BY id', { t: transporterId });
  const out = [];
  for (const v of vehicles) {
    const drivers = await q('SELECT id, name, phone FROM drivers WHERE vehicle_id = :v AND deleted_at IS NULL', { v: v.id });
    // smart-alert trips: the driver is linked to the vehicle by the trip (dispatches), not by drivers.vehicle_id
    for (const x of await q("SELECT DISTINCT dr.id, dr.name, dr.phone FROM dispatches d JOIN drivers dr ON dr.id = d.driver_id WHERE d.vehicle_id = :v AND d.status IN ('Assigned','Dispatched','In Transit') AND dr.deleted_at IS NULL", { v: v.id }).catch(() => [])) if (!drivers.some((d) => String(d.id) === String(x.id))) drivers.push(x);
    let best = null; let driver = null;
    for (const d of drivers) {
      const [r] = await q("SELECT data, created_at FROM driver_records WHERE driver_id = :d AND kind = 'location' ORDER BY id DESC LIMIT 1", { d: d.id });
      if (!r) continue; const x = J(r.data); if (x.lat === undefined || x.lng === undefined) continue;
      const at = new Date(x.recorded_at || x.device_time || x.timestamp || r.created_at); const when = Number.isNaN(at.getTime()) ? new Date(r.created_at) : at;
      if (!best || when > best.at) { best = { lat: Number(x.lat), lng: Number(x.lng), heading: num(x.heading), speed: num(x.speed), at: when, admin: !!x.admin_set, label: x.label || null }; driver = d; }
    }
    {   // the trip tracker's own pings (trip_pings) are the freshest source for a vehicle on a trip
      const [tp] = await q('SELECT p.lat, p.lng, p.speed, p.heading, p.captured_at, p.driver_id FROM trip_pings p JOIN dispatches d ON d.id = p.dispatch_id WHERE d.vehicle_id = :v AND p.is_mock = :f ORDER BY p.captured_at DESC LIMIT 1', { v: v.id, f: false }).catch(() => []);
      if (tp) { const at = new Date(tp.captured_at); if (!Number.isNaN(at.getTime()) && (!best || at > best.at)) { best = { lat: Number(tp.lat), lng: Number(tp.lng), heading: num(tp.heading), speed: num(tp.speed), at, admin: false }; const d = drivers.find((x) => String(x.id) === String(tp.driver_id)); if (d) driver = d; } }
    }
    if (!best) { const [g] = await q('SELECT last_latitude, last_longitude, last_speed, last_seen_at FROM driver_gps_devices WHERE vehicle_id = :v AND deleted_at IS NULL AND last_latitude IS NOT NULL ORDER BY last_seen_at DESC LIMIT 1', { v: v.id }); if (g) best = { lat: Number(g.last_latitude), lng: Number(g.last_longitude), heading: null, speed: num(g.last_speed), at: new Date(g.last_seen_at) }; }
    if (!driver && drivers[0]) driver = drivers[0];
    const age = best ? Date.now() - best.at.getTime() : Infinity;
    let state = !best || age > FRESH_MS ? 'offline' : (best.speed || 0) > MOVING_KMH ? 'moving' : 'idle';
    if (state === 'idle' && best) {   // idle only after IDLE_MS without leaving a 100 m circle (trip pings); a vehicle that has just slowed still counts as moving
      const [old] = await q('SELECT lat, lng FROM trip_pings p JOIN dispatches d ON d.id = p.dispatch_id WHERE d.vehicle_id = :v AND p.captured_at <= :a AND p.captured_at >= :b ORDER BY p.captured_at DESC LIMIT 1', { v: v.id, a: new Date(best.at.getTime() - IDLE_MS), b: new Date(best.at.getTime() - 2 * IDLE_MS) }).catch(() => []);
      if (old && meters(best.lat, best.lng, Number(old.lat), Number(old.lng)) > 100) state = 'moving';
    }
    out.push({ vehicle_id: v.id, plate: v.plate, lat: best ? best.lat : null, lng: best ? best.lng : null, heading: best ? best.heading : null, speed: best ? best.speed : null, state, updated_at: best ? iso(best.at) : null, set_by_admin: !!(best && best.admin), position_source: best ? (best.admin ? 'admin' : 'gps') : null, position_label: best && best.admin ? best.label : null, driver: driver ? { id: driver.id, name: driver.name, phone: driver.phone } : null, trip_id: tripOf[v.id] || null });
  }
  // enrich with the active trip: booking, next checkpoint, ETA (straight line x 1.3, estimate) and accuracy
  try {
    const GP = require('./GeoPoints');
    for (const o of out) {
      const [t] = await q("SELECT d.id dispatch_id, s.booking_id, s.destination, s.origin, f.booking_status FROM dispatches d JOIN shipments s ON s.id = d.shipment_id LEFT JOIN booking_offers f ON f.booking_id = s.booking_id WHERE d.vehicle_id = :v AND d.status = 'Assigned' ORDER BY d.id DESC LIMIT 1", { v: o.vehicle_id });
      o.booking_id = t ? Number(t.booking_id) : null; o.next_checkpoint = null; o.eta = null; if (t && !o.trip_id) o.trip_id = Number(t.dispatch_id);
      const [pg] = t ? await q('SELECT accuracy FROM trip_pings WHERE dispatch_id = :d ORDER BY captured_at DESC LIMIT 1', { d: t.dispatch_id }) : [null]; o.accuracy = pg && pg.accuracy != null ? Number(pg.accuracy) : null;
      if (!t || !t.booking_id) continue;
      const beforePickup = ['CONFIRMED', 'TRANSPORTER_ASSIGNED', 'VEHICLE_ASSIGNED', 'DRIVER_ASSIGNED'].includes(t.booking_status);
      o.next_checkpoint = beforePickup ? { kind: 'pickup', name: t.origin } : { kind: 'delivery', name: t.destination };
      const pts = await GP.bookingPoints(t.booking_id).catch(() => null); const target = pts && (beforePickup ? pts.pickup_point : pts.delivery_point);
      if (target && o.lat != null) o.eta = GP.eta({ lat: o.lat, lng: o.lng }, target, o.speed);
    }
  } catch (e) { /* enrichment is optional */ }
  return out;
};

/** Live location of a booking's vehicle (Transporter, Customer, Admin). `live` is true only for a fresh fix; a stale point is returned as `last_known` and never as the live position. */
/** Driving route { polyline (Google encoded), distance_km, minutes } from a point to the delivery point, built with the Google Routes API (key stays on the server).
 *  Cached ~60 s per booking so the apps' 15 s refresh does not hit Google each time; null when there is no key, no coordinates or Google fails. */
const ROUTE_CACHE = new Map();
async function drivingRoute(bookingId, from, to) {
  const key = process.env.GOOGLE_MAPS_API_KEY; const ok = (x) => x && Number.isFinite(Number(x.lat)) && Number.isFinite(Number(x.lng));
  if (!key || !ok(from) || !ok(to)) return null;
  const sig = [from.lat, from.lng, to.lat, to.lng].map((n) => Number(n).toFixed(3)).join(','); const hit = ROUTE_CACHE.get(String(bookingId));
  if (hit && hit.sig === sig && Date.now() - hit.at < 60000) return hit.route;
  if (hit && hit.pending && hit.sig === sig) return hit.pending;
  const work = (async () => {
    const ctl = new AbortController(); const to_ = setTimeout(() => ctl.abort(), 6000); const ll = (x) => ({ location: { latLng: { latitude: Number(x.lat), longitude: Number(x.lng) } } });
    try {
      const r = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', { method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'routes.polyline.encodedPolyline,routes.distanceMeters,routes.duration' }, body: JSON.stringify({ origin: ll(from), destination: ll(to), travelMode: 'DRIVE' }) });
      const j = await r.json(); const rt = j && j.routes && j.routes[0]; if (!rt || !rt.polyline || !rt.polyline.encodedPolyline) return null;
      return { polyline: rt.polyline.encodedPolyline, distance_km: rt.distanceMeters != null ? Math.round(rt.distanceMeters / 100) / 10 : null, minutes: rt.duration ? Math.round(parseInt(String(rt.duration), 10) / 60) : null };
    } catch (e) { return null; } finally { clearTimeout(to_); }
  })();
  ROUTE_CACHE.set(String(bookingId), { sig, at: Date.now(), pending: work, route: null });
  const route = await work; ROUTE_CACHE.set(String(bookingId), { sig, at: route ? Date.now() : Date.now() - 45000, route });   // a failure is retried after ~15 s
  return route;
}
F.liveForBooking = async (bookingId, opts = {}) => {
  const o = await liveBase(bookingId, opts); if (!o) return o;
  const from = o.lat != null ? { lat: o.lat, lng: o.lng } : (o.last_known || o.pickup); const route = await drivingRoute(bookingId, from, o.delivery).catch(() => null);
  if (route || !opts.customer) o.route = route; return o;
};
const liveBase = async (bookingId, opts = {}) => {
  const none = { booking_id: Number(bookingId), live: false, state: 'offline', tracking: 'not_started', lat: null, lng: null, updated_at: null, age_seconds: null, last_known: null, pickup: null, delivery: null };
  const [d] = await q("SELECT d.id, d.vehicle_id, d.driver_id, d.transporter_id FROM dispatches d JOIN shipments s ON s.id = d.shipment_id WHERE s.booking_id = :b ORDER BY d.id DESC LIMIT 1", { b: bookingId }).catch(() => []);
  const GP = require('./GeoPoints'); const pts = await GP.bookingPoints(bookingId).catch(() => null); if (pts) { none.pickup = pts.pickup_point || null; none.delivery = pts.delivery_point || null; }
  if (!d || !d.vehicle_id) return none;
  const all = await F.positions(d.transporter_id).catch(() => []); const v = all.find((x) => String(x.vehicle_id) === String(d.vehicle_id)); if (!v || v.lat == null) return { ...none, tracking: 'waiting_for_signal', trip_id: Number(d.id) };
  const age = v.updated_at ? Math.max(0, Math.round((Date.now() - new Date(v.updated_at).getTime()) / 1000)) : null; const live = v.state !== 'offline';
  const base = { ...none, trip_id: Number(d.id), live, state: v.state, tracking: live ? 'live' : 'signal_lost', updated_at: v.updated_at, age_seconds: age, set_by_admin: !!v.set_by_admin, position_source: v.position_source || null, position_label: v.position_label || null, position_note: v.set_by_admin ? 'Position set by Admin (not live GPS).' : null, eta: v.eta || null, next_checkpoint: v.next_checkpoint || null };
  const fix = { lat: v.lat, lng: v.lng, heading: v.heading, speed: v.speed, accuracy: v.accuracy == null ? null : v.accuracy };
  if (live) Object.assign(base, fix); else base.last_known = { lat: v.lat, lng: v.lng, at: v.updated_at };
  if (!opts.customer) { base.vehicle = { id: v.vehicle_id, plate: v.plate }; base.driver = v.driver ? { id: v.driver.id, name: v.driver.name, phone: v.driver.phone } : null; }
  return base;
};
/** Is the trip's truck at the delivery point? { checked:false } when the booking has no delivery coordinates (cannot be verified); else { checked:true, ok, distance_m, radius_m }. radiusKm 0 = check is off. */
F.deliveryCheckSkipped = () => process.env.SKIP_DELIVERY_GEOFENCE === '1' && ![process.env.APP_ENV, process.env.NODE_ENV].includes('production') && require('../support/PaymentMode').mode() !== 'live';
F.deliveryCheck = async (bookingId, radiusKm) => {
  const rk = Number(radiusKm); if (!(rk > 0)) return { checked: false };
  // local / test servers only: SKIP_DELIVERY_GEOFENCE=1 lets delivery and POD be tried from anywhere. Ignored on a production or live-payment server.
  if (F.deliveryCheckSkipped()) return { checked: false };
  const b = await liveBase(bookingId, {}).catch(() => null); const de = b && b.delivery; if (!de || de.lat == null || de.lng == null) return { checked: false };
  const pos = b.lat != null ? { lat: b.lat, lng: b.lng } : (b.last_known || null); const radius_m = Math.round(rk * 1000);
  if (!pos) return { checked: true, ok: false, no_position: true, radius_m };
  const m = meters(Number(pos.lat), Number(pos.lng), Number(de.lat), Number(de.lng)); return { checked: true, ok: m <= radius_m, distance_m: Math.round(m), radius_m };
};
const deliveryMsg = (c) => (c.no_position ? 'Your truck has not reported a location yet. The delivery can be confirmed only once the driver reaches the delivery point.' : `The driver is still about ${(c.distance_m / 1000).toFixed(1)} km from the delivery point. Delivery can be marked only after the driver reaches the delivery address (within ${(c.radius_m / 1000).toFixed(1)} km).`);
F.deliveryMessage = deliveryMsg;
/** Admin control tower: latest position of every transporter's vehicles, with the active trip's pickup/delivery pins. */
F.allPositions = async () => {
  const ts = await q('SELECT DISTINCT t.id, t.name FROM transporters t JOIN vehicles v ON v.transporter_id = t.id WHERE v.deleted_at IS NULL').catch(() => []);
  const GP = require('./GeoPoints'); const out = [];
  for (const t of ts) {
    for (const p of await F.positions(t.id).catch(() => [])) {
      const o = { ...p, transporter_id: t.id, transporter: t.name, pickup: null, delivery: null };
      if (o.booking_id) { const pts = await GP.bookingPoints(o.booking_id).catch(() => null); if (pts) { o.pickup = pts.pickup_point || null; o.delivery = pts.delivery_point || null; } }
      out.push(o);
    }
  }
  // road route from each vehicle to its delivery point (cached ~60 s per booking, so the map's 10 s refresh does not hit Google each time)
  await Promise.all(out.map(async (o) => { if (o.booking_id && o.delivery) { const from = o.lat != null ? { lat: o.lat, lng: o.lng } : o.pickup; o.route = await drivingRoute(o.booking_id, from, o.delivery).catch(() => null); } }));
  return out;
};

/** Admin exceptions board: trip exceptions recorded by the trip tracker (off route, stopped too long, GPS lost, late, missed checkpoint). */
const EXC = { off_route: ['Off route', 'high'], stopped_too_long: ['Stopped too long', 'medium'], gps_lost: ['GPS signal lost', 'critical'], late: ['Running late', 'medium'], missed_checkpoint: ['Missed checkpoint', 'critical'] };
F.exceptions = async (days = 7) => {
  const since = new Date(Date.now() - Math.min(Math.max(Number(days) || 7, 1), 90) * 86400000);
  const rows = await q(`SELECT e.id, e.event, e.occurred_at, e.minutes, e.note, e.checkpoint_name, e.booking_id, e.dispatch_id, e.lat, e.lng, v.plate, dr.name driver_name, dr.phone driver_phone, t.name transporter_name
    FROM geofence_events e LEFT JOIN vehicles v ON v.id = e.vehicle_id LEFT JOIN drivers dr ON dr.id = e.driver_id LEFT JOIN transporters t ON t.id = e.transporter_id
    WHERE e.event IN ('off_route','stopped_too_long','gps_lost','late','missed_checkpoint') AND e.occurred_at >= :s ORDER BY e.occurred_at DESC LIMIT 300`, { s: since });
  const items = rows.map((r) => ({ id: Number(r.id), type: r.event, label: EXC[r.event][0], severity: EXC[r.event][1], at: iso(r.occurred_at), minutes: r.minutes == null ? null : Number(r.minutes), checkpoint: r.checkpoint_name || null, note: r.note || null, booking_id: r.booking_id ? Number(r.booking_id) : null, plate: r.plate || null, driver: r.driver_name || null, transporter: r.transporter_name || null, lat: num(r.lat), lng: num(r.lng), driver_phone: r.driver_phone || null }));
  // what Admin already did about each exception (item 140): acknowledged flag + the action log
  try { if (items.length) { const acts = await q(`SELECT event_id, action, note, user_name, created_at FROM exception_actions WHERE event_id IN (${items.map((i) => i.id).join(',')}) ORDER BY id`); const by = {}; for (const a of acts) (by[a.event_id] = by[a.event_id] || []).push({ action: a.action, note: a.note, by: a.user_name, at: iso(a.created_at) }); for (const i of items) { i.actions = by[i.id] || []; i.acknowledged = i.actions.some((a) => a.action === 'acknowledge'); } } } catch (_) { /* table not migrated yet */ }
  const dayAgo = Date.now() - 86400000;
  return { items, summary: { total: items.length, last_24h: items.filter((i) => new Date(i.at).getTime() >= dayAgo).length, critical: items.filter((i) => i.severity === 'critical').length, vehicles_affected: new Set(items.map((i) => i.plate).filter(Boolean)).size }, days: Number(days) || 7 };
};

/** Admin Delayed & At-Risk board. Delayed = on the road and (status Delayed, or past its expected delivery date).
 *  At risk = on the road, not yet delayed, and (due today/tomorrow, or a tracking exception in the last 24 h). */
F.delayedAtRisk = async () => {
  const rows = await q(`SELECT s.id, s.number, s.booking_id, s.origin, s.destination, s.status, s.priority, s.expected_delivery_date, s.eta, s.value, c.name customer_name, t.name transporter_name, v.plate, d.name driver_name
    FROM shipments s LEFT JOIN customers c ON c.id = s.customer_id LEFT JOIN transporters t ON t.id = s.transporter_id LEFT JOIN vehicles v ON v.id = s.vehicle_id LEFT JOIN drivers d ON d.id = s.driver_id
    WHERE s.deleted_at IS NULL AND s.status IN ('Picked Up','Dispatched','In Transit','Delayed','Arrived at Hub','Out for Delivery','Delivery Attempted','On Hold') ORDER BY s.id DESC LIMIT 500`);
  const bookingIds = rows.map((r) => r.booking_id).filter(Boolean);
  const exc = bookingIds.length ? await q("SELECT booking_id, event FROM geofence_events WHERE event IN ('off_route','stopped_too_long','gps_lost','late','missed_checkpoint') AND occurred_at >= :s AND booking_id IN (:ids)", { s: new Date(Date.now() - 86400000), ids: bookingIds }).catch(() => []) : [];
  const excBy = {}; for (const e of exc) (excBy[e.booking_id] = excBy[e.booking_id] || new Set()).add(EXC[e.event][0]);
  const day = (x) => { if (!x) return null; const d = new Date(x); return Number.isNaN(d.getTime()) ? null : Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()); };
  const now = new Date(); const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const items = [];
  for (const r of rows) {
    const due = day(r.expected_delivery_date || r.eta); const daysLate = due == null ? 0 : Math.round((today - due) / 86400000);
    const reasons = []; let bucket = null;
    if (r.status === 'Delayed') reasons.push('Marked delayed');
    if (daysLate > 0) reasons.push(`${daysLate} day${daysLate > 1 ? 's' : ''} past expected delivery`);
    if (reasons.length) bucket = 'delayed';
    else {
      if (due != null && due - today <= 86400000 && !['Out for Delivery', 'Delivery Attempted'].includes(r.status)) reasons.push(due === today ? 'Due today, not out for delivery' : 'Due tomorrow');
      if (r.status === 'On Hold') reasons.push('On hold');
      for (const x of excBy[r.booking_id] || []) reasons.push(x);
      if (reasons.length) bucket = 'at_risk';
    }
    if (!bucket) continue;
    items.push({ id: Number(r.id), number: r.number, booking_id: r.booking_id ? Number(r.booking_id) : null, route: [r.origin, r.destination].filter(Boolean).join(' → '), status: r.status, bucket, days_late: Math.max(daysLate, 0), due: due == null ? null : new Date(due).toISOString().slice(0, 10), reasons, customer: r.customer_name || null, transporter: r.transporter_name || null, plate: r.plate || null, driver: r.driver_name || null, value: num(r.value) || 0 });
  }
  items.sort((a, b) => (a.bucket === b.bucket ? b.days_late - a.days_late : a.bucket === 'delayed' ? -1 : 1));
  const delayed = items.filter((i) => i.bucket === 'delayed');
  return { items, summary: { delayed: delayed.length, at_risk: items.length - delayed.length, avg_days_late: delayed.length ? +(delayed.reduce((s, i) => s + i.days_late, 0) / delayed.length).toFixed(1) : 0, value_exposed: items.reduce((s, i) => s + i.value, 0) } };
};

/** Admin control tower (Global Shipment Overview): counts, delivery countries and the shipments on the road. */
F.overview = async () => {
  const ROAD = "('Picked Up','Dispatched','In Transit','Delayed','Arrived at Hub','Out for Delivery','Delivery Attempted','On Hold')";
  const [c] = await q(`SELECT SUM(CASE WHEN status IN ('Picked Up','Dispatched','In Transit','Delayed','Arrived at Hub','Out for Delivery') THEN 1 ELSE 0 END) in_transit,
      SUM(CASE WHEN status = 'Delivered' AND updated_at >= :d THEN 1 ELSE 0 END) delivered_30d FROM shipments WHERE deleted_at IS NULL`, { d: new Date(Date.now() - 30 * 86400000) });
  const da = await F.delayedAtRisk();
  const countries = await q(`SELECT COALESCE(NULLIF(ba.country, ''), 'Unknown') country, COUNT(*) n FROM shipments s JOIN booking_addresses ba ON ba.booking_id = s.booking_id AND ba.type = 'Delivery'
      WHERE s.deleted_at IS NULL AND s.status IN ${ROAD} GROUP BY 1 ORDER BY n DESC LIMIT 10`).catch(() => []);
  const active = await q(`SELECT s.id, s.number, s.origin, s.destination, s.status, s.expected_delivery_date, s.eta, cu.name customer_name, t.name transporter_name, v.plate
      FROM shipments s LEFT JOIN customers cu ON cu.id = s.customer_id LEFT JOIN transporters t ON t.id = s.transporter_id LEFT JOIN vehicles v ON v.id = s.vehicle_id
      WHERE s.deleted_at IS NULL AND s.status IN ${ROAD} ORDER BY s.id DESC LIMIT 50`);
  const flagOf = Object.fromEntries(da.items.map((i) => [i.id, i.bucket]));
  return {
    summary: { in_transit: Number(c.in_transit) || 0, delivered_30d: Number(c.delivered_30d) || 0, delayed: da.summary.delayed, at_risk: da.summary.at_risk, countries_active: countries.filter((r) => r.country !== 'Unknown').length },
    countries: countries.map((r) => ({ country: r.country, count: Number(r.n) })),
    active: active.map((s) => ({ id: Number(s.id), number: s.number, route: [s.origin, s.destination].filter(Boolean).join(' → '), status: s.status, due: s.expected_delivery_date || s.eta ? new Date(s.expected_delivery_date || s.eta).toISOString().slice(0, 10) : null, customer: s.customer_name || null, transporter: s.transporter_name || null, plate: s.plate || null, flag: flagOf[s.id] || null })),
  };
};

// ───────── depots
const depotView = (d) => ({ id: Number(d.id), name: d.name, type: d.type || 'yard', address: d.address || null, notes: d.notes || null, lat: Number(d.lat), lng: Number(d.lng), radius_m: Number(d.radius_m), created_at: iso(d.created_at) });
F.depotView = depotView;
F.depots = (tid) => q('SELECT * FROM partner_depots WHERE transporter_id = :t AND deleted_at IS NULL ORDER BY id', { t: tid });
F.depotOwn = async (tid, id) => { const [d] = await q('SELECT * FROM partner_depots WHERE id = :i AND transporter_id = :t AND deleted_at IS NULL', { i: Number(id) || 0, t: tid }); return d || null; };

// ───────── geofence detection (called for every driver location ping)
F.onPosition = async (driverId, lat, lng, at) => {
  lat = Number(lat); lng = Number(lng); if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
  const [d] = await q('SELECT id, name, vehicle_id, transporter_id FROM drivers WHERE id = :i', { i: driverId }); if (!d || !d.transporter_id) return;
  const depots = await F.depots(d.transporter_id); if (!depots.length) return;
  const when = at && !Number.isNaN(new Date(at).getTime()) ? new Date(at) : new Date();
  for (const dep of depots) {
    const inside = meters(lat, lng, Number(dep.lat), Number(dep.lng)) <= Number(dep.radius_m);
    const [last] = await q('SELECT event FROM geofence_events WHERE depot_id = :dp AND ((:v IS NOT NULL AND vehicle_id = :v) OR (:v IS NULL AND driver_id = :d AND vehicle_id IS NULL)) ORDER BY id DESC LIMIT 1', { dp: dep.id, v: d.vehicle_id || null, d: d.id });
    const was = last && last.event === 'enter';
    if (inside === was || (!inside && !last)) continue;
    const event = inside ? 'enter' : 'exit';
    await run('INSERT INTO geofence_events (transporter_id, vehicle_id, driver_id, depot_id, event, lat, lng, occurred_at, created_at, updated_at) VALUES (:t,:v,:d,:dp,:e,:la,:ln,:at,:n,:n)', { t: d.transporter_id, v: d.vehicle_id || null, d: d.id, dp: dep.id, e: event, la: lat, ln: lng, at: when, n: new Date() });
    const [veh] = d.vehicle_id ? await q('SELECT plate FROM vehicles WHERE id = :i', { i: d.vehicle_id }) : [null];
    const title = `Vehicle ${event === 'enter' ? 'arrived at' : 'left'} ${dep.name}`; const body = `${veh ? veh.plate : 'A vehicle'} (${d.name}) ${event === 'enter' ? 'entered' : 'left'} ${dep.name}.`;
    await F.notify(d.transporter_id, title, body, { type: 'geofence', event, vehicle_id: d.vehicle_id, depot_id: dep.id });
  }
};
/** In-app notification + best-effort push to the transporter's registered devices. */
F.notify = async (tid, title, body, data = {}) => {
  const extra = {}; for (const [k, v] of Object.entries(data)) if (v !== null && v !== undefined) extra[k] = String(v);
  await models.PartnerRecord.create({ transporter_id: tid, kind: 'notification', status: 'unread', data: { title, body, ...extra } }).catch(() => {});
  Promise.resolve().then(async () => {
    const devs = await q("SELECT ref, data FROM partner_records WHERE transporter_id = :t AND kind = 'device' AND status = 'active'", { t: tid }); const Push = require('./Push');
    await Promise.all(devs.map((x) => Push.send({ token: x.ref, platform: J(x.data).platform }, title, body, null, extra).catch(() => false)));
  }).catch(() => {});
};
F.events = async (tid, qs = {}) => {
  const w = ['e.transporter_id = :t']; const r = { t: tid };
  if (qs.event) { const m = { entered: 'enter', left: 'exit' }; qs = { ...qs, event: m[qs.event] || qs.event }; }
  w.push("e.event <> 'route_resumed'");
  if (qs.vehicle_id) { w.push('e.vehicle_id = :v'); r.v = Number(qs.vehicle_id); } if (qs.depot_id) { w.push('e.depot_id = :dp'); r.dp = Number(qs.depot_id); } if (qs.event) { w.push('e.event = :e'); r.e = String(qs.event); }
  if (qs.from) { w.push('e.occurred_at >= :f'); r.f = new Date(qs.from); } if (qs.to) { w.push('e.occurred_at <= :to'); r.to = new Date(qs.to); }
  const rows = await q(`SELECT e.*, v.plate, d.name AS depot_name, dr.name AS driver_name FROM geofence_events e LEFT JOIN vehicles v ON v.id = e.vehicle_id LEFT JOIN partner_depots d ON d.id = e.depot_id LEFT JOIN drivers dr ON dr.id = e.driver_id WHERE ${w.join(' AND ')} ORDER BY e.id DESC LIMIT 1000`, r);
  return rows.map((e) => ({ id: Number(e.id), event: ({ enter: 'entered', exit: 'left' })[e.event] || e.event, vehicle_id: e.vehicle_id ? Number(e.vehicle_id) : null, plate: e.plate || null, depot_id: e.depot_id ? Number(e.depot_id) : null, depot_name: e.depot_name || null, checkpoint_name: e.checkpoint_name || null, minutes: e.minutes == null ? null : Number(e.minutes), booking_id: e.booking_id ? Number(e.booking_id) : null, driver_id: e.driver_id ? Number(e.driver_id) : null, driver_name: e.driver_name || null, lat: num(e.lat), lng: num(e.lng), occurred_at: iso(e.occurred_at) }));
};

// ───────── coordinates for loads / trips
const kindMap = { pickup: ['pickup', 'origin', 'loading'], delivery: ['delivery', 'destination', 'dropoff', 'unloading'] };
/** Pickup/delivery coordinates of a marketplace load. Missing ones are geocoded from the address once (best effort, 3 s) and saved. */
F.loadCoords = async (loadId, { geocode = false } = {}) => {
  const rows = await q('SELECT id, kind, address, city, state, country, lat, lng FROM marketplace_load_addresses WHERE load_id = :l ORDER BY id', { l: loadId });
  const pick = (names) => rows.find((r) => names.includes(String(r.kind || '').toLowerCase()));
  const resolve = async (r, fallbackText) => {
    if (r && r.lat !== null && r.lng !== null) return { lat: Number(r.lat), lng: Number(r.lng) };
    if (!geocode) return null;
    const text = r ? [r.address, r.city, r.state, r.country].filter(Boolean).join(', ') : fallbackText; if (!text) return null;
    const g = await Promise.race([require('./Maps').geocode(text), new Promise((x) => setTimeout(() => x(null), 3000))]).catch(() => null);
    if (!g) return null; if (r) await run('UPDATE marketplace_load_addresses SET lat = :la, lng = :ln WHERE id = :i', { la: g.lat, ln: g.lon, i: r.id }).catch(() => {});
    return { lat: g.lat, lng: g.lon };
  };
  const [load] = await q('SELECT origin, destination FROM marketplace_loads WHERE id = :l', { l: loadId });
  const p = await resolve(pick(kindMap.pickup), load && load.origin); const d = await resolve(pick(kindMap.delivery), load && load.destination);
  const wps = rows.filter((r) => !kindMap.pickup.concat(kindMap.delivery).includes(String(r.kind || '').toLowerCase()) && r.lat !== null && r.lng !== null).map((r) => ({ name: r.address || r.city || r.kind, lat: Number(r.lat), lng: Number(r.lng) }));
  return { pickup: p, delivery: d, waypoints: wps };
};
/** Straight-line km x 1.25 road factor when the routing service is unreachable. */
F.distanceKm = (p, d) => (p && d ? Math.round((meters(p.lat, p.lng, d.lat, d.lng) / 1000) * 1.25) : null);
F.tripGeo = async (load) => {
  const c = await F.loadCoords(load.id, { geocode: true }); let km = null; let source = null;
  if (c.pickup && c.delivery) { try { const r = await Promise.race([require('./Maps').distanceKm(load.origin, load.destination), new Promise((x) => setTimeout(() => x(null), 3000))]); if (r) { km = r; source = 'route'; } } catch (_) { /* fall through */ } if (km === null) { km = F.distanceKm(c.pickup, c.delivery); source = 'estimate'; } }
  return { pickup: { address: load.origin, lat: c.pickup ? c.pickup.lat : null, lng: c.pickup ? c.pickup.lng : null }, delivery: { address: load.destination, lat: c.delivery ? c.delivery.lat : null, lng: c.delivery ? c.delivery.lng : null }, waypoints: c.waypoints, distance_km: km, distance_source: source };
};

/** Fill pickup/delivery coordinates for open loads that lack them: one geocode per second (provider fair use), at most `max` loads per run. */
F.backfill = async (max = 15) => {
  const rows = await q("SELECT id FROM marketplace_loads WHERE status IN ('Open','Open for Bidding','Awarded','In Transit') AND id IN (SELECT load_id FROM marketplace_load_addresses WHERE lat IS NULL) ORDER BY id DESC LIMIT :m", { m: max });
  for (const r of rows) { await F.loadCoords(r.id, { geocode: true }).catch(() => {}); await new Promise((x) => setTimeout(x, 1100)); }
  return rows.length;
};

/** A genuine device ping (not one pinned to an Admin-set spot) supersedes the position Admin set by hand: the shipment's "last position" text and the stored Admin position follow the live GPS again. Never throws. */
F.liveResumed = async (dispatchId, x) => {
  try {
    if (!dispatchId || x.admin_set || x.pinned_by_admin_demo || !Number.isFinite(Number(x.lat)) || !Number.isFinite(Number(x.lng))) return;
    const sq = sequelize; const [d] = await sq.query('SELECT shipment_id FROM dispatches WHERE id = :i', { replacements: { i: dispatchId }, type: 'SELECT' }); if (!d || !d.shipment_id) return;
    await sq.query('UPDATE shipments SET current_location = :l, last_tracked_at = :n WHERE id = :s', { replacements: { l: `${Number(x.lat).toFixed(5)}, ${Number(x.lng).toFixed(5)}`, n: new Date(), s: d.shipment_id } });
    await sq.query('UPDATE trip_state SET pos_lat = NULL, pos_lng = NULL, pos_label = NULL, pos_set_at = NULL, pos_set_by = NULL WHERE shipment_id = :s AND pos_lat IS NOT NULL', { replacements: { s: d.shipment_id } }).catch(() => {});
  } catch (e) { /* best effort */ }
};
/** Run geofence checks whenever the Driver app stores a location (single ping or batch). */
F.init = () => {
  const R = models.DriverRecord; if (!R || R.__geoHook) return; R.__geoHook = true;
  // Demo / QA: while an admin is driving a trip by hand (Live map > Manual trip control), the phone's own GPS pings for that trip are replaced by the demo position so every app shows the same truck spot
  R.addHook('beforeCreate', (r) => { try { if (r.kind !== 'location' || !r.dispatch_id) return; const x = J(r.data); if (x.simulated) return; const p = require('./DemoDrive').pinned(r.dispatch_id); if (p) r.data = { ...x, lat: p.lat, lng: p.lng, speed: p.speed, ...(p.heading != null ? { heading: p.heading } : {}), ...(p.admin_set ? { admin_set: true, label: p.label } : {}), accuracy: 8, simulated: true, pinned_by_admin_demo: true }; } catch (e) { /* never block a ping */ } });
  R.addHook('afterCreate', (r) => { if (r.kind !== 'location') return; const x = J(r.data); if (x.lat === undefined || x.lng === undefined) return; if (r.dispatch_id) F.liveResumed(r.dispatch_id, x); if (!r.dispatch_id) F.onPosition(r.driver_id, x.lat, x.lng, r.createdAt).catch((e) => console.warn('[geofence]', e.message));   /* off-trip pings: depot enter/exit (trips are handled by TripGeo) */ if (r.dispatch_id) require('./TripGeo').process(r.dispatch_id, [x]).catch((e) => console.warn('[geofence]', e.message)); });   // TripGeo: 2-ping confirm, accuracy filter, mock filter, off-route / stopped alerts
};
module.exports = F;
