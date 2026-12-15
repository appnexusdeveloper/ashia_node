'use strict';
/** Transporter fleet map: live vehicle positions, depots (geofences), enter/exit events with push, and pickup/delivery coordinates for loads and trips. */
const { models, sequelize } = require('../models');
const J = (v) => { if (v && typeof v === 'object') return v; try { return JSON.parse(v || '{}'); } catch (_) { return {}; } };
const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const FRESH_MS = Number(process.env.FLEET_FRESH_MS || 10 * 60 * 1000);   // no fix for 10 min -> offline
const MOVING_KMH = 2;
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
    if (x && x.lat !== undefined && x.lng !== undefined) { const at = new Date(x.recorded_at || x.device_time || x.timestamp || r.created_at); return { lat: Number(x.lat), lng: Number(x.lng), heading: num(x.heading), speed: num(x.speed), accuracy: num(x.accuracy), at: Number.isNaN(at.getTime()) || at.getTime() > Date.now() + 60000 ? new Date(r.created_at) : at }; }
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
    let best = null; let driver = null;
    for (const d of drivers) {
      const [r] = await q("SELECT data, created_at FROM driver_records WHERE driver_id = :d AND kind = 'location' ORDER BY id DESC LIMIT 1", { d: d.id });
      if (!r) continue; const x = J(r.data); if (x.lat === undefined || x.lng === undefined) continue;
      const at = new Date(x.recorded_at || x.device_time || x.timestamp || r.created_at); const when = Number.isNaN(at.getTime()) ? new Date(r.created_at) : at;
      if (!best || when > best.at) { best = { lat: Number(x.lat), lng: Number(x.lng), heading: num(x.heading), speed: num(x.speed), at: when }; driver = d; }
    }
    if (!best) { const [g] = await q('SELECT last_latitude, last_longitude, last_speed, last_seen_at FROM driver_gps_devices WHERE vehicle_id = :v AND deleted_at IS NULL AND last_latitude IS NOT NULL ORDER BY last_seen_at DESC LIMIT 1', { v: v.id }); if (g) best = { lat: Number(g.last_latitude), lng: Number(g.last_longitude), heading: null, speed: num(g.last_speed), at: new Date(g.last_seen_at) }; }
    if (!driver && drivers[0]) driver = drivers[0];
    const age = best ? Date.now() - best.at.getTime() : Infinity;
    const state = !best || age > FRESH_MS ? 'offline' : (best.speed || 0) > MOVING_KMH ? 'moving' : 'idle';
    out.push({ vehicle_id: v.id, plate: v.plate, lat: best ? best.lat : null, lng: best ? best.lng : null, heading: best ? best.heading : null, speed: best ? best.speed : null, state, updated_at: best ? iso(best.at) : null, driver: driver ? { id: driver.id, name: driver.name, phone: driver.phone } : null, trip_id: tripOf[v.id] || null });
  }
  return out;
};

// ───────── depots
const depotView = (d) => ({ id: Number(d.id), name: d.name, lat: Number(d.lat), lng: Number(d.lng), radius_m: Number(d.radius_m), created_at: iso(d.created_at) });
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
  if (qs.vehicle_id) { w.push('e.vehicle_id = :v'); r.v = Number(qs.vehicle_id); } if (qs.depot_id) { w.push('e.depot_id = :dp'); r.dp = Number(qs.depot_id); } if (qs.event) { w.push('e.event = :e'); r.e = String(qs.event); }
  if (qs.from) { w.push('e.occurred_at >= :f'); r.f = new Date(qs.from); } if (qs.to) { w.push('e.occurred_at <= :to'); r.to = new Date(qs.to); }
  const rows = await q(`SELECT e.*, v.plate, d.name AS depot_name, dr.name AS driver_name FROM geofence_events e LEFT JOIN vehicles v ON v.id = e.vehicle_id LEFT JOIN partner_depots d ON d.id = e.depot_id LEFT JOIN drivers dr ON dr.id = e.driver_id WHERE ${w.join(' AND ')} ORDER BY e.id DESC LIMIT 1000`, r);
  return rows.map((e) => ({ id: Number(e.id), event: e.event, vehicle_id: e.vehicle_id ? Number(e.vehicle_id) : null, plate: e.plate || null, depot_id: Number(e.depot_id), depot_name: e.depot_name || null, driver_id: e.driver_id ? Number(e.driver_id) : null, driver_name: e.driver_name || null, lat: num(e.lat), lng: num(e.lng), occurred_at: iso(e.occurred_at) }));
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

/** Run geofence checks whenever the Driver app stores a location (single ping or batch). */
F.init = () => {
  const R = models.DriverRecord; if (!R || R.__geoHook) return; R.__geoHook = true;
  R.addHook('afterCreate', (r) => { if (r.kind !== 'location') return; const x = J(r.data); if (x.lat === undefined || x.lng === undefined) return; F.onPosition(r.driver_id, x.lat, x.lng, x.recorded_at || x.device_time || x.timestamp).catch((e) => console.warn('[geofence]', e.message)); });
};
module.exports = F;
