'use strict';
/**
 * Parcel price list (XAF): chargeable weight band x distance zone, multiplied by the service level.
 * Parcels are NOT priced with the truck tariffs: those are per-vehicle rates for whole trucks.
 * Chargeable weight = max(actual kg, volumetric kg = L x W x H cm / 5000). Distance comes from the route's active tariff (km);
 * a route with no tariff has no distance, so the booking falls back to a manual quote request.
 * Edit the tables below to change parcel prices.
 */
const ZONES = [['local', 100], ['regional', 500], ['long', 1000], ['far', Infinity]];           // [zone, max km]
const BANDS = [1, 5, 10, 20, 50];                                                                 // max chargeable kg
const BASE = {                                                                                    // XAF, rows = BANDS, columns = ZONES
  1: [1500, 3000, 5000, 7500],
  5: [2500, 5000, 8500, 12500],
  10: [4000, 8000, 13500, 20000],
  20: [6500, 12500, 21000, 31000],
  50: [12000, 23000, 38000, 56000],
};
const LEVELS = {
  economy: { name: 'Economy', multiplier: 0.8, days: '3-5 days' },
  standard: { name: 'Standard', multiplier: 1, days: '2-3 days' },
  express: { name: 'Express', multiplier: 1.5, days: 'next day' },
  same_day: { name: 'Same day', multiplier: 2.5, days: 'same day', max_km: 300 },
};
const VOLUMETRIC_DIVISOR = 5000;

const zoneOf = (km) => ZONES.find(([, max]) => km <= max)[0];
const chargeable = (kg, d) => { const vol = d && d.length_cm > 0 ? (d.length_cm * d.width_cm * d.height_cm) / VOLUMETRIC_DIVISOR : 0; return Math.max(Number(kg) || 0, vol); };

/** @returns {{zone, band_kg, chargeable_kg, base, level, multiplier, freight}} or throws {message} when the level is not offered for this distance. */
function price({ km, weight_kg, dimensions, service_level }) {
  const lv = LEVELS[service_level]; if (!lv) throw new Error('Unknown service level.');
  if (lv.max_km && km > lv.max_km) throw new Error(`Same-day delivery is only available within ${lv.max_km} km.`);
  const kg = chargeable(weight_kg, dimensions); const band = BANDS.find((b) => kg <= b);
  if (!band) throw new Error('Parcels are limited to 50 kg of chargeable weight (actual or volumetric).');
  const zone = zoneOf(km); const base = BASE[band][ZONES.findIndex(([z]) => z === zone)];
  return { zone, band_kg: band, chargeable_kg: Math.round(kg * 100) / 100, base, level: service_level, multiplier: lv.multiplier, freight: Math.round(base * lv.multiplier) };
}
module.exports = { price, LEVELS, BANDS, ZONES, BASE, chargeable };
