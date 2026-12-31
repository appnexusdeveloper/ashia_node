'use strict';
/** Furniture & household road bookings: item catalogue, items, help / access details, estimate, service zones and the booking view shared by apps and Admin. */
const { sequelize } = require('../models');
const { ApiError } = require('../utils/apiResponse');

const q = (sql, r = {}, t) => sequelize.query(sql, { replacements: r, type: 'SELECT', transaction: t });
const run = (sql, r = {}, t) => sequelize.query(sql, { replacements: r, transaction: t });
const E = (field, msg) => new ApiError(422, 'The given data was invalid.', { [field]: [msg] });
const str = (v) => (v == null ? '' : String(v).trim());
const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const parse = (v) => { if (!v) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return null; } };

const KINDS = ['goods', 'household'];
const CATEGORIES = { furniture: { en: 'Furniture', fr: 'Meubles', ar: 'أثاث' }, appliances: { en: 'Home Appliances', fr: 'Électroménager', ar: 'أجهزة منزلية' }, household: { en: 'Household Items', fr: 'Articles ménagers', ar: 'أغراض منزلية' } };
const HELP = ['packing_help', 'loading_help', 'unloading_help', 'dismantle_reassemble', 'pickup_lift', 'delivery_lift'];
/** Road services a household booking may use. */
const SERVICES = ['domestic_road_freight_ftl', 'domestic_road_freight_ltl'];

function kindOf(v, dflt = 'goods') {
  if (v === undefined || v === null || v === '') return dflt;
  if (!KINDS.includes(v)) throw E('booking_type', `The booking_type must be one of: ${KINDS.join(', ')}.`);
  return v;
}

// ── catalogue ────────────────────────────────────────────────────────────────────────────
const itemView = (r, lang) => ({ id: Number(r.id), code: r.code, category: r.category, name: r[`name_${lang}`] || r.name_en, name_en: r.name_en, name_fr: r.name_fr || null, name_ar: r.name_ar || null, image: r.image || null, active: !!r.active });

async function catalogue({ search, category, lang } = {}) {
  const l = ['en', 'fr', 'ar'].includes(lang) ? lang : 'en';
  if (category && !CATEGORIES[category]) throw E('category', `The category must be one of: ${Object.keys(CATEGORIES).join(', ')}.`);
  const s = str(search).toLowerCase();
  const rows = (await q('SELECT * FROM household_catalogue WHERE active = :a ORDER BY sort_order, id', { a: true }))
    .filter((r) => (!category || r.category === category) && (!s || [r.name_en, r.name_fr, r.name_ar, r.code].some((v) => str(v).toLowerCase().includes(s))));
  return { categories: Object.entries(CATEGORIES).map(([id, n]) => ({ id, name: n[l] })), items: rows.map((r) => itemView(r, l)) };
}

// ── draft input ──────────────────────────────────────────────────────────────────────────
async function cleanItems(list) {
  if (!Array.isArray(list)) throw E('items', 'The items field must be a list (it may be empty).');
  if (list.length > 200) throw E('items', 'At most 200 item lines are allowed.');
  const known = new Set((await q('SELECT id FROM household_catalogue WHERE active = :a', { a: true })).map((r) => Number(r.id)));
  return list.map((x, i) => {
    const id = x && x.catalogue_item_id !== undefined && x.catalogue_item_id !== null && x.catalogue_item_id !== '' ? Number(x.catalogue_item_id) : null;
    const name = str(x && x.custom_name).slice(0, 160); const qty = x && x.quantity === undefined ? 1 : Number(x && x.quantity);
    if (!id && !name) throw E(`items.${i}.catalogue_item_id`, 'Send catalogue_item_id or custom_name.');
    if (id && !known.has(id)) throw E(`items.${i}.catalogue_item_id`, 'This catalogue item does not exist or is not active.');
    if (!Number.isInteger(qty) || qty < 1 || qty > 10000) throw E(`items.${i}.quantity`, 'The quantity must be a whole number of 1 or more.');
    return id ? { catalogue_item_id: id, quantity: qty } : { custom_name: name, quantity: qty };
  });
}

/** Help and access details; every field is optional and only the fields sent are changed (null clears one). */
function cleanAccess(b, prev = {}) {
  const out = { ...prev };
  for (const k of HELP) {
    if (b[k] === undefined) continue;
    if (b[k] === null || b[k] === '') { delete out[k]; continue; }
    if (![true, false, 'true', 'false', 1, 0, '1', '0'].includes(b[k])) throw E(k, `The ${k} field must be true or false.`);
    out[k] = b[k] === true || b[k] === 'true' || b[k] === 1 || b[k] === '1';
  }
  for (const k of ['pickup_floor', 'delivery_floor']) {
    if (b[k] === undefined) continue;
    if (b[k] === null || b[k] === '') { delete out[k]; continue; }
    const n = Number(b[k]); if (!Number.isInteger(n) || n < -5 || n > 200) throw E(k, 'The floor must be a whole number from -5 to 200 (0 = ground floor).');
    out[k] = n;
  }
  for (const [k, max] of [['parking_access', 255], ['note', 1000]]) if (b[k] !== undefined) { if (str(b[k])) out[k] = str(b[k]).slice(0, max); else delete out[k]; }
  return out;
}

// ── estimate ─────────────────────────────────────────────────────────────────────────────
/** Weight / volume ranges from the Admin's item values and the vehicle classes that carry BOTH. Always an estimate, never a confirmed vehicle. */
async function estimate(items = [], country) {
  const rows = items.length ? await q('SELECT * FROM household_catalogue') : [];
  const byId = new Map(rows.map((r) => [Number(r.id), r]));
  const w = [0, 0]; const v = [0, 0]; const reasons = new Set(); const missing = []; let counted = 0;
  for (const it of items) {
    const c = it.catalogue_item_id ? byId.get(Number(it.catalogue_item_id)) : null;
    if (!c) { reasons.add('custom_item'); missing.push(it.custom_name || `#${it.catalogue_item_id}`); continue; }
    if (c.oversized) reasons.add('oversized_item');
    if (c.fragile) reasons.add('fragile_item');
    const vals = [c.weight_min_kg, c.weight_max_kg, c.volume_min_m3, c.volume_max_m3].map(num);
    if (vals.some((x) => x === null)) { reasons.add('missing_estimate'); missing.push(c.name_en); continue; }
    counted += 1; w[0] += vals[0] * it.quantity; w[1] += vals[1] * it.quantity; v[0] += vals[2] * it.quantity; v[1] += vals[3] * it.quantity;
  }
  const r2 = (x) => Math.round(x * 100) / 100; let vehicles = [];
  if (counted) {
    const all = await q('SELECT * FROM rp_vehicle_classes WHERE active = :a ORDER BY capacity_kg, capacity_m3', { a: true }).catch(() => []);
    const usable = all.filter((c) => !c.local_only || Number(c.local_only) === 0);
    const local = usable.filter((c) => String(c.country || '').toLowerCase() === String(country || '').toLowerCase());
    vehicles = (local.length ? local : usable).filter((c) => Number(c.capacity_kg) >= w[1] && Number(c.capacity_m3) >= v[1]).slice(0, 3)
      .map((c) => ({ code: c.code, name: c.name, payload_kg: Number(c.capacity_kg), volume_m3: Number(c.capacity_m3) }));
  }
  return { is_estimate: true, complete: counted > 0 && !missing.length, weight_kg: counted ? { min: r2(w[0]), max: r2(w[1]) } : null, volume_m3: counted ? { min: r2(v[0]), max: r2(v[1]) } : null, suggested_vehicles: vehicles, items_without_estimate: missing, review_reasons: [...reasons] };
}

// ── service zones ────────────────────────────────────────────────────────────────────────
function inside(lat, lng, poly) {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i, i += 1) {
    const [ay, ax] = poly[i]; const [by, bx] = poly[j];
    if ((ay > lat) !== (by > lat) && lng < ((bx - ax) * (lat - ay)) / (by - ay) + ax) hit = !hit;
  }
  return hit;
}
/** { service_type: intracity | intercity | null, zone_version, configured, outside }. Map points only; never city names. */
async function classify(pickup, delivery, t) {
  const zones = await q('SELECT id, polygon FROM service_zones WHERE active = :a ORDER BY id', { a: true }, t);
  const [ver] = await q('SELECT MAX(id) v FROM service_zone_versions', {}, t);
  const base = { service_type: null, zone_version: ver && ver.v ? Number(ver.v) : null, configured: zones.length > 0, outside: true };
  const at = (p) => {
    if (!p || p.lat == null || p.lng == null || p.lat === '' || p.lng === '') return [];
    return zones.filter((z) => inside(Number(p.lat), Number(p.lng), parse(z.polygon) || [])).map((z) => Number(z.id));
  };
  const a = at(pickup); const b = at(delivery);
  if (!a.length || !b.length) {   // a point outside every zone: straight line up to 50 km is local
    const set = (p) => p && p.lat != null && p.lng != null && p.lat !== '' && p.lng !== '';
    if (!set(pickup) || !set(delivery)) return base;
    const km = require('./SmartAlert').distanceKm(Number(pickup.lat), Number(pickup.lng), Number(delivery.lat), Number(delivery.lng));
    return { ...base, service_type: km <= 50 ? 'intracity' : 'intercity' };
  }
  return { ...base, outside: false, service_type: a.some((id) => b.includes(id)) ? 'intracity' : 'intercity' };
}
/** "lat,lng" per line, 3 points or more. */
function parsePolygon(text) {
  const pts = String(text || '').split(/[\r\n;]+/).map((l) => l.trim()).filter(Boolean).map((l) => l.split(/[,\s]+/).filter(Boolean).map(Number));
  if (pts.length < 3 || pts.some((p) => p.length !== 2 || !(Math.abs(p[0]) <= 90) || !(Math.abs(p[1]) <= 180))) throw E('polygon', 'Enter at least 3 points, one "latitude,longitude" per line.');
  return pts;
}

// ── booking writes ───────────────────────────────────────────────────────────────────────
/** Called inside the submit transaction, after the booking and its addresses exist. */
async function onSubmit(t, bookingId, draft) {
  const household = draft.booking_type === 'household';
  const pts = await q('SELECT type, latitude lat, longitude lng, country, geo_source FROM booking_addresses WHERE booking_id = :b', { b: bookingId }, t);
  const pick = (type) => pts.find((p) => p.type === type);
  const z = await classify(pick('Pickup'), pick('Delivery'), t);
  const reasons = new Set();
  if (z.outside && household) reasons.add('outside_zones');
  let details = null;
  if (household) {
    const items = draft.items || []; const now = new Date();
    const est = await estimate(items, (pick('Pickup') || {}).country);
    est.review_reasons.forEach((r) => reasons.add(r));
    if (!items.length) reasons.add('no_items');
    for (const it of items) await run('INSERT INTO booking_items (booking_id, catalogue_item_id, custom_name, quantity, created_at, updated_at) VALUES (:b,:c,:n,:q,:t,:t)', { b: bookingId, c: it.catalogue_item_id || null, n: it.custom_name || null, q: it.quantity, t: now }, t);
    details = JSON.stringify({ description: draft.description || null, access: draft.access || {}, estimate: est });
  }
  const out = { booking_type: household ? 'household' : 'goods', service_type: z.service_type, needs_review: reasons.size > 0 };
  await run('UPDATE bookings SET load_kind = :k, needs_review = :n, review_reasons = :r, move_type = :s, zone_version = :v, household_details = :d WHERE id = :i',
    { k: out.booking_type, n: out.needs_review, r: [...reasons].join(',').slice(0, 255) || null, s: z.service_type, v: z.zone_version, d: details, i: bookingId }, t);
  return out;
}

// ── booking view (customer, transporter, driver, Admin) ──────────────────────────────────
const appBase = () => String(process.env.APP_URL && !/127\.0\.0\.1|localhost/.test(process.env.APP_URL) ? process.env.APP_URL : process.env.RENDER_EXTERNAL_URL || process.env.APP_URL || '').replace(/\/$/, '');
async function view(bookingId) {
  try {
    if (!bookingId) return {};
    const [b] = await q('SELECT load_kind, needs_review, review_reasons, move_type, zone_version, household_details FROM bookings WHERE id = :i', { i: bookingId });
    if (!b) return {};
    const vehicle = await require('./VehicleClasses').bookingView(bookingId);
    const d = parse(b.household_details) || {};
    const items = await q('SELECT i.id, i.catalogue_item_id, i.custom_name, i.quantity, c.name_en, c.name_fr, c.name_ar, c.image, c.fragile, c.oversized FROM booking_items i LEFT JOIN household_catalogue c ON c.id = i.catalogue_item_id WHERE i.booking_id = :b ORDER BY i.id', { b: bookingId });
    const files = await q("SELECT f.id, f.original_name FROM draft_files f JOIN booking_drafts d ON d.id = f.draft_id WHERE d.booking_id = :b AND f.kind = 'photo' ORDER BY f.id", { b: bookingId });
    const base = new URL(appBase() || 'http://127.0.0.1:8000');
    const { link } = require('../controllers/Api/CustomerDocumentController');
    const req = { protocol: base.protocol.replace(':', ''), get: () => base.host };
    return {
      ...vehicle,
      booking_type: b.load_kind || 'goods', service_type: b.move_type || null, zone_version: b.zone_version == null ? null : Number(b.zone_version),
      needs_review: !!b.needs_review, review_reasons: b.review_reasons ? b.review_reasons.split(',') : [],
      items: items.map((x) => ({ id: Number(x.id), catalogue_item_id: x.catalogue_item_id == null ? null : Number(x.catalogue_item_id), custom_name: x.custom_name || null, name: x.name_en || x.custom_name, name_en: x.name_en || null, name_fr: x.name_fr || null, name_ar: x.name_ar || null, image: x.image || null, quantity: Number(x.quantity), fragile: !!x.fragile, oversized: !!x.oversized })),
      photos: files.map((f) => ({ id: Number(f.id), name: f.original_name, ...link(req, `file-${f.id}`, 3600) })),
      description: d.description || null, access_details: d.access || {}, estimate: d.estimate || null,
    };
  } catch (e) { console.error('[household] view failed:', e.message); return {}; }
}

module.exports = { KINDS, CATEGORIES, SERVICES, kindOf, catalogue, cleanItems, cleanAccess, estimate, classify, parsePolygon, onSubmit, view };
