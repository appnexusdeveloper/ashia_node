'use strict';
/**
 * Driver mobile app API (/api/v1/driver). Identity is always resolved server-side: bearer token -> user -> drivers.user_id (linked by phone on first use).
 * Trip data lives on dispatches (admin-owned); everything the driver submits is a `driver_records` row (kind + JSON payload) so the admin side can read it.
 * Trip progress is a state machine stored as `state` records; closing a trip completes the dispatch and delivers the shipment.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Op } = require('sequelize');
const models = require('../../models');
const config = require('../../config');
const { sequelize, Driver, Dispatch, Shipment, Vehicle, DriverRecord: R, DriverPayout } = models;
/** The customer's own notes for a shipment's booking (pickup/delivery instructions, loading/unloading equipment, fragile/hazardous): shown to the driver ahead of the generic safety rules. Best effort. */
async function customerNotes(shipmentId) {
  const notes = [];
  try {
    const sh = await Shipment.findByPk(shipmentId); const bid = sh && sh.booking_id; if (!bid) return notes; const q = (sql) => sequelize.query(sql, { replacements: { b: bid }, type: 'SELECT' }).catch(() => []);
    for (const x of await q("SELECT type, instructions FROM booking_addresses WHERE booking_id = :b AND instructions IS NOT NULL AND instructions <> ''")) notes.push({ title: `${x.type === 'Pickup' ? 'Pickup' : 'Delivery'} instructions: ${x.instructions}`, source: 'customer' });
    for (const x of await q('SELECT loading_equipment, unloading_equipment FROM booking_transport_requirements WHERE booking_id = :b')) { if (x.loading_equipment) notes.push({ title: `Loading equipment: ${x.loading_equipment}`, source: 'customer' }); if (x.unloading_equipment) notes.push({ title: `Unloading equipment: ${x.unloading_equipment}`, source: 'customer' }); }
    for (const x of await q('SELECT fragile, hazardous FROM booking_cargo_details WHERE booking_id = :b')) { if (x.fragile) notes.push({ title: 'Fragile cargo: handle with care', source: 'customer' }); if (x.hazardous) notes.push({ title: 'Hazardous cargo: follow safety rules', source: 'customer' }); }
  } catch (e) { /* notes are best effort */ }
  return notes;
}
const { ApiError, ok } = require('../../utils/apiResponse');
const C = require('./MobileAuthController');
const AC = require('./CustomerAccountController');
const M = require('../../support/DriverReference');

const { assertSms, createOtp, checkOtp, issueTokens, devOtp, normPhone, validPhone, str } = C.helpers;
const E = (field, msg) => new ApiError(422, 'The given data was invalid.', { [field]: [msg] });
const J = (v) => { if (v == null) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return {}; } };
const out = (r) => r && ({ id: r.id, kind: r.kind, status: r.status, ref: r.ref, dispatch_id: r.dispatch_id, ...J(r.data), created_at: r.created_at, updated_at: r.updated_at });
// support tickets live in the central tickets table (party_type = driver); the app keeps its original shapes
const DS = require('../../services/support/tickets'); const SK = require('../../services/support/appKit');
const URG = { low: 'Low', normal: 'Medium', high: 'High', urgent: 'Urgent' }; const URG_BACK = { Low: 'low', Medium: 'normal', High: 'high', Urgent: 'urgent' };
const tView = (t) => ({ id: t.id, kind: 'ticket', status: t.status === 'Closed' ? 'closed' : t.status === 'Resolved' ? 'resolved' : 'open', status_label: t.status, ref: t.number, number: t.number, category: t.subcategory || t.category, category_name: t.category, subject: t.subject, description: t.description, urgency: URG_BACK[t.priority] || 'normal', priority: t.priority, dispatch_id: t.dispatch_id || null, assignment_id: t.dispatch_id || null, vehicle_id: t.vehicle_id || null, incident_at: t.incident_at || null, incident_location: t.incident_location || null, is_emergency: !!t.is_emergency, resolution: ['Resolved', 'Closed'].includes(t.status) ? t.resolution_notes : null, created_at: t.created_at, updated_at: t.updated_at });
const page = (req) => { const p = Math.max(1, parseInt(req.query.page, 10) || 1); const n = Math.min(100, Math.max(1, parseInt(req.query.per_page, 10) || 20)); return { p, n, offset: (p - 1) * n }; };
const paged = (req, rows, total) => { const { p, n } = page(req); return { items: rows, meta: { page: p, per_page: n, total, last_page: Math.max(1, Math.ceil(total / n)) } }; };

// ── identity ────────────────────────────────────────────────────────────────────────────
async function driverOf(req) {
  if (req.driver) return req.driver;
  const u = req.apiUser;
  if (!['driver'].includes(u.account_type) && u.role !== 'driver') throw new ApiError(403, 'This account is not a driver account.');
  let d = await Driver.findOne({ where: { user_id: u.id } });
  if (!d && u.phone) { d = await Driver.findOne({ where: { phone: u.phone, user_id: null } }); if (d) await d.update({ user_id: u.id }); }
  if (!d) throw new ApiError(403, 'No driver profile is linked to this account. Contact dispatch to activate your driver ID.');
  req.driver = d; return d;
}
const mine = (req, kind, extra = {}) => ({ driver_id: req.driver.id, kind, ...extra });
async function add(req, kind, data, { a, status, ref } = {}) {
  const r = await R.create({ driver_id: req.driver.id, dispatch_id: a ? a.id : null, kind, status: status || null, ref: ref || null, data: data || {} }); return r;
}
const list = (req, kind, extra, opt = {}) => R.findAll({ where: mine(req, kind, extra), order: [['id', opt.asc ? 'ASC' : 'DESC']], limit: opt.limit });
const latest = async (req, kind, extra) => (await R.findOne({ where: mine(req, kind, extra), order: [['id', 'DESC']] }));
/** Pickup / delivery places of a trip with coordinates when the booking address has them (null otherwise). */
async function places(a, s) {
  let pu = null; let de = null;
  try {
    if (s && s.booking_id) {
      const rows = await sequelize.query('SELECT id, type, name, company, address, city, country, latitude, longitude FROM booking_addresses WHERE booking_id = :b', { replacements: { b: s.booking_id }, type: 'SELECT' });
      const key = process.env.GOOGLE_MAPS_API_KEY;   // a booking address saved without coordinates is geocoded once, server-side, and stored
      if (key) for (const r of rows) {
        if (r.latitude != null && r.longitude != null) continue; const text = [r.address, r.city, r.state, r.country].filter(Boolean).join(', '); if (!text) continue;
        try {
          const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 4000);
          const j = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(text)}&key=${encodeURIComponent(key)}`, { signal: ctl.signal }).then((x) => x.json()).finally(() => clearTimeout(to));
          const loc = j && j.status === 'OK' && j.results && j.results[0] && j.results[0].geometry && j.results[0].geometry.location;
          if (loc) { await sequelize.query('UPDATE booking_addresses SET latitude = :la, longitude = :lo WHERE id = :i', { replacements: { la: loc.lat, lo: loc.lng, i: r.id } }); r.latitude = loc.lat; r.longitude = loc.lng; await require('../../services/LocalMoves').setMoveType(s.booking_id); }
        } catch (e) { /* leave null */ }
      }
      const mk = (r, fb) => ({ name: (r && (r.company || r.name)) || fb || null, address: (r && [r.address, r.city, r.country].filter(Boolean).join(', ')) || fb || null, lat: r && r.latitude != null ? Number(r.latitude) : null, lng: r && r.longitude != null ? Number(r.longitude) : null });
      const p = rows.find((r) => /pick/i.test(r.type)); const d = rows.find((r) => /deliv/i.test(r.type));
      pu = mk(p, s.origin); de = mk(d, s.destination);
    }
  } catch (e) { /* fall through to the plain text addresses */ }
  return { pickup: pu || { name: s ? s.origin : null, address: s ? s.origin : null, lat: null, lng: null }, delivery: de || { name: s ? s.destination : null, address: s ? s.destination : null, lat: null, lng: null } };
}
/** Encoded road polyline for the trip, built server-side with the Google Directions API (key stays on the server) and cached per dispatch.
 *  Returns null when no key is configured, a stop has no coordinates, or Google fails; the cache is keyed on the coordinates so a changed address rebuilds it. */
async function routePolyline(a, stops) {
  const key = process.env.GOOGLE_MAPS_API_KEY; if (!key) return null;
  const pts = stops.filter((x) => x.lat != null && x.lng != null && Number.isFinite(x.lat) && Number.isFinite(x.lng)); if (pts.length < 2 || pts.length !== stops.length) return null;
  const sig = pts.map((x) => `${x.lat.toFixed(5)},${x.lng.toFixed(5)}`).join('|');
  try {
    const c = await R.findOne({ where: { dispatch_id: a.id, kind: 'route_cache' } }); const cd = c ? J(c.data) : null; if (cd && cd.sig === sig && cd.polyline) return cd.polyline;
    const o = pts[0]; const d = pts[pts.length - 1]; const ll = (x) => ({ location: { latLng: { latitude: x.lat, longitude: x.lng } } });
    const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 6000);   // Routes API (the legacy Directions API is not enabled on the project)
    const j = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', { method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'routes.polyline.encodedPolyline' }, body: JSON.stringify({ origin: ll(o), destination: ll(d), intermediates: pts.slice(1, -1).map(ll), travelMode: 'DRIVE' }) }).then((r) => r.json()).finally(() => clearTimeout(to));
    const poly = j && j.routes && j.routes[0] && j.routes[0].polyline && j.routes[0].polyline.encodedPolyline; if (!poly) return null;
    const data = JSON.stringify({ sig, polyline: poly, built_at: new Date().toISOString() });
    if (c) await sequelize.query('UPDATE driver_records SET data = :x, updated_at = :t WHERE id = :i', { replacements: { x: data, t: new Date(), i: c.id } });
    else await sequelize.query("INSERT INTO driver_records (driver_id, dispatch_id, kind, status, data, created_at, updated_at) VALUES (:d,:a,'route_cache','cached',:x,:t,:t)", { replacements: { d: a.driver_id, a: a.id, x: data, t: new Date() } });
    return poly;
  } catch (e) { return null; }
}
/** Keeps the stored status and online flag in step with the current eligibility (a rule change can make a working driver ineligible). */
async function reconcile(req, el) {
  if (el.eligible) return;
  const d = req.driver; if (!d) return;
  if (['Available', 'Off Duty', 'Active', 'Unavailable'].includes(d.status)) await d.update({ status: 'Under Review' });
  const av = await kv(req, 'availability'); if (av && av.online) await kv(req, 'availability', { online: false, changed_at: new Date().toISOString() });
}
/** The driver's licence: what the app saved, completed from the licence Admin holds (driver_licences, current row) so a verified licence is never shown as "Not submitted". */
async function licenceKv(req) {
  const app = await kv(req, 'licence'); if (app.number && app.expiry_date) return app;
  try {
    const r = (await sequelize.query('SELECT * FROM driver_licences WHERE driver_id = :d AND (is_current = :t OR is_current IS NULL) AND deleted_at IS NULL ORDER BY id DESC LIMIT 1', { replacements: { d: req.driver.id, t: true }, type: 'SELECT' }))[0];
    if (!r) return app; const day = (v) => (v ? new Date(v).toISOString().slice(0, 10) : null);
    return { number: r.licence_no, issue_date: day(r.issue_date), expiry_date: day(r.expiry_date), issuing_country: r.country || null, issuing_authority: r.authority || null, categories: r.category ? String(r.category).split(/[,;]\s*/) : undefined, licence_type: r.licence_type || null, status: String(r.status || 'pending_review').toLowerCase().replace(/\s+/g, '_'), source: 'admin', ...Object.fromEntries(Object.entries(app).filter(([, v]) => v !== undefined && v !== null && v !== '')) };
  } catch (e) { return app; }
}
async function kv(req, kind, patch) {                 // per-driver single record, merged on write
  let r = await latest(req, kind);
  if (patch === undefined) return r ? J(r.data) : {};
  const data = { ...(r ? J(r.data) : {}), ...patch };
  if (r) await r.update({ data }); else r = await add(req, kind, data);
  return data;
}
async function notify(req, title, body, type = 'trips', a) { await add(req, 'notification', { type, title, body }, { a, status: 'unread' }); }

// ── trip ownership + state machine ────────────────────────────────────────────────────────
async function asg(req) {
  await driverOf(req);
  const a = await Dispatch.findOne({ where: { id: parseInt(req.params.id, 10) || 0, driver_id: req.driver.id } });
  if (a && a.shipment_id && req.method !== 'GET') { try { const [u] = await sequelize.query("SELECT id FROM dispatch_jobs WHERE shipment_id = :s AND driver_id = :d AND acceptance_status IS NOT NULL AND acceptance_status <> 'accepted' LIMIT 1", { replacements: { s: a.shipment_id, d: req.driver.id }, type: 'SELECT' }); if (u) throw new ApiError(409, 'This job has not been accepted by the transporter yet.', {}, 'job_not_accepted'); } catch (e) { if (e instanceof ApiError) throw e; } }
  if (!a || !(await jobBacked(a, req.driver.id))) throw new ApiError(404, 'Assignment not found.');
  // a booking on a shared trip is moved stop by stop (/driver/shared-stops); location, SOS, incident and message calls stay per assignment
  if (req.method !== 'GET' && a.shipment_id && !/location|track|ping|sos|incident|breakdown|message|chat|call/i.test(req.path)) {
    const [s] = await sequelize.query("SELECT m.trip_id FROM shipments x JOIN shared_trip_bookings m ON m.booking_id = x.booking_id AND m.status = 'active' JOIN shared_trips t ON t.id = m.trip_id AND t.status IN ('planned','in_progress') WHERE x.id = :s LIMIT 1", { replacements: { s: a.shipment_id }, type: 'SELECT' });
    if (s) throw new ApiError(409, 'This booking is on a shared trip. Use the shared trip stop list.', { shared_trip_id: Number(s.trip_id) }, 'USE_SHARED_STOPS');
  }
  return a;
}
const STATE_LABEL = { assigned: 'Assigned', accepted: 'Accepted', inspected: 'Inspection done', at_pickup: 'At pickup', loading: 'Loading', loaded: 'Loaded', in_transit: 'In transit', at_delivery: 'At delivery', delivered: 'Delivered', closed: 'Closed', cancelled: 'Cancelled', rejected: 'Rejected', reassigned: 'Reassigned' };
const STATE_ORDER = ['assigned', 'accepted', 'inspected', 'at_pickup', 'loading', 'loaded', 'in_transit', 'at_delivery', 'delivered', 'closed'];
const stateLabel = (st) => STATE_LABEL[st] || String(st || '').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
const PCT = { assigned: 0, accepted: 5, inspected: 10, at_pickup: 15, loading: 20, loaded: 30, in_transit: 60, at_delivery: 90, delivered: 95, closed: 100 };   // trip progress ring (percent) by trip state
/** Delivered on the booking but no proof of delivery yet (e.g. moved by the office or, earlier, by the transporter): the trip stays open for its driver. */
async function podPending(a) {
  if (!a.shipment_id || a.status === 'Cancelled') return false;
  const [x] = await sequelize.query(`SELECT o.booking_id FROM shipments s JOIN booking_offers o ON o.booking_id = s.booking_id WHERE s.id = :s AND o.booking_status = 'DELIVERED' AND o.driver_id = :d AND COALESCE(s.pod_path, '') = ''
    AND NOT EXISTS (SELECT 1 FROM driver_records r WHERE r.dispatch_id = :a AND r.kind = 'pod' AND r.status <> 'rejected')`, { replacements: { s: a.shipment_id, d: a.driver_id, a: a.id }, type: 'SELECT' });
  if (!x) return false;
  const [t] = await sequelize.query("SELECT pod_status FROM trip_state WHERE booking_id = :b", { replacements: { b: x.booking_id }, type: 'SELECT' }).catch(() => []);
  return !(t && ['approved', 'uploaded'].includes(t.pod_status));
}
async function stateOf(a) {
  if (a.status === 'Cancelled') return 'cancelled';
  if (await podPending(a)) {   // the driver still has to arrive (unless already recorded) and file the proof
    const arrived = await R.findOne({ where: { dispatch_id: a.id, [Op.or]: [{ kind: 'delivery_arrival' }, { kind: 'state', status: 'at_delivery' }] } });
    return arrived ? 'at_delivery' : 'in_transit';
  }
  if (a.status === 'Completed') return 'closed';
  const s = await R.findOne({ where: { dispatch_id: a.id, kind: 'state' }, order: [['id', 'DESC']] });
  return s ? s.status : 'assigned';
}
async function step(req, a, from, to, note) {
  const cur = await stateOf(a);
  if (!from.includes(cur)) throw new ApiError(409, `This action is not allowed while the trip is "${cur}".`, {}, 'INVALID_TRIP_STATE');
  await add(req, 'state', { note: note || null }, { a, status: to });
  await require('../../services/TripControl').noteDriver(a, to);   // same trip stage for the booking, shipment, job, transporter and customer apps (forward only)
  return to;
}
const need = (b, fields) => { const e = {}; for (const f of fields) if (b[f] === undefined || b[f] === null || String(b[f]).trim() === '') e[f] = [`The ${f.replace(/_/g, ' ')} field is required.`]; if (Object.keys(e).length) throw new ApiError(422, 'The given data was invalid.', e); };
const num = (b, f) => { if (b[f] !== undefined && b[f] !== '' && !Number.isFinite(Number(b[f]))) throw E(f, `The ${f} must be a number.`); };
const geo = (b) => { if (b.lat !== undefined || b.lng !== undefined) { need(b, ['lat', 'lng']); num(b, 'lat'); num(b, 'lng'); if (Math.abs(b.lat) > 90 || Math.abs(b.lng) > 180) throw E('lat', 'Coordinates are out of range.'); } };

// ── files ─────────────────────────────────────────────────────────────────────────────────
const SIG = { pdf: (b) => b.slice(0, 4).toString() === '%PDF', png: (b) => b.slice(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])), jpg: (b) => b[0] === 0xff && b[1] === 0xd8, webp: (b) => b.slice(0, 4).toString() === 'RIFF' };
const EXT = { pdf: 'pdf', png: 'png', jpg: 'jpg', jpeg: 'jpg', webp: 'webp' };
const ROOT = () => path.join(config.paths.storage, 'app', 'private', 'driver');
function files(req, { optional, allowed = ['pdf', 'png', 'jpg', 'webp'], field = 'file' } = {}) {
  const fl = (Array.isArray(req.files) ? req.files : []).filter((f) => ['file', 'files', 'photo', 'photos', 'image', 'document', 'front', 'back', 'receipt', 'signature', field, `${field}[]`, 'files[]', 'photos[]'].includes(f.fieldname));
  if (!fl.length) { if (optional) return []; throw E(field, `The ${field} field is required (send multipart/form-data).`); }
  return fl.map((f) => {
    const ext = EXT[path.extname(f.originalname || '').slice(1).toLowerCase()];
    if (!ext || !allowed.includes(ext)) throw E(field, `Only ${allowed.join(', ')} files are accepted.`);
    if (!f.size || !SIG[ext](f.buffer)) throw E(field, 'The file is empty or its content does not match its type.');
    const rel = path.join(String(req.driver.id), `${crypto.randomBytes(10).toString('hex')}.${ext}`); const abs = path.join(ROOT(), rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, f.buffer);
    return { path: rel.replace(/\\/g, '/'), name: path.basename(f.originalname).slice(0, 120), size: f.size, mime: ext === 'pdf' ? 'application/pdf' : `image/${ext === 'jpg' ? 'jpeg' : ext}` };
  });
}
const sign = (s) => crypto.createHmac('sha256', String(config.session.secret || config.session.key || config.app.key || 'dev')).update(s).digest('base64url');
function link(req, rel, ttl = 900) { const exp = Math.floor(Date.now() / 1000) + ttl; const body = Buffer.from(`${rel}|${exp}`).toString('base64url'); return { url: `${req.protocol}://${req.get('host')}/api/v1/driver/files/${body}.${sign(body)}`, expires_at: new Date(exp * 1000).toISOString() }; }
/** Same eligibility the admin applies (licence, documents, employment, suspension). Cached per request. */
async function eligibility(req) { if (!req._elig) { const a = (await require('../../services/driver/core').assess([req.driver.id]))[req.driver.id]; req._elig = { eligible: !!(a && a.eligible), reasons: (a && a.reasons) || [] }; } return req._elig; }
async function selfiePath(driverId) { const r = await R.findOne({ where: { driver_id: driverId, kind: 'verification_selfie' }, order: [['id', 'DESC']] }); const f = r && (J(r.data).files || [])[0]; return f ? f.path : null; }
const withLink = (req, r) => { const o = out(r); const f = (o.files || [])[0]; if (f) o.download = link(req, f.path); return o; };

// ── generic builders (used by the route table) ───────────────────────────────────────────
// create: validates, enforces trip state, stores a record, optionally moves the trip state. opts: kind, scope('a'|'d'), need[], from[], to, status, files, notify, num[], geo, fn
const RELEASE_GATED = new Set(['arrival', 'arrival_photo', 'loading_start', 'cargo_verification', 'barcode_scan', 'seal', 'loading_photo', 'loading_document', 'cargo_discrepancy', 'loading_complete', 'departure_request']);
function create(o) {
  return async (req, res) => {
    await driverOf(req); const a = o.scope === 'a' ? await asg(req) : null; const b = req.body || {};
    need(b, o.need || []); (o.num || []).forEach((f) => num(b, f)); if (o.geo) geo(b);
    // pickup / loading / departure steps need the dispatch released first. One distinct code, never 409 (409 means "already recorded")
    if (a && RELEASE_GATED.has(o.kind)) { const rel = await releaseOf(a); if (rel.job_status && !rel.released) throw new ApiError(422, 'This trip has not been released for dispatch yet. Wait for Operations to release it, then try again.', { release_status: rel.release_status }, 'TRIP_NOT_RELEASED'); }
    if (o.idempotent) { const prev = await R.findOne({ where: { dispatch_id: a.id, kind: o.kind } }); if (prev) { if (o.onRepeat) await o.onRepeat(req, a); return ok(res, out(prev), o.repeatMsg || 'Already acknowledged.'); } }   // a repeat is answered from the saved record before any other check
    if (o.repeatSafe && o.to) { const cur = await stateOf(a); if (STATE_ORDER.indexOf(cur) >= STATE_ORDER.indexOf(o.to) && STATE_ORDER.indexOf(cur) >= 0) { const prev = await R.findOne({ where: { dispatch_id: a.id, kind: o.kind }, order: [['id', 'DESC']] }); return ok(res, { ...(prev ? out(prev) : {}), trip_state: cur, trip_state_label: stateLabel(cur), already: true }, 'Already done.'); } }   // a repeat answers 200 with the current state
    if (o.check) await o.check(b, req, a);
    if (o.once && await R.findOne({ where: { dispatch_id: a.id, kind: o.kind } }) && !o.repeat) throw new ApiError(409, 'This has already been submitted for the trip.');
    const fl = o.files ? files(req, { optional: o.files === 'optional' }) : [];
    const key = req.get('Idempotency-Key');
    if (key) { const dup = await R.findOne({ where: { driver_id: req.driver.id, kind: o.kind, ref: key.slice(0, 80) } }); if (dup) return ok(res, out(dup), 'Already recorded.'); }
    const data = { ...b, ...(fl.length ? { files: fl } : {}), ...(o.fn ? await o.fn(req, a, b) : {}) };
    if (o.from) { if (o.to) { await step(req, a, o.from, o.to, b.note); if (o.to === 'at_pickup' && ['Assigned', 'Available'].includes(req.driver.status)) await req.driver.update({ status: 'On Trip' }); } else { const cur = await stateOf(a); if (!o.from.includes(cur)) throw new ApiError(409, `This action is not allowed while the trip is "${cur}".`, {}, 'INVALID_TRIP_STATE'); } }
    const r = await add(req, o.kind, data, { a, status: o.status || 'submitted', ref: key });
    if (o.after) { try { await o.after(req, a, b); } catch (e) { console.error('[driver] after-hook', o.kind, e.message); } }   // runs only once the action was accepted
    if (o.notify) await notify(req, o.notify, o.kind.replace(/_/g, ' '), o.type || 'trips', a);
    return ok(res, { ...out(r), ...(o.to ? { trip_state: o.to } : {}) }, o.msg || 'Saved.', 201);
  };
}
const lister = (kind, scope, o = {}) => async (req, res) => {
  await driverOf(req); const a = scope === 'a' ? await asg(req) : null;
  const rows = await R.findAll({ where: { driver_id: req.driver.id, kind, ...(a ? { dispatch_id: a.id } : {}), ...(o.statusQ && req.query.status ? { status: String(req.query.status) } : {}) }, order: [['id', 'DESC']] });
  return ok(res, rows.map((r) => withLink(req, r)));
};
const single = (kind, scope, dflt = {}) => async (req, res) => {
  await driverOf(req); const a = scope === 'a' ? await asg(req) : null;
  const r = await R.findOne({ where: { driver_id: req.driver.id, kind, ...(a ? { dispatch_id: a.id } : {}) }, order: [['id', 'DESC']] });
  return ok(res, r ? withLink(req, r) : { ...dflt, submitted: false });
};
const master = (key) => async (req, res) => { let v = key === 'licenceCategories' ? M.licenceCategoriesFor(req.query.country) : M[key]; if (key === 'licenceCategories' && req.query.country) return ok(res, { categories: v }); if (req.query.q && Array.isArray(v)) { const s = String(req.query.q).toLowerCase(); v = v.filter((x) => JSON.stringify(x).toLowerCase().includes(s)); } return ok(res, v); };
const prefs = (kind, defaults, allowed) => ({
  get: async (req, res) => { await driverOf(req); ok(res, { ...defaults, ...(await kv(req, kind)) }); },
  put: async (req, res) => {
    await driverOf(req); const patch = {};
    for (const k of Object.keys(req.body || {})) if (allowed.includes(k)) patch[k] = req.body[k];
    if (!Object.keys(patch).length) throw new ApiError(422, 'The given data was invalid.', { [allowed[0]]: [`Provide at least one of: ${allowed.join(', ')}.`] });
    ok(res, { ...defaults, ...(await kv(req, kind, patch)) }, 'Updated.');
  },
});

// ── trip views ────────────────────────────────────────────────────────────────────────────
/** Vehicle capacity is free text ("10t", "20000"): returns the number, a unit (a bare number is read as kg) and the weight in kg. */
function capInfo(raw) {
  const m = String(raw == null ? '' : raw).trim().toLowerCase().match(/^([\d.,]+)\s*(kg|kgs|t|ton|tons|tonne|tonnes)?/); if (!m) return { capacity_value: null, capacity_unit: null, capacity_kg: null };
  const n = Number(m[1].replace(',', '.')); if (!Number.isFinite(n)) return { capacity_value: null, capacity_unit: null, capacity_kg: null };
  const t = m[2] && m[2] !== 'kg' && m[2] !== 'kgs'; return { capacity_value: n, capacity_unit: t ? 't' : 'kg', capacity_kg: t ? n * 1000 : n };
}
/** The admin-side ids of a trip: the dispatch job and the driver assignment (the app's own `id` is the dispatch record). */
async function adminIds(a) {
  try {
    const j = await sequelize.query('SELECT id, number FROM dispatch_jobs WHERE shipment_id = :s ORDER BY id DESC LIMIT 1', { replacements: { s: a.shipment_id }, type: 'SELECT' }); if (!j[0]) return { assignment_id: null, job_id: null, job_number: null };
    const x = await sequelize.query("SELECT id FROM dispatch_assignments WHERE job_id = :j AND kind = 'Driver' AND ref_id = :d AND active = :t ORDER BY id DESC LIMIT 1", { replacements: { j: j[0].id, d: a.driver_id, t: true }, type: 'SELECT' });
    return { assignment_id: x[0] ? x[0].id : null, job_id: j[0].id, job_number: j[0].number };
  } catch (e) { return { assignment_id: null, job_id: null, job_number: null }; }
}
/** Declared goods value (never the customer's price) for the driver; null when none. */
async function declaredOf(s) { try { if (!s || !s.booking_id) return null; const cg = await sequelize.query('SELECT declared_value FROM booking_cargo_details WHERE booking_id = :b', { replacements: { b: s.booking_id }, type: 'SELECT' }); return cg[0] && Number(cg[0].declared_value) > 0 ? Number(cg[0].declared_value) : null; } catch (e) { return null; } }
/** What the customer actually booked (cargo weight, requested vehicle, pickup date, pickup/delivery parties): the shipment row alone often lacks these. */
/** The receiver: what the shipment holds, else the booking's delivery address contact. */
function recv(s, bi) { const d = (bi && bi.delivery) || {}; return { name: (s && s.receiver_name) || d.name || null, company: d.company || null, contact_company: d.company || null, phone: (s && s.receiver_phone) || d.phone || null }; }
async function bookingInfo(s) {
  const o = { cargo: null, cross_border: false, weight_kg: null, vehicle_type: null, container_qty: null, pickup_date: null, pickup: null, delivery: null };
  try {
    if (!s || !s.booking_id) return o; const b = { b: s.booking_id };
    const bk = (await sequelize.query('SELECT pickup_date, weight_kg FROM bookings WHERE id = :b', { replacements: b, type: 'SELECT' }))[0] || {};
    const tr = (await sequelize.query('SELECT vehicle_type, container_qty FROM booking_transport_requirements WHERE booking_id = :b', { replacements: b, type: 'SELECT' }))[0] || {};
    const cg = (await sequelize.query('SELECT weight, weight_unit, description, category, packages FROM booking_cargo_details WHERE booking_id = :b', { replacements: b, type: 'SELECT' }))[0] || {};
    const ad = await sequelize.query('SELECT type, name, company, phone, address, city, country, scheduled_date, scheduled_time, instructions FROM booking_addresses WHERE booking_id = :b', { replacements: b, type: 'SELECT' });
    const custCo = ((await sequelize.query('SELECT cc.legal_name FROM corporate_customers cc JOIN bookings bb ON bb.customer_id = cc.customer_id WHERE bb.id = :b', { replacements: b, type: 'SELECT' }).catch(() => []))[0] || {}).legal_name || null;   // fallback when the booking has no contact company
    const party = (t) => { const r = ad.find((x) => x.type === t); return r ? { name: r.name || r.company || null, company: r.company || custCo, contact_company: r.company || custCo, phone: r.phone || null, address: r.address || r.city || null, date: r.scheduled_date || null, time: r.scheduled_time || null, instructions: r.instructions || null } : null; };
    const w = Number(bk.weight_kg) > 0 ? Number(bk.weight_kg) : (Number(cg.weight) > 0 ? Number(cg.weight) * (/^t/i.test(cg.weight_unit || '') ? 1000 : 1) : null);
    Object.assign(o, { weight_kg: w, vehicle_type: tr.vehicle_type || null, container_qty: tr.container_qty || null, pickup: party('Pickup'), delivery: party('Delivery') });
    o.cargo = { type: cg.category || null, description: cg.description || null, packages: Number(cg.packages) > 0 ? Number(cg.packages) : null };
    const cc = (t) => { const r = ad.find((x) => x.type === t); return r && r.country ? String(r.country).trim().toLowerCase() : null; }; o.cross_border = !!(cc('Pickup') && cc('Delivery') && cc('Pickup') !== cc('Delivery'));   // a border crossing = pickup and delivery in different countries
    const d = (o.pickup && o.pickup.date) || bk.pickup_date; o.pickup_date = d ? new Date(d).toISOString().slice(0, 10) : null;
  } catch (e) { /* keep nulls */ }
  return o;
}
/** R41: when the transporter's team inspects the booking (booking_inspections), the check is done only once Admin approved it; otherwise the driver's own inspection counts. */
async function inspectionDone(a, driverDone) {
  if (driverDone) return true;
  // the transporter's pre-trip checklist for the dispatch job (saved under the DJ job as partner_records.ref_id = -<dispatch job id>) counts as the inspection
  try { if (a.shipment_id) { const dj = (await sequelize.query('SELECT id FROM dispatch_jobs WHERE shipment_id = :s ORDER BY id DESC LIMIT 1', { replacements: { s: a.shipment_id }, type: 'SELECT' }))[0];
    if (dj && (await sequelize.query("SELECT id FROM partner_records WHERE kind = 'pre_trip_checklist' AND scope = 'job' AND ref_id = :r AND status IN ('submitted','approved') LIMIT 1", { replacements: { r: -Number(dj.id) }, type: 'SELECT' })).length) return true; } } catch (e) { /* fall through */ }
  try { const s = a.shipment_id ? await Shipment.findByPk(a.shipment_id) : null; if (!s || !s.booking_id) return driverDone; const TI = require('../../services/TripInspection'); if (await TI.existsFor(s.booking_id)) return TI.isApproved(s.booking_id); } catch (e) { /* fall back */ }
  return driverDone;
}
/** "Request Dispatch Release" (readiness acknowledgement): the trip's dispatch job goes to Admin's Dispatch Approval queue (status Pending Approval) so Operations can release it. */
/** Where the trip's dispatch release stands in Admin's Dispatch Approval (dispatch_jobs of the trip's shipment): not_requested, pending, changes_requested, approved (= released), rejected. */
async function releaseOf(a) {
  const none = { release_status: 'not_requested', released: false, job_status: null };
  try {
    if (!a || !a.shipment_id) return none;
    const lastJob = async () => (await sequelize.query('SELECT id, status, reject_reason FROM dispatch_jobs WHERE shipment_id = :s ORDER BY id DESC LIMIT 1', { replacements: { s: a.shipment_id }, type: 'SELECT' }))[0];
    let j = await lastJob(); if (!j) return none;
    if (await require('../../services/AutoFlow').isAutoShipment(a.shipment_id)) return { release_status: 'approved', released: true, job_status: j.status };
    // the driver already requested the release (readiness acknowledged) but the job never entered Admin's queue (requested before the queue step existed): queue it now, once
    if (['Pending', 'Awaiting Allocation', 'Partially Allocated', 'Fully Allocated', 'Scheduled'].includes(j.status) && await R.findOne({ where: { dispatch_id: a.id, kind: 'readiness_ack' } })) { await submitRelease(a); j = (await lastJob()) || j; }
    const s = j.status; const done = ['Approved', 'Ready for Dispatch', 'Dispatched', 'In Transit', 'Delayed', 'Completed', 'Delivered'].includes(s);
    const st = done ? 'approved' : s === 'Pending Approval' ? 'pending' : s === 'Changes Requested' ? 'changes_requested' : (j.reject_reason && ['Pending', 'Awaiting Allocation', 'Rejected'].includes(s) ? 'rejected' : 'not_requested');
    if (!done && await require('../../services/AutoFlow').isAutoShipment(a.shipment_id)) return { release_status: 'approved', released: true, job_status: s };   // 121: no release approval
    return { release_status: st, released: done, job_status: s, ...(st === 'rejected' ? { release_note: j.reject_reason } : {}) };
  } catch (e) { return none; }
}
async function submitRelease(a) {
  try {
    if (!a || !a.shipment_id || await require('../../services/AutoFlow').isAutoShipment(a.shipment_id)) return;
    const j = (await sequelize.query('SELECT id, status FROM dispatch_jobs WHERE shipment_id = :s ORDER BY id DESC LIMIT 1', { replacements: { s: a.shipment_id }, type: 'SELECT' }))[0];
    if (!j || !['Pending', 'Awaiting Allocation', 'Partially Allocated', 'Fully Allocated', 'Scheduled', 'Changes Requested'].includes(j.status)) return;
    const n = new Date();
    await sequelize.query("UPDATE dispatch_jobs SET status = 'Pending Approval', updated_at = :n WHERE id = :i", { replacements: { n, i: j.id } });
    await sequelize.query("INSERT INTO dispatch_approvals (job_id, decision, remarks, decided_by_name, created_at, updated_at) VALUES (:j,'Submitted','Dispatch release requested by the driver (readiness complete)','Driver app',:n,:n)", { replacements: { j: j.id, n } }).catch(() => {});
  } catch (e) { console.error('[driver] release request failed', e.message); }
}
async function tripView(req, a) {
  const adm = await adminIds(a);
  const [s, v, state] = await Promise.all([a.shipment_id ? Shipment.findByPk(a.shipment_id) : null, a.vehicle_id ? Vehicle.findByPk(a.vehicle_id) : null, stateOf(a)]);
  const ack = await R.findOne({ where: { dispatch_id: a.id, kind: 'state', status: 'accepted' } });
  const open = await podPending(a);
  const bi = await bookingInfo(s); const tc = a.shipment_id ? await require('../../services/TripControl').driverStatus(a.shipment_id) : null;   // the trip's one stage, as the Driver app reads it (confirmed ... completed, on_hold)
  // a driver must never see the customer's price: shipment.value is the booking amount, so send the declared goods value (or nothing) as cargo_value instead
  let declared = null; try { if (s && s.booking_id) { const cg = await sequelize.query('SELECT declared_value FROM booking_cargo_details WHERE booking_id = :b', { replacements: { b: s.booking_id }, type: 'SELECT' }); if (cg[0] && Number(cg[0].declared_value) > 0) declared = Number(cg[0].declared_value); } } catch (e) { /* none */ }
  const xbCorridor = await require('../../services/CrossBorderApp').corridorOfShipment(a.shipment_id).catch(() => null); const teta = s ? await require('../../services/TripEta').forShipment(s) : null;   /* the same ETA the customer and transporter see */
  const load = await require('../../services/Household').view(s && s.booking_id);
  const xbTrip = xbCorridor ? await require('../../services/CrossBorderView').tripFields(a.shipment_id, a.driver_id) : {};
  return {
    ...load, ...xbTrip, id: a.id, assignment_id: adm.assignment_id, job_id: adm.job_id, job_number: adm.job_number, reference: s ? s.number : `TRIP-${a.id}`, trip_reference: s ? s.number : `TRIP-${a.id}`, border_steps_enabled: bi.cross_border === true || !!xbCorridor, relay_handover_enabled: bi.cross_border === true || !!xbCorridor, status: tc ? tc.status : state, status_label: tc ? tc.status_label : stateLabel(state), pod_pending: open, internal_status: state, ...(tc ? { stage: tc.stage, stage_label: tc.stage_label, on_hold: tc.on_hold, hold_reason: tc.hold_reason, pod_status: tc.pod_status, booking_id: tc.booking_id } : {}), progress: PCT[state] || 0, progress_percent: PCT[state] || 0, cross_border: bi.cross_border === true || !!xbCorridor, is_cross_border: bi.cross_border === true || !!xbCorridor, corridor: xbCorridor, dispatch_status: a.status, dispatched_at: a.dispatched_at, completed_at: a.completed_at, accepted_at: ack ? ack.created_at : null,
    service: s && s.service, origin: s && s.origin, destination: s && s.destination, eta: teta && teta.eta_at ? teta.eta_at : (s && s.eta), scheduled_eta: teta ? teta.scheduled_eta : null, eta_remaining_minutes: teta ? teta.remaining_minutes : null, eta_basis: teta ? teta.basis : null, containers: (s && s.containers) || bi.container_qty || null, cargo_value: declared, cargo_weight_kg: bi.weight_kg, requested_vehicle_type: bi.vehicle_type, pickup_date: bi.pickup_date || (s && s.pickup_date) || null, pickup_time: bi.pickup && bi.pickup.time, pickup_contact: bi.pickup ? { name: bi.pickup.name, company: bi.pickup.company || null, phone: bi.pickup.phone } : null, pickup_instructions: bi.pickup && bi.pickup.instructions, shipment_status: s && s.status,
    vehicle: v ? { id: v.id, plate: v.plate, type: v.type, capacity: v.capacity, ...capInfo(v.capacity) } : null, receiver: (s && (s.receiver_name || s.receiver_phone)) || bi.delivery ? { name: (s && s.receiver_name) || (bi.delivery && bi.delivery.name) || null, phone: (s && s.receiver_phone) || (bi.delivery && bi.delivery.phone) || null } : null,
  };
}
const TAB = { upcoming: ['assigned', 'accepted', 'inspected'], active: ['at_pickup', 'loading', 'loaded', 'in_transit', 'at_delivery'], completed: ['delivered', 'closed'], cancelled: ['cancelled'], rejected: ['rejected'], reassigned: ['reassigned'] };
/** A trip is under way from "trip started" up to unloading, by the driver's own state OR the booking's one trip stage (Unloading has no state of its own in the driver app, so the status alone missed it). */
const ACTIVE_STAGES = ['trip_started', 'at_pickup', 'loading', 'loaded', 'in_transit', 'at_delivery', 'unloading'];
const isActiveTrip = (t) => !!t && (!!t.pod_pending || t.stage !== 'completed' && t.stage !== 'delivered' && !['delivered', 'closed', 'cancelled', 'rejected', 'reassigned'].includes(t.internal_status) && (TAB.active.includes(t.internal_status || t.status) || ACTIVE_STAGES.includes(t.stage)));
/** Item 100: a trip is real only when Admin's dispatch_jobs holds a job for that shipment with this driver on it (i.e. it was assigned via Admin / the transporter).
 *  Rows that exist only in the legacy `dispatches` table (seed/test data, stray inserts) are never shown to the driver. */
async function jobBacked(a, driverId) {
  if (!a) return false;
  try {
    if (a.shipment_id) { const r = await sequelize.query('SELECT id FROM dispatch_jobs WHERE shipment_id = :s AND driver_id = :d AND (acceptance_status IS NULL OR acceptance_status = \'accepted\') LIMIT 1', { replacements: { s: a.shipment_id, d: driverId }, type: 'SELECT' }); if (r[0]) return true; }
    const t = await sequelize.query('SELECT id FROM transport_trips WHERE dispatch_id = :i LIMIT 1', { replacements: { i: a.id }, type: 'SELECT' }); return !!t[0];   // business-transport trips stay visible
  } catch (e) { return false; }
}
async function allTrips(req) {
  await driverOf(req); const rows = await Dispatch.findAll({ where: { driver_id: req.driver.id }, order: [['id', 'DESC']] });
  const ok = await Promise.all(rows.map((a) => jobBacked(a, req.driver.id))); return rows.filter((_, i) => ok[i]);
}
/** Trips the driver rejected or was moved off. They are no longer theirs, so only the reference, route, date and reason are returned. */
async function leftTrips(req, mine) {
  const rows = await sequelize.query(`SELECT e.shipment_id, e.event, e.detail, e.created_at, s.number, b.origin, b.destination FROM driver_assignment_events e JOIN shipments s ON s.id = e.shipment_id LEFT JOIN bookings b ON b.id = s.booking_id WHERE e.driver_id = :d AND e.event IN ('Rejected','Reassigned') ORDER BY e.id DESC`, { replacements: { d: req.driver.id }, type: 'SELECT' });
  const own = await sequelize.query(`SELECT p.shipment_id, 'Rejected' event, NULL detail, r.created_at, s.number, b.origin, b.destination FROM driver_records r JOIN dispatches p ON p.id = r.dispatch_id JOIN shipments s ON s.id = p.shipment_id LEFT JOIN bookings b ON b.id = s.booking_id WHERE r.driver_id = :d AND r.kind = 'rejection' ORDER BY r.id DESC`, { replacements: { d: req.driver.id }, type: 'SELECT' });
  const seen = new Set(mine.map((x) => String(x.reference))); const out = [];
  for (const r of [...rows, ...own]) {
    if (seen.has(String(r.number))) continue; seen.add(String(r.number));
    const status = r.event.toLowerCase();
    out.push({ id: null, reference: r.number, trip_reference: r.number, status, internal_status: status, status_label: r.event, pickup_city: r.origin, destination_city: r.destination, reason: r.detail ? String(r.detail).replace(/ \[a\d+\]$/, '') : null, changed_at: r.created_at });
  }
  return out;
}
async function tripsByStatus(req) {
  const rows = await allTrips(req); const views = await Promise.all(rows.map((a) => tripView(req, a)));
  const t = req.query.status || req.query.tab; if (!t || t === 'all') return views;
  if (t === 'upcoming' || t === 'active') {   // a released dispatch (Ready for Dispatch or later) is Active even before the driver's first step
    const rel = new Set(); try { const ids = rows.map((a) => a.shipment_id).filter(Boolean); if (ids.length) for (const r of await sequelize.query("SELECT shipment_id FROM dispatch_jobs WHERE shipment_id IN (:ids) AND status IN ('Ready for Dispatch','Dispatched','In Transit','Delayed')", { replacements: { ids }, type: 'SELECT' })) rel.add(String(r.shipment_id)); } catch (e) { /* no dispatch jobs table */ }
    const sid = new Map(rows.map((a) => [String(a.id), String(a.shipment_id)])); const early = TAB.upcoming;
    return views.filter((v) => { const r = rel.has(sid.get(String(v.id))); const vs = v.internal_status || v.status; const inUp = early.includes(vs); return t === 'upcoming' ? inUp && !r : (TAB.active.includes(vs) || (inUp && r)); });
  }
  return views.filter((v) => (TAB[t] || [t]).includes(v.internal_status || v.status));
}
const pager = (req, list) => { const { n, offset } = page(req); return paged(req, list.slice(offset, offset + n), list.length); };

const H = {
  // ── auth ──
  async login(req, res) {
    const b = req.body || {}; const id = str(b.login || b.phone || b.driver_id);
    if (!id || !b.password) throw new ApiError(422, 'The given data was invalid.', { login: id ? undefined : ['The login field is required.'], password: b.password ? undefined : ['The password field is required.'] });
    let user = await C.helpers.findByLogin(id);
    if (!user) { const d = await Driver.findOne({ where: { code: id } }); user = d && d.user_id ? await models.AppUser.findByPk(d.user_id) : null; }
    if (!user || !user.is_active || !(await user.checkPassword(b.password))) throw new ApiError(401, 'Invalid credentials.');
    req.apiUser = user; await driverOf(req);
    if ((await kv(req, 'security')).two_factor) return ok(res, await AC.twoFactorChallenge(user), 'Verification code sent.');
    return ok(res, { ...(await issueTokens(user, req)), driver: { id: req.driver.id, code: req.driver.code, name: req.driver.name } }, 'Login successful.');
  },
  async activateVerify(req, res) {
    const b = req.body || {}; need(b, ['driver_id', 'phone']); const phone = normPhone(b.phone);
    if (!validPhone(phone)) throw E('phone', 'A valid phone number is required.');
    const d = await Driver.findOne({ where: { code: str(b.driver_id) } });
    if (!d || normPhone(d.phone || '') !== phone) throw new ApiError(404, 'No driver matches that driver ID and phone number.');
    // Without SMS the phone is proven by Firebase sign-in, which links the driver before the password and PIN exist: let an unfinished activation start again.
    const otp = C.helpers.otpAvailable();
    if (d.user_id && (otp || await R.findOne({ where: { driver_id: d.id, kind: { [Op.in]: ['security', 'activation'] } } }))) throw new ApiError(409, 'This driver account is already activated. Please log in.');
    let u = d.user_id ? await models.AppUser.findByPk(d.user_id) : await models.AppUser.findOne({ where: { phone } });
    if (u && u.account_type !== 'driver') throw new ApiError(409, 'This phone number belongs to another account type.');
    if (!u) u = await models.AppUser.create({ name: d.name, phone, email: `${phone.replace('+', '')}@phone.ashia.local`, password: crypto.randomBytes(12).toString('hex'), role: 'driver', is_active: true, partner_status: 'pending', account_type: 'driver' });
    // the driver is NOT linked to the account (activated) here: that happens only after the code is verified (driverOf links by phone for a verified, signed-in user)
    await sequelize.query("UPDATE partner_records SET status = 'active', updated_at = :n WHERE kind = 'driver_invite' AND scope = 'driver' AND ref_id = :i", { replacements: { n: new Date(), i: d.id } }).catch(() => {});   // transporter's invite: Pending -> Active
    if (!otp) return ok(res, { driver: { code: d.code, name: d.name }, otp_sent: false, verification: 'firebase' }, 'Details verified. Verify your phone number to continue.');
    const code = await createOtp(phone, 'verify');
    return ok(res, { driver: { code: d.code, name: d.name }, otp_sent: true, ...devOtp(code) }, 'Verification code sent.');
  },
  async setCredentials(req, res) {
    await driverOf(req); const b = req.body || {};
    if (!req.apiUser.phone_verified_at) throw new ApiError(403, 'Verify the code we sent to your phone before setting your password.', {}, 'PHONE_NOT_VERIFIED');
    need(b, ['password', 'pin']); if (String(b.password).length < 8) throw E('password', 'The password must be at least 8 characters.');
    if (!/^\d{4,6}$/.test(String(b.pin))) throw E('pin', 'The PIN must be 4 to 6 digits.');
    await req.apiUser.update({ password: b.password });
    await kv(req, 'security', { pin_hash: pinHash(b.pin), pin_set_at: new Date().toISOString() });
    return ok(res, { password_set: true, pin_set: true }, 'Credentials saved.');
  },
  async activateConfirm(req, res) {
    await driverOf(req);
    if (!req.apiUser.phone_verified_at) throw new ApiError(403, 'Verify the code we sent to your phone before activating your account.', {}, 'PHONE_NOT_VERIFIED');
    const sec = await kv(req, 'security');
    if (!sec.pin_hash) throw new ApiError(409, 'Set your password and PIN first.');
    // Same eligibility rules as admin POST /admin/driver-api/drivers/:id/activate (licence, documents, employment, suspension).
    await require('../../services/driver/AppSync').syncDriver(req.driver.id);   // admin sees the latest app uploads before eligibility is judged
    const a = (await require('../../services/driver/core').assess([req.driver.id]))[req.driver.id];
    await kv(req, 'activation', { confirmed_at: new Date().toISOString() });
    if (!a || !a.eligible) {
      if (!['Under Review', 'Suspended', 'Inactive'].includes(req.driver.status) && !['Assigned', 'On Trip'].includes(req.driver.status)) await req.driver.update({ status: 'Under Review' });
      return ok(res, { activated: false, eligible: false, status: req.driver.status, reasons: (a && a.reasons) || [], driver: { code: req.driver.code, name: req.driver.name } }, 'Account created. Your profile is under review; you can receive trips once your licence, documents and employment are verified.');
    }
    await req.driver.update({ status: ['On Trip', 'Assigned'].includes(req.driver.status) ? req.driver.status : 'Available' });
    return ok(res, { activated: true, eligible: true, status: req.driver.status, driver: { code: req.driver.code, name: req.driver.name } }, 'Account activated.');
  },
  async phoneChange(req, res) {
    const b = req.body || {};
    if (b.phone_proof_token) {   // signed-in driver, new number proven through Firebase
      await driverOf(req);
      if (req.apiUser.partner_status === 'approved') throw new ApiError(409, 'The number can only be changed before verification. Submit a profile change request.');
      return ok(res, await require('../../services/PhoneChange').change(req.apiUser, b), 'Phone number updated.');
    }
    need(b, ['phone', 'new_phone']); const np = normPhone(b.new_phone); const old = normPhone(b.phone);
    if (!validPhone(np)) throw E('new_phone', 'A valid phone number is required.');
    await driverOf(req); const u = req.apiUser;   // only the signed-in driver's own account can be moved
    if (normPhone(u.phone || '') !== old) throw E('phone', 'This is not the phone number of your account.');
    if (await models.AppUser.findOne({ where: { phone: np } })) throw E('new_phone', 'The phone has already been taken.');
    if (u.partner_status === 'approved') throw new ApiError(409, 'The number can only be changed before verification. Submit a profile change request.');
    assertSms(); await u.update({ phone: np }); const d = await Driver.findOne({ where: { user_id: u.id } }); if (d) await d.update({ phone: np });
    const code = await createOtp(np, 'verify'); return ok(res, { phone: np, otp_sent: true, ...devOtp(code) }, 'Phone number updated. A code was sent.');
  },
  async pinForgot(req, res) { assertSms(); const u = await C.helpers.findByLogin((req.body || {}).login || (req.body || {}).phone); if (u && u.account_type === 'driver') await createOtp(u.phone, 'pin'); return ok(res, { otp_sent: true }, 'If the account exists, a code was sent.'); },
  /** Reset the password and / or PIN (/auth/password/reset, /auth/pin/reset). Either { login, otp, password and / or pin } (SMS code) or { phone_proof_token, password?, pin? } (Firebase phone sign-in). */
  async passwordReset(req, res) {
    const b = req.body || {}; const proof = b.phone_proof_token;
    if (!proof) need(b, ['login', 'otp', ...(b.pin ? [] : ['password'])]); else if (!b.password && !b.pin) need(b, ['password']);
    // both values are checked before anything changes
    if (b.password && String(b.password).length < 8) throw E('password', 'The password must be at least 8 characters.');
    if (b.pin && !/^\d{4,6}$/.test(String(b.pin))) throw E('pin', 'The PIN must be 4 to 6 digits.');
    let u;
    if (proof) {   // the phone comes from the signed proof only, never from the body
      const phone = require('../../services/FirebasePhone').checkProof(proof);
      const hit = (await require('../../services/PhoneNumbers').match('app_accounts', phone, "account_type = 'driver'")).sure[0];
      u = hit && await models.AppUser.findByPk(hit.id);
      if (!u) throw new ApiError(404, 'No driver account found for this phone number.', { phone_proof_token: ['No driver account found for this phone number.'] }, 'ACCOUNT_NOT_FOUND');
      if (b.login || b.phone) { const named = await C.helpers.findByLogin(b.login || b.phone); if (!named || String(named.id) !== String(u.id)) throw E('phone_proof_token', 'The phone verification does not match this account.'); }
    } else {
      u = await C.helpers.findByLogin(b.login);
      if (!u || u.account_type !== 'driver') throw new ApiError(422, 'The code is invalid or has expired.', { otp: ['The code is invalid or has expired.'] });
      await checkOtp(u.phone, b.pin ? 'pin' : 'reset', b.otp);
    }
    if (b.pin) { req.apiUser = u; await driverOf(req); }
    if (proof) await require('../../services/FirebasePhone').useProof(proof);
    if (b.password) await u.update({ password: b.password });
    if (b.pin) await kv(req, 'security', { pin_hash: pinHash(b.pin) });
    await sequelize.query('UPDATE api_refresh_tokens SET revoked_at = :n WHERE user_id = :u AND revoked_at IS NULL', { replacements: { n: new Date(), u: u.id } });   // sign out every device
    return ok(res, { password_reset: !!b.password, pin_reset: !!b.pin }, b.password && b.pin ? 'Password and PIN reset.' : b.pin ? 'PIN reset.' : 'Password reset.');
  },
  async pinLogin(req, res) {
    const b = req.body || {}; need(b, ['login', 'pin']); const u = await C.helpers.findByLogin(b.login);
    if (!u || !u.is_active || u.account_type !== 'driver') throw new ApiError(401, 'Invalid credentials.');
    req.apiUser = u; await driverOf(req); const sec = await kv(req, 'security');
    if (!sec.pin_hash || sec.pin_hash !== pinHash(b.pin)) throw new ApiError(401, 'Invalid credentials.');
    return ok(res, await issueTokens(u, req), 'Login successful.');
  },
  async biometricEnable(req, res) { await driverOf(req); need(req.body || {}, ['device_id']); const tok = crypto.randomBytes(24).toString('hex'); const sec = await kv(req, 'security'); const dev = { ...(sec.biometric || {}), [req.body.device_id]: pinHash(tok) }; await kv(req, 'security', { biometric: dev }); return ok(res, { biometric_token: tok, device_id: req.body.device_id }, 'Biometric login enabled.'); },
  async biometricLogin(req, res) {
    const b = req.body || {}; need(b, ['login', 'device_id', 'biometric_token']); const u = await C.helpers.findByLogin(b.login);
    if (!u || !u.is_active || u.account_type !== 'driver') throw new ApiError(401, 'Invalid credentials.');
    req.apiUser = u; await driverOf(req); const sec = await kv(req, 'security');
    if (!sec.biometric || sec.biometric[b.device_id] !== pinHash(b.biometric_token)) throw new ApiError(401, 'Invalid credentials.');
    return ok(res, await issueTokens(u, req), 'Login successful.');
  },
  async sessionStatus(req, res) {
    const d = await driverOf(req); const u = req.apiUser;
    const state = !u.is_active ? 'suspended' : d.status === 'Suspended' ? 'suspended' : 'active';
    return ok(res, { state, driver_status: d.status, account_active: !!u.is_active, verified: u.partner_status === 'approved' });
  },
  async acknowledgePolicies(req, res) {
    const b = req.body || {}; if (!Array.isArray(b.types) || !b.types.length) throw E('types', 'Provide the policy types acknowledged.'); const bad = b.types.filter((t) => !M.legal[t]); if (bad.length) throw E('types', `Unknown policy type: ${bad[0]}.`);
    // Optional auth: pre-login (onboarding) callers have no token; persist only when a valid driver token is supplied.
    const m = /^Bearer\s+(.+)$/i.exec(req.get('Authorization') || '');
    const claims = m && require('../../services/ApiTokens').verifyAccess(m[1]);
    const user = claims && await models.findAccount(claims.sub);
    if (user && user.is_active) { req.apiUser = user; try { await driverOf(req); } catch (e) { req.driver = null; } }
    if (req.driver) { const r = await add(req, 'policy_ack', { types: b.types, version: M.legalVersion }); return ok(res, out(r), 'Acknowledged.', 201); }
    return ok(res, { types: b.types, version: M.legalVersion, acknowledged: true, persisted: false }, 'Acknowledged.', 201);
  },
  async legal(req, res) { const t = M.legal[req.params.type]; if (!t) throw new ApiError(404, 'Unknown policy type.'); return ok(res, { type: req.params.type, version: M.legalVersion, title: t.title, body: t.body }); },
  appConfig: async (req, res) => { const cfg = M.config(config); const sc = await require('../../services/CrossBorderApp').supportContact(); return ok(res, { ...cfg, support_phone: sc.phone || cfg.support_phone, support_email: sc.email || cfg.support_email || null }); },   // the contacts set in Admin > System Settings
  appVersion: async (req, res) => ok(res, { version: M.config(config).version, build: M.config(config).build, update_required: false, update_available: false }),
  // ── devices ──
  async deviceRegister(req, res) {
    await driverOf(req); const b = req.body || {}; need(b, ['device_id', 'platform']); if (!['android', 'ios'].includes(b.platform)) throw E('platform', 'The platform must be android or ios.');
    const ex = await R.findOne({ where: { driver_id: req.driver.id, kind: 'device', ref: String(b.device_id).slice(0, 80) } });
    const data = { device_id: b.device_id, platform: b.platform, fcm_token: b.fcm_token || null, model: b.model || null, app_version: b.app_version || null, last_seen: new Date().toISOString() };
    const r = ex ? await ex.update({ data: { ...J(ex.data), ...data }, status: 'trusted' }) : await add(req, 'device', data, { status: 'trusted', ref: String(b.device_id).slice(0, 80) });
    if (data.fcm_token) await require('../../services/Push').retireOldTokens({ party: 'driver', token: data.fcm_token, keepId: r.id });
    return ok(res, out(r), 'Device registered.', ex ? 200 : 201);
  },
  async devices(req, res) { await driverOf(req); const d = (await list(req, 'device', {})).filter((x) => x.status !== 'revoked').map(out); return ok(res, { devices: d, sessions: await sequelize.query('SELECT id, user_agent, ip, created_at, expires_at FROM api_refresh_tokens WHERE user_id=:u AND revoked_at IS NULL AND expires_at > :n ORDER BY id DESC', { replacements: { u: req.apiUser.id, n: new Date() }, type: 'SELECT' }) }); },
  async deviceRevoke(req, res) { await driverOf(req); const r = await R.findOne({ where: { driver_id: req.driver.id, kind: 'device', ref: String(req.params.deviceId) } }); if (!r) throw new ApiError(404, 'Device not found.'); await r.update({ status: 'revoked' }); return ok(res, {}, 'Device revoked.'); },
  async fcmToken(req, res) { await driverOf(req); const b = req.body || {}; need(b, ['device_id', 'fcm_token']); const r = await R.findOne({ where: { driver_id: req.driver.id, kind: 'device', ref: String(b.device_id) } }); if (!r) throw new ApiError(404, 'Register the device first.'); await r.update({ data: { ...J(r.data), fcm_token: b.fcm_token, last_error: null }, status: r.status === 'inactive' ? 'trusted' : r.status }); await require('../../services/Push').retireOldTokens({ party: 'driver', token: b.fcm_token, keepId: r.id }); return ok(res, {}, 'Push token updated.'); },
  // ── profile ──
  async profile(req, res) {
    const d = await driverOf(req); const p = await kv(req, 'profile'); const lic = await licenceKv(req);
    const realEmail = (e) => (e && !/@phone\.ashia\.local$/i.test(e) ? e : null); const checks = [p.date_of_birth, p.email || realEmail(req.apiUser.email), p.emergency_contact && p.emergency_contact.name, p.address && p.address.city, p.photo, lic.number, d.phone, d.name];
    const addr = p.address ? { ...p.address, address: p.address.address || p.address.street || null, street: p.address.street || p.address.address || null } : null; const photoRel = p.photo || await selfiePath(d.id); return ok(res, { photo_url: photoRel ? `${req.protocol}://${req.get('host')}/api/v1/driver/profile/photo` : null, id: d.id, code: d.code, name: d.name, phone: d.phone, email: realEmail(req.apiUser.email), status: d.status, rating: d.rating, address: addr, profile: { ...p, address: addr }, completion_percent: Math.round(checks.filter(Boolean).length / checks.length * 100) });
  },
  profilePart(key, fields, reqd) {
    return async (req, res) => {
      const d = await driverOf(req); const b = req.body || {}; need(b, reqd || []); const patch = {};
      if (key === 'personal') { for (const f of fields) if (b[f] !== undefined) patch[f] = b[f]; if (patch.date_of_birth && Number.isNaN(Date.parse(patch.date_of_birth))) throw E('date_of_birth', 'The date of birth is not a valid date.'); if (b.name) await d.update({ name: String(b.name).slice(0, 255) }); }
      else if (key === 'contact') { if (b.phone) throw new ApiError(422, 'The phone number is a sensitive field. Submit a profile change request.', { phone: ['Use a profile change request to change your phone number.'] }); if (b.email) { if (!C.helpers.isEmail(b.email)) throw E('email', 'The email must be a valid email address.'); if (await models.AppUser.findOne({ where: { email: b.email.toLowerCase(), id: { [Op.ne]: req.apiUser.id } } })) throw E('email', 'The email has already been taken.'); await req.apiUser.update({ email: b.email.toLowerCase() }); } patch.alternate_phone = b.alternate_phone; }
      else if (key === 'address') { const line = b.address !== undefined ? b.address : b.street; patch.address = { address: line == null ? undefined : String(line).slice(0, 255), street: line == null ? undefined : String(line).slice(0, 255), ...['city', 'region', 'country', 'nationality'].reduce((o, f) => (b[f] !== undefined ? { ...o, [f]: b[f] } : o), {}) }; Object.keys(patch.address).forEach((k) => patch.address[k] === undefined && delete patch.address[k]); }
      else patch[key] = fields.reduce((o, f) => (b[f] !== undefined ? { ...o, [f]: b[f] } : o), {});
      const data = await kv(req, 'profile', JSON.parse(JSON.stringify(patch))); return ok(res, data, 'Profile updated.');
    };
  },
  async photoGet(req, res) {
    await driverOf(req); const p = await kv(req, 'profile'); const rel = p.photo || await selfiePath(req.driver.id); const abs = rel && path.join(ROOT(), String(rel));
    if (!abs || !abs.startsWith(ROOT()) || !fs.existsSync(abs)) throw new ApiError(404, 'No profile photo.'); res.set('Cache-Control', 'private, max-age=300'); return res.sendFile(abs);
  },
  // GET /documents: licence + uploaded documents + identity verification documents + selfie, one wallet list.
  async documentsAll(req, res) {
    await driverOf(req); const rows = await R.findAll({ where: { driver_id: req.driver.id, kind: { [Op.in]: ['document', 'verification_document', 'verification_selfie'] } }, order: [['id', 'DESC']] });
    return ok(res, rows.map((r) => { const o = withLink(req, r); if (r.kind === 'verification_selfie') { o.type = 'selfie'; o.title = 'Selfie'; } else if (r.kind === 'verification_document') o.title = o.title || o.type; o.source = r.kind; return o; }));
  },
  async photo(req, res) { await driverOf(req); const [f] = files(req, { allowed: ['png', 'jpg', 'webp'], field: 'photo' }); const data = await kv(req, 'profile', { photo: f.path }); return ok(res, { photo: data.photo, download: link(req, f.path) }, 'Photo updated.'); },
  async changeRequestCreate(req, res) {
    await driverOf(req); const b = req.body || {}; need(b, ['field', 'new_value', 'reason']); if (!M.sensitiveFields.includes(b.field)) throw E('field', `The field must be one of: ${M.sensitiveFields.join(', ')}.`);
    if (await R.findOne({ where: { driver_id: req.driver.id, kind: 'change_request', status: 'pending', data: { [Op.ne]: null } } }) && (await list(req, 'change_request', { status: 'pending' })).some((x) => J(x.data).field === b.field)) throw new ApiError(409, 'A pending request for this field already exists.');
    const r = await add(req, 'change_request', { field: b.field, new_value: b.new_value, reason: b.reason }, { status: 'pending' }); return ok(res, out(r), 'Request submitted for review.', 201);
  },
  // ── licence & compliance ──
  async licenceSave(req, res) {
    await driverOf(req); const b = req.body || {}; need(b, ['number', 'issue_date', 'expiry_date']); for (const f of ['issue_date', 'expiry_date']) if (Number.isNaN(Date.parse(b[f]))) throw E(f, `The ${f.replace('_', ' ')} is not a valid date.`);
    if (Date.parse(b.expiry_date) <= Date.parse(b.issue_date)) throw E('expiry_date', 'The expiry date must be after the issue date.');
    if (String(b.expiry_date).slice(0, 10) <= new Date().toISOString().slice(0, 10)) throw E('expiry_date', 'The expiry date must be in the future.');
    const data = await kv(req, 'licence', { number: b.number, issue_date: b.issue_date, expiry_date: b.expiry_date, issuing_country: b.issuing_country || null, issuing_authority: b.issuing_authority || null, status: 'pending_review' });
    await req.driver.update({ licence: String(b.number).slice(0, 60) }); return ok(res, data, 'Licence saved.');
  },
  async licenceCategories(req, res) {
    await driverOf(req); const b = req.body || {}; if (!Array.isArray(b.categories) || !b.categories.length) throw E('categories', 'Select at least one licence category.');
    const bad = b.categories.find((c) => !M.licenceCategories.some((x) => x.code === c)); if (bad) throw E('categories', `Unknown licence category: ${bad}.`);
    return ok(res, await kv(req, 'licence', { categories: b.categories, vehicle_types: Array.isArray(b.vehicle_types) ? b.vehicle_types : [] }), 'Saved.');
  },
  async licenceDocs(req, res) { await driverOf(req); const fl = files(req, { field: 'front' }); const side = (req.body || {}).side || 'front'; if (!['front', 'back'].includes(side)) throw E('side', 'The side must be front or back.'); await kv(req, 'licence', { [`${side}_file`]: fl[0].path }); const r = await add(req, 'document', { type: 'licence', side, files: fl }, { status: 'pending_review' }); return ok(res, withLink(req, r), 'Uploaded.', 201); },
  async docUpload(req, res) {
    await driverOf(req); const b = req.body || {}; need(b, ['type']); if (!M.documentTypes.includes(b.type)) throw E('type', `The type must be one of: ${M.documentTypes.join(', ')}.`);
    if (b.expiry_date && Number.isNaN(Date.parse(b.expiry_date))) throw E('expiry_date', 'The expiry date is not a valid date.'); if (b.expiry_date && String(b.expiry_date).slice(0, 10) <= new Date().toISOString().slice(0, 10)) throw E('expiry_date', 'The expiry date must be in the future.');
    const fl = files(req); const r = await add(req, 'document', { type: b.type, title: b.title || b.type, number: b.number || null, expiry_date: b.expiry_date || null, files: fl }, { status: 'pending_review' }); return ok(res, withLink(req, r), 'Uploaded.', 201);
  },
  async docOwn(req) { await driverOf(req); const r = await R.findOne({ where: { id: parseInt(req.params.id, 10) || 0, driver_id: req.driver.id, kind: 'document' } }); if (!r) throw new ApiError(404, 'Document not found.'); return r; },
  async docShow(req, res) { return ok(res, withLink(req, await H.docOwn(req))); },
  async docDelete(req, res) { const r = await H.docOwn(req); if (r.status === 'approved') throw new ApiError(409, 'Approved documents cannot be removed. Submit a renewal instead.'); await r.destroy(); return ok(res, {}, 'Document removed.'); },
  async docRenew(req, res) { const r = await H.docOwn(req); const b = req.body || {}; need(b, ['expiry_date']); if (Number.isNaN(Date.parse(b.expiry_date))) throw E('expiry_date', 'The expiry date is not a valid date.'); if (String(b.expiry_date).slice(0, 10) <= new Date().toISOString().slice(0, 10)) throw E('expiry_date', 'The expiry date must be in the future.'); const fl = files(req); const n = await add(req, 'document', { ...J(r.data), expiry_date: b.expiry_date, files: fl, renews: r.id }, { status: 'pending_review' }); return ok(res, withLink(req, n), 'Renewal submitted.', 201); },
  async certificates(req, res) { await driverOf(req); const rows = (await list(req, 'document', {})).filter((r) => M.certTypes.includes(J(r.data).type)); return ok(res, rows.map((r) => withLink(req, r))); },
  async certUpload(req, res) { await driverOf(req); const b = req.body || {}; need(b, ['type']); if (!M.certTypes.includes(b.type)) throw E('type', `The type must be one of: ${M.certTypes.join(', ')}.`); return H.docUpload(req, res); },
  async compliance(req, res) {
    await driverOf(req); const docs = await list(req, 'document', {}); const lic = await licenceKv(req);
    const rejected = docs.filter((r) => r.status === 'rejected').map((r) => ({ id: r.id, type: J(r.data).type, reason: J(r.data).rejection_reason || null }));
    const items = [{ item: 'licence', status: lic.number ? (lic.status || 'pending_review') : 'missing' }, ...M.requiredDocs.map((t) => { const d = docs.find((x) => J(x.data).type === t); return { item: t, status: d ? d.status : 'missing' }; })];
    const state = items.every((i) => i.status === 'approved') ? 'verified' : rejected.length ? 'action_required' : 'pending';
    return ok(res, { state, items, rejections: rejected });
  },
  async expiryAlerts(req, res) {
    await driverOf(req); const p = { reminder_days: 30, ...(await kv(req, 'compliance_pref')) }; const lic = await licenceKv(req); const now = Date.now(); const rows = [];
    if (lic.expiry_date) rows.push({ item: 'licence', expiry_date: lic.expiry_date });
    for (const r of await list(req, 'document', {})) { const d = J(r.data); if (d.expiry_date) rows.push({ item: d.type, document_id: r.id, expiry_date: d.expiry_date }); }
    return ok(res, rows.map((x) => ({ ...x, days_left: Math.ceil((Date.parse(x.expiry_date) - now) / 86400000) })).filter((x) => x.days_left <= Number(p.reminder_days)).map((x) => ({ ...x, severity: x.days_left < 0 ? 'expired' : x.days_left <= 7 ? 'critical' : 'warning' })));
  },
  async reminderPrefs(req, res) { await driverOf(req); const d = Number((req.body || {}).reminder_days); if (![7, 15, 30, 60, 90].includes(d)) throw E('reminder_days', 'The reminder days must be one of 7, 15, 30, 60, 90.'); return ok(res, await kv(req, 'compliance_pref', { reminder_days: d, channels: (req.body || {}).channels || ['push'] }), 'Saved.'); },
  async permits(req, res) { await driverOf(req); return ok(res, (await list(req, 'document', {})).filter((r) => J(r.data).type === 'permit').map((r) => withLink(req, r))); },
  // ── vehicle ──
  async vehicleOf(req) { await driverOf(req); let a = null; for (const c of await Dispatch.findAll({ where: { driver_id: req.driver.id, status: { [Op.notIn]: ['Completed', 'Cancelled'] }, vehicle_id: { [Op.ne]: null } }, order: [['id', 'DESC']] })) { if (await jobBacked(c, req.driver.id)) { a = c; break; } } return a ? { a, v: await Vehicle.findByPk(a.vehicle_id) } : {}; },
  vehicleView: (v) => ({ id: v.id, plate: v.plate, type: v.type, capacity: v.capacity, ...capInfo(v.capacity), location: v.location, status: v.status }),
  /** The vehicle with its position: the stored location text, else the latest GPS fix of this driver / the vehicle's own device ("Not reported" only when there really is none). */
  async vehicleLive(req, v) { const base = H.vehicleView(v); try { const fix = await require('../../services/FleetGeo').fixOf(req.driver.id, v.id); if (!fix || !Number.isFinite(fix.lat)) return base; const txt = fix.set_by_admin && fix.label ? fix.label : `${fix.lat.toFixed(5)}, ${fix.lng.toFixed(5)}`; return { ...base, location: base.location && !/^\s*(not reported)?\s*$/i.test(base.location) && fix.at.getTime() < Date.now() - 86400000 ? base.location : txt, last_position: { lat: fix.lat, lng: fix.lng, updated_at: fix.at.toISOString(), source: fix.set_by_admin ? 'admin' : 'gps' } }; } catch (e) { return base; } },
  async vehicle(req, res) { const { a, v } = await H.vehicleOf(req); return ok(res, v ? { assignment_id: a.id, vehicle: await H.vehicleLive(req, v), trailer: null } : { vehicle: null }); },
  async vehicleGuard(req) { const { v } = await H.vehicleOf(req); const id = parseInt(req.params.id, 10); const past = await Dispatch.findOne({ where: { driver_id: req.driver.id, vehicle_id: id } }); if (!past) throw new ApiError(404, 'Vehicle not found.'); return Vehicle.findByPk(id); },
  async vehicleShow(req, res) { const v = await H.vehicleGuard(req); return ok(res, { ...(await H.vehicleLive(req, v)), features: M.vehicleFeatures }); },
  async vehicleDocs(req, res) { const v = await H.vehicleGuard(req); return ok(res, (await R.findAll({ where: { kind: 'vehicle_document', ref: String(v.id) }, order: [['id', 'DESC']] })).map((r) => withLink(req, r))); },
  async vehicleInsurance(req, res) { const v = await H.vehicleGuard(req); return ok(res, (await R.findAll({ where: { kind: 'vehicle_document', ref: String(v.id) } })).filter((r) => J(r.data).type === 'insurance').map((r) => withLink(req, r))); },
  async vehicleDocUpload(req, res) { const v = await H.vehicleGuard(req); const b = req.body || {}; need(b, ['type']); if (!M.vehicleDocTypes.includes(b.type)) throw E('type', `The type must be one of: ${M.vehicleDocTypes.join(', ')}.`); const r = await add(req, 'vehicle_document', { type: b.type, expiry_date: b.expiry_date || null, files: files(req) }, { status: 'pending_review', ref: String(v.id) }); return ok(res, withLink(req, r), 'Uploaded.', 201); },
  async vehicleConfirmation(req, res) { const { a, v } = await H.vehicleOf(req); const c = a && await R.findOne({ where: { dispatch_id: a.id, kind: 'vehicle_confirmation' }, order: [['id', 'DESC']] }); return ok(res, { assignment_id: a ? a.id : null, vehicle: v ? H.vehicleView(v) : null, confirmation: c ? out(c) : null }); },
  async vehicleConfirm(req, res) { const a = await asg(req); if (!a.vehicle_id) throw new ApiError(409, 'No vehicle is assigned to this trip.'); if (await R.findOne({ where: { dispatch_id: a.id, kind: 'vehicle_confirmation', status: 'confirmed' } })) throw new ApiError(409, 'The vehicle is already confirmed.'); const r = await add(req, 'vehicle_confirmation', { vehicle_id: a.vehicle_id, trailer: (req.body || {}).trailer || null }, { a, status: 'confirmed' }); return ok(res, out(r), 'Vehicle confirmed.', 201); },
  async vehicleMismatch(req, res) { const a = await asg(req); const b = req.body || {}; need(b, ['reason']); const r = await add(req, 'vehicle_mismatch', { reason: b.reason, comment: b.comment || null, vehicle_id: a.vehicle_id }, { a, status: 'open' }); await notify(req, 'Vehicle issue reported', b.reason, 'trips', a); return ok(res, out(r), 'Reported to dispatch.', 201); },
  // ── dashboard / availability ──
  async dashboard(req, res) {
    const el = await eligibility(req.driver ? req : (await driverOf(req), req));
    await reconcile(req, el);
    const d = await driverOf(req); const trips = await tripsByStatus(req); const av = { online: false, ...(await kv(req, 'availability')) };
    const unread = await R.count({ where: { driver_id: d.id, kind: 'notification', status: 'unread' } }); const sec = await kv(req, 'activation');
    const active = trips.find((t) => isActiveTrip(t)) || null;
    return ok(res, { driver: { name: d.name, code: d.code, rating: d.rating, status: d.status }, availability: av, current_trip: active, stats: { upcoming: trips.filter((t) => TAB.upcoming.includes(t.internal_status || t.status)).length, active: trips.filter((t) => isActiveTrip(t)).length, completed: trips.filter((t) => TAB.completed.includes(t.internal_status || t.status)).length }, unread_notifications: unread, account_state: { activated: !!sec.confirmed_at, status: d.status }, quick_actions: el.eligible ? M.quickActions : [], restricted: !el.eligible, restriction_reasons: el.reasons });
  },
  async briefing(req, res) { await driverOf(req); return ok(res, { date: new Date().toISOString().slice(0, 10), items: M.briefing, announcements: (await R.findAll({ where: { kind: 'announcement' }, order: [['id', 'DESC']], limit: 5 })).map(out) }); },
    async availabilitySet(req, res) {
      await driverOf(req); const o = (req.body || {}).online;
      if (typeof o !== 'boolean') throw E('online', 'The online field must be true or false.');
      if (o && req.driver.status === 'Suspended') throw new ApiError(403, 'Your account is suspended.');
      const el = o ? await eligibility(req) : null;
      if (o && !el.eligible) throw new ApiError(403, 'You cannot go online until your licence, documents and employment are verified.', { reasons: el.reasons }, 'NOT_ELIGIBLE');
      if (o && req.driver.status === 'Under Review' && !(await kv(req, 'activation')).confirmed_at) throw new ApiError(403, 'Your account is under review. Complete account activation before going online.', {}, 'NOT_ACTIVATED');
      if (!o && (await tripsByStatus(req)).some((t) => isActiveTrip(t))) throw new ApiError(409, 'You cannot go offline during an active trip.');
      await kv(req, 'availability', { online: o, changed_at: new Date().toISOString() });
      require('../../services/SmartAlert').logDuty(req.driver.id, o, 'the driver (Driver app)');   // shows in Admin's Availability history
      if (!o) require('../../services/SmartAlert').driverWentOffDuty(req.driver.id);   // unstarted assigned trips: tell the transporter (not awaited; best effort)
      // Confirmed drivers may return from Under Review once their current eligibility checks pass.
      if (o && req.driver.status === 'Under Review') await req.driver.update({ status: 'Available' });
      else if (['Available', 'Off Duty', 'Active', 'Unavailable'].includes(req.driver.status) && (!o || el.eligible)) await req.driver.update({ status: o ? 'Available' : 'Off Duty' });
      return ok(res, { online: o }, o ? 'You are online.' : 'You are offline.');
    },
  async autoAccept(req, res) { await driverOf(req); const v = (req.body || {}).enabled; if (typeof v !== 'boolean') throw E('enabled', 'The enabled field must be true or false.'); return ok(res, await kv(req, 'availability', { auto_accept: v }), 'Updated.'); },
  async schedule(req, res) { const date = req.query.date; const t = (await tripsByStatus(req)).filter((x) => !date || String(x.eta || x.dispatched_at || '').slice(0, 10) === date); return ok(res, t); },
  async duty(req, res) { await driverOf(req); await reconcile(req, await eligibility(req)); const t = await tripsByStatus(req); const av = await kv(req, 'availability'); return ok(res, { date: new Date().toISOString().slice(0, 10), online: !!av.online, trips_today: t.filter((x) => TAB.active.includes(x.internal_status || x.status) || TAB.upcoming.includes(x.internal_status || x.status)).length, completed: t.filter((x) => TAB.completed.includes(x.internal_status || x.status)).length, hours_driven: 0, rest_required: false }); },
  // ── notifications ──
  async notifications(req, res) { await driverOf(req); const t = req.query.type; const rows = (await list(req, 'notification', {})).map(out).filter((n) => !t || t === 'all' || n.type === t); return ok(res, pager(req, rows)); },
  async unread(req, res) { await driverOf(req); return ok(res, { count: await R.count({ where: { driver_id: req.driver.id, kind: 'notification', status: 'unread' } }) }); },
  async markRead(req, res) { await driverOf(req); const r = await R.findOne({ where: { id: parseInt(req.params.id, 10) || 0, driver_id: req.driver.id, kind: 'notification' } }); if (!r) throw new ApiError(404, 'Notification not found.'); await r.update({ status: 'read' }); return ok(res, {}, 'Marked read.'); },
  async readAll(req, res) { await driverOf(req); const [n] = await R.update({ status: 'read' }, { where: { driver_id: req.driver.id, kind: 'notification', status: 'unread' } }); return ok(res, { updated: n }, 'All marked read.'); },
  // ── assignments ──
  async assignments(req, res) { return ok(res, pager(req, await tripsByStatus(req))); },
  async assignmentNew(req, res) { const t = (await tripsByStatus(req)).find((x) => x.status === 'assigned'); return ok(res, t || null); },
  async assignment(req, res) { const a = await asg(req); const v = await tripView(req, a); const s = a.shipment_id && await Shipment.findByPk(a.shipment_id); return ok(res, { ...v, shipment: s ? { number: s.number, status: s.status, service: s.service } : null }); },
  async cargo(req, res) { const a = await asg(req); const s = await Shipment.findByPk(a.shipment_id); const cg = (s && s.booking_id ? (await sequelize.query('SELECT description, category, weight, packages, volume, fragile, hazardous, extra FROM booking_cargo_details WHERE booking_id = :b', { replacements: { b: s.booking_id }, type: 'SELECT' }).catch(() => []))[0] : null) || {};
    const bw = s && s.booking_id ? (await sequelize.query('SELECT weight_kg FROM bookings WHERE id = :b', { replacements: { b: s.booking_id }, type: 'SELECT' }).catch(() => []))[0] : null;
    let sp = []; try { const ex = typeof cg.extra === 'string' ? JSON.parse(cg.extra) : cg.extra; sp = Array.isArray(ex && ex.special_handling) ? ex.special_handling.map((x) => String(x).toLowerCase().replace(/[\s-]+/g, '_')) : []; } catch (e) { /* none */ }
    const handling = [...new Set([cg.fragile ? 'fragile' : null, cg.hazardous ? 'hazardous' : null, ...sp].filter(Boolean))];   // fragile, hazardous, this_way_up ... as the customer chose them
    return ok(res, { shipment: s && s.number, trip_reference: s && s.number, service: s && s.service, containers: (s && Number(s.containers) > 0) ? Number(s.containers) : null, value: await declaredOf(s),
      description: cg.description || null, category: cg.category || null, total_packages: cg.packages == null ? null : Number(cg.packages), total_weight_kg: Number(cg.weight) > 0 ? Number(cg.weight) : (bw && bw.weight_kg != null ? Number(bw.weight_kg) : null), volume_m3: cg.volume == null ? null : Number(cg.volume), handling, photos: (await R.findAll({ where: { dispatch_id: a.id, kind: { [Op.in]: ['loading_photo', 'cargo_photo'] } } })).map((r) => withLink(req, r)) }); },
  async locations(req, res) { const a = await asg(req); const s = await Shipment.findByPk(a.shipment_id); const bi = await bookingInfo(s); const rc = { name: (s && s.receiver_name) || (bi.delivery && bi.delivery.name) || null, phone: (s && s.receiver_phone) || (bi.delivery && bi.delivery.phone) || null }; return ok(res, { pickup: { address: (bi.pickup && bi.pickup.address) || (s && s.origin), contact: bi.pickup ? { name: bi.pickup.name, phone: bi.pickup.phone } : null, date: bi.pickup_date, time: bi.pickup && bi.pickup.time, instructions: bi.pickup && bi.pickup.instructions }, delivery: { address: (bi.delivery && bi.delivery.address) || (s && s.destination), contact: rc.name || rc.phone ? rc : null } }); },
  async route(req, res) {
    const a = await asg(req); const s = await Shipment.findByPk(a.shipment_id); const cps = await R.findAll({ where: { dispatch_id: a.id, kind: 'checkpoint_plan' }, order: [['id', 'ASC']] }); const pl = await places(a, s);
    const stops = [{ order: 1, seq: 1, type: 'pickup', ...pl.pickup }, ...cps.map((c, i) => { const d = J(c.data); return { id: c.id, order: i + 2, seq: i + 2, type: 'checkpoint', ...d, name: d.name || null, address: d.address || d.name || null, lat: d.lat != null ? Number(d.lat) : null, lng: d.lng != null ? Number(d.lng) : null }; }), { order: cps.length + 2, seq: cps.length + 2, type: 'delivery', ...pl.delivery }];
    // which stop is NEXT follows the trip: once the truck has left the pickup (loaded / in transit) the pickup is done and the next stop is the first checkpoint not yet left, else the delivery
    const st = await stateOf(a); const left = ['loaded', 'in_transit', 'at_delivery', 'delivered', 'closed'].includes(st); const fin = ['delivered', 'closed'].includes(st); const cpDone = await R.findAll({ where: { dispatch_id: a.id, kind: 'checkpoint' } });
    for (const x of stops) { x.status = x.type === 'pickup' ? (left ? 'done' : 'next') : x.type === 'delivery' ? (fin ? 'done' : 'upcoming') : (cpDone.some((d) => d.ref === `${x.id || ''}:departure`) ? 'done' : 'upcoming'); }
    const nx = stops.find((x) => x.status === 'next') || stops.find((x) => x.status === 'upcoming'); if (nx && nx.status === 'upcoming') nx.status = 'next';
    return ok(res, { stops, next_stop: nx ? { type: nx.type, order: nx.order, name: nx.name || null, address: nx.address || null, lat: nx.lat, lng: nx.lng } : null, trip_state: st, polyline: await routePolyline(a, stops), eta: (s && ((await require('../../services/TripEta').forShipment(s)) || {}).eta_at) || (s && s.eta) });
  },
  async instructions(req, res) { const a = await asg(req); const ins = await R.findAll({ where: { dispatch_id: a.id, kind: 'instruction' } }); return ok(res, { instructions: [...(await customerNotes(a.shipment_id)), ...(ins.length ? ins.map(out) : M.defaultInstructions)], acknowledged: !!(await R.findOne({ where: { dispatch_id: a.id, kind: 'instructions_ack' } })) }); },
  async jobDocs(req, res) { const a = await asg(req); const rows = await R.findAll({ where: { dispatch_id: a.id, kind: { [Op.in]: ['job_document', 'loading_document'] } }, order: [['id', 'DESC']] }); return ok(res, rows.map((r) => withLink(req, r))); },
  async jobDocDownload(req, res) { const a = await asg(req); const r = await R.findOne({ where: { id: parseInt(req.params.docId, 10) || 0, dispatch_id: a.id, kind: { [Op.in]: ['job_document', 'loading_document'] } } }); const f = r && (J(r.data).files || [])[0]; if (!f) throw new ApiError(404, 'Document not found.'); return ok(res, link(req, f.path)); },
  async accept(req, res) { const a = await asg(req); { const cur = await stateOf(a); if (cur !== 'assigned' && TAB.upcoming.concat(TAB.active, TAB.completed).includes(cur)) return ok(res, { trip_state: cur }, 'Trip already accepted.'); } await step(req, a, ['assigned'], 'accepted'); await H.driverAccepted(req, a).catch((e) => console.error('[driver] accept notice failed', e.message)); await require('../../services/driver/ops').driverResponded(req.driver.id, a.shipment_id, 'accept').catch(() => {}); if (['Available', 'Off Duty', 'Active', 'Unavailable'].includes(req.driver.status)) await req.driver.update({ status: 'Assigned' }); await notify(req, 'Trip accepted', `Trip ${a.id} accepted.`, 'trips', a); return ok(res, { trip_state: 'accepted' }, 'Trip accepted.'); },
  async reject(req, res) { const a = await asg(req); const b = req.body || {}; need(b, ['reason']); if (!M.rejectionReasons.some((r) => r.code === b.reason)) throw E('reason', 'Choose a valid rejection reason.'); await step(req, a, ['assigned', 'accepted'], 'rejected', b.comment); await require('../../services/driver/ops').driverResponded(req.driver.id, a.shipment_id, 'reject', b.comment || b.reason).catch(() => {}); await add(req, 'rejection', { reason: b.reason, comment: b.comment || null }, { a, status: 'rejected' }); return ok(res, { trip_state: 'rejected' }, 'Trip rejected. Dispatch has been notified.'); },
  async readiness(req, res) {
    const a = await asg(req); const insp = await R.findOne({ where: { dispatch_id: a.id, kind: 'inspection', status: { [Op.in]: ['submitted', 'approved'] } } });
    const inspOk = await inspectionDone(a, !!insp);
    const lic = await licenceKv(req); const checks = [{ item: 'trip_accepted', ok: !['assigned'].includes(await stateOf(a)) }, { item: 'licence_valid', ok: !!lic.expiry_date && Date.parse(lic.expiry_date) > Date.now() }, { item: 'vehicle_assigned', ok: !!a.vehicle_id }, { item: 'inspection_submitted', ok: inspOk }];
    const rel = await releaseOf(a); return ok(res, { ready: checks.every((c) => c.ok), checks, blockers: checks.filter((c) => !c.ok).map((c) => c.item), dispatch_release: rel, release_status: rel.release_status, released: rel.released });
  },
  async dispatchStatus(req, res) { const a = await asg(req); const dr = await R.findOne({ where: { dispatch_id: a.id, kind: 'departure_request' }, order: [['id', 'DESC']] }); const rel = await releaseOf(a); return ok(res, { trip_state: await stateOf(a), trip_state_label: stateLabel(await stateOf(a)), released: rel.released || (!!dr && dr.status === 'approved'), dispatch_release: rel, release_status: rel.release_status, departure_request: dr ? out(dr) : null }); },
  async crew(req, res) { const a = await asg(req); return ok(res, { driver: { id: req.driver.id, name: req.driver.name, phone: req.driver.phone }, co_driver: (await latest(req, 'crew', { dispatch_id: a.id })) ? J((await latest(req, 'crew', { dispatch_id: a.id })).data).co_driver || null : null, confirmed: !!(await latest(req, 'crew', { dispatch_id: a.id })) }); },
  async timeline(req, res) { const a = await asg(req); const rows = await R.findAll({ where: { dispatch_id: a.id, kind: { [Op.in]: ['state', 'event', 'checkpoint', 'incident', 'stop', 'eta_update'] } }, order: [['id', 'ASC']] }); return ok(res, [{ at: a.dispatched_at, event: 'assigned' }, ...rows.map((r) => ({ at: r.created_at, kind: r.kind, event: r.kind === 'eta_update' ? 'delay' : (r.status || J(r.data).event_type), ...J(r.data) }))]); },
  // ── tracking ──
  async activeTrip(req, res) { const a = await asg(req); const st = await stateOf(a); if (!TAB.active.includes(st)) throw new ApiError(409, 'This trip is not active.', {}, 'INVALID_TRIP_STATE'); const loc = await latest(req, 'location', { dispatch_id: a.id }); return ok(res, { trip: await tripView(req, a), last_location: loc ? out(loc) : null }); },
  async progress(req, res) { const a = await asg(req); const st = await stateOf(a); const pct = { assigned: 0, accepted: 5, inspected: 10, at_pickup: 15, loading: 20, loaded: 30, in_transit: 60, at_delivery: 90, delivered: 95, closed: 100 }[st] || 0; const locs = await R.count({ where: { dispatch_id: a.id, kind: 'location' } }); const eta = await latest(req, 'eta_update', { dispatch_id: a.id }); const dev = !!(await R.findOne({ where: { dispatch_id: a.id, kind: 'route_deviation', status: 'pending' } })); const sh = a.shipment_id ? await Shipment.findByPk(a.shipment_id) : null; const bi = await bookingInfo(sh);
    const km = (await sequelize.query("SELECT output FROM road_price_snapshots WHERE booking_id = :b AND price_on_request = :f ORDER BY id DESC LIMIT 1", { replacements: { b: (sh && sh.booking_id) || 0, f: false }, type: 'SELECT' }).catch(() => []))[0]; let distKm = null; try { const o = km && (typeof km.output === 'string' ? JSON.parse(km.output) : km.output); distKm = Number(o && o.route && o.route.distance_km) || null; } catch (e) { /* none */ }
    const te = sh ? await require('../../services/TripEta').forShipment(sh) : null; const etaIso = te ? te.eta_at : (eta ? J(eta.data).eta : null); const remMin = te ? te.remaining_minutes : null;   // the one ETA every app shows
    return ok(res, { state: st, state_label: stateLabel(st), percent: pct, pings: locs, eta: etaIso, route_status: dev ? 'deviation_pending' : 'on_route', route_status_label: dev ? 'Route change pending' : 'On route', distance_km: distKm, remaining_minutes: remMin }); },
  async batch(req, res) {
    const a = await asg(req); const b = req.body || {}; const key = b.events ? 'events' : 'locations'; if (!Array.isArray(b[key]) || !b[key].length) throw E(key, `Provide a non-empty ${key} array.`); if (b[key].length > 500) throw E(key, 'A batch is limited to 500 items.');
    const kind = key === 'events' ? 'event' : 'location'; let saved = 0; let skipped = 0;
    for (const it of b[key]) { try { need(it, key === 'events' ? ['event_type', 'occurred_at'] : ['lat', 'lng']); geo(it); } catch (e) { skipped++; continue; } const ref = it.client_id ? String(it.client_id).slice(0, 80) : ((it.device_time || it.recorded_at || it.timestamp) ? `${kind}:${it.device_time || it.recorded_at || it.timestamp}:${it.lat}:${it.lng}`.slice(0, 80) : null); if (ref && await R.findOne({ where: { driver_id: req.driver.id, kind, ref } })) { skipped++; continue; } await add(req, kind, it, { a, status: 'synced', ref }); saved++; if (kind === 'event' && it.event_type === 'delay') await require('../../services/TripControl').noteDelay(a, { at: it.occurred_at, reason: it.note || it.description }); }
    return ok(res, { saved, skipped, server_time: new Date().toISOString() }, 'Synced.');
  },
  async stopEnd(req, res) { const a = await asg(req); const r = await R.findOne({ where: { id: parseInt(req.params.stopId, 10) || 0, dispatch_id: a.id, kind: 'stop' } }); if (!r) throw new ApiError(404, 'Stop not found.'); if (r.status === 'ended') throw new ApiError(409, 'The stop has already ended.'); await r.update({ status: 'ended', data: { ...J(r.data), ended_at: new Date().toISOString() } }); return ok(res, out(r), 'Stop ended.'); },
  async sharing(req, res) { const a = await asg(req); const b = req.body || {}; if (typeof b.enabled !== 'boolean') throw E('enabled', 'The enabled field must be true or false.'); const r = await add(req, 'location_sharing', { enabled: b.enabled }, { a, status: b.enabled ? 'on' : 'off' }); return ok(res, out(r), b.enabled ? 'Sharing started.' : 'Sharing stopped.', 201); },
  async sharingGet(req, res) { const a = await asg(req); const r = await latest(req, 'location_sharing', { dispatch_id: a.id }); const c = await kv(req, 'tracking_consent'); return ok(res, { sharing: !!r && r.status === 'on', consent: !!c.granted }); },
  async consent(req, res) { await driverOf(req); const g = (req.body || {}).granted; if (typeof g !== 'boolean') throw E('granted', 'The granted field must be true or false.'); await add(req, 'tracking_consent_log', { granted: g }, { status: g ? 'granted' : 'revoked' }); return ok(res, await kv(req, 'tracking_consent', { granted: g, at: new Date().toISOString() }), 'Recorded.'); },
  async deviationGet(req, res) { const a = await asg(req); const r = await R.findOne({ where: { id: parseInt(req.params.reqId, 10) || 0, dispatch_id: a.id, kind: 'route_deviation' } }); if (!r) throw new ApiError(404, 'Request not found.'); return ok(res, out(r)); },
  // ── checkpoints / border ──
  async checkpoints(req, res) { const a = await asg(req); const plan = await R.findAll({ where: { dispatch_id: a.id, kind: 'checkpoint_plan' }, order: [['id', 'ASC']] }); const done = await R.findAll({ where: { dispatch_id: a.id, kind: 'checkpoint' } }); return ok(res, plan.map((p) => ({ id: p.id, ...J(p.data), arrival: (done.find((d) => d.ref === `${p.id}:arrival`) || {}).created_at || null, departure: (done.find((d) => d.ref === `${p.id}:departure`) || {}).created_at || null }))); },
  checkpointStep(kind) {
    return async (req, res) => {
      const a = await asg(req); const cp = await R.findOne({ where: { id: parseInt(req.params.cpId, 10) || 0, dispatch_id: a.id, kind: 'checkpoint_plan' } }); if (!cp) throw new ApiError(404, 'Checkpoint not found.');
      if (!['in_transit'].includes(await stateOf(a))) throw new ApiError(409, 'The trip must be in transit.', {}, 'INVALID_TRIP_STATE'); geo(req.body || {});
      const arr = await R.findOne({ where: { dispatch_id: a.id, kind: 'checkpoint', ref: `${cp.id}:arrival` } });
      if (kind === 'departure' && !arr) throw new ApiError(409, 'Confirm arrival at the checkpoint first.'); if (kind === 'arrival' && arr) throw new ApiError(409, 'Arrival is already confirmed.');
      if (kind === 'departure' && await R.findOne({ where: { dispatch_id: a.id, kind: 'checkpoint', ref: `${cp.id}:departure` } })) throw new ApiError(409, 'Departure is already confirmed.');
      const r = await add(req, 'checkpoint', { checkpoint: J(cp.data).name, ...(req.body || {}) }, { a, status: kind, ref: `${cp.id}:${kind}` }); return ok(res, out(r), 'Confirmed.', 201);
    };
  },
  async border(req, res) { const a = await asg(req); const s = await Shipment.findByPk(a.shipment_id); return ok(res, { international: !!s && /intl|international|air|sea|cross/i.test(s.service || ''), requirements: M.borderRequirements, arrival: (await latest(req, 'border_arrival', { dispatch_id: a.id })) ? out(await latest(req, 'border_arrival', { dispatch_id: a.id })) : null }); },
  async borderClearance(req, res) { const a = await asg(req); const docs = await R.count({ where: { dispatch_id: a.id, kind: 'border_document' } }); const ex = await R.findOne({ where: { dispatch_id: a.id, kind: 'border_exception', status: 'open' } }); const ext = await latest(req, 'border_exit', { dispatch_id: a.id }); return ok(res, { status: ext ? 'cleared' : ex ? 'on_hold' : docs ? 'under_review' : 'not_started', documents: docs, open_exception: ex ? out(ex) : null }); },
  async borderExit(req, res) { const a = await asg(req); if (!(await R.findOne({ where: { dispatch_id: a.id, kind: 'border_arrival' } }))) throw new ApiError(409, 'Record border arrival first.'); if (await R.findOne({ where: { dispatch_id: a.id, kind: 'border_exception', status: 'open' } })) throw new ApiError(409, 'Resolve the open border exception before exiting.'); geo(req.body || {}); const r = await add(req, 'border_exit', req.body || {}, { a, status: 'cleared' }); return ok(res, out(r), 'Border exit confirmed.', 201); },
  // ── expenses / incidents ──
  async expenses(req, res) { const a = await asg(req); const rows = (await R.findAll({ where: { dispatch_id: a.id, kind: 'expense' }, order: [['id', 'DESC']] })).map(out); const total = rows.reduce((s, r) => s + Number(r.amount || 0), 0); const byType = {}; rows.forEach((r) => { byType[r.type] = (byType[r.type] || 0) + Number(r.amount || 0); }); return ok(res, { total, currency: rows.length && new Set(rows.map((r) => r.currency).filter(Boolean)).size === 1 ? rows.find((r) => r.currency).currency : await driverCurrency(req), by_type: byType, items: rows }); },
  async expenseOwn(req, allowed) { await driverOf(req); const r = await R.findOne({ where: { id: parseInt(req.params.expenseId, 10) || 0, driver_id: req.driver.id, kind: 'expense' } }); if (!r) throw new ApiError(404, 'Expense not found.'); if (allowed && !['draft', 'submitted'].includes(r.status)) throw new ApiError(409, 'Only draft or submitted expenses can be changed.'); return r; },
  async expenseUpdate(req, res) { const r = await H.expenseOwn(req, true); const b = req.body || {}; num(b, 'amount'); if (b.amount !== undefined && Number(b.amount) <= 0) throw E('amount', 'The amount must be greater than zero.'); if (b.type && !M.expenseTypes.some((t) => t.code === b.type)) throw E('type', 'Unknown expense type.'); if (b.currency !== undefined) await H.expenseCurrency(b, req, J(r.data).currency); await r.update({ data: { ...J(r.data), ...b } }); return ok(res, out(r), 'Expense updated.'); },
  async expenseDelete(req, res) { const r = await H.expenseOwn(req, true); await r.destroy(); return ok(res, {}, 'Expense deleted.'); },
  async expenseReceipt(req, res) { const r = await H.expenseOwn(req, true); const fl = files(req, { field: 'receipt' }); await r.update({ data: { ...J(r.data), files: [...(J(r.data).files || []), ...fl] } }); return ok(res, withLink(req, r), 'Receipt attached.'); },
  async incidentOwn(req) { await driverOf(req); const r = await R.findOne({ where: { id: parseInt(req.params.incId, 10) || 0, driver_id: req.driver.id, kind: 'incident' } }); if (!r) throw new ApiError(404, 'Incident not found.'); return r; },
  async incidentEvidence(req, res) { const r = await H.incidentOwn(req); const fl = files(req, { allowed: ['png', 'jpg', 'webp', 'pdf'] }); await r.update({ data: { ...J(r.data), files: [...(J(r.data).files || []), ...fl] } }); return ok(res, withLink(req, r), 'Evidence uploaded.'); },
  async incidentSupport(req, res) { const r = await H.incidentOwn(req); const b = req.body || {}; need(b, ['type']); if (!M.supportTypes.includes(b.type)) throw E('type', `The type must be one of: ${M.supportTypes.join(', ')}.`); const s = await add(req, 'support_request', { incident_id: r.id, type: b.type, note: b.note || null }, { a: { id: r.dispatch_id }, status: 'requested' }); return ok(res, out(s), 'Support requested.', 201); },
  async incident(req, res) { const r = await H.incidentOwn(req); const sup = await R.findAll({ where: { kind: 'support_request', driver_id: req.driver.id }, order: [['id', 'ASC']] }); return ok(res, { ...out(r), timeline: [{ at: r.created_at, event: 'reported' }, ...sup.filter((s) => J(s.data).incident_id === r.id).map((s) => ({ at: s.created_at, event: `support_${J(s.data).type}`, status: s.status }))] }); },
  async incidentDraftSync(req, res) { await driverOf(req); const b = req.body || {}; need(b, ['client_id', 'category']); const dup = await R.findOne({ where: { driver_id: req.driver.id, kind: 'incident', ref: String(b.client_id).slice(0, 80) } }); if (dup) return ok(res, out(dup), 'Already synced.'); const a = b.assignment_id ? await Dispatch.findOne({ where: { id: b.assignment_id, driver_id: req.driver.id } }) : null; const r = await add(req, 'incident', b, { a, status: 'reported', ref: String(b.client_id).slice(0, 80) }); return ok(res, out(r), 'Synced.', 201); },
  async sos(req, res) { await driverOf(req); geo(req.body || {}); const trips = await tripsByStatus(req); const act = trips.find((t) => isActiveTrip(t)); const r = await add(req, 'incident', { category: 'emergency', severity: 'critical', sos: true, ...(req.body || {}) }, { a: act ? { id: act.id } : null, status: 'sos' }); await notify(req, 'SOS sent', 'Operations and safety have been alerted.', 'system'); return ok(res, { ...out(r), notified: ['operations', 'safety'], emergency_numbers: M.emergencyContacts }, 'SOS sent.', 201); },
  // ── delivery / POD ──
  async delivery(req, res) { const a = await asg(req); await H.syncDeliveryStage(a); const s = await Shipment.findByPk(a.shipment_id); const pl = await places(a, s); const bi = await bookingInfo(s); return ok(res, { destination: s && s.destination, delivery_location: pl.delivery, receiver: recv(s, bi), cargo_type: (bi.cargo && (bi.cargo.type || bi.cargo.description)) || (s && s.cargo_type) || null, cargo_description: (bi.cargo && bi.cargo.description) || null, total_packages: (bi.cargo && bi.cargo.packages) || (s && s.total_packages) || null, weight_kg: bi.weight_kg, trip_reference: s && s.number, shipment_number: s && s.number, trip_state: await stateOf(a), trip_state_label: stateLabel(await stateOf(a)) }); },
  async otpSend(req, res) { const a = await asg(req); if (await stateOf(a) !== 'at_delivery') throw new ApiError(409, 'Confirm delivery arrival first.', {}, 'INVALID_TRIP_STATE'); const rc = await latest(req, 'receiver', { dispatch_id: a.id }); const phone = (req.body || {}).phone || (rc && J(rc.data).phone) || recv(await Shipment.findByPk(a.shipment_id), await bookingInfo(await Shipment.findByPk(a.shipment_id))).phone; if (!phone || !validPhone(normPhone(phone))) throw E('phone', 'A valid receiver phone is required.'); const shp = await Shipment.findByPk(a.shipment_id); const code = await createOtp(`${normPhone(phone)}#${a.id}`, 'delivery'); const dl = await require('../../services/DeliveryOtp').send({ code, phone: normPhone(phone), ref: shp ? shp.number : null, customerId: shp ? shp.customer_id : null, bookingId: shp ? shp.booking_id : null, shipmentId: shp ? shp.id : null }); await add(req, 'delivery_otp', { phone: normPhone(phone), channel: dl.channel, sent_to: dl.sent_to, sms_status: dl.sms_status, sent_at: dl.sent_at }, { a, status: 'sent' }); return ok(res, { sent: dl.sms_status === 'sent', code_created: true, delivery: dl, ...devOtp(code) }, dl.message); },
  async otpVerify(req, res) { const a = await asg(req); need(req.body || {}, ['otp']); const s = await latest(req, 'delivery_otp', { dispatch_id: a.id, status: 'sent' }); if (!s) throw new ApiError(409, 'Send the delivery code first.'); await checkOtp(`${J(s.data).phone}#${a.id}`, 'delivery', req.body.otp); await s.update({ status: 'verified' }); return ok(res, { verified: true }, 'Code verified.'); },
  async pod(req, res) {
    const a = await asg(req); const b = req.body || {}; const has = async (k) => R.findOne({ where: { dispatch_id: a.id, kind: k } });
    if (!(await has('receiver'))) throw new ApiError(422, 'The given data was invalid.', { receiver: ['Record the receiver first.'] }); if (!(await has('delivery_outcome'))) throw new ApiError(422, 'The given data was invalid.', { outcome: ['Submit the delivery outcome first.'] });
    if (!(await has('signature')) && !(await R.findOne({ where: { dispatch_id: a.id, kind: 'delivery_otp', status: 'verified' } }))) throw new ApiError(422, 'The given data was invalid.', { signature: ['A receiver signature or verified delivery code is required.'] });
    if (await has('pod')) throw new ApiError(409, 'The proof of delivery is immutable and has already been submitted.'); await step(req, a, ['at_delivery'], 'delivered');
    const un0 = await R.findOne({ where: { dispatch_id: a.id, kind: 'unloading' }, order: [['id', 'DESC']] }); const ud = un0 ? J(un0.data) : {}; const sh0 = await Shipment.findByPk(a.shipment_id); const bi0 = await bookingInfo(sh0);
    const r = await add(req, 'pod', { notes: b.notes || null, submitted_at: new Date().toISOString(), delivered_quantity: ud.delivered_quantity != null ? Number(ud.delivered_quantity) : null, condition: ud.condition || null, expected_quantity: bi0.cargo ? bi0.cargo.packages : null }, { a, status: 'submitted' }); const s = await Shipment.findByPk(a.shipment_id); if (s) { const rc0 = await latest(req, 'receiver', { dispatch_id: a.id }); const rd = rc0 ? J(rc0.data) : {}; await s.update({ delivered_at: new Date(), status: 'Delivered', ...(rd.name ? { receiver_name: String(rd.name).slice(0, 120) } : {}), ...(rd.phone ? { receiver_phone: String(rd.phone).slice(0, 40) } : {}) }); }
    const warnings = [];
    try { if (s && s.booking_id) { const rc1 = await latest(req, 'receiver', { dispatch_id: a.id }); const rname = rc1 ? J(rc1.data).name : null; await H.bookingNote(a, 'POD submitted', `Reference POD-${s.number} at ${new Date().toISOString().replace('T', ' ').slice(0, 16)} UTC${rname ? `, received by ${rname}` : ''}${ud.delivered_quantity != null ? `, delivered quantity ${ud.delivered_quantity}` : ''}. Pending validation by Operations.`); await require('../../services/SmartAlert').advanceTrip(s.booking_id, 'DELIVERED', null, { actor: 'driver' }).catch((e) => { if (e && e.code !== 'TRIP_ALREADY_DELIVERED') { console.error('[driver] offer not moved to DELIVERED for booking', s.booking_id, e.message); warnings.push({ code: 'OFFER_NOT_DELIVERED', message: `The booking offer was not moved to DELIVERED (${e.message}). Operations must check booking ${s.booking_id}.` }); } }); } } catch (e) { warnings.push({ code: 'POD_SYNC_FAILED', message: `The POD was saved but the booking was not fully updated (${e.message}).` }); }
    if (sh0 && sh0.booking_id) await require('../../services/AutoFlow').completeAfterPod(sh0.booking_id);
    return ok(res, { ...out(r), trip_state: 'delivered', ...(warnings.length ? { warnings } : {}) }, 'Proof of delivery submitted.', 201);
  },
  async podGet(req, res) { const a = await asg(req); await H.syncDeliveryStage(a); const p = await R.findOne({ where: { dispatch_id: a.id, kind: 'pod' } }); const g = async (k) => (await R.findAll({ where: { dispatch_id: a.id, kind: k } })).map(out); const un = (await g('unloading')).slice(-1)[0]; /* newest saved unloading record (out() flattens the record data) */ const sh = await Shipment.findByPk(a.shipment_id); const bi = await bookingInfo(sh); const otpOk = !!(await R.findOne({ where: { dispatch_id: a.id, kind: 'delivery_otp', status: 'verified' } })); const val = { receiver: (await g('receiver')).length > 0, outcome: (await g('delivery_outcome')).length > 0, signature: (await g('signature')).length > 0, otp_verified: otpOk, photos: (await g('delivery_photo')).length };
    const pd = p ? out(p) : null;
    return ok(res, { submitted: !!p, reference: pd ? (sh ? `POD-${sh.number}` : `POD-${p.id}`) : null, submitted_at: pd ? (pd.submitted_at || pd.created_at) : null, validation_status: p ? 'complete' : (val.receiver && val.outcome && (val.signature || otpOk) ? 'ready' : 'incomplete'), trip_reference: sh ? sh.number : null, delivered_quantity: un && un.delivered_quantity != null ? Number(un.delivered_quantity) : null, condition: (un && un.condition) || null, expected_quantity: bi.cargo ? bi.cargo.packages : null, can_submit: val.receiver && val.outcome && (val.signature || otpOk), rules: { required: ['receiver', 'outcome', 'signature_or_verified_code'], min_photos: 0, note: 'Photos are evidence only and do not block submit. Any outcome (full, partial, rejected) can be submitted.' }, validation: val, pod: pd, receiver: (await g('receiver'))[0] || null, outcome: (await g('delivery_outcome'))[0] || null }); },
  async podPdf(req, res) { const a = await asg(req); const p = await R.findOne({ where: { dispatch_id: a.id, kind: 'pod' } }); if (!p) throw new ApiError(404, 'No proof of delivery has been submitted.'); const rc = await latest(req, 'receiver', { dispatch_id: a.id }); const Pdf = require('../../support/SimplePdf'); const s = await Shipment.findByPk(a.shipment_id); const buf = Pdf.render('Proof of Delivery', [`Shipment: ${s ? s.number : a.id}`, `Driver: ${req.driver.name}`, `Receiver: ${rc ? J(rc.data).name : '-'}`, `Submitted: ${p.created_at}`]); if (!buf) throw new ApiError(500, 'PDF generation is unavailable.'); const rel = path.join(String(req.driver.id), `pod-${a.id}.pdf`); fs.mkdirSync(path.dirname(path.join(ROOT(), rel)), { recursive: true }); fs.writeFileSync(path.join(ROOT(), rel), buf); return ok(res, link(req, rel.replace(/\\/g, '/'))); },
  // ── completion ──
  async completion(req, res) { const a = await asg(req); const ex = await R.findAll({ where: { dispatch_id: a.id, kind: 'expense' } }); const ev = await R.count({ where: { dispatch_id: a.id, kind: 'incident' } }); const sh = a.shipment_id ? await Shipment.findByPk(a.shipment_id) : null; const podR = await R.findOne({ where: { dispatch_id: a.id, kind: 'pod' } }); const pd = podR ? J(podR.data) : {}; const rc = await R.findOne({ where: { dispatch_id: a.id, kind: 'return_condition' }, order: [['id', 'DESC']] }); const rd = rc ? J(rc.data) : {};
    const st = await stateOf(a); const tv = await tripView(req, a); let distKm = null; try { const x = (await sequelize.query('SELECT output FROM road_price_snapshots WHERE booking_id = :b AND price_on_request = :f ORDER BY id DESC LIMIT 1', { replacements: { b: (sh && sh.booking_id) || 0, f: false }, type: 'SELECT' }))[0]; const o = x && (typeof x.output === 'string' ? JSON.parse(x.output) : x.output); distKm = Number(o && o.route && o.route.distance_km) || null; } catch (e) { /* none */ }
    const cur = sh && sh.booking_id ? ((await sequelize.query('SELECT currency FROM bookings WHERE id = :b', { replacements: { b: sh.booking_id }, type: 'SELECT' }))[0] || {}).currency : null; const expTotal = ex.reduce((t, r) => t + Number(J(r.data).amount || 0), 0);
    return ok(res, { shipment_number: sh && sh.number, trip_reference: sh && sh.number, delivery_status: ['delivered', 'closed'].includes(st) ? 'Delivered' : stateLabel(st), delivered_quantity: pd.delivered_quantity == null ? null : Number(pd.delivered_quantity), expected_quantity: pd.expected_quantity == null ? null : Number(pd.expected_quantity), pod_status: podR ? (podR.status === 'submitted' ? 'Submitted' : stateLabel(podR.status)) : 'Not submitted', pod_reference: podR && sh ? `POD-${sh.number}` : null, distance_km: distKm, incidents_count: ev, total_expenses: expTotal, currency: cur || null, odometer: rd.odometer == null ? null : Number(rd.odometer), fuel_level: rd.fuel_level == null ? null : Number(rd.fuel_level), return_condition_recorded: !!rc,
      trip: tv, expenses_total: expTotal, incidents: ev, pod_submitted: !!(await R.findOne({ where: { dispatch_id: a.id, kind: 'pod' } })), post_trip_inspection: !!(await R.findOne({ where: { dispatch_id: a.id, kind: 'post_trip_inspection' } })), vehicle_returned: !!(await R.findOne({ where: { dispatch_id: a.id, kind: 'return_condition' } })) }); },
  async closeOut(req, res) {
    const a = await asg(req); const b = req.body || {}; if (b.declaration !== true) throw E('declaration', 'You must accept the close-out declaration.'); if (!(await R.findOne({ where: { dispatch_id: a.id, kind: 'pod' } }))) throw new ApiError(409, 'Submit the proof of delivery before closing the trip.');
    const prev = await latest(req, 'close_out', { dispatch_id: a.id });
    if (prev && prev.status !== 'rejected') return ok(res, { trip_state: 'closed', review: prev.status, already: true }, 'Trip already closed.');   // a repeat answers from the saved declaration
    // POD submit already completes the dispatch (trip-control sync), so the trip can read "closed" before the driver declares: save the declaration without moving or releasing anything again
    const cur = await stateOf(a);
    if (cur !== 'closed') {
      await step(req, a, ['delivered'], 'closed'); await a.update({ status: 'Completed', completed_at: new Date() });
      try { const shx = a.shipment_id ? await Shipment.findByPk(a.shipment_id) : null; if (shx && shx.booking_id) await require('../../services/Dispatch').completeForBooking(shx.booking_id, {}); if (a.vehicle_id) await Vehicle.update({ status: 'Available' }, { where: { id: a.vehicle_id, status: { [Op.in]: ['On Trip', 'Assigned'] } } }); } catch (e) { console.error('[driver] close-out release failed', a.id, e.message); }   // free the vehicle and end the dispatch allocation (idempotent)
    }
    await add(req, 'close_out', { notes: b.notes || null }, { a, status: 'pending_review' });
    const active = await Dispatch.count({ where: { driver_id: req.driver.id, status: 'Assigned', id: { [Op.ne]: a.id } } }); if (!active && ['On Trip', 'Assigned'].includes(req.driver.status)) await req.driver.update({ status: 'Available' }); await notify(req, 'Trip closed', `Trip ${a.id} submitted for review.`, 'trips', a);
    return ok(res, { trip_state: 'closed', review: 'pending_review' }, 'Trip closed.');
  },
  async closeOutStatus(req, res) { const a = await asg(req); const c = await latest(req, 'close_out', { dispatch_id: a.id }); return ok(res, { trip_state: await stateOf(a), review_status: c ? c.status : 'not_submitted' }); },
  async deliveredCargo(req, res) { const a = await asg(req); const s = await Shipment.findByPk(a.shipment_id); const u = await latest(req, 'unloading', { dispatch_id: a.id }); return ok(res, { shipment: s && s.number, containers: s && s.containers, delivered: u ? out(u) : null, pod: !!(await R.findOne({ where: { dispatch_id: a.id, kind: 'pod' } })) }); },
  async rating(req, res) { const a = await asg(req); const s = await Shipment.findByPk(a.shipment_id); return ok(res, { rating: s && s.customer_rating ? s.customer_rating : null, feedback: null, metrics: { on_time: !!(s && s.delivered_at && s.eta ? new Date(s.delivered_at) <= new Date(new Date(s.eta).getTime() + 86400000) : null), incidents: await R.count({ where: { dispatch_id: a.id, kind: 'incident' } }) } }); },
  async performance(req, res) {
    const rows = await allTrips(req); const done = rows.filter((r) => r.status === 'Completed'); const inc = await R.count({ where: { driver_id: req.driver.id, kind: 'incident' } });
    const sh = await Shipment.findAll({ where: { id: { [Op.in]: done.map((d) => d.shipment_id).filter(Boolean) } } }); const rated = sh.filter((s) => s.customer_rating);
    return ok(res, { trips_completed: done.length, trips_total: rows.length, rating: rated.length ? +(rated.reduce((s, x) => s + x.customer_rating, 0) / rated.length).toFixed(1) : Number(req.driver.rating) || 0, incidents: inc });
  },
  async history(req, res) {
    const tab = String(req.query.tab || 'all'); await driverOf(req);
    const mine = await tripsByStatus({ driver: req.driver, apiUser: req.apiUser, protocol: req.protocol, get: (h) => req.get(h), params: req.params, method: req.method, query: {} });
    if (tab === 'rejected' || tab === 'reassigned') return ok(res, pager(req, (await leftTrips(req, mine)).filter((x) => x.status === tab)));
    if (tab === 'all') return ok(res, pager(req, [...mine, ...(await leftTrips(req, mine))]));
    const states = TAB[tab] || [];
    return ok(res, pager(req, mine.filter((x) => states.includes(x.internal_status || x.status))));
  },
  // ── earnings ──
  async earningsRows(req) {
    await driverOf(req); const trips = (await allTrips(req)).filter((a) => a.status === 'Completed'); const pay = await DriverPayout.findAll({ where: { driver_id: req.driver.id } });
    const exp = await R.findAll({ where: { driver_id: req.driver.id, kind: 'reimbursement' } });
    return { trips, pay, reimb: exp };
  },
  async earningsSummary(req, res) { const { trips, pay, reimb } = await H.earningsRows(req); const sum = (f, rows) => rows.reduce((s, r) => s + Number(r[f] || 0), 0); const paid = pay.filter((p) => /paid|approved/i.test(p.status || '')); const pending = pay.filter((p) => !/paid|approved|rejected/i.test(p.status || '')); const awaiting = trips.filter((t) => !pay.some((p) => p.id === t.driver_payout_id || p.id === t.payout_id)).length; return ok(res, { currency: await driverCurrency(req), trips_completed: trips.length, allowances: sum('allowance', pay), bonus: sum('bonus', pay), paid: sum('allowance', paid) + sum('bonus', paid), pending: sum('allowance', pending) + sum('bonus', pending), trips_awaiting_payout: awaiting, earnings_note: awaiting ? `${awaiting} completed trip(s) have no payout yet: earnings stay at 0 until proof of delivery is validated and a payout is created, then they show as pending.` : null, reimbursements_requested: reimb.length }); },
  async earningsTrips(req, res) { const { trips, pay } = await H.earningsRows(req); return ok(res, pager(req, trips.map((a) => ({ assignment_id: a.id, completed_at: a.completed_at, payout: pay.filter((p) => p.id === a.driver_payout_id || p.id === a.payout_id).map((p) => ({ number: p.number, allowance: p.allowance, bonus: p.bonus, status: p.status }))[0] || null })))); },
  async earningsTrip(req, res) { const a = await asg(req); const p = a.driver_payout_id ? await DriverPayout.findByPk(a.driver_payout_id) : null; const ex = await R.findAll({ where: { dispatch_id: a.id, kind: 'expense' } }); return ok(res, { assignment_id: a.id, payout: p ? { number: p.number, allowance: p.allowance, bonus: p.bonus, method: p.method, status: p.status } : null, expenses: ex.map(out), expenses_total: ex.reduce((s, r) => s + Number(J(r.data).amount || 0), 0) }); },
  async allowances(req, res) { const { pay } = await H.earningsRows(req); return ok(res, pay.map((p) => ({ id: p.id, number: p.number, allowance: p.allowance, bonus: p.bonus, status: p.status }))); },
  async paymentsPending(req, res) { const { pay } = await H.earningsRows(req); const reqs = await R.findAll({ where: { driver_id: req.driver.id, kind: { [Op.in]: ['advance', 'reimbursement', 'settlement'] }, status: 'pending' } }); return ok(res, { payouts: pay.filter((p) => !/paid|rejected/i.test(p.status || '')), requests: reqs.map(out) }); },
  async paymentsHistory(req, res) { const { pay } = await H.earningsRows(req); const t = req.query.type || 'all'; const rows = [...pay.map((p) => ({ id: `payout-${p.id}`, type: 'earnings', number: p.number, amount: Number(p.allowance || 0) + Number(p.bonus || 0), status: p.status })), ...(await R.findAll({ where: { driver_id: req.driver.id, kind: { [Op.in]: ['advance', 'reimbursement', 'settlement'] } } })).map((r) => ({ id: `${r.kind}-${r.id}`, type: r.kind, amount: J(r.data).amount, status: r.status }))]; return ok(res, pager(req, rows.filter((r) => t === 'all' || r.type === t))); },
  async paymentShow(req, res) { await driverOf(req); const [k, i] = String(req.params.id).split('-'); const id = parseInt(i, 10) || 0; if (k === 'payout') { const p = await DriverPayout.findOne({ where: { id, driver_id: req.driver.id } }); if (!p) throw new ApiError(404, 'Payment not found.'); return ok(res, p); } const r = await R.findOne({ where: { id, driver_id: req.driver.id, kind: k } }); if (!r || !['advance', 'reimbursement', 'settlement'].includes(k)) throw new ApiError(404, 'Payment not found.'); return ok(res, out(r)); },
  moneyRequest(kind, extra = []) {
    return async (req, res) => {
      await driverOf(req); const b = req.body || {}; need(b, ['amount', ...extra]); num(b, 'amount'); if (Number(b.amount) <= 0) throw E('amount', 'The amount must be greater than zero.');
      if (kind !== 'reimbursement' && await R.findOne({ where: { driver_id: req.driver.id, kind, status: 'pending' } }) && kind === 'advance') throw new ApiError(409, 'You already have a pending advance request.');
      if (b.assignment_id) { if (!(await Dispatch.findOne({ where: { id: b.assignment_id, driver_id: req.driver.id } }))) throw E('assignment_id', 'The selected assignment is invalid.'); }
      const r = await add(req, kind, b, { a: b.assignment_id ? { id: b.assignment_id } : null, status: 'pending' }); return ok(res, out(r), 'Request submitted.', 201);
    };
  },
  // ── messaging ──
  async conversationsEnsure(req) { await driverOf(req); for (const t of ['operations', 'support']) if (!(await R.findOne({ where: { driver_id: req.driver.id, kind: 'conversation', ref: t } }))) await add(req, 'conversation', { type: t, title: t === 'operations' ? 'Operations Control Room' : 'ASHIA Support' }, { status: 'open', ref: t }); },
  async conversations(req, res) { await H.conversationsEnsure(req); const rows = await list(req, 'conversation', {}); const msgs = await R.findAll({ where: { driver_id: req.driver.id, kind: 'message' }, order: [['id', 'DESC']] }); return ok(res, rows.map((c) => { const m = msgs.filter((x) => J(x.data).conversation_id === c.id); return { ...out(c), last_message: m[0] ? J(m[0].data).body : null, unread: m.filter((x) => J(x.data).sender === 'ops' && x.status === 'unread').length }; })); },
  async convOwn(req) { await driverOf(req); const c = await R.findOne({ where: { id: parseInt(req.params.id, 10) || 0, driver_id: req.driver.id, kind: 'conversation' } }); if (!c) throw new ApiError(404, 'Conversation not found.'); return c; },
  async messages(req, res) { const c = await H.convOwn(req); const rows = (await R.findAll({ where: { driver_id: req.driver.id, kind: 'message' }, order: [['id', 'ASC']] })).filter((m) => J(m.data).conversation_id === c.id).map(out); return ok(res, pager(req, rows)); },
  async send(req, res) { const c = await H.convOwn(req); const b = req.body || {}; need(b, ['body']); if (String(b.body).length > 2000) throw E('body', 'The message may not be greater than 2000 characters.'); const r = await add(req, 'message', { conversation_id: c.id, sender: 'driver', body: b.body }, { status: 'sent' }); return ok(res, out(r), 'Sent.', 201); },
  async attach(req, res) { const c = await H.convOwn(req); const r = await add(req, 'message', { conversation_id: c.id, sender: 'driver', body: (req.body || {}).caption || '', files: files(req) }, { status: 'sent' }); return ok(res, withLink(req, r), 'Sent.', 201); },
  async convRead(req, res) { const c = await H.convOwn(req); const rows = await R.findAll({ where: { driver_id: req.driver.id, kind: 'message', status: 'unread' } }); let n = 0; for (const m of rows) if (J(m.data).conversation_id === c.id) { await m.update({ status: 'read' }); n++; } return ok(res, { updated: n }, 'Marked read.'); },
  async announcements(req, res) { await driverOf(req); return ok(res, [...(await R.findAll({ where: { kind: 'announcement' }, order: [['id', 'DESC']] })).map(out), ...M.announcements]); },
  async announcement(req, res) { await driverOf(req); const id = req.params.id; const r = /^\d+$/.test(id) ? await R.findOne({ where: { id, kind: 'announcement' } }) : null; const a = r ? out(r) : M.announcements.find((x) => String(x.id) === id); if (!a) throw new ApiError(404, 'Announcement not found.'); return ok(res, a); },
  // ── support ──
  async tickets(req, res) { await driverOf(req); const st = req.query.status; const r = await SK.run(() => DS.appList('driver', req.driver, { per_page: 5000 })); const rows = r.items.map(tView).filter((t) => !st || (st === 'closed' ? t.status === 'closed' : t.status !== 'closed')); return ok(res, pager(req, rows)); },
  async ticketOwn(req) { await driverOf(req); return SK.run(() => DS.ownRow('driver', req.driver, req.params.id)); },
  async ticketShow(req, res) { await driverOf(req); const d = await SK.run(() => DS.appGet('driver', req.driver, req.params.id)); return ok(res, { ...tView(d.ticket), replies: d.messages.map((m) => ({ id: m.id, kind: 'ticket_reply', ticket_id: d.ticket.id, sender: m.sender === 'agent' ? 'support' : m.sender, body: m.body, status: 'sent', created_at: m.created_at })), attachments: d.attachments.map(SK.fileView('/api/v1/driver/support/files')), timeline: d.activities.map((x) => ({ action: x.action, status: x.to_status, detail: x.detail, at: x.created_at })) }); },
  async ticketCreate(req, res) { await driverOf(req); const b = req.body || {}; if (!b.subject && b.title) b.subject = b.title; need(b, ['category', 'subject', 'description']); if (!M.ticketCategories.some((c) => c.code === b.category)) throw E('category', 'Unknown ticket category.'); if (b.urgency && !['low', 'normal', 'high', 'urgent'].includes(b.urgency)) throw E('urgency', 'The urgency must be low, normal, high or urgent.'); if (b.assignment_id && !(await Dispatch.findOne({ where: { id: b.assignment_id, driver_id: req.driver.id } }))) throw E('assignment_id', 'The selected assignment is invalid.'); const d = await SK.run(() => DS.create('driver', { ...b, subcategory: b.category, priority: URG[b.urgency || 'normal'] }, { type: 'driver', id: req.driver.id, name: req.driver.name }, { partyRow: req.driver, app: true, channel: 'App', status: 'Open', files: req.files })); return ok(res, tView(d.ticket), 'Ticket created.', 201); },
  async ticketReply(req, res) { await driverOf(req); need(req.body || {}, ['body']); const r = await SK.run(() => DS.appReply('driver', req.driver, req.params.id, { body: req.body.body }, req.files)); return ok(res, { id: r.message_id, kind: 'ticket_reply', ticket_id: r.ticket_id, sender: 'driver', body: r.body, status: 'sent' }, 'Reply sent.', 201); },
  async ticketAttach(req, res) { await driverOf(req); const r = await SK.run(() => DS.appAttach('driver', req.driver, req.params.id, req.files)); return ok(res, { attachments: r }, 'Attached.', 201); },
  async ticketFile(req, res) { await driverOf(req); return SK.sendFile(res, await SK.ownFile('driver', req.driver, req.params.id)); },
  async helpArticles(req, res) { const q = String(req.query.q || '').toLowerCase(); return ok(res, M.help.filter((h) => !q || `${h.title} ${h.body}`.toLowerCase().includes(q))); },
  // ── settings ──
  settings: prefs('settings', M.defaultSettings, ['language', 'theme', 'map_app', 'date_format', 'distance_unit', 'font_scale', 'high_contrast']),
  notifPrefs: prefs('notif_pref', M.defaultNotifPrefs, ['trips', 'payments', 'system', 'push', 'email', 'sms']),
  async permissionsGet(req, res) { await driverOf(req); const cur = await kv(req, 'permissions'); return ok(res, { permissions: { location: 'unknown', camera: 'unknown', files: 'unknown', notifications: 'unknown', ...cur }, history: (await list(req, 'permission_log', {}, { limit: 50 })).map(out) }); },
  async permissionsPost(req, res) { await driverOf(req); const b = req.body || {}; need(b, ['permission', 'state']); if (!['location', 'camera', 'files', 'notifications', 'microphone'].includes(b.permission)) throw E('permission', 'Unknown permission.'); if (!['granted', 'denied', 'limited', 'unknown'].includes(b.state)) throw E('state', 'The state must be granted, denied, limited or unknown.'); await add(req, 'permission_log', b, { status: b.state }); return ok(res, await kv(req, 'permissions', { [b.permission]: b.state }), 'Recorded.', 201); },
  privacy: async (req, res) => ok(res, M.privacy),
  async changePassword(req, res) { await driverOf(req); return AC.changePassword(req, res); },
  async changePin(req, res) { await driverOf(req); const b = req.body || {}; need(b, ['current_pin', 'new_pin']); const sec = await kv(req, 'security'); if (!sec.pin_hash || sec.pin_hash !== pinHash(b.current_pin)) throw E('current_pin', 'The current PIN is incorrect.'); if (!/^\d{4,6}$/.test(String(b.new_pin))) throw E('new_pin', 'The PIN must be 4 to 6 digits.'); if (b.new_pin === b.current_pin) throw E('new_pin', 'The new PIN must differ from the current PIN.'); await kv(req, 'security', { pin_hash: pinHash(b.new_pin) }); return ok(res, {}, 'PIN changed.'); },
  async securityToggle(req, res) { await driverOf(req); const b = req.body || {}; if (typeof b.enabled !== 'boolean') throw E('enabled', 'The enabled field must be true or false.'); const key = req.path.endsWith('2fa') ? 'two_factor' : 'biometric_enabled'; if (key === 'two_factor') { if (!b.password || !(await req.apiUser.checkPassword(b.password))) throw E('password', 'Your password is required to confirm.'); if (b.enabled && !req.apiUser.phone) throw new ApiError(409, 'Add a phone number before enabling two-factor sign-in.'); } await kv(req, 'security', { [key]: b.enabled }); return ok(res, { [key]: b.enabled }, 'Updated.'); },
  async syncStatus(req, res) { await driverOf(req); const s = await kv(req, 'sync'); return ok(res, { last_sync: s.last_sync || null, queued: s.queued || 0, pending_retry: !!s.retry_requested }); },
  async syncRetry(req, res) { await driverOf(req); const b = req.body || {}; return ok(res, await kv(req, 'sync', { last_sync: new Date().toISOString(), queued: Number.isFinite(+b.queued) ? +b.queued : 0, retry_requested: false }), 'Sync completed.'); },
  async diagnostics(req, res) { await driverOf(req); const fl = files(req, { allowed: ['pdf', 'png', 'jpg', 'webp'], optional: true }); const b = req.body || {}; if (!fl.length && !b.log) throw E('log', 'Provide a log text or a file.'); const r = await add(req, 'diagnostic', { log: String(b.log || '').slice(0, 20000), app_version: b.app_version || null, files: fl }, { status: 'received' }); return ok(res, { id: r.id }, 'Log received.', 201); },
  async deactivation(req, res) { await driverOf(req); const b = req.body || {}; need(b, ['reason', 'password']); if (!(await req.apiUser.checkPassword(b.password))) throw E('password', 'The password is incorrect.'); if ((await tripsByStatus(req)).some((t) => isActiveTrip(t))) throw new ApiError(409, 'Finish your active trip before requesting deactivation.'); if (await R.findOne({ where: { driver_id: req.driver.id, kind: 'deactivation', status: 'pending' } })) throw new ApiError(409, 'A deactivation request is already pending.'); const r = await add(req, 'deactivation', { reason: b.reason }, { status: 'pending' }); return ok(res, out(r), 'Request submitted.', 201); },
  async download(req, res) {
    const [body, sig] = String(req.params.token).split('.'); if (!body || !sig || sign(body) !== sig) throw new ApiError(403, 'The link is invalid.');
    const [rel, exp] = Buffer.from(body, 'base64url').toString().split('|'); if (Number(exp) < Date.now() / 1000) throw new ApiError(410, 'The link has expired.');
    const abs = path.join(ROOT(), rel); if (!abs.startsWith(ROOT()) || !fs.existsSync(abs)) throw new ApiError(404, 'File not found.');
    res.set('Content-Type', { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' }[path.extname(abs).slice(1)] || 'application/octet-stream').set('X-Content-Type-Options', 'nosniff'); return res.send(fs.readFileSync(abs));
  },
};
function pinHash(p) { return crypto.createHmac('sha256', String(config.session.secret || config.app.key || 'dev')).update(String(p)).digest('hex'); }
/** The driver's own currency: drivers.country, else the employing transporter's country, else the account's country (INR for an Indian driver, never a blanket XAF). */
async function driverCurrency(req) {
  const CR = require('../../support/CurrencyRule'); const d = req.driver || await driverOf(req);
  let country = d.country; if (!country && d.id) { const r = await sequelize.query('SELECT d.country, t.country AS tcountry FROM drivers d LEFT JOIN transporters t ON t.id = d.transporter_id WHERE d.id = :i', { replacements: { i: d.id }, type: 'SELECT' }).catch(() => []); country = (r[0] && (r[0].country || r[0].tcountry)) || null; }
  if (!country && req.apiUser) country = CR.userCountry(req.apiUser);
  return CR.currencyOfCountry(country) || CR.currencyOfCountry(CR.defaultCountry()) || 'XAF';
}
/** Expense currency: the driver's country currency + USD / EUR / CNY; defaults to the country currency, stored per expense. */
async function expenseCurrency(b, req, current) {
  const CR = require('../../support/CurrencyRule');
  let country = req.driver && req.driver.country; if (!country && req.driver) { const r = await sequelize.query('SELECT country FROM drivers WHERE id=:i', { replacements: { i: req.driver.id }, type: 'SELECT' }).catch(() => []); country = r[0] && r[0].country; }
  const allowed = CR.expenseCurrencies(country); const sent = b.currency == null || b.currency === '' ? null : String(b.currency).trim().toUpperCase();
  if (sent && !allowed.includes(sent)) throw E('currency', 'Expenses can be recorded in ' + allowed.join(', ') + '.');
  b.currency = sent || current || allowed[0]; return b.currency;
}
H.isCrossBorder = async (a) => { const s = a && a.shipment_id ? await Shipment.findByPk(a.shipment_id) : null; return !!(await bookingInfo(s)).cross_border; };
/** Delivery arrival must be at the delivery point: the app's position (or the latest ping) has to be within 500 m, unless the driver gives an override reason (stored on the record for Admin). */
H.deliveryProximity = async (b, a) => {
  try {
    if (require('../../services/FleetGeo').deliveryCheckSkipped()) return;
    if (b && String(b.override_reason || '').trim().length >= 3) return;   // the reason is recorded after the arrival is accepted (H.bookingNote in the route's `after`)
    const s = a && a.shipment_id ? await Shipment.findByPk(a.shipment_id) : null; const de = (await places(a, s)).delivery; if (!de || de.lat == null || de.lng == null) return;
    let pos = b && b.lat != null && b.lng != null ? { lat: Number(b.lat), lng: Number(b.lng) } : null;
    if (!pos) { const p = (await sequelize.query('SELECT lat, lng FROM trip_pings WHERE dispatch_id = :d AND is_mock = :f ORDER BY captured_at DESC LIMIT 1', { replacements: { d: a.id, f: false }, type: 'SELECT' }))[0]; if (p) pos = { lat: Number(p.lat), lng: Number(p.lng) }; }
    if (!pos || !Number.isFinite(pos.lat) || !Number.isFinite(pos.lng)) return;
    const R_ = 6371000; const rad = (x) => (x * Math.PI) / 180; const dLa = rad(de.lat - pos.lat); const dLo = rad(de.lng - pos.lng);
    const m = 2 * R_ * Math.asin(Math.sqrt(Math.sin(dLa / 2) ** 2 + Math.cos(rad(pos.lat)) * Math.cos(rad(de.lat)) * Math.sin(dLo / 2) ** 2));
    if (m > 500) throw new ApiError(409, `You are about ${(m / 1000).toFixed(1)} km from the delivery point. Arrive at the delivery address first.`, { distance_m: Math.round(m) }, 'NOT_AT_DELIVERY');
  } catch (e) { if (e instanceof ApiError) throw e; }
};
/** A booking-history line for a driver-side step (shown to Operations on the booking page). */
H.bookingNote = async (a, action, remarks) => {
  const s = a && a.shipment_id ? await Shipment.findByPk(a.shipment_id) : null; if (!s || !s.booking_id) return;
  await sequelize.query("INSERT INTO booking_status_history (booking_id, kind, from_status, to_status, action, remarks, user_name, user_role, created_at) VALUES (:b,'trip',NULL,NULL,:a,:r,'Driver app','driver',:n)", { replacements: { b: s.booking_id, a: action, r: remarks || null, n: new Date() } });
};
/** Acceptance is not a trip stage, so it is put on the booking timeline and told to the customer and transporter here. */
H.driverAccepted = async (req, a) => {
  const s = a.shipment_id ? await Shipment.findByPk(a.shipment_id) : null; if (!s || !s.booking_id) return;
  await H.bookingNote(a, 'Driver accepted the trip', req.driver.name ? `Driver: ${req.driver.name}` : null);
  const [o] = await sequelize.query('SELECT o.transporter_id, b.customer_id, b.number FROM booking_offers o JOIN bookings b ON b.id = o.booking_id WHERE o.booking_id = :b', { replacements: { b: s.booking_id }, type: 'SELECT' }); if (!o) return;
  const text = `The driver accepted the trip for booking ${o.number}.`;
  if (o.customer_id) await require('../../services/Notifier').notify(o.customer_id, 'trip_milestone', 'Driver accepted', text, { booking_id: s.booking_id, type: 'trip_milestone' });
  if (Number(o.transporter_id) > 0) await require('../../services/SmartAlert').notifyPartner(o.transporter_id, 'Driver accepted', text, { notification_type: 'trip_update', booking_id: s.booking_id });
};
/** Keeps the shipment and the booking history in step with a trip that is at the delivery point (also heals trips that arrived before this sync existed). */
H.syncDeliveryStage = async (a) => {
  try {
    const st = await stateOf(a); if (!['at_delivery', 'delivered'].includes(st)) return;
    const s = a.shipment_id ? await Shipment.findByPk(a.shipment_id) : null; if (!s) return;
    if (st === 'at_delivery' && ['In Transit', 'Dispatched', 'Arrived at Hub'].includes(s.status)) await s.update({ status: 'Out for Delivery' });
    if (s.booking_id && !(await sequelize.query("SELECT id FROM booking_status_history WHERE booking_id = :b AND action = 'Arrived at delivery' LIMIT 1", { replacements: { b: s.booking_id }, type: 'SELECT' }))[0]) await H.bookingNote(a, 'Arrived at delivery', 'The driver confirmed arrival at the delivery point.');
  } catch (e) { /* non-fatal */ }
};
H.arrivedAtDelivery = async (req, a, b) => {
  await H.syncDeliveryStage(a);
  if (b && String(b.override_reason || '').trim().length >= 3) await H.bookingNote(a, 'Delivery arrival override', `Driver confirmed arrival without being at the delivery point. Reason: ${String(b.override_reason).trim().slice(0, 300)}`);
};
H.unloadingRecorded = async (req, a, b) => { await H.syncDeliveryStage(a); await H.bookingNote(a, 'Unloading recorded', `Delivered quantity: ${b && b.delivered_quantity != null ? b.delivered_quantity : '-'}.`); };
H.stateLabel = stateLabel; H.link = link; H.expenseCurrency = expenseCurrency; H.places = places; H.create = create; H.lister = lister; H.single = single; H.master = master; H.pager = pager; H.driverOf = driverOf; H.asg = asg; H.stateOf = stateOf; H.M = M; H.files = files; H.kv = kv; H.licenceKv = licenceKv; H.inspectionDone = inspectionDone; H.submitRelease = submitRelease; H.releaseOf = releaseOf; H.add = add; H.out = out;
module.exports = H;
