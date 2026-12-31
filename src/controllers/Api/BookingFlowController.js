'use strict';
/**
 * Customer app booking flow (spec steps 9-11): reference lookups, route/cargo/price calculators and the booking-draft wizard.
 * Prices and distances come from the admin-managed `tariffs` table (Active rows); with no matching tariff the API answers 422,
 * it never invents a price. Submitting a draft creates a Pending booking that the admin workflow approves.
 */
const { sequelize } = require('../../models');
const { ApiError, ok } = require('../../utils/apiResponse');
const { CATALOGUE } = require('./ServiceCatalogueController');
const { customerOf } = require('./CustomerAppController');
const R = require('../../support/MobileReference');
const GP = require('../../services/GeoPoints');
const HH = require('../../services/Household');
const LM = require('../../services/LocalMoves');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
/** Volumetric kg per m3 used only when the pricing engine gives no chargeable weight; derived from the single Admin factor, Road Pricing Setup > Settings > density_factor (cm3 per kg; 5000 = 200 kg per m3); the old smart_alert_settings value is only a last fallback. */
async function volumetricFactor() { try { const [d] = await q("SELECT value FROM rp_settings WHERE key = 'density_factor' AND country = 'India'"); const cm3 = d ? Number(d.value) : NaN; if (Number.isFinite(cm3) && cm3 > 0) return Math.round(1e6 / cm3 * 100) / 100; } catch (_) { /* fall through */ } try { const [r] = await q("SELECT value FROM smart_alert_settings WHERE name = 'pricing.volumetric_kg_per_m3'"); const v = r ? Number(typeof r.value === 'string' ? JSON.parse(r.value) : r.value) : NaN; if (Number.isFinite(v) && v > 0) return v; } catch (_) { /* default */ } return 167; }
const one = async (sql, r) => (await q(sql, r))[0];
const E = (field, msg) => new ApiError(422, 'The given data was invalid.', { [field]: [msg] });
const str = (v) => (v == null ? '' : String(v).trim());
const ISO_COUNTRY = { IN: 'India', CM: 'Cameroon', TD: 'Chad', GA: 'Gabon', CF: 'Central African Republic', CG: 'Congo', GQ: 'Equatorial Guinea', NG: 'Nigeria', FR: 'France', US: 'United States', GB: 'United Kingdom', CN: 'China', AE: 'United Arab Emirates', ZA: 'South Africa' };
const isoCountry = (c) => ISO_COUNTRY[String(c || '').trim().toUpperCase()] || '';
/** Country of one side: the name, else any ISO-code spelling the app sends (country_code / countryCode / iso ...), else the map pin, else the saved value. A stale default is never kept over the pin. */
function sideCountry(b, side, o, prev) {
  const named = str(b[`${side}_country`] || (o && (o.country || o.country_name)));
  if (named) return ISO_COUNTRY[named.toUpperCase()] || named;
  const code = [b[`${side}_country_code`], b[`${side}_countryCode`], o && o.country_code, o && o.countryCode, o && o.country_iso, o && o.iso_code, b.country_code && !b.pickup && !b.delivery ? b.country_code : ''].find((v) => isoCountry(v));
  if (code) return isoCountry(code);
  const lat = Number(b[`${side}_lat`] ?? (o && (o.lat ?? o.latitude))); const lng = Number(b[`${side}_lng`] ?? (o && (o.lng ?? o.longitude)));
  if (Number.isFinite(lat) && Number.isFinite(lng) && (lat || lng)) { const c = isoCountry(GP.countryOf(lat, lng)); if (c) return c; }
  return str(prev);
}   // the app sends country_code from the map pin
const list = (...a) => a.map(([id, name, extra]) => ({ id, name, ...(extra || {}) }));

// ── reference data (enumerations the app renders as pickers) ───────────────────────────
const VEHICLE_CLASSES = { light: ['Light', 1.5], medium: ['Medium', 5], heavy: ['Heavy', 15], extra_heavy: ['Extra Heavy', 30] };
const ADDONS = { insurance: ['Cargo insurance', 15000], packaging: ['Packaging', 8000], tracking_plus: ['Priority tracking', 5000], escort: ['Security escort', 60000], sms_alerts: ['SMS delivery alerts', 1000] };
const LOADING = list(['dock', 'Loading dock'], ['forklift', 'Forklift'], ['manual', 'Manual loading'], ['crane', 'Crane']);
const META = {
  'delivery-types': list(['door_to_door', 'Door to door'], ['depot_to_depot', 'Depot to depot'], ['door_to_depot', 'Door to depot'], ['depot_to_door', 'Depot to door']),
  'cargo-categories': list(['general', 'General cargo'], ['food', 'Food & beverages'], ['construction', 'Construction materials'], ['electronics', 'Electronics'], ['agricultural', 'Agricultural produce'], ['fuel_chemicals', 'Fuel & chemicals'], ['machinery', 'Machinery & equipment']),
  'cargo-natures': list(['palletised', 'Palletised'], ['boxed', 'Boxed / crated'], ['bagged', 'Bagged'], ['loose', 'Loose / bulk'], ['liquid', 'Liquid']),
  'special-handling': list(['fragile', 'Fragile'], ['temperature', 'Temperature controlled'], ['hazardous', 'Hazardous'], ['oversized', 'Oversized'], ['this_way_up', 'This way up']),
  'vehicle-types': Object.entries(VEHICLE_CLASSES).map(([id, [name, cap]]) => ({ id, name, capacity_tonnes: cap })),
  'loading-options': LOADING,
  'unloading-options': LOADING.map((o) => ({ ...o, id: o.id })),
  'additional-services': Object.entries(ADDONS).map(([id, [name, price]]) => ({ id, name, price_xaf: price })),
};

Object.assign(META, require('../../support/MobileReference').META);
const WB = require('../../support/WarehouseBooking');
Object.assign(META, WB.META);
// lookups for the quote-only services (project / heavy, specialised / hazardous, bulk)
const HAZ = /hazard|dangerous|explosive|flammable|toxic/i;
const L = (a) => a.map((id) => ({ id, name: id.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()) }));
META['heavy-cargo-types'] = [...META['specialized-cargo-types'].filter((o) => ['project', 'heavy_lift', 'oversized', 'vehicles'].includes(o.id)), ...META['cargo-categories'].filter((o) => o.id === 'machinery' || o.id === 'construction')];
META['cargo-options'] = L(['hazardous', 'dangerous', 'oversized', 'fragile', 'temperature_controlled', 'livestock', 'high_value', 'project']);
META['handling-options'] = [...META['lifting-requirements'], ...META['special-handling'], ...L(['escort', 'police_escort', 'night_move', 'tarpaulin'])];
META['compliance-documents'] = L(['un_classification', 'msds', 'hazmat_permit', 'transport_permit', 'insurance_certificate', 'safety_plan', 'permit']);

// ── pricing ──────────────────────────────────────────────────────────────────────────
const CR = require('../../support/CurrencyRule'); const Fx = require('../../services/Currencies');
const norm = (s) => str(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();   // "Yaoundé" == "Yaounde"
async function findTariff(origin, destination, classId) {
  const cls = VEHICLE_CLASSES[classId]; if (!cls) throw E('vehicle_class', `The vehicle class must be one of: ${Object.keys(VEHICLE_CLASSES).join(', ')}.`);
  const rows = await q("SELECT * FROM tariffs WHERE status='Active' AND vehicle_class=:c AND deleted_at IS NULL ORDER BY valid_from DESC", { c: cls[0] });
  const a = norm(origin); const b = norm(destination);
  const t = rows.find((r) => { const [x, y] = String(r.route).split(/\s*(?:→|->)\s*|\s+(?:-|to)\s+/i).map(norm); return (x === a && y === b) || (x === b && y === a); });
  if (!t) throw new ApiError(422, 'No active tariff is available for this route and vehicle class.', { route: ['No active tariff is available for this route and vehicle class.'] });
  return t;
}
async function price(origin, destination, classId, addons = []) {
  const t = await findTariff(origin, destination, classId);
  const bad = addons.filter((a) => !ADDONS[a]); if (bad.length) throw E('addons', `Unknown add-on(s): ${bad.join(', ')}.`);
  const freight = Number(t.base_rate) + Number(t.per_km) * Number(t.distance_km);
  const extras = [...new Set(addons)].map((a) => ({ id: a, name: ADDONS[a][0], amount: ADDONS[a][1] }));
  const addonTotal = extras.reduce((s, x) => s + x.amount, 0);
  return { currency: 'XAF', distance_km: t.distance_km, base_rate: Number(t.base_rate), per_km: Number(t.per_km), freight, addons: extras, total: freight + addonTotal, tariff_id: t.id };
}
/** Re-express a tariff price (stored in XAF) in the job's currency with the dated master rate. */
async function localize(p, cur) {
  if (!p || !cur || p.currency === cur) return p;
  const f = (v) => Fx.convert(Number(v) || 0, p.currency, cur);
  const out = { ...p, currency: cur, quoted_currency: p.currency };
  for (const k of ['base_rate', 'per_km', 'freight']) if (p[k] !== undefined) out[k] = await f(p[k]);
  if (Array.isArray(p.addons)) out.addons = await Promise.all(p.addons.map(async (a) => ({ ...a, amount: await f(a.amount) })));
  out.total = (out.freight || 0) + (out.addons || []).reduce((t, a) => t + a.amount, 0);
  if (p.total !== undefined && !(p.freight !== undefined)) out.total = await f(p.total);
  return out;
}
const STOPS = { 'ndjamena|moundou': ['Guelendeng', 'Bongor', 'Kelo'], 'ndjamena|sarh': ['Guelendeng', 'Bousso', 'Kyabe'], 'ndjamena|abeche': ['Massakory', 'Ati', 'Oum Hadjer'], 'moundou|sarh': ['Kelo', 'Koumra'], 'moundou|abeche': ['Kelo', 'Bongor', 'Ati'], 'sarh|abeche': ['Kyabe', 'Mongo'] };
const stopsFor = (a, b) => { const k = (x) => norm(x).replace(/[^a-z]/g, ''); const x = k(a); const y = k(b); return STOPS[`${x}|${y}`] || (STOPS[`${y}|${x}`] || []).slice().reverse(); };
const need = (b,...f) => { const e = {}; f.forEach((k) => { if (!str(b[k])) e[k] = [`The ${k} field is required.`]; }); if (Object.keys(e).length) throw new ApiError(422, 'The given data was invalid.', e); };
const parse = (v) => { if (!v) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return {}; } };

// ── drafts ───────────────────────────────────────────────────────────────────────────
// quote-only services: every booking is created Pending with a quote request for staff to price. service id -> its draft section name
const QUOTE_ONLY = { project_heavy: 'project', specialized_hazardous: 'hazardous', bulk: 'bulk' };
const PARCEL_CATEGORIES = ['documents', 'clothing', 'medical', 'fragile', 'other'];
const PARCEL_MAX_KG = 50; const PARCEL_MAX_CM = 150;
const SECTIONS = ['route', 'cargo', 'vehicle', 'schedule', 'handling'];
const routeComplete = (r) => !!(r && r.origin && r.destination && r.pickup_contact_name && r.pickup_contact_phone && r.pickup_address && r.delivery_contact_name && r.delivery_contact_phone && r.delivery_address);
const APP_SECTION = { project_heavy: 'heavy', specialized_hazardous: 'specialized', bulk: 'bulk' };
const isHousehold = (data) => data.booking_type === 'household';
const sectionList = (data) => (WB.isWarehousing(data) ? ['warehouse', 'storage'] : isHousehold(data) ? ['route', 'items', 'access', 'schedule'] : data.route && APP_SECTION[data.route.service] ? ['route', 'request', APP_SECTION[data.route.service]] : SECTIONS);
const VC = require('../../services/VehicleClasses');
const DEFAULT_VEHICLE = { vehicle_class: 'heavy', name: VEHICLE_CLASSES.heavy[0] };   // the customer no longer picks a vehicle: pricing/persist use this default
const missing = (data) => (isHousehold(data) ? ['route', 'schedule'] : SECTIONS.filter((s) => s !== 'vehicle')).filter((s) => !data[s] || (s === 'route' && !routeComplete(data.route)));
const routeDone = (r) => !!(r && r.origin && r.destination);
async function loadDraft(req, c, open = true) {
  const id = parseInt(req.params.id, 10);
  const d = id && await one('SELECT * FROM booking_drafts WHERE id=:i AND customer_id=:c', { i: id, c: c.id });
  if (!d) throw new ApiError(404, 'Draft not found.');
  if (open && d.status !== 'Draft') throw new ApiError(409, 'This booking has already been submitted.', {}, 'CONFLICT');
  return { ...d, data: parse(d.data) };
}
/** The draft's move type from its map points (null until both are pinned, or for a non-road service). */
const draftMoveType = async (data) => {
  const r = data.route || {}; const svc = CATALOGUE.find((s) => s.id === r.service);
  if (!svc || !LM.isRoad(svc.name)) return null;
  return LM.classify(LM.point(r.pickup_lat, r.pickup_lng), LM.point(r.delivery_lat, r.delivery_lng));
};
const pickupOf = (data) => LM.point((data.route || {}).pickup_lat, (data.route || {}).pickup_lng);
/** Pickup point and move type from a /schedule query string. */
async function scheduleQuery(s) {
  const from = LM.point(s.pickup_lat, s.pickup_lng);
  const local = s.service_type === 'intracity' || await LM.classify(from, LM.point(s.delivery_lat, s.delivery_lng)) === 'intracity';
  return { from, type: local ? 'intracity' : 'intercity' };
}
/** Road moves, local and intercity: a slot that has already started at the pickup location is refused. */
async function assertSlotOpen(data, date, slot) {
  const svc = CATALOGUE.find((s) => s.id === (data.route || {}).service);
  if (!svc || !LM.isRoad(svc.name)) return;   // air, sea, rail, warehousing and international keep their own rules
  const now = LM.localNow(LM.timezoneFor(pickupOf(data)));
  if (date < now.date) throw E('pickup_date', 'The pickup date cannot be in the past.');
  if (LM.slotPassed(date, slot, now)) throw E('slot', 'This time slot has already passed. Choose a later slot.');
}
/** Road freight may start and end in the same city, as long as the two places differ. */
const samePlace = (r) => {
  if (!r.pickup_address || !r.delivery_address || norm(r.pickup_address) !== norm(r.delivery_address)) return false;
  return !(r.pickup_lat != null && r.delivery_lat != null && (Number(r.pickup_lat) !== Number(r.delivery_lat) || Number(r.pickup_lng) !== Number(r.delivery_lng)));
};
const saveDraft = async (d, patch) => {
  const data = { ...d.data, ...patch };
  await sequelize.query('UPDATE booking_drafts SET data=:j, updated_at=:t WHERE id=:i', { replacements: { j: JSON.stringify(data), t: new Date(), i: d.id } });
  return { id: d.id, status: d.status, service_type: await draftMoveType(data), sections_done: sectionList(data).filter((s) => data[s]), data };
};
const PR = require('../../support/ParcelRates');
const PF = require('../../services/ParcelFlow');
const ps = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
async function distanceKm(origin, destination) {
  for (const k of Object.keys(VEHICLE_CLASSES)) { try { return Number((await findTariff(origin, destination, k)).distance_km); } catch (e) { /* next class */ } }
  return null;
}
/** Domestic jobs outside the XAF countries are priced in their own currency; the price list itself is in XAF. */
function parcelCurrency(origin, destination) {
  try { const d = CR.decide({ origin, destination }); return d.scope === 'domestic' && d.currency !== 'XAF' ? { code: d.currency, rate: 0 } : { code: 'XAF', rate: 1 }; } catch (e) { return { code: 'XAF', rate: 1 }; }
}
/** Parcel price with an add-on list; throws a 422 ApiError when there is no route distance (manual quote) or the level is not offered. */
async function parcelPrice({ origin, destination, weight_kg, dimensions, service_level, addons = [] }) {
  const km = await distanceKm(origin, destination);
  if (km === null) throw new ApiError(422, 'No active route found between these locations.', { route: ['No active route found between these locations.'] });
  let r; try { r = PR.price({ km, weight_kg, dimensions, service_level }); } catch (e) { throw E('service_level', e.message); }
  const bad = addons.filter((a) => !ADDONS[a]); if (bad.length) throw E('addons', `Unknown add-on(s): ${bad.join(', ')}.`);
  const extras = [...new Set(addons)].map((a) => ({ id: a, name: ADDONS[a][0], amount: ADDONS[a][1] }));
  const cur = parcelCurrency(origin, destination);
  const fx = cur.rate === 1 ? 1 : await Fx.convert(1000000, 'XAF', cur.code).then((v) => v / 1000000).catch(() => null);
  const code = fx === null ? 'XAF' : cur.code; const rate = fx === null ? 1 : fx; const conv = (v) => CR.round(v * rate, code);   // no stored exchange rate: stay in XAF and say so
  extras.forEach((x) => { x.amount = conv(x.amount); });
  return { currency: code, fx_rate: rate, base_freight_xaf: r.freight, pricing_model: 'parcel', distance_km: km, zone: r.zone, weight_band_kg: r.band_kg, chargeable_kg: r.chargeable_kg, service_level, base_rate: conv(r.base), level_multiplier: r.multiplier, freight: conv(r.freight), addons: extras, total: CR.round(conv(r.freight) + extras.reduce((t, x) => t + x.amount, 0), code), tariff_id: null, source: 'parcel' };
}
/**
 * Project/Heavy, Specialised/Hazardous and Bulk: PATCH { request: {origin, destination, pickup_date, cargo_description, weight_kg, contact_name,
 * contact_phone, notes?, pickup_address?, delivery_address?} } (flat fields also accepted) and { <section>: {...service-specific...} }.
 * The common fields fill the standard draft sections, so review / documents / submit work as usual; submit always raises a quote request.
 */
const SEC_ALIAS = { project: 'heavy', hazardous: 'specialized' };   // the app's section keys; stored under the canonical key
async function saveQuoteOnly(d, b, sec) {
  const alias = SEC_ALIAS[sec]; if (alias && b[alias] !== undefined && b[sec] === undefined) b = { ...b, [sec]: b[alias] };
  if (sec === 'hazardous' && b[sec] && typeof b[sec] === 'object' && !Array.isArray(b[sec])) {   // documents already uploaded to this draft count as provided
    const up = (await q("SELECT doc_type FROM draft_files WHERE draft_id=:d AND doc_type IS NOT NULL", { d: d.id })).map((x) => x.doc_type);
    if (up.length) b = { ...b, [sec]: { ...b[sec], compliance_documents: [...new Set([...(Array.isArray(b[sec].compliance_documents) ? b[sec].compliance_documents : []), ...up.filter((c2) => META['compliance-documents'].some((o) => o.id === c2))])] } };
  }
  const prev = d.data.request || {}; const r = { ...prev, ...(b.request || {}) };
  for (const k of ['origin', 'destination', 'pickup_date', 'cargo_description', 'weight_kg', 'contact_name', 'contact_phone', 'notes', 'pickup_address', 'delivery_address']) if (b[k] !== undefined) r[k] = b[k];
  const e = {}; const s2 = (v) => str(v);
  if (r.origin !== undefined && !s2(r.origin)) e.origin = ['The origin is required.']; if (r.destination !== undefined && !s2(r.destination)) e.destination = ['The destination is required.'];
  if (s2(r.origin) && s2(r.destination) && norm(r.origin) === norm(r.destination)) e.destination = ['The destination must differ from the origin.'];
  if (r.pickup_date !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(s2(r.pickup_date)) || Number.isNaN(Date.parse(r.pickup_date)))) e.pickup_date = ['A valid pickup_date (YYYY-MM-DD) is required.']; else if (r.pickup_date && s2(r.pickup_date) < new Date().toISOString().slice(0, 10)) e.pickup_date = ['The pickup date cannot be in the past.'];
  if (r.cargo_description !== undefined && !s2(r.cargo_description)) e.cargo_description = ['The cargo description is required.'];
  if (r.weight_kg !== undefined && !(Number(r.weight_kg) > 0)) e.weight_kg = ['The weight must be a positive number.'];
  if (r.contact_name !== undefined && !s2(r.contact_name)) e.contact_name = ['The contact name is required.'];
  if (r.contact_phone !== undefined && !/^\+?[0-9][0-9 ()-]{6,18}$/.test(s2(r.contact_phone))) e.contact_phone = ['A valid contact phone is required.'];
  if (b[sec] !== undefined && (typeof b[sec] !== 'object' || Array.isArray(b[sec]) || !b[sec])) e[sec] = ['The section must be an object.'];
  else if (b[sec]) {
    const x = b[sec]; const pos = (k, label) => { if (x[k] !== undefined && !(Number(x[k]) > 0)) e[`${sec}.${k}`] = [`The ${label} must be a positive number.`]; };
    const arr = (k) => { if (x[k] !== undefined && !Array.isArray(x[k])) e[`${sec}.${k}`] = [`${k} must be a list.`]; };
    const ids = (k) => META[k].map((o) => o.id); const one = (k, key, label) => { if (x[key] !== undefined && !ids(k).includes(s2(x[key]))) e[`${sec}.${key}`] = [`Unknown ${label}. Use one of: ${ids(k).join(', ')}.`]; };
    const codes = (key, k, label) => { if (Array.isArray(x[key])) { const bad = x[key].map(s2).filter((c) => !ids(k).includes(c)); if (bad.length) e[`${sec}.${key}`] = [`Unknown ${label}: ${bad.join(', ')}.`]; } };
    if (sec === 'project') { one('heavy-cargo-types', 'cargo_type', 'cargo type'); pos('weight_kg', 'weight'); pos('length_m', 'length'); pos('width_m', 'width'); pos('height_m', 'height'); arr('handling'); codes('handling', 'handling-options', 'handling option(s)'); }
    if (sec === 'hazardous') {
      if (b.specialized !== undefined && !s2(x.nature)) e['hazardous.nature'] = ['Choose the nature of the cargo.']; else one('cargo-options', 'nature', 'nature');
      arr('compliance_documents'); codes('compliance_documents', 'compliance-documents', 'compliance document(s)');
      if (!e['hazardous.nature'] && HAZ.test(s2(x.nature))) { const have = Array.isArray(x.compliance_documents) ? x.compliance_documents.map(s2) : []; const miss = ['un_classification', 'msds'].filter((c) => !have.includes(c)); if (miss.length) e['hazardous.compliance_documents'] = [`Hazardous cargo requires: ${miss.join(', ')}.`]; }
    }
    if (sec === 'bulk') { one('bulk-cargo-types', 'bulk_type', 'bulk type'); pos('volume', 'volume'); if (x.volume_unit !== undefined && !['ton', 'm3'].includes(s2(x.volume_unit))) e['bulk.volume_unit'] = ['The unit must be ton or m3.']; arr('additional_services'); codes('additional_services', 'additional-services', 'additional service(s)'); }
  }
  if (Object.keys(e).length) throw new ApiError(422, 'The given data was invalid.', e);
  const patch = { request: r };
  if (b[sec] !== undefined) { patch[sec] = b[sec]; if (SEC_ALIAS[sec]) patch[SEC_ALIAS[sec]] = b[sec]; }
  const route = { ...(d.data.route || {}) };
  if (r.origin) route.origin = s2(r.origin); if (r.destination) route.destination = s2(r.destination);
  if (route.origin) route.pickup_address = s2(r.pickup_address) || route.pickup_address || route.origin; if (route.destination) route.delivery_address = s2(r.delivery_address) || route.delivery_address || route.destination;
  if (r.contact_name) { route.pickup_contact_name = s2(r.contact_name); route.delivery_contact_name = s2(r.contact_name); }
  if (r.contact_phone) { route.pickup_contact_phone = s2(r.contact_phone); route.delivery_contact_phone = s2(r.contact_phone); }
  patch.route = route;
  // the quote-only forms do not fill the road-freight cargo section: derive it. weight = request.weight_kg, else heavy.weight_kg, else bulk volume (1 ton = 1000 kg; 1 m3 = 1000 kg), else 1 kg (the quote is priced by staff)
  const sx = patch[sec] || d.data[sec] || {}; const volKg = Number(sx.volume) > 0 ? Number(sx.volume) * 1000 : 0;
  const wkg = Number(r.weight_kg) > 0 ? Number(r.weight_kg) : (Number(sx.weight_kg) > 0 ? Number(sx.weight_kg) : (volKg || 1));
  if (s2(r.cargo_description)) patch.cargo = { category: 'general', nature: null, description: s2(r.cargo_description).slice(0, 255), weight_kg: wkg, quantity: 1, special_handling: sec === 'hazardous' ? ['hazardous'] : [], packages: [] };
  if (r.pickup_date) patch.schedule = { pickup_date: s2(r.pickup_date), slot: null };
  patch.vehicle = { vehicle_class: 'heavy', name: VEHICLE_CLASSES.heavy[0] }; patch.handling = { loading: 'manual', unloading: 'manual', instructions: s2(r.notes).slice(0, 255) };
  return saveDraft(d, patch);
}
async function draftPrice(data) {
  if (data.parcel || (data.route && data.route.service === 'parcel_express')) {   // parcels never use the truck tariff, whichever steps the app used to fill the draft
    const pc = data.parcel || {}; const pk = (data.cargo && data.cargo.packages && data.cargo.packages[0]) || {};
    const dimensions = pc.dimensions || { length_cm: ps(pk.length_m) * 100, width_cm: ps(pk.width_m) * 100, height_cm: ps(pk.height_m) * 100 };
    const args = { origin: data.route.origin, destination: data.route.destination, weight_kg: pc.weight_kg !== undefined ? pc.weight_kg : (data.cargo && data.cargo.weight_kg), dimensions, service_level: pc.service_level || (data.schedule && data.schedule.service_level) || 'standard', addons: data.addons || [] };
    if (pc.quote_id) return PF.lockedPrice(pc.quote_id, PF.quoteInputs(args));
    return parcelPrice(args);
  }
  return price(data.route.origin, data.route.destination, ((v) => v.tariff_class || v.vehicle_class)(data.vehicle || DEFAULT_VEHICLE), data.addons || []);
}

function routeSection(b, prev = {}) {
  const m = { ...prev, ...b }; const pickup = { ...(prev.pickup || {}), ...(b.pickup || {}) }; const delivery = { ...(prev.delivery || {}), ...(b.delivery || {}) };
  if (m.service === 'express_parcel') m.service = 'parcel_express';   // one service code (older builds send the reversed name)
  need(m, 'service');                                   // origin / destination may be added later via PATCH (pickup is captured first)
  if (!CATALOGUE.some((s) => s.id === m.service)) throw E('service', 'Unknown service.');
  const origin = str(b.origin || b.pickup_city || pickup.city || prev.origin); const destination = str(b.destination || b.delivery_city || delivery.city || prev.destination);
  const sameCity = !!origin && !!destination && norm(origin) === norm(destination);
  if (sameCity && !HH.SERVICES.includes(m.service)) throw E('destination', 'The destination must differ from the origin.');
  const dt = m.delivery_type || 'door_to_door';
  const pt = (side, o, text) => { const lat = b[`${side}_lat`]; if (lat !== undefined) return { [`${side}_lat`]: lat, [`${side}_lng`]: b[`${side}_lng`], [`${side}_geo_source`]: b[`${side}_geo_source`] || 'device' };
    return prev[`${side}_lat`] != null && (!text || text === prev[`${side}_address`]) ? { [`${side}_lat`]: prev[`${side}_lat`], [`${side}_lng`]: prev[`${side}_lng`], [`${side}_geo_source`]: prev[`${side}_geo_source`] || null } : {}; };   // a changed address text drops the old point
  const pts = { ...pt('pickup', pickup, str(b.pickup_address || pickup.address)), ...pt('delivery', delivery, str(b.delivery_address || delivery.address)) };
  if (!META['delivery-types'].some((x) => x.id === dt)) throw E('delivery_type', 'Unknown delivery type.');
  const route = {
    service: m.service,
    origin,
    destination,
    pickup_address: str(b.pickup_address || pickup.address || prev.pickup_address),
    pickup_contact_name: str(b.pickup_contact_name || pickup.contact_name || pickup.name || prev.pickup_contact_name),
    pickup_contact_phone: str(b.pickup_contact_phone || pickup.contact_phone || pickup.phone || prev.pickup_contact_phone),
    pickup_contact_company: str(b.pickup_contact_company || b.pickup_company || pickup.contact_company || pickup.company || prev.pickup_contact_company),
    pickup_country: sideCountry(b, 'pickup', pickup, prev.pickup_country),
    delivery_address: str(b.delivery_address || delivery.address || prev.delivery_address),
    delivery_contact_name: str(b.delivery_contact_name || delivery.contact_name || delivery.name || prev.delivery_contact_name),
    delivery_contact_phone: str(b.delivery_contact_phone || delivery.contact_phone || delivery.phone || prev.delivery_contact_phone),
    delivery_contact_company: str(b.delivery_contact_company || b.delivery_company || delivery.contact_company || delivery.company || prev.delivery_contact_company),
    delivery_country: sideCountry(b, 'delivery', delivery, prev.delivery_country),
    delivery_type: dt,
    ...pts,
    pickup_building: str(b.pickup_building || pickup.building || prev.pickup_building), pickup_landmark: str(b.pickup_landmark || pickup.landmark || prev.pickup_landmark), pickup_postal_code: str(b.pickup_postal_code || pickup.postal_code || prev.pickup_postal_code),
    delivery_building: str(b.delivery_building || delivery.building || prev.delivery_building), delivery_landmark: str(b.delivery_landmark || delivery.landmark || prev.delivery_landmark), delivery_postal_code: str(b.delivery_postal_code || delivery.postal_code || prev.delivery_postal_code),
    ...currencyOf(b, prev, origin, destination, pickup, delivery),
  };
  if (sameCity && samePlace(route)) throw E('destination', 'The pickup and delivery places must differ.');
  return route;
}

/** Currency rule: domestic = the country's own currency, international = USD / EUR / CNY (USD when not chosen).
 *  Explicit values are validated (422 field_errors.currency); derived ones follow later route changes. */
function currencyOf(b, prev, origin, destination, pickup, delivery) {
  const given = (v) => v !== undefined && v !== null && v !== '';
  const cur = given(b.currency) ? b.currency : (prev.currency && !prev.currency_auto ? prev.currency : undefined);
  const scope = given(b.scope) ? b.scope : (prev.scope_explicit ? prev.scope : undefined);
  const d = CR.decide({ scope, currency: cur, origin, destination, originCountry: b.pickup_country || pickup.country || prev.pickup_country, destinationCountry: b.delivery_country || delivery.country || prev.delivery_country });
  return { scope: d.scope, scope_explicit: scope !== undefined, currency: d.currency, currency_auto: cur === undefined };
}

/** Points sent by the app for pickup/delivery (pickup:{lat,lng}, pickup_lat/lng, or a saved-address id); a saved address id copies that address's point. */
async function pointsOf(c, b) {
  const out = {}; b = { ...(b || {}) };
  // other spellings the app uses for the same pin: origin_/destination_ (the price call), _lon, and nested pickup_location / pickup_point / origin_point objects
  for (const [side, alias] of [['pickup', 'origin'], ['delivery', 'destination']]) {
    const nest = [b[`${side}_location`], b[`${side}_point`], b[`${alias}_location`], b[`${alias}_point`]].find((v) => v && typeof v === 'object');
    const pick = (...ks) => ks.map((k) => b[k]).find((v) => v !== undefined && v !== null && v !== '');
    if (b[`${side}_lat`] == null) { const v = pick(`${alias}_lat`, `${alias}_latitude`) ?? (nest && (nest.lat ?? nest.latitude)); if (v != null) b[`${side}_lat`] = v; }
    if (b[`${side}_lng`] == null) { const v = pick(`${alias}_lng`, `${alias}_lon`, `${alias}_longitude`, `${side}_lon`) ?? (nest && (nest.lng ?? nest.lon ?? nest.longitude)); if (v != null) b[`${side}_lng`] = v; }
  }
  for (const side of ['pickup', 'delivery']) { if (b[`${side}_latitude`] != null && b[`${side}_lat`] == null) b[`${side}_lat`] = b[`${side}_latitude`]; if (b[`${side}_longitude`] != null && b[`${side}_lng`] == null) b[`${side}_lng`] = b[`${side}_longitude`]; }
  for (const side of ['pickup', 'delivery']) {
    const o = (b && b[side] && typeof b[side] === 'object') ? b[side] : {};
    const p = await GP.resolveSide(c.id, { lat: o.lat !== undefined ? o.lat : o.latitude !== undefined ? o.latitude : b[`${side}_lat`], lng: o.lng !== undefined ? o.lng : o.lon !== undefined ? o.lon : o.longitude !== undefined ? o.longitude : b[`${side}_lng`] !== undefined ? b[`${side}_lng`] : b[`${side}_lon`], addressId: o.address_id !== undefined ? o.address_id : o.saved_address_id !== undefined ? o.saved_address_id : b[`${side}_address_id`] }, { lat: `${side}_lat`, lng: `${side}_lng`, id: `${side}_address_id` });
    if (p) Object.assign(out, { [`${side}_lat`]: p.lat, [`${side}_lng`]: p.lng, [`${side}_geo_source`]: p.source });
  }
  return out;
}

function routeErrors(r) {
  const e = {};
  for (const [k, label] of [['origin', 'Pickup city'], ['pickup_contact_name', 'Pickup contact name'], ['pickup_contact_phone', 'Pickup contact phone'], ['pickup_address', 'Pickup address'], ['destination', 'Delivery city'], ['delivery_contact_name', 'Delivery contact name'], ['delivery_contact_phone', 'Delivery contact phone'], ['delivery_address', 'Delivery address']]) {
    if (!str(r && r[k])) e[`route.${k}`] = [`${label} is required.`];
  }
  return e;
}

/** Pickup coordinates are mandatory for the radius alert: a pin from the app, or a pickup city/address we can geocode. Returns a message or null. */
async function pickupError(data) {
  const r = data.route || {}; if (QUOTE_ONLY[r.service] || WB.isWarehousing(data)) return null;
  const ok = (v) => v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v));
  if (ok(r.pickup_lat) && ok(r.pickup_lng)) return null;
  const g = await GP.geocode({ address: r.pickup_address, city: r.origin, country: r.pickup_country }).catch(() => null);
  return g ? null : 'Pickup coordinates (pickup_latitude, pickup_longitude) are required: pin the pickup point on the map.';
}
function requiredErrors(data, photos = 0) {
  const e = routeErrors(data.route);
  if (isHousehold(data)) {   // no weight, dimensions, vehicle, loading options or cargo documents
    if (!data.schedule || !data.schedule.pickup_date) e['schedule.pickup_date'] = ['A pickup date is required.'];
    if (!(data.items || []).length && !str(data.description) && !photos) e.items = ['Add at least one item, a description or a photo.'];
    return e;
  }
  if (!data.cargo || !str(data.cargo.description)) e['cargo.description'] = ['Cargo description is required.'];
  if (!data.cargo || !Number.isFinite(Number(data.cargo.weight_kg)) || !(Number(data.cargo.weight_kg) > 0)) e['cargo.weight_kg'] = ['The weight must be a positive number.'];
  if (!data.cargo || !Number.isInteger(Number(data.cargo.quantity)) || Number(data.cargo.quantity) < 1) e['cargo.quantity'] = ['The package quantity must be a whole number greater than zero.'];
  if (data.vehicle && !VEHICLE_CLASSES[data.vehicle.tariff_class || data.vehicle.vehicle_class]) e['vehicle.vehicle_class'] = ['Select a valid vehicle class.'];   // optional now
  if (!data.schedule || !data.schedule.pickup_date) e['schedule.pickup_date'] = ['A pickup date is required.'];
  if (!data.handling || !data.handling.loading) e['handling.loading'] = ['Select a loading option.'];
  if (!data.handling || !data.handling.unloading) e['handling.unloading'] = ['Select an unloading option.'];
  return e;
}

/** A warehousing booking: no pickup/delivery; the warehouse is the place, the storage start date is the booking date. */
async function persistWarehousing(tx, customerId, x, p, svc) {
  const t = new Date(); const w = x.warehouse; const st = x.storage;
  const [{ n }] = await q('SELECT COALESCE(MAX(id), 0) n FROM bookings');
  const number = `BKG-${92000 + Number(n) + 1}-${Date.now().toString(36).slice(-3).toUpperCase()}`;
  const desc = `Storage ${st.space} ${st.space_unit} · ${w.storage_type} · ${st.duration_months} month(s) at ${w.name}`.slice(0, 255);
  await sequelize.query(`INSERT INTO bookings (number, customer_id, service, origin, destination, pickup_date, amount, status, cargo_description, weight_kg, pickup_address, delivery_address, handling, load_type,
     booking_type, booking_date, approval_status, payment_status, transport_mode, currency, total_packages, created_at, updated_at)
    VALUES (:n,:c,:sv,:o,:d,:p,:a,'Submitted',:cd,0,:pa,:da,:h,NULL,'Domestic Freight',:bd,'Not Submitted','Unpaid',NULL,:cur,1,:t,:t)`,
  { transaction: tx, replacements: { n: number, c: customerId, sv: svc.name, o: w.city || w.name, d: w.name, p: st.start_date, a: p.total, cd: desc, pa: w.address || w.name, da: w.address || w.name, h: st.handling_requests.join(', ').slice(0, 190) || null, bd: t.toISOString().slice(0, 10), cur: p.currency, t } });
  const [b] = await sequelize.query('SELECT id FROM bookings WHERE number=:n', { transaction: tx, replacements: { n: number }, type: 'SELECT' }); const id = b.id;
  for (const type of ['Pickup', 'Delivery']) await sequelize.query('INSERT INTO booking_addresses (booking_id,type,name,phone,country,city,address,scheduled_date,scheduled_time,created_at,updated_at) VALUES (:id,:type,:name,NULL,NULL,:city,:address,:date,NULL,:t,:t)', { transaction: tx, replacements: { id, type, name: w.name, city: w.city || null, address: w.address || w.name, date: type === 'Pickup' ? st.start_date : null, t } });
  await sequelize.query("INSERT INTO booking_cargo_details (booking_id,description,category,packages,weight,weight_unit,extra,created_at,updated_at) VALUES (:id,:d,'storage',1,0,'kg',:x,:t,:t)", { transaction: tx, replacements: { id, d: desc, x: JSON.stringify({ warehouse: w, storage: st }), t } });
  await sequelize.query('INSERT INTO booking_pricing (booking_id,version,is_current,freight,additional,total,currency,source,tariff_id,locked,created_at,updated_at) VALUES (:id,1,:cur,:f,:ad,:tot,:c,:src,NULL,false,:t,:t)', { transaction: tx, replacements: { id, cur: true, f: p.storage_fee, ad: p.handling_total, tot: p.total, c: p.currency, src: 'warehouse', t } });
  if (x.id) await sequelize.query("UPDATE booking_drafts SET status='Submitted', booking_id=:b, updated_at=:t WHERE id=:i", { transaction: tx, replacements: { b: id, t, i: x.id } });
  return { id, number, status: 'Submitted', amount: p.total, currency: p.currency, service: svc.name };
}

/** Shared truck loading: load_type "full" (default) or "shared", with volume (given, or from package sizes) and date_flex_days 0-2. */
const SHARED_LOCAL = 'Shared truck loading is not available for local moves yet. Book a full truck.';
function sharedFields(b, cargo, data) {
  const type = String(b.load_type || 'full').toLowerCase();
  if (!['full', 'shared'].includes(type)) throw E('load_type', 'load_type must be "full" or "shared".');
  if (type === 'full') return { load_type: 'full' };
  assertShareable(cargo, data);
  const flex = b.date_flex_days === undefined || b.date_flex_days === '' ? 0 : Number(b.date_flex_days);
  if (![0, 1, 2].includes(flex)) throw E('date_flex_days', 'date_flex_days must be 0, 1 or 2.');
  const sized = (cargo.packages || []).length && cargo.packages.every((p) => Number(p.length_m) > 0 && Number(p.width_m) > 0 && Number(p.height_m) > 0);
  const volume = Number(cargo.volume_m3) > 0 ? Number(cargo.volume_m3) : sized ? +cargo.packages.reduce((s, p) => s + Number(p.length_m) * Number(p.width_m) * Number(p.height_m) * (Number(p.quantity) > 0 ? Number(p.quantity) : 1), 0).toFixed(3) : 0;
  if (!(volume > 0)) throw E('volume_m3', 'For a shared booking send volume_m3, or packages[] with quantity, length_m, width_m and height_m.');
  return { load_type: 'shared', date_flex_days: flex, volume_m3: volume };
}
function assertShareable(cargo, data) {
  const service = String((data.route || {}).service || '');
  if (!/road_freight/.test(service)) throw E('load_type', 'Only road freight bookings can share a truck.');
  if (data.hazardous || data.specialized || (cargo.special_handling || []).includes('hazardous') || HAZ.test([cargo.category, cargo.nature, cargo.description].join(' ').replace(/non[- ]?(hazardous|dangerous|explosive|flammable|toxic)/gi, ''))) throw E('load_type', 'Hazardous goods cannot share a truck. Book a full truck.');
}

async function persistBooking(tx, customerId, x, p, svc) {
  const t = new Date();
  const [{ n }] = await q('SELECT COALESCE(MAX(id), 0) n FROM bookings'); // MAX(id), never COUNT: counts shrink after deletes and would reuse numbers
  const number = `BKG-${92000 + Number(n) + 1}-${Date.now().toString(36).slice(-3).toUpperCase()}`;
  const route = x.route; const cargo = x.cargo; const vehicle = x.vehicle || DEFAULT_VEHICLE; const schedule = x.schedule; const handling = x.handling || {};
  const bookingType = svc.group === 'international' ? 'International Freight' : 'Domestic Freight';
  const mode = bookingType === 'International Freight' ? null : 'Road';
  const status = !p.manual && ['domestic_road_freight_ftl', 'domestic_road_freight_ltl', 'parcel_express', 'express_courier', 'cold_chain'].includes(svc.id) ? 'Submitted' : 'Pending';
  await sequelize.query(`INSERT INTO bookings
    (number, customer_id, service, origin, destination, pickup_date, amount, status, cargo_description, weight_kg, pickup_address, delivery_address, handling, load_type,
     booking_type, booking_date, approval_status, payment_status, transport_mode, currency, total_packages, created_at, updated_at)
    VALUES (:n,:c,:sv,:o,:d,:p,:a,:st,:cd,:w,:pa,:da,:h,:lt,:bt,:bd,'Not Submitted','Unpaid',:tm,:cur,:pk,:t,:t)`,
  { transaction: tx, replacements: { n: number, c: customerId, sv: svc.name.slice(0, 40), o: route.origin, d: route.destination, p: schedule.pickup_date, a: p.total,
    cd: cargo.description, w: cargo.weight_kg, pa: route.pickup_address, da: route.delivery_address,
    h: [ ...(cargo.special_handling || []), handling.loading ].filter(Boolean).join(', ').slice(0, 24), lt: (vehicle.tariff_class || vehicle.vehicle_class) === 'light' ? 'LTL' : 'FTL',
    bt: bookingType, bd: t.toISOString().slice(0, 10), tm: mode, cur: p.currency, pk: cargo.quantity, st: status, t } });
  const [b] = await sequelize.query('SELECT id FROM bookings WHERE number=:n', { transaction: tx, replacements: { n: number }, type: 'SELECT' });
  const id = b.id;
  if (x.preferred_partner_id) { try { await sequelize.query('UPDATE bookings SET preferred_partner_id = :p WHERE id = :i', { transaction: tx, replacements: { p: Number(x.preferred_partner_id), i: id } }); } catch (e) { /* column not migrated yet */ } }
  const pointOf = async (side, a) => (route[`${side}_lat`] != null && route[`${side}_lng`] != null ? { lat: Number(route[`${side}_lat`]), lng: Number(route[`${side}_lng`]), source: route[`${side}_geo_source`] || 'device' } : await GP.geocode({ address: a.address, city: a.city, country: a.country }).catch(() => null));   // no pin from the app: city-centre estimate (flagged approximate)
  // the contact company falls back to the customer's own company when the form left it empty (pickup side: the customer is the sender)
  const custCompany = ((await sequelize.query('SELECT legal_name FROM corporate_customers WHERE customer_id = :c', { transaction: tx, replacements: { c: customerId }, type: 'SELECT' }))[0] || {}).legal_name || null;
  for (const a of [
    { type: 'Pickup', side: 'pickup', name: route.pickup_contact_name, company: route.pickup_contact_company || custCompany, phone: route.pickup_contact_phone, country: route.pickup_country, city: route.origin, address: route.pickup_address, date: schedule.pickup_date, time: null },
    { type: 'Delivery', side: 'delivery', name: route.delivery_contact_name, company: route.delivery_contact_company || null, phone: route.delivery_contact_phone, country: route.delivery_country, city: route.destination, address: route.delivery_address, date: null, time: null },
  ]) {
    const { side, ...row } = a; const pt = await pointOf(side, row);
    if (!row.country) row.country = (pt && isoCountry(GP.countryOf(pt.lat, pt.lng))) || (p.currency === 'INR' ? 'India' : null);   // never store an empty country: Admin's Edit form would default to Cameroon
    await sequelize.query(`INSERT INTO booking_addresses (booking_id,type,name,company,phone,country,city,address,scheduled_date,scheduled_time,latitude,longitude,geo_source,created_at,updated_at)
      VALUES (:id,:type,:name,:company,:phone,:country,:city,:address,:date,:time,:la,:lo,:gs,:t,:t)`, { transaction: tx, replacements: { id, ...row, la: pt ? pt.lat : null, lo: pt ? pt.lng : null, gs: pt ? pt.source : null, t } });
  }
  const pk0 = (cargo.packages || [])[0] || {}; const sh = cargo.special_handling || [];
  const numOrNull = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
  const dimsM = [pk0.length_m, pk0.width_m, pk0.height_m].map(numOrNull);
  const vol = numOrNull(cargo.volume_m3) || (dimsM.every(Boolean) ? +(dimsM[0] * dimsM[1] * dimsM[2] * Number(cargo.quantity || 1)).toFixed(3) : null);
  const insured = (x.addons || p.addons || []).some((a) => /insur/i.test(String((a && (a.id || a.code || a.name)) || a)));
  await sequelize.query(`INSERT INTO booking_cargo_details (booking_id,description,category,packages,weight,weight_unit,length,width,height,dim_unit,volume,declared_value,fragile,insurance_required,loading_requirements,unloading_requirements,extra,created_at,updated_at)
    VALUES (:id,:description,:category,:quantity,:weight,'kg',:l,:w,:h,'m',:vol,:dv,:fr,:ins,:lr,:ur,:extra,:t,:t)`,
  { transaction: tx, replacements: { id, description: cargo.description, category: cargo.category, quantity: cargo.quantity, weight: cargo.weight_kg,
    l: dimsM[0], w: dimsM[1], h: dimsM[2], vol, dv: numOrNull(cargo.declared_value) ?? 0, fr: sh.includes('fragile') || sh.includes('this_way_up'), ins: insured || sh.includes('insurance'),
    lr: handling.loading || null, ur: handling.unloading || null,
    extra: JSON.stringify({ nature: cargo.nature, special_handling: cargo.special_handling, packages: cargo.packages, service_details: x.project || x.hazardous || x.bulk || null, parcel: x.parcel || null, pricing: p.pricing_model === 'parcel' ? { fx_rate: p.fx_rate, base_freight_xaf: p.base_freight_xaf, quote_id: p.quote_id || null, service_level: p.service_level, zone: p.zone, weight_band_kg: p.weight_band_kg, chargeable_kg: p.chargeable_kg, distance_km: p.distance_km, base_rate: p.base_rate, level_multiplier: p.level_multiplier, freight: p.freight } : null }), t } });
  await sequelize.query(`INSERT INTO booking_transport_requirements (booking_id,transport_mode,vehicle_type,vehicle_class_code,load_type,handling,loading_equipment,unloading_equipment,created_at,updated_at)
    VALUES (:id,:mode,:vehicle,:class_code,:load_type,:handling,:loading,:unloading,:t,:t)`,
  { transaction: tx, replacements: { id, mode, vehicle: x.vehicle ? String(vehicle.name).slice(0, 30) : null, class_code: x.vehicle ? vehicle.code || vehicle.vehicle_class : null, load_type: (vehicle.tariff_class || vehicle.vehicle_class) === 'light' ? 'LTL' : 'FTL',
    handling: handling.instructions || null, loading: handling.loading || null, unloading: handling.unloading || null, t } });
  await sequelize.query(`INSERT INTO booking_pricing (booking_id,version,is_current,freight,additional,total,currency,source,tariff_id,locked,created_at,updated_at)
    VALUES (:id,1,:current,:freight,:additional,:total,:currency,:source,:tariff,false,:t,:t)`,
  { transaction: tx, replacements: { id, current: true, freight: p.freight, additional: p.addons.reduce((sum, item) => sum + Number(item.amount), 0),
    total: p.total, currency: p.currency, tariff: p.tariff_id || null, source: p.manual ? 'manual' : (p.source || 'tariff'), t } });
  if (schedule.slot) {
    await sequelize.query('UPDATE booking_addresses SET scheduled_time=:time, updated_at=:t WHERE booking_id=:id AND type=:type',
      { transaction: tx, replacements: { time: schedule.slot.split('-')[0], t, id, type: 'Pickup' } });
  }
  if (cargo.load_type === 'shared') {
    assertShareable({ ...cargo, special_handling: [...sh, ...((x.handling || {}).special_handling || [])] }, x);
    await sequelize.query("UPDATE bookings SET sharing_mode='shared', date_flex_days=:f, load_volume_m3=:v WHERE id=:id", { transaction: tx, replacements: { f: cargo.date_flex_days, v: cargo.volume_m3, id } });
  }
  if (x.id) await sequelize.query("UPDATE booking_drafts SET status='Submitted', booking_id=:b, updated_at=:t WHERE id=:i",
    { transaction: tx, replacements: { b: id, t, i: x.id } });
  const serviceType = await LM.setMoveType(id, tx);
  if (serviceType === 'intracity' && cargo.load_type === 'shared') throw E('load_type', SHARED_LOCAL);
  return { id, number, status, amount: Number(p.total), currency: p.currency, service_type: serviceType };
}

/** The class the customer asked for, checked against the cargo weight. */
async function chosenClass(code, cargo) {
  const c = await VC.find(code);
  if (!c) throw E('vehicle_class', `The vehicle class must be one of: ${(await VC.list()).map((x) => x.code).join(', ')}.`);
  if (cargo && cargo.weight_kg > c.capacity_kg) throw E('vehicle_class', `A ${c.name} vehicle carries up to ${c.capacity_kg} kg; the cargo weighs ${cargo.weight_kg} kg.`);
  return c;
}
const wrap = (fn) => async (req, res) => fn(req, res, await customerOf(req.apiUser));
/** Customer quotation bidding: transporters quote the price, so no tariff is needed. */
const transportersQuote = (data) => require('../../services/Bidding').usesCustomerSelection(CATALOGUE.find((s) => s.id === (data.route || {}).service), data.cross_border && data.cross_border.corridor_id);
const photoCount = async (draftId) => Number((await one("SELECT COUNT(*) n FROM draft_files WHERE draft_id=:d AND kind='photo'", { d: draftId })).n);
const householdService = (service) => { if (!HH.SERVICES.includes(service)) throw E('booking_type', `A household booking needs a road freight service: ${HH.SERVICES.join(', ')}.`); };
const householdDraft = async (req, c) => { const d = await loadDraft(req, c); if (!isHousehold(d.data)) throw E('booking_type', 'This draft is not a household booking.'); return d; };
/** What persistBooking needs for a household booking: no weight (0 = not given) and no vehicle. */
async function householdCargo(data) {
  const items = data.items || [];
  const names = new Map((items.length ? await q('SELECT id, name_en FROM household_catalogue') : []).map((r) => [Number(r.id), r.name_en]));
  const text = str(data.description) || items.map((i) => `${i.custom_name || names.get(Number(i.catalogue_item_id)) || 'Item'} x${i.quantity}`).join(', ') || 'Household items (see photos)';
  return { category: 'household', nature: null, description: text.slice(0, 255), weight_kg: 0, quantity: items.reduce((t, i) => t + i.quantity, 0) || 1, special_handling: [], packages: [] };
}

module.exports = { localize,
  price, META,
  async meta(req, res) {
    if (req.params.key === 'vehicle-types') {
      const s = req.query; const local = s.service_type === 'intracity' || await LM.classify(LM.point(s.pickup_lat, s.pickup_lng), LM.point(s.delivery_lat, s.delivery_lng)) === 'intracity';
      return ok(res, await VC.list(s.country, { local }));
    }   // item 128: the Admin's classes
    if (req.params.key === 'additional-services') { try { const cat = await require('../../services/RoadPricing').servicesCatalogue({ ...req.query, ...(req.body || {}) }, ADDONS); const sq = norm(req.query.search); return ok(res, sq ? cat.filter((r) => norm(r.name).includes(sq) || norm(r.id).includes(sq)) : cat); } catch (e) { /* fall back to the static list below */ } }
    let rows = META[req.params.key];
    if (!rows) throw new ApiError(404, 'Unknown lookup.');
    if (req.query.country) rows = rows.filter((r) => !r.country || String(r.country).toUpperCase() === String(req.query.country).toUpperCase());
    const s = norm(req.query.search); ok(res, (s ? rows.filter((r) => norm(r.name).includes(s) || norm(r.id).includes(s)) : rows).map((r) => ({ ...r, code: r.id, label: r.name, description: r.description || null, ...(req.params.key === 'compliance-documents' ? { required: ['un_classification', 'msds'].includes(r.id) } : {}) })));
  },

  async availability(req, res) {
    const src = { ...req.query, ...(req.body || {}) };   // GET query or POST body
    need(src, 'origin', 'destination');
    const cls = Object.entries(VEHICLE_CLASSES).map(([id, [name]]) => ({ id, name }));
    const open = [];
    for (const c of cls) { try { const t = await findTariff(src.origin, src.destination, c.id); open.push({ ...c, distance_km: t.distance_km }); } catch (e) { /* no tariff for this class */ } }
    ok(res, { available: open.length > 0, vehicle_classes: open });
  },

  async popularRoutes(req, res) {
    const rows = await q("SELECT route, MIN(distance_km) distance_km, MIN(base_rate) from_rate FROM tariffs WHERE status='Active' AND deleted_at IS NULL GROUP BY route ORDER BY route LIMIT 10");
    ok(res, rows.map((r) => { const [origin, destination] = String(r.route).split(/\s*(?:→|->)\s*/); return { origin, destination, distance_km: Number(r.distance_km), from_rate_xaf: Number(r.from_rate), currency: 'XAF' }; }));
  },

  /** POST /parcel/quote {origin, destination, weight_kg, dimensions, [addons]} -> price per service level (or one level via service_level). */
  async parcelQuote(req, res) {
    const b = req.body || {}; need(b, 'origin', 'destination');
    const dim = b.dimensions && typeof b.dimensions === 'object' ? b.dimensions : b; const dimensions = { length_cm: ps(dim.length_cm), width_cm: ps(dim.width_cm), height_cm: ps(dim.height_cm) };
    if (!(ps(b.weight_kg) > 0)) throw E('weight_kg', 'The weight must be a positive number.');
    const levels = b.service_level ? [str(b.service_level)] : Object.keys(PR.LEVELS); const out = [];
    for (const id of levels) {
      if (!PR.LEVELS[id]) throw E('service_level', `The service level must be one of: ${Object.keys(PR.LEVELS).join(', ')}.`);
      try {
        const args = { origin: str(b.origin), destination: str(b.destination), weight_kg: ps(b.weight_kg), dimensions, service_level: id, addons: Array.isArray(b.addons) ? b.addons : [] };
        const p = await parcelPrice(args); const closed = await PF.cutoffReason(id, str(b.pickup_date), p.currency);
        if (closed) { if (b.service_level) throw E('service_level', closed); out.push({ service_level: id, name: PR.LEVELS[id].name, eta: PR.LEVELS[id].days, available: false, reason: closed }); continue; }
        out.push({ service_level: id, name: PR.LEVELS[id].name, eta: PR.LEVELS[id].days, available: true, ...p, ...(await PF.saveQuote(PF.quoteInputs(args), p)) });
      }
      catch (e) { if (b.service_level || !(e instanceof ApiError) || e.status !== 422 || (e.fieldErrors && e.fieldErrors.route)) throw e; out.push({ service_level: id, name: PR.LEVELS[id].name, eta: PR.LEVELS[id].days, available: false, reason: (e.fieldErrors && e.fieldErrors.service_level && e.fieldErrors.service_level[0]) || e.message }); }
    }
    ok(res, { origin: str(b.origin), destination: str(b.destination), weight_kg: ps(b.weight_kg), chargeable_kg: Math.round(PR.chargeable(ps(b.weight_kg), dimensions) * 100) / 100, currency: (out.find((x) => x.available) || {}).currency || 'XAF', levels: out });
  },

  async routeCalc(req, res) {
    const b = req.body || {}; need(b, 'origin', 'destination');
    const side = (p, alias) => { const o = b[p] && typeof b[p] === 'object' ? b[p] : {}; return LM.point(b[`${p}_lat`] ?? b[`${alias}_lat`] ?? o.lat, b[`${p}_lng`] ?? b[`${alias}_lng`] ?? o.lng); };
    const from = side('pickup', 'origin'); const to = side('delivery', 'destination');
    const type = await LM.classify(from, to); const figures = type ? await LM.routeFigures(from, to, type) : null;
    if (type === 'intracity') return ok(res, { origin: str(b.origin), destination: str(b.destination), service_type: type, ...figures, eta_hours: Math.ceil(figures.duration_minutes / 60), transit_days: 0, stops: [], price_on_request: true, reason: 'Transporters quote the price after you submit.', estimated_price: null, currency: CR.decide({ origin: b.origin, destination: b.destination, originCountry: isoCountry(GP.countryOf(from.lat, from.lng)) }).currency });
    if (!type && norm(b.origin) === norm(b.destination)) throw new ApiError(422, 'The given data was invalid.', { pickup_lat: ['Send pickup_lat, pickup_lng, delivery_lat and delivery_lng for a move inside one city.'] });
    const t = await findTariff(b.origin, b.destination, b.vehicle_class || 'heavy').catch(async () => { for (const k of Object.keys(VEHICLE_CLASSES)) { try { return await findTariff(b.origin, b.destination, k); } catch (e) { /* next */ } } return null; });
    if (!t) { const RP = require('../../services/RoadPricing'); const r = await RP.estimate({ ...b, pickup: b.pickup || { city: b.origin, state: b.origin_state, lat: b.origin_lat, lng: b.origin_lng }, delivery: b.delivery || { city: b.destination, state: b.destination_state, lat: b.destination_lat, lng: b.destination_lng } }, { persist: false }); return ok(res, { origin: str(b.origin), destination: str(b.destination), service_type: type, distance_km: (r.route || {}).distance_km || (figures && figures.distance_km) || null, duration_minutes: figures && figures.duration_minutes, price_on_request: true, reason: r.price_on_request ? r.reason : 'No tariff row for this lane; use the pricing estimate.', estimated_price: null, currency: r.currency || null, stops: stopsFor(b.origin, b.destination) }); }
    const km = Number(t.distance_km);
    ok(res, { origin: str(b.origin), destination: str(b.destination), service_type: type, distance_km: km, duration_minutes: figures ? figures.duration_minutes : Math.round((km / 45) * 60), eta_hours: Math.ceil(km / 50), transit_days: Math.max(1, Math.ceil(km / 400)), stops: stopsFor(b.origin, b.destination), base_price: Number(t.base_rate), per_km: Number(t.per_km), estimated_price: Number(t.base_rate) + Number(t.per_km) * km, currency: 'XAF', tariff_id: t.id });
  },

  async cargoCalc(req, res) {
    const b = req.body || {}; const e = {};
    const n = (k) => { const v = Number(b[k]); if (!(v > 0)) e[k] = [`The ${k} must be a positive number.`]; return v; };
    const l = n('length_m'); const w = n('width_m'); const h = n('height_m'); const qty = b.quantity === undefined ? 1 : Number(b.quantity);
    if (!(qty >= 1) || !Number.isInteger(qty)) e.quantity = ['The quantity must be a whole number of at least 1.'];
    if (Object.keys(e).length) throw new ApiError(422, 'The given data was invalid.', e);
    const cw = await require('../../services/RoadPricing').chargeableWeight({ ...b, quantity: qty }).catch(() => ({}));
    const totalVol = +(l * w * h * qty).toFixed(3); const actual = Number(b.weight_kg) > 0 ? Number(b.weight_kg) : 0;
    let ckg = Number(cw.chargeable_weight_kg ?? cw.kg); if (!Number.isFinite(ckg) || !(ckg > 0)) ckg = Math.max(actual, Math.ceil(totalVol * await volumetricFactor()));   // never null: the app hides the words when it is (167 kg/m3 is only the fallback when the engine gave none)
    ok(res, { unit_volume_m3: +(l * w * h).toFixed(3), quantity: qty, total_volume_m3: totalVol, ...cw, chargeable_weight_kg: ckg });
  },

  async vehicleAvailability(req, res) {
    const rows = await q("SELECT type, COUNT(*) n FROM vehicles WHERE status='Available' AND deleted_at IS NULL GROUP BY type");
    ok(res, Object.entries(VEHICLE_CLASSES).map(([id, [name, cap]]) => ({ id, name, capacity_tonnes: cap, available: rows.filter((r) => norm(r.type).includes(norm(name))).reduce((s, r) => s + Number(r.n), 0) })));
  },

  async slots(req, res) {
    const date = str(req.query.date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) throw E('date', 'A valid date (YYYY-MM-DD) is required.');
    const { from, type } = await scheduleQuery(req.query);
    if (type === 'intracity') {
      if (!from) throw E('pickup_lat', 'Send pickup_lat and pickup_lng so the slots use the pickup location time.');
      const { past_date: past, ...out } = LM.slotsFor(date, from);
      if (past) throw E('date', 'The date cannot be in the past.');
      return ok(res, out);
    }
    const now = LM.localNow(LM.timezoneFor(from));
    if (date < now.date) throw E('date', 'The date cannot be in the past.');
    ok(res, { date, slots: LM.openSlots(date, type, now) });
  },

  async quoteCalc(req, res) {
    const b = req.body || {}; need(b, 'origin', 'destination');
    const result = await price(b.origin, b.destination, b.vehicle_class || 'heavy', Array.isArray(b.addons) ? b.addons : []);
    if (!(Number.isFinite(result.total) && result.total > 0)) throw E('route', 'The configured tariff does not produce a positive total.');
    ok(res, { ...result, is_estimate: true });   // indicative tariff amount only: the final price is set by ASHIA after review
  },

  /** GET /customer/household/catalogue?search=&category=&lang=en|fr|ar */
  async householdCatalogue(req, res) { ok(res, await HH.catalogue({ ...req.query, lang: req.query.lang || String(req.get('Accept-Language') || '').slice(0, 2).toLowerCase() })); },

  saveItems: wrap(async (req, res, c) => {
    const d = await householdDraft(req, c); const b = req.body || {}; const patch = {};
    if (b.items !== undefined) patch.items = await HH.cleanItems(b.items);
    if (b.description !== undefined) patch.description = str(b.description).slice(0, 255);
    if (b.vehicle_class !== undefined) patch.vehicle = VC.draftVehicle(await chosenClass(str(b.vehicle_class)));
    if (!Object.keys(patch).length) throw E('items', 'Send items and / or description.');
    ok(res, await saveDraft(d, patch), 'Items saved.');
  }),

  saveAccess: wrap(async (req, res, c) => {
    const d = await householdDraft(req, c);
    const b = req.body || {}; const patch = { access: HH.cleanAccess(b, d.data.access) };
    if (b.vehicle_class !== undefined) patch.vehicle = VC.draftVehicle(await chosenClass(str(b.vehicle_class)));
    ok(res, await saveDraft(d, patch), 'Access details saved.');
  }),

  householdEstimate: wrap(async (req, res, c) => {
    const d = await loadDraft(req, c, false); if (!isHousehold(d.data)) throw E('booking_type', 'This draft is not a household booking.');
    ok(res, await HH.estimate(d.data.items || [], (d.data.route || {}).pickup_country));
  }),

  createDraft: wrap(async (req, res, c) => {
    const kind = HH.kindOf((req.body || {}).booking_type);
    const route = routeSection({ ...(req.body || {}), ...(await pointsOf(c, req.body || {})) });
    if (kind === 'household') householdService(route.service);
    const t = new Date();
    await sequelize.query("INSERT INTO booking_drafts (customer_id, status, data, created_at, updated_at) VALUES (:c,'Draft',:j,:t,:t)", { replacements: { c: c.id, j: JSON.stringify({ route, booking_type: kind }), t } });
    const [d] = await q('SELECT id FROM booking_drafts WHERE customer_id=:c ORDER BY id DESC LIMIT 1', { c: c.id });
    ok(res, { id: d.id, status: 'Draft', service_type: await draftMoveType({ route }), sections_done: ['route'], data: { route, booking_type: kind } }, 'Draft created.', 201);
  }),

  listDrafts: wrap(async (req, res, c) => {
    const sc = str(req.query.service_code);
    const rows = await q("SELECT id, status, data, updated_at FROM booking_drafts WHERE customer_id=:c AND status='Draft' ORDER BY updated_at DESC, id DESC LIMIT 100", { c: c.id });
    ok(res, rows.map((r) => ({ r, data: parse(r.data) })).filter(({ data }) => !sc || (data.route && data.route.service === sc)).map(({ r, data }) => {
      const rt = data.route || {};
      return { id: r.id, service_code: rt.service || null, status: r.status, sections_done: sectionList(data).filter((x) => data[x]), updated_at: r.updated_at, summary: [rt.origin, rt.destination].filter(Boolean).join(' → ') || 'Draft booking' };
    }));
  }),

  getDraft: wrap(async (req, res, c) => { const d = await loadDraft(req, c, false); ok(res, { id: d.id, status: d.status, service_type: await draftMoveType(d.data), sections_done: sectionList(d.data).filter((s) => d.data[s]), data: d.data }); }),

  updateDraft: wrap(async (req, res, c) => {
    const d = await loadDraft(req, c); const b = req.body || {};
    if (b.booking_type !== undefined) {
      d.data.booking_type = HH.kindOf(b.booking_type);
      if (isHousehold(d.data)) householdService(b.service || (d.data.route || {}).service);
    }
    if (WB.isWarehousing(d.data) && (b.warehouse || b.storage)) {   // warehousing sections may also arrive via PATCH { warehouse: {...} } / { storage: {...} }
      const patch = {};
      if (b.warehouse) patch.warehouse = await WB.warehouseSection(b.warehouse);
      if (b.storage) patch.storage = WB.storageSection({ start_date: (d.data.storage || {}).start_date, ...b.storage }, patch.warehouse || d.data.warehouse);
      return ok(res, await saveDraft(d, patch), 'Draft updated.');
    }
    const qsec = QUOTE_ONLY[(d.data.route || {}).service];
    if (qsec && (b.request || b[qsec] || b[SEC_ALIAS[qsec]] || ['origin', 'destination', 'pickup_date', 'cargo_description', 'weight_kg', 'contact_name', 'contact_phone', 'notes'].some((k) => b[k] !== undefined))) return ok(res, await saveQuoteOnly(d, b, qsec), 'Draft updated.');
    const route = routeSection({ ...b, ...(await pointsOf(c, b)) }, d.data.route);
    if (isHousehold(d.data)) householdService(route.service);
    ok(res, await saveDraft(d, { route }), 'Draft updated.');
  }),

  /** Partners the customer may choose for a country/service/mode (Master Data -> Partner Options by Country). GET /partner-options?country&service&mode */
  async partnerOptions(req, res) {
    const MI = require('../../services/MasterItems'); const src = { ...req.query };
    if (!src.country) throw new ApiError(422, 'country is required.');
    const rules = await MI.hasPartnerRules(src.country); const list = rules ? await MI.eligiblePartners({ country: src.country, service: src.service, mode: src.mode }) : [];
    ok(res, { restricted: rules, partners: list.map((p) => ({ id: p.partner_id, name: p.name, priority: p.priority })) });
  },

  /** PUT .../drafts/:id/partner { partner_id|null } — optional preferred partner, validated against the master partner rules. */
  savePartner: wrap(async (req, res, c) => {
    const d = await loadDraft(req, c); const pid = req.body && req.body.partner_id; const MI = require('../../services/MasterItems');
    if (pid === null || pid === undefined || pid === '') return ok(res, await saveDraft(d, { preferred_partner_id: null }), 'Partner choice cleared.');
    const country = (d.data.pickup && d.data.pickup.country) || (d.data.route && d.data.route.pickup_country) || d.data.pickup_country;
    if (!country) throw E('partner_id', 'Set the pickup country first.');
    const list = await MI.eligiblePartners({ country, service: d.data.service, mode: d.data.mode });
    if (!list.some((p) => String(p.partner_id) === String(pid))) throw E('partner_id', 'This partner is not available for the selected country/service.');
    ok(res, await saveDraft(d, { preferred_partner_id: Number(pid) }), 'Partner saved.');
  }),

  /** Warehousing: PUT .../drafts/:id/warehouse { warehouse_id, storage_type } */
  saveWarehouse: wrap(async (req, res, c) => {
    const d = await loadDraft(req, c); if (!WB.isWarehousing(d.data)) throw E('service', 'This draft is not a warehousing booking.');
    const warehouse = await WB.warehouseSection(req.body || {});
    ok(res, await saveDraft(d, { warehouse }), 'Warehouse saved.');
  }),

  /** Warehousing: PUT .../drafts/:id/storage { space, space_unit, duration, duration_months?, conditions[], handling_requests[], start_date? } */
  saveStorage: wrap(async (req, res, c) => {
    const d = await loadDraft(req, c); if (!WB.isWarehousing(d.data)) throw E('service', 'This draft is not a warehousing booking.');
    const storage = WB.storageSection(req.body || {}, d.data.warehouse);
    ok(res, await saveDraft(d, { storage }), 'Storage requirements saved.');
  }),

  saveCargo: wrap(async (req, res, c) => {
    const d = await loadDraft(req, c); const b = { ...(req.body || {}) };
    // optional packages[]: [{ quantity, weight_kg, length_m, width_m, height_m }] -> totals (weight_kg/quantity may also be sent directly)
    const pk = Array.isArray(b.packages) ? b.packages.filter((p) => p && typeof p === 'object') : [];
    if (pk.length) {
      if (pk.some((p) => p.quantity !== undefined && (!Number.isInteger(Number(p.quantity)) || Number(p.quantity) < 1))) throw E('quantity', 'Each package quantity must be a whole number greater than zero.');
      b.quantity = pk.reduce((s, p) => s + (p.quantity === undefined ? 1 : Number(p.quantity)), 0);
      if (!(Number(b.weight_kg) > 0)) b.weight_kg = pk.reduce((s, p) => s + Number(p.weight_kg || 0) * (Number(p.quantity) > 0 ? Math.floor(Number(p.quantity)) : 1), 0);
    }
    need(b, 'category', 'description');
    if (!META['cargo-categories'].some((x) => x.id === b.category)) throw E('category', 'Unknown cargo category.');
    if (b.nature && !META['cargo-natures'].some((x) => x.id === b.nature)) throw E('nature', 'Unknown cargo nature.');
    if (!Number.isFinite(Number(b.weight_kg)) || !(Number(b.weight_kg) > 0)) throw E('weight_kg', 'The weight must be a positive number.');
    const quantity = b.quantity !== undefined ? b.quantity : (b.package_count !== undefined ? b.package_count : (Array.isArray(b.packages) ? undefined : b.packages));
    if (!Number.isInteger(Number(quantity)) || Number(quantity) < 1) throw E('quantity', 'The package quantity must be a whole number greater than zero.');
    const sh = Array.isArray(b.special_handling) ? b.special_handling : [];
    const badSh = sh.filter((x) => !META['special-handling'].some((o) => o.id === x)); if (badSh.length) throw E('special_handling', `Unknown option(s): ${badSh.join(', ')}.`);
    const cargo = { category: b.category, nature: b.nature || null, description: str(b.description).slice(0, 255), weight_kg: Number(b.weight_kg), quantity: Number(quantity), special_handling: sh, packages: pk,
      declared_value: (() => { if (b.declared_value === undefined || b.declared_value === null || b.declared_value === '') return null; const n = Number(b.declared_value); if (!Number.isFinite(n) || n < 0) throw E('declared_value', 'The declared goods value must be a valid number.'); return n || null; })(),
      volume_m3: Number(b.volume_m3) > 0 ? Number(b.volume_m3) : null };
    Object.assign(cargo, sharedFields(b, cargo, d.data));
    if (cargo.load_type === 'shared' && await draftMoveType(d.data) === 'intracity') throw E('load_type', SHARED_LOCAL);
    if (d.data.vehicle && cargo.weight_kg > (d.data.vehicle.capacity_kg || VEHICLE_CLASSES[d.data.vehicle.vehicle_class][1] * 1000)) throw E('weight_kg', 'The weight exceeds the capacity of the selected vehicle; change the vehicle first.');
    ok(res, await saveDraft(d, { cargo }), 'Cargo saved.');
  }),

  /**
   * Parcel form: PUT /customer/bookings/drafts/:id/parcel. Validates the parcel fields and fills the draft's route / cargo / vehicle / schedule /
   * handling sections, so the normal POST /drafts/:id/submit then works (tariff-priced, or a quote request when the route has no tariff).
   */
  saveParcel: wrap(async (req, res, c) => {
    const d = await loadDraft(req, c); const b = req.body || {}; const e = {}; const prev = d.data.route || {};
    const add = (k, m) => { e[k] = [m]; };
    const origin = str(b.origin) || prev.origin; const destination = str(b.destination) || prev.destination;
    const pickupAddr = str(b.pickup_address) || prev.pickup_address; const deliveryAddr = str(b.delivery_address) || prev.delivery_address;
    if (!origin) add('origin', 'Pickup city is required.'); if (!destination) add('destination', 'Delivery city is required.');
    if (origin && destination && norm(origin) === norm(destination)) add('destination', 'The destination must differ from the origin.');
    if (!pickupAddr) add('pickup_address', 'Pickup address is required.'); if (!deliveryAddr) add('delivery_address', 'Delivery address is required.');
    if (!str(b.receiver_name)) add('receiver_name', 'The receiver name is required.');
    if (!/^\+?[0-9][0-9 ()-]{6,18}$/.test(str(b.receiver_phone))) add('receiver_phone', 'A valid receiver phone number is required.');
    const cats = [...META['cargo-categories'].map((x) => x.id), ...PARCEL_CATEGORIES];
    if (!str(b.category)) add('category', 'The category is required.'); else if (!cats.includes(str(b.category))) add('category', `The category must be one of: ${cats.join(', ')}.`);
    const w = Number(b.weight_kg); if (!Number.isFinite(w) || !(w > 0)) add('weight_kg', 'The weight must be a positive number.'); else if (w > PARCEL_MAX_KG) add('weight_kg', `Parcels are limited to ${PARCEL_MAX_KG} kg; use Road Freight for heavier consignments.`);
    const dim = b.dimensions && typeof b.dimensions === 'object' ? b.dimensions : b; const dims = {};
    for (const [k, alt] of [['length_cm', 'length'], ['width_cm', 'width'], ['height_cm', 'height']]) { const v = Number(dim[k] !== undefined ? dim[k] : dim[alt]); if (!(v > 0)) add(`dimensions.${k}`, `The ${k.replace('_cm', '')} must be a positive number (cm).`); else if (v > PARCEL_MAX_CM) add(`dimensions.${k}`, `The ${k.replace('_cm', '')} cannot exceed ${PARCEL_MAX_CM} cm.`); dims[k] = v; }
    const chg = PR.chargeable(w, dims); if (!e.weight_kg && !e['dimensions.length_cm'] && !e['dimensions.width_cm'] && !e['dimensions.height_cm'] && chg > PARCEL_MAX_KG) add('dimensions.length_cm', `The volumetric weight (${Math.round(chg)} kg) exceeds the ${PARCEL_MAX_KG} kg parcel limit; use Road Freight.`);
    const level = str(b.service_level); if (!META['parcel-service-levels'].some((x) => x.id === level)) add('service_level', `The service level must be one of: ${META['parcel-service-levels'].map((x) => x.id).join(', ')}.`);
    if (!(b.declaration === true || b.declaration === 'true' || b.declaration === 1 || b.declaration === '1')) add('declaration', 'You must accept the declaration (no prohibited items).');
    const pickup = str(b.pickup_date) || new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(pickup) || Number.isNaN(Date.parse(pickup))) add('pickup_date', 'A valid pickup_date (YYYY-MM-DD) is required.'); else if (pickup < new Date().toISOString().slice(0, 10)) add('pickup_date', 'The pickup date cannot be in the past.');
    if (Object.keys(e).length) throw new ApiError(422, 'The given data was invalid.', e);
    const qty = Number.isInteger(Number(b.quantity)) && Number(b.quantity) >= 1 ? Number(b.quantity) : 1;
    const route = routeSection({ service: prev.service || str(b.service) || 'parcel_express', origin, destination, pickup_address: pickupAddr, delivery_address: deliveryAddr, delivery_type: prev.delivery_type || 'door_to_door', ...(await pointsOf(c, b)) }, prev);
    Object.assign(route, { pickup_contact_name: str(b.sender_name) || prev.pickup_contact_name || c.name || 'Sender', pickup_contact_phone: str(b.sender_phone) || prev.pickup_contact_phone || c.phone || str(b.receiver_phone), delivery_contact_name: str(b.receiver_name), delivery_contact_phone: str(b.receiver_phone) });
    const cargo = { category: str(b.category), nature: 'boxed', description: str(b.description).slice(0, 255) || `Parcel (${str(b.category)})`, weight_kg: w, quantity: qty, special_handling: Array.isArray(b.special_handling) ? b.special_handling : [], packages: [{ quantity: qty, weight_kg: w, length_m: dims.length_cm / 100, width_m: dims.width_cm / 100, height_m: dims.height_cm / 100 }] };
    const parcel = { receiver_name: route.delivery_contact_name, receiver_phone: route.delivery_contact_phone, category: cargo.category, weight_kg: w, dimensions: dims, service_level: level, declaration: true, declared_value: Number(b.declared_value) > 0 ? Number(b.declared_value) : null, accepted_at: new Date().toISOString(), quote_id: str(b.quote_id) || null };
    let pricing = null;
    const args = { origin, destination, weight_kg: w, dimensions: dims, service_level: level, addons: d.data.addons || [] };
    try { pricing = parcel.quote_id ? await PF.lockedPrice(parcel.quote_id, PF.quoteInputs(args)) : await parcelPrice(args); const closed = await PF.cutoffReason(level, pickup, pricing.currency); if (closed) throw E('service_level', closed); } catch (x) { if (!(x instanceof ApiError) || !(x.fieldErrors && x.fieldErrors.route)) throw x; }   // no route tariff -> manual quote at submit
    const saved = await saveDraft(d, { route, cargo, vehicle: { vehicle_class: 'light', name: VEHICLE_CLASSES.light[0] }, schedule: { pickup_date: pickup, slot: str(b.slot) || null, service_level: level }, handling: { loading: 'manual', unloading: 'manual', instructions: str(b.instructions).slice(0, 255) }, parcel });
    ok(res, { ...saved, pricing }, 'Parcel details saved.');
  }),

  saveVehicle: wrap(async (req, res, c) => {
    const d = await loadDraft(req, c); const cls = str((req.body || {}).vehicle_class);
    const chosen = await chosenClass(cls, d.data.cargo);
    const road = isHousehold(d.data) || HH.SERVICES.includes((d.data.route || {}).service);
    if (!road && routeDone(d.data.route) && !(await transportersQuote(d.data))) {
      try { await findTariff(d.data.route.origin, d.data.route.destination, chosen.tariff_class); }
      catch (e) { throw new ApiError(422, e.message, { vehicle_class: [`No active tariff is configured for this route and vehicle class.`], route: [`${d.data.route.origin} to ${d.data.route.destination} is not configured for this vehicle class.`] }); }
    }
    ok(res, await saveDraft(d, { vehicle: VC.draftVehicle(chosen) }), 'Vehicle saved.');
  }),

  saveSchedule: wrap(async (req, res, c) => {
    const d = await loadDraft(req, c); const b = { ...(req.body || {}) };
    b.pickup_date = b.pickup_date || b.date; b.slot = b.slot || b.time_slot || b.pickup_time;   // accepted aliases
    need(b, 'pickup_date', 'slot');
    const date = str(b.pickup_date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) throw E('pickup_date', 'A valid pickup_date (YYYY-MM-DD) is required.');
    if (date < new Date().toISOString().slice(0, 10) && await draftMoveType(d.data) !== 'intracity') throw E('pickup_date', 'The pickup date cannot be in the past.');
    if (!/^\d{2}:\d{2}-\d{2}:\d{2}$/.test(str(b.slot))) throw E('slot', 'The slot must look like 08:00-10:00.');
    await assertSlotOpen(d.data, date, str(b.slot));
    ok(res, await saveDraft(d, { schedule: { pickup_date: date, slot: str(b.slot) } }), 'Schedule saved.');
  }),

  saveHandling: wrap(async (req, res, c) => {
    const d = await loadDraft(req, c); const b = req.body || {}; need(b, 'loading', 'unloading');
    for (const k of ['loading', 'unloading']) if (!LOADING.some((o) => o.id === b[k])) throw E(k, `Unknown ${k} option.`);
    ok(res, await saveDraft(d, { handling: { loading: b.loading, unloading: b.unloading, instructions: str(b.instructions).slice(0, 255) } }), 'Handling saved.');
  }),

  saveAddons: wrap(async (req, res, c) => {
    const d = await loadDraft(req, c); const rb = req.body || {}; const a = rb.addons || rb.additional_services || rb.services;   // aliases accepted
    if (!Array.isArray(a)) throw E('addons', 'The addons field must be an array (it may be empty).');
    const bad = a.filter((x) => !ADDONS[x]); if (bad.length) throw E('addons', `Unknown add-on(s): ${bad.join(', ')}.`);
    ok(res, await saveDraft(d, { addons: [...new Set(a)] }), 'Add-ons saved.');
  }),

  review: wrap(async (req, res, c) => {
    const d = await loadDraft(req, c, false);
    if (WB.isWarehousing(d.data)) {
      const ms = WB.missingSections(d.data); const mf = WB.missingFields(d.data); let pricing = null; let pricing_error = null;
      if (!ms.length && !Object.keys(mf).length) { try { pricing = WB.price(d.data); } catch (e) { pricing_error = e.message; } }
      return ok(res, { id: d.id, status: d.status, ...d.data, files: [], missing_documents: [], missing_sections: ms, missing_fields: mf, pricing, pricing_error, requires_quote: false, ready_to_submit: !!pricing });
    }
    const m = missing(d.data);
    let pricing = null; let pricing_error = null; let pricing_errors = null; let priced_manually = false;
    const quoteOnly = !!QUOTE_ONLY[(d.data.route || {}).service];
    if (quoteOnly) { priced_manually = true; pricing_error = 'This service is priced by our team: a quote request is created on submit.'; }
    else if (isHousehold(d.data)) { priced_manually = true; pricing_error = 'Household moves are quoted after submit.'; }
    else if (routeDone(d.data.route)) {
      try {
        pricing = await draftPrice(d.data);
        if (!(Number.isFinite(pricing.total) && pricing.total > 0)) { pricing_error = 'The configured tariff does not produce a positive total.'; pricing_errors = { route: [pricing_error] }; pricing = null; }
      } catch (e) { pricing_error = e.message; pricing_errors = e.errors || null; priced_manually = true; }
      if (!pricing && await transportersQuote(d.data)) { priced_manually = true; pricing_error = 'Transporters quote the price after you submit.'; pricing_errors = null; }   // a missing tariff is not an error here
    }
    const files = await q('SELECT id, kind, doc_type, original_name, size FROM draft_files WHERE draft_id=:d ORDER BY id', { d: d.id });
    const svc = d.data.route && CATALOGUE.find((s) => s.id === d.data.route.service);
    const missing_documents = isHousehold(d.data) ? [] : R.documentsFor(svc ? svc.group : 'domestic').filter((x) => x.required && !files.some((f) => f.doc_type === x.id)).map((x) => x.id);
    const missing_fields = requiredErrors(d.data, files.filter((f) => f.kind === 'photo').length); { const pe = await pickupError(d.data); if (pe) missing_fields.pickup_latitude = [pe]; }
    let household = {};
    if (isHousehold(d.data)) {
      const r = d.data.route || {}; const est = await HH.estimate(d.data.items || [], r.pickup_country);
      const z = await HH.classify({ lat: r.pickup_lat, lng: r.pickup_lng }, { lat: r.delivery_lat, lng: r.delivery_lng });
      const reasons = [...new Set([...est.review_reasons, ...((d.data.items || []).length ? [] : ['no_items']), ...(z.outside ? ['outside_zones'] : [])])];
      household = { estimate: est, service_type: z.service_type, needs_review: reasons.length > 0, review_reasons: reasons };
    }
    ok(res, { ...household, service_type: await draftMoveType(d.data), id: d.id, status: d.status, ...d.data, files, missing_documents, missing_sections: m, missing_fields, pricing, pricing_error, pricing_errors, requires_quote: priced_manually, is_estimate: true, ready_to_submit: !m.length && !Object.keys(missing_fields).length && ((!!pricing && pricing.total > 0) || priced_manually) });
  }),

  submit: wrap(async (req, res, c) => {
    const d = await loadDraft(req, c, false);
    if (d.status !== 'Draft') {
      const fixedServices = ['domestic_road_freight_ftl', 'domestic_road_freight_ltl', 'parcel_express', 'express_courier', 'cold_chain', 'warehousing'];
      const serviceId = d.data.route && d.data.route.service;
      if (d.status !== 'Submitted' || !d.booking_id || (!WB.isWarehousing(d.data) && !fixedServices.includes(serviceId))) throw new ApiError(409, 'This booking has already been submitted.', {}, 'CONFLICT');
      const booking = await one('SELECT id, number, status, amount, currency, payment_status FROM bookings WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: d.booking_id, c: c.id });
      if (!booking) throw new ApiError(409, 'The submitted booking could not be found.', {}, 'CONFLICT');
      const invoice = await sequelize.transaction((tx) => require('../../services/FreightAdminSync').raiseInvoiceForPriced(booking.id, tx));
      if (!invoice) throw new ApiError(409, 'The submitted booking does not have a fixed price.', {}, 'CONFLICT');
      if (invoice.created) await require('../../services/Notifier').notify(c.id, 'booking', 'Invoice ready', `Booking ${booking.number}: invoice ${invoice.number} is ready for ${invoice.amount} ${invoice.currency}.`, { booking_id: booking.id, invoice_id: invoice.id, invoice_number: invoice.number, screen: 'payment' });
      const { created: _created, ...invoiceResponse } = invoice;
      return ok(res, { ...booking, amount: Number(booking.amount), payment_status: String(booking.payment_status || 'Unpaid').toLowerCase().replace(/\s+/g, '_'), requires_quote: false, is_estimate: true, invoice: invoiceResponse }, 'Booking already submitted.', 200);
    }
    { const hz = d.data.hazardous || d.data.specialized; if (hz && HAZ.test(String(hz.nature || ''))) { const have = Array.isArray(hz.compliance_documents) ? hz.compliance_documents.map(String) : []; const miss = ['un_classification', 'msds'].filter((k) => !have.includes(k)); if (miss.length) throw new ApiError(422, 'The given data was invalid.', { 'hazardous.compliance_documents': [`Hazardous cargo requires: ${miss.join(', ')}.`] }); } }
    if (WB.isWarehousing(d.data)) {
      const ms = WB.missingSections(d.data); const mf = WB.missingFields(d.data);
      if (ms.length || Object.keys(mf).length) throw new ApiError(422, 'The booking is incomplete.', { ...mf, sections: ms });
      const p = WB.price(d.data);
      try { await require('../../services/CustomerMgmt').assertCanBook(c.id, p.total); } catch (e) { if (e.status) throw new ApiError(e.status, e.message, { customer: [e.message] }); throw e; }
      const svc = CATALOGUE.find((x) => x.id === 'warehousing');
      const submitted = await sequelize.transaction(async (tx) => {
        const created = await persistWarehousing(tx, c.id, { ...d.data, id: d.id }, p, svc);
        const invoice = await require('../../services/FreightAdminSync').raiseInvoiceForPriced(created.id, tx);
        return { created, invoice };
      });
      const { created, invoice } = submitted;
      if (invoice && invoice.created) await require('../../services/Notifier').notify(c.id, 'booking', 'Invoice ready', `Booking ${created.number}: invoice ${invoice.number} is ready for ${invoice.amount} ${invoice.currency}.`, { booking_id: created.id, invoice_id: invoice.id, invoice_number: invoice.number, screen: 'payment' });
      require('../../services/Notifier').notify(c.id, 'booking', 'Booking submitted', `Booking ${created.number} was submitted and is awaiting review.`, { booking_id: created.id }).catch(() => {});
      const { created: _invoiceCreated, ...invoiceResponse } = invoice;
      return ok(res, { ...created, payment_status: 'unpaid', invoice: invoiceResponse, requires_quote: false, is_estimate: true, quote_id: null, quote: null, pricing: p }, 'Booking submitted for approval.', 201);
    }
    const m = missing(d.data);
    if (d.data.parcel) { const pc = d.data.parcel; const closed = await PF.cutoffReason(pc.service_level, d.data.schedule && d.data.schedule.pickup_date); if (closed) throw E('service_level', closed);
      if (pc.quote_id) await draftPrice(d.data); }   // an expired or changed quote stops the submit instead of turning into a manual quote request
    const x = { ...d.data, id: d.id }; const household = isHousehold(x); const fields = requiredErrors(x, household ? await photoCount(d.id) : 0); { const pe = await pickupError(x); if (pe) fields.pickup_latitude = [pe]; }
    if (Object.keys(fields).length || m.length) throw new ApiError(422, 'The booking is incomplete.', { ...fields, sections: m });
    if (x.schedule && x.schedule.pickup_date) await assertSlotOpen(x, x.schedule.pickup_date, x.schedule.slot);
    if (norm(x.route.origin) === norm(x.route.destination) && !QUOTE_ONLY[x.route.service] && !LM.point(x.route.delivery_lat, x.route.delivery_lng)) throw E('delivery_latitude', 'Pin the delivery point on the map: pickup and delivery are in the same city.');
    if (household) { householdService(x.route.service); x.cargo = await householdCargo(x); x.addons = []; }
    // Cross-border (SRS v2): validate against the corridor on the server; the app never decides.
    const xb = x.cross_border || (req.body || {}).cross_border || null;
    if (xb && xb.corridor_id) {
      const v = await require('../../services/CrossBorder').validateBooking({ ...xb, commodity: xb.commodity || (x.cargo && x.cargo.description) });
      if (!v.ok) throw new ApiError(422, 'The cross-border request is not valid for this corridor.', { cross_border: v.errors.map((e) => e.message) });
    }
    // Fixed server-calculated pricing -> normal flow. No usable tariff (manual pricing) -> the booking is created and a quote request is raised automatically.
    const Bd = require('../../services/Bidding'); const direct = await Bd.usesCustomerSelection(CATALOGUE.find((s) => s.id === x.route.service), xb && xb.corridor_id);   // transporters quote; no tariff price, admin quote or approval
    let p = null; let manual = false;
    try { if (direct) throw new Error('transporter bidding'); if (household) throw new Error('household quote'); if (QUOTE_ONLY[x.route.service]) throw new Error('quote only'); p = await localize(await draftPrice(x), x.route.currency); } catch (e) { p = null; manual = true; }   // no usable tariff for this route/class -> quote
    if (p && !(Number.isFinite(p.total) && p.total > 0)) throw E('pricing.total', 'The configured tariff must produce a total greater than zero.');   // a misconfigured tariff is never silently quoted
    if (manual) p = { manual: true, total: 0, freight: 0, addons: [], currency: x.route.currency || CR.decide({ origin: x.route.origin, destination: x.route.destination }).currency, tariff_id: null };
    else { try { await require('../../services/CustomerMgmt').assertCanBook(c.id, p.total); } catch (e) { if (e.status) throw new ApiError(e.status, e.message, { customer: [e.message] }); throw e; } }
    const svc = CATALOGUE.find((s) => s.id === x.route.service);
    const RPS = require('../../services/RoadPricing'); const snapId = direct || household ? '' : String((req.body || {}).price_snapshot_id || '').trim(); let snap = null;
    if (snapId) { const chk = await RPS.check(snapId, c.id); if (chk.error) throw new ApiError(409, chk.message, { price_snapshot_id: [chk.message] }, chk.error); snap = chk.snapshot; }
    if (snap) await RPS.ensureSchema().catch((e) => console.error('[road-pricing] ensureSchema failed:', e.message));
    // Pricing-first workflow: the price the app showed was an ESTIMATE. Submitting never makes it the final price or raises an invoice: the booking becomes a quote request
    // (PENDING_PRICING) that admin prices in Pricing > Quotation Approval; the estimate is kept as a reference for the admin only.
    if (snap && !snap.price_on_request) { manual = true; p = { manual: true, total: 0, freight: 0, addons: [], currency: snap.currency || (p && p.currency) || null, tariff_id: null }; }
    const submitted = await sequelize.transaction(async (tx) => {
      const created = await persistBooking(tx, c.id, x, p, svc);
      Object.assign(created, await HH.onSubmit(tx, created.id, x));
      if (xb && xb.corridor_id) await sequelize.query('UPDATE bookings SET corridor_id=:c, incoterm=:i, customs_responsibility=:r, hs_code=:h, declared_value=:v, declared_currency=:u, consignee_tax_id=NULL, consignee_tax_id_enc=:t, import_permit_ref=:p, xb_border_post_pref=:bp WHERE id=:id', { transaction: tx, replacements: { c: xb.corridor_id, i: xb.incoterm || null, r: xb.customs_responsibility || null, h: xb.hs_code || null, v: xb.declared_value || null, u: xb.declared_currency || null, t: require('../../services/CrossBorderExtra').encTax(xb.consignee_tax_id), p: xb.import_permit_ref || null, bp: xb.border_post_id || null, id: created.id } });
      if (snap && !snap.price_on_request && Number(snap.total) > 0) { await sequelize.query('UPDATE bookings SET currency=:cu, price_snapshot_id=:s WHERE id=:i', { transaction: tx, replacements: { cu: snap.currency, s: snap.reference, i: created.id } }); created.currency = snap.currency; }   // amount stays 0 until a quotation is sent and accepted
      else if (snap) await sequelize.query('UPDATE bookings SET price_snapshot_id=:s WHERE id=:i', { transaction: tx, replacements: { s: snap.reference, i: created.id } });
      if (snap && !snap.price_on_request && Number(snap.total) > 0) { await RPS.safely(tx, 'saveBookingExtras', (sp) => RPS.saveBookingExtras(sp, created.id, snap)); }   // chosen services / vehicle / addresses only; no locked price (admin prices it)
      if (snap) { const lk = await RPS.lock(snap.reference, created.id, c.id, tx); if (lk.error) throw new ApiError(409, lk.message, { price_snapshot_id: [lk.message] }, lk.error); }
      const invoice = !manual ? await require('../../services/FreightAdminSync').raiseInvoiceForPriced(created.id, tx) : null;
      return { created, invoice };
    });
    const { created, invoice } = submitted;
    if (invoice && invoice.created) await require('../../services/Notifier').notify(c.id, 'booking', 'Invoice ready', `Booking ${created.number}: invoice ${invoice.number} is ready for ${invoice.amount} ${invoice.currency}.`, { booking_id: created.id, invoice_id: invoice.id, invoice_number: invoice.number, screen: 'payment' });
    require('../../services/FreightAdminSync').logEvent(created.id, 'Booking submitted', `Booking ${created.number} submitted by the customer.`, { id: req.apiUser && req.apiUser.id, name: c.name || 'Customer', role: 'customer', kind: 'status' }).catch(() => {});
    require('../../services/Notifier').notify(c.id, 'booking', 'Booking submitted', direct ? `Booking ${created.number} was submitted. We are contacting nearby transporters.` : `Booking ${created.number} was submitted and is awaiting review.`, { booking_id: created.id }).catch(() => {});
    if (x.parcel) await PF.onSubmitted(created.id).catch((e) => console.error('[parcel] onSubmitted', e.message));
    let quote = null;
    const published = direct ? await Bd.autoPublish(created.id) : null;
    const nobody = published && published.zero_matches ? { code: 'NO_ELIGIBLE_TRANSPORTERS' } : {};
    if (manual && !direct) { quote = await require('./QuotePaymentController').createBookingQuote(c, created, x, svc, snap ? { estimate_ref: snap.reference } : null); require('../../services/Notifier').notify(c.id, 'quote', 'Quote requested', `Booking ${created.number} was received. Pricing is under review; your quotation will be sent soon.`, { booking_id: created.id, quote_id: quote.id }).catch(() => {}); }
    const { created: _invoiceCreated, ...invoiceResponse } = invoice || {};
    ok(res, { ...created, ...(invoice ? { payment_status: 'unpaid', invoice: invoiceResponse } : {}), requires_quote: manual && !direct, ...(direct ? { booking_state: nobody.code || 'SEARCHING_TRANSPORTERS' } : {}), ...nobody, is_estimate: !direct, quote_id: quote ? quote.id : null, quote }, direct ? 'Booking submitted. Searching for transporters.' : manual ? 'Booking submitted. A quote request was created and is under review.' : 'Booking submitted for approval.', 201);
  }),
};
module.exports.price = price;
module.exports.parcelDistanceKm = distanceKm;
module.exports.findTariff = findTariff;
module.exports.VEHICLE_CLASSES = VEHICLE_CLASSES;
module.exports.persistBooking = persistBooking;
module.exports.pointsOf = pointsOf;
module.exports.assertSlotOpen = assertSlotOpen;
module.exports.scheduleQuery = scheduleQuery;
