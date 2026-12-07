'use strict';
/**
 * Warehousing bookings (customer app). A warehousing draft has two sections, not the road-freight ones:
 *   warehouse: { warehouse_id, storage_type }
 *   storage:   { space, space_unit (m2|pallets), duration (short_term|long_term), duration_months?, conditions[], handling_requests[], start_date? }
 * Price = space (m2) x warehouse rate_per_m2 (XAF per m2 per month) x months + one-off handling fees. Always priced, so no quote request.
 */
const { sequelize } = require('../models');
const { ApiError } = require('../utils/apiResponse');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const str = (v) => (v == null ? '' : String(v).trim());
const E = (errs) => new ApiError(422, 'The given data was invalid.', errs);
const list = (...a) => a.map(([id, name, extra]) => ({ id, name, ...(extra || {}) }));

const HANDLING = { inbound_handling: ['Inbound handling', 15000], pick_pack: ['Pick & pack', 25000], inventory_management: ['Inventory management', 20000], labeling: ['Labeling & barcoding', 8000], cross_docking: ['Cross-docking', 30000] };
const CONDITIONS = list(['temperature_controlled', 'Temperature controlled'], ['humidity_controlled', 'Humidity controlled'], ['hazardous', 'Hazardous goods'], ['high_security', 'High security'], ['fragile', 'Fragile goods']);
const DURATIONS = list(['short_term', 'Short term (1-3 months)', { default_months: 1, min_months: 1, max_months: 3 }], ['long_term', 'Long term (4+ months)', { default_months: 6, min_months: 4, max_months: 36 }]);
const UNITS = { m2: 1, pallets: 1.5 };   // m2 per unit
const META = {
  'storage-durations': DURATIONS, 'storage-conditions': CONDITIONS,
  'warehouse-handling': Object.entries(HANDLING).map(([id, [name, price]]) => ({ id, name, price_xaf: price })),
  'storage-units': list(['m2', 'Square metres (m²)'], ['pallets', 'Pallets (1.5 m² each)']),
};
const isWarehousing = (data) => !!(data && data.route && data.route.service === 'warehousing');
const types = (w) => { try { const v = typeof w.storage_types === 'string' ? JSON.parse(w.storage_types) : w.storage_types; if (Array.isArray(v) && v.length) return v; } catch (e) { /* fall through */ } return w.type ? [w.type] : ['Ambient']; };
const todayIso = () => new Date().toISOString().slice(0, 10);

async function warehouseOf(id) { return (await q("SELECT * FROM warehouses WHERE id=:i AND status='Operational' AND deleted_at IS NULL", { i: parseInt(id, 10) || 0 }))[0]; }

/** Validates + normalises the warehouse section. */
async function warehouseSection(b) {
  const errs = {}; const wh = await warehouseOf(b.warehouse_id);
  if (!str(b.warehouse_id)) errs.warehouse_id = ['Choose a warehouse.']; else if (!wh) errs.warehouse_id = ['That warehouse is not available.'];
  const st = str(b.storage_type); let chosen = null;
  if (wh) { const avail = types(wh); chosen = avail.find((t) => t.toLowerCase() === st.toLowerCase()); if (!st) errs.storage_type = ['Choose a storage type.']; else if (!chosen) errs.storage_type = [`This warehouse offers: ${avail.join(', ')}.`]; }
  if (Object.keys(errs).length) throw E(errs);
  return { warehouse_id: wh.id, name: wh.name, city: wh.city, address: wh.address || null, storage_type: chosen, rate_per_m2: Number(wh.rate_per_m2) || 0, capacity_m2: Number(wh.capacity) || 0 };
}

/** Validates + normalises the storage section (needs the chosen warehouse for the capacity check when known). */
function storageSection(b, warehouse) {
  const errs = {}; const space = Number(b.space); const unit = str(b.space_unit || 'm2').toLowerCase();
  if (!Number.isFinite(space) || !(space > 0)) errs.space = ['The space must be a positive number.'];
  if (!UNITS[unit]) errs.space_unit = ['The unit must be m2 or pallets.'];
  const dur = DURATIONS.find((d) => d.id === str(b.duration)); if (!dur) errs.duration = ['The duration must be short_term or long_term.'];
  let months = b.duration_months === undefined || b.duration_months === '' ? (dur && dur.default_months) : Number(b.duration_months);
  if (dur && (!Number.isInteger(months) || months < dur.min_months || months > dur.max_months)) errs.duration_months = [`For ${dur.id} the duration must be ${dur.min_months}-${dur.max_months} months.`];
  const conds = Array.isArray(b.conditions) ? b.conditions.map(str) : []; const badC = conds.filter((c) => !CONDITIONS.some((x) => x.id === c)); if (badC.length) errs.conditions = [`Unknown condition(s): ${badC.join(', ')}.`];
  const hand = Array.isArray(b.handling_requests) ? b.handling_requests.map(str) : []; const badH = hand.filter((h) => !HANDLING[h]); if (badH.length) errs.handling_requests = [`Unknown handling request(s): ${badH.join(', ')}.`];
  const start = str(b.start_date) || new Date(Date.now() + 86400000).toISOString().slice(0, 10);   // the storage start date; defaults to tomorrow
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || Number.isNaN(Date.parse(start))) errs.start_date = ['A valid start_date (YYYY-MM-DD) is required.']; else if (start < todayIso()) errs.start_date = ['The start date cannot be in the past.'];
  const m2 = Number.isFinite(space) && UNITS[unit] ? space * UNITS[unit] : 0;
  if (!errs.space && !errs.space_unit && warehouse && warehouse.capacity_m2 && m2 > warehouse.capacity_m2) errs.space = [`This warehouse has ${warehouse.capacity_m2} m² of capacity.`];
  if (Object.keys(errs).length) throw E(errs);
  return { space, space_unit: unit, space_m2: Math.round(m2 * 100) / 100, duration: dur.id, duration_months: months, conditions: [...new Set(conds)], handling_requests: [...new Set(hand)], start_date: start };
}

/** What is still missing before submit: { field: [message] }. */
function missingFields(data) {
  const e = {}; const w = data.warehouse; const s = data.storage;
  if (!w || !w.warehouse_id) e['warehouse.warehouse_id'] = ['Choose a warehouse.'];
  if (!w || !w.storage_type) e['warehouse.storage_type'] = ['Choose a storage type.'];
  if (!s || !(Number(s.space) > 0)) e['storage.space'] = ['The space must be a positive number.'];
  if (!s || !s.duration) e['storage.duration'] = ['Choose a duration.'];
  return e;
}
const missingSections = (data) => ['warehouse', 'storage'].filter((k) => !data[k]);

function price(data) {
  const w = data.warehouse; const s = data.storage;
  if (!(w.rate_per_m2 > 0)) throw new ApiError(422, 'This warehouse has no storage rate configured.', { warehouse_id: ['This warehouse has no storage rate configured.'] });
  const storage = Math.round(s.space_m2 * w.rate_per_m2 * s.duration_months);
  const addons = s.handling_requests.map((id) => ({ id, name: HANDLING[id][0], amount: HANDLING[id][1] }));
  const extra = addons.reduce((t, a) => t + a.amount, 0);
  return { currency: 'XAF', pricing_model: 'warehousing', space_m2: s.space_m2, rate_per_m2_month: w.rate_per_m2, months: s.duration_months, storage_fee: storage, freight: storage, addons, handling_total: extra, total: storage + extra, tariff_id: null, source: 'warehouse' };
}

module.exports = { META, HANDLING, isWarehousing, warehouseSection, storageSection, missingFields, missingSections, price, types, warehouseOf };
