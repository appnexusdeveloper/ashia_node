'use strict';
/**
 * Smart-alert booking workflow: admin approval -> circular radius match (haversine from the exact pickup point) -> recipients + push ->
 * transporter quotations -> admin pricing (customer price and payout independent) -> customer acceptance -> verified payment -> payout status.
 * Booking, payment, distribution, recipient, quotation and payout statuses are kept in separate columns. Raw SQL, portable across SQLite/PostgreSQL.
 */
const { sequelize } = require('../models');

const q = (sql, r, t) => sequelize.query(sql, { replacements: r || {}, type: 'SELECT', transaction: t || null });
const run = (sql, r, t) => sequelize.query(sql, { replacements: r || {}, transaction: t || null });
const one = async (sql, r, t) => (await q(sql, r, t))[0] || null;
const err = (status, message, errors) => Object.assign(new Error(message), { status, errors });
const num = (v) => (v === '' || v == null ? NaN : Number(v));
const r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const now = () => new Date();

const RADII = [30, 50, 70, 100];
const DEFAULTS = { arrival_radius_km: '1', offer_valid_hours: '72', radius_km: '90', quote_hours: '24', live_fresh_minutes: '120', allow_base_fallback: '1', payment_policy: 'FULL', advance_pct: '30', min_margin_pct: '0', 'pricing.override_threshold_pct': '10', 'pricing.volumetric_kg_per_m3': '167' };

// ── geometry
const toRad = (d) => (d * Math.PI) / 180;
/** Great-circle (haversine) distance in km between two lat/lng points. */
function distanceKm(lat1, lng1, lat2, lng2) {
  const dLat = toRad(lat2 - lat1); const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371.0088 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
const coordMsg = (la, lo) => (!Number.isFinite(la) || !Number.isFinite(lo) ? 'Latitude and longitude must be numbers.' : la === 0 && lo === 0 ? 'Coordinates 0,0 are not a real location (middle of the ocean). Move the pin to your actual position.' : 'Latitude must be -90 to 90 and longitude -180 to 180.');
const validCoord = (la, lo) => Number.isFinite(la) && Number.isFinite(lo) && Math.abs(la) <= 90 && Math.abs(lo) <= 180 && !(la === 0 && lo === 0);

// ── settings
async function settings() {
  const rows = await q('SELECT name, value FROM smart_alert_settings'); const o = { ...DEFAULTS };
  for (const r of rows) o[r.name] = r.value;
  return { radius_km: Number(o.radius_km), arrival_radius_km: Number(o.arrival_radius_km), quote_hours: Number(o.quote_hours), live_fresh_minutes: Number(o.live_fresh_minutes), allow_base_fallback: o.allow_base_fallback === '1' || o.allow_base_fallback === 'true',
    offer_valid_hours: Number(o.offer_valid_hours), payment_policy: o.payment_policy, advance_pct: Number(o.advance_pct), min_margin_pct: Number(o.min_margin_pct), override_threshold_pct: Number(o['pricing.override_threshold_pct']), volumetric_kg_per_m3: Number(o['pricing.volumetric_kg_per_m3']), radius_presets: RADII };
}
/** One audit row per changed setting (who, when, old and new). Best effort: never blocks a save (the table is created by migration 2027_02_14_000114). */
async function auditSetting(name, oldV, newV, ctx) {
  if (String(oldV ?? '') === String(newV ?? '')) return;
  try { const u = (ctx && ctx.user) || {}; await run('INSERT INTO smart_alert_settings_audit (name, old_value, new_value, user_id, user_name, ip, created_at, updated_at) VALUES (:n,:o,:v,:u,:un,:ip,:t,:t)', { n: name, o: oldV == null ? null : String(oldV), v: newV == null ? null : String(newV), u: u.id || null, un: u.name || u.email || null, ip: (ctx && ctx.ip) || null, t: now() }); } catch (e) { /* audit table not migrated yet */ }
}
const settingsAudit = (limit) => q('SELECT id, name, old_value, new_value, user_name, ip, created_at FROM smart_alert_settings_audit ORDER BY id DESC LIMIT :l', { l: Math.min(Number(limit) || 100, 500) }).catch(() => []);
async function saveSettings(b, ctx) {
  const e = {}; const put = {};
  if (b.radius_km !== undefined) { const v = num(b.radius_km); if (!(v > 0 && v <= 2000)) e.radius_km = 'Radius must be between 1 and 2000 km (30, 50, 70, 100 or custom).'; else put.radius_km = String(v); }
  if (b.arrival_radius_km !== undefined) { const v = num(b.arrival_radius_km); if (!(v >= 0 && v <= 100)) e.arrival_radius_km = 'Must be between 0 (off) and 100 km.'; else put.arrival_radius_km = String(v); }
  if (b.quote_hours !== undefined) { const v = num(b.quote_hours); if (!(v > 0 && v <= 720)) e.quote_hours = 'Deadline must be 1-720 hours.'; else put.quote_hours = String(v); }
  if (b.live_fresh_minutes !== undefined) { const v = num(b.live_fresh_minutes); if (!(v > 0)) e.live_fresh_minutes = 'Must be positive.'; else put.live_fresh_minutes = String(v); }
  if (b.allow_base_fallback !== undefined) put.allow_base_fallback = b.allow_base_fallback === true || b.allow_base_fallback === '1' || b.allow_base_fallback === 'true' ? '1' : '0';
  if (b.payment_policy !== undefined) { if (!['FULL', 'ADVANCE', 'PER_BOOKING'].includes(b.payment_policy)) e.payment_policy = 'Use FULL, ADVANCE or PER_BOOKING.'; else put.payment_policy = b.payment_policy; }
  if (b.offer_valid_hours !== undefined) { const v = num(b.offer_valid_hours); if (!(v > 0 && v <= 720)) e.offer_valid_hours = 'Must be 1-720 hours.'; else put.offer_valid_hours = String(v); }
  if (b.advance_pct !== undefined) { const v = num(b.advance_pct); if (!(v > 0 && v < 100)) e.advance_pct = 'Advance must be between 0 and 100 %.'; else put.advance_pct = String(v); }
  if (b.min_margin_pct !== undefined) { const v = num(b.min_margin_pct); if (!(v >= 0 && v <= 100)) e.min_margin_pct = 'Must be between 0 and 100 %.'; else put.min_margin_pct = String(v); }
  if (b.override_threshold_pct !== undefined) { const v = num(b.override_threshold_pct); if (!(v >= 0 && v <= 100)) e.override_threshold_pct = 'Must be between 0 and 100 %.'; else put['pricing.override_threshold_pct'] = String(v); }
  if (b.volumetric_kg_per_m3 !== undefined) { const v = num(b.volumetric_kg_per_m3); if (!(v > 0 && v <= 1000)) e.volumetric_kg_per_m3 = 'Must be between 1 and 1000 kg per m3.'; else put['pricing.volumetric_kg_per_m3'] = String(v); }
  if (Object.keys(e).length) throw err(422, 'Invalid settings.', e);
  for (const [name, value] of Object.entries(put)) {
    const ex = await one('SELECT id, value FROM smart_alert_settings WHERE name = :name', { name }); await auditSetting(name, ex ? ex.value : DEFAULTS[name], value, ctx);
    if (ex) await run('UPDATE smart_alert_settings SET value = :value, updated_at = :n WHERE id = :id', { value, n: now(), id: ex.id });
    else await run('INSERT INTO smart_alert_settings (name, value, created_at, updated_at) VALUES (:name,:value,:n,:n)', { name, value, n: now() });
  }
  return settings();
}

// ── booking helpers
async function bookingOf(id, t) { const b = await one('SELECT * FROM bookings WHERE id = :id AND deleted_at IS NULL', { id }, t); if (!b) throw err(404, 'Booking not found.'); return b; }
async function pickupPoint(bookingId, t) {
  const a = await one("SELECT latitude, longitude FROM booking_addresses WHERE booking_id = :id AND type = 'Pickup'", { id: bookingId }, t);
  const la = a ? num(a.latitude) : NaN; const lo = a ? num(a.longitude) : NaN;
  return validCoord(la, lo) ? { lat: la, lng: lo } : null;
}
const bookingStatus = async (id) => (await one('SELECT booking_status FROM booking_offers WHERE booking_id = :id', { id }) || {}).booking_status || null;

// ── matching
/** Resolve the location used for a transporter: fresh live position, else registered base if policy allows. Missing/invalid coordinates => null. */
function locationOf(tr, cfg) {
  const liveLa = num(tr.live_lat); const liveLo = num(tr.live_lng);
  const fresh = tr.live_updated_at && (Date.now() - new Date(tr.live_updated_at).getTime()) <= cfg.live_fresh_minutes * 60000;
  if (validCoord(liveLa, liveLo) && fresh) return { lat: liveLa, lng: liveLo, source: 'live', at: tr.live_updated_at };
  const bLa = num(tr.base_lat); const bLo = num(tr.base_lng);
  if (cfg.allow_base_fallback && validCoord(bLa, bLo)) return { lat: bLa, lng: bLo, source: 'base', at: tr.live_updated_at || null };
  if (cfg.allow_base_fallback && validCoord(liveLa, liveLo)) return { lat: liveLa, lng: liveLo, source: 'live', at: tr.live_updated_at || null };   // no base: the last saved position counts
  return null;
}
// ── vehicle fit (bidding): road-pricing classes ("Truck 14 ft") are not fleet types ("Rigid truck"), so both are mapped to a family and compared by family, then by capacity
const FAMILY_RANK = { light: 1, rigid: 2, heavy: 3 };
/** light (pickup / van / Tata Ace) | rigid (truck 14-19 ft, box, flatbed, tipper) | heavy (multi-axle, semi-trailer, articulated) | special (tanker, reefer) | null = cannot tell. */
function vehicleFamily(text) {
  const t = String(text || '').toLowerCase(); if (!t.trim()) return null;
  if (/tank|reefer|refriger|cold chain/.test(t)) return 'special';
  if (/semi|trailer|articulat|multi.?axle|prime mover|tractor|container carrier|heavy goods/.test(t)) return 'heavy';
  if (/pick.?up|\bvan\b|mini|tempo|\bace\b|light|lcv|3.?wheel/.test(t)) return 'light';
  if (/truck|lorry|rigid|tipper|dump|flat.?bed|\bbox\b|canter|container|goods/.test(t)) return 'rigid';
  return null;
}
/** Family of the REQUESTED type. Falls back to the road-pricing class capacity (rp_vehicle_classes) when the label gives no hint; null = no mapping, so only capacity is compared. */
async function requestedFamily(label, t) {
  const f = vehicleFamily(label); if (f) return f;
  try {
    const c = await one('SELECT capacity_kg FROM rp_vehicle_classes WHERE LOWER(name) = :n OR LOWER(code) = :n', { n: String(label).toLowerCase() }, t);
    const kg = c ? Number(c.capacity_kg) : 0; if (kg > 0) return kg <= 1500 ? 'light' : kg <= 10000 ? 'rigid' : 'heavy';
  } catch (e) { /* road pricing not installed */ }
  return null;
}
/** "5 t", "5000 kg", "10t" -> kg (0 when unknown). */
function capacityKg(v) {
  const x = Number(v.payload_kg) > 0 ? Number(v.payload_kg) : (Number(v.max_load_kg) > 0 ? Number(v.max_load_kg) : 0); if (x) return x;
  const m = /([\d.,]+)\s*(kg|kgs|t|ton|tons|tonne|tonnes)?/i.exec(String(v.capacity || '')); if (!m) return 0;
  const n = Number(m[1].replace(/,/g, '')); if (!(n > 0)) return 0; return /^(t|ton|tons|tonne|tonnes)$/i.test(m[2] || '') ? n * 1000 : (m[2] ? n : (n <= 100 ? n * 1000 : n));
}
const kgText = (n) => `${Math.round(n).toLocaleString('en-US')} kg`;
const VEHICLE_REASON_RANK = { no_vehicle: 0, vehicle_not_verified: 1, vehicle_unavailable: 2, vehicle_documents_expired: 3, vehicle_scheduled_elsewhere: 4, vehicle_capacity_too_small: 5, vehicle_type_mismatch: 6 };
/** Bidding: does the transporter have at least one verified, available vehicle with valid documents that fits the bid (type family + capacity)? Returns { code, detail } or null. When no vehicle fits, the reason is the one of the vehicle that came closest. */
/** `collect` (optional array): gather every vehicle that fits instead of stopping at the first. */
async function vehicleGateDetail(transporterId, req, t, collect) {
  const vs = await q("SELECT id, plate, type, category, vehicle_class, capacity, status, verification_status, payload_kg, max_load_kg, insurance_expiry, fitness_expiry, permit_expiry FROM vehicles WHERE transporter_id = :t AND deleted_at IS NULL", { t: transporterId }, t);
  const today = new Date(); today.setHours(0, 0, 0, 0); const expired = (d) => d && new Date(d).getTime() < today.getTime();
  const VC = require('./VehicleClasses'); const cls = req.booking_id ? await VC.ofBooking(req.booking_id, t) : null;   // item 130
  const classes = cls ? await VC.allClasses(t) : [];
  const wantFam = req.vehicle_type ? await requestedFamily(req.vehicle_type, t) : null; const want = req.vehicle_type ? String(req.vehicle_type).toLowerCase() : '';
  const mine = req.vehicle_id ? vs.filter((v) => String(v.id) === String(req.vehicle_id)) : vs;
  let best = { code: 'no_vehicle', detail: 'The transporter has no vehicle registered.' };
  const miss = (code, v, detail) => { if (VEHICLE_REASON_RANK[code] >= VEHICLE_REASON_RANK[best.code]) best = { code, detail: `${v.plate || 'Vehicle #' + v.id} (${v.type || 'type not set'}): ${detail}`.slice(0, 250) }; };
  for (const v of mine) {
    if (v.verification_status && v.verification_status !== 'Verified') { miss('vehicle_not_verified', v, `vehicle is ${String(v.verification_status).toLowerCase()}, not verified.`); continue; }
    if (v.status && !['Available', 'Active'].includes(v.status)) { miss('vehicle_unavailable', v, `vehicle is ${String(v.status).toLowerCase()}, not available.`); continue; }
    if (expired(v.insurance_expiry) || expired(v.fitness_expiry) || expired(v.permit_expiry)) { miss('vehicle_documents_expired', v, `${expired(v.insurance_expiry) ? 'insurance' : expired(v.fitness_expiry) ? 'fitness certificate' : 'permit'} has expired.`); continue; }
    if (req.pickup_date) {   // schedule compatibility: the vehicle must not already be committed to another trip on the same pickup day
      const day = String(new Date(req.pickup_date).toISOString()).slice(0, 10);
      const busy = (await q("SELECT b.pickup_date FROM booking_offers o JOIN bookings b ON b.id = o.booking_id WHERE o.vehicle_id = :v AND o.booking_id <> :b AND o.booking_status NOT IN ('DELIVERED','COMPLETED','CANCELLED')", { v: v.id, b: req.booking_id || 0 }, t)).some((x) => x.pickup_date && String(new Date(x.pickup_date).toISOString()).slice(0, 10) === day);
      if (busy) { miss('vehicle_scheduled_elsewhere', v, `already committed to another trip on ${day}.`); continue; }
    }
    const cap = capacityKg(v);
    if (req.min_capacity_kg > 0 && cap > 0 && cap < req.min_capacity_kg) { miss('vehicle_capacity_too_small', v, `capacity ${kgText(cap)} is below the ${kgText(req.min_capacity_kg)} required.`); continue; }
    if (cls) {
      if (!VC.fits(v, cls, classes)) { miss('vehicle_capacity_too_small', v, `smaller than the requested ${cls.name}, or its capacity is not recorded.`); continue; }
    } else if (req.vehicle_type) {
      const have = `${v.type || ''} ${v.category || ''}`.toLowerCase();
      const literal = have.trim() && (have.includes(want) || want.includes(String(v.type || '').toLowerCase()) && String(v.type || '').trim());
      if (!literal && wantFam) {   // no literal match: compare families. An unmapped fleet type (vf = null) is judged on capacity alone, which already passed above.
        const vf = vehicleFamily(v.type) || vehicleFamily(v.category);
        const fits = vf && vf !== 'special' && wantFam !== 'special' && FAMILY_RANK[vf] >= FAMILY_RANK[wantFam] && FAMILY_RANK[vf] <= FAMILY_RANK[wantFam] + 1;
        if (vf && !fits) { miss('vehicle_type_mismatch', v, `${v.type || v.category} (${vf}) does not fit the requested ${req.vehicle_type} (${wantFam}).`); continue; }
      }
    }
    if (!collect) return null;
    collect.push(v);
  }
  if (collect && collect.length) return null;
  return best;
}
/** The transporter's vehicles that may serve this booking; null when the customer picked no class. */
async function eligibleVehicles(transporterId, bookingId) {
  const cls = await require('./VehicleClasses').ofBooking(bookingId);
  if (!cls) return null;
  const list = []; const b = await bookingOf(bookingId);
  await vehicleGateDetail(transporterId, { booking_id: bookingId, pickup_date: b.pickup_date || null, min_capacity_kg: 0 }, undefined, list);
  return list.map((v) => ({ id: Number(v.id), plate: v.plate, type: v.type, capacity: v.capacity }));
}
async function vehicleGate(transporterId, req, t) { const g = await vehicleGateDetail(transporterId, req, t); return g ? g.code : null; }
/** Human text for every exclusion code (shown on the admin bid card). */
const EXCLUSION_LABELS = { inactive: 'Transporter is not active', not_approved: 'Transporter KYC is not approved', opted_out: 'Transporter switched booking alerts off', no_valid_location: 'No valid live or base location', outside_radius: 'Outside the bid radius', no_vehicle: 'No vehicle registered', vehicle_not_verified: 'Vehicle documents not verified', vehicle_unavailable: 'Vehicle not available', vehicle_documents_expired: 'Vehicle documents expired', vehicle_scheduled_elsewhere: 'Vehicle busy on the pickup date', vehicle_capacity_too_small: 'Vehicle capacity too small', vehicle_type_mismatch: 'Vehicle type does not fit' };
const EXCLUSION_GROUP = { inactive: 'documents', not_approved: 'documents', opted_out: 'location', no_valid_location: 'location', outside_radius: 'location', no_vehicle: 'type', vehicle_not_verified: 'documents', vehicle_unavailable: 'schedule', vehicle_documents_expired: 'documents', vehicle_scheduled_elsewhere: 'schedule', vehicle_capacity_too_small: 'capacity', vehicle_type_mismatch: 'type' };
/** Who is alerted: every active, KYC-approved transporter (that has not switched alerts off) whose saved location is within the radius of the pickup, in any direction.
 *  Vehicles are deliberately not looked at here: they are checked when the transporter quotes or assigns (assertVehicleSuitable). Distance is filled for everyone with a location, so Admin can see why a nearby one was left out. */
async function evaluate(point, radiusKm, cfg, t, bookingId) {
  const onTrip = bookingId ? await require('./SharedTrips').alertMatches(bookingId) : {};   // shared booking: planned trips with room nearby
  const trs = await q('SELECT * FROM transporters WHERE deleted_at IS NULL', {}, t); const out = [];
  for (const tr of trs) {
    const row = { transporter_id: tr.id, name: tr.name, distance_km: null, location_source: null, location_updated_at: null, eligible: false, exclusion_reason: null, exclusion_detail: null };
    const loc = locationOf(tr, cfg);
    if (loc) { row.location_source = loc.source; row.location_updated_at = loc.at; row.distance_km = Math.round(distanceKm(point.lat, point.lng, loc.lat, loc.lng) * 1000) / 1000; }
    if (tr.status !== 'Active') row.exclusion_reason = 'inactive';
    else if (tr.kyc_status && tr.kyc_status !== 'Approved') row.exclusion_reason = 'not_approved';
    else if (tr.alerts_opt_out === true || tr.alerts_opt_out === 1 || tr.alerts_opt_out === '1') row.exclusion_reason = 'opted_out';
    else if (onTrip[tr.id]) row.eligible = true;
    else if (!loc) row.exclusion_reason = 'no_valid_location';
    else if (row.distance_km <= radiusKm) row.eligible = true;
    else { row.exclusion_reason = 'outside_radius'; row.exclusion_detail = `${Math.round(row.distance_km * 10) / 10} km from the pickup, radius is ${radiusKm} km.`; }
    if (!row.eligible && !row.exclusion_detail) row.exclusion_detail = EXCLUSION_LABELS[row.exclusion_reason] || null;
    out.push(row);
  }
  return out.sort((a, b) => (a.distance_km ?? 1e9) - (b.distance_km ?? 1e9));
}
/** Refuses a quotation (409) or a chosen vehicle (422) with the reason, when no vehicle / that vehicle can do this booking: class, size, documents, verification, other trips. */
async function assertVehicleSuitable(transporterId, bookingId, vehicleId) {
  const B = require('./Bidding'); const bk = await bookingOf(bookingId); const bid = await B.latestBid(bookingId);
  const req = bid ? B.vehicleReq(bid, bk) : { booking_id: bookingId, pickup_date: bk.pickup_date || null, min_capacity_kg: 0 };
  const why = await vehicleGateDetail(transporterId, { ...req, vehicle_id: vehicleId || null });
  if (!why) return;
  if (await require('./SharedTrips').hasRoom(transporterId, bookingId, vehicleId)) return;   // already planned on a shared trip that has room
  const message = vehicleId && why.code === 'no_vehicle' ? 'That vehicle is not one of yours.' : why.detail;
  throw Object.assign(err(vehicleId ? 422 : 409, message, { vehicle_id: message }), { code: why.code.toUpperCase() });
}
async function preview(bookingId, radius) {
  await bookingOf(bookingId); const cfg = await settings(); const point = await pickupPoint(bookingId);
  if (!point) throw err(422, 'The booking has no valid pickup coordinates.', { pickup: 'Pickup latitude/longitude required.' });
  const rad = radius ? Number(radius) : cfg.radius_km; const rows = await evaluate(point, rad, cfg, null, bookingId);
  return { booking_id: Number(bookingId), pickup: point, radius_km: rad, eligible: rows.filter((r) => r.eligible), excluded: rows.filter((r) => !r.eligible) };
}

// ── distribution
const CHANNEL = { channel_id: 'ashia_booking_alerts', sound: 'booking_alert' };
/** Push a smart-alert event to one transporter (data.notification_type + booking_id). Best effort. */
const pushPartner = (transporterId, title, body, data) => require('./Push').sendToPartner(transporterId, title, body, Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v == null ? '' : String(v)])), CHANNEL).catch(() => []);
/** 176: in-app notification (partner_records) plus a push for one transporter about a booking event. Best effort. */
const notifyPartner = async (transporterId, title, body, data) => {
  try { await run("INSERT INTO partner_records (transporter_id, scope, ref_id, kind, status, ref, data, created_at, updated_at) VALUES (:t,'booking_update',:b,'notification','unread',:ref,:d,:n,:n)",
    { t: transporterId, b: data.booking_id, ref: `${data.notification_type}-${data.booking_id}-${Date.now()}`, d: JSON.stringify({ title, body, type: data.notification_type, booking_id: data.booking_id, entity: 'booking', entity_id: data.booking_id, scope: 'booking_update', ref_id: data.booking_id }), n: now() }); } catch (e) { /* best effort */ }
  return pushPartner(transporterId, title, body, { ...data, type: data.notification_type, entity: 'booking', entity_id: data.booking_id, scope: 'booking_update', ref_id: data.booking_id });
};
const notifyRecipients = async (distId, booking, point, title, body) => {
  const recips = await q("SELECT r.id, r.transporter_id, r.distance_km FROM booking_distribution_recipients r WHERE r.distribution_id = :d AND r.eligible AND r.status IN ('CREATED','QUEUED')".replace('AND r.eligible', 'AND r.eligible = :yes'), { d: distId, yes: true });
  let sent = 0;
  for (const r of recips) {
    await run("UPDATE booking_distribution_recipients SET status = 'QUEUED', updated_at = :n WHERE id = :id", { n: now(), id: r.id });
    try {
      await run("INSERT INTO partner_records (transporter_id, scope, ref_id, kind, status, ref, data, created_at, updated_at) VALUES (:t,'booking_alert',:b,'notification','unread',:ref,:d,:n,:n)",
        { t: r.transporter_id, b: booking.id, ref: `alert-${distId}-${r.id}`, d: JSON.stringify({ title, body, type: 'new_booking_alert', booking_id: booking.id, notification_id: r.id, pickup_city: booking.origin, destination_city: booking.destination, goods_type: booking.service, pickup_date: booking.pickup_date, distance_from_pickup: r.distance_km, notification_type: 'NEW_BOOKING' }), n: now() });
      await run("UPDATE booking_distribution_recipients SET status = 'SENT', sent_at = :n, updated_at = :n WHERE id = :id", { n: now(), id: r.id }); sent++;
      pushPartner(r.transporter_id, title, body, { notification_type: 'new_booking_available', booking_id: booking.id, notification_id: r.id, pickup_city: booking.origin, destination_city: booking.destination, goods_type: booking.service, pickup_date: booking.pickup_date, distance_km: r.distance_km });
    } catch (e) { await run("UPDATE booking_distribution_recipients SET status = 'FAILED', updated_at = :n WHERE id = :id", { n: now(), id: r.id }); }
  }
  return sent;
};
/** booking_distribution_recipients.exclusion_detail comes from migration 000147; without it the code-only reason is still stored. */
let _detailCol = null;
async function hasDetailCol() {
  if (_detailCol === true) return true;
  try { await q('SELECT exclusion_detail FROM booking_distribution_recipients WHERE 1 = 0'); _detailCol = true; } catch (e) { _detailCol = false; }
  return _detailCol;
}
/** Would a distribution at this radius alert anyone? Read-only. */
async function hasEligible(bookingId, radius) {
  const point = await pickupPoint(bookingId); if (!point) return false;
  const cfg = await settings();
  return (await evaluate(point, radius, cfg, null, bookingId)).some((r) => r.eligible);
}
/** Create a distribution (idempotent per booking unless `redistribute`). Runs after the approval has committed. */
async function distribute(bookingId, opts, ctx) {
  opts = opts || {}; const b = await bookingOf(bookingId); const cfg = await settings(); const point = await pickupPoint(bookingId);
  const existing = await one('SELECT * FROM booking_distributions WHERE booking_id = :id ORDER BY seq DESC LIMIT 1', { id: bookingId });
  if (existing && !opts.redistribute) return { distribution: existing, duplicate: true };
  if (!point) throw err(422, 'The booking has no valid pickup coordinates.', { pickup: 'Pickup latitude/longitude required.' });
  const radius = opts.radius_km ? Number(opts.radius_km) : cfg.radius_km; if (!(radius > 0)) throw err(422, 'Invalid radius.');
  const hours = opts.quote_hours ? Number(opts.quote_hours) : cfg.quote_hours; const deadline = new Date(Date.now() + hours * 3600000);
  const rows = await evaluate(point, radius, cfg, null, bookingId); const eligible = rows.filter((r) => r.eligible);
  const seq = existing ? Number(existing.seq) + 1 : 1;
  const prior = {}; if (existing) for (const x of await q('SELECT transporter_id, status FROM booking_distribution_recipients WHERE booking_id = :b AND eligible = :y', { b: bookingId, y: true })) { if (!prior[x.transporter_id] || x.status === 'QUOTED') prior[x.transporter_id] = x.status; }
  const dist = await sequelize.transaction(async (t) => {
    await run('INSERT INTO booking_distributions (booking_id, seq, radius_km, pickup_lat, pickup_lng, status, matched_count, quote_deadline, trigger_type, note, created_by, started_at, created_at, updated_at) VALUES (:b,:s,:r,:la,:lo,:st,:m,:dl,:tr,:no,:u,:n,:n,:n)',
      { b: bookingId, s: seq, r: radius, la: point.lat, lo: point.lng, st: 'MATCHING', m: eligible.length, dl: deadline, tr: opts.bid_id ? 'bid' : opts.redistribute ? 'redistribute' : 'approval', no: opts.note ? String(opts.note).slice(0, 255) : null, u: ctx && ctx.user ? ctx.user.id : null, n: now() }, t);
    const d = await one('SELECT * FROM booking_distributions WHERE booking_id = :b AND seq = :s', { b: bookingId, s: seq }, t);
    if (opts.bid_id) await run('UPDATE booking_distributions SET bid_id = :x WHERE id = :id', { x: opts.bid_id, id: d.id }, t);
    const withDetail = await hasDetailCol();
    for (const r of rows) {
      await run(`INSERT INTO booking_distribution_recipients (distribution_id, booking_id, transporter_id, distance_km, location_source, location_updated_at, eligible, exclusion_reason,${withDetail ? ' exclusion_detail,' : ''} status, created_at, updated_at) VALUES (:d,:b,:tr,:km,:src,:at,:el,:why,${withDetail ? ':wd,' : ''}:st,:n,:n)`,
        { d: d.id, b: bookingId, tr: r.transporter_id, km: r.distance_km, src: r.location_source, at: r.location_updated_at, el: r.eligible, why: r.exclusion_reason, wd: r.exclusion_detail ? String(r.exclusion_detail).slice(0, 255) : null, st: r.eligible ? (prior[r.transporter_id] && prior[r.transporter_id] !== 'CANCELLED' && prior[r.transporter_id] !== 'EXPIRED' ? prior[r.transporter_id] : 'CREATED') : 'CANCELLED', n: now() }, t);
    }
    return d;
  });
  if (!eligible.length) {
    await run("UPDATE booking_distributions SET status = 'COMPLETED', completed_at = :n, note = COALESCE(note, 'No transporter inside the radius - expand radius or add transporters manually.') WHERE id = :id", { n: now(), id: dist.id });
    notifyAdmins('No transporter in radius', `No eligible transporter within ${radius} km of the pickup. Expand the radius or add transporters manually.`, bookingId);
    return { distribution: await one('SELECT * FROM booking_distributions WHERE id = :id', { id: dist.id }), zero_matches: true, eligible: 0, excluded: rows.filter((r) => !r.eligible) };
  }
  const sent = await notifyRecipients(dist.id, b, point, opts.bid_id ? 'New transport bid' : 'New goods booking available', opts.bid_id ? `New bid: ${b.origin} to ${b.destination}${b.pickup_date ? ', pickup ' + String(b.pickup_date).slice(0, 10) : ''}. Open the app to review it and submit your quotation before the deadline.` : `A booking from ${b.origin} to ${b.destination} is available near your operating location. Open the app to review and submit a quotation.`);
  const status = sent === eligible.length ? 'COMPLETED' : sent ? 'PARTIALLY_FAILED' : 'PARTIALLY_FAILED';
  await run('UPDATE booking_distributions SET status = :s, notified_count = :c, completed_at = :n, updated_at = :n WHERE id = :id', { s: status, c: sent, n: now(), id: dist.id });
  if (!(await one('SELECT id FROM booking_offers WHERE booking_id = :b', { b: bookingId }))) await run("INSERT INTO booking_offers (booking_id, transporter_id, customer_price, transporter_payout, margin_amount, margin_pct, booking_status, customer_status, created_at, updated_at) VALUES (:b,0,0,0,0,0,'WAITING_FOR_QUOTATIONS','NONE',:n,:n)", { b: bookingId, n: now() });
  await run("UPDATE booking_offers SET booking_status = 'WAITING_FOR_QUOTATIONS' WHERE booking_id = :b AND customer_status = 'NONE'", { b: bookingId });
  return { distribution: await one('SELECT * FROM booking_distributions WHERE id = :id', { id: dist.id }), eligible: eligible.length, notified: sent, excluded: rows.filter((r) => !r.eligible) };
}
async function distributionOf(bookingId) {
  await bookingOf(bookingId);
  const dists = await q('SELECT * FROM booking_distributions WHERE booking_id = :id ORDER BY seq DESC', { id: bookingId });
  const recipients = dists[0] ? await q('SELECT r.*, t.name transporter_name FROM booking_distribution_recipients r LEFT JOIN transporters t ON t.id = r.transporter_id WHERE r.distribution_id = :d ORDER BY r.eligible DESC, r.distance_km', { d: dists[0].id }) : [];
  return { distributions: dists, recipients };
}

// ── transporter side
async function locationState(transporterId) {
  const t = await one('SELECT base_lat, base_lng, live_lat, live_lng, live_updated_at, alerts_opt_out FROM transporters WHERE id = :id', { id: transporterId }); const cfg = await settings();
  const has = (a, b) => validCoord(num(a), num(b));
  return { live: has(t.live_lat, t.live_lng) ? { latitude: Number(t.live_lat), longitude: Number(t.live_lng), updated_at: t.live_updated_at, source: 'live' } : null, base: has(t.base_lat, t.base_lng) ? { latitude: Number(t.base_lat), longitude: Number(t.base_lng) } : null, opt_out: t.alerts_opt_out === true || t.alerts_opt_out === 1 || t.alerts_opt_out === '1', radius_km: cfg.radius_km };
}
async function updateLocation(transporterId, b) {
  const la = num(b.latitude); const lo = num(b.longitude); if (!validCoord(la, lo)) throw err(422, coordMsg(la, lo), { latitude: coordMsg(la, lo) });
  await run('UPDATE transporters SET live_lat = :la, live_lng = :lo, live_updated_at = :n, updated_at = :n WHERE id = :id', { la, lo, n: now(), id: transporterId });
  return locationState(transporterId);
}
async function setBaseLocation(transporterId, b) {
  const la = num(b.latitude); const lo = num(b.longitude); if (!validCoord(la, lo)) throw err(422, coordMsg(la, lo), { latitude: coordMsg(la, lo) });
  await run('UPDATE transporters SET base_lat = :la, base_lng = :lo, updated_at = :n WHERE id = :id', { la, lo, n: now(), id: transporterId }); return locationState(transporterId);
}
async function setOptOut(transporterId, optOut) { await run('UPDATE transporters SET alerts_opt_out = :o WHERE id = :id', { o: optOut === true || optOut === 1 || optOut === '1' || optOut === 'true', id: transporterId }); return locationState(transporterId); }
/** 116: another transporter holds this booking (only for a transporter whose own invitation was not cancelled or expired). */
const takenByOther = (offer, transporterId, recipientStatus) => !!(offer && Number(offer.transporter_id) > 0 && Number(offer.transporter_id) !== Number(transporterId) && !['CANCELLED', 'EXPIRED'].includes(recipientStatus));
/** 116: what a not-chosen transporter must no longer receive: street addresses, map points, free-text notes, access details and photos. */
const HIDDEN_WHEN_TAKEN = ['pickup_address', 'delivery_address', 'destination_address', 'pickup_point', 'delivery_point', 'special_instructions', 'description', 'access_details', 'photos'];
const hideTaken = (x) => { for (const k of HIDDEN_WHEN_TAKEN) if (k in x) x[k] = k === 'photos' ? [] : null; return x; };
/** Cargo and route facts a transporter needs to quote (no customer price): shared by the alert list and the booking detail. */
async function cargoFacts(bookingId, b) {
  const cg = await one('SELECT * FROM booking_cargo_details WHERE booking_id = :b', { b: bookingId }) || {};
  const tr = await one('SELECT vehicle_type, loading_equipment, unloading_equipment FROM booking_transport_requirements WHERE booking_id = :b', { b: bookingId }) || {};
  const pa = await one("SELECT address, city, latitude, longitude, scheduled_time FROM booking_addresses WHERE booking_id = :b AND type = 'Pickup'", { b: bookingId }) || {};
  const da = await one("SELECT address, city, latitude, longitude FROM booking_addresses WHERE booking_id = :b AND type = 'Delivery'", { b: bookingId }) || {};
  const svc = await q('SELECT code, name FROM booking_services WHERE booking_id = :b', { b: bookingId }).catch(() => []);
  const load = await require('./Household').view(bookingId);
  const share = await one('SELECT sharing_mode, date_flex_days, load_volume_m3 FROM bookings WHERE id = :b', { b: bookingId }) || {};
  const pt = (x) => (x && x.latitude != null && x.longitude != null ? { lat: Number(x.latitude), lng: Number(x.longitude) } : null);
  return { ...load, load_type: share.sharing_mode === 'shared' ? 'shared' : 'full', date_flex_days: share.sharing_mode === 'shared' ? Number(share.date_flex_days || 0) : null, shared_volume_m3: share.load_volume_m3 == null ? null : Number(share.load_volume_m3), cargo_description: cg.description || (b && b.cargo_description) || null, category: cg.category || null, weight: cg.weight != null && Number(cg.weight) > 0 ? Number(cg.weight) : (b && Number(b.weight_kg) > 0 ? Number(b.weight_kg) : null), packages: cg.packages == null ? null : Number(cg.packages), volume: cg.volume == null ? null : Number(cg.volume), fragile: !!cg.fragile, hazardous: !!cg.hazardous,
    pickup_address: pa.address || (b && b.pickup_address) || null, delivery_address: da.address || (b && b.delivery_address) || null, pickup_point: pt(pa), delivery_point: pt(da), pickup_time_slot: pa.scheduled_time || null,
    loading: tr.loading_equipment || cg.loading_requirements || null, unloading: tr.unloading_equipment || cg.unloading_requirements || null, vehicle_hint: tr.vehicle_type || null, services: svc.map((x) => ({ code: x.code, name: x.name })) };
}
/** The ONE trip distance for a booking: the priced route distance (from the price snapshot), shown the same on the customer review, the transporter alert and the route screen. null when not priced. */
async function routeKm(bookingId) {
  try { const x = await one("SELECT output FROM road_price_snapshots WHERE booking_id = :b AND price_on_request = :f ORDER BY id DESC", { b: bookingId, f: false }); if (!x) return null; const o = typeof x.output === 'string' ? JSON.parse(x.output) : x.output; const km = Number(o && o.route && o.route.distance_km); return km > 0 ? Math.round(km) : null; } catch (e) { return null; }
}
const deadlineText = (v) => (v ? new Date(v).toUTCString().replace(' GMT', ' UTC') : null);
async function availableFor(transporterId, query) {
  const st = query && query.status ? String(query.status).toUpperCase() : null;
  const rows = await q("SELECT r.id notification_id, r.booking_id, b.number booking_number, r.distance_km, r.status, d.quote_deadline, b.origin pickup_city, b.destination destination_city, b.service goods_type, b.pickup_date, b.currency booking_currency, b.move_type service_type, d.bid_id, (SELECT amount FROM smart_quotations sq WHERE sq.booking_id = r.booking_id AND sq.transporter_id = r.transporter_id) my_quotation_amount FROM booking_distribution_recipients r JOIN booking_distributions d ON d.id = r.distribution_id AND d.seq = (SELECT MAX(seq) FROM booking_distributions WHERE booking_id = r.booking_id) JOIN bookings b ON b.id = r.booking_id WHERE r.transporter_id = :t AND r.eligible = :yes AND r.status <> 'CANCELLED' ORDER BY r.id DESC", { t: transporterId, yes: true });
  // 176: once ASHIA has chosen, the list must say so: SELECTED / CONFIRMED / ... for the winner (with its own payout, never the customer price), CLOSED for the others
  const offers = await offersByBooking(rows.map((x) => x.booking_id)); const mine = {};
  for (const x of rows) { const o = offers[x.booking_id]; if (o && o.transporter_id && String(o.transporter_id) === String(transporterId)) { const po = await one('SELECT transporter_payout, currency, accepted_at, updated_at, partner_confirmed_at FROM booking_offers WHERE booking_id = :b', { b: x.booking_id }); mine[x.booking_id] = { o, po }; } }
  const shown = rows.filter((x) => !['NOT_SELECTED', 'TAKEN'].includes(x.status) || (x.status === 'NOT_SELECTED' && x.bid_id != null) || takenByOther(offers[x.booking_id], transporterId, x.status));
  const out = await Promise.all(shown.map(async ({ bid_id: bidId, ...x }) => {
    const o = offers[x.booking_id]; const m = mine[x.booking_id]; let status = x.status; let awarded = false;
    const taken = takenByOther(o, transporterId, x.status);
    if (m) { awarded = true; status = ['WAITING_FOR_CUSTOMER_ACCEPTANCE', 'WAITING_FOR_PAYMENT', 'TRANSPORTER_ASSIGNED'].includes(o.booking_status) ? 'SELECTED' : o.booking_status; }
    else if (taken) status = 'NOT_SELECTED';
    else status = await require('./Bidding').alertStatus(transporterId, x.booking_id, status);   // bid flow: WITHDRAWN / BID_CLOSED
    const row = { ...x, status, needs_confirmation: !!m && o.booking_status === 'WAITING_FOR_PAYMENT' && !m.po.partner_confirmed_at, confirmed_at: m ? (m.po.partner_confirmed_at || null) : null, taken_by_other: taken, awarded, booking_status: m ? o.booking_status : null, payment_status: m ? o.payment_status : null, my_payout: m ? (Number(m.po.transporter_payout) > 0 ? Number(m.po.transporter_payout) : (x.my_quotation_amount == null ? null : Number(x.my_quotation_amount))) : null, currency: m ? (m.po.currency || x.booking_currency || null) : (x.booking_currency || null), awarded_at: m ? (m.po.accepted_at || m.po.updated_at || null) : null, my_quotation_amount: x.my_quotation_amount == null ? null : Number(x.my_quotation_amount),
      distance_km: x.distance_km == null ? null : Math.round(Number(x.distance_km) * 100) / 100, distance_from_you_km: x.distance_km == null ? null : Math.round(Number(x.distance_km) * 10) / 10, route_distance_km: await routeKm(x.booking_id), quote_deadline_text: deadlineText(x.quote_deadline), ...(await cargoFacts(x.booking_id)) };
    return taken ? hideTaken(row) : row;
  }));
  // a booking that already has a dispatch offer for this transporter is a Job (DJ-n), not a marketplace alert any more
  const dj = new Set((await q("SELECT booking_id FROM dispatch_jobs WHERE transporter_id = :t AND acceptance_status IS NOT NULL AND booking_id IS NOT NULL", { t: transporterId }).catch(() => [])).map((x) => String(x.booking_id)));
  return out.filter((x) => !(x.awarded && !x.needs_confirmation && dj.has(String(x.booking_id)))).filter((x) => !st || x.status === st || (st === 'AWARDED' && x.awarded));
}
/** One summary for the transporter app's Home and Loads counters: smart-alert bookings by stage, plus the job list with the agreed payout in the booking's currency (never the customer price). */
async function partnerSummary(transporterId) {
  const rows = await availableFor(transporterId, {});
  const bucket = (x) => (x.awarded ? (['DELIVERED', 'COMPLETED'].includes(x.booking_status) ? 'completed' : ['PICKED_UP', 'IN_TRANSIT', 'VEHICLE_ASSIGNED', 'DRIVER_ASSIGNED'].includes(x.booking_status) ? 'in_progress' : (['CONFIRMED', 'TRANSPORTER_ASSIGNED'].includes(x.booking_status) ? 'pending' : 'selected')) : (x.status === 'QUOTED' ? 'applied' : (x.taken_by_other || ['EXPIRED', 'CLOSED', 'CANCELLED'].includes(x.status) ? 'closed' : 'available')));
  const counts = { available: 0, applied: 0, selected: 0, pending: 0, in_progress: 0, completed: 0, closed: 0 }; const jobs = [];
  for (const x of rows) { const b = bucket(x); counts[b]++; if (x.awarded) jobs.push({ booking_id: x.booking_id, booking_number: x.booking_number || null, cargo_description: x.cargo_description || null, delivery_address: x.delivery_address || null, pickup_address: x.pickup_address || null, stage: b, status: x.booking_status, payment_status: x.payment_status, pickup_city: x.pickup_city, destination_city: x.destination_city, pickup_date: x.pickup_date, agreed_payout: x.my_payout, currency: x.currency, awarded_at: x.awarded_at }); }
  // pending = awarded but not yet moving (selected + confirmed); active = in progress. Same split the transporter app uses on Home and My Jobs.
  return { counts: { ...counts, awarded: counts.selected + counts.pending + counts.in_progress + counts.completed, pending_jobs: counts.selected + counts.pending, active_jobs: counts.in_progress }, jobs };
}
const unreadOf = (rows) => rows.filter((x) => !x.taken_by_other && !['VIEWED', 'QUOTED'].includes(x.status)).length;
/** One booking's details for an alerted transporter. Never exposes customer price, margin or other transporters' quotations. */
async function bookingForTransporter(transporterId, bookingId) {
  const r = await one('SELECT r.*, d.quote_deadline FROM booking_distribution_recipients r JOIN booking_distributions d ON d.id = r.distribution_id WHERE r.booking_id = :b AND r.transporter_id = :t AND r.eligible = :y ORDER BY r.id DESC LIMIT 1', { b: bookingId, t: transporterId, y: true });
  const o = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: bookingId });
  if (!r && !(o && String(o.transporter_id) === String(transporterId))) throw err(404, 'Booking not found.');
  const taken = !!r && takenByOther(o, transporterId, r.status);
  if (!taken && !(o && String(o.transporter_id) === String(transporterId)) && o && Number(o.transporter_id) > 0) throw err(404, 'Booking not found.');   // invitation cancelled or expired, and someone else holds it
  const b = await bookingOf(bookingId); const pa = await one("SELECT address, city, instructions FROM booking_addresses WHERE booking_id = :b AND type = 'Pickup'", { b: bookingId }) || {}; const da = await one("SELECT address, city FROM booking_addresses WHERE booking_id = :b AND type = 'Delivery'", { b: bookingId }) || {};
  const mq = await one('SELECT * FROM smart_quotations WHERE booking_id = :b AND transporter_id = :t', { b: bookingId, t: transporterId });
  let dv = null;   // delivery / proof-of-delivery state for the awarded transporter
  if (o && String(o.transporter_id) === String(transporterId) && ['DELIVERED', 'COMPLETED'].includes(o.booking_status)) {
    const sh = await one('SELECT id, delivered_at FROM shipments WHERE booking_id = :b ORDER BY id DESC LIMIT 1', { b: bookingId }).catch(() => null);
    const pod = sh ? await one("SELECT r.id FROM driver_records r JOIN dispatches d ON d.id = r.dispatch_id WHERE d.shipment_id = :s AND r.kind = 'pod' LIMIT 1", { s: sh.id }).catch(() => null) : null;
    dv = { delivered_at: sh && sh.delivered_at, pod_state: pod ? (o.payout_status === 'ELIGIBLE' || o.payout_status === 'PAID' ? 'validated' : 'submitted') : 'pending', pod_text: pod ? (o.payout_status === 'ELIGIBLE' || o.payout_status === 'PAID' ? 'POD validated' : o.booking_status === 'COMPLETED' ? 'POD received. Earnings are released 48 hours after delivery if the customer raises no complaint.' : 'POD submitted, awaiting Operations validation') : 'Proof of delivery not submitted yet' };
  }
  const cg = await one('SELECT * FROM booking_cargo_details WHERE booking_id = :b', { b: bookingId }) || {};
  const tr = await one('SELECT vehicle_type, loading_equipment, unloading_equipment FROM booking_transport_requirements WHERE booking_id = :b', { b: bookingId }) || {};
  const pf = await one("SELECT latitude, longitude, scheduled_time FROM booking_addresses WHERE booking_id = :b AND type = 'Pickup'", { b: bookingId }) || {};
  const df = await one("SELECT latitude, longitude FROM booking_addresses WHERE booking_id = :b AND type = 'Delivery'", { b: bookingId }) || {};
  const svc = await q('SELECT code, name FROM booking_services WHERE booking_id = :b', { b: bookingId }).catch(() => []);
  const pt = (a) => (a && a.latitude != null && a.longitude != null ? { lat: Number(a.latitude), lng: Number(a.longitude) } : null);
  const mine = o && String(o.transporter_id) === String(transporterId);
  const veh = mine && o.vehicle_id ? await one('SELECT id, plate, type FROM vehicles WHERE id = :i', { i: o.vehicle_id }) : null; const drv = mine && o.driver_id ? await one('SELECT id, name, phone FROM drivers WHERE id = :i', { i: o.driver_id }) : null;
  // the awarded transporter reads the trip's own stage (as My Jobs does); the request's "ACCEPTED" stays in request_status
  const TC = require('./TripControl'); const trip = mine ? await TC.summary(bookingId) : null; const moving = trip && TC.KEY.indexOf(trip.stage) >= TC.KEY.indexOf('assigned');
  const view = { booking_id: Number(bookingId), notification_id: r ? r.id : null, pickup_address: pa.address || b.pickup_address || null, pickup_city: pa.city || b.origin, destination_address: da.address || b.delivery_address || null, delivery_address: da.address || b.delivery_address || null, delivery_city: da.city || b.destination, destination_city: da.city || b.destination, goods_type: b.service, ...(await require('./Household').view(bookingId)), service_type: b.move_type || null, weight: Number(b.weight_kg) > 0 ? Number(b.weight_kg) : null, pickup_date: b.pickup_date, special_instructions: pa.instructions || null,
    distance_km: r && r.distance_km != null ? Math.round(Number(r.distance_km) * 100) / 100 : null, distance_from_you_km: r && r.distance_km != null ? Math.round(Number(r.distance_km) * 10) / 10 : null, route_distance_km: await routeKm(bookingId), quote_deadline: r ? r.quote_deadline : null, quote_deadline_text: r && r.quote_deadline ? new Date(r.quote_deadline).toUTCString().replace(' GMT', ' UTC') : null,
    cargo_description: cg.description || null, category: cg.category || null, packages: cg.packages == null ? null : Number(cg.packages), volume: cg.volume == null ? (b.volume == null ? null : Number(b.volume)) : Number(cg.volume), fragile: !!cg.fragile, hazardous: !!cg.hazardous,
    pickup_point: pt(pf), delivery_point: pt(df), pickup_time_slot: pf.scheduled_time || null, loading: tr.loading_equipment || cg.loading_requirements || null, unloading: tr.unloading_equipment || cg.unloading_requirements || null,
    ...(await require('./VehicleClasses').bookingView(bookingId)), eligible_vehicles: await eligibleVehicles(transporterId, bookingId),
    vehicle_hint: tr.vehicle_type || null, services: svc.map((x) => ({ code: x.code, name: x.name })), status: moving ? TC.stageDef(trip.stage).ptr : (r ? r.status : null), request_status: r ? r.status : null,
    my_quotation: mq ? { amount: Number(mq.amount), currency: mq.currency, eta_days: mq.eta_days, terms: mq.terms, status: mq.status, submitted_at: mq.created_at } : null,
    delivered: !!(mine && o && ['DELIVERED', 'COMPLETED'].includes(o.booking_status)), delivered_at: dv && dv.delivered_at ? new Date(dv.delivered_at).toISOString() : null, pod_state: dv ? dv.pod_state : null, pod_state_text: dv ? dv.pod_text : null,
    ...(trip || {}), selected: !!mine, booking_status: mine ? o.booking_status : (o ? o.booking_status : null), payment_status: mine ? o.payment_status : null, assignment: mine ? { vehicle: veh, driver: drv } : { vehicle: null, driver: null }, taken_by_other: taken,
    needs_confirmation: !!mine && o.booking_status === 'WAITING_FOR_PAYMENT' && !o.partner_confirmed_at, confirmed_at: mine ? (o.partner_confirmed_at || null) : null };
  return taken ? hideTaken({ ...view, status: 'NOT_SELECTED', request_status: 'NOT_SELECTED', booking_status: null, payment_status: null }) : view;
}
async function payoutOf(transporterId, bookingId) {
  const o = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: bookingId }); if (!o || String(o.transporter_id) !== String(transporterId)) throw err(404, 'Payout not found.');
  const total = Number(o.transporter_payout); const cur = o.currency || 'XAF';
  const q1 = o.quotation_id ? await one('SELECT amount FROM smart_quotations WHERE id = :i', { i: o.quotation_id }) : null;   // the transporter's own quotation; never the customer price or margin
  const lines = [{ code: 'agreed_payout', label: 'Agreed payout for this booking', amount: total }]; if (q1 && Number(q1.amount) !== total) lines.unshift({ code: 'your_quotation', label: 'Your quotation', amount: Number(q1.amount), info: true });
  const settled = ['PAID', 'SETTLED'].includes(String(o.payout_status || '').toUpperCase());
  return { booking_id: Number(bookingId), agreed_payout: total, total, currency: cur, lines, payout_status: o.payout_status, hold_reason: o.hold_reason || null, note: settled ? 'Paid out.' : (o.booking_status === 'DELIVERED' || o.booking_status === 'COMPLETED' ? 'Payout is being processed after delivery proof.' : 'Payout is released after delivery is proved.') };
}
async function markViewed(transporterId, notificationId) {
  const r = await one('SELECT * FROM booking_distribution_recipients WHERE id = :id AND transporter_id = :t', { id: notificationId, t: transporterId }); if (!r) throw err(404, 'Alert not found.');
  if (['CREATED', 'QUEUED', 'SENT', 'DELIVERED'].includes(r.status)) await run("UPDATE booking_distribution_recipients SET status = 'VIEWED', viewed_at = :n, updated_at = :n WHERE id = :id", { n: now(), id: r.id });
  await run("UPDATE partner_records SET status = 'read' WHERE kind = 'notification' AND ref = :ref", { ref: `alert-${r.distribution_id}-${r.id}` });
  return { id: r.id, status: ['QUOTED', 'VIEWED'].includes(r.status) ? r.status : 'VIEWED' };
}
/** Transporter submits/updates a quotation for a booking they were alerted about, before the deadline. */
async function submitQuotation(transporterId, bookingId, b) {
  const inv = await one('SELECT status FROM booking_distribution_recipients WHERE booking_id = :b AND transporter_id = :t AND eligible = :yes ORDER BY id DESC LIMIT 1', { b: bookingId, t: transporterId, yes: true });
  const held = inv && await one('SELECT transporter_id FROM booking_offers WHERE booking_id = :b', { b: bookingId });
  if (inv && takenByOther(held, transporterId, inv.status)) throw err(409, 'Booking already taken');
  if (inv) await assertVehicleSuitable(transporterId, bookingId, b.vehicle_id);
  const Bid = require('./Bidding'); const bidCtx = await Bid.preSubmit(transporterId, bookingId, b); const bidId = bidCtx ? bidCtx.bid.id : null;
  const r = await one('SELECT r.*, d.quote_deadline, d.status dstatus FROM booking_distribution_recipients r JOIN booking_distributions d ON d.id = r.distribution_id WHERE r.booking_id = :b AND r.transporter_id = :t AND r.eligible = :yes ORDER BY r.id DESC LIMIT 1', { b: bookingId, t: transporterId, yes: true });
  if (!r) throw err(403, 'This booking was not offered to you.');
  { const o2 = await one('SELECT transporter_id FROM booking_offers WHERE booking_id = :b', { b: bookingId }); if (['NOT_SELECTED', 'TAKEN'].includes(r.status) || (o2 && Number(o2.transporter_id) > 0 && Number(o2.transporter_id) !== Number(transporterId))) throw err(409, 'Booking already taken'); }
  if (r.status === 'CANCELLED' || r.status === 'EXPIRED') throw err(409, 'This opportunity is closed.');
  if (r.quote_deadline && new Date(r.quote_deadline).getTime() < Date.now()) throw err(409, 'The quotation deadline has passed.');
  const off = await one('SELECT booking_status FROM booking_offers WHERE booking_id = :b', { b: bookingId }); if (!bidCtx && off && !['WAITING_FOR_QUOTATIONS', 'WAITING_FOR_ADMIN_PRICING'].includes(off.booking_status)) throw err(409, 'The booking is no longer accepting quotations.');   // bid flow: Bidding.preSubmit already checked the bid is open and before its deadline
  const amount = num(b.amount); if (!(amount > 0)) throw err(422, 'Invalid quotation.', { amount: 'Amount must be greater than zero.' });
  const bk = await bookingOf(bookingId); const bcur = String(bk.currency || 'XAF').toUpperCase().slice(0, 3);
  if (b.currency && String(b.currency).toUpperCase().slice(0, 3) !== bcur) throw err(422, `This booking is priced in ${bcur}. Quote in ${bcur}.`, { currency: `Must be ${bcur}.` });
  const ex = await one('SELECT id, status FROM smart_quotations WHERE booking_id = :b AND transporter_id = :t', { b: bookingId, t: transporterId });
  const eta = b.eta_days == null ? null : Math.max(0, parseInt(b.eta_days, 10) || 0); const terms = b.terms ? String(b.terms).slice(0, 500) : null;
  if (ex) { if (!['SUBMITTED', 'UNDER_REVIEW', 'SHORTLISTED'].includes(ex.status)) throw err(409, `A ${ex.status} quotation cannot be changed.`); await run("UPDATE smart_quotations SET amount = :a, currency = :c, eta_days = :e, terms = :tm, bid_id = COALESCE(:bid, bid_id), updated_at = :n WHERE id = :id", { c: bcur, a: amount, e: eta, tm: terms, bid: bidId, n: now(), id: ex.id }); }
  else await run('INSERT INTO smart_quotations (booking_id, distribution_id, transporter_id, bid_id, amount, currency, eta_days, valid_until, terms, status, created_at, updated_at) VALUES (:b,:d,:t,:bid,:a,:c,:e,:v,:tm,:st,:n,:n)', { bid: bidId, b: bookingId, d: r.distribution_id, t: transporterId, a: amount, c: bcur, e: eta, v: r.quote_deadline, tm: terms, st: 'SUBMITTED', n: now() });
  await run("UPDATE booking_distribution_recipients SET status = 'QUOTED', quoted_at = :n, updated_at = :n WHERE id = :id", { n: now(), id: r.id });
  await run("UPDATE booking_offers SET booking_status = 'WAITING_FOR_ADMIN_PRICING' WHERE booking_id = :b AND booking_status = 'WAITING_FOR_QUOTATIONS'", { b: bookingId });
  if (bidCtx) await Bid.postSubmit(bidCtx, transporterId, bookingId, b);
  else { const trn = await one('SELECT name FROM transporters WHERE id = :i', { i: transporterId }); await notifyAdmins('New transporter quotation', `${(trn && trn.name) || 'A transporter'} ${ex ? 'revised' : 'submitted'} a quotation (${amount} ${bcur}).`, bookingId); }   // legacy (non-bidding) flow: Bidding.postSubmit already alerts admins
  return one('SELECT * FROM smart_quotations WHERE booking_id = :b AND transporter_id = :t', { b: bookingId, t: transporterId });
}
async function withdrawQuotation(transporterId, bookingId) {
  await require('./Bidding').preWithdraw(transporterId, bookingId);
  const x = await one('SELECT id, status FROM smart_quotations WHERE booking_id = :b AND transporter_id = :t', { b: bookingId, t: transporterId }); if (!x) throw err(404, 'Quotation not found.');
  if (!['SUBMITTED', 'UNDER_REVIEW', 'SHORTLISTED'].includes(x.status)) throw err(409, `A ${x.status} quotation cannot be withdrawn.`);
  await run("UPDATE smart_quotations SET status = 'WITHDRAWN', updated_at = :n WHERE id = :id", { n: now(), id: x.id }); return { id: x.id, status: 'WITHDRAWN' };
}

// ── first-accept-wins
const DONE_FOR_OTHERS = ['CANCELLED', 'EXPIRED', 'NOT_SELECTED', 'TAKEN'];
/** Mark every other transporter's alert NOT_SELECTED and quotation REJECTED for the booking (inside the caller's transaction when given). */
async function closeOthers(bookingId, winnerId, t) {
  const others = await q("SELECT DISTINCT transporter_id FROM booking_distribution_recipients WHERE booking_id = :b AND eligible = :y AND transporter_id <> :w AND status NOT IN ('CANCELLED','EXPIRED','NOT_SELECTED','TAKEN')", { b: bookingId, y: true, w: winnerId }, t);
  await run("UPDATE booking_distribution_recipients SET status = 'NOT_SELECTED', updated_at = :n WHERE booking_id = :b AND transporter_id <> :w AND status NOT IN ('CANCELLED','EXPIRED','NOT_SELECTED','TAKEN')", { n: now(), b: bookingId, w: winnerId }, t);
  await run("UPDATE smart_quotations SET status = 'REJECTED', updated_at = :n WHERE booking_id = :b AND transporter_id <> :w AND status IN ('SUBMITTED','UNDER_REVIEW','SHORTLISTED')", { n: now(), b: bookingId, w: winnerId }, t);
  // silent data push so an open app drops the booking from its list (sent after commit by the caller's flow; best effort)
  setTimeout(() => { for (const x of others) require('./Push').sendToPartner(x.transporter_id, '', '', { type: 'booking_taken', notification_type: 'booking_taken', booking_id: bookingId, action: 'refresh_alerts' }, { silent: true, dataOnly: true }).catch(() => {}); }, 0);
  return others.length;
}
/** Transporter accepts an open booking. Atomic compare-and-set on booking_offers.transporter_id: the first eligible transporter wins, the rest get 409. */
async function acceptBooking(transporterId, bookingId, b) {
  if (await require('./Bidding').isRequired()) throw err(409, 'Direct acceptance is disabled. Submit a quotation on the open bid; the admin selects the transporter.');
  const r = await one('SELECT r.*, d.quote_deadline FROM booking_distribution_recipients r JOIN booking_distributions d ON d.id = r.distribution_id WHERE r.booking_id = :b AND r.transporter_id = :t AND r.eligible = :y ORDER BY r.id DESC LIMIT 1', { b: bookingId, t: transporterId, y: true });
  if (!r) throw err(403, 'This booking was not offered to you.');
  const bk = await bookingOf(bookingId);
  if (/^(rejected|cancelled|canceled|draft|pending|pending approval|submitted|under review)$/i.test(String(bk.status || ''))) throw err(409, 'This booking is not open for acceptance (it is not approved or was cancelled).');
  const cur = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: bookingId });
  if (cur && Number(cur.transporter_id) > 0) { if (Number(cur.transporter_id) === Number(transporterId)) return { booking_id: Number(bookingId), accepted: true, already: true, accepted_at: cur.transporter_accepted_at }; throw err(409, 'Booking already taken'); }
  if (DONE_FOR_OTHERS.includes(r.status)) throw err(409, r.status === 'NOT_SELECTED' || r.status === 'TAKEN' ? 'Booking already taken' : 'This opportunity is closed.');
  if (cur && !['WAITING_FOR_QUOTATIONS', 'WAITING_FOR_ADMIN_PRICING'].includes(cur.booking_status)) throw err(409, 'The booking is no longer open.');
  const t0 = now();
  await run("UPDATE booking_offers SET transporter_id = :t, transporter_accepted_at = :n, acceptance_source = 'transporter', updated_at = :n WHERE booking_id = :b AND (transporter_id IS NULL OR transporter_id = 0) AND booking_status IN ('WAITING_FOR_QUOTATIONS','WAITING_FOR_ADMIN_PRICING')", { t: transporterId, n: t0, b: bookingId });
  const won = await one('SELECT transporter_id FROM booking_offers WHERE booking_id = :b', { b: bookingId });
  if (!won || Number(won.transporter_id) !== Number(transporterId)) throw err(409, 'Booking already taken');
  await sequelize.transaction(async (t) => {
    await run("UPDATE booking_distribution_recipients SET status = 'ACCEPTED', updated_at = :n WHERE id = :id", { n: t0, id: r.id }, t);
    await run("UPDATE booking_offers SET booking_status = 'WAITING_FOR_ADMIN_PRICING' WHERE booking_id = :b AND booking_status = 'WAITING_FOR_QUOTATIONS'", { b: bookingId }, t);
    await closeOthers(bookingId, transporterId, t);
  });
  const tn = await one('SELECT name FROM transporters WHERE id = :i', { i: transporterId });
  await run("INSERT INTO booking_status_history (booking_id, kind, action, remarks, user_name, user_role, created_at) VALUES (:b,'assignment',:a,NULL,:un,'transporter',:n)", { b: bookingId, a: 'Accepted by transporter', un: (tn && tn.name) || 'Transporter', n: t0 }).catch(() => {});
  let assigned = null; try { assigned = await require('./Dispatch').autoAssignForBooking(bookingId, {}); } catch (e) { console.error('[smart-alert] auto-assign to dispatch job failed:', e && e.message); }
  await notifyAdmins('Booking accepted by a transporter', `${(tn && tn.name) || 'A transporter'} accepted booking ${bk.number} (${bk.origin} to ${bk.destination}). Set the final price to send it to the customer.`, bookingId);
  return { booking_id: Number(bookingId), accepted: true, accepted_at: t0, booking_status: 'WAITING_FOR_ADMIN_PRICING', dispatch_job_id: assigned ? assigned.job_id : null, assigned: !!assigned };
}
/** Admin override: award the booking to another transporter before the trip starts. Clears vehicle/driver and sends the offer back to pricing when the customer had not paid. */
async function reassignTransporter(bookingId, b, ctx) {
  const off = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: bookingId }); if (!off) throw err(404, 'No offer for this booking.');
  const to = Number(b.transporter_id); const reason = String(b.reason || '').trim();
  if (!(to > 0) || !(await one('SELECT id FROM transporters WHERE id = :i AND deleted_at IS NULL', { i: to }))) throw err(422, 'Choose a transporter.', { transporter_id: 'Required.' });
  if (!reason) throw err(422, 'A reason is required to reassign.', { reason: 'Reason required.' });
  if (await require('./Earnings').snapshotOf(bookingId)) throw err(409, 'This transporter was chosen by the customer. Use Re-bid (before payment) so the customer can choose again.');
  const i = tripIdx(off.booking_status); if (i >= TRIP.indexOf('PICKED_UP') || ['CANCELLED', 'DELIVERED', 'COMPLETED'].includes(off.booking_status)) throw err(409, `The trip has started (${off.booking_status}); it can no longer be reassigned.`);
  const from = off.transporter_id; await sequelize.transaction(async (t) => {
    await run("UPDATE booking_offers SET transporter_id = :t, vehicle_id = NULL, driver_id = NULL, quotation_id = NULL, transporter_accepted_at = :n, acceptance_source = 'admin_override', acceptance_note = :no, updated_at = :n WHERE booking_id = :b", { t: to, n: now(), no: reason.slice(0, 255), b: bookingId }, t);
    await run("UPDATE booking_distribution_recipients SET status = CASE WHEN transporter_id = :t THEN 'ACCEPTED' ELSE 'NOT_SELECTED' END, updated_at = :n WHERE booking_id = :b AND eligible = :y AND status NOT IN ('CANCELLED','EXPIRED')", { t: to, n: now(), b: bookingId, y: true }, t);
    await run('INSERT INTO pricing_audit_logs (booking_id, action, reason, admin_id, created_at, updated_at) VALUES (:b,:a,:r,:u,:n,:n)', { b: bookingId, a: `reassigned_transporter_${from || 0}_to_${to}`, r: reason.slice(0, 255), u: ctx && ctx.user ? ctx.user.id : null, n: now() }, t);
  });
  const bk = await bookingOf(bookingId);
  await run("INSERT INTO booking_status_history (booking_id, kind, action, remarks, user_name, user_role, created_at) VALUES (:b,'assignment','Transporter reassigned',:r,:un,'admin',:n)", { b: bookingId, r: reason.slice(0, 255), un: ctx && ctx.user ? ctx.user.name : 'Admin', n: now() }).catch(() => {});
  if (from && Number(from) !== to) notifyPartner(from, 'Booking reassigned', `Booking ${bk.number} was reassigned to another transporter.`, { notification_type: 'booking_reassigned', booking_id: bookingId });
  notifyPartner(to, 'Booking awarded to you', `Booking ${bk.number} (${bk.origin} to ${bk.destination}) was awarded to you by ASHIA.`, { notification_type: 'quotation_selected', booking_id: bookingId });
  return adminOffer(bookingId);
}
/** Who accepted and when, for the booking page + timeline. */
async function acceptanceOf(bookingId) {
  const o = await one('SELECT o.transporter_id, o.transporter_accepted_at, o.acceptance_source, o.acceptance_note, t.name transporter_name FROM booking_offers o LEFT JOIN transporters t ON t.id = o.transporter_id WHERE o.booking_id = :b', { b: bookingId });
  if (!o || !(Number(o.transporter_id) > 0)) return null;
  return { transporter_id: o.transporter_id, transporter_name: o.transporter_name, accepted_at: o.transporter_accepted_at, source: o.acceptance_source, note: o.acceptance_note, label: `${o.acceptance_source === 'admin_override' ? 'Reassigned to' : 'Accepted by'} ${o.transporter_name || '#' + o.transporter_id}` };
}
/** Server-side gate for every /partner/smart/bookings/:id/* route except the alert detail, accept and (pre-accept) quotation: only the accepted transporter passes (404 for everyone else). */
async function requireAccepted(transporterId, bookingId) {
  const o = await one('SELECT transporter_id FROM booking_offers WHERE booking_id = :b', { b: bookingId });
  if (!o || Number(o.transporter_id) <= 0 || Number(o.transporter_id) !== Number(transporterId)) throw err(404, 'Booking not found.');
}

// ── admin quotation review + pricing
async function quotations(bookingId) {
  await bookingOf(bookingId);
  return q('SELECT sq.*, t.name transporter_name, t.rating, (SELECT distance_km FROM booking_distribution_recipients r WHERE r.id = (SELECT MAX(id) FROM booking_distribution_recipients WHERE booking_id = sq.booking_id AND transporter_id = sq.transporter_id)) distance_km FROM smart_quotations sq LEFT JOIN transporters t ON t.id = sq.transporter_id WHERE sq.booking_id = :b ORDER BY sq.amount', { b: bookingId });
}
/** Admin: every smart-alert quotation, newest first (optionally one booking), with booking number, route and currency. Admin-only; never exposed to customers. */
async function allQuotations(bookingId) {
  return q(`SELECT sq.id, sq.booking_id, b.number booking_number, b.origin, b.destination, sq.transporter_id, t.name transporter_name, t.rating, sq.amount, sq.currency, sq.eta_days, sq.terms, sq.status, sq.valid_until, sq.created_at,
    (SELECT distance_km FROM booking_distribution_recipients r WHERE r.id = (SELECT MAX(id) FROM booking_distribution_recipients WHERE booking_id = sq.booking_id AND transporter_id = sq.transporter_id)) distance_km
    FROM smart_quotations sq JOIN bookings b ON b.id = sq.booking_id LEFT JOIN transporters t ON t.id = sq.transporter_id ${bookingId ? 'WHERE sq.booking_id = :b' : ''} ORDER BY sq.id DESC LIMIT 300`, bookingId ? { b: bookingId } : {});
}
const calc = (price, payout, tax) => { const net = price - (tax || 0); const margin = r2(net - payout); return { margin_amount: margin, margin_pct: net > 0 ? r2((margin / net) * 100) : 0 }; };
/** Admin selects a transporter's quotation and sets the customer price and transporter payout independently. */
async function setPricing(bookingId, b, ctx) {
  const bk = await bookingOf(bookingId); const cfg = await settings(); const uid = ctx && ctx.user ? ctx.user.id : null;
  const off0 = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: bookingId }); const acc = off0 && Number(off0.transporter_id) > 0 && off0.acceptance_source === 'transporter' ? off0 : null;
  // one awarded transporter: once a transporter has accepted, Admin prices that transporter's job (use reassign to change it)
  let quote = b.quotation_id ? await one('SELECT * FROM smart_quotations WHERE id = :id AND booking_id = :b', { id: b.quotation_id, b: bookingId }) : (acc ? await one("SELECT * FROM smart_quotations WHERE booking_id = :b AND transporter_id = :t AND status NOT IN ('WITHDRAWN','REJECTED','EXPIRED') ORDER BY id DESC", { b: bookingId, t: acc.transporter_id }) : null);
  if (!quote && acc) quote = { id: null, transporter_id: acc.transporter_id, status: 'ACCEPTED' };
  if (!quote) throw err(422, 'Select one of the received quotations.', { quotation_id: 'Quotation required.' });
  if (acc && Number(quote.transporter_id) !== Number(acc.transporter_id)) throw err(409, 'Another transporter already accepted this booking. Use Reassign to change the awarded transporter.', { quotation_id: 'Not the accepted transporter.' });
  if (['WITHDRAWN', 'REJECTED', 'EXPIRED'].includes(quote.status)) throw err(409, `A ${quote.status} quotation cannot be selected.`);
  const price = num(b.customer_price); const payout = num(b.transporter_payout); const tax = b.tax_amount == null ? 0 : num(b.tax_amount); const e = {};
  if (!(price > 0)) e.customer_price = 'Customer price must be greater than zero.'; if (!(payout > 0)) e.transporter_payout = 'Transporter payout must be greater than zero.'; if (!(tax >= 0)) e.tax_amount = 'Invalid tax.';
  if (Object.keys(e).length) throw err(422, 'Invalid pricing.', e);
  const m = calc(price, payout, tax); const belowCost = m.margin_amount < 0 || m.margin_pct < cfg.min_margin_pct;
  if (belowCost && !String(b.exception_reason || '').trim()) throw err(422, 'The customer price does not cover the payout and required costs. Record an authorised exception reason to continue.', { exception_reason: 'Exception reason required.' });
  const off = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: bookingId });
  if (off && off.transporter_id && off.customer_status === 'ACCEPTED' && !String(b.reason || '').trim()) throw err(422, 'A reason is required to change an accepted price or payout.', { reason: 'Reason required.' });
  const policy = ['FULL', 'ADVANCE'].includes(b.payment_policy) ? b.payment_policy : (cfg.payment_policy === 'ADVANCE' ? 'ADVANCE' : 'FULL');
  const advance = policy === 'ADVANCE' ? r2(num(b.advance_amount) > 0 ? num(b.advance_amount) : (price * cfg.advance_pct) / 100) : 0;
  if (policy === 'ADVANCE' && advance >= price) throw err(422, 'Advance must be less than the customer price.', { advance_amount: 'Too high.' });
  await sequelize.transaction(async (t) => {
    const vals = { b: bookingId, q: quote.id, t: quote.transporter_id, p: price, po: payout, tx: tax, ma: m.margin_amount, mp: m.margin_pct, ex: belowCost ? String(b.exception_reason).slice(0, 255) : null, pol: policy, adv: advance, u: uid, n: now(), vu: new Date(Date.now() + cfg.offer_valid_hours * 3600000) };
    const reset = off && off.customer_status === 'ACCEPTED';
    if (off && off.transporter_id) await run("UPDATE booking_offers SET quotation_id=:q, transporter_id=:t, customer_price=:p, transporter_payout=:po, tax_amount=:tx, margin_amount=:ma, margin_pct=:mp, exception_reason=:ex, payment_policy=:pol, advance_amount=:adv, approved_by=:u, valid_until=:vu, customer_status='OFFERED', booking_status='WAITING_FOR_CUSTOMER_ACCEPTANCE', accepted_at=NULL, updated_at=:n WHERE booking_id=:b", vals, t);
    else if (off) await run("UPDATE booking_offers SET quotation_id=:q, transporter_id=:t, customer_price=:p, transporter_payout=:po, tax_amount=:tx, margin_amount=:ma, margin_pct=:mp, exception_reason=:ex, payment_policy=:pol, advance_amount=:adv, approved_by=:u, valid_until=:vu, customer_status='OFFERED', booking_status='WAITING_FOR_CUSTOMER_ACCEPTANCE', updated_at=:n WHERE booking_id=:b", vals, t);
    else await run("INSERT INTO booking_offers (booking_id, quotation_id, transporter_id, customer_price, transporter_payout, tax_amount, margin_amount, margin_pct, exception_reason, payment_policy, advance_amount, approved_by, valid_until, customer_status, booking_status, created_at, updated_at) VALUES (:b,:q,:t,:p,:po,:tx,:ma,:mp,:ex,:pol,:adv,:u,:vu,'OFFERED','WAITING_FOR_CUSTOMER_ACCEPTANCE',:n,:n)", vals, t);
    // 174: the offer is in the booking's currency, and the tax part of the (tax-inclusive) customer price is stored when Admin did not give it
    const bp = await one('SELECT tax_rate, currency FROM booking_pricing WHERE booking_id = :b AND is_current = :c', { b: bookingId, c: true }, t); const cur = String((bp && bp.currency) || bk.currency || 'XAF').toUpperCase().slice(0, 3);
    const rate = bp ? Number(bp.tax_rate || 0) : 0; const taxAuto = tax > 0 ? tax : (rate > 0 ? r2(price - price / (1 + rate / 100)) : 0);
    const mg = calc(price, payout, taxAuto); await run('UPDATE booking_offers SET currency = :cu, tax_amount = :tx, margin_amount = :ma, margin_pct = :mp WHERE booking_id = :b', { cu: cur, tx: taxAuto, ma: mg.margin_amount, mp: mg.margin_pct, b: bookingId }, t);
    await run("UPDATE smart_quotations SET status = CASE WHEN id = :q THEN 'SELECTED' WHEN status IN ('SUBMITTED','UNDER_REVIEW','SHORTLISTTED') THEN 'REJECTED' ELSE status END, updated_at = :n WHERE booking_id = :b".replace('SHORTLISTTED','SHORTLISTED'), { q: quote.id == null ? -1 : quote.id, b: bookingId, n: now() }, t);
    if (!(off && off.acceptance_source === 'transporter' && Number(off.transporter_id) === Number(quote.transporter_id))) { await run("UPDATE booking_offers SET transporter_accepted_at = :n, acceptance_source = 'admin_quote' WHERE booking_id = :b", { n: now(), b: bookingId }, t); await closeOthers(bookingId, quote.transporter_id, t); }
    await run('INSERT INTO pricing_audit_logs (booking_id, action, old_price, new_price, old_payout, new_payout, reason, admin_id, created_at, updated_at) VALUES (:b,:a,:op,:np,:opo,:npo,:r,:u,:n,:n)',
      { b: bookingId, a: off && off.transporter_id ? (reset ? 'price_changed_after_acceptance' : 'price_changed') : 'priced', op: off && off.transporter_id ? off.customer_price : null, np: price, opo: off && off.transporter_id ? off.transporter_payout : null, npo: payout, r: String(b.reason || b.exception_reason || '').slice(0, 255) || null, u: uid, n: now() }, t);
  });
  await syncQuoteAmounts(bookingId); await syncQuoteStatus(bookingId, 'Approved');   // booking's own quote reads "Quoted" (final price ready) while the offer waits for the customer
  tellCustomer(bookingId, 'WAITING_FOR_CUSTOMER_ACCEPTANCE', 'Your final offer is ready', 'The final price for booking {n} is ready. Open the app to review it.');
  notifyPartner(quote.transporter_id, 'Your quotation was selected', `Your quotation for booking ${bk.number} (${bk.origin} to ${bk.destination}) was selected. You will be told when the customer has paid.`, { notification_type: 'quotation_selected', booking_id: bookingId });
  for (const x of await q("SELECT transporter_id FROM smart_quotations WHERE booking_id = :b AND status = 'REJECTED'", { b: bookingId })) notifyPartner(x.transporter_id, 'Quotation not selected', `Another quotation was chosen for booking ${bk.number}.`, { notification_type: 'quotation_rejected', booking_id: bookingId });
  return adminOffer(bookingId, bk);
}
async function adminOffer(bookingId) {
  const o = await one('SELECT o.*, t.name transporter_name FROM booking_offers o LEFT JOIN transporters t ON t.id = o.transporter_id WHERE o.booking_id = :b', { b: bookingId });
  return { offer: o, audit: await q('SELECT * FROM pricing_audit_logs WHERE booking_id = :b ORDER BY id DESC', { b: bookingId }) };
}

// ── customer-facing status fields (never expose quotations, transporter names, payout or margin)
const STATUS_TEXT = {
  PENDING_ADMIN_APPROVAL: 'We are reviewing your booking. You will be notified once it is approved.', UNDER_REVIEW: 'Our team has started reviewing your booking.', APPROVED: 'Your booking is approved. We are finding the best transport for you.',
  QUOTATIONS_RECEIVED: 'Quotations received. Choose the transporter you want.', WAITING_FOR_QUOTATIONS: 'We are collecting offers for your booking.', WAITING_FOR_ADMIN_PRICING: 'We are preparing your final price.',
  WAITING_FOR_CUSTOMER_ACCEPTANCE: 'Your final price is ready. Review and accept it to continue.', WAITING_FOR_PAYMENT: 'Offer accepted. Pay the amount due to confirm your booking.',
  CONFIRMED: 'Your booking is confirmed. Transport is being arranged.', SHIPMENT_CREATED: 'Your shipment has been created.', DISPATCHED: 'Your shipment has been dispatched.', VEHICLE_ASSIGNED: 'A vehicle has been assigned. A driver will be assigned next.', DRIVER_ASSIGNED: 'A driver has been assigned and will collect your goods.',
  PICKED_UP: 'Your goods have been picked up.', IN_TRANSIT: 'Your goods are on the way.', DELIVERED: 'Your goods were delivered. We are verifying the delivery.', COMPLETED: 'Your booking is complete.', CANCELLED: 'This booking was cancelled.', REJECTED: 'This booking was not approved.' };
const LEGACY_BOOKING = { pending: 'PENDING_ADMIN_APPROVAL', submitted: 'PENDING_ADMIN_APPROVAL', 'pending approval': 'PENDING_ADMIN_APPROVAL', 'under review': 'UNDER_REVIEW', draft: 'PENDING_ADMIN_APPROVAL', approved: 'APPROVED', rejected: 'REJECTED', cancelled: 'CANCELLED', canceled: 'CANCELLED', confirmed: 'CONFIRMED', delivered: 'DELIVERED', completed: 'COMPLETED', 'in transit': 'IN_TRANSIT', 'picked up': 'PICKED_UP', 'shipment created': 'SHIPMENT_CREATED', dispatched: 'DISPATCHED' };
const EARLY = ['PENDING_ADMIN_APPROVAL', 'UNDER_REVIEW', 'APPROVED', 'WAITING_FOR_QUOTATIONS', 'WAITING_FOR_ADMIN_PRICING'];   // offer states the admin lifecycle overtakes
const ADMIN_LATER = ['CONFIRMED', 'SHIPMENT_CREATED', 'DISPATCHED', 'IN_TRANSIT', 'PICKED_UP', 'DELIVERED', 'COMPLETED'];
const LEGACY_PAY = { unpaid: 'UNPAID', paid: 'FULLY_PAID', 'partially paid': 'PARTIALLY_PAID', pending: 'PAYMENT_PENDING', failed: 'PAYMENT_FAILED', refunded: 'REFUNDED', 'refund pending': 'REFUND_PENDING' };
/** booking_status / payment_status (workflow values) + customer_status_text for one booking row, using its offer when there is one. */
function customerFields(row, offer) {
  const legacy = String((row && row.status) || '').toLowerCase(); const live = offer && offer.transporter_id ? offer.booking_status : (offer && offer.booking_status && offer.booking_status !== 'CANCELLED' ? offer.booking_status : null);
  let bs = (offer && offer.booking_status === 'CANCELLED') ? 'CANCELLED' : (live && !(legacy === 'rejected') ? live : (LEGACY_BOOKING[legacy] || String(row && row.status || 'PENDING_ADMIN_APPROVAL').toUpperCase().replace(/\s+/g, '_')));
  if (EARLY.includes(bs) && ADMIN_LATER.includes(LEGACY_BOOKING[legacy])) bs = LEGACY_BOOKING[legacy];   // admin confirmed / shipped: the booking status follows the admin lifecycle, not a stale offer state
  if (['TRANSPORTER_ASSIGNED', 'VEHICLE_ASSIGNED', 'DRIVER_ASSIGNED', 'CONFIRMED'].includes(bs) && ['SHIPMENT_CREATED', 'DISPATCHED'].includes(LEGACY_BOOKING[legacy])) bs = LEGACY_BOOKING[legacy];   // shipment created / dispatched by Admin: show it (trip milestones - picked up, in transit... - still win once the driver reports them)
  if (offer && offer.quotes_received && ['WAITING_FOR_QUOTATIONS', 'WAITING_FOR_ADMIN_PRICING'].includes(bs)) bs = 'QUOTATIONS_RECEIVED';   // 117: the customer chooses; no admin pricing
  const lp = String((row && row.payment_status) || 'Unpaid').toLowerCase().replace(/_/g, ' ');
  let ps = offer && offer.transporter_id ? offer.payment_status : (LEGACY_PAY[lp] || lp.toUpperCase().replace(/\s+/g, '_'));
  // the payment status wins over a stale offer state: a paid booking is never "Waiting for payment" / "Waiting for customer acceptance"
  const paidRow = lp === 'paid' || ps === 'FULLY_PAID';
  if (paidRow) { ps = 'FULLY_PAID'; if (bs === 'WAITING_FOR_PAYMENT' || bs === 'WAITING_FOR_CUSTOMER_ACCEPTANCE') bs = 'CONFIRMED'; }
  const hasOffer = !!(offer && offer.transporter_id && offer.valid_until); const vu = hasOffer ? new Date(offer.valid_until) : null;
  const expired = !!(vu && vu.getTime() < Date.now() && offer.customer_status === 'OFFERED');
  const finalReady = !!(offer && offer.transporter_id && ['OFFERED', 'ACCEPTED'].includes(offer.customer_status));   // price is final only once Admin has issued the offer
  const ended = ['rejected', 'cancelled', 'delivered', 'completed', 'closed'].includes(legacy) || ['CANCELLED', 'DELIVERED', 'COMPLETED'].includes(bs); const assigned = isAssignedOffer(offer);
  const quoted = bs === 'QUOTATIONS_RECEIVED' ? { customer_status: 'Quotations received', customer_status_key: 'quotations_received' } : {};   // 117
  return { ...quoted, can_cancel: !assigned && !ended, cancel_blocked_reason: assigned ? CANCEL_LOCKED_TEXT : null, is_estimate: !finalReady, booking_status: bs, payment_status: ps, customer_status_text: expired ? 'This offer has expired. Please ask us to re-issue the price.' : (STATUS_TEXT[bs] || 'We will keep you updated.'),
    valid_until: vu ? vu.toISOString() : null, offer_expired: expired,
    valid_until_text: vu ? (expired ? 'The offer has expired; ask ASHIA to re-issue the price.' : 'This price is held until the date shown. After that you must ask ASHIA to re-issue it.') : null };
}
async function offersByBooking(ids) { const out = {}; if (!ids.length) return out; for (const o of await q(`SELECT booking_id, transporter_id, booking_status, payment_status, valid_until, customer_status, customer_price, currency FROM booking_offers WHERE booking_id IN (${ids.map(Number).filter(Boolean).join(',') || 0})`)) out[o.booking_id] = o;
  // 117: in the customer-selects flow, flag the bookings that already hold a live transporter quotation
  if (Object.keys(out).length && (await require('./Bidding').cfg()).customer_select) for (const x of await q(`SELECT DISTINCT booking_id FROM smart_quotations WHERE bid_id IS NOT NULL AND status IN ('SUBMITTED','UNDER_REVIEW','SHORTLISTED') AND booking_id IN (${Object.keys(out).map(Number).join(',')})`)) out[x.booking_id].quotes_received = true;
  return out; }
/** Tell the customer (in-app row + push with data type/booking_id/status). Best effort. */
/** Offer states in which the customer must NOT yet see who the transporter is (before the customer has accepted / paid, or after cancellation). */
const PRE_ASSIGNMENT = ['PENDING_ADMIN_APPROVAL', 'UNDER_REVIEW', 'APPROVED', 'QUOTATIONS_RECEIVED', 'WAITING_FOR_QUOTATIONS', 'WAITING_FOR_ADMIN_PRICING', 'WAITING_FOR_CUSTOMER_ACCEPTANCE', 'WAITING_FOR_PAYMENT', 'CANCELLED'];
/** True once a transporter is assigned and the customer has accepted (offer row only; no query). Used to hide / refuse customer cancellation and to reveal the transporter. */
const isAssignedOffer = (o) => !!(o && Number(o.transporter_id) > 0 && !PRE_ASSIGNMENT.includes(o.booking_status) && o.customer_status !== 'OFFERED');
const CANCEL_LOCKED_TEXT = 'A transporter has been assigned to this booking, so it can no longer be cancelled in the app. Please contact support if you need a change.';
/** Customer-safe assigned transporter / driver / vehicle of a booking, or null until a transporter is assigned. Never includes quotation, payout or margin. */
async function customerAssignment(bookingId) {
  const o = await one('SELECT transporter_id, vehicle_id, driver_id, booking_status, customer_status FROM booking_offers WHERE booking_id = :b', { b: bookingId });
  if (!isAssignedOffer(o)) return null;
  const r = (await one('SELECT vehicle_id, driver_id FROM booking_transport_requirements WHERE booking_id = :b', { b: bookingId })) || {};   // fallback: the copy synced onto the booking
  const vid = o.vehicle_id || r.vehicle_id; const did = o.driver_id || r.driver_id;
  const tr = await one('SELECT name, company_name, phone FROM transporters WHERE id = :i', { i: o.transporter_id });
  const v = vid ? await one('SELECT plate, type FROM vehicles WHERE id = :i', { i: vid }) : null; const d = did ? await one('SELECT name, phone FROM drivers WHERE id = :i', { i: did }) : null;
  return { transporter: tr ? { name: tr.name, company_name: tr.company_name || tr.name, phone: tr.phone || null } : null, driver: d ? { name: d.name, phone: d.phone || null } : null, vehicle: v ? { plate: v.plate, type: v.type || null } : null };
}
/** Flat notification-data form of the assignment: { transporter, driver, vehicle_no, assignment } (names as strings; full object under "assignment"). */
async function assignmentData(bookingId) {
  const a = await customerAssignment(bookingId); if (!a) return {};
  return { transporter: a.transporter ? a.transporter.name : null, driver: a.driver ? a.driver.name : null, vehicle_no: a.vehicle ? a.vehicle.plate : null, assignment: a };
}
async function tellCustomer(bookingId, status, title, body, type) {
  try { const b = await one('SELECT customer_id, number FROM bookings WHERE id = :id', { id: bookingId }); if (!b) return; const extra = await assignmentData(bookingId).catch(() => ({})); await require('./Notifier').notify(b.customer_id, type || 'booking', title, body.replace('{n}', b.number), { booking_id: bookingId, status, reference: b.number, ...extra }); } catch (e) { /* best effort */ }
}

// ── customer side (never exposes quotation, payout or margin)
async function customerOffer(bookingId, customerId) {
  const bk = await bookingOf(bookingId); if (customerId && String(bk.customer_id) !== String(customerId)) throw err(404, 'Booking not found.');
  const o = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: bookingId });
  if (!o || !o.transporter_id) return { booking_id: Number(bookingId), offer: null };
  const due = o.payment_policy === 'ADVANCE' ? Number(o.advance_amount) : Number(o.customer_price);
  const flat = { status: o.customer_status === 'OFFERED' ? o.booking_status : o.customer_status, currency: o.currency || 'XAF', final_price: Number(o.customer_price), tax_amount: Number(o.tax_amount), amount_due_now: r2(due), balance: r2(Number(o.customer_price) - due), payment_policy: o.payment_policy, valid_until: o.valid_until || null, booking_status: o.booking_status, payment_status: o.payment_status, customer_status: o.customer_status };
  return { booking_id: Number(bookingId), ...flat, offer: { final_price: Number(o.customer_price), tax_amount: Number(o.tax_amount), payment_policy: o.payment_policy, amount_due_now: r2(due), balance_after: r2(Number(o.customer_price) - due), status: o.customer_status, payment_status: o.payment_status, paid_amount: Number(o.paid_amount) } };
}
/** 174/175: keep the booking's legacy quotation (QT-...) in step with the smart-alert offer so Admin and the customer do not read "Under review" after the offer was made, accepted or paid. Best effort. */
/** The customer app reads the booking's quotation (QT-...): keep its total and price breakdown in step with the final offer (tax-inclusive customer price = charge + tax). Best effort; never touches the payout or margin. */
async function syncQuoteAmounts(bookingId) {
  try {
    const o = await one('SELECT customer_price, tax_amount, currency FROM booking_offers WHERE booking_id = :b', { b: bookingId }); if (!o || !(Number(o.customer_price) > 0)) return;
    const total = r2(Number(o.customer_price)); const tax = r2(Number(o.tax_amount || 0)); const net = r2(total - tax);
    const items = [{ code: 'TRANSPORT', label: 'Transport charge', amount: net }]; if (tax > 0) items.push({ code: 'TAX', label: 'Tax', amount: tax });
    for (const x of await q("SELECT id, lines FROM quotations WHERE booking_id = :b AND deleted_at IS NULL AND status NOT IN ('Rejected','Expired','Cancelled')", { b: bookingId })) {
      let ln = {}; try { ln = typeof x.lines === 'string' ? JSON.parse(x.lines || '{}') : (x.lines || {}); } catch (e) { ln = {}; }
      ln.line_items = items; ln.final_price = true;
      await run('UPDATE quotations SET amount = :a, currency = COALESCE(:c, currency), lines = :l, updated_at = :n WHERE id = :i', { a: total, c: o.currency || null, l: JSON.stringify(ln), n: now(), i: x.id });
    }
  } catch (e) { /* best effort */ }
}
async function syncQuoteStatus(bookingId, status) { try { await run("UPDATE quotations SET status = :s, updated_at = :n WHERE booking_id = :b AND deleted_at IS NULL AND status NOT IN ('Rejected','Expired','Cancelled')", { s: status, n: now(), b: bookingId }); } catch (e) { /* best effort */ } }
async function customerRespond(bookingId, customerId, accept) {
  const bk = await bookingOf(bookingId); if (String(bk.customer_id) !== String(customerId)) throw err(404, 'Booking not found.');
  const o = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: bookingId }); if (o && accept && o.customer_status === 'ACCEPTED') return customerOffer(bookingId, customerId);   // repeated accept: no change
  if (!o || o.customer_status !== 'OFFERED') throw err(409, 'There is no open offer to respond to.');
  if (accept && o.valid_until && new Date(o.valid_until).getTime() < Date.now()) throw err(409, 'This offer has expired. Please ask us to re-issue it.');
  if (accept) await run("UPDATE booking_offers SET customer_status = 'ACCEPTED', booking_status = 'WAITING_FOR_PAYMENT', accepted_at = :n, updated_at = :n WHERE booking_id = :b", { n: now(), b: bookingId });
  else await run("UPDATE booking_offers SET customer_status = 'REJECTED', booking_status = 'WAITING_FOR_ADMIN_PRICING', updated_at = :n WHERE booking_id = :b", { n: now(), b: bookingId });
  if (accept) await syncQuoteStatus(bookingId, 'Accepted');
  return customerOffer(bookingId, customerId);
}
/** Gateway reported a failed payment: mark it, never as paid. Idempotent on gateway_ref. */
async function recordFailedPayment(bookingId, gatewayRef, amount) {
  const ref = String(gatewayRef || '').trim(); if (!ref) throw err(422, 'gateway_ref required.');
  if (!(await one('SELECT id FROM offer_payments WHERE gateway_ref = :r', { r: ref }))) await run("INSERT INTO offer_payments (booking_id, gateway_ref, amount, status, created_at, updated_at) VALUES (:b,:r,:a,'FAILED',:n,:n)", { b: bookingId, r: ref, a: num(amount) > 0 ? num(amount) : 0, n: now() });
  await run("UPDATE booking_offers SET payment_status = CASE WHEN paid_amount > 0 THEN payment_status ELSE 'PAYMENT_FAILED' END, updated_at = :n WHERE booking_id = :b", { n: now(), b: bookingId });
  tellCustomer(bookingId, 'PAYMENT_FAILED', 'Payment failed', 'Your payment for booking {n} did not go through. Please try again.');
  return { verified: false, payment_status: 'PAYMENT_FAILED' };
}
/** What the app polls: verified is true only after a server-verified payment covering the amount due now. */
async function paymentStatus(bookingId, customerId) {
  const bk = await bookingOf(bookingId); if (customerId && String(bk.customer_id) !== String(customerId)) throw err(404, 'Booking not found.');
  const o = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: bookingId }); if (!o || !o.transporter_id) return { booking_id: Number(bookingId), verified: false, payment_status: 'UNPAID' };
  const due = o.payment_policy === 'ADVANCE' ? Number(o.advance_amount) : Number(o.customer_price); const paid = Number(o.paid_amount);
  const last = await one("SELECT status FROM offer_payments WHERE booking_id = :b ORDER BY id DESC LIMIT 1", { b: bookingId });
  return { booking_id: Number(bookingId), verified: paid >= due && paid > 0, payment_status: o.payment_status, booking_status: o.booking_status, currency: o.currency || 'XAF', amount_due_now: r2(due), paid_amount: paid, balance: r2(Number(o.customer_price) - paid), balance_due_date: o.payment_policy === 'ADVANCE' && paid < Number(o.customer_price) ? (o.balance_due_date || null) : null, last_attempt: last ? last.status : null, refund_status: ['REFUND_PENDING', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(o.payment_status) ? o.payment_status : null };
}
/** Record a gateway payment. Call only after server-side verification / authenticated webhook. Idempotent on gateway_ref. */
async function recordVerifiedPayment(bookingId, gatewayRef, amount) {
  const ref = String(gatewayRef || '').trim(); const amt = num(amount); if (!ref) throw err(422, 'gateway_ref required.'); if (!(amt > 0)) throw err(422, 'Invalid amount.');
  const o = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: bookingId }); if (!o || o.customer_status !== 'ACCEPTED') throw err(409, 'The customer has not accepted an offer for this booking.');
  const seen = await one('SELECT booking_id, amount, status FROM offer_payments WHERE gateway_ref = :r', { r: ref });
  if (seen) { if (seen.status === 'VERIFIED') await require('./Earnings').onPayment(seen.booking_id, ref, seen.amount); return { duplicate: true, ...(await paymentStatus(bookingId)) }; }   // a repeat also repairs a missed ledger entry
  const paid = r2(Number(o.paid_amount) + amt); const total = Number(o.customer_price);
  const status = paid >= total ? 'FULLY_PAID' : o.payment_policy === 'ADVANCE' && paid >= Number(o.advance_amount) ? 'ADVANCE_PAID' : 'PARTIALLY_PAID';
  const gateOk = o.payment_policy === 'ADVANCE' ? paid >= Number(o.advance_amount) : paid >= total;
  await sequelize.transaction(async (t) => {
    await run("INSERT INTO offer_payments (booking_id, gateway_ref, amount, status, created_at, updated_at) VALUES (:b,:r,:a,'VERIFIED',:n,:n)", { b: bookingId, r: ref, a: amt, n: now() }, t);
    await run('UPDATE booking_offers SET paid_amount = :p, payment_status = :s, booking_status = :bs, updated_at = :n WHERE booking_id = :b', { p: paid, s: status, bs: gateOk && ['WAITING_FOR_PAYMENT', 'WAITING_FOR_CUSTOMER_ACCEPTANCE', 'CONFIRMED'].includes(o.booking_status) ? 'CONFIRMED' : o.booking_status, n: now(), b: bookingId }, t);
  });
  await require('./Earnings').onPayment(bookingId, ref, amt);
  if (gateOk) await syncQuoteStatus(bookingId, 'Accepted');
  tellCustomer(bookingId, status, 'Payment verified', `We received your payment for booking {n}.`);
  if (gateOk && o.booking_status !== 'CONFIRMED') tellCustomer(bookingId, 'CONFIRMED', 'Booking confirmed', 'Booking {n} is confirmed.');
  if (gateOk && o.booking_status !== 'CONFIRMED') notifyPartner(o.transporter_id, 'Booking confirmed', 'The customer has paid. Assign a vehicle and a driver.', { notification_type: 'booking_confirmed', booking_id: bookingId, status: 'CONFIRMED' });
  return { verified: true, duplicate: false, payment_status: status, booking_status: gateOk ? 'CONFIRMED' : o.booking_status, paid_amount: paid };
}

// ── bridge to the existing shipment / dispatch / driver-app records
/** Push to a driver's active devices (driver_records kind 'device', data.fcm_token). Best effort. */
async function pushDriver(driverId, title, body, data) {
  try {
    const rows = await q("SELECT data FROM driver_records WHERE kind = 'device' AND driver_id = :d AND status = 'active'", { d: driverId }); const seen = new Set();
    for (const r of rows) { let x = r.data; if (typeof x === 'string') { try { x = JSON.parse(x); } catch (e) { x = {}; } } const tok = x && x.fcm_token; if (!tok || seen.has(tok)) continue; seen.add(tok);
      await require('./Push').send({ token: tok, platform: 'android' }, title, body, null, Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v == null ? '' : String(v)]))); }
  } catch (e) { /* best effort */ }
}
/** Once vehicle + driver are assigned: make sure the booking has a shipment, a dispatch job and the `dispatches` row the Driver app reads, then notify the driver (type trip_assigned). */
/** Trip ETA = pickup + the delivery time of the ACCEPTED (selected) transporter quotation (never the fixed +3 days the shipment was created with). Idempotent; never throws. */
async function syncShipmentEta(bookingId) {
  try {
    const sh = await one('SELECT id, eta FROM shipments WHERE booking_id = :b AND deleted_at IS NULL ORDER BY id DESC', { b: bookingId }); if (!sh) return null;
    const sq = await one("SELECT delivery_hours, eta_days, earliest_pickup_at FROM smart_quotations WHERE booking_id = :b AND status = 'SELECTED' ORDER BY id DESC", { b: bookingId }); if (!sq) return null;
    const hours = Number(sq.delivery_hours) > 0 ? Number(sq.delivery_hours) : (Number(sq.eta_days) > 0 ? Number(sq.eta_days) * 24 : 0); if (!hours) return null;
    const bk = await one('SELECT pickup_date FROM bookings WHERE id = :b', { b: bookingId }); const base = sq.earliest_pickup_at ? new Date(sq.earliest_pickup_at) : (bk && bk.pickup_date ? new Date(bk.pickup_date) : null); if (!base || Number.isNaN(base.getTime())) return null;
    const eta = new Date(base.getTime() + hours * 3600000); const day = new Date(eta.getTime() + 330 * 60000).toISOString().slice(0, 10);   // delivery day in India time (the trips run there); a date column
    if (String(sh.eta || '').slice(0, 10) !== day) await run('UPDATE shipments SET eta = :e, updated_at = :n WHERE id = :i', { e: day, n: now(), i: sh.id });
    return day;
  } catch (e) { return null; }
}
async function linkDispatch(bookingId, ctx) {
  const m = require('./../models'); const o = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: bookingId });
  if (!o || !o.vehicle_id || !o.driver_id) return null;
  const bk = await m.Booking.findByPk(bookingId); if (!bk) return null;
  let sh = await m.Shipment.findOne({ where: { booking_id: bookingId } });
  if (!sh) { await require('./Workflow').approveBooking(bk, null, 'Confirmed'); sh = await m.Shipment.findOne({ where: { booking_id: bookingId } }); }   // 'Confirmed' skips the legacy payment gate: payment was verified by the smart-alert flow
  if (!sh) return null;
  await syncShipmentEta(bookingId);
  if (!String(sh.cargo_description || '').trim()) { const cd = await one('SELECT description FROM booking_cargo_details WHERE booking_id = :b', { b: bookingId }); const txt = cd && String(cd.description || '').trim(); if (txt) { await run('UPDATE shipments SET cargo_description = :d, updated_at = :n WHERE id = :i', { d: txt.slice(0, 255), n: now(), i: sh.id }); sh.cargo_description = txt; } }   // the description lives in the booking's cargo details
  let job = await one("SELECT id FROM dispatch_jobs WHERE shipment_id = :s AND status NOT IN ('Cancelled','Completed') ORDER BY id DESC LIMIT 1", { s: sh.id });
  if (!job) job = await require('./Dispatch').createRequest({ shipment_id: sh.id }, ctx || {});
  await require('./Dispatch').syncResources(job.id, { transporter_id: o.transporter_id, vehicle_id: o.vehicle_id, driver_id: o.driver_id }, ctx || {});   // job + shipment + assignment history, same source Release / Confirm departure read
  const vals = { vehicle_id: o.vehicle_id, driver_id: o.driver_id, transporter_id: o.transporter_id, status: 'Assigned', dispatched_at: new Date() };
  let d = await m.Dispatch.findOne({ where: { shipment_id: sh.id } }); if (d) await d.update(vals); else d = await m.Dispatch.create({ shipment_id: sh.id, ...vals });
  await m.Vehicle.update({ status: 'On Trip' }, { where: { id: o.vehicle_id } }); await m.Driver.update({ status: 'Assigned' }, { where: { id: o.driver_id, status: { [require('sequelize').Op.ne]: 'On Trip' } } });
  await healDriverStatuses(o.transporter_id);
  pushDriver(o.driver_id, 'New trip assigned', `You have a new trip: ${bk.origin} to ${bk.destination}.`, { type: 'trip_assigned', assignment_id: d.id, booking_id: bookingId, status: 'DRIVER_ASSIGNED' });
  return { assignment_id: d.id, shipment_id: sh.id, dispatch_job_id: job.id };
}

/** Keep shipment, tracking events and the Driver app's trip state in step with a trip milestone, so transporter, driver and customer tracking all read the same records. */
const SHIP_STATUS = { PICKED_UP: 'Picked Up', IN_TRANSIT: 'In Transit', DELIVERED: 'Delivered' };
const DRIVER_STATE = { PICKED_UP: 'loaded', IN_TRANSIT: 'in_transit', DELIVERED: 'delivered' };
async function syncTripRecords(bookingId, status, extra) {
  extra = extra || {}; if (!SHIP_STATUS[status]) return;
  try {
    const m = require('./../models'); const sh = await m.Shipment.findOne({ where: { booking_id: bookingId } }); if (!sh) return;
    await run('UPDATE shipments SET status = :s, updated_at = :n WHERE id = :id', { s: SHIP_STATUS[status], n: now(), id: sh.id });
    const la = num(extra.latitude); const lo = num(extra.longitude); const at = extra.captured_at && !Number.isNaN(Date.parse(extra.captured_at)) ? new Date(extra.captured_at) : now();
    await run("INSERT INTO shipment_tracking_events (shipment_id, event_type, latitude, longitude, description, source, occurred_at, created_at) VALUES (:s,:e,:la,:lo,:d,:src,:at,:n)",
      { s: sh.id, e: SHIP_STATUS[status], la: validCoord(la, lo) ? la : null, lo: validCoord(la, lo) ? lo : null, d: Array.isArray(extra.proof_photo_ids) && extra.proof_photo_ids.length ? `Proof photos: ${extra.proof_photo_ids.join(',')}`.slice(0, 480) : null, src: extra.source || 'Manual', at, n: now() });
    const d = await m.Dispatch.findOne({ where: { shipment_id: sh.id } });
    if (d && d.driver_id) await run("INSERT INTO driver_records (driver_id, dispatch_id, kind, status, data, created_at, updated_at) VALUES (:dr,:di,'state',:st,:data,:n,:n)", { dr: d.driver_id, di: d.id, st: DRIVER_STATE[status], data: JSON.stringify({ note: null, source: 'smart-alert' }), n: now() });
  } catch (e) { console.error('[smart-alert] trip sync failed', bookingId, e.message); }
}
/** Transporter changes the vehicle and/or driver after assignment (until DELIVERED): updates dispatch records and tells the old and the new driver. */
/** 179: copy the transporter / vehicle / driver of the offer onto the booking's Transportation Requirements and add a dated history entry, so Admin's booking page shows the assignment. Best effort. */
async function syncAssignmentToBooking(bookingId, action, opts) {
  try {
    const o = await one('SELECT transporter_id, vehicle_id, driver_id, booking_status FROM booking_offers WHERE booking_id = :b', { b: bookingId }); if (!o) return;
    const ex = await one('SELECT id FROM booking_transport_requirements WHERE booking_id = :b', { b: bookingId });
    if (ex) await run('UPDATE booking_transport_requirements SET transporter_id = :t, vehicle_id = :v, driver_id = :d, updated_at = :n WHERE booking_id = :b', { t: o.transporter_id || null, v: o.vehicle_id || null, d: o.driver_id || null, n: now(), b: bookingId });
    else await run('INSERT INTO booking_transport_requirements (booking_id, transporter_id, vehicle_id, driver_id, created_at, updated_at) VALUES (:b,:t,:v,:d,:n,:n)', { b: bookingId, t: o.transporter_id || null, v: o.vehicle_id || null, d: o.driver_id || null, n: now() });
    const v = o.vehicle_id ? await one('SELECT plate FROM vehicles WHERE id = :i', { i: o.vehicle_id }) : null; const d = o.driver_id ? await one('SELECT name FROM drivers WHERE id = :i', { i: o.driver_id }) : null; const tr = o.transporter_id ? await one('SELECT name FROM transporters WHERE id = :i', { i: o.transporter_id }) : null;
    if (opts && opts.historyOnlyIfNone && await one("SELECT id FROM booking_status_history WHERE booking_id = :b AND kind = 'assignment' LIMIT 1", { b: bookingId })) return;
    await run("INSERT INTO booking_status_history (booking_id, kind, from_status, to_status, action, remarks, user_name, user_role, created_at) VALUES (:b,'assignment',NULL,NULL,:a,:r,'Transporter app','transporter',:n)", { b: bookingId, a: action, r: [tr && `Transporter ${tr.name}`, v && `Vehicle ${v.plate}`, d && `Driver ${d.name}`, `Trip stage ${o.booking_status}`].filter(Boolean).join(' · ').slice(0, 500), n: now() });
  } catch (e) { console.error('[smart-alert] assignment sync failed', bookingId, e.message); }
}
/** Called when Admin opens a booking: if the offer has a transporter / vehicle / driver that Transportation Requirements lacks, or no assignment history exists, fill them in. Cheap, idempotent, best effort. */
async function healAssignment(bookingId) {
  const o = await one('SELECT transporter_id, vehicle_id, driver_id FROM booking_offers WHERE booking_id = :b', { b: bookingId }); if (!o || !o.transporter_id || (!o.vehicle_id && !o.driver_id)) return;
  const tr = await one('SELECT transporter_id, vehicle_id, driver_id FROM booking_transport_requirements WHERE booking_id = :b', { b: bookingId });
  const missing = !tr || (o.transporter_id && !tr.transporter_id) || (o.vehicle_id && !tr.vehicle_id) || (o.driver_id && !tr.driver_id);
  const hasHist = await one("SELECT id FROM booking_status_history WHERE booking_id = :b AND kind = 'assignment' LIMIT 1", { b: bookingId });
  if (missing || !hasHist) await syncAssignmentToBooking(bookingId, o.driver_id ? 'Driver assigned' : 'Vehicle assigned', { historyOnlyIfNone: !!hasHist || !missing });
}
/** Duty state the Driver app keeps (driver_records kind 'availability'): { driver_id: { on_duty, duty_changed_at } }. A driver who never switched on is off duty, as in the app. */
async function dutyMap(driverIds) {
  const ids = (driverIds || []).map(Number).filter(Boolean); const out = {}; ids.forEach((i) => { out[i] = { on_duty: false, duty_changed_at: null }; }); if (!ids.length) return out;
  for (const r of await q(`SELECT driver_id, data FROM driver_records WHERE kind = 'availability' AND driver_id IN (${ids.join(',')}) ORDER BY id`)) { const d = parseJ(r.data); out[r.driver_id] = { on_duty: d.online === true || d.online === 'true' || d.online === 1, duty_changed_at: d.changed_at || null }; }
  return out;
}
/** Admin or the owning transporter switches a driver on / off duty; the driver is told by push + in-app notice. Off duty is refused while a trip is picked up / in transit. */
async function setDutyByStaff(driverId, online, by, transporterId, userId) {
  const d = await one('SELECT id, name, status, transporter_id FROM drivers WHERE id = :i AND deleted_at IS NULL', { i: driverId }); if (!d) throw err(404, 'Driver not found.');
  if (transporterId && String(d.transporter_id) !== String(transporterId)) throw err(404, 'Driver not found.');
  if (online && ['Suspended', 'Inactive', 'Rejected'].includes(d.status)) throw err(409, `The driver is ${d.status.toLowerCase()} and cannot go on duty.`);
  if (!online && await one("SELECT id FROM booking_offers WHERE driver_id = :d AND booking_status IN ('PICKED_UP','IN_TRANSIT') LIMIT 1", { d: driverId })) throw err(409, 'The driver is on an active trip and cannot be switched off duty.');
  const data = JSON.stringify({ online: !!online, changed_at: new Date().toISOString(), changed_by: by });
  await logDuty(driverId, online, by, userId);
  const ex = await one("SELECT id, data FROM driver_records WHERE kind = 'availability' AND driver_id = :d ORDER BY id DESC LIMIT 1", { d: driverId });
  if (ex) await run('UPDATE driver_records SET data = :x, updated_at = :n WHERE id = :i', { x: JSON.stringify({ ...parseJ(ex.data), ...JSON.parse(data) }), n: now(), i: ex.id });
  else await run("INSERT INTO driver_records (driver_id, kind, status, data, created_at, updated_at) VALUES (:d,'availability','active',:x,:n,:n)", { d: driverId, x: data, n: now() });
  if (['Available', 'Off Duty', 'Active', 'Unavailable'].includes(d.status)) await run('UPDATE drivers SET status = :s, updated_at = :n WHERE id = :i', { s: online ? 'Available' : 'Off Duty', n: now(), i: driverId });
  const msg = online ? `${by} switched you on duty. You can receive trips again.` : `${by} switched you off duty. New assignments are paused.`;
  try { await run("INSERT INTO driver_records (driver_id, kind, status, ref, data, created_at, updated_at) VALUES (:d,'notification','unread',:r,:x,:n,:n)", { d: driverId, r: 'Duty status changed', x: JSON.stringify({ type: 'duty_changed', title: 'Duty status changed', body: msg, online: !!online }), n: now() }); } catch (e) { /* best effort */ }
  pushDriver(driverId, 'Duty status changed', msg, { notification_type: 'duty_changed', online: String(!!online) });
  if (!online) driverWentOffDuty(driverId);
  return { driver_id: driverId, on_duty: !!online, duty_changed_at: new Date().toISOString() };
}
/** Record an on / off duty switch in the driver's availability history (who, when, on or off). Skips a repeat of the last entry. Best effort. */
async function logDuty(driverId, online, by, userId) {
  try {
    const to = online ? 'On duty' : 'Off duty'; const last = await one("SELECT to_status FROM driver_availability_log WHERE driver_id = :d AND to_status IN ('On duty','Off duty') ORDER BY id DESC LIMIT 1", { d: driverId });
    if (last && last.to_status === to) return;
    await run('INSERT INTO driver_availability_log (driver_id, from_status, to_status, reason, user_id, created_at, updated_at) VALUES (:d,:f,:t,:r,:u,:n,:n)', { d: driverId, f: last ? last.to_status : null, t: to, r: `Switched ${online ? 'on' : 'off'} duty by ${by}`, u: userId || null, n: now() });
  } catch (e) { /* best effort */ }
}
/** One rule for drivers AND vehicles, so the two never disagree: what an open trip holds. A trip is over once its shipment is Delivered / Returned / Cancelled or its booking is cancelled, even if the offer or dispatch job was left behind.
 *  Holders read On Trip / Assigned; anyone who has had a trip and holds none reads Available. Manual states (Maintenance, Inactive, Suspended, Under Review ...) are never touched. Idempotent, best effort.
 *  Pass a transporterId to limit it to that fleet. */
async function healDriverStatuses(transporterId) {
  const live = (sid) => `NOT EXISTS (SELECT 1 FROM shipments sh WHERE sh.id = ${sid} AND (sh.deleted_at IS NOT NULL OR sh.status IN ('Delivered','Returned','Cancelled')))`;
  const offers = (col, states) => `SELECT o.${col} FROM booking_offers o JOIN bookings b ON b.id = o.booking_id WHERE o.${col} IS NOT NULL AND o.booking_status IN (${states}) AND b.deleted_at IS NULL AND b.status <> 'Cancelled' AND ${live('(SELECT MAX(x.id) FROM shipments x WHERE x.booking_id = o.booking_id AND x.deleted_at IS NULL)')}`;
  const trips = (col) => `SELECT p.${col} FROM dispatches p WHERE p.${col} IS NOT NULL AND p.status = 'Assigned' AND ${live('p.shipment_id')}`;
  const jobs = (col) => `SELECT j.${col} FROM dispatch_jobs j WHERE j.${col} IS NOT NULL AND j.status NOT IN ('Cancelled','Completed','Delivered') AND ${live('j.shipment_id')}`;
  const had = (col) => `SELECT ${col} FROM dispatches WHERE ${col} IS NOT NULL UNION SELECT ${col} FROM booking_offers WHERE ${col} IS NOT NULL UNION SELECT ${col} FROM dispatch_jobs WHERE ${col} IS NOT NULL`;
  const mine = transporterId ? ' AND transporter_id = :tid' : ''; const r = () => ({ n: now(), tid: transporterId || null });
  const started = "'DRIVER_ASSIGNED','PICKED_UP','IN_TRANSIT'";
  try {
    for (const [table, col] of [['drivers', 'driver_id'], ['vehicles', 'vehicle_id']]) {
      const holding = col === 'vehicle_id' ? `'VEHICLE_ASSIGNED',${started}` : started;
      await run(`UPDATE ${table} SET status = 'Available', updated_at = :n WHERE status IN ('On Trip','Assigned'${col === 'vehicle_id' ? ",'Allocated'" : ''}) AND deleted_at IS NULL${mine} AND id IN (${had(col)}) AND id NOT IN (${offers(col, holding)}) AND id NOT IN (${trips(col)}) AND id NOT IN (${jobs(col)})`, r());
    }
    await run(`UPDATE drivers SET status = CASE WHEN id IN (${offers('driver_id', "'PICKED_UP','IN_TRANSIT'")}) THEN 'On Trip' ELSE 'Assigned' END, updated_at = :n WHERE status IN ('Available','Off Duty','Active','Unavailable') AND deleted_at IS NULL${mine} AND (id IN (${offers('driver_id', started)}) OR id IN (${trips('driver_id')}))`, r());
    await run(`UPDATE vehicles SET status = 'On Trip', updated_at = :n WHERE status IN ('Available','Active') AND deleted_at IS NULL${mine} AND (id IN (${offers('vehicle_id', started)}) OR id IN (${trips('vehicle_id')}))`, r());
  } catch (e) { console.error('[smart-alert] driver / vehicle status sync failed', e.message); }
}
/** Control tower (item 140): Admin acts on a trip exception. acknowledge | note | notify_customer. Every action is logged in exception_actions with who and when. */
async function exceptionAction(eventId, body, ctx) {
  const ev = await one('SELECT id, event, booking_id FROM geofence_events WHERE id = :i', { i: eventId }); if (!ev) throw err(404, 'Exception not found.');
  const action = String((body && body.action) || ''); if (!['acknowledge', 'note', 'notify_customer'].includes(action)) throw err(422, 'Choose acknowledge, note or notify_customer.', { action: ['Unknown action.'] });
  const note = String((body && body.note) || '').trim().slice(0, 500);
  if ((action === 'note' || action === 'notify_customer') && note.length < 3) throw err(422, 'Please write a short note (at least 3 characters).', { note: ['Required.'] });
  if (action === 'notify_customer') { if (!ev.booking_id) throw err(409, 'This exception has no booking to notify the customer about.'); tellCustomer(ev.booking_id, 'TRIP_UPDATE', 'Update on your shipment', note); }
  const u = ctx && ctx.user || {};
  await run('INSERT INTO exception_actions (event_id, booking_id, action, note, user_id, user_name, created_at, updated_at) VALUES (:e,:b,:a,:n,:u,:un,:t,:t)', { e: eventId, b: ev.booking_id || null, a: action, n: note || null, u: u.id || null, un: u.name || null, t: now() });
  return { event_id: Number(eventId), action, acknowledged: action === 'acknowledge' ? true : undefined };
}
const OFF_DUTY_MSG = 'Driver is off duty. Ask the driver to go on duty before assigning a trip.';
async function requireOnDuty(driverId) { const m = await dutyMap([driverId]); if (!m[Number(driverId)].on_duty) throw err(422, OFF_DUTY_MSG, { driver_id: OFF_DUTY_MSG }); }
/** A driver switched off duty: for every smart-alert trip assigned to him that has not started (DRIVER_ASSIGNED), tell the owning transporter by push + in-app notice and note it in the booking history. Started trips keep the driver on duty. Best effort. */
async function driverWentOffDuty(driverId) {
  try {
    const d = await one('SELECT name FROM drivers WHERE id = :i', { i: driverId });
    for (const o of await q("SELECT booking_id, transporter_id FROM booking_offers WHERE driver_id = :d AND booking_status = 'DRIVER_ASSIGNED'", { d: driverId })) {
      const bk = await one('SELECT number FROM bookings WHERE id = :b', { b: o.booking_id });
      await notifyPartner(o.transporter_id, 'Driver went off duty', `${d ? d.name : 'Your driver'} went off duty but is assigned to booking ${bk ? bk.number : o.booking_id}, which has not started. Assign another driver or ask them to go on duty.`, { notification_type: 'driver_off_duty', booking_id: o.booking_id, driver_id: driverId, status: 'OFF_DUTY' });
      await run("INSERT INTO booking_status_history (booking_id, kind, action, remarks, user_name, user_role, created_at) VALUES (:b,'assignment','Driver went off duty',:r,'Driver app','driver',:n)", { b: o.booking_id, r: `${d ? d.name : 'Driver'} switched off duty before pickup`, n: now() });
    }
  } catch (e) { console.error('[smart-alert] off-duty notice failed', driverId, e.message); }
}
async function changeAssignment(transporterId, bookingId, b) {
  b = b || {}; const o = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: bookingId }); if (!o) throw err(404, 'No offer for this booking.');
  if (transporterId && String(o.transporter_id) !== String(transporterId)) throw err(403, 'This booking is not assigned to you.');
  if (await require('./SharedTrips').activeTripOf(bookingId)) throw Object.assign(err(409, 'This booking is on a shared trip; its vehicle and driver are those of the trip.'), { code: 'ON_SHARED_TRIP' });
  const i = tripIdx(o.booking_status); if (i < TRIP.indexOf('DRIVER_ASSIGNED') || i >= TRIP.indexOf('DELIVERED')) throw err(409, `Vehicle/driver can only be changed after the driver is assigned and before delivery (booking is ${o.booking_status}).`);
  const sets = []; const rp = { b: bookingId, n: now() }; const oldDriver = o.driver_id; const oldVehicle = o.vehicle_id; let newVehicle = o.vehicle_id; let newDriver = o.driver_id;
  if (b.vehicle_id && String(b.vehicle_id) !== String(o.vehicle_id)) {
    await require('./VehicleClasses').assertFits(bookingId, b.vehicle_id);
    if (transporterId) await assertVehicleSuitable(transporterId, bookingId, b.vehicle_id);
    const v = await one('SELECT id, status, verification_status, transporter_id FROM vehicles WHERE id = :i AND deleted_at IS NULL', { i: b.vehicle_id }); if (!v || (transporterId && String(v.transporter_id) !== String(transporterId))) throw err(422, 'That vehicle does not belong to you.', { vehicle_id: 'Invalid vehicle.' });
    if (v.verification_status !== 'Verified') throw err(422, `That vehicle is ${v.verification_status || 'not verified'}. Only ASHIA-verified vehicles can be assigned.`, { vehicle_id: 'Vehicle is not verified.' }); if (v.status && !['Available', 'Active'].includes(v.status)) throw err(409, `That vehicle is not free (${v.status}).`); sets.push('vehicle_id = :vid'); rp.vid = v.id; newVehicle = v.id;
  }
  if (b.driver_id && String(b.driver_id) !== String(o.driver_id)) {
    const d = await one('SELECT id, status, verification_status, transporter_id FROM drivers WHERE id = :i AND deleted_at IS NULL', { i: b.driver_id }); if (!d || (transporterId && String(d.transporter_id) !== String(transporterId))) throw err(422, 'That driver does not belong to you.', { driver_id: 'Invalid driver.' });
    if (d.verification_status !== 'Verified') throw err(422, `That driver is ${d.verification_status || 'not verified'}. Only ASHIA-verified drivers can be assigned.`, { driver_id: 'Driver is not verified.' }); if (d.status && !['Available', 'Active'].includes(d.status)) throw err(409, `That driver is not free (${d.status}).`); await requireOnDuty(d.id); sets.push('driver_id = :did'); rp.did = d.id; newDriver = d.id;
  }
  if (sets.length && await require('./AutoFlow').isAuto(bookingId)) await require('./AutoFlow').tripCheck(newVehicle, newDriver);
  if (!sets.length) throw err(422, 'Send a different vehicle_id and/or driver_id.', { vehicle_id: 'Nothing to change.' });
  await run(`UPDATE booking_offers SET ${sets.join(', ')}, updated_at = :n WHERE booking_id = :b`, rp);
  const m = require('./../models'); const sh = await m.Shipment.findOne({ where: { booking_id: bookingId } }); const bk = await m.Booking.findByPk(bookingId);
  if (sh) {
    for (const jb of await q("SELECT id FROM dispatch_jobs WHERE shipment_id = :s AND status NOT IN ('Cancelled','Completed')", { s: sh.id })) await require('./Dispatch').syncResources(jb.id, { vehicle_id: newVehicle, driver_id: newDriver }, {}).catch((e) => console.error('[smart-alert] dispatch sync failed:', e && e.message));
    await run('UPDATE dispatches SET vehicle_id = :v, driver_id = :d, updated_at = :n WHERE shipment_id = :s AND status = \'Assigned\'', { v: newVehicle, d: newDriver, n: now(), s: sh.id });
  }
  if (String(newVehicle) !== String(oldVehicle)) { await m.Vehicle.update({ status: 'Available' }, { where: { id: oldVehicle, status: 'On Trip' } }); await m.Vehicle.update({ status: 'On Trip' }, { where: { id: newVehicle } }); }
  if (String(newDriver) !== String(oldDriver)) {
    await m.Driver.update({ status: 'Available' }, { where: { id: oldDriver, status: 'On Trip' } }); await m.Driver.update({ status: 'On Trip' }, { where: { id: newDriver } });
    const d = sh ? await m.Dispatch.findOne({ where: { shipment_id: sh.id } }) : null; const aid = d ? d.id : '';
    pushDriver(oldDriver, 'Trip reassigned', `Booking ${bk ? bk.number : ''} was reassigned to another driver. It is no longer on your list.`, { type: 'trip_unassigned', assignment_id: aid, booking_id: bookingId, status: 'UNASSIGNED' });
    pushDriver(newDriver, 'New trip assigned', `You have a new trip: ${bk ? bk.origin : ''} to ${bk ? bk.destination : ''}.`, { type: 'trip_assigned', assignment_id: aid, booking_id: bookingId, status: o.booking_status });
  } else if (String(newVehicle) !== String(oldVehicle) && newDriver) {
    const d = sh ? await m.Dispatch.findOne({ where: { shipment_id: sh.id } }) : null;
    pushDriver(newDriver, 'Vehicle changed', `The vehicle for booking ${bk ? bk.number : ''} was changed.`, { type: 'trip_updated', assignment_id: d ? d.id : '', booking_id: bookingId, status: o.booking_status });
  }
  await syncAssignmentToBooking(bookingId, 'Vehicle / driver changed');
  await healDriverStatuses(o.transporter_id);
  tellCustomer(bookingId, o.booking_status, 'Booking update', 'The vehicle or driver for booking {n} was updated.');
  let warnings = []; if (String(newVehicle) !== String(oldVehicle)) { try { warnings = await vehicleReadinessWarnings(newVehicle); } catch (e) { /* warning only */ } }
  return { booking_status: o.booking_status, vehicle_id: newVehicle, driver_id: newDriver, ...(warnings.length ? { warnings } : {}) };
}

// ── trip + payout
const TRIP = ['CONFIRMED', 'VEHICLE_ASSIGNED', 'DRIVER_ASSIGNED', 'PICKED_UP', 'IN_TRANSIT', 'DELIVERED', 'COMPLETED'];
/** TRANSPORTER_ASSIGNED (bid selected by Admin) is the start of the trip flow, same position as CONFIRMED: no customer-payment gate. */
const tripIdx = (s) => TRIP.indexOf(s === 'TRANSPORTER_ASSIGNED' ? 'CONFIRMED' : s);
/** A warning (never a block) when the assigned vehicle is much bigger than the cargo needs: capacity over 4x the cargo weight and over 3x the vehicle the price assumed. */
/** Vehicle papers Dispatch will check before release (permit, insurance, fitness): the transporter hears about a gap when it assigns the vehicle, not at the release. */
async function vehicleReadinessWarnings(vehicleId) {
  const v = await one('SELECT plate, permit_details, insurance_expiry, fitness_expiry FROM vehicles WHERE id = :i', { i: vehicleId }); if (!v) return [];
  const today = new Date(); today.setHours(0, 0, 0, 0); const out = []; const gone = (d) => d && new Date(d).getTime() < today.getTime();
  if (!String(v.permit_details || '').trim()) out.push(`${v.plate}: permit details are missing. Add the permit in Vehicles, or Operations cannot release this trip for departure.`);
  if (!v.insurance_expiry) out.push(`${v.plate}: insurance is not recorded.`); else if (gone(v.insurance_expiry)) out.push(`${v.plate}: insurance has expired.`);
  if (!v.fitness_expiry) out.push(`${v.plate}: fitness certificate is not recorded.`); else if (gone(v.fitness_expiry)) out.push(`${v.plate}: fitness certificate has expired.`);
  return out;
}
async function vehicleSizeWarning(bookingId, vehicleId) {
  const v = await one('SELECT plate, type, capacity FROM vehicles WHERE id = :i', { i: vehicleId }); const cg = await one('SELECT weight, weight_unit FROM booking_cargo_details WHERE booking_id = :b', { b: bookingId });
  const m = v && String(v.capacity || '').trim().toLowerCase().match(/^([\d.,]+)\s*(kg|kgs|t|ton|tons|tonne|tonnes)?/); if (!m || !cg) return null;
  const n = Number(m[1].replace(',', '.')); const capKg = m[2] && !/^kg/.test(m[2]) ? n * 1000 : n; const w = Number(cg.weight) * (/^t/i.test(cg.weight_unit || '') ? 1000 : 1);
  if (!(capKg > 0) || !(w > 0) || capKg <= w * 4) return null;
  const tr = await one('SELECT vehicle_type, load_capacity_tonnes FROM booking_transport_requirements WHERE booking_id = :b', { b: bookingId }) || {};
  const hintKg = Number(tr.load_capacity_tonnes) > 0 ? Number(tr.load_capacity_tonnes) * 1000 : null; if (hintKg && capKg <= hintKg * 3) return null;
  return `${v.plate} (${v.type || 'vehicle'}, ${m[1]}${m[2] || ' kg'}) is much larger than this load needs (${Math.round(w)} kg${tr.vehicle_type ? `, booked as ${tr.vehicle_type}` : ''}). Check that this is the right vehicle.`;
}
async function advanceTrip(bookingId, status, transporterId, extra) {
  if (transporterId && !['VEHICLE_ASSIGNED', 'DRIVER_ASSIGNED'].includes(status)) throw Object.assign(err(403, 'Only the driver can move this trip, from the Driver app. You can assign the vehicle and the driver.'), { code: 'DRIVER_ONLY' });
  extra = extra || {};
  const o = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: bookingId }); if (!o) throw err(404, 'No offer for this booking.');
  if (transporterId && String(o.transporter_id) !== String(transporterId)) throw err(403, 'This booking is not assigned to you.');
  await require('./FreightAdminSync').assertTransporterConfirmed(bookingId);
  if (transporterId && (await require('./SharedTrips').load(bookingId)).shared) throw Object.assign(err(409, 'This is a shared booking. Add it to a shared trip (POST /partner/shared/trips) to assign the vehicle and driver.'), { code: 'USE_SHARED_TRIP' });
  const from = tripIdx(o.booking_status); const to = TRIP.indexOf(status);
  if (from >= TRIP.indexOf('DELIVERED') && status !== 'COMPLETED') throw Object.assign(err(409, 'This trip is already delivered. No further trip steps can be recorded.', { booking_status: o.booking_status }), { code: 'TRIP_ALREADY_DELIVERED' });
  if (from < 0) throw err(409, `This booking is ${o.booking_status}; it can only be moved after the customer has paid and it is CONFIRMED.`); if (to !== from + 1) throw err(409, `Cannot move from ${o.booking_status} to ${status}; the next step is ${TRIP[from + 1] || 'none'}.`);
  if (!status) throw err(422, 'status is required.', { status: 'Required.' });
  if ((transporterId || extra.source === 'Driver') && status === 'DELIVERED') {   // neither the transporter app nor the driver app can mark the trip delivered until the truck has reached the delivery point (Admin can still move a trip manually)
    const FG = require('./FleetGeo'); const ck = await FG.deliveryCheck(bookingId, (await settings()).arrival_radius_km);
    if (ck.checked && !ck.ok) throw Object.assign(err(409, FG.deliveryMessage(ck), { distance_m: ck.distance_m == null ? null : ck.distance_m, radius_m: ck.radius_m }), { code: 'NOT_AT_DELIVERY' });
  }
  const auto = await require('./AutoFlow').isAuto(bookingId);
  if (auto) {   // 121: no release approval; documents valid and vehicle / driver active are checked here
    if (status === 'VEHICLE_ASSIGNED') await require('./AutoFlow').tripCheck(extra.vehicle_id, null);
    else if (status === 'DRIVER_ASSIGNED') await require('./AutoFlow').tripCheck(o.vehicle_id, extra.driver_id);
    else if (transporterId && status === 'PICKED_UP') await require('./AutoFlow').tripCheck(o.vehicle_id, o.driver_id);
  }
  if (!auto && transporterId && (status === 'PICKED_UP' || status === 'IN_TRANSIT')) {   // the trip cannot start before Operations releases the dispatch (Admin > Dispatch Approval)
    const j = await one('SELECT j.status FROM dispatch_jobs j JOIN shipments s ON s.id = j.shipment_id WHERE s.booking_id = :b ORDER BY j.id DESC LIMIT 1', { b: bookingId }).catch(() => null);
    const released = j && ['Approved', 'Ready for Dispatch', 'Dispatched', 'In Transit', 'Delayed', 'Completed', 'Delivered'].includes(j.status);
    if (!released) { const rs = !j ? 'not_requested' : j.status === 'Pending Approval' ? 'pending' : j.status === 'Changes Requested' ? 'changes_requested' : 'not_requested'; throw Object.assign(err(409, 'This trip is not released yet. Operations has to approve the dispatch release before the trip can start.', { release_status: rs }), { code: 'DISPATCH_NOT_RELEASED' }); }
  }
  let setv = ''; const rp = { s: status, n: now(), b: bookingId };
  if (status === 'VEHICLE_ASSIGNED' && extra.vehicle_id) {
    await require('./VehicleClasses').assertFits(bookingId, extra.vehicle_id);
    const v = await one('SELECT id, status, verification_status, transporter_id FROM vehicles WHERE id = :i AND deleted_at IS NULL', { i: extra.vehicle_id }); if (!v || (transporterId && String(v.transporter_id) !== String(transporterId))) throw err(422, 'That vehicle does not belong to you.', { vehicle_id: 'Invalid vehicle.' });
    if (v.verification_status !== 'Verified') throw err(422, `That vehicle is ${v.verification_status || 'not verified'}. Only ASHIA-verified vehicles can be assigned.`, { vehicle_id: 'Vehicle is not verified.' }); if (v.status && !['Available', 'Active'].includes(v.status)) throw err(409, `That vehicle is not free (${v.status}).`); setv = ', vehicle_id = :vid'; rp.vid = v.id;
    if (transporterId) await assertVehicleSuitable(transporterId, bookingId, v.id);
  } else if (status === 'VEHICLE_ASSIGNED' && transporterId) throw err(422, 'vehicle_id is required.', { vehicle_id: 'Required.' });
  if (status === 'DRIVER_ASSIGNED' && extra.driver_id) {
    const d = await one('SELECT id, status, verification_status, transporter_id FROM drivers WHERE id = :i AND deleted_at IS NULL', { i: extra.driver_id }); if (!d || (transporterId && String(d.transporter_id) !== String(transporterId))) throw err(422, 'That driver does not belong to you.', { driver_id: 'Invalid driver.' });
    if (d.verification_status !== 'Verified') throw err(422, `That driver is ${d.verification_status || 'not verified'}. Only ASHIA-verified drivers can be assigned.`, { driver_id: 'Driver is not verified.' }); if (d.status && !['Available', 'Active'].includes(d.status)) throw err(409, `That driver is not free (${d.status}).`); await requireOnDuty(d.id); setv = ', driver_id = :did'; rp.did = d.id;
  } else if (status === 'DRIVER_ASSIGNED' && transporterId) throw err(422, 'driver_id is required.', { driver_id: 'Required.' });
  await run(`UPDATE booking_offers SET booking_status = :s${setv}, updated_at = :n WHERE booking_id = :b`, rp);
  if (status === 'DELIVERED') await run("UPDATE booking_offers SET payout_status = 'PENDING' WHERE booking_id = :b AND payout_status = 'PENDING'", { b: bookingId });
  const TELL = { VEHICLE_ASSIGNED: 'A vehicle was assigned to booking {n}.', DRIVER_ASSIGNED: 'A driver was assigned to booking {n}.', PICKED_UP: 'Your goods for booking {n} were picked up.', IN_TRANSIT: 'Booking {n} is in transit.', DELIVERED: 'Booking {n} was delivered.' };
  if (TELL[status]) tellCustomer(bookingId, status, 'Booking update', TELL[status], ['PICKED_UP', 'IN_TRANSIT', 'DELIVERED'].includes(status) ? 'trip_milestone' : undefined);
  const cur = await one('SELECT booking_status, vehicle_id, driver_id FROM booking_offers WHERE booking_id = :b', { b: bookingId });
  if (status === 'DELIVERED') {   // trip over: complete the dispatch and free the vehicle and driver
    try { const m = require('./../models'); const sh = await m.Shipment.findOne({ where: { booking_id: bookingId } }); if (sh) await m.Dispatch.update({ status: 'Completed', completed_at: new Date() }, { where: { shipment_id: sh.id, status: 'Assigned' } }); } catch (e) { console.error('[smart-alert] delivery cleanup failed', bookingId, e.message); }
  }
  if (status === 'DELIVERED' || status === 'COMPLETED') { try { await require('./Dispatch').completeForBooking(bookingId, {}); } catch (e) { console.error('[smart-alert] dispatch release failed', bookingId, e.message); } }   // free the vehicle and driver and end the allocation now
  await syncTripRecords(bookingId, status, extra);
  await healDriverStatuses(o.transporter_id);
  await require('./TripControl').noteOffer(bookingId, status, transporterId ? 'transporter' : extra.source === 'Driver' ? 'driver' : 'staff');   // one trip stage for all apps (never backwards)
  if (status === 'VEHICLE_ASSIGNED') await syncAssignmentToBooking(bookingId, 'Vehicle assigned'); else if (status === 'DRIVER_ASSIGNED') await syncAssignmentToBooking(bookingId, 'Driver assigned'); else if (TELL[status]) await run("INSERT INTO booking_status_history (booking_id, kind, action, remarks, user_name, user_role, created_at) VALUES (:b,'assignment',:a,:rm,:un,:ur,:n)", { b: bookingId, a: `Trip ${status.replace('_', ' ').toLowerCase()}`, n: now(), ...(transporterId ? { rm: null, un: 'Transporter app', ur: 'transporter' } : extra && (extra.actor === 'driver' || extra.source === 'Driver') ? { rm: null, un: 'Driver app', ur: 'driver' } : { rm: extra && extra.reason ? `Admin override: ${String(extra.reason).slice(0, 300)}` : 'Moved manually by staff.', un: 'Admin (manual)', ur: 'admin' }) }).catch(() => {});
  let warnings = [];
  if (status === 'VEHICLE_ASSIGNED' && rp.vid) { try { for (const w of await vehicleReadinessWarnings(rp.vid)) { warnings.push(w); await run("INSERT INTO booking_status_history (booking_id, kind, action, remarks, user_name, user_role, created_at) VALUES (:b, 'assignment', 'Vehicle papers incomplete', :r, 'System', 'system', :n)", { b: bookingId, r: w, n: now() }).catch(() => {}); } } catch (e) { /* warning only */ } }
  if (status === 'VEHICLE_ASSIGNED' && rp.vid) { try { const w = await vehicleSizeWarning(bookingId, rp.vid); if (w) { warnings.push(w); await run("INSERT INTO booking_status_history (booking_id, kind, action, remarks, user_name, user_role, created_at) VALUES (:b, 'assignment', 'Vehicle size warning', :r, 'System', 'system', :n)", { b: bookingId, r: w, n: now() }).catch(() => {}); } } catch (e) { /* warning only */ } }
  let link = null;
  if (status === 'DRIVER_ASSIGNED') {
    let why = null; try { link = await linkDispatch(bookingId); if (!link) why = 'The trip could not be created for the driver.'; } catch (e) { console.error('[smart-alert] dispatch link failed', bookingId, e.message); why = e.message || 'The trip could not be created for the driver.'; }
    if (!link) {   // 148(a): do not move on with a driver who cannot see the trip: undo the step, tell Admin, fail with a clear message so the transporter can retry
      await run('UPDATE booking_offers SET booking_status = :s, driver_id = :d, updated_at = :n WHERE booking_id = :b', { s: o.booking_status, d: o.driver_id || null, n: now(), b: bookingId });
      notifyAdmins('Driver trip link failed', `Booking ${bookingId}: assigning the driver failed (${why}). The booking stays at ${o.booking_status}; ask the transporter to retry or assign from Dispatch.`, bookingId);
      throw err(502, 'We could not create the trip for the driver, so the assignment was not saved. Please try again in a moment; ASHIA has been told.', { driver_id: 'Trip link failed.' });
    }
  }
  return { booking_status: cur.booking_status, vehicle_id: cur.vehicle_id, driver_id: cur.driver_id, assignment_id: link ? link.assignment_id : null, dispatch_linked: !!link, ...(warnings.length ? { warnings } : {}) };
}
/** Admin verifies delivery => payout ELIGIBLE (unless held). Then PROCESSING -> PAID / FAILED, or ON_HOLD for disputes. */
/** Edit only the transporter payout of an awarded booking (until it is paid). A payout at or above the customer price needs confirm_payout_above_price. */
async function setPayout(bookingId, b, ctx) {
  b = b || {}; const uid = ctx && ctx.user ? ctx.user.id : null;
  const o = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: bookingId }); if (!o || !(Number(o.transporter_id) > 0)) throw err(404, 'This booking has no awarded transporter yet.');
  if (['PAID', 'SETTLED'].includes(String(o.payout_status || '').toUpperCase())) throw err(409, 'The payout is already paid and can no longer be edited.');
  if (await require('./Earnings').snapshotOf(bookingId)) throw err(409, 'This payout comes from the commission calculation and cannot be edited.');
  const payout = num(b.transporter_payout); if (!(payout > 0)) throw err(422, 'Transporter payout must be greater than zero.', { transporter_payout: 'Enter an amount greater than zero.' });
  const price = Number(o.customer_price);
  if (payout >= price && !(b.confirm_payout_above_price === true || b.confirm_payout_above_price === 'true')) { const e = err(409, `The payout (${payout}) is at or above the customer price (${price}). Confirm to save it anyway.`, { transporter_payout: 'At or above the customer price.' }); e.code = 'PAYOUT_NOT_BELOW_PRICE'; throw e; }
  const m = calc(price, payout, Number(o.tax_amount || 0)); const reason = String(b.reason || '').slice(0, 255) || null;
  await sequelize.transaction(async (t) => {
    await run('UPDATE booking_offers SET transporter_payout = :po, margin_amount = :ma, margin_pct = :mp, updated_at = :n WHERE booking_id = :b', { po: payout, ma: m.margin_amount, mp: m.margin_pct, n: now(), b: bookingId }, t);
    await run('INSERT INTO pricing_audit_logs (booking_id, action, old_price, new_price, old_payout, new_payout, reason, admin_id, created_at, updated_at) VALUES (:b,:a,:p,:p,:opo,:npo,:r,:u,:n,:n)', { b: bookingId, a: 'payout_changed', p: price, opo: o.transporter_payout, npo: payout, r: reason, u: uid, n: now() }, t);
  });
  return { booking_id: Number(bookingId), customer_price: price, transporter_payout: payout, margin_amount: m.margin_amount, margin_pct: m.margin_pct, below_price: payout < price };
}
async function payoutAction(bookingId, action, b) {
  const o = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: bookingId }); if (!o) throw err(404, 'No offer for this booking.');
  const cur = o.payout_status; const set = (s, extra) => run(`UPDATE booking_offers SET payout_status = :s, ${extra || ''} updated_at = :n WHERE booking_id = :b`, { s, n: now(), b: bookingId });
  const bad = () => { throw err(409, `Cannot ${action} a payout that is ${cur}.`); };
  const E = require('./Earnings');
  if (await E.snapshotOf(bookingId)) {   // customer-selected booking: delivery verification releases the ledger balance; money leaves only through withdrawals
    if (['initiate', 'mark_paid', 'mark_failed'].includes(action)) throw err(409, 'This booking is settled through the transporter wallet: process the withdrawal request instead.');
    if (action === 'hold' && (await E.isReleased(bookingId))) throw err(409, 'Earnings are already released to the transporter.');
    if (action === 'verify_delivery') {
      if (!['DELIVERED', 'COMPLETED'].includes(o.booking_status)) throw err(409, 'Delivery proof must be submitted first.'); if (cur === 'ON_HOLD') bad();
      if (o.payment_status !== 'FULLY_PAID' && o.payment_status !== 'PARTIALLY_REFUNDED') throw err(409, 'The customer has not paid this booking in full.');
      await E.release(bookingId);
      await run("UPDATE booking_offers SET booking_status = 'COMPLETED', payout_status = 'ELIGIBLE', updated_at = :n WHERE booking_id = :b", { n: now(), b: bookingId });
      return adminOffer(bookingId);
    }
  }
  if (action === 'verify_delivery') { if (o.booking_status !== 'DELIVERED') throw err(409, 'Delivery proof must be submitted first.'); if (cur === 'ON_HOLD') bad(); await run("UPDATE booking_offers SET booking_status = 'COMPLETED', payout_status = 'ELIGIBLE', updated_at = :n WHERE booking_id = :b", { n: now(), b: bookingId }); }
  else if (action === 'hold') { if (cur === 'PAID') bad(); await run("UPDATE booking_offers SET payout_status = 'ON_HOLD', hold_reason = :hr, updated_at = :n WHERE booking_id = :b", { hr: b && b.reason ? String(b.reason).slice(0, 255) : null, n: now(), b: bookingId }); }
  else if (action === 'release_hold') { if (cur !== 'ON_HOLD') bad(); await set(o.booking_status === 'COMPLETED' ? 'ELIGIBLE' : 'PENDING', 'hold_reason = NULL,'); }
  else if (action === 'initiate') { if (!['ELIGIBLE', 'FAILED'].includes(cur)) bad(); await set('PROCESSING'); }
  else if (action === 'mark_paid') { if (cur !== 'PROCESSING') bad(); if (!b || !b.reference) throw err(422, 'Settlement reference required.', { reference: 'Required.' }); await run("UPDATE booking_offers SET payout_status = 'PAID', payout_reference = :r, updated_at = :n WHERE booking_id = :b", { r: String(b.reference).slice(0, 80), n: now(), b: bookingId }); }
  else if (action === 'mark_failed') { if (cur !== 'PROCESSING') bad(); await set('FAILED'); }
  else throw err(422, 'Unknown payout action.');
  return adminOffer(bookingId);
}

/** Tell admins (one row per admin-type user in `notifications`-free portal feed: action_log) so the portal shows it; also console-log for ops. */
/** 163: tell Admin an extra charge awaits a decision. */
async function notifyAdminsExtraCharge(bookingId, type, amount) { return notifyAdmins('Extra charge to approve', `A driver raised a ${String(type).replace('_', ' ')} charge of ${amount}${bookingId ? ` on booking ${bookingId}` : ''}. Review it in the booking.`, bookingId || null); }
const parseJ = (v) => { if (v && typeof v === 'object') return v; try { return JSON.parse(v || '{}'); } catch (e) { return {}; } };
/** Admin: extra charges raised by drivers, for one booking or all pending. */
async function extraCharges(bookingId) {
  const rows = await q("SELECT r.id, r.status, r.data, r.driver_id, r.dispatch_id, r.created_at, d.name driver_name FROM driver_records r LEFT JOIN drivers d ON d.id = r.driver_id WHERE r.kind = 'extra_charge' ORDER BY r.id DESC LIMIT 300");
  return rows.map((r) => ({ id: r.id, status: r.status, driver_id: r.driver_id, driver_name: r.driver_name, dispatch_id: r.dispatch_id, created_at: r.created_at, ...parseJ(r.data) })).filter((x) => !bookingId || String(x.booking_id) === String(bookingId));
}
/** Transporter: extra charges raised by its own drivers on its own bookings, with status. Shows the amount raised and the payout part that was approved; never the customer price or margin. */
async function extraChargesForTransporter(transporterId, bookingId) {
  const mine = await q('SELECT booking_id FROM booking_offers WHERE transporter_id = :t', { t: transporterId }); const ids = new Set(mine.map((x) => String(x.booking_id)));
  const rows = await q("SELECT r.id, r.status, r.data, r.created_at, d.name driver_name FROM driver_records r LEFT JOIN drivers d ON d.id = r.driver_id WHERE r.kind = 'extra_charge' ORDER BY r.id DESC LIMIT 300");
  return rows.map((r) => { const d = parseJ(r.data); return { id: r.id, booking_id: d.booking_id || null, type: d.type, amount: d.amount, currency: d.currency || null, note: d.note || null, waiting_minutes: d.waiting_minutes ?? null, driver_name: r.driver_name, status: r.status, decision_reason: d.decision_reason || null, added_to_payout: Number(d.applied_to_payout || 0), created_at: r.created_at }; })
    .filter((x) => x.booking_id && ids.has(String(x.booking_id)) && (!bookingId || String(x.booking_id) === String(bookingId)));
}
/** Admin decides one extra charge. Approving may add it to the customer price and/or the transporter payout (both optional, both explicit); nothing changes before that. */
async function decideExtraCharge(id, b, ctx) {
  b = b || {}; const r = await one("SELECT * FROM driver_records WHERE id = :i AND kind = 'extra_charge'", { i: id }); if (!r) throw err(404, 'Extra charge not found.');
  if (r.status !== 'pending') throw err(409, `This charge is already ${r.status}.`);
  const dec = String(b.decision || '').toLowerCase(); if (!['approve', 'reject'].includes(dec)) throw err(422, 'decision must be approve or reject.', { decision: 'approve or reject' });
  const reason = String(b.reason || '').trim(); if (dec === 'reject' && reason.length < 3) throw err(422, 'A reason is required to reject.', { reason: 'Required.' });
  const d = parseJ(r.data); const amt = Number(d.amount); const uid = ctx && ctx.user ? ctx.user.id : null; const out = { applied_to_price: 0, applied_to_payout: 0 };
  await sequelize.transaction(async (t) => {
    if (dec === 'approve' && d.booking_id) {
      const o = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: d.booking_id }, t);
      const toPrice = b.add_to_customer_price === true ? r2(num(b.customer_amount) > 0 ? num(b.customer_amount) : amt) : 0; const toPayout = b.add_to_payout === true ? r2(num(b.payout_amount) > 0 ? num(b.payout_amount) : amt) : 0;
      if ((toPrice || toPayout) && !o) throw err(409, 'This booking has no smart-alert offer to adjust.');
      if (toPrice || toPayout) {
        const np = r2(Number(o.customer_price) + toPrice); const npo = r2(Number(o.transporter_payout) + toPayout); const m = calc(np, npo, Number(o.tax_amount || 0));
        await run('UPDATE booking_offers SET customer_price = :p, transporter_payout = :po, margin_amount = :ma, margin_pct = :mp, updated_at = :n WHERE booking_id = :b', { p: np, po: npo, ma: m.margin_amount, mp: m.margin_pct, n: now(), b: d.booking_id }, t);
        await run('INSERT INTO pricing_audit_logs (booking_id, action, old_price, new_price, old_payout, new_payout, reason, admin_id, created_at, updated_at) VALUES (:b,:a,:op,:np,:opo,:npo,:r,:u,:n,:n)', { b: d.booking_id, a: 'extra_charge_approved', op: o.customer_price, np, opo: o.transporter_payout, npo, r: `${d.type} ${amt}: ${reason || 'approved'}`.slice(0, 255), u: uid, n: now() }, t);
        out.applied_to_price = toPrice; out.applied_to_payout = toPayout;
      }
    }
    await run('UPDATE driver_records SET status = :s, data = :d, updated_at = :n WHERE id = :i', { s: dec === 'approve' ? 'approved' : 'rejected', d: JSON.stringify({ ...d, decision_reason: reason || null, decided_by: uid, decided_at: new Date().toISOString(), ...out }), n: now(), i: id }, t);
  });
  if (r.driver_id) pushDriver(r.driver_id, dec === 'approve' ? 'Extra charge approved' : 'Extra charge rejected', `Your ${String(d.type).replace('_', ' ')} charge of ${amt} was ${dec === 'approve' ? 'approved' : 'rejected'}${reason ? ': ' + reason : ''}.`, { type: 'extra_charge_' + (dec === 'approve' ? 'approved' : 'rejected'), entity: 'extra_charge', entity_id: id, booking_id: d.booking_id || '', status: dec });
  return { id: Number(id), status: dec === 'approve' ? 'approved' : 'rejected', ...out };
}
async function notifyAdmins(title, body, bookingId) {
  try { await run('INSERT INTO action_log (user_id, label, page, event, context, created_at, updated_at) VALUES (NULL, :l, :p, :e, :c, :n, :n)', { l: String(title).slice(0, 120), p: 'smart-alert', e: 'admin_attention', c: `${body} (booking ${bookingId})`.slice(0, 190), n: now() }); } catch (e) { /* best effort */ }
  console.warn('[smart-alert] admin attention:', title, '-', body, 'booking', bookingId);
}
/** Bell items for the Admin top bar: smart-alert items that need attention (last 3 days). Shape: [title, text, date, colour, icon, link]. */
async function bellItems(u) {
  try {
    if (!u) return []; const since = new Date(Date.now() - 3 * 864e5);
    const rows = await q("SELECT label, context, created_at FROM action_log WHERE page = 'smart-alert' AND event = 'admin_attention' AND created_at >= :s ORDER BY id DESC LIMIT 8", { s: since });
    const awarded = new Set((await q('SELECT booking_id FROM booking_offers WHERE transporter_id IS NOT NULL')).map((o) => String(o.booking_id)));
    // a "no quotation" alert is stale once the booking has been awarded
    const live = rows.filter((r) => { const m = /\(booking (\d+)\)\s*$/.exec(r.context || ''); return !(r.label === 'No quotation received' && m && awarded.has(m[1])); });
    const Bd = require('./Bidding'); const mk = (c) => String(c || '').replace(/\s*\[q\d+v\d+\]/, '');   // the revision marker is for links only
    return Promise.all(live.map(async (r) => {
      const m = /\(booking (\d+)\)\s*$/.exec(r.context || ''); let link = m ? '/admin/bookings/booking-details/' + m[1] : '/admin/bookings';
      if (m && /quotation/i.test(r.label || '')) { const rv = await Bd.revisionFor(m[1], r.context, r.created_at); link += (rv ? '?quotation=' + rv.quotation_id + '&version=' + rv.version : '') + '#bid-card'; }
      if (m && /inspection/i.test(r.label || '')) link += '#sa-insp';
      return [r.label, mk(r.context), r.created_at ? new Date(r.created_at).toISOString().slice(0, 10) : '', 'red', 'bell', link];
    }));
  } catch (e) { return []; }
}
/** Admin QA: create a test booking at one transporter's location and alert only that transporter (ring, quotation and trip screens can then be used). */
async function sendTestAlert(transporterId, b, ctx) {
  b = b || {}; const tr = await one('SELECT * FROM transporters WHERE id = :id AND deleted_at IS NULL', { id: transporterId }); if (!tr) throw err(404, 'Transporter not found.');
  const loc = locationOf(tr, await settings()) || (validCoord(num(tr.base_lat), num(tr.base_lng)) ? { lat: num(tr.base_lat), lng: num(tr.base_lng), source: 'base', at: null } : null);
  if (!loc) throw err(422, 'This transporter has no valid location. Set a base or live location first.', { transporter_id: 'No location.' });
  const cust = await one('SELECT id FROM customers ORDER BY id LIMIT 1'); if (!cust) throw err(422, 'No customer exists to attach the test booking to.');
  const num0 = `TST-${Date.now().toString(36).toUpperCase()}`; const n = now(); const pd = b.pickup_date || new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
  await run("INSERT INTO bookings (number, customer_id, service, origin, destination, pickup_date, amount, status, cargo_description, weight_kg, created_at, updated_at) VALUES (:n,:c,:sv,:o,:d,:pd,0,'Approved',:cd,:w,:t,:t)", { n: num0, c: cust.id, sv: String(b.goods_type || 'General cargo').slice(0, 40), o: String(b.origin || 'Test pickup').slice(0, 80), d: String(b.destination || 'Test destination').slice(0, 80), pd, cd: 'TEST BOOKING - created from the admin portal', w: num(b.weight_kg) > 0 ? num(b.weight_kg) : 1000, t: n });
  const bk = await one('SELECT id FROM bookings WHERE number = :n', { n: num0 });
  await run("INSERT INTO booking_addresses (booking_id, type, city, address, latitude, longitude, created_at, updated_at) VALUES (:b,'Pickup',:c,:a,:la,:lo,:t,:t)", { b: bk.id, c: String(b.origin || 'Test pickup').slice(0, 80), a: 'Test pickup address', la: loc.lat, lo: loc.lng, t: n });
  const cfg = await settings(); const hours = num(b.quote_hours) > 0 ? num(b.quote_hours) : cfg.quote_hours;
  await run("INSERT INTO booking_distributions (booking_id, seq, radius_km, pickup_lat, pickup_lng, status, matched_count, quote_deadline, trigger_type, note, created_by, started_at, created_at, updated_at) VALUES (:b,1,:r,:la,:lo,'MATCHING',1,:dl,'test','Admin test alert',:u,:t,:t,:t)", { b: bk.id, r: cfg.radius_km, la: loc.lat, lo: loc.lng, dl: new Date(Date.now() + hours * 3600000), u: ctx && ctx.user ? ctx.user.id : null, t: n });
  const d = await one('SELECT id FROM booking_distributions WHERE booking_id = :b AND seq = 1', { b: bk.id });
  await run("INSERT INTO booking_distribution_recipients (distribution_id, booking_id, transporter_id, distance_km, location_source, location_updated_at, eligible, status, created_at, updated_at) VALUES (:d,:b,:t,0,:src,:at,:y,'CREATED',:n,:n)", { d: d.id, b: bk.id, t: transporterId, src: loc.source, at: loc.at, y: true, n });
  await run("INSERT INTO booking_offers (booking_id, transporter_id, customer_price, transporter_payout, margin_amount, margin_pct, booking_status, customer_status, created_at, updated_at) VALUES (:b,0,0,0,0,0,'WAITING_FOR_QUOTATIONS','NONE',:n,:n)", { b: bk.id, n });
  const full = await bookingOf(bk.id); const sent = await notifyRecipients(d.id, full, { lat: loc.lat, lng: loc.lng }, 'New goods booking available', `A booking from ${full.origin} to ${full.destination} is available near your operating location. Open the app to review and submit a quotation.`);
  await run('UPDATE booking_distributions SET status = :s, notified_count = :c, completed_at = :n, updated_at = :n WHERE id = :id', { s: sent ? 'COMPLETED' : 'PARTIALLY_FAILED', c: sent, n, id: d.id });
  return { booking_id: bk.id, number: num0, distribution_id: d.id, notified: sent };
}
/** Cross-track distance (km) from a point to the straight line A-B, clamped to the segment (small-area equirectangular maths). */
function distToSegmentKm(p, a, b) {
  const k = Math.cos(toRad((a.lat + b.lat) / 2)); const X = (pt) => [pt.lng * 111.19 * k, pt.lat * 111.19]; const [px, py] = X(p); const [ax, ay] = X(a); const [bx, by] = X(b);
  const dx = bx - ax; const dy = by - ay; const L = dx * dx + dy * dy; const t = L ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L)) : 0; return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
/** Route plan for a confirmed booking, for the selected transporter only (no price/margin): pickup, depots near the straight-line corridor, delivery. */
async function routePlan(transporterId, bookingId) {
  const o = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: bookingId }); if (!o || String(o.transporter_id) !== String(transporterId)) throw err(404, 'Booking not found.');
  if (tripIdx(o.booking_status) < 0) throw err(409, 'The route plan is available once the booking is CONFIRMED.');
  const pa = await one("SELECT address, city, latitude, longitude FROM booking_addresses WHERE booking_id = :b AND type = 'Pickup'", { b: bookingId }); const da = await one("SELECT address, city, latitude, longitude FROM booking_addresses WHERE booking_id = :b AND type = 'Delivery'", { b: bookingId });
  const bk = await bookingOf(bookingId); const P = pa && validCoord(num(pa.latitude), num(pa.longitude)) ? { lat: num(pa.latitude), lng: num(pa.longitude) } : null; const D = da && validCoord(num(da.latitude), num(da.longitude)) ? { lat: num(da.latitude), lng: num(da.longitude) } : null;
  const corridor = 10;
  const TC = require('./TripControl'); const st = await TC.stageOf(bookingId); const sIdx = TC.KEY.indexOf(st.stage); const left = sIdx >= TC.KEY.indexOf('loaded'); const arrived = sIdx >= TC.KEY.indexOf('delivered');
  const at = {}; for (const e of await q("SELECT stage, occurred_at FROM trip_stage_events WHERE booking_id = :b AND kind = 'move'", { b: bookingId })) at[e.stage] = new Date(e.occurred_at).toISOString();
  const seen = {}; for (const e of await q("SELECT g.depot_id, g.occurred_at FROM geofence_events g JOIN dispatches p ON p.id = g.dispatch_id JOIN shipments s ON s.id = p.shipment_id WHERE s.booking_id = :b AND g.event = 'enter'", { b: bookingId }).catch(() => [])) seen[e.depot_id] = new Date(e.occurred_at).toISOString();
  const cps = []; const push = (c) => cps.push({ order: cps.length + 1, planned_from: null, planned_to: null, reached_at: null, ...c });
  push({ id: 'pickup', kind: 'pickup', name: (pa && pa.city) || bk.origin, latitude: P ? P.lat : null, longitude: P ? P.lng : null, radius_m: 200, status: left ? 'REACHED' : 'WAITING', reached_at: at.loaded || null });
  if (P && D) for (const d of await q('SELECT id, name, type, lat, lng, radius_m FROM partner_depots WHERE transporter_id = :t AND deleted_at IS NULL AND COALESCE(admin_status, \'Unverified\') <> \'Disabled\'', { t: transporterId }).catch(() => [])) {
    if (distToSegmentKm({ lat: num(d.lat), lng: num(d.lng) }, P, D) <= corridor) push({ id: `depot-${d.id}`, kind: ['border', 'fuel'].includes(d.type) ? d.type : 'depot', name: d.name, latitude: num(d.lat), longitude: num(d.lng), radius_m: Number(d.radius_m), status: seen[d.id] ? 'REACHED' : arrived ? 'SKIPPED' : 'WAITING', reached_at: seen[d.id] || null, _d: distanceKm(P.lat, P.lng, num(d.lat), num(d.lng)) });
  }
  cps.sort((x, y) => (x.kind === 'pickup' ? -1 : y.kind === 'pickup' ? 1 : (x._d || 0) - (y._d || 0))); cps.forEach((c, i) => { c.order = i + 1; delete c._d; });
  push({ id: 'delivery', kind: 'delivery', name: (da && da.city) || bk.destination, latitude: D ? D.lat : null, longitude: D ? D.lng : null, radius_m: 200, status: arrived ? 'REACHED' : 'WAITING', reached_at: at.delivered || null });
  const priced = await routeKm(bookingId); const straight = P && D ? Math.round(distanceKm(P.lat, P.lng, D.lat, D.lng) * 10) / 10 : null;   // one distance everywhere: the priced route km when there is one, else the straight line
  return { booking_id: Number(bookingId), distance_km: priced || straight, route_distance_km: priced, straight_line_km: straight, distance_basis: priced ? 'priced_route' : 'straight_line', corridor_width_km: corridor, checkpoints: cps };
}
let timer = null;
/** Every minute: close expired quotation windows and tell admins. Disabled in tests / by DISABLE_HEARTBEAT=1. */
function startScheduler() {
  if (timer || process.env.DISABLE_HEARTBEAT === '1' || process.env.DB_DIALECT === 'sqlite') return;
  timer = setInterval(() => { expireDue().catch((e) => console.error('[smart-alert] expireDue', e.message)); require('./AutoFlow').sweepDelivered().catch((e) => console.error('[auto-flow] sweep', e.message)); require('./TripGeo').sweep().catch((e) => console.error('[trip-geo] sweep', e.message)); }, 60000); if (timer.unref) timer.unref();
}
/** Driver milestone for an assigned trip: PICKED_UP | IN_TRANSIT | DELIVERED, recorded as a tracking event and applied to the booking when it belongs to this driver. */
async function driverMilestone(driverId, bookingId, b) {
  const st = String((b && b.status) || '').toUpperCase(); if (!['PICKED_UP', 'IN_TRANSIT', 'DELIVERED'].includes(st)) throw err(422, 'status must be PICKED_UP, IN_TRANSIT or DELIVERED.', { status: 'Invalid.' });
  if (!bookingId) throw err(404, 'This trip is not linked to a booking.');
  const o = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: bookingId }); if (!o || String(o.driver_id) !== String(driverId)) throw err(403, 'This booking is not assigned to you.');
  const out = await advanceTrip(bookingId, st, null, { ...b, source: 'Driver' });   // next step only; also writes the tracking event and the driver's trip state
  if (Number(o.transporter_id) > 0) await notifyPartner(o.transporter_id, 'Trip update', `The driver marked the trip as ${st.replace('_', ' ').toLowerCase()}.`, { notification_type: 'trip_update', booking_id: bookingId, status: st });   // the customer is told inside advanceTrip
  return out;
}
/** After-commit hook for booking approval: start the distribution in the background so the admin never waits on push dispatch. */
function distributeAfterApproval(bookingId, ctx) {
  setImmediate(async () => {
    // Quotation -> bidding workflow: transporters are NEVER alerted on approval; the admin publishes a bid after the customer accepted the quotation.
    try { if (await require('./Bidding').isRequired()) return; } catch (e) { console.error('[bidding] gate check failed', e.message); return; } distribute(bookingId, {}, ctx).catch((e) => console.error('[smart-alert] distribution failed', bookingId, e.message)); });
}
/** Close quotation windows past their deadline: recipients without a quote -> EXPIRED, open quotes -> EXPIRED. Returns the bookings needing admin attention. */
async function expireDue() {
  try { await require('./Bidding').expireBids(); } catch (e) { console.error('[bidding] expire failed', e.message); }
  try { await require('./Bidding').republishUnalerted(); } catch (e) { console.error('[bidding] republish failed', e.message); }
  try { await require('./Bidding').widenLocal(); } catch (e) { console.error('[bidding] local widening failed', e.message); }
  const due = await q("SELECT id, booking_id FROM booking_distributions WHERE quote_deadline < :n AND status IN ('COMPLETED','PARTIALLY_FAILED')", { n: now() }); const out = [];
  for (const d of due) {
    const had = await one("SELECT COUNT(*) n FROM smart_quotations WHERE booking_id = :b AND status IN ('SUBMITTED','UNDER_REVIEW','SHORTLISTED')", { b: d.booking_id });
    // 172(4): tell every transporter who did not quote that the booking has closed for quotations
    for (const x of await q("SELECT transporter_id FROM booking_distribution_recipients WHERE distribution_id = :d AND status IN ('CREATED','QUEUED','SENT','DELIVERED','VIEWED')", { d: d.id })) notifyPartner(x.transporter_id, 'Booking closed', 'The quotation deadline for this booking has passed. It is no longer open for quotations.', { notification_type: 'booking_closed', type: 'booking_closed', booking_id: d.booking_id, status: 'EXPIRED' });
    await run("UPDATE booking_distribution_recipients SET status = 'EXPIRED', updated_at = :n WHERE distribution_id = :d AND status IN ('CREATED','QUEUED','SENT','DELIVERED','VIEWED')", { n: now(), d: d.id });
    await run("UPDATE booking_distributions SET status = 'STOPPED', updated_at = :n WHERE id = :d", { n: now(), d: d.id }); out.push({ booking_id: d.booking_id, quotations: Number(had.n) });
    const awarded = await one('SELECT id FROM booking_offers WHERE booking_id = :b AND transporter_id IS NOT NULL', { b: d.booking_id });   // already awarded to a transporter: nothing is missing, so no alert
    if (!Number(had.n) && !awarded) notifyAdmins('No quotation received', 'The quotation deadline passed with no quotation. Extend, redistribute or cancel.', d.booking_id);
  }
  return out;
}
async function extendDeadline(bookingId, hours, ctx) {
  const d = await one('SELECT * FROM booking_distributions WHERE booking_id = :b ORDER BY seq DESC LIMIT 1', { b: bookingId }); if (!d) throw err(404, 'No distribution for this booking.');
  const h = num(hours); if (!(h > 0)) throw err(422, 'Hours must be positive.');
  await run("UPDATE booking_distributions SET quote_deadline = :dl, status = 'COMPLETED', note = :no, updated_at = :n WHERE id = :id", { dl: new Date(Date.now() + h * 3600000), no: `Deadline extended ${h}h by admin ${ctx && ctx.user ? ctx.user.id : ''}`.trim(), n: now(), id: d.id });
  await run("UPDATE booking_distribution_recipients SET status = 'SENT', updated_at = :n WHERE distribution_id = :d AND status = 'EXPIRED' AND quoted_at IS NULL", { n: now(), d: d.id });
  return one('SELECT * FROM booking_distributions WHERE id = :id', { id: d.id });
}
async function cancelBooking(bookingId) {
  try { await require('./Bidding').onBookingCancelled(bookingId); } catch (e) { console.error('[bidding] cancel hook failed', e.message); }
  const prev = await q("SELECT DISTINCT transporter_id FROM booking_distribution_recipients WHERE booking_id = :b AND eligible = :y AND status NOT IN ('CANCELLED')", { b: bookingId, y: true });
  for (const x of prev) pushPartner(x.transporter_id, 'Booking cancelled', 'A booking you were alerted about was cancelled.', { notification_type: 'booking_cancelled', booking_id: bookingId });
  await run("UPDATE booking_distribution_recipients SET status = 'CANCELLED', updated_at = :n WHERE booking_id = :b AND status NOT IN ('QUOTED')", { n: now(), b: bookingId });
  await run("UPDATE booking_distributions SET status = 'STOPPED', updated_at = :n WHERE booking_id = :b", { n: now(), b: bookingId });
  await run("UPDATE booking_offers SET booking_status = 'CANCELLED', payout_status = 'ON_HOLD', updated_at = :n WHERE booking_id = :b", { n: now(), b: bookingId });
  return { booking_id: Number(bookingId), status: 'CANCELLED' };
}

module.exports = {
  hasEligible, customerAssignment, assignmentData, isAssignedOffer, CANCEL_LOCKED_TEXT,
  acceptBooking, reassignTransporter, acceptanceOf, requireAccepted, closeOthers,
  bookingOf, capacityKg, syncShipmentEta, vehicleGate, vehicleGateDetail, eligibleVehicles, vehicleFamily, EXCLUSION_LABELS, EXCLUSION_GROUP, pickupPoint,
  exceptionAction,
  healDriverStatuses,
  logDuty,
  notifyAdmins, notifyPartner, auditSetting, settingsAudit, setDutyByStaff, tellCustomer, routePlan, bellItems, sendTestAlert, changeAssignment, syncTripRecords, linkDispatch, pushDriver, driverMilestone, customerFields, offersByBooking, recordFailedPayment, paymentStatus, notifyAdmins, startScheduler, locationState, bookingForTransporter, payoutOf, unreadOf, distanceKm, validCoord, settings, saveSettings, preview, distribute, distributeAfterApproval, distributionOf, updateLocation, setBaseLocation, setOptOut, availableFor, markViewed,
  submitQuotation, withdrawQuotation, notifyAdminsExtraCharge, extraCharges, extraChargesForTransporter, partnerSummary, healAssignment, driverWentOffDuty, dutyMap, requireOnDuty, decideExtraCharge, quotations, allQuotations, setPricing, setPayout, syncQuoteAmounts, adminOffer, customerOffer, customerRespond, recordVerifiedPayment, advanceTrip, payoutAction, expireDue, extendDeadline, cancelBooking, bookingStatus, calc };
