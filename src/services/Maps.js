'use strict';
/**
 * Geocoding + road distance. Defaults to OpenStreetMap Nominatim and the public OSRM server; override with
 * MAPS_GEOCODE_URL / MAPS_ROUTE_URL (e.g. a self-hosted instance). Every outbound call is recorded in maps_requests.
 * Used to fill a tariff's distance automatically when the user leaves it blank. Failures never block a save.
 */
const models = require('../models');

const GEO = () => (process.env.MAPS_GEOCODE_URL || 'https://nominatim.openstreetmap.org').replace(/\/$/, '');
const ROUTE = () => (process.env.MAPS_ROUTE_URL || 'https://router.project-osrm.org').replace(/\/$/, '');
const HEADERS = { 'user-agent': 'AshiaLogisticsPortal/1.0', accept: 'application/json' };

async function call(service, query, url) {
  const started = Date.now(); let status = 0;
  try {
    const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(6000) });
    status = res.status;
    return res.ok ? await res.json() : null;
  } catch (_) { return null; } finally {
    // Logged after the caller's transaction has had its chance to finish; never awaited, never throws.
    const row = { s: service, q: String(query).slice(0, 190), st: status, d: Date.now() - started, t: new Date().toISOString().slice(0, 19).replace('T', ' ') };
    setTimeout(() => models.sequelize.query('INSERT INTO maps_requests (service, query, status, duration_ms, created_at) VALUES (:s, :q, :st, :d, :t)', { replacements: row, transaction: null }).catch(() => {}), 50).unref();
  }
}

const Maps = {
  async geocode(place) {
    const r = await call('geocode', place, `${GEO()}/search?format=json&limit=1&q=${encodeURIComponent(place)}`);
    return Array.isArray(r) && r[0] ? { lat: Number(r[0].lat), lon: Number(r[0].lon) } : null;
  },
  /** Place search: up to `limit` matches {name, lat, lon, type}, or null when the provider is unreachable. */
  async search(text, limit = 5, country = '') {
    const cc = /^[A-Za-z]{2}$/.test(country) ? `&countrycodes=${country.toLowerCase()}` : '';
    const r = await call('geocode', text, `${GEO()}/search?format=json&addressdetails=1&limit=${limit}${cc}&q=${encodeURIComponent(text)}`);
    return Array.isArray(r) ? r.map((x) => { const a = x.address || {}; return { name: x.display_name, label: x.display_name, city: a.city || a.town || a.village || a.county || null, country_code: a.country_code ? a.country_code.toUpperCase() : null, state: a.state || a.state_district || a.region || null, postal_code: a.postcode || null, address_line: [a.house_number, a.road || a.pedestrian || a.suburb].filter(Boolean).join(' ') || null, building: a.building || a.amenity || a.shop || null, landmark: a.neighbourhood || a.suburb || null, lat: Number(x.lat), lon: Number(x.lon), lng: Number(x.lon), type: x.type || null }; }) : null;
  },
  /** Reverse geocode: {name, city, country} or null when nothing is found / provider unreachable. */
  async reverse(lat, lon) {
    const r = await call('geocode', `${lat},${lon}`, `${GEO()}/reverse?format=json&lat=${lat}&lon=${lon}`);
    if (!r || r.error) return null;
    const a = r.address || {};
    const cc = a.country_code ? a.country_code.toUpperCase() : null; const city = a.city || a.town || a.village || a.county || null;
    return { name: r.display_name, label: [city, a.state, a.country].filter(Boolean).join(', ') || r.display_name, city, country: cc, country_code: cc, state: a.state || a.state_district || a.region || null, postal_code: a.postcode || null, address_line: [a.house_number, a.road || a.pedestrian || a.suburb].filter(Boolean).join(' ') || null, building: a.building || a.amenity || a.shop || null, landmark: a.neighbourhood || a.suburb || null, lat: Number(lat), lng: Number(lon) };
  },
  /** Driving distance in km between two coordinates (OSRM), or null. */
  async routeKm(lat1, lng1, lat2, lng2) {
    const r = await call('route', `${lat1},${lng1} -> ${lat2},${lng2}`, `${ROUTE()}/route/v1/driving/${lng1},${lat1};${lng2},${lat2}?overview=false`);
    const m = r && r.routes && r.routes[0] && r.routes[0].distance; return m ? Math.round(m / 1000) : null;
  },
  /** Driving distance in km between two place names, or null when it cannot be determined. */
  async distanceKm(from, to) {
    const a = await Maps.geocode(from); const b = a && await Maps.geocode(to);
    if (!a || !b) return null;
    const r = await call('route', `${from} -> ${to}`, `${ROUTE()}/route/v1/driving/${a.lon},${a.lat};${b.lon},${b.lat}?overview=false`);
    const m = r && r.routes && r.routes[0] && r.routes[0].distance;
    return m ? Math.round(m / 1000) : null;
  },
};
module.exports = Maps;
