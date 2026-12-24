'use strict';
/**
 * Trip geofence / route alerts from driver GPS pings.
 * Rules: events use the phone's captured_at (not arrival time); late batches are accepted and replayed in time order; an enter/leave needs
 * CONFIRM_PINGS qualifying pings in a row (accuracy <= ACCURACY_M, not mock); one alert per event; mock-location pings are stored but never used.
 * Event names stored: enter, exit, off_route, stopped_too_long, gps_lost  (the API shows entered / left).
 * missed_checkpoint and late need planned checkpoint windows, which the route plan does not carry yet: not raised.
 */
const { sequelize } = require('../models');

const q = (sql, r) => sequelize.query(sql, { replacements: r || {}, type: 'SELECT' });
const run = (sql, r) => sequelize.query(sql, { replacements: r || {} });
const num = (v) => (v === '' || v === null || v === undefined ? NaN : Number(v));
const rad = (d) => (d * Math.PI) / 180;
const meters = (a, b, c, d) => { const R = 6371000; const dp = rad(c - a); const dl = rad(d - b); const h = Math.sin(dp / 2) ** 2 + Math.cos(rad(a)) * Math.cos(rad(c)) * Math.sin(dl / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); };

const ENV = globalThis.process.env;   // this module defines its own process() function, which hides Node's global
const CFG = { ACCURACY_M: Number(ENV.GEO_ACCURACY_M) || 50, CONFIRM_PINGS: Number(ENV.GEO_CONFIRM_PINGS) || 2, GPS_LOST_MIN: Number(ENV.GEO_GPS_LOST_MIN) || 10,
  STOP_MIN: Number(ENV.GEO_STOP_MIN) || 30, STOP_RADIUS_M: 100, CORRIDOR_KM: Number(ENV.GEO_CORRIDOR_KM) || 10, TRACK_AFTER_DELIVERY_MIN: 30 };
// ── Admin geofence thresholds (item 142): smart_alert_settings name 'geofence.cfg' overrides the env / default values; cached for 30 s.
const CFG_LIMITS = { ACCURACY_M: [5, 500], CONFIRM_PINGS: [1, 10], GPS_LOST_MIN: [1, 240], STOP_MIN: [5, 480], STOP_RADIUS_M: [20, 1000], CORRIDOR_KM: [0.5, 100], TRACK_AFTER_DELIVERY_MIN: [0, 1440] };
const CFG_BASE = { ...CFG}; let cfgAt = 0;
async function loadCfg(force) {
  if (!force && Date.now() - cfgAt < 30000) return CFG; cfgAt = Date.now();
  try { const [r] = await q("SELECT value FROM smart_alert_settings WHERE name = 'geofence.cfg'"); const o = r ? (typeof r.value === 'string' ? JSON.parse(r.value) : r.value) : {}; for (const k of Object.keys(CFG_LIMITS)) { const v = Number(o && o[k]); CFG[k] = Number.isFinite(v) && v >= CFG_LIMITS[k][0] && v <= CFG_LIMITS[k][1] ? v : CFG_BASE[k]; } } catch (e) { /* keep current values */ }
  return CFG;
}
async function cfgSettings() { await loadCfg(true); return { ...CFG, limits: CFG_LIMITS }; }
async function saveCfg(b, ctx) {
  const e = {}; const put = {}; b = b || {};
  for (const [k, [lo, hi]] of Object.entries(CFG_LIMITS)) { if (b[k] === undefined || b[k] === '') continue; const v = Number(b[k]); if (!(v >= lo && v <= hi)) e[k] = [`Must be between ${lo} and ${hi}.`]; else put[k] = v; }
  if (Object.keys(e).length) throw Object.assign(new Error('Invalid settings.'), { status: 422, errors: e });
  const [r] = await q("SELECT value FROM smart_alert_settings WHERE name = 'geofence.cfg'"); const cur = r ? (typeof r.value === 'string' ? JSON.parse(r.value) : r.value) : {}; const val = JSON.stringify({ ...cur, ...put });
  for (const k of Object.keys(put)) await require('./SmartAlert').auditSetting('geofence.' + k, cur[k], put[k], ctx);
  if (r) await run("UPDATE smart_alert_settings SET value = :v, updated_at = :n WHERE name = 'geofence.cfg'", { v: val, n: new Date() }); else await run("INSERT INTO smart_alert_settings (name, value, created_at, updated_at) VALUES ('geofence.cfg', :v, :n, :n)", { v: val, n: new Date() });
  return cfgSettings();
}
const KEYS = ['entered', 'left', 'off_route', 'stopped', 'late', 'missed_checkpoint', 'gps_lost'];
const SETTING_KEY = { enter: 'entered', exit: 'left', off_route: 'off_route', stopped_too_long: 'stopped', gps_lost: 'gps_lost' };
const OUT = { enter: 'entered', exit: 'left' }; const IN = { entered: 'enter', left: 'exit' };

// ── alert settings (item 134)
const defaults = () => ({ events: Object.fromEntries(KEYS.map((k) => [k, true])), quiet_hours: { enabled: false, from: '22:00', to: '06:00' } });
const parse = (v) => { if (!v) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return null; } };
async function settingsOf(tid) {
  const [r] = await q('SELECT events, quiet_hours FROM partner_geofence_settings WHERE transporter_id = :t', { t: tid }); const d = defaults(); if (!r) return d;
  return { events: { ...d.events, ...(parse(r.events) || {}) }, quiet_hours: { ...d.quiet_hours, ...(parse(r.quiet_hours) || {}) } };
}
const hhmm = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v));
async function saveSettings(tid, b) {
  b = b || {}; const cur = await settingsOf(tid); const e = {};
  if (b.events !== undefined) { if (!b.events || typeof b.events !== 'object' || Array.isArray(b.events)) e.events = 'events must be an object.'; else for (const [k, v] of Object.entries(b.events)) { if (!KEYS.includes(k)) e[`events.${k}`] = 'Unknown event.'; else if (typeof v !== 'boolean') e[`events.${k}`] = 'Must be true or false.'; else cur.events[k] = v; } }
  if (b.quiet_hours !== undefined) { const h = b.quiet_hours || {}; if (typeof h !== 'object') e.quiet_hours = 'quiet_hours must be an object.'; else { if (h.enabled !== undefined) { if (typeof h.enabled !== 'boolean') e['quiet_hours.enabled'] = 'Must be true or false.'; else cur.quiet_hours.enabled = h.enabled; } for (const k of ['from', 'to']) if (h[k] !== undefined) { if (!hhmm(h[k])) e[`quiet_hours.${k}`] = 'Use HH:mm.'; else cur.quiet_hours[k] = h[k]; } } }
  if (Object.keys(e).length) throw Object.assign(new Error('Invalid settings.'), { status: 422, errors: e });
  const [ex] = await q('SELECT id FROM partner_geofence_settings WHERE transporter_id = :t', { t: tid }); const n = new Date();
  if (ex) await run('UPDATE partner_geofence_settings SET events = :e, quiet_hours = :h, updated_at = :n WHERE id = :id', { e: JSON.stringify(cur.events), h: JSON.stringify(cur.quiet_hours), n, id: ex.id });
  else await run('INSERT INTO partner_geofence_settings (transporter_id, events, quiet_hours, created_at, updated_at) VALUES (:t,:e,:h,:n,:n)', { t: tid, e: JSON.stringify(cur.events), h: JSON.stringify(cur.quiet_hours), n });
  return cur;
}
const inQuiet = (qh) => { if (!qh || !qh.enabled) return false; const d = new Date(); const m = d.getHours() * 60 + d.getMinutes(); const [fh, fm] = qh.from.split(':').map(Number); const [th, tm] = qh.to.split(':').map(Number); const f = fh * 60 + fm; const t = th * 60 + tm; return f <= t ? m >= f && m < t : m >= f || m < t; };

/** Store the alert (always) and push it unless the transporter turned this event off; in quiet hours the push uses the silent channel. */
async function raise(ev) {
  const n = new Date();
  await run('INSERT INTO geofence_events (transporter_id, vehicle_id, driver_id, depot_id, event, lat, lng, occurred_at, booking_id, dispatch_id, checkpoint_name, minutes, note, created_at, updated_at) VALUES (:t,:v,:d,:dp,:e,:la,:ln,:at,:b,:di,:cp,:mi,:no,:n,:n)',
    { t: ev.transporter_id, v: ev.vehicle_id || null, d: ev.driver_id || null, dp: ev.depot_id || null, e: ev.event, la: ev.lat == null ? null : ev.lat, ln: ev.lng == null ? null : ev.lng, at: ev.occurred_at || n, b: ev.booking_id || null, di: ev.dispatch_id || null, cp: ev.checkpoint_name || null, mi: ev.minutes == null ? null : ev.minutes, no: ev.note || null, n });
  const st = await settingsOf(ev.transporter_id); const key = SETTING_KEY[ev.event]; if (key && st.events[key] === false) return;
  const FG = require('./FleetGeo'); const quiet = inQuiet(st.quiet_hours);
  const extra = { type: 'geofence', event: OUT[ev.event] || ev.event, vehicle_id: ev.vehicle_id, depot_id: ev.depot_id, booking_id: ev.booking_id };
  if (!quiet) return FG.notify(ev.transporter_id, ev.title, ev.body, extra);
  await require('../models').PartnerRecord.create({ transporter_id: ev.transporter_id, kind: 'notification', status: 'unread', data: { title: ev.title, body: ev.body, ...Object.fromEntries(Object.entries(extra).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)])) } }).catch(() => {});
  for (const d of await q("SELECT ref FROM partner_records WHERE transporter_id = :t AND kind = 'device' AND status = 'active'", { t: ev.transporter_id })) require('./Push').send({ token: d.ref, platform: 'android' }, ev.title, ev.body, null, Object.fromEntries(Object.entries(extra).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)])), { channel_id: 'ashia_quiet', silent: true }).catch(() => {});
}

// ── helpers
async function context(dispatchId) {
  const [d] = await q('SELECT d.id, d.driver_id, d.vehicle_id, d.transporter_id, d.shipment_id, s.booking_id FROM dispatches d LEFT JOIN shipments s ON s.id = d.shipment_id WHERE d.id = :i', { i: dispatchId }); if (!d) return null;
  const [dr] = await q('SELECT name, transporter_id, vehicle_id FROM drivers WHERE id = :i', { i: d.driver_id }); const [v] = d.vehicle_id ? await q('SELECT plate FROM vehicles WHERE id = :i', { i: d.vehicle_id }) : [null];
  return { ...d, transporter_id: d.transporter_id || (dr && dr.transporter_id), driver_name: dr ? dr.name : '', plate: v ? v.plate : null };
}
async function corridor(bookingId) {
  if (!bookingId) return null; const rows = await q("SELECT type, latitude, longitude FROM booking_addresses WHERE booking_id = :b AND type IN ('Pickup','Delivery')", { b: bookingId });
  const p = rows.find((x) => x.type === 'Pickup'); const d = rows.find((x) => x.type === 'Delivery'); if (!p || !d || num(p.latitude) !== num(p.latitude) || num(d.latitude) !== num(d.latitude)) return null;
  return { a: { lat: num(p.latitude), lng: num(p.longitude) }, b: { lat: num(d.latitude), lng: num(d.longitude) } };
}
function distToSegmentKm(p, a, b) {
  const k = Math.cos(rad((a.lat + b.lat) / 2)); const X = (pt) => [pt.lng * 111.19 * k, pt.lat * 111.19]; const [px, py] = X(p); const [ax, ay] = X(a); const [bx, by] = X(b);
  const dx = bx - ax; const dy = by - ay; const L = dx * dx + dy * dy; const t = L ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L)) : 0; return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
const lastEvent = async (where, r) => (await q(`SELECT event, occurred_at FROM geofence_events WHERE ${where} ORDER BY id DESC LIMIT 1`, r))[0] || null;

/**
 * Process pings for one trip (dispatch). pings: [{ lat, lng, accuracy, speed, heading, is_mock, captured_at }]. Stores them and raises events.
 * Returns { stored, ignored_mock, events }.
 */
async function process(dispatchId, pings) {
  await loadCfg();
  const ctx = await context(dispatchId); const out = { stored: 0, ignored_mock: 0, events: 0 }; if (!ctx || !Array.isArray(pings)) return out;
  const [offer] = ctx.booking_id ? await q('SELECT booking_status, updated_at FROM booking_offers WHERE booking_id = :b', { b: ctx.booking_id }) : [null];
  if (offer && offer.booking_status === 'DELIVERED' && Date.now() - new Date(offer.updated_at).getTime() > CFG.TRACK_AFTER_DELIVERY_MIN * 60000) return out;   // tracking ends 30 min after delivery
  const clean = pings.map((p) => ({ lat: num(p.lat != null ? p.lat : p.latitude), lng: num(p.lng != null ? p.lng : p.longitude), accuracy: num(p.accuracy), speed: num(p.speed), heading: num(p.heading), is_mock: p.is_mock === true || p.is_mock === 1 || p.is_mock === 'true', at: new Date(p.captured_at || p.device_time || p.recorded_at || p.timestamp || Date.now()) }))
    .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180 && !Number.isNaN(p.at.getTime())).sort((x, y) => x.at - y.at);
  const n = new Date(); const depots = ctx.transporter_id ? await q('SELECT * FROM partner_depots WHERE transporter_id = :t AND deleted_at IS NULL AND COALESCE(admin_status, \'Unverified\') <> \'Disabled\'', { t: ctx.transporter_id }) : []; const cor = await corridor(ctx.booking_id);
  let delRadiusM = 0; try { delRadiusM = Number((await require('./SmartAlert').settings()).arrival_radius_km) * 1000 || 0; } catch (e) { delRadiusM = 0; }
  for (const p of clean) {
    if (p.at.getTime() > Date.now() + 5 * 60000) continue;   // future timestamp: clock error
    const dup = (await q('SELECT id FROM trip_pings WHERE dispatch_id = :d AND captured_at = :c AND lat = :la AND lng = :ln', { d: dispatchId, c: p.at, la: p.lat, ln: p.lng }))[0]; if (dup) continue;
    await run('INSERT INTO trip_pings (dispatch_id, driver_id, captured_at, lat, lng, accuracy, speed, heading, is_mock, created_at) VALUES (:d,:dr,:c,:la,:ln,:ac,:sp,:he,:m,:n)', { d: dispatchId, dr: ctx.driver_id, c: p.at, la: p.lat, ln: p.lng, ac: Number.isFinite(p.accuracy) ? p.accuracy : null, sp: Number.isFinite(p.speed) ? p.speed : null, he: Number.isFinite(p.heading) ? p.heading : null, m: p.is_mock, n });
    out.stored++; if (p.is_mock) { out.ignored_mock++; continue; }
    if (Number.isFinite(p.accuracy) && p.accuracy > CFG.ACCURACY_M) continue;   // too imprecise to decide anything
    const recent = await q('SELECT lat, lng, captured_at FROM trip_pings WHERE dispatch_id = :d AND is_mock = :f AND (accuracy IS NULL OR accuracy <= :a) AND captured_at <= :c ORDER BY captured_at DESC LIMIT :k', { d: dispatchId, f: false, a: CFG.ACCURACY_M, c: p.at, k: CFG.CONFIRM_PINGS });
    const base = { transporter_id: ctx.transporter_id, vehicle_id: ctx.vehicle_id, driver_id: ctx.driver_id, booking_id: ctx.booking_id, dispatch_id: dispatchId, lat: p.lat, lng: p.lng, occurred_at: p.at };
    const who = `${ctx.plate || 'A vehicle'} (${ctx.driver_name})`;
    if (cor && delRadiusM > 0) {   // reached the delivery point: tell the transporter once (the app can now confirm delivery); a new prompt if the truck leaves and comes back
      const inside = meters(p.lat, p.lng, cor.b.lat, cor.b.lng) <= delRadiusM; const last = await lastEvent("dispatch_id = :d AND event IN ('at_delivery','left_delivery')", { d: dispatchId }); const was = last && last.event === 'at_delivery';
      if (inside && !was && !(offer && ['DELIVERED', 'COMPLETED'].includes(offer.booking_status))) { await raise({ ...base, event: 'at_delivery', title: 'Truck reached the delivery point', body: `${who} has reached the delivery point${ctx.booking_id ? ' for booking #' + ctx.booking_id : ''}. You can now confirm the delivery in the app.` }); out.events++; }
      else if (!inside && was) await run("INSERT INTO geofence_events (transporter_id, vehicle_id, driver_id, event, lat, lng, occurred_at, booking_id, dispatch_id, created_at, updated_at) VALUES (:t,:v,:d,'left_delivery',:la,:ln,:at,:b,:di,:n,:n)", { t: ctx.transporter_id, v: ctx.vehicle_id, d: ctx.driver_id, la: p.lat, ln: p.lng, at: p.at, b: ctx.booking_id, di: dispatchId, n });
    }
    if (recent.length >= CFG.CONFIRM_PINGS) {
      for (const dep of depots) {
        const ins = recent.map((r) => meters(num(r.lat), num(r.lng), num(dep.lat), num(dep.lng)) <= Number(dep.radius_m)); const last = await lastEvent('depot_id = :dp AND dispatch_id = :d AND event IN (\'enter\',\'exit\')', { dp: dep.id, d: dispatchId });
        const was = last && last.event === 'enter';
        if (ins.every(Boolean) && !was) { await raise({ ...base, event: 'enter', depot_id: dep.id, title: `Vehicle arrived at ${dep.name}`, body: `${who} entered ${dep.name}.` }); out.events++; if (['border', 'hub'].includes(dep.type) && ctx.booking_id) require('./SmartAlert').tellCustomer(ctx.booking_id, 'MILESTONE', 'Trip update', 'Booking {n} passed a route checkpoint.', 'trip_milestone'); }
        else if (ins.every((x) => !x) && was) { await raise({ ...base, event: 'exit', depot_id: dep.id, title: `Vehicle left ${dep.name}`, body: `${who} left ${dep.name}.` }); out.events++; }
      }
      if (cor) {   // off route: CONFIRM_PINGS in a row outside the corridor; one alert until the vehicle is back inside
        const off = recent.every((r) => distToSegmentKm({ lat: num(r.lat), lng: num(r.lng) }, cor.a, cor.b) > CFG.CORRIDOR_KM); const on = recent.every((r) => distToSegmentKm({ lat: num(r.lat), lng: num(r.lng) }, cor.a, cor.b) <= CFG.CORRIDOR_KM);
        const last = await lastEvent("dispatch_id = :d AND event IN ('off_route','route_resumed')", { d: dispatchId });
        if (off && !(last && last.event === 'off_route')) { await raise({ ...base, event: 'off_route', title: 'Vehicle off route', body: `${who} is more than ${CFG.CORRIDOR_KM} km from the planned route.` }); out.events++; }
        else if (on && last && last.event === 'off_route') await run("INSERT INTO geofence_events (transporter_id, vehicle_id, driver_id, event, lat, lng, occurred_at, booking_id, dispatch_id, created_at, updated_at) VALUES (:t,:v,:d,'route_resumed',:la,:ln,:at,:b,:di,:n,:n)", { t: ctx.transporter_id, v: ctx.vehicle_id, d: ctx.driver_id, la: p.lat, ln: p.lng, at: p.at, b: ctx.booking_id, di: dispatchId, n });
      }
    }
    // stopped too long: every ping within STOP_RADIUS_M of this one for STOP_MIN minutes, outside any depot
    const since = new Date(p.at.getTime() - CFG.STOP_MIN * 60000); const win = await q('SELECT lat, lng, captured_at FROM trip_pings WHERE dispatch_id = :d AND is_mock = :f AND captured_at >= :s AND captured_at <= :c ORDER BY captured_at', { d: dispatchId, f: false, s: since, c: p.at });
    if (win.length >= 2 && new Date(win[0].captured_at).getTime() <= since.getTime() + 2 * 60000 && win.every((w) => meters(num(w.lat), num(w.lng), p.lat, p.lng) <= CFG.STOP_RADIUS_M) && !depots.some((dep) => meters(p.lat, p.lng, num(dep.lat), num(dep.lng)) <= Number(dep.radius_m))) {
      const last = await lastEvent("dispatch_id = :d AND event = 'stopped_too_long'", { d: dispatchId });
      if (!last || new Date(last.occurred_at) < new Date(win[0].captured_at)) { await raise({ ...base, event: 'stopped_too_long', minutes: CFG.STOP_MIN, title: 'Vehicle stopped for a long time', body: `${who} has not moved for ${CFG.STOP_MIN} minutes.` }); out.events++; }
    }
  }
  return out;
}

/** Every minute: raise gps_lost for active trips with no ping for GPS_LOST_MIN minutes (once per silence). */
async function sweep() {
  await loadCfg();
  const trips = await q("SELECT d.id FROM dispatches d JOIN shipments s ON s.id = d.shipment_id JOIN booking_offers o ON o.booking_id = s.booking_id WHERE d.status = 'Assigned' AND o.booking_status IN ('PICKED_UP','IN_TRANSIT')");
  for (const t of trips) {
    const [lp] = await q('SELECT MAX(captured_at) at FROM trip_pings WHERE dispatch_id = :d', { d: t.id }); if (!lp || !lp.at) continue; const age = (Date.now() - new Date(lp.at).getTime()) / 60000; if (age < CFG.GPS_LOST_MIN) continue;
    const last = await lastEvent("dispatch_id = :d AND event = 'gps_lost'", { d: t.id }); if (last && new Date(last.occurred_at) >= new Date(lp.at)) continue;
    const ctx = await context(t.id); if (!ctx || !ctx.transporter_id) continue;
    await raise({ transporter_id: ctx.transporter_id, vehicle_id: ctx.vehicle_id, driver_id: ctx.driver_id, booking_id: ctx.booking_id, dispatch_id: t.id, event: 'gps_lost', minutes: Math.round(age), occurred_at: new Date(), title: 'GPS signal lost', body: `${ctx.plate || 'A vehicle'} (${ctx.driver_name}) has sent no location for ${Math.round(age)} minutes.` });
  }
}

/** Test tool (item 144 / R14): records a sample exception for an existing trip so the Admin exceptions board and its buttons can be tried. The note says it is a test. */
async function testException(b) {
  b = b || {}; const ev = String(b.event || 'off_route'); if (!['off_route', 'stopped_too_long', 'gps_lost', 'late', 'missed_checkpoint'].includes(ev)) throw Object.assign(new Error('event must be off_route, stopped_too_long, gps_lost, late or missed_checkpoint.'), { status: 422 });
  let did = Number(b.dispatch_id) || null;
  if (!did && b.booking_id) { const [x] = await q('SELECT d.id FROM dispatches d JOIN shipments s ON s.id = d.shipment_id WHERE s.booking_id = :b ORDER BY d.id DESC LIMIT 1', { b: b.booking_id }); did = x && x.id; }
  if (!did) throw Object.assign(new Error('Give a dispatch_id, or a booking_id that has a trip.'), { status: 422 });
  const [d] = await q('SELECT d.id, d.driver_id, d.vehicle_id, d.transporter_id, s.booking_id FROM dispatches d LEFT JOIN shipments s ON s.id = d.shipment_id WHERE d.id = :i', { i: did }); if (!d) throw Object.assign(new Error('Trip not found.'), { status: 404 });
  await raise({ transporter_id: d.transporter_id, vehicle_id: d.vehicle_id, driver_id: d.driver_id, event: ev, booking_id: d.booking_id, dispatch_id: d.id, minutes: b.minutes || (ev === 'stopped_too_long' ? 45 : null), lat: b.lat, lng: b.lng, note: b.note || 'TEST exception created from Admin', title: `Trip exception: ${({ off_route: 'Off route', stopped_too_long: 'Stopped too long', gps_lost: 'GPS signal lost', late: 'Running late', missed_checkpoint: 'Missed checkpoint' })[ev]}`, body: `Booking ${d.booking_id || ''}: ${({ off_route: 'the vehicle left its planned route', stopped_too_long: 'the vehicle has been stopped too long', gps_lost: 'the vehicle has not reported its position', late: 'the trip is running late', missed_checkpoint: 'a checkpoint was missed' })[ev]}. (test)`.replace('Booking : ', '') });
  return { created: true, event: ev, dispatch_id: d.id, booking_id: d.booking_id };
}
module.exports = { testException, cfgSettings, saveCfg, process, sweep, settingsOf, saveSettings, OUT, IN, CFG, KEYS, defaults };
