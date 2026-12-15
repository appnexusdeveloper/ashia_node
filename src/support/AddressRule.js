'use strict';
/** One address shape everywhere: {address_line, building, landmark, city, state, postal_code, country_code, lat, lng}. Old keys (address, address_lines, street, geo_point) keep working. */
const { ApiError } = require('../utils/apiResponse');
const CR = require('./CurrencyRule');
const s = (v) => (v == null ? '' : String(v).trim());

/** Normalise + validate any address-like object; throws 422 with field_errors. Returns the canonical keys (only those present). */
function normalize(b = {}, { requireGeo = false } = {}) {
  const e = {}; const out = {};
  const line = s(b.address_line) || s(Array.isArray(b.address_lines) ? b.address_lines.filter(Boolean).join(', ') : b.address_lines) || s(b.street) || s(b.address);
  if (line) out.address_line = line.slice(0, 255);
  for (const k of ['building', 'landmark']) if (s(b[k])) out[k] = s(b[k]).slice(0, 160);
  if (s(b.city)) out.city = s(b.city).slice(0, 120);
  if (s(b.state || b.region)) out.state = s(b.state || b.region).slice(0, 120);
  const cc = s(b.country_code) ? CR.countryCode(b.country_code) : (s(b.country) ? CR.countryCode(b.country) : null);
  if ((s(b.country_code) || s(b.country)) && !cc) e.country_code = ['Unknown country.']; else if (cc) out.country_code = cc;
  const pc = s(b.postal_code || b.pincode || b.zip);
  if (pc) { if (cc === 'IN' && !/^\d{6}$/.test(pc)) e.postal_code = ['An Indian PIN code has 6 digits.']; else out.postal_code = pc.slice(0, 12); }
  const gp = b.geo_point && typeof b.geo_point === 'object' ? b.geo_point : {};
  const lat = b.lat !== undefined && b.lat !== null && b.lat !== '' ? b.lat : (gp.lat !== undefined ? gp.lat : gp.latitude);
  const lng = b.lng !== undefined && b.lng !== null && b.lng !== '' ? b.lng : (gp.lng !== undefined ? gp.lng : gp.longitude);
  if (lat !== undefined && lat !== null && lat !== '') { const n = Number(lat); if (!(n >= -90 && n <= 90)) e.lat = ['Latitude must be between -90 and 90.']; else out.lat = n; }
  if (lng !== undefined && lng !== null && lng !== '') { const n = Number(lng); if (!(n >= -180 && n <= 180)) e.lng = ['Longitude must be between -180 and 180.']; else out.lng = n; }
  if ((out.lat === undefined) !== (out.lng === undefined) && !e.lat && !e.lng) e.lat = ['Send both lat and lng.'];
  if (requireGeo && out.lat === undefined) e.lat = ['A map pin is required.'];
  if (Object.keys(e).length) throw new ApiError(422, 'The given data was invalid.', e);
  return out;
}
module.exports = { normalize };
