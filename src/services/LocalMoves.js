'use strict';
/**
 * Local (intracity) road moves: classification of a booking, route figures, time slots and alert radii.
 * The result is stored in bookings.move_type (bookings.service_type already carries Admin's "Door to Door" etc.);
 * the app APIs return it as `service_type`.
 */
const { sequelize } = require('../models');

const q = (sql, r = {}, t) => sequelize.query(sql, { replacements: r, type: 'SELECT', transaction: t });
const run = (sql, r = {}, t) => sequelize.query(sql, { replacements: r, transaction: t });
const has = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
const point = (lat, lng) => (has(lat) && has(lng) ? { lat: Number(lat), lng: Number(lng) } : null);

const LABELS = { intracity: 'Local', intercity: 'Intercity' };
const DEFAULTS = { local_radius_1_km: 15, local_radius_2_km: 30, local_radius_3_km: 90, local_widen_minutes: 15 };
/** 2-hour pickup slots offered for local moves. */
const SLOTS = [['08:00', '10:00'], ['10:00', '12:00'], ['12:00', '14:00'], ['14:00', '16:00'], ['16:00', '18:00'], ['18:00', '20:00']];
/** Intercity pickup windows. */
const INTERCITY_SLOTS = [['08:00', '10:00'], ['10:00', '12:00'], ['13:00', '15:00'], ['15:00', '17:00']];
const TIMEZONES = { IN: 'Asia/Kolkata', CM: 'Africa/Douala', GA: 'Africa/Libreville', CF: 'Africa/Bangui', TD: 'Africa/Ndjamena', CG: 'Africa/Brazzaville', CD: 'Africa/Kinshasa' };
const AVG_KMH = { intracity: 25, intercity: 45 };

/** Road moves only: not air, sea, rail, warehousing or international. */
const isRoad = (serviceName, mode) => !/\bair\b|\bsea\b|rail|warehous|international/i.test(String(serviceName || '')) && (!mode || /road/i.test(String(mode)));

/** 'intracity' | 'intercity' | null (a point is missing). Map points only. */
async function classify(pickup, delivery, t) {
  if (!pickup || !delivery) return null;
  return (await require('./Household').classify(pickup, delivery, t)).service_type;
}

/** (Re)classifies a booking from its saved pickup and delivery points. */
async function setMoveType(bookingId, t) {
  const [b] = await q('SELECT service, transport_mode FROM bookings WHERE id = :i', { i: bookingId }, t);
  if (!b) return null;
  let type = null;
  if (isRoad(b.service, b.transport_mode)) {
    const rows = await q('SELECT type, latitude, longitude FROM booking_addresses WHERE booking_id = :i', { i: bookingId }, t);
    const of = (k) => { const a = rows.find((x) => x.type === k); return a ? point(a.latitude, a.longitude) : null; };
    type = await classify(of('Pickup'), of('Delivery'), t);
  }
  await run('UPDATE bookings SET move_type = :m WHERE id = :i', { m: type, i: bookingId }, t);
  return type;
}

async function moveTypes(ids) {
  const list = [...new Set((ids || []).map(Number).filter((n) => n > 0))];
  if (!list.length) return new Map();
  return new Map((await q('SELECT id, move_type FROM bookings WHERE id IN (:ids)', { ids: list })).map((r) => [Number(r.id), r.move_type || null]));
}
const moveType = async (bookingId) => (await moveTypes([bookingId])).get(Number(bookingId)) || null;

/** Adds service_type to app rows that carry a booking_id. */
async function stamp(rows, key = 'booking_id') {
  const m = await moveTypes(rows.map((r) => r[key]));
  return rows.map((r) => ({ ...r, service_type: m.get(Number(r[key])) || null }));
}

const timezoneFor = (p) => (p && TIMEZONES[require('./GeoPoints').countryOf(p.lat, p.lng)]) || 'Africa/Douala';
/** { date: 'YYYY-MM-DD', time: 'HH:MM' } at the pickup location. */
function localNow(timeZone, at = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}
/** A slot has passed once its start time is reached. */
const slotPassed = (date, slot, now) => date < now.date || (date === now.date && !!slot && String(slot).slice(0, 5) <= now.time);
const openSlots = (date, type, now) => (type === 'intracity' ? SLOTS : INTERCITY_SLOTS).filter(([from]) => !slotPassed(date, from, now)).map(([from, to]) => ({ id: `${from}-${to}`, from, to }));
function slotsFor(date, pickup, at) {
  const timezone = timezoneFor(pickup); const now = localNow(timezone, at);
  return { date, timezone, service_type: 'intracity', past_date: date < now.date, slots: openSlots(date, 'intracity', now) };
}

/** Road distance and driving time between two points. */
async function routeFigures(a, b, type) {
  const SA = require('./SmartAlert');
  const straight = SA.distanceKm(a.lat, a.lng, b.lat, b.lng);
  let km = null;
  if (straight > 0.05 && process.env.DB_DIALECT !== 'sqlite') { try { km = await Promise.race([require('./Maps').routeKm(a.lat, a.lng, b.lat, b.lng), new Promise((r) => setTimeout(() => r(null), 2500).unref())]); } catch (e) { km = null; } }
  const source = km > 0 ? 'route' : 'estimated';
  if (!(km > 0)) km = Math.round(straight * 1.3 * 10) / 10;
  return { distance_km: km, duration_minutes: Math.max(1, Math.round((km / AVG_KMH[type || 'intercity']) * 60)), distance_source: source };
}

/** Admin-editable alert radii (smart_alert_settings); intercity is the existing bid_radius_km. */
async function settings() {
  const out = { ...DEFAULTS };
  for (const r of await q('SELECT name, value FROM smart_alert_settings WHERE name IN (:n)', { n: Object.keys(DEFAULTS) })) if (Number(r.value) > 0) out[r.name] = Number(r.value);
  return out;
}

module.exports = { LABELS, DEFAULTS, SLOTS, isRoad, point, classify, setMoveType, moveType, moveTypes, stamp, timezoneFor, localNow, slotPassed, openSlots, slotsFor, routeFigures, settings };
