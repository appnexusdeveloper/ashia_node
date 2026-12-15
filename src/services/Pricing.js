'use strict';
/** Pricing, Tariffs & Quotations: tariff master (all kinds), customer contracts, quotation lifecycle, dashboard, import/export. Calculations live in PricingEngine only. */
const { sequelize } = require('../models');
const E = require('./PricingEngine');
const BC = require('../support/BookingConfig');

const { q, one, str, err, parse, day, today } = E;
const run = (sql, r = {}, t) => sequelize.query(sql, { replacements: r, transaction: t || null });
const now = () => new Date();
const guarded = async (sql, rep, tx) => (await sequelize.query(`${sql} RETURNING id`, { replacements: rep, transaction: tx || null, type: 'SELECT' })).length;   // rows changed (UPDATE ... RETURNING works on PostgreSQL and SQLite)
const num = (v) => (v === '' || v === null || v === undefined ? null : Number(v));
const eq = (a, b) => str(a).toLowerCase() === str(b).toLowerCase();
const P = {};

// ───────────── permissions (module access is checked by the route; these are the fine-grained actions)
const ROLE_PERMS = {
  super_admin: '*',
  finance_manager: ['view', 'tariff', 'contract', 'discount', 'quote', 'submit', 'approve', 'send', 'accept', 'convert'],
  operations_manager: ['view', 'quote', 'submit', 'send', 'accept', 'convert'],
  sales_executive: ['view', 'quote', 'submit', 'send', 'accept'], // prepares and sends quotations; cannot approve or change tariffs/discounts
};
P.can = (u, perm) => { if (u && u.system === true) return true; if (!u || !u.is_active) return false; const p = ROLE_PERMS[u.role]; return p === '*' || (Array.isArray(p) && p.includes(perm)); };
P.need = (u, perm) => { if (!P.can(u, perm)) throw err(403, `You do not have the "${perm}" pricing permission.`, {}, 'FORBIDDEN'); };
const CUSTOMER = { id: null, name: 'Customer', role: 'customer', is_active: true, system: true };
P.SYSTEM = { id: null, name: 'Customer App', role: 'customer', is_active: true, system: true };
const actor = (u) => ({ id: u ? u.id : null, name: u ? (u.name || u.email) : null });
async function history(type, id, version, action, o = {}, u = null, t = null) {
  await run('INSERT INTO pricing_history (entity_type, entity_id, version, action, from_status, to_status, note, snapshot, actor_id, actor_name, created_at) VALUES (:t,:i,:v,:a,:f,:s,:n,:sn,:u,:un,:at)',
    { t: type, i: id, v: version || 1, a: action, f: o.from || null, s: o.to || null, n: o.note ? String(o.note).slice(0, 500) : null, sn: o.snapshot ? JSON.stringify(o.snapshot) : null, u: actor(u).id, un: actor(u).name, at: now() }, t);
}
const audit = (u, label, ctx) => require('./OpsLog').action(u && u.id, label, 'pricing', 'pricing', ctx);

// ───────────── tariff field definitions (drive the dynamic admin forms AND validation)
const N = (key, label, extra = {}) => ({ key, label, type: 'number', ...extra });
const CFG = {
  domestic: [N('base_charge', 'Fixed base charge (added to freight)'), N('distance_km', 'Default distance (km)'), N('rate_per_km', 'Rate per km'), N('rate_per_kg', 'Rate per kg / tonne'), { key: 'weight_basis', label: 'Weight rate unit', type: 'select', options: ['kg', 'tonne'] }, N('min_freight', 'Minimum freight charge'), N('loading', 'Loading charges'), N('unloading', 'Unloading charges'), N('toll', 'Toll charges'), N('fuel_pct', 'Fuel surcharge %'), { key: 'additional', label: 'Additional charges', type: 'list' }, { key: 'weight_slabs', label: 'Weight slabs (rate per kg)', type: 'slabs', rate: 'rate_per_kg' }, { key: 'distance_slabs', label: 'Distance slabs (rate per km)', type: 'slabs', rate: 'rate_per_km' }],
  ftl: [N('vehicle_capacity_kg', 'Vehicle capacity (kg)'), { key: 'truck_category', label: 'Truck category', type: 'text' }, N('distance_km', 'Distance (km)'), N('fixed_trip_rate', 'Fixed trip rate'), N('rate_per_km', 'Rate per km'), N('fuel_pct', 'Fuel surcharge %'), N('toll', 'Toll charges'), N('loading_unloading', 'Loading / unloading'), N('waiting_per_hour', 'Waiting charge per hour'), N('min_trip_charge', 'Minimum trip charge')],
  ltl: [N('volumetric_divisor', 'Volumetric divisor (cm³/kg)'), { key: 'chargeable_rule', label: 'Chargeable weight rule', type: 'select', options: ['higher', 'actual'] }, N('rate_per_kg', 'Rate per kg'), N('min_charge', 'Minimum charge'), N('handling', 'Handling charges'), N('consolidation', 'Consolidation charges'), N('fuel_pct', 'Fuel surcharge %'), { key: 'surcharges', label: 'Additional surcharges', type: 'list' }, { key: 'weight_slabs', label: 'Weight slabs', type: 'slabs', rate: 'rate_per_kg' }],
  international: [N('volumetric_divisor', 'Volumetric divisor (cm³/kg)'), { key: 'chargeable_rule', label: 'Chargeable weight rule', type: 'select', options: ['higher', 'actual'] }, N('rate_per_kg', 'Rate per kg'), N('rate_per_cbm', 'Rate per CBM'), N('min_charge', 'Minimum charge'), N('origin_handling', 'Origin handling'), N('dest_handling', 'Destination handling'), N('customs', 'Customs-related service charges'), N('fuel_pct', 'Fuel surcharge %'), N('security', 'Security surcharge'), N('documentation', 'Documentation charges'), N('other', 'Other applicable charges'), N('transit_days', 'Transit time (days)'), { key: 'corridor', label: 'Route / corridor', type: 'text' }],
  air: [N('volumetric_divisor', 'Volumetric divisor (default 6000)'), { key: 'chargeable_rule', label: 'Chargeable weight rule', type: 'select', options: ['higher', 'actual'] }, N('rate_per_kg', 'Rate per kg'), N('min_charge', 'Minimum charge'), N('fuel_pct', 'Fuel surcharge %'), N('fuel_per_kg', 'Fuel surcharge per kg'), N('security', 'Security surcharge (fixed)'), N('security_per_kg', 'Security surcharge per kg'), N('handling', 'Handling charges'), N('documentation', 'Documentation charges'), N('customs', 'Customs service charges'), N('transit_days', 'Transit time (days)'), { key: 'weight_slabs', label: 'Weight slabs', type: 'slabs', rate: 'rate_per_kg' }],
  sea: [{ key: 'container_rates', label: 'FCL rate per container', type: 'map', options: ['20ft', '40ft', '40ft High Cube', 'Reefer', 'Open Top', 'Flat Rack'] }, N('lcl_rate_per_cbm', 'LCL rate per CBM'), N('lcl_rate_per_tonne', 'LCL rate per tonne'), N('lcl_min_charge', 'LCL minimum charge'), N('port_handling', 'Port handling (per container for FCL)'), N('thc', 'Terminal handling (per container for FCL)'), N('documentation', 'Documentation charges'), N('bas_pct', 'Bunker adjustment surcharge %'), N('security', 'Security charges'), N('customs', 'Customs service charges'), N('transit_days', 'Transit time (days)')],
  specialized: [N('base_rate', 'Base transportation rate'), N('rate_per_km', 'Rate per km'), N('distance_km', 'Default distance (km)'), N('vehicle_capacity_kg', 'Required vehicle capacity (kg)'), { key: 'trailer_type', label: 'Required trailer type', type: 'text' }, N('max_weight_kg', 'Standard max weight (kg)'), N('max_length_cm', 'Standard max length (cm)'), N('max_width_cm', 'Standard max width (cm)'), N('max_height_cm', 'Standard max height (cm)'), N('route_survey', 'Route survey charges'), N('permit', 'Permit charges'), N('escort', 'Escort charges'), N('equipment', 'Special equipment charges'), N('handling', 'Special handling charges'), N('loading_equipment', 'Loading equipment charges'), N('unloading_equipment', 'Unloading equipment charges'), N('fuel_pct', 'Fuel surcharge %'), { key: 'additional', label: 'Additional charges', type: 'list' }, { key: 'hazardous_authorized', label: 'Hazardous cargo authorized', type: 'bool' }, { key: 'always_review', label: 'Always require manual review', type: 'bool' }, { key: 'description', label: 'Handling requirements', type: 'text' }],
};
const KIND_META = {
  domestic: { label: 'Domestic Freight', prefix: 'DOM', scope: 'Domestic', common: ['origin_country', 'origin_state', 'origin_city', 'origin_postal', 'dest_country', 'dest_state', 'dest_city', 'dest_postal', 'service_type', 'vehicle_type', 'cargo_category', 'min_weight', 'max_weight'], required: ['origin_city', 'dest_city'] },
  international: { label: 'International Route', prefix: 'INT', scope: 'International', common: ['origin_country', 'origin_city', 'origin_point', 'dest_country', 'dest_city', 'dest_point', 'direction', 'mode', 'service_type', 'min_weight', 'max_weight'], required: ['origin_country', 'dest_country', 'mode', 'direction'] },
  ftl: { label: 'FTL', prefix: 'FTL', scope: 'Domestic', common: ['origin_city', 'dest_city', 'vehicle_type'], required: ['origin_city', 'dest_city', 'vehicle_type'] },
  ltl: { label: 'LTL', prefix: 'LTL', scope: 'Domestic', common: ['origin_city', 'dest_city', 'cargo_category', 'min_weight', 'max_weight'], required: ['origin_city', 'dest_city'] },
  air: { label: 'Air Freight', prefix: 'AIR', scope: 'International', common: ['origin_country', 'origin_point', 'dest_country', 'dest_point', 'carrier', 'service_type', 'cargo_category', 'min_weight', 'max_weight'], required: ['origin_country', 'origin_point', 'dest_country', 'dest_point'] },
  sea: { label: 'Sea Freight', prefix: 'SEA', scope: 'International', common: ['origin_country', 'origin_point', 'dest_country', 'dest_point', 'carrier', 'service_type', 'mode'], required: ['origin_country', 'origin_point', 'dest_country', 'dest_point', 'mode'] },
  specialized: { label: 'Heavy & Specialized Cargo', prefix: 'SPC', scope: 'Domestic', common: ['cargo_category', 'origin_city', 'dest_city', 'vehicle_type'], required: ['cargo_category'] },
};
P.KIND_META = KIND_META;
const STATUSES = ['Draft', 'Active', 'Inactive', 'Expired'];
const SPECIAL_CATEGORIES = ['Heavy Machinery', 'Industrial Equipment', 'Oversized Cargo', 'Construction Equipment', 'Project Cargo', 'Temperature-Controlled Cargo', 'Hazardous Cargo', 'Other Specialized Cargo'];
const DISCOUNT_TYPES = ['Percentage Discount', 'Fixed Amount Discount', 'Volume-Based Discount', 'Route-Based Discount', 'Customer-Specific Discount', 'Contract-Based Discount'];

function cleanConfig(kind, raw) {
  const c = {}; const e = {}; const spec = CFG[kind]; const src = parse(raw);
  for (const f of spec) {
    const v = src[f.key]; if (v === undefined || v === null || v === '') continue;
    if (f.type === 'number') { const n = Number(v); if (!Number.isFinite(n) || n < 0) e[`config.${f.key}`] = [`${f.label} must be zero or more.`]; else c[f.key] = n; }
    else if (f.type === 'text') c[f.key] = str(v).slice(0, 255);
    else if (f.type === 'bool') c[f.key] = v === true || v === 'true' || v === 1 || v === '1';
    else if (f.type === 'select') { if (!f.options.includes(v)) e[`config.${f.key}`] = [`${f.label} must be one of ${f.options.join(', ')}.`]; else c[f.key] = v; }
    else if (f.type === 'list') { const a = (Array.isArray(v) ? v : []).filter((x) => str(x.name) || Number(x.amount)).map((x) => ({ name: str(x.name).slice(0, 60), amount: Number(x.amount) })); if (a.some((x) => !x.name || !(x.amount >= 0))) e[`config.${f.key}`] = ['Each additional charge needs a name and an amount of zero or more.']; else if (a.length) c[f.key] = a; }
    else if (f.type === 'slabs') {
      const a = (Array.isArray(v) ? v : []).map((x) => ({ from: Number(x.from || 0), to: x.to === '' || x.to === null || x.to === undefined ? null : Number(x.to), [f.rate]: Number(x[f.rate] ?? x.rate) })).sort((x, y) => x.from - y.from);
      if (a.some((x) => !(x.from >= 0) || (x.to !== null && !(x.to >= x.from)) || !(x[f.rate] >= 0))) e[`config.${f.key}`] = ['Each slab needs from ≤ to and a rate of zero or more.'];
      else { for (let i = 1; i < a.length; i++) if (a[i - 1].to === null || a[i].from <= a[i - 1].to) { e[`config.${f.key}`] = ['Slabs must not overlap.']; break; } if (a.length && !e[`config.${f.key}`]) c[f.key] = a; }
    } else if (f.type === 'map') {
      const m = {}; for (const [k, x] of Object.entries(v && typeof v === 'object' ? v : {})) { if (x === '' || x === null) continue; const n = Number(x); if (!(n >= 0)) e[`config.${f.key}`] = [`${k} rate must be zero or more.`]; else if (n > 0) m[k] = n; } if (Object.keys(m).length) c[f.key] = m;
    }
  }
  return { c, e };
}
async function validateTariff(b, id) {
  const kind = str(b.kind).toLowerCase(); const km = KIND_META[kind]; if (!km) throw err(422, 'The given data was invalid.', { kind: [`Kind must be one of ${Object.keys(KIND_META).join(', ')}.`] });
  const e = {}; const t = {};
  t.kind = kind; t.name = str(b.name).slice(0, 160); if (!t.name) e.name = ['Tariff name is required.'];
  t.scope = km.scope; if (kind === 'specialized' && b.scope) t.scope = b.scope === 'International' ? 'International' : 'Domestic';
  for (const f of ['mode', 'service_type', 'origin_country', 'origin_state', 'origin_city', 'origin_postal', 'origin_point', 'dest_country', 'dest_state', 'dest_city', 'dest_postal', 'dest_point', 'direction', 'vehicle_type', 'cargo_category', 'carrier']) t[f] = km.common.includes(f) || ['mode', 'cargo_category'].includes(f) && km.common.includes(f) ? (str(b[f]).slice(0, 120) || null) : null;
  for (const f of km.required) if (!t[f]) e[f] = ['This field is required.'];
  if (kind === 'domestic' || kind === 'ftl' || kind === 'ltl') { t.origin_country = t.origin_country || BC.DOMESTIC_COUNTRY || null; t.dest_country = t.dest_country || t.origin_country; }
  if (['domestic', 'ftl', 'ltl'].includes(kind) && t.origin_city && t.dest_city && eq(t.origin_city, t.dest_city) && eq(t.origin_state, t.dest_state)) e.dest_city = ['Origin and destination must be different.'];
  if (['air', 'sea'].includes(kind) && t.origin_point && eq(t.origin_point, t.dest_point)) e.dest_point = ['Origin and destination must be different.'];
  if (kind === 'international' && eq(t.origin_country, t.dest_country) && !t.origin_point) e.dest_country = ['Origin and destination countries must be different.'];
  if (kind === 'international' && t.direction && !['Import', 'Export'].includes(t.direction)) e.direction = ['Direction must be Import or Export.'];
  if (kind === 'international' && t.mode && !['Air', 'Sea', 'Road'].includes(t.mode)) e.mode = ['Mode must be Air, Sea or Road.'];
  if (kind === 'sea' && t.mode && !['FCL', 'LCL'].includes(t.mode)) e.mode = ['Select FCL or LCL.'];
  if (kind === 'specialized' && t.cargo_category && !SPECIAL_CATEGORIES.includes(t.cargo_category)) e.cargo_category = [`Category must be one of ${SPECIAL_CATEGORIES.join(', ')}.`];
  t.currency = (str(b.currency) || require('../support/CountryCurrency').currency(t.origin_country) || 'XAF').toUpperCase(); const R = await E.rates(); if (!R[t.currency]) e.currency = [`Unsupported currency ${t.currency}. Configure its exchange rate first.`];
  t.min_weight = num(b.min_weight); t.max_weight = num(b.max_weight); if ((t.min_weight !== null && !(t.min_weight >= 0)) || (t.max_weight !== null && !(t.max_weight > 0))) e.max_weight = ['Weights must be positive.']; else if (t.min_weight !== null && t.max_weight !== null && t.max_weight < t.min_weight) e.max_weight = ['Maximum weight cannot be below minimum weight.'];
  t.tax_pct = num(b.tax_pct) ?? 0; if (!(t.tax_pct >= 0 && t.tax_pct <= 100)) e.tax_pct = ['Tax must be between 0 and 100.'];
  t.effective_from = day(b.effective_from); if (!t.effective_from) e.effective_from = ['Effective-from date is required.']; t.effective_until = day(b.effective_until);
  if (t.effective_from && t.effective_until && t.effective_until < t.effective_from) e.effective_until = ['Effective-until cannot be before effective-from.'];
  const cc = cleanConfig(kind, b.config); Object.assign(e, cc.e); t.config = cc.c; const c = cc.c;
  const hasRate = { domestic: c.rate_per_km || c.rate_per_kg || c.min_freight || c.weight_slabs || c.distance_slabs, ftl: c.fixed_trip_rate || c.rate_per_km, ltl: c.rate_per_kg || c.weight_slabs, international: c.rate_per_kg || c.rate_per_cbm, air: c.rate_per_kg || c.weight_slabs, sea: c.container_rates || c.lcl_rate_per_cbm || c.lcl_rate_per_tonne, specialized: c.base_rate }[kind];
  if (!hasRate && !Object.keys(cc.e).length) e.config = ['Configure at least one rate for this tariff.'];
  if (kind === 'sea' && t.mode === 'FCL' && !c.container_rates) e['config.container_rates'] = ['FCL tariffs need at least one container rate.'];
  if (kind === 'sea' && t.mode === 'LCL' && !(c.lcl_rate_per_cbm || c.lcl_rate_per_tonne)) e['config.lcl_rate_per_cbm'] = ['LCL tariffs need a CBM or tonne rate.'];
  t.branch_id = b.branch_id ? Number(b.branch_id) : null;
  if (Object.keys(e).length) throw err(422, 'The given data was invalid.', e);
  return t;
}
const KEYCOLS = ['origin_country', 'origin_state', 'origin_city', 'origin_point', 'dest_country', 'dest_state', 'dest_city', 'dest_point', 'direction', 'vehicle_type', 'cargo_category', 'carrier', 'mode', 'service_type'];
async function assertNoConflict(t, id) {
  const rows = await q("SELECT * FROM pricing_tariffs WHERE kind=:k AND status='Active' AND deleted_at IS NULL AND id<>:i", { k: t.kind, i: id || 0 });
  for (const r of rows) {
    if (!KEYCOLS.every((c) => eq(r[c], t[c]))) continue;
    const a1 = t.effective_from; const a2 = t.effective_until || '9999-12-31'; const b1 = day(r.effective_from); const b2 = day(r.effective_until) || '9999-12-31'; if (a1 > b2 || b1 > a2) continue;
    const w1 = t.min_weight ?? 0; const w2 = t.max_weight ?? Infinity; const x1 = Number(r.min_weight || 0); const x2 = r.max_weight ? Number(r.max_weight) : Infinity; if (w1 > x2 || x1 > w2) continue;
    throw err(409, `Conflicts with active tariff ${r.tariff_no} (same route/conditions and overlapping dates). Deactivate it or change the dates/weight range first.`, { tariff: [r.tariff_no] }, 'TARIFF_CONFLICT');
  }
}
const present = (r) => r && ({ ...r, config: parse(r.config), effective_from: day(r.effective_from), effective_until: day(r.effective_until), min_weight: r.min_weight === null ? null : Number(r.min_weight), max_weight: r.max_weight === null ? null : Number(r.max_weight), tax_pct: Number(r.tax_pct) });
async function syncLegacy(t) {   // keep the existing customer-app domestic booking tariff table consistent with the managed tariffs
  try {
    if (t.kind !== 'domestic') return; const cfg = parse(t.config); const cls = t.vehicle_type; if (!BC.VEHICLE_CLASS[cls] || !(Number(cfg.distance_km) > 0)) return;
    const route = `${t.origin_city} → ${t.dest_city}`.slice(0, 120); const active = t.status === 'Active'; const rep = { r: route, v: cls, b: Number(cfg.base_charge || 0), k: Number(cfg.rate_per_km || 0), d: Math.round(cfg.distance_km), f: day(t.effective_from), s: active ? 'Active' : 'Inactive', at: now() };
    if (t.legacy_tariff_id) {
      await run('UPDATE tariffs SET route=:r, vehicle_class=:v, base_rate=:b, per_km=:k, distance_km=:d, valid_from=:f, status=:s, updated_at=:at WHERE id=:i', { ...rep, i: t.legacy_tariff_id });
      if (active) {
        const rows = await q('SELECT id FROM tariffs WHERE route=:r AND vehicle_class=:v AND deleted_at IS NULL ORDER BY id DESC', { r: route, v: cls });
        const ids = rows.filter((x) => Number(x.id) !== Number(t.legacy_tariff_id)).map((x) => Number(x.id)).filter(Number.isSafeInteger);
        if (ids.length) await run(`UPDATE tariffs SET deleted_at=:at, updated_at=:at WHERE id IN (${ids.join(',')})`, { at: now() });
      }
    } else if (active) {
      // Reuse an existing legacy route/class record so enabling a managed tariff
      // cannot create a second price source for the same domestic booking lane.
      const rows = await q('SELECT id FROM tariffs WHERE route=:r AND vehicle_class=:v AND deleted_at IS NULL ORDER BY id DESC', { r: route, v: cls });
      const row = rows[0];
      if (row) {
        await run('UPDATE tariffs SET route=:r, vehicle_class=:v, base_rate=:b, per_km=:k, distance_km=:d, valid_from=:f, status=:s, updated_at=:at WHERE id=:i', { ...rep, i: row.id });
        // Older duplicate legacy rows are retained for audit but excluded from
        // booking lookup; managed pricing history remains in pricing_history.
        if (rows.length > 1) await run(`UPDATE tariffs SET deleted_at=:at, updated_at=:at WHERE id IN (${rows.slice(1).map((x) => Number(x.id)).filter(Number.isSafeInteger).join(',')})`, { at: now() });
      } else {
        await run('INSERT INTO tariffs (route, vehicle_class, base_rate, per_km, distance_km, valid_from, status, created_at, updated_at) VALUES (:r,:v,:b,:k,:d,:f,:s,:at,:at)', rep);
        const made = await one('SELECT id FROM tariffs WHERE route=:r AND vehicle_class=:v AND deleted_at IS NULL ORDER BY id DESC', { r: route, v: cls });
        if (made) await run('UPDATE pricing_tariffs SET legacy_tariff_id=:l WHERE id=:i', { l: made.id, i: t.id });
        return;
      }
      await run('UPDATE pricing_tariffs SET legacy_tariff_id=:l WHERE id=:i', { l: row.id, i: t.id });
    }
  } catch (e) { /* mirror is best effort */ }
}

// ───────────── housekeeping (expiry)
let lastHK = 0;
P.housekeeping = async (force = true) => {
  if (!force && Date.now() - lastHK < 15000) return; lastHK = Date.now();
  const d = today(); const t = now();
  const exp = await q("SELECT id FROM pricing_tariffs WHERE status='Active' AND effective_until < :d AND deleted_at IS NULL", { d });
  for (const r of exp) { await run("UPDATE pricing_tariffs SET status='Expired', updated_at=:t WHERE id=:i", { t, i: r.id }); const x = await one('SELECT * FROM pricing_tariffs WHERE id=:i', { i: r.id }); await history('tariff', r.id, x.version, 'expired', { from: 'Active', to: 'Expired' }); await syncLegacy(x); }
  await run("UPDATE pricing_contracts SET status='Expired', updated_at=:t WHERE status='Active' AND end_date < :d AND deleted_at IS NULL", { t, d });
  const qs = await q("SELECT id, customer_id, number FROM quotations WHERE workflow='Sent to Customer' AND valid_until < :d AND deleted_at IS NULL", { d });
  for (const x of qs) { await run("UPDATE quotations SET workflow='Expired', status='Expired', updated_at=:t WHERE id=:i AND workflow='Sent to Customer'", { t, i: x.id }); await history('quotation', x.id, 1, 'expired', { from: 'Sent to Customer', to: 'Expired' }); require('./Notifier').notify(x.customer_id, 'quote', 'Quotation expired', `Quotation ${x.number} has expired.`, { quote_id: x.id }).catch(() => {}); }
};

// ───────────── reference data for the dynamic forms
/** The signed-in admin's branch country (falls back to the user's own country, then the platform default). */
P.homeCountry = async (u) => {
  const CC = require('../support/CountryCurrency');
  try {
    if (u && u.branch_id) { const b = (await q('SELECT country FROM branches WHERE id = :i', { i: u.branch_id }))[0]; if (b && b.country) return (CC.find(b.country) || {}).name || b.country; }
    if (u && u.country) { const c = CC.find(u.country); if (c) return c.name; }
  } catch (e) { /* fall through to default */ }
  return BC.DOMESTIC_COUNTRY || null;
};
P.meta = async (user) => {
  const safe = async (sql, r) => { try { return await q(sql, r); } catch (e) { return []; } };
  const vt = new Map(BC.VEHICLE_TYPES.map((n) => [n, null])); for (const v of await safe('SELECT type, MAX(COALESCE(max_load_kg, payload_kg)) cap FROM vehicles WHERE deleted_at IS NULL GROUP BY type')) { if (v.type) vt.set(v.type, v.cap ? Number(v.cap) : vt.get(v.type) || null); }
  return {
    kinds: Object.fromEntries(Object.entries(KIND_META).map(([k, m]) => [k, { label: m.label, scope: m.scope, common: m.common, required: m.required, config: CFG[k] }])),
    statuses: STATUSES, currencies: (await q("SELECT code, name, symbol, rate_to_usd FROM currencies WHERE status = 'Active' ORDER BY code")).map((x) => ({ currency: x.code, name: x.name, symbol: x.symbol, rate_to_usd: Number(x.rate_to_usd) })),
    country_currency: Object.fromEntries(require('../support/MobileReference').COUNTRIES.filter((c) => c.currency).map((c) => [c.name, c.currency])),
    home_country: await P.homeCountry(user),
    vehicle_types: [...vt].map(([name, capacity_kg]) => ({ name, capacity_kg })), container_types: ['20ft', '40ft', '40ft High Cube', 'Reefer', 'Open Top', 'Flat Rack'], service_types: BC.SERVICE_TYPES, cargo_categories: BC.CARGO_CATEGORIES, special_categories: SPECIAL_CATEGORIES,
    transport_modes: ['Air', 'Sea', 'Road'], discount_types: DISCOUNT_TYPES, payment_terms: BC.PAYMENT_TERMS, contract_types: ['Standard', 'Corporate', 'Volume', 'Route-Specific', 'Project'], quote_workflow: ['Draft', 'Pending Approval', 'Under Review', 'Revision Requested', 'Approved', 'Rejected', 'Sent to Customer', 'Customer Accepted', 'Customer Declined', 'Expired', 'Converted to Booking'],
    domestic_country: (await P.homeCountry(user)) || BC.DOMESTIC_COUNTRY || null,
    airlines: (await safe('SELECT name FROM air_carriers ORDER BY name LIMIT 500')).map((x) => x.name), shipping_lines: (await safe('SELECT name FROM shipping_lines ORDER BY name LIMIT 500')).map((x) => x.name),
    branches: await safe('SELECT id, name FROM branches WHERE deleted_at IS NULL ORDER BY name'),
  };
};
P.ports = async (country, type) => {
  const t = type === 'sea' ? 'sea_ports' : 'airports'; const code = type === 'sea' ? 'port_code' : 'iata_code';
  try { return await q(`SELECT p.name, p.${code} code FROM ${t} p JOIN countries c ON c.id=p.country_id WHERE LOWER(c.name)=LOWER(:c) ORDER BY p.name LIMIT 500`, { c: str(country) }); } catch (e) { return []; }
};
P.customers = async (s) => q(`SELECT id, code, name, city, status FROM customers WHERE deleted_at IS NULL ${s ? 'AND (LOWER(name) LIKE :s OR LOWER(code) LIKE :s)' : ''} ORDER BY name LIMIT 50`, s ? { s: `%${str(s).toLowerCase()}%` } : {});

// ───────────── tariffs
const pageOf = (o) => { const per = Math.min(100, Math.max(1, parseInt(o.per_page, 10) || 15)); const pg = Math.max(1, parseInt(o.page, 10) || 1); return { per, pg, off: (pg - 1) * per }; };
P.tariffs = {
  async list(kindOrKinds, o = {}) {
    await P.housekeeping(); const kinds = [].concat(kindOrKinds); const w = [`kind IN (${kinds.map((_, i) => `:k${i}`).join(',')})`, 'deleted_at IS NULL']; const r = {}; kinds.forEach((k, i) => { r[`k${i}`] = k; });
    if (o.status) { w.push('status=:st'); r.st = o.status; } if (o.search) { w.push("(LOWER(name) LIKE :s OR LOWER(tariff_no) LIKE :s OR LOWER(COALESCE(origin_city,'')) LIKE :s OR LOWER(COALESCE(dest_city,'')) LIKE :s OR LOWER(COALESCE(origin_point,'')) LIKE :s OR LOWER(COALESCE(dest_point,'')) LIKE :s OR LOWER(COALESCE(origin_country,'')) LIKE :s OR LOWER(COALESCE(dest_country,'')) LIKE :s)"); r.s = `%${str(o.search).toLowerCase()}%`; }
    for (const f of ['kind_filter', 'mode', 'vehicle_type', 'branch_id', 'scope']) if (o[f]) { w.push(`${f === 'kind_filter' ? 'kind' : f}=:${f}`); r[f] = o[f]; }
    const sort = ['tariff_no', 'name', 'status', 'effective_from', 'effective_until', 'updated_at', 'created_at'].includes(o.sort) ? o.sort : 'id'; const dir = String(o.dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC'; const p = pageOf(o);
    const [{ n }] = await q(`SELECT COUNT(*) n FROM pricing_tariffs WHERE ${w.join(' AND ')}`, r);
    const rows = await q(`SELECT * FROM pricing_tariffs WHERE ${w.join(' AND ')} ORDER BY ${sort} ${dir} LIMIT ${p.per} OFFSET ${p.off}`, r);
    return { items: rows.map(present), meta: { page: p.pg, per_page: p.per, total: Number(n), last_page: Math.max(1, Math.ceil(Number(n) / p.per)) } };
  },
  async get(id) { await P.housekeeping(); const r = await one('SELECT * FROM pricing_tariffs WHERE id=:i AND deleted_at IS NULL', { i: id }); if (!r) throw err(404, 'Tariff not found.'); return present(r); },
  async save(id, b, u) {
    P.need(u, 'tariff'); const cur = id ? await P.tariffs.get(id) : null; if (cur && b.kind && b.kind !== cur.kind) throw err(422, 'The tariff kind cannot be changed.', { kind: ['Create a new tariff instead.'] });
    const t = await validateTariff({ ...(cur || {}), ...b, ...(cur ? { kind: cur.kind } : {}) }, id); const status = cur ? cur.status : 'Draft';
    return sequelize.transaction(async (tx) => {
      if (cur) {
        await history('tariff', id, cur.version, 'updated', { from: cur.status, to: cur.status, snapshot: cur, note: b.note }, u, tx);
        if (status === 'Active') await assertNoConflict({ ...t, status }, id);
        await run('UPDATE pricing_tariffs SET name=:name, scope=:scope, mode=:mode, service_type=:service_type, origin_country=:origin_country, origin_state=:origin_state, origin_city=:origin_city, origin_postal=:origin_postal, origin_point=:origin_point, dest_country=:dest_country, dest_state=:dest_state, dest_city=:dest_city, dest_postal=:dest_postal, dest_point=:dest_point, direction=:direction, vehicle_type=:vehicle_type, cargo_category=:cargo_category, carrier=:carrier, currency=:currency, min_weight=:min_weight, max_weight=:max_weight, tax_pct=:tax_pct, config=:cfg, effective_from=:effective_from, effective_until=:effective_until, branch_id=:branch_id, version=version+1, updated_by=:u, updated_at=:at WHERE id=:id',
          { ...t, cfg: JSON.stringify(t.config), u: u.id, at: now(), id }, tx);
        const x = await one('SELECT * FROM pricing_tariffs WHERE id=:i', { i: id }, tx); await syncLegacy(x);
        audit(u, 'Tariff updated', x.tariff_no); return present(x);
      }
      const tmp = `TMP-${Math.random().toString(36).slice(2, 10)}`;
      await run('INSERT INTO pricing_tariffs (tariff_no, kind, name, scope, mode, service_type, origin_country, origin_state, origin_city, origin_postal, origin_point, dest_country, dest_state, dest_city, dest_postal, dest_point, direction, vehicle_type, cargo_category, carrier, currency, min_weight, max_weight, tax_pct, config, effective_from, effective_until, status, version, branch_id, created_by, updated_by, created_at, updated_at) VALUES (:tmp,:kind,:name,:scope,:mode,:service_type,:origin_country,:origin_state,:origin_city,:origin_postal,:origin_point,:dest_country,:dest_state,:dest_city,:dest_postal,:dest_point,:direction,:vehicle_type,:cargo_category,:carrier,:currency,:min_weight,:max_weight,:tax_pct,:cfg,:effective_from,:effective_until,:st,1,:branch_id,:u,:u,:at,:at)',
        { ...t, tmp, cfg: JSON.stringify(t.config), st: 'Draft', u: u.id, at: now() }, tx);
      const row = await one('SELECT id FROM pricing_tariffs WHERE tariff_no=:t', { t: tmp }, tx); const no = `${KIND_META[t.kind].prefix}-${String(row.id).padStart(5, '0')}`;
      await run('UPDATE pricing_tariffs SET tariff_no=:n WHERE id=:i', { n: no, i: row.id }, tx); const x = await one('SELECT * FROM pricing_tariffs WHERE id=:i', { i: row.id }, tx);
      await history('tariff', row.id, 1, 'created', { to: 'Draft', snapshot: present(x) }, u, tx); audit(u, 'Tariff created', no); return present(x);
    });
  },
  async setStatus(id, status, u, note) {
    P.need(u, 'tariff'); if (!['Active', 'Inactive', 'Draft'].includes(status)) throw err(422, 'Invalid status.', { status: ['Use Active, Inactive or Draft.'] });
    const cur = await P.tariffs.get(id); if (cur.status === status) throw err(409, `Tariff is already ${status}.`);
    if (status === 'Active') { if (cur.effective_until && cur.effective_until < today()) throw err(422, 'The effective-until date has passed; extend it before activating.', { effective_until: ['Date has passed.'] }); await validateTariff(cur, id); await assertNoConflict(cur, id); }
    await run('UPDATE pricing_tariffs SET status=:s, updated_by=:u, updated_at=:at WHERE id=:i', { s: status, u: u.id, at: now(), i: id });
    await history('tariff', id, cur.version, status === 'Active' ? 'activated' : status === 'Inactive' ? 'deactivated' : 'status', { from: cur.status, to: status, note }, u); const x = await one('SELECT * FROM pricing_tariffs WHERE id=:i', { i: id }); await syncLegacy(x); audit(u, `Tariff ${status}`, cur.tariff_no); return present(x);
  },
  async duplicate(id, u) { const cur = await P.tariffs.get(id); return P.tariffs.save(null, { ...cur, name: `${cur.name} (copy)`, effective_from: today(), effective_until: cur.effective_until && cur.effective_until >= today() ? cur.effective_until : null }, u); },
  async remove(id, u) { P.need(u, 'tariff'); const cur = await P.tariffs.get(id); if (cur.status === 'Active') throw err(409, 'Deactivate an active tariff before deleting it.'); await run('UPDATE pricing_tariffs SET deleted_at=:t WHERE id=:i', { t: now(), i: id }); await history('tariff', id, cur.version, 'deleted', { from: cur.status, snapshot: cur }, u); return { id }; },
  async history(id) { await P.tariffs.get(id); return (await q("SELECT id, version, action, from_status, to_status, note, snapshot, actor_name, created_at FROM pricing_history WHERE entity_type='tariff' AND entity_id=:i ORDER BY id DESC", { i: id })).map((x) => ({ ...x, snapshot: parse(x.snapshot, null) })); },
  async exportCsv(kinds, o) { const { items } = await P.tariffs.list(kinds, { ...o, per_page: 100, page: 1 }); const cols = ['tariff_no', 'name', 'kind', 'status', 'origin_country', 'origin_city', 'origin_point', 'dest_country', 'dest_city', 'dest_point', 'mode', 'vehicle_type', 'cargo_category', 'carrier', 'currency', 'tax_pct', 'effective_from', 'effective_until', 'version']; const cfgKeys = [...new Set(items.flatMap((x) => Object.keys(x.config)))]; return csv([...cols, ...cfgKeys.map((k) => `cfg.${k}`)], items.map((x) => [...cols.map((c) => x[c]), ...cfgKeys.map((k) => (typeof x.config[k] === 'object' ? JSON.stringify(x.config[k]) : x.config[k]))])); },
  async importCsv(kind, text, u) {
    P.need(u, 'tariff'); const rows = parseCsv(String(text || '')); if (rows.length < 2) throw err(422, 'The file needs a header row and at least one tariff row.'); const head = rows[0].map((h) => h.trim()); let created = 0; const errors = [];
    for (let i = 1; i < rows.length; i++) {
      const rec = {}; head.forEach((h, j) => { rec[h] = rows[i][j]; }); const cfg = {};
      for (const h of head) if (h.startsWith('cfg.') && rec[h] !== undefined && rec[h] !== '') { const v = rec[h]; try { cfg[h.slice(4)] = /^[[{]/.test(v) ? JSON.parse(v) : (['true', 'false'].includes(v) ? v === 'true' : (Number.isFinite(Number(v)) && v !== '' && !(CFG[kind].find((f) => f.key === h.slice(4)) || {}).options ? Number(v) : v)); } catch (e) { cfg[h.slice(4)] = v; } }
      try { await P.tariffs.save(null, { ...rec, kind, config: cfg }, u); created++; } catch (e) { errors.push({ row: i + 1, message: e.message, errors: e.errors || {} }); }
    }
    return { created, failed: errors.length, errors };
  },
};
function csv(head, rows) { const f = (v) => { const s = v === null || v === undefined ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }; return [head, ...rows].map((r) => r.map(f).join(',')).join('\r\n'); }
function parseCsv(text) { const rows = []; let row = []; let cur = ''; let inq = false; const s = text.replace(/^﻿/, ''); for (let i = 0; i < s.length; i++) { const c = s[i]; if (inq) { if (c === '"') { if (s[i + 1] === '"') { cur += '"'; i++; } else inq = false; } else cur += c; } else if (c === '"') inq = true; else if (c === ',') { row.push(cur); cur = ''; } else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i++; row.push(cur); cur = ''; if (row.some((x) => x !== '')) rows.push(row); row = []; } else cur += c; } row.push(cur); if (row.some((x) => x !== '')) rows.push(row); return rows; }
P.csv = csv;

// ───────────── exchange rates
P.rates = {
  async set(b, u) { P.need(u, 'tariff'); const c = str(b.currency).toUpperCase(); const r = Number(b.rate_to_xaf); if (!/^[A-Z]{3}$/.test(c)) throw err(422, 'Invalid currency.', { currency: ['3-letter code required.'] }); if (!(r > 0)) throw err(422, 'Invalid rate.', { rate_to_xaf: ['Must be greater than zero.'] }); if (c === 'XAF' && r !== 1) throw err(422, 'XAF is the base currency (rate 1).');
    const ex = await one('SELECT id FROM pricing_exchange_rates WHERE currency=:c', { c }); if (ex) await run('UPDATE pricing_exchange_rates SET rate_to_xaf=:r, source=:s, effective_from=:d, updated_by=:u, updated_at=:t WHERE id=:i', { r, s: str(b.source).slice(0, 120) || 'Manual', d: today(), u: u.id, t: now(), i: ex.id }); else await run('INSERT INTO pricing_exchange_rates (currency, rate_to_xaf, source, effective_from, updated_by, created_at, updated_at) VALUES (:c,:r,:s,:d,:u,:t,:t)', { c, r, s: str(b.source).slice(0, 120) || 'Manual', d: today(), u: u.id, t: now() }); return (await P.meta()).currencies; },
};

// ───────────── contracts
const CSTATUS = ['Draft', 'Pending Approval', 'Active', 'Suspended', 'Expired', 'Renewed', 'Terminated'];
const cpresent = (r) => r && ({ ...r, services: parse(r.services, []), start_date: day(r.start_date), end_date: day(r.end_date), renewal_date: day(r.renewal_date), discount_pct: Number(r.discount_pct), fixed_discount: Number(r.fixed_discount), min_contract_value: Number(r.min_contract_value), stack_discount: !!r.stack_discount, document_path: undefined, has_document: !!r.document_path });
async function validateContract(b) {
  const e = {}; const c = {}; const cust = await one('SELECT id, name FROM customers WHERE id=:i AND deleted_at IS NULL', { i: b.customer_id }); if (!cust) e.customer_id = ['Select an existing customer.']; c.customer_id = cust ? cust.id : null; c.company_name = str(b.company_name).slice(0, 160) || (cust && cust.name) || null;
  c.contract_type = str(b.contract_type) || 'Standard'; const sv = Array.isArray(b.services) ? b.services.filter((x) => E.KINDS.includes(x)) : []; c.services = sv; c.scope = ['Domestic', 'International', 'Both'].includes(b.scope) ? b.scope : 'Both';
  c.origin_city = str(b.origin_city) || null; c.dest_city = str(b.dest_city) || null; c.tariff_id = b.tariff_id ? Number(b.tariff_id) : null; if (c.tariff_id && !(await one('SELECT id FROM pricing_tariffs WHERE id=:i AND deleted_at IS NULL', { i: c.tariff_id }))) e.tariff_id = ['Agreed tariff not found.'];
  c.discount_type = DISCOUNT_TYPES.includes(b.discount_type) ? b.discount_type : 'Percentage Discount'; c.discount_pct = num(b.discount_pct) ?? 0; c.fixed_discount = num(b.fixed_discount) ?? 0;
  if (!(c.discount_pct >= 0 && c.discount_pct <= 100)) e.discount_pct = ['Discount must be between 0 and 100%.']; if (!(c.fixed_discount >= 0)) e.fixed_discount = ['Fixed discount must be zero or more.'];
  c.stack_discount = b.stack_discount === true || b.stack_discount === 'true'; c.min_monthly_volume = Math.max(0, parseInt(b.min_monthly_volume, 10) || 0); c.min_contract_value = num(b.min_contract_value) ?? 0;
  c.currency = (str(b.currency) || 'XAF').toUpperCase(); if (!(await E.rates())[c.currency]) e.currency = [`Unsupported currency ${c.currency}.`];
  c.payment_terms = str(b.payment_terms).slice(0, 60) || null; c.credit_days = Math.max(0, parseInt(b.credit_days, 10) || 0); c.start_date = day(b.start_date); c.end_date = day(b.end_date); c.renewal_date = day(b.renewal_date); c.notes = str(b.notes) || null;
  if (!c.start_date) e.start_date = ['Start date is required.']; if (!c.end_date) e.end_date = ['End date is required.']; if (c.start_date && c.end_date && c.end_date < c.start_date) e.end_date = ['End date cannot be before the start date.'];
  if (Object.keys(e).length) throw err(422, 'The given data was invalid.', e); return c;
}
P.contracts = {
  async list(o = {}) {
    await P.housekeeping(); const w = ['c.deleted_at IS NULL']; const r = {}; if (o.status) { w.push('c.status=:s'); r.s = o.status; } if (o.customer_id) { w.push('c.customer_id=:cu'); r.cu = o.customer_id; }
    if (o.expiring) { w.push("c.status='Active' AND c.end_date <= :ex AND c.end_date >= :td"); r.ex = new Date(Date.now() + 60 * 86400000).toISOString().slice(0, 10); r.td = today(); }
    if (o.search) { w.push('(LOWER(c.contract_no) LIKE :q OR LOWER(c.company_name) LIKE :q OR LOWER(cu.name) LIKE :q)'); r.q = `%${str(o.search).toLowerCase()}%`; }
    const p = pageOf(o); const [{ n }] = await q(`SELECT COUNT(*) n FROM pricing_contracts c JOIN customers cu ON cu.id=c.customer_id WHERE ${w.join(' AND ')}`, r);
    const rows = await q(`SELECT c.*, cu.name customer_name, cu.code customer_code FROM pricing_contracts c JOIN customers cu ON cu.id=c.customer_id WHERE ${w.join(' AND ')} ORDER BY ${['contract_no', 'end_date', 'status', 'start_date'].includes(o.sort) ? 'c.' + o.sort : 'c.id'} ${String(o.dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC'} LIMIT ${p.per} OFFSET ${p.off}`, r);
    return { items: rows.map(cpresent), meta: { page: p.pg, per_page: p.per, total: Number(n), last_page: Math.max(1, Math.ceil(Number(n) / p.per)) } };
  },
  async get(id) { await P.housekeeping(); const r = await one('SELECT c.*, cu.name customer_name FROM pricing_contracts c JOIN customers cu ON cu.id=c.customer_id WHERE c.id=:i AND c.deleted_at IS NULL', { i: id }); if (!r) throw err(404, 'Contract not found.'); return { ...cpresent(r), rates: await P.contracts.rates(id) }; },
  async rates(id) { return (await q('SELECT * FROM pricing_contract_rates WHERE contract_id=:i ORDER BY id', { i: id })).map((x) => ({ ...x, special_rate: Number(x.special_rate) })); },
  async save(id, b, u) {
    P.need(u, 'contract'); const cur = id ? await one('SELECT * FROM pricing_contracts WHERE id=:i AND deleted_at IS NULL', { i: id }) : null; if (id && !cur) throw err(404, 'Contract not found.');
    if (cur && ['Terminated', 'Renewed', 'Expired'].includes(cur.status)) throw err(409, `A ${cur.status.toLowerCase()} contract cannot be edited. Renew it to create a new version.`);
    if (b.discount_pct !== undefined || b.fixed_discount !== undefined || b.discount_type !== undefined) { if (cur && (Number(b.discount_pct ?? cur.discount_pct) !== Number(cur.discount_pct) || Number(b.fixed_discount ?? cur.fixed_discount) !== Number(cur.fixed_discount))) P.need(u, 'discount'); else if (!cur && (Number(b.discount_pct) > 0 || Number(b.fixed_discount) > 0)) P.need(u, 'discount'); }
    const c = await validateContract(cur ? { ...cpresent(cur), ...b, customer_id: cur.customer_id } : b);
    return sequelize.transaction(async (tx) => {
      if (cur) {
        await history('contract', id, cur.version, 'updated', { from: cur.status, snapshot: cpresent(cur) }, u, tx); const st = cur.status === 'Active' && !P.can(u, 'approve') ? 'Pending Approval' : cur.status;
        await run('UPDATE pricing_contracts SET company_name=:company_name, contract_type=:contract_type, services=:sv, scope=:scope, origin_city=:origin_city, dest_city=:dest_city, tariff_id=:tariff_id, discount_type=:discount_type, discount_pct=:discount_pct, fixed_discount=:fixed_discount, stack_discount=:stack_discount, min_monthly_volume=:min_monthly_volume, min_contract_value=:min_contract_value, currency=:currency, payment_terms=:payment_terms, credit_days=:credit_days, start_date=:start_date, end_date=:end_date, renewal_date=:renewal_date, notes=:notes, version=version+1, status=:st, updated_at=:at WHERE id=:id', { ...c, sv: JSON.stringify(c.services), st, at: now(), id }, tx);
      } else {
        const tmp = `TMP-${Math.random().toString(36).slice(2, 10)}`;
        await run('INSERT INTO pricing_contracts (contract_no, customer_id, company_name, contract_type, services, scope, origin_city, dest_city, tariff_id, discount_type, discount_pct, fixed_discount, stack_discount, min_monthly_volume, min_contract_value, currency, payment_terms, credit_days, start_date, end_date, renewal_date, status, version, created_by, notes, created_at, updated_at) VALUES (:tmp,:customer_id,:company_name,:contract_type,:sv,:scope,:origin_city,:dest_city,:tariff_id,:discount_type,:discount_pct,:fixed_discount,:stack_discount,:min_monthly_volume,:min_contract_value,:currency,:payment_terms,:credit_days,:start_date,:end_date,:renewal_date,:st,1,:u,:notes,:at,:at)', { ...c, tmp, sv: JSON.stringify(c.services), st: 'Draft', u: u.id, at: now() }, tx);
        const row = await one('SELECT id FROM pricing_contracts WHERE contract_no=:t', { t: tmp }, tx); id = row.id; await run('UPDATE pricing_contracts SET contract_no=:n WHERE id=:i', { n: `CTR-${String(id).padStart(5, '0')}`, i: id }, tx); await history('contract', id, 1, 'created', { to: 'Draft' }, u, tx);
      }
      audit(u, 'Contract saved', String(id)); return id;
    }).then(() => P.contracts.get(id));
  },
  async action(id, action, b, u) {
    const cur = await one('SELECT * FROM pricing_contracts WHERE id=:i AND deleted_at IS NULL', { i: id }); if (!cur) throw err(404, 'Contract not found.');
    const T = { submit: ['Pending Approval', ['Draft'], 'contract'], approve: ['Active', ['Pending Approval', 'Draft'], 'approve'], suspend: ['Suspended', ['Active'], 'contract'], reactivate: ['Active', ['Suspended'], 'approve'], terminate: ['Terminated', ['Active', 'Suspended', 'Pending Approval', 'Draft'], 'contract'] };
    if (action === 'renew') {
      P.need(u, 'contract'); if (!['Active', 'Expired', 'Suspended'].includes(cur.status)) throw err(409, `A ${cur.status.toLowerCase()} contract cannot be renewed.`); const end = day(b.end_date); if (!end || end <= day(cur.end_date)) throw err(422, 'The given data was invalid.', { end_date: ['The new end date must be after the current end date.'] });
      const start = day(b.start_date) || (day(cur.end_date) < today() ? today() : day(cur.end_date));
      return sequelize.transaction(async (tx) => {
        await run("UPDATE pricing_contracts SET status='Renewed', updated_at=:t WHERE id=:i", { t: now(), i: id }, tx); await history('contract', id, cur.version, 'renewed', { from: cur.status, to: 'Renewed', snapshot: cpresent(cur) }, u, tx);
        const tmp = `TMP-${Math.random().toString(36).slice(2, 10)}`; const st = P.can(u, 'approve') ? 'Active' : 'Pending Approval';
        await run('INSERT INTO pricing_contracts (contract_no, customer_id, company_name, contract_type, services, scope, origin_city, dest_city, tariff_id, discount_type, discount_pct, fixed_discount, stack_discount, min_monthly_volume, min_contract_value, currency, payment_terms, credit_days, start_date, end_date, renewal_date, status, version, parent_id, created_by, notes, document_path, document_name, created_at, updated_at) SELECT :tmp, customer_id, company_name, contract_type, services, scope, origin_city, dest_city, tariff_id, discount_type, discount_pct, fixed_discount, stack_discount, min_monthly_volume, min_contract_value, currency, payment_terms, credit_days, :s, :e, NULL, :st, version+1, id, :u, notes, document_path, document_name, :t, :t FROM pricing_contracts WHERE id=:i', { tmp, s: start, e: end, st, u: u.id, t: now(), i: id }, tx);
        const nw = await one('SELECT id FROM pricing_contracts WHERE contract_no=:t', { t: tmp }, tx); await run('UPDATE pricing_contracts SET contract_no=:n WHERE id=:i', { n: `CTR-${String(nw.id).padStart(5, '0')}`, i: nw.id }, tx);
        await run("INSERT INTO pricing_contract_rates (contract_id, kind, tariff_id, origin_city, dest_city, vehicle_type, rate_type, special_rate, currency, status, created_at, updated_at) SELECT :n, kind, tariff_id, origin_city, dest_city, vehicle_type, rate_type, special_rate, currency, status, :t, :t FROM pricing_contract_rates WHERE contract_id=:i AND status='Active'", { n: nw.id, t: now(), i: id }, tx);
        await history('contract', nw.id, cur.version + 1, 'created by renewal', { to: st, note: `Renewed from ${cur.contract_no}` }, u, tx); return nw.id;
      }).then((nid) => P.contracts.get(nid));
    }
    const t = T[action]; if (!t) throw err(404, 'Unknown contract action.'); P.need(u, t[2]); if (!t[1].includes(cur.status)) throw err(409, `A ${cur.status} contract cannot be ${action}ed.`);
    if (action === 'approve' && day(cur.end_date) < today()) throw err(409, 'The contract end date has passed.');
    await run('UPDATE pricing_contracts SET status=:s, approved_by=:a, approved_at=:t, updated_at=:t WHERE id=:i', { s: t[0], a: action === 'approve' || action === 'reactivate' ? u.id : cur.approved_by, t: now(), i: id }); await history('contract', id, cur.version, action, { from: cur.status, to: t[0], note: b.note }, u); audit(u, `Contract ${action}`, cur.contract_no); return P.contracts.get(id);
  },
  async addRate(id, b, u) {
    P.need(u, 'contract'); const c = await one('SELECT * FROM pricing_contracts WHERE id=:i AND deleted_at IS NULL', { i: id }); if (!c) throw err(404, 'Contract not found.'); if (['Terminated', 'Renewed', 'Expired'].includes(c.status)) throw err(409, 'This contract is closed.'); const e = {};
    const kind = str(b.kind).toLowerCase(); if (!E.KINDS.includes(kind)) e.kind = ['Select a pricing kind.']; const rate = Number(b.special_rate); if (!(rate > 0)) e.special_rate = ['Special rate must be greater than zero.']; const rt = str(b.rate_type) || 'flat'; if (!['flat', 'per_kg', 'per_km'].includes(rt)) e.rate_type = ['Use flat, per_kg or per_km.'];
    if (b.tariff_id && !(await one('SELECT id FROM pricing_tariffs WHERE id=:i AND kind=:k AND deleted_at IS NULL', { i: b.tariff_id, k: kind }))) e.tariff_id = ['Tariff not found for this kind.']; const cur = (str(b.currency) || c.currency).toUpperCase(); if (!(await E.rates())[cur]) e.currency = ['Unsupported currency.'];
    if (Object.keys(e).length) throw err(422, 'The given data was invalid.', e);
    const dup = (await P.contracts.rates(id)).find((x) => x.status === 'Active' && x.kind === kind && Number(x.tariff_id || 0) === Number(b.tariff_id || 0) && eq(x.origin_city, b.origin_city) && eq(x.dest_city, b.dest_city) && eq(x.vehicle_type, b.vehicle_type)); if (dup) throw err(409, 'An active special rate already exists for this exact route/tariff on the contract. Remove it first.');
    await run('INSERT INTO pricing_contract_rates (contract_id, kind, tariff_id, origin_city, dest_city, vehicle_type, rate_type, special_rate, currency, status, created_at, updated_at) VALUES (:c,:k,:t,:o,:d,:v,:rt,:r,:cu,:st,:at,:at)', { c: id, k: kind, t: b.tariff_id || null, o: str(b.origin_city) || null, d: str(b.dest_city) || null, v: str(b.vehicle_type) || null, rt, r: rate, cu: cur, st: 'Active', at: now() });
    await history('contract', id, c.version, 'rate added', { note: `${kind} ${rt} ${rate} ${cur}` }, u); if (c.status === 'Active' && !P.can(u, 'approve')) await run("UPDATE pricing_contracts SET status='Pending Approval' WHERE id=:i", { i: id }); return P.contracts.rates(id);
  },
  async removeRate(id, rid, u) { P.need(u, 'contract'); const r = await one('SELECT * FROM pricing_contract_rates WHERE id=:r AND contract_id=:c', { r: rid, c: id }); if (!r) throw err(404, 'Rate not found.'); await run("UPDATE pricing_contract_rates SET status='Removed', updated_at=:t WHERE id=:r", { t: now(), r: rid }); await history('contract', id, 1, 'rate removed', { note: `${r.kind} rate #${rid}` }, u); return P.contracts.rates(id); },
  async history(id) { return (await q("SELECT id, version, action, from_status, to_status, note, snapshot, actor_name, created_at FROM pricing_history WHERE entity_type='contract' AND entity_id=:i ORDER BY id DESC", { i: id })).map((x) => ({ ...x, snapshot: parse(x.snapshot, null) })); },
  async compare(id, input, u) {
    P.need(u, 'view'); const c = await one('SELECT * FROM pricing_contracts WHERE id=:i AND deleted_at IS NULL', { i: id }); if (!c) throw err(404, 'Contract not found.');
    const base = { ...input, customer_id: c.customer_id, contract_reference: c.contract_no }; const contract = await E.calculate(base, { persist: false, user: u }); const standard = await E.calculate({ ...input, customer_id: null }, { persist: false, user: u });
    return { standard, contract, saving: Math.round((standard.total - contract.total) * 100) / 100, currency: contract.currency, contract_applied: !!contract.contract };
  },
  async attach(id, file, u) {
    P.need(u, 'contract'); const c = await one('SELECT id FROM pricing_contracts WHERE id=:i AND deleted_at IS NULL', { i: id }); if (!c) throw err(404, 'Contract not found.'); if (!file) throw err(422, 'Choose a document to upload.');
    const fs = require('node:fs/promises'); const path = require('node:path'); const dir = path.resolve(process.cwd(), 'storage', 'pricing-docs'); await fs.mkdir(dir, { recursive: true }); const ext = path.extname(file.originalname || '').slice(0, 10).replace(/[^.a-z0-9]/gi, '');
    if (!['.pdf', '.png', '.jpg', '.jpeg', '.doc', '.docx'].includes(ext.toLowerCase())) throw err(422, 'Only PDF, image or Word documents are accepted.');
    const name = `${Date.now()}-${require('node:crypto').randomBytes(8).toString('hex')}${ext}`; await fs.writeFile(path.join(dir, name), file.buffer, { flag: 'wx' });
    await run('UPDATE pricing_contracts SET document_path=:p, document_name=:n, updated_at=:t WHERE id=:i', { p: path.join(dir, name), n: String(file.originalname).slice(0, 180), t: now(), i: id }); await history('contract', id, 1, 'document uploaded', { note: file.originalname }, u); return P.contracts.get(id);
  },
  async document(id) { const c = await one('SELECT document_path, document_name FROM pricing_contracts WHERE id=:i AND deleted_at IS NULL', { i: id }); if (!c || !c.document_path) throw err(404, 'No document uploaded.'); return c; },
};

// ───────────── quotations
const LEGACY = { Draft: 'Draft', 'Pending Approval': 'Pending Approval', 'Under Review': 'Internal Review', 'Revision Requested': 'Revision Requested', Approved: 'Priced', Rejected: 'Rejected', 'Sent to Customer': 'Approved', 'Customer Accepted': 'Accepted', 'Customer Declined': 'Declined', Expired: 'Expired', 'Converted to Booking': 'Accepted' };
const NEXT = { Draft: ['Pending Approval'], 'Revision Requested': ['Pending Approval'], 'Pending Approval': ['Under Review', 'Approved', 'Rejected', 'Revision Requested'], 'Under Review': ['Approved', 'Rejected', 'Revision Requested'], Approved: ['Sent to Customer'], 'Sent to Customer': ['Customer Accepted', 'Customer Declined', 'Expired'], 'Customer Accepted': ['Converted to Booking'] };
const qpresent = (r) => { if (!r) return r; const ln = parse(r.lines); return { id: r.id, number: r.number, customer_id: r.customer_id, customer_name: r.customer_name, service: r.service, route: r.route, kind: r.kind, scope: r.scope, workflow: r.workflow, status: r.status, revision: r.revision, parent_id: r.parent_id, tariff_id: r.tariff_id, tariff_no: r.tariff_no || null, contract_id: r.contract_id, contract_no: r.contract_no || null, calculation_id: r.calculation_id, booking_id: r.booking_id, booking_no: r.booking_no || null, transport_order_ref: r.transport_order_ref, amount: Number(r.amount), currency: r.currency, valid_until: day(r.valid_until), line_items: ln.line_items || [], cargo: ln.cargo || null, review_required: !!r.review_required, prepared_by: r.prepared_by, prepared_by_name: r.prepared_by_name || null, approved_by: r.approved_by, approved_by_name: r.approved_by_name || null, approved_at: r.approved_at, sent_at: r.sent_at, responded_at: r.responded_at, created_at: r.created_at, notes: ln.notes || [], approvals_required: ln.approvals_required || [] }; };
const QSEL = 'SELECT t.*, c.name customer_name, tf.tariff_no, ct.contract_no, b.number booking_no, pu.name prepared_by_name, au.name approved_by_name FROM quotations t LEFT JOIN customers c ON c.id=t.customer_id LEFT JOIN pricing_tariffs tf ON tf.id=t.tariff_id LEFT JOIN pricing_contracts ct ON ct.id=t.contract_id LEFT JOIN bookings b ON b.id=t.booking_id LEFT JOIN users pu ON pu.id=t.prepared_by LEFT JOIN users au ON au.id=t.approved_by';
async function qrow(id, tx) { const r = (await sequelize.query(`${QSEL} WHERE t.id=:i AND t.deleted_at IS NULL AND t.workflow IS NOT NULL`, { replacements: { i: id }, type: 'SELECT', transaction: tx || null }))[0]; if (!r) throw err(404, 'Quotation not found.'); return r; }
const place = (x) => x.origin_city || x.origin_point || x.origin_country || '-'; const placeD = (x) => x.dest_city || x.dest_point || x.dest_country || '-';
function lineItems(calc) { return [...calc.components.map((c) => ({ code: c.code, label: c.label, amount: c.amount })), ...calc.discounts.map((d) => ({ code: d.code, label: d.label, amount: d.amount })), ...calc.taxes.map((t) => ({ code: t.code, label: t.label, amount: t.amount }))]; }
async function buildQuote(input, calc, validityDays) {
  const n = E.normalize(input); const until = new Date(Date.now() + (validityDays || 14) * 86400000).toISOString().slice(0, 10); const valid = calc.validity.valid_until && calc.validity.valid_until < until ? calc.validity.valid_until : until;
  if (valid < today()) throw err(422, 'The tariff or contract validity has already ended; the quotation would be expired.', { valid_until: ['Validity has ended.'] });
  const lines = { line_items: lineItems(calc), vat_rate: (calc.taxes[0] || {}).rate || 0, pricing_ref: calc.reference, cargo: { description: n.cargo_description || n.cargo_type || null, category: n.cargo_type || null, weight_kg: n.actual_weight, chargeable_weight_kg: (calc.inputs || {}).chargeable_weight_kg ?? null, volume_cbm: n.volume_cbm, vehicle_type: n.vehicle_type || null, container_type: n.container_type || null, pieces: n.pieces }, origin: place(n), destination: placeD(n), notes: calc.notes, approvals_required: calc.approvals_required };
  return { n, valid, lines };
}
P.quotes = {
  async list(o = {}) {
    await P.housekeeping(); const w = ['t.deleted_at IS NULL', 't.workflow IS NOT NULL']; const r = {}; for (const [k, col] of [['workflow', 't.workflow'], ['kind', 't.kind'], ['scope', 't.scope'], ['customer_id', 't.customer_id']]) if (o[k]) { w.push(`${col}=:${k}`); r[k] = o[k]; }
    if (o.from) { w.push('t.created_at >= :from'); r.from = o.from; } if (o.to) { w.push('t.created_at <= :to'); r.to = `${o.to} 23:59:59`; }
    if (o.search) { w.push('(LOWER(t.number) LIKE :s OR LOWER(c.name) LIKE :s OR LOWER(t.route) LIKE :s)'); r.s = `%${str(o.search).toLowerCase()}%`; } const p = pageOf(o);
    const [{ n }] = await q(`SELECT COUNT(*) n FROM quotations t LEFT JOIN customers c ON c.id=t.customer_id WHERE ${w.join(' AND ')}`, r);
    const rows = await q(`${QSEL} WHERE ${w.join(' AND ')} ORDER BY ${['number', 'amount', 'valid_until', 'workflow'].includes(o.sort) ? 't.' + o.sort : 't.id'} ${String(o.dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC'} LIMIT ${p.per} OFFSET ${p.off}`, r);
    return { items: rows.map(qpresent), meta: { page: p.pg, per_page: p.per, total: Number(n), last_page: Math.max(1, Math.ceil(Number(n) / p.per)) } };
  },
  async get(id) { await P.housekeeping(); const r = await qrow(id); const x = qpresent(r); x.snapshot = parse(r.snapshot, null); x.history = await P.quotes.history(id); return x; },
  async history(id) { return (await q("SELECT id, version, action, from_status, to_status, note, actor_name, created_at FROM pricing_history WHERE entity_type='quotation' AND entity_id=:i ORDER BY id DESC", { i: id })); },
  async generate(b, u, source = 'admin') {
    if (source === 'admin') P.need(u, 'quote'); const cust = await one('SELECT id, name FROM customers WHERE id=:i AND deleted_at IS NULL', { i: b.customer_id }); if (!cust) throw err(422, 'The given data was invalid.', { customer_id: ['Select an existing customer.'] });
    const input = { ...b, customer_id: cust.id }; const calc = await E.calculate(input, { persist: true, user: u, source });
    const { n, valid, lines } = await buildQuote(input, calc, Math.min(90, Math.max(1, parseInt(b.validity_days, 10) || 14)));
    return sequelize.transaction(async (tx) => {
      const tmp = `TMP-${Math.random().toString(36).slice(2, 10)}`; const kindLabel = KIND_META[calc.kind].label.slice(0, 30);
      await run('INSERT INTO quotations (number, customer_id, service, route, amount, margin, valid_until, status, currency, lines, workflow, revision, tariff_id, contract_id, calculation_id, scope, kind, snapshot, prepared_by, review_required, transport_order_ref, booking_id, created_at, updated_at) VALUES (:n,:c,:sv,:r,:a,0,:v,:st,:cu,:l,:w,1,:t,:ct,:ca,:sc,:k,:sn,:u,:rv,:to,:bk,:at,:at)',
        { n: tmp, c: cust.id, sv: kindLabel, r: `${place(n)} → ${placeD(n)}`.slice(0, 120), a: calc.total, v: valid, st: 'Draft', cu: calc.currency, l: JSON.stringify(lines), w: 'Draft', t: calc.tariff.id, ct: calc.contract ? calc.contract.id : null, ca: calc.calculation_id, sc: calc.scope, k: calc.kind, sn: JSON.stringify({ calculation: calc, input: n }), u: u ? u.id : null, rv: calc.manual_review.required, to: str(b.transport_order_ref).slice(0, 40) || null, bk: b.booking_id || null, at: now() }, tx);
      const row = await one('SELECT id FROM quotations WHERE number=:n', { n: tmp }, tx); await run('UPDATE quotations SET number=:n WHERE id=:i', { n: `QTN-${String(row.id).padStart(6, '0')}`, i: row.id }, tx); await run('UPDATE pricing_calculations SET quotation_id=:q WHERE id=:c', { q: row.id, c: calc.calculation_id }, tx);
      await history('quotation', row.id, 1, 'generated', { to: 'Draft', note: `Pricing ${calc.reference}`, snapshot: calc }, u, tx); audit(u, 'Quotation created', String(row.id)); return row.id;
    }).then((id) => P.quotes.get(id));
  },
  async update(id, b, u) {
    P.need(u, 'quote'); const r = await qrow(id); if (!['Draft', 'Revision Requested'].includes(r.workflow)) throw err(409, `A quotation that is "${r.workflow}" cannot be edited. Use "New revision" to change it.`, {}, 'LOCKED');
    const old = parse(r.snapshot, {}); const input = { ...(old.input || {}), ...b, customer_id: r.customer_id }; const calc = await E.calculate(input, { persist: true, user: u }); const { n, valid, lines } = await buildQuote(input, calc, Math.min(90, Math.max(1, parseInt(b.validity_days, 10) || 14)));
    const rev = r.workflow === 'Revision Requested' ? Number(r.revision) + 1 : Number(r.revision);
    await sequelize.transaction(async (tx) => {
      await history('quotation', id, r.revision, 'edited', { from: r.workflow, to: 'Draft', snapshot: old.calculation || null, note: `Previous total ${r.amount} ${r.currency}` }, u, tx);
      await run("UPDATE quotations SET amount=:a, valid_until=:v, status='Draft', workflow='Draft', currency=:cu, lines=:l, revision=:rv, tariff_id=:t, contract_id=:ct, calculation_id=:ca, scope=:sc, kind=:k, snapshot=:sn, review_required=:rr, route=:r, service=:sv, updated_at=:at WHERE id=:i",
        { a: calc.total, v: valid, cu: calc.currency, l: JSON.stringify(lines), rv: rev, t: calc.tariff.id, ct: calc.contract ? calc.contract.id : null, ca: calc.calculation_id, sc: calc.scope, k: calc.kind, sn: JSON.stringify({ calculation: calc, input: n }), rr: calc.manual_review.required, r: `${place(n)} → ${placeD(n)}`.slice(0, 120), sv: KIND_META[calc.kind].label.slice(0, 30), at: now(), i: id }, tx);
      await run('UPDATE pricing_calculations SET quotation_id=:q WHERE id=:c', { q: id, c: calc.calculation_id }, tx);
    }); return P.quotes.get(id);
  },
  async newRevision(id, u) {   // approved/sent quotations are never edited: a new draft is created and the old one superseded
    P.need(u, 'quote'); const r = await qrow(id); if (!['Approved', 'Sent to Customer', 'Rejected', 'Customer Declined', 'Expired'].includes(r.workflow)) throw err(409, `A "${r.workflow}" quotation cannot be revised this way.`);
    const old = parse(r.snapshot, {}); const calc = await E.calculate(old.input || {}, { persist: true, user: u }); const { n, valid, lines } = await buildQuote(old.input || {}, calc, 14);
    return sequelize.transaction(async (tx) => {
      const tmp = `TMP-${Math.random().toString(36).slice(2, 10)}`;
      await run('INSERT INTO quotations (number, customer_id, service, route, amount, margin, valid_until, status, currency, lines, workflow, revision, parent_id, tariff_id, contract_id, calculation_id, scope, kind, snapshot, prepared_by, review_required, transport_order_ref, booking_id, created_at, updated_at) VALUES (:n,:c,:sv,:r,:a,0,:v,:st,:cu,:l,:w,:rv,:p,:t,:ct,:ca,:sc,:k,:sn,:u,:rr,:to,:bk,:at,:at)',
        { n: tmp, c: r.customer_id, sv: r.service, r: r.route, a: calc.total, v: valid, st: 'Draft', cu: calc.currency, l: JSON.stringify(lines), w: 'Draft', rv: Number(r.revision) + 1, p: r.id, t: calc.tariff.id, ct: calc.contract ? calc.contract.id : null, ca: calc.calculation_id, sc: calc.scope, k: calc.kind, sn: JSON.stringify({ calculation: calc, input: n }), u: u.id, rr: calc.manual_review.required, to: r.transport_order_ref, bk: r.booking_id, at: now() }, tx);
      const row = await one('SELECT id FROM quotations WHERE number=:n', { n: tmp }, tx); await run('UPDATE quotations SET number=:n WHERE id=:i', { n: `QTN-${String(row.id).padStart(6, '0')}`, i: row.id }, tx); await run('UPDATE pricing_calculations SET quotation_id=:q WHERE id=:c', { q: row.id, c: calc.calculation_id }, tx);
      await run("UPDATE quotations SET workflow='Rejected', status='Superseded', updated_at=:t WHERE id=:i AND workflow IN ('Approved','Sent to Customer')", { t: now(), i: id }, tx);
      await history('quotation', row.id, Number(r.revision) + 1, 'revision created', { to: 'Draft', note: `Revision of ${r.number}` }, u, tx); await history('quotation', id, r.revision, 'superseded', { from: r.workflow, note: 'Replaced by a new revision' }, u, tx); return row.id;
    }).then((nid) => P.quotes.get(nid));
  },
  async transition(id, to, u, perm, note, extra = {}) {
    P.need(u, perm); const r = await qrow(id); if (!(NEXT[r.workflow] || []).includes(to)) throw err(409, `A quotation that is "${r.workflow}" cannot move to "${to}".`, {}, 'BAD_TRANSITION');
    const sets = ['workflow=:w', 'status=:st', 'updated_at=:t']; const rep = { w: to, st: LEGACY[to], t: now(), i: id, from: r.workflow };
    for (const [k, v] of Object.entries(extra)) { sets.push(`${k}=:x_${k}`); rep[`x_${k}`] = v; }
    const n = await guarded(`UPDATE quotations SET ${sets.join(', ')} WHERE id=:i AND workflow=:from`, rep);
    if (!n) throw err(409, 'The quotation was changed by someone else. Reload and retry.', {}, 'CONCURRENT');
    await history('quotation', id, r.revision, to, { from: r.workflow, to, note }, u); return r;
  },
  async submit(id, u) {
    const r = await P.quotes.transition(id, 'Pending Approval', u, 'submit', 'Submitted for approval'); notifyStaff(u, 'Quotation submitted', r.number); return P.quotes.get(id);
  },
  async review(id, u) { P.need(u, 'approve'); await P.quotes.transition(id, 'Under Review', u, 'approve', 'Review started'); return P.quotes.get(id); },
  async approve(id, b, u) {
    P.need(u, 'approve'); const r = await qrow(id);
    if (r.review_required && u.role !== 'super_admin') throw err(403, 'This quotation needs manual review (exceptional cargo) and can only be approved by a Super Admin.', {}, 'FORBIDDEN');
    if (r.prepared_by && Number(r.prepared_by) === Number(u.id) && u.role !== 'super_admin') throw err(403, 'You prepared this quotation; another approver must approve it.', {}, 'FORBIDDEN');
    if (day(r.valid_until) < today()) throw err(409, 'The quotation validity date has passed. Create a new revision.', {}, 'EXPIRED');
    const old = parse(r.snapshot, {}); let again; try { again = await E.calculate(old.input || {}, { persist: false }); } catch (e) { throw err(409, `Pricing can no longer be validated: ${e.message}. Create a new revision.`, {}, 'PRICING_CHANGED'); }
    if (Number(again.total) !== Number(r.amount) || again.currency !== r.currency) throw err(409, `Pricing changed since this quotation was prepared (now ${again.total} ${again.currency}, quoted ${r.amount} ${r.currency}). Create a new revision.`, {}, 'PRICING_CHANGED');
    await P.quotes.transition(id, 'Approved', u, 'approve', str(b.note) || 'Approved', { approved_by: u.id, approved_at: now() }); notifyStaff(u, 'Quotation approved', r.number); return P.quotes.get(id);
  },
  async reject(id, b, u) { const note = str(b.reason || b.note); if (!note) throw err(422, 'The given data was invalid.', { reason: ['A rejection reason is required.'] }); await P.quotes.transition(id, 'Rejected', u, 'approve', note); return P.quotes.get(id); },
  async requestRevision(id, b, u) { const note = str(b.reason || b.note); if (!note) throw err(422, 'The given data was invalid.', { reason: ['Explain what must be revised.'] }); await P.quotes.transition(id, 'Revision Requested', u, 'approve', note); return P.quotes.get(id); },
  async send(id, u) {
    const r = await qrow(id); if (day(r.valid_until) < today()) throw err(409, 'The quotation validity date has passed. Create a new revision.', {}, 'EXPIRED');
    await P.quotes.transition(id, 'Sent to Customer', u, 'send', 'Sent to customer', { sent_at: now() });
    await require('./Notifier').notify(r.customer_id, 'quote', 'Quotation received', `Quotation ${r.number} (${r.amount} ${r.currency}) is ready. Valid until ${day(r.valid_until)}.`, { quote_id: r.id, quotation: r.number });
    return P.quotes.get(id);
  },
  async accept(id, u, o = {}) {
    if (o.customerId) u = CUSTOMER;   // customer acceptance (staff may record it on the customer's behalf)
    const r = await qrow(id); if (o.customerId && Number(r.customer_id) !== Number(o.customerId)) throw err(404, 'Quotation not found.');
    if (r.workflow === 'Customer Accepted' || r.workflow === 'Converted to Booking') throw err(409, 'This quotation was already accepted.', {}, 'ALREADY_ACCEPTED'); if (day(r.valid_until) < today()) { await run("UPDATE quotations SET workflow='Expired', status='Expired' WHERE id=:i", { i: id }); throw err(409, 'This quotation has expired.', {}, 'EXPIRED'); }
    await P.quotes.transition(id, 'Customer Accepted', u, o.customerId ? 'view' : 'accept', o.customerId ? 'Accepted by customer' : `Acceptance recorded by staff (${u.name || u.email})`, { responded_at: now() }); return P.quotes.get(id);
  },
  async decline(id, b, u, o = {}) { if (o.customerId) u = CUSTOMER; const r = await qrow(id); if (o.customerId && Number(r.customer_id) !== Number(o.customerId)) throw err(404, 'Quotation not found.'); await P.quotes.transition(id, 'Customer Declined', u, o.customerId ? 'view' : 'accept', str(b.reason) || 'Declined', { responded_at: now() }); return P.quotes.get(id); },
  async convert(id, u, o = {}) {
    if (o.customerId) u = CUSTOMER;
    P.need(u, o.customerId ? 'view' : 'convert'); const r0 = await qrow(id); if (o.customerId && Number(r0.customer_id) !== Number(o.customerId)) throw err(404, 'Quotation not found.');
    if (r0.workflow === 'Converted to Booking') throw err(409, `Already converted to booking ${r0.booking_no || ''}.`.trim(), { booking_id: r0.booking_id }, 'ALREADY_CONVERTED'); if (r0.workflow !== 'Customer Accepted') throw err(409, 'Only a customer-accepted quotation can be converted to a booking.', {}, 'BAD_TRANSITION');
    const snap = parse(r0.snapshot, {}); const calc = snap.calculation || {}; const inp = snap.input || {}; const t = now(); const ln = parse(r0.lines);
    const bookingId = await sequelize.transaction(async (tx) => {
      const n = await guarded("UPDATE quotations SET workflow='Converted to Booking', status='Accepted', updated_at=:t WHERE id=:i AND workflow='Customer Accepted'", { t, i: id }, tx);
      if (n === 0) throw err(409, 'This quotation was already converted.', {}, 'ALREADY_CONVERTED');
      let number = ''; for (let i = 0; i < 20; i++) { const m = await one('SELECT COALESCE(MAX(id),0) m FROM bookings', {}, tx); number = `BKG-${92000 + Number(m.m) + 1 + i}`; if (!(await one('SELECT id FROM bookings WHERE number=:n', { n: number }, tx))) break; }
      const type = calc.scope === 'International' ? 'International Freight' : (calc.kind === 'specialized' ? 'Special Cargo' : 'Domestic Freight'); const mode = calc.kind === 'air' ? 'Air' : calc.kind === 'sea' ? 'Sea' : (calc.kind === 'international' ? (inp.mode || 'Road') : 'Road');
      await run("INSERT INTO bookings (number, customer_id, service, origin, destination, pickup_date, amount, status, booking_type, booking_date, approval_status, payment_status, cargo_category, transport_mode, currency, quotation_id, source, created_by, weight_kg, cargo_description, approved_at, created_at, updated_at) VALUES (:n,:c,:sv,:o,:d,:pd,:a,'Approved',:bt,:bd,'Approved','Unpaid',:cc,:m,:cu,:q,'quotation',:u,:w,:cd,:t,:t,:t)",
        { n: number, c: r0.customer_id, sv: String(r0.service).slice(0, 40), o: (ln.origin || '-').slice(0, 80), d: (ln.destination || '-').slice(0, 80), pd: inp.pickup_date || today(), a: r0.amount, bt: type, bd: today(), cc: inp.cargo_type || null, m: mode, cu: r0.currency, q: id, u: u ? u.id : null, w: inp.actual_weight || null, cd: (ln.cargo && ln.cargo.description || r0.service).slice(0, 255), t }, tx);
      const bk = await one('SELECT id FROM bookings WHERE number=:n', { n: number }, tx); const disc = Math.abs(Number(calc.discount_total || 0)); const taxes = (calc.taxes || [])[0];
      await run("INSERT INTO booking_pricing (booking_id, version, is_current, freight, loading, unloading, handling, insurance, additional, discount, tax_rate, tax, total, currency, source, tariff_id, quotation_id, locked, note, created_by, created_at, updated_at) VALUES (:b,1,:y,:f,0,0,0,0,0,:d,:tr,:tx,:tt,:cu,'quotation',:ti,:q,:y,:nt,:u,:t,:t)", { b: bk.id, y: true, f: calc.charges_total || 0, d: disc, tr: taxes ? taxes.rate : 0, tx: calc.tax_total || 0, tt: r0.amount, cu: r0.currency, ti: r0.tariff_id, q: id, nt: `Quotation ${r0.number} / pricing ${calc.reference}`.slice(0, 255), u: u ? u.id : null, t }, tx);
      await run("INSERT INTO booking_status_history (booking_id, kind, to_status, action, remarks, performed_by, user_name, user_role, created_at) VALUES (:b,'status','Approved','Created from quotation',:r,:u,:un,:ur,:t)", { b: bk.id, r: `Quotation ${r0.number} (rev ${r0.revision})`, u: u ? u.id : null, un: u ? (u.name || null) : 'Customer', ur: u ? u.role : 'customer', t }, tx);
      const cinv = await one('SELECT id FROM invoices WHERE booking_id=:b AND deleted_at IS NULL', { b: bk.id }, tx);
      if (!cinv) await run('INSERT INTO invoices (number, customer_id, booking_id, issued_on, due_on, amount, paid, created_at, updated_at) VALUES (:n,:c,:b,:d,:due,:a,0,:t,:t)', { n: `INV-${Date.now().toString(36).toUpperCase()}${Math.floor(Math.random() * 1296).toString(36).toUpperCase()}`.slice(0, 24), c: r0.customer_id, b: bk.id, d: today(), due: new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10), a: r0.amount, t }, tx);
      await run('UPDATE quotations SET booking_id=:b WHERE id=:i', { b: bk.id, i: id }, tx); await history('quotation', id, r0.revision, 'converted', { from: 'Customer Accepted', to: 'Converted to Booking', note: `Booking ${number}` }, u, tx); return bk.id;
    });
    const bk = await one('SELECT number FROM bookings WHERE id=:i', { i: bookingId }); require('./Notifier').notify(r0.customer_id, 'booking', 'Booking created', `Booking ${bk.number} was created from quotation ${r0.number}.`, { booking_id: bookingId, quote_id: id }).catch(() => {});
    return { quotation: await P.quotes.get(id), booking: { id: bookingId, number: bk.number } };
  },
  async pdf(id, o = {}) {
    const r = await qrow(id); if (o.customerId && Number(r.customer_id) !== Number(o.customerId)) throw err(404, 'Quotation not found.'); const x = qpresent(r); const PDF = require('pdfkit'); const doc = new PDF({ size: 'A4', margin: 48 }); const bufs = []; doc.on('data', (b) => bufs.push(b));
    const done = new Promise((res) => doc.on('end', () => res(Buffer.concat(bufs)))); const dp = E.dpOf(x.currency); const money = (v) => `${Number(v).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp })} ${x.currency}`;
    doc.fontSize(20).fillColor('#123B78').text('ASHIA LOGISTICS', { continued: false }).fontSize(10).fillColor('#555').text('Quotation'); doc.moveDown().fontSize(12).fillColor('#000').text(`Quotation ${x.number}  (revision ${x.revision})`); doc.fontSize(10).text(`Status: ${x.workflow}`).text(`Customer: ${x.customer_name}`).text(`Service: ${x.service}`).text(`Route: ${x.route}`).text(`Valid until: ${x.valid_until}`);
    if (x.cargo) doc.text(`Cargo: ${x.cargo.description || '-'}${x.cargo.weight_kg ? ` · ${x.cargo.weight_kg} kg` : ''}${x.cargo.chargeable_weight_kg ? ` (chargeable ${x.cargo.chargeable_weight_kg} kg)` : ''}`);
    doc.moveDown().fontSize(11).text('Charges'); doc.moveDown(0.3).fontSize(10); for (const li of x.line_items) { doc.text(`${li.label}`, { continued: true, width: 360 }).text(money(li.amount), { align: 'right' }); }
    doc.moveDown().fontSize(13).text(`Total: ${money(x.amount)}`, { align: 'right' }); doc.moveDown().fontSize(8).fillColor('#666').text('Prices are valid for the dates shown and are subject to the approved terms. This document was generated from the approved pricing snapshot.'); doc.end(); return { buffer: await done, name: `${x.number}.pdf` };
  },
};
function notifyStaff(u, title, ref) { try { audit(u, title, ref); } catch (e) { /* log only */ } }

// ───────────── dashboard
P.dashboard = async (f = {}) => {
  await P.housekeeping(); const t = today(); const soon = new Date(Date.now() + 60 * 86400000).toISOString().slice(0, 10); const tw = ['deleted_at IS NULL']; const tr = {};
  if (f.kind) { tw.push('kind=:k'); tr.k = f.kind; } if (f.scope) { tw.push('scope=:sc'); tr.sc = f.scope; } if (f.branch_id) { tw.push('branch_id=:b'); tr.b = f.branch_id; } if (f.tariff_status) { tw.push('status=:ts'); tr.ts = f.tariff_status; }
  const tariffs = await q(`SELECT id, kind, scope, status, branch_id, effective_until FROM pricing_tariffs WHERE ${tw.join(' AND ')}`, tr);
  const qw = ['t.deleted_at IS NULL', 't.workflow IS NOT NULL']; const qr = {}; if (f.kind) { qw.push('t.kind=:k'); qr.k = f.kind; } if (f.scope) { qw.push('t.scope=:sc'); qr.sc = f.scope; } if (f.customer_id) { qw.push('t.customer_id=:cu'); qr.cu = f.customer_id; } if (f.quote_status) { qw.push('t.workflow=:qs'); qr.qs = f.quote_status; } if (f.from) { qw.push('t.created_at >= :fr'); qr.fr = f.from; } if (f.to) { qw.push('t.created_at <= :to'); qr.to = `${f.to} 23:59:59`; }
  const quotes = await q(`SELECT t.id, t.kind, t.scope, t.workflow, t.amount, t.currency, t.customer_id, t.created_at, c.name customer FROM quotations t LEFT JOIN customers c ON c.id=t.customer_id WHERE ${qw.join(' AND ')}`, qr);
  const R = await E.rates(); const xaf = (x) => Number(x.amount) * (Number(R[x.currency]) / 1000000 || 1); const cw = ['c.deleted_at IS NULL']; const cr = {}; if (f.customer_id) { cw.push('c.customer_id=:cu'); cr.cu = f.customer_id; } const contracts = await q(`SELECT c.status, c.end_date FROM pricing_contracts c WHERE ${cw.join(' AND ')}`, cr);
  const cnt = (a, fn) => a.filter(fn).length; const act = (x) => x.status === 'Active';
  const kpis = { total_active_tariffs: cnt(tariffs, act), domestic_tariffs: cnt(tariffs, (x) => x.kind === 'domestic' && act(x)), international_routes: cnt(tariffs, (x) => x.kind === 'international' && act(x)), ftl_rules: cnt(tariffs, (x) => x.kind === 'ftl' && act(x)), ltl_rules: cnt(tariffs, (x) => x.kind === 'ltl' && act(x)), air_rates: cnt(tariffs, (x) => x.kind === 'air' && act(x)), sea_rates: cnt(tariffs, (x) => x.kind === 'sea' && act(x)), specialized_rates: cnt(tariffs, (x) => x.kind === 'specialized' && act(x)),
    active_contracts: cnt(contracts, (x) => x.status === 'Active'), pending_quotations: cnt(quotes, (x) => ['Pending Approval', 'Under Review', 'Revision Requested'].includes(x.workflow)), approved_quotations: cnt(quotes, (x) => ['Approved', 'Sent to Customer', 'Customer Accepted', 'Converted to Booking'].includes(x.workflow)), rejected_quotations: cnt(quotes, (x) => x.workflow === 'Rejected'),
    expired_tariffs: cnt(tariffs, (x) => x.status === 'Expired'), expiring_contracts: cnt(contracts, (x) => x.status === 'Active' && day(x.end_date) <= soon && day(x.end_date) >= t) };
  const group = (a, key, val = () => 1) => { const m = {}; for (const x of a) { const k = key(x) || '—'; m[k] = (m[k] || 0) + val(x); } return Object.entries(m).map(([label, value]) => ({ label, value: Math.round(value * 100) / 100 })); };
  const accepted = quotes.filter((x) => ['Customer Accepted', 'Converted to Booking'].includes(x.workflow)); const sent = quotes.filter((x) => ['Sent to Customer', 'Customer Accepted', 'Customer Declined', 'Converted to Booking', 'Expired'].includes(x.workflow));
  const branches = await q('SELECT id, name FROM branches').catch(() => []); const bn = Object.fromEntries(branches.map((b) => [b.id, b.name]));
  const charts = {
    quotations_by_month: group(quotes, (x) => String(x.created_at instanceof Date ? x.created_at.toISOString() : x.created_at).slice(0, 7)).sort((a, b) => a.label.localeCompare(b.label)),
    approved_vs_rejected: [{ label: 'Approved', value: kpis.approved_quotations }, { label: 'Rejected', value: kpis.rejected_quotations }],
    revenue_by_mode: group(accepted, (x) => x.kind, xaf).map((x) => ({ ...x, note: 'XAF equivalent of accepted quotations' })),
    routes_domestic_vs_international: group(tariffs.filter(act), (x) => x.scope),
    average_quotation_value: group(quotes, (x) => x.kind, (x) => xaf(x)).map((x) => ({ label: x.label, value: Math.round(x.value / Math.max(1, quotes.filter((y) => y.kind === x.label).length)) })),
    customer_summary: group(quotes, (x) => x.customer).sort((a, b) => b.value - a.value).slice(0, 10), branch_summary: group(tariffs, (x) => (x.branch_id ? bn[x.branch_id] || `Branch ${x.branch_id}` : 'All branches')), tariff_distribution: group(tariffs, (x) => x.kind),
    conversion_rate: { sent: sent.length, accepted: accepted.length, converted: cnt(quotes, (x) => x.workflow === 'Converted to Booking'), rate_pct: sent.length ? Math.round((accepted.length / sent.length) * 1000) / 10 : 0 },
  };
  return { kpis, charts, filters: f, generated_at: new Date().toISOString() };
};
P.dashboardCsv = async (f) => { const d = await P.dashboard(f); return csv(['Metric', 'Value'], Object.entries(d.kpis)); };

module.exports = P;
