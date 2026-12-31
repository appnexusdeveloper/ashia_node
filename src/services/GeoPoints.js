'use strict';
/**
 * Map points for addresses and bookings: validation, "served country" check, saved-address copy, geocoding and batch back-fill.
 * Served countries: CM, GA, CF, TD, CG, CD. The check uses country bounding boxes (approximate: a border point may pass; far-away points are flagged).
 * Sources stored in geo_source: device (customer's phone/map pick) | address (copied from a saved address) | geocoded (Google) | city (city-centre estimate) | port (port/airport) | manual (staff).
 */
const { sequelize } = require('../models');
const { ApiError } = require('../utils/apiResponse');
const Geo = require('../support/Geo');

const SERVED = ['CM', 'GA', 'CF', 'TD', 'CG', 'CD', 'IN'];   // IN: India has a road rate card (rp_* tables)
const BOXES = { CM: [1.65, 13.09, 8.49, 16.2], GA: [-3.98, 2.32, 8.7, 14.5], CF: [2.22, 11.01, 14.42, 27.46], TD: [7.44, 23.45, 13.47, 24.0], CG: [-5.03, 3.7, 11.2, 18.65], CD: [-13.46, 5.39, 12.2, 31.31], IN: [6.5, 35.7, 68.1, 97.4] };   // [minLat, maxLat, minLng, maxLng]
const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const ex = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const has = (v) => v !== undefined && v !== null && String(v).trim() !== '';

/** Served country code of a point, or null when it is outside all six. */
const countryOf = (lat, lng) => SERVED.find((c) => { const b = BOXES[c]; return lat >= b[0] && lat <= b[1] && lng >= b[2] && lng <= b[3]; }) || null;
const inServiceArea = (lat, lng) => countryOf(Number(lat), Number(lng)) !== null;

/** Validate a lat/lng pair from a request. Returns { lat, lng } or null when neither is given; 422 on half a pair or bad range. keys: names used in the error object. */
function parse(lat, lng, keys = { lat: 'lat', lng: 'lng' }) {
  if (!has(lat) && !has(lng)) return null; const e = {};
  if (!has(lat)) e[keys.lat] = ['Latitude is required when longitude is given.']; if (!has(lng)) e[keys.lng] = ['Longitude is required when latitude is given.'];
  if (has(lat) && !(Math.abs(Number(lat)) <= 90)) e[keys.lat] = ['The latitude must be between -90 and 90.'];
  if (has(lng) && !(Math.abs(Number(lng)) <= 180)) e[keys.lng] = ['The longitude must be between -180 and 180.'];
  if (Object.keys(e).length) throw new ApiError(422, 'The given data was invalid.', e);
  return { lat: Number(lat), lng: Number(lng) };
}

/** Response shape for a stored point; null when there is none. Same shape everywhere: { lat, lng, source, in_service_area, approximate }. */
function view(lat, lng, source) {
  if (lat == null || lng == null || lat === '' || lng === '') return null; const la = Number(lat); const lo = Number(lng); if (!Number.isFinite(la) || !Number.isFinite(lo)) return null;
  return { lat: la, lng: lo, source: source || null, in_service_area: inServiceArea(la, lo), approximate: source === 'city' || source === 'port' };   // no per-country label: the boxes overlap for twin cities (Kinshasa / Brazzaville)
}

// Ports and airports (sea/air bookings use these when the customer gives no pin). Keys: lower-case name fragments, UN/LOCODE and IATA codes.
const PORTS = {
  douala: [4.0483, 9.6943], cmdla: [4.0483, 9.6943], kribi: [2.9373, 9.9073], cmkbi: [2.9373, 9.9073], owendo: [0.2845, 9.5008], gaowe: [0.2845, 9.5008], libreville: [0.4162, 9.4673],
  'pointe-noire': [-4.7761, 11.8635], 'pointe noire': [-4.7761, 11.8635], cgpnr: [-4.7761, 11.8635], matadi: [-5.8167, 13.4667], cdmat: [-5.8167, 13.4667], boma: [-5.85, 13.05], brazzaville: [-4.2634, 15.2429], kinshasa: [-4.3217, 15.3125],
  dla: [4.006, 9.7195], nsi: [3.7226, 11.5533], lbv: [0.4586, 9.4123], bgf: [4.3985, 18.5188], ndj: [12.1337, 15.034], bzv: [-4.2517, 15.253], pnr: [-4.8160, 11.8869], fih: [-4.3858, 15.4446], fbm: [-11.5913, 27.5309], goma: [-1.6708, 29.2385], gom: [-1.6708, 29.2385],
  cdg: [49.0097, 2.5479], dxb: [25.2532, 55.3657], ist: [41.2753, 28.7519], add: [8.9779, 38.7993], nbo: [-1.3192, 36.9278], jnb: [-26.1392, 28.246], los: [6.5774, 3.3212], pek: [40.0799, 116.5844], pvg: [31.1443, 121.8083], bom: [19.0896, 72.8656], hkg: [22.308, 113.9185],
  shanghai: [31.2304, 121.4737], shenzhen: [22.5431, 114.0579], ningbo: [29.8683, 121.544], singapore: [1.2644, 103.8222], rotterdam: [51.9244, 4.4777], antwerp: [51.2194, 4.4025], marseille: [43.2965, 5.3698], 'le havre': [49.4944, 0.1079], hamburg: [53.5511, 9.9937], mumbai: [18.9438, 72.8359], nhava: [18.9489, 72.9519], jebel: [25.0116, 55.0610], mombasa: [-4.0435, 39.6682], lagos: [6.4474, 3.3903], tema: [5.6333, 0.0167], abidjan: [5.3097, -4.0127], 'dar es salaam': [-6.8235, 39.2695],
};
const portPoint = (...names) => { for (const n of names) { const k = String(n || '').toLowerCase().trim(); if (!k) continue; if (PORTS[k]) return PORTS[k]; const hit = Object.keys(PORTS).find((x) => x.length > 3 && k.includes(x)); if (hit) return PORTS[hit]; } return null; };
const cityPoint = (city) => { const k = Geo.key(city || ''); return Object.prototype.hasOwnProperty.call(Geo.CITIES, k) ? Geo.CITIES[k] : null; };

/** Best point for address text: Google (when GOOGLE_MAPS_API_KEY is set), else the city-centre estimate. Returns { lat, lng, source } or null. */
async function geocode({ address, city, state, country, port } = {}) {
  const pp = portPoint(port); if (pp) return { lat: pp[0], lng: pp[1], source: 'port' };
  const key = process.env.GOOGLE_MAPS_API_KEY; const text = [address, city, state, country].filter(Boolean).join(', ');
  if (key && text) {
    try {
      const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 4000);
      const j = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(text)}&key=${encodeURIComponent(key)}`, { signal: ctl.signal }).then((x) => x.json()).finally(() => clearTimeout(to));
      const loc = j && j.status === 'OK' && j.results && j.results[0] && j.results[0].geometry && j.results[0].geometry.location; if (loc) return { lat: loc.lat, lng: loc.lng, source: 'geocoded' };
    } catch (_) { /* fall through to city estimate */ }
  }
  const cp = cityPoint(city) || portPoint(city); return cp ? { lat: cp[0], lng: cp[1], source: 'city' } : null;
}

/** Point of one of the customer's saved addresses (null when it has none); 422 when the id is not theirs. */
async function fromSavedAddress(customerId, id, field = 'address_id') {
  const a = (await q('SELECT lat, lon FROM customer_addresses WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: Number(id) || 0, c: customerId }))[0];
  if (!a) throw new ApiError(422, 'The given data was invalid.', { [field]: ['Saved address not found.'] });
  return a.lat == null || a.lon == null ? null : { lat: Number(a.lat), lng: Number(a.lon), source: 'address' };
}

/** Resolve the point for one side of a booking from a request: explicit coordinates win, then a saved address id. Returns { lat, lng, source } | null. */
async function resolveSide(customerId, { lat, lng, addressId }, keys) {
  const p = parse(lat, lng, keys); if (p) return { ...p, source: 'device' };
  if (has(addressId)) return fromSavedAddress(customerId, addressId, keys.id || 'address_id');
  return null;
}

/** Store a point on booking_addresses (Pickup / Delivery) for a booking. */
async function saveBookingPoint(bookingId, type, pt, t, tx) {
  if (!pt) return; await ex('UPDATE booking_addresses SET latitude=:la, longitude=:lo, geo_source=:s, updated_at=:t WHERE booking_id=:b AND type=:ty', { la: pt.lat, lo: pt.lng, s: pt.source || 'device', t: t || new Date(), b: bookingId, ty: type });
  await require('./LocalMoves').setMoveType(bookingId, tx);
}

/** Points of a booking: { pickup_point, delivery_point } from its Pickup/Delivery address rows (null when unknown). */
async function bookingPoints(bookingId) {
  const rows = bookingId ? await q('SELECT type, latitude, longitude, geo_source FROM booking_addresses WHERE booking_id=:b', { b: bookingId }) : [];
  const f = (re) => { const r = rows.find((x) => re.test(x.type)); return r ? view(r.latitude, r.longitude, r.geo_source) : null; };
  return { pickup_point: f(/^pick/i), delivery_point: f(/^deliv/i) };
}

const km = (a, b) => { const r = (d) => (d * Math.PI) / 180; const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2; return 2 * 6371 * Math.asin(Math.sqrt(h)); };
/** Rough ETA from the driver's last position to the delivery point: straight line x 1.3 for road distance, at the driver's current speed (or 40 km/h when stopped / unknown). Null without both points. An estimate, not a routing-engine result. */
function eta(from, to, speedKmh) {
  if (!from || !to || [from.lat, from.lng, to.lat, to.lng].some((v) => v == null || !Number.isFinite(Number(v)))) return null;
  const d = Math.round(km({ lat: Number(from.lat), lng: Number(from.lng) }, { lat: Number(to.lat), lng: Number(to.lng) }) * 1.3 * 10) / 10;
  const sp = Number(speedKmh) >= 10 ? Number(speedKmh) : 40; const minutes = Math.max(1, Math.round((d / sp) * 60));
  return { distance_km: d, minutes, arrival_at: new Date(Date.now() + minutes * 60000).toISOString(), basis: 'estimate' };
}

/** Fill points still missing on booking_addresses and customer_addresses by geocoding the stored text. Safe to re-run; never overwrites an existing point. */
async function backfill({ limit = 500, dryRun = false } = {}) {
  const out = { booking_addresses: { scanned: 0, filled: 0, skipped: 0 }, customer_addresses: { scanned: 0, filled: 0, skipped: 0 }, outside_service_area: 0 };
  const run = async (table, sel, set) => {
    const rows = await q(sel, { l: limit }); out[table].scanned = rows.length;
    for (const r of rows) {
      const g = await geocode({ address: r.address, city: r.city, state: r.state, country: r.country, port: r.port }); if (!g) { out[table].skipped++; continue; }
      if (!inServiceArea(g.lat, g.lng)) out.outside_service_area++;
      if (!dryRun) await set(r, g); out[table].filled++;
    }
  };
  await run('booking_addresses', 'SELECT id, address, city, state, country, port FROM booking_addresses WHERE latitude IS NULL OR longitude IS NULL LIMIT :l', (r, g) => ex('UPDATE booking_addresses SET latitude=:la, longitude=:lo, geo_source=:s WHERE id=:i', { la: g.lat, lo: g.lng, s: g.source, i: r.id }));
  await run('customer_addresses', 'SELECT id, line1 address, city, state, country FROM customer_addresses WHERE (lat IS NULL OR lon IS NULL) AND deleted_at IS NULL LIMIT :l', (r, g) => ex('UPDATE customer_addresses SET lat=:la, lon=:lo, geo_source=:s WHERE id=:i', { la: g.lat, lo: g.lng, s: g.source, i: r.id }));
  return out;
}

module.exports = { SERVED, BOXES, countryOf, inServiceArea, parse, view, portPoint, cityPoint, geocode, fromSavedAddress, resolveSide, saveBookingPoint, bookingPoints, backfill, eta };
