'use strict';
/**
 * ONE pricing engine for every channel (admin portal, customer app, quotations, bookings). Nothing else computes prices.
 * Money uses scaled BigInt decimals (6 dp) and each charge is rounded half-up to the currency's decimals - no floating point.
 *
 * Resolution: valid customer contract special rate  >  active tariff (most specific; equally specific = PRICING_CONFLICT)  >  nothing (error, never a silent fallback).
 * A contract discount is applied at most once, and not on top of a special rate unless the contract says `stack_discount`.
 */
const { sequelize } = require('../models');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const one = async (sql, r) => (await q(sql, r))[0];
const str = (v) => (v == null ? '' : String(v).trim());
const err = (status, message, errors = {}, code) => Object.assign(new Error(message), { status, errors, code });
const parse = (v, d = {}) => { if (v && typeof v === 'object') return v; try { return v ? JSON.parse(v) : d; } catch (e) { return d; } };
const today = () => new Date().toISOString().slice(0, 10);
const day = (v) => (v ? (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10) : null);

// ───────────── decimal arithmetic (BigInt, 6 dp)
const SC = 1000000n;
const divRound = (n, d) => { const neg = (n < 0n) !== (d < 0n); const x = n < 0n ? -n : n; const y = d < 0n ? -d : d; const r = (x * 2n + y) / (2n * y); return neg ? -r : r; };
function dec(v) {
  if (typeof v === 'bigint') return v;
  if (v === null || v === undefined || v === '') return 0n;
  let s = String(v).trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) { const n = Number(s); if (!Number.isFinite(n)) throw err(422, `"${s}" is not a valid number.`); s = n.toFixed(6); }
  const neg = s[0] === '-'; if (neg) s = s.slice(1);
  const [i, f = ''] = s.split('.'); const r = BigInt(i) * SC + BigInt((f + '000000').slice(0, 6));
  return neg ? -r : r;
}
const mul = (a, b) => divRound(dec(a) * dec(b), SC);
const pctOf = (a, p) => divRound(dec(a) * dec(p), 100n * SC);
const toNum = (a, dp) => Number(divRound(a, 10n ** BigInt(6 - dp))) / 10 ** dp;
const fromNum = (n, dp) => dec(String(n.toFixed(dp)));
const dpOf = (cur) => (['XAF', 'XOF', 'JPY', 'KRW'].includes(cur) ? 0 : 2);
const gt0 = (v) => dec(v) > 0n;

const KINDS = ['domestic', 'international', 'ftl', 'ltl', 'air', 'sea', 'specialized'];
const KIND_ALIAS = { road: 'domestic', 'domestic freight': 'domestic', 'international route': 'international', 'air freight': 'air', 'sea freight': 'sea', 'heavy cargo': 'specialized', heavy: 'specialized' };

// ───────────── currency
/** Rates come from the currency master (Master Data -> Currencies): value of 1 unit in XAF, derived from the USD-based master rate. */
async function rates() {
  const m = {}; const rows = await q("SELECT code, rate_to_usd FROM currencies WHERE status = 'Active'"); const xaf = rows.find((r) => r.code === 'XAF');
  if (xaf && Number(xaf.rate_to_usd) > 0) { for (const r of rows) if (Number(r.rate_to_usd) > 0) m[r.code] = dec((Number(r.rate_to_usd) / Number(xaf.rate_to_usd)).toFixed(6)); return m; }
  for (const r of await q('SELECT currency, rate_to_xaf FROM pricing_exchange_rates')) m[r.currency] = dec(r.rate_to_xaf); return m;
}
const convert = (amount, from, to, R) => {   // amount (decimal) in `from` -> `to`
  if (from === to) return amount;
  if (!R[from] || !R[to]) throw err(422, `No exchange rate is configured for ${!R[from] ? from : to}.`, { currency: [`Unsupported currency ${!R[from] ? from : to}.`] });
  return divRound(amount * R[from], R[to]);
};

// ───────────── input
const nn = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
function normalize(raw) {
  const x = raw || {}; const k = str(x.kind || x.service_type_kind || x.pricing_kind).toLowerCase(); const kind = KIND_ALIAS[k] || k;
  const o = {
    kind, customer_id: x.customer_id ? Number(x.customer_id) : null, customer_category: str(x.customer_category), contract_reference: str(x.contract_reference || x.contract_no),
    service_type: str(x.service_type), mode: str(x.mode || x.transport_mode), direction: str(x.direction || x.trade_direction),
    origin_country: str(x.origin_country), origin_state: str(x.origin_state), origin_city: str(x.origin_city || x.origin), origin_point: str(x.origin_point || x.origin_airport || x.origin_seaport),
    dest_country: str(x.dest_country || x.destination_country), dest_state: str(x.dest_state), dest_city: str(x.dest_city || x.destination_city || x.destination), dest_point: str(x.dest_point || x.destination_airport || x.destination_seaport),
    cargo_type: str(x.cargo_type || x.cargo_category), vehicle_type: str(x.vehicle_type), carrier: str(x.carrier || x.airline || x.shipping_line),
    container_type: str(x.container_type), container_qty: x.container_qty ? Number(x.container_qty) : 1, sea_type: str(x.sea_type || x.fcl_lcl).toUpperCase(),
    actual_weight: nn(x.actual_weight ?? x.weight_kg), volumetric_weight: nn(x.volumetric_weight), volume_cbm: nn(x.volume_cbm ?? x.volume),
    pieces: x.pieces ? Number(x.pieces) : 1, length_cm: Number(x.length_cm || x.length || 0) || null, width_cm: Number(x.width_cm || x.width || 0) || null, height_cm: Number(x.height_cm || x.height || 0) || null,
    distance_km: nn(x.distance_km), waiting_hours: Number(x.waiting_hours || 0) || 0, pickup_date: day(x.pickup_date) || today(), delivery_date: day(x.delivery_date),
    currency: str(x.currency).toUpperCase(), hazardous: x.hazardous === true || x.hazardous === 'true' || x.hazardous === 1 || x.hazardous === '1', cargo_description: str(x.cargo_description),
    branch_id: x.branch_id ? Number(x.branch_id) : null,
  };
  return o;
}
function validate(o) {
  const e = {}; const need = (k, label) => { if (!o[k] && o[k] !== 0) e[k] = [`${label || k} is required.`]; };
  if (!KINDS.includes(o.kind)) throw err(422, 'The given data was invalid.', { kind: [`Pricing kind must be one of: ${KINDS.join(', ')}.`] });
  for (const k of ['actual_weight', 'volumetric_weight', 'volume_cbm', 'distance_km']) if (o[k] !== null && !(o[k] >= 0)) e[k] = [`${k} must be zero or more.`];
  if (o.currency && !/^[A-Z]{3}$/.test(o.currency)) e.currency = ['Currency must be a 3-letter code.'];
  if (o.pickup_date && o.delivery_date && o.delivery_date < o.pickup_date) e.delivery_date = ['Delivery date cannot be before the pickup date.'];
  const hasWt = o.actual_weight > 0;
  switch (o.kind) {
    case 'domestic': need('origin_city', 'Origin city'); need('dest_city', 'Destination city'); if (!hasWt) e.actual_weight = ['Weight is required.']; break;
    case 'ftl': need('origin_city', 'Origin'); need('dest_city', 'Destination'); need('vehicle_type', 'Vehicle type'); break;
    case 'ltl': need('origin_city', 'Origin'); need('dest_city', 'Destination'); if (!hasWt) e.actual_weight = ['Weight is required.']; break;
    case 'international': need('origin_country', 'Origin country'); need('dest_country', 'Destination country'); need('mode', 'Transportation mode'); if (!hasWt && !(o.volume_cbm > 0)) e.actual_weight = ['Weight or volume is required.']; break;
    case 'air': need('origin_point', 'Origin airport'); need('dest_point', 'Destination airport'); if (!hasWt) e.actual_weight = ['Weight is required.']; break;
    case 'sea':
      need('origin_point', 'Origin seaport'); need('dest_point', 'Destination seaport');
      if (!['FCL', 'LCL'].includes(o.sea_type)) e.sea_type = ['Select FCL or LCL.'];
      else if (o.sea_type === 'FCL') { need('container_type', 'Container type'); if (!(o.container_qty >= 1)) e.container_qty = ['Container quantity must be at least 1.']; } else if (!hasWt && !(o.volume_cbm > 0)) e.volume_cbm = ['Cargo volume or weight is required for LCL.'];
      break;
    case 'specialized': need('cargo_type', 'Cargo category'); need('origin_city', 'Origin'); need('dest_city', 'Destination'); if (!hasWt) e.actual_weight = ['Cargo weight is required.']; break;
    default:
  }
  if (Object.keys(e).length) throw err(422, 'The given data was invalid.', e);
}

// ───────────── tariff matching
const eq = (a, b) => str(a).toLowerCase() === str(b).toLowerCase();
const SPEC = {   // [tariff column, input field, weight]
  domestic: [['origin_city', 'origin_city', 2], ['dest_city', 'dest_city', 2], ['origin_state', 'origin_state', 1, true], ['dest_state', 'dest_state', 1, true], ['vehicle_type', 'vehicle_type', 1], ['cargo_category', 'cargo_type', 1], ['service_type', 'service_type', 1, true]],
  ftl: [['origin_city', 'origin_city', 2], ['dest_city', 'dest_city', 2], ['vehicle_type', 'vehicle_type', 2]],
  ltl: [['origin_city', 'origin_city', 2], ['dest_city', 'dest_city', 2], ['cargo_category', 'cargo_type', 1]],
  international: [['origin_country', 'origin_country', 2], ['dest_country', 'dest_country', 2], ['mode', 'mode', 2], ['direction', 'direction', 1], ['origin_city', 'origin_city', 1, true], ['dest_city', 'dest_city', 1, true], ['origin_point', 'origin_point', 1, true], ['dest_point', 'dest_point', 1, true], ['service_type', 'service_type', 1, true]],
  air: [['origin_point', 'origin_point', 2], ['dest_point', 'dest_point', 2], ['carrier', 'carrier', 1], ['cargo_category', 'cargo_type', 1], ['service_type', 'service_type', 1, true]],
  sea: [['origin_point', 'origin_point', 2], ['dest_point', 'dest_point', 2], ['mode', 'sea_type', 2], ['carrier', 'carrier', 1], ['service_type', 'service_type', 1, true]],
  specialized: [['cargo_category', 'cargo_type', 2], ['origin_city', 'origin_city', 1], ['dest_city', 'dest_city', 1]],
};
function score(t, o, kind) {
  let s = 0;
  for (const [col, f, w, lenient] of SPEC[kind]) { const tv = str(t[col]); if (!tv) continue; if (lenient && !str(o[f])) continue; if (!eq(tv, o[f])) return -1; s += w; }
  const wt = o.actual_weight;
  if (wt !== null && t.min_weight !== null && t.min_weight !== undefined && Number(t.min_weight) > 0 && wt < Number(t.min_weight) && !['ftl', 'specialized'].includes(kind)) return -1;
  if (wt !== null && t.max_weight !== null && t.max_weight !== undefined && Number(t.max_weight) > 0 && wt > Number(t.max_weight) && !['ftl', 'specialized'].includes(kind)) return -1;
  return s;
}
async function resolveTariff(o, date) {
  const base = 'SELECT * FROM pricing_tariffs WHERE kind=:k AND deleted_at IS NULL';
  const rows = (await q(`${base} AND status='Active' AND effective_from <= :d AND (effective_until IS NULL OR effective_until >= :d)`, { k: o.kind, d: date })).map((t) => ({ ...t, config: parse(t.config) }));
  const scored = rows.map((t) => ({ t, s: score(t, o, o.kind) })).filter((x) => x.s >= 0).sort((a, b) => b.s - a.s);
  if (!scored.length) {
    const stale = (await q(`${base} AND (status='Expired' OR (status='Active' AND effective_until < :d) OR (status='Active' AND effective_from > :d))`, { k: o.kind, d: date })).filter((t) => score(t, o, o.kind) >= 0);
    if (stale.length) throw err(422, `The matching ${o.kind} tariff (${stale[0].tariff_no}) is not valid on ${date} (effective ${day(stale[0].effective_from)} to ${day(stale[0].effective_until) || 'open'}). Expired tariffs cannot be used.`, { tariff: ['Tariff expired or not yet effective.'] }, 'TARIFF_EXPIRED');
    throw err(404, `No active ${o.kind} tariff is configured for this route and cargo.`, { tariff: ['No active tariff found.'] }, 'NO_TARIFF');
  }
  const ties = scored.filter((x) => x.s === scored[0].s);
  if (ties.length > 1) throw err(409, `Pricing conflict: ${ties.length} equally specific active tariffs apply (${ties.map((x) => x.t.tariff_no).join(', ')}). Deactivate or narrow one of them.`, { tariff: ties.map((x) => x.t.tariff_no) }, 'PRICING_CONFLICT');
  return scored[0].t;
}

// ───────────── customer contract
async function resolveContract(o, tariff, date, notes) {
  if (!o.customer_id) return null;
  const all = await q("SELECT * FROM pricing_contracts WHERE customer_id=:c AND deleted_at IS NULL AND status IN ('Active','Expired','Suspended')", { c: o.customer_id });
  const valid = [];
  for (const c of all) {
    if (o.contract_reference && c.contract_no !== o.contract_reference) continue;
    if (c.status !== 'Active' || day(c.start_date) > date || day(c.end_date) < date) { if (o.contract_reference) notes.push(`Contract ${c.contract_no} is ${c.status === 'Active' ? 'outside its validity dates' : c.status.toLowerCase()}; standard tariff pricing applied.`); continue; }
    const sv = parse(c.services, []); if (sv.length && !sv.includes(o.kind)) continue;
    const scope = ['domestic', 'ftl', 'ltl', 'specialized'].includes(o.kind) ? 'Domestic' : 'International'; if (c.scope && c.scope !== 'Both' && c.scope !== scope && o.kind !== 'specialized') continue;
    if (c.origin_city && !eq(c.origin_city, o.origin_city)) continue; if (c.dest_city && !eq(c.dest_city, o.dest_city)) continue;
    if (c.tariff_id && Number(c.tariff_id) !== Number(tariff.id)) continue;
    valid.push({ c, s: (c.origin_city ? 1 : 0) + (c.dest_city ? 1 : 0) + (c.tariff_id ? 2 : 0) });
  }
  if (!valid.length) return null;
  valid.sort((a, b) => b.s - a.s || b.c.id - a.c.id);
  const contract = valid[0].c;
  const rr = (await q("SELECT * FROM pricing_contract_rates WHERE contract_id=:c AND kind=:k AND status='Active'", { c: contract.id, k: o.kind })).filter((r) => (!r.tariff_id || Number(r.tariff_id) === Number(tariff.id)) && (!r.origin_city || eq(r.origin_city, o.origin_city)) && (!r.dest_city || eq(r.dest_city, o.dest_city)) && (!r.vehicle_type || eq(r.vehicle_type, o.vehicle_type)))
    .sort((a, b) => ((b.tariff_id ? 2 : 0) + (b.origin_city ? 1 : 0) + (b.dest_city ? 1 : 0) + (b.vehicle_type ? 1 : 0)) - ((a.tariff_id ? 2 : 0) + (a.origin_city ? 1 : 0) + (a.dest_city ? 1 : 0) + (a.vehicle_type ? 1 : 0)));
  return { contract, rate: rr[0] || null };
}

// ───────────── per-kind calculators. Each returns { comps:[{code,label,amount(decimal),basis}], meta, review:[], approvals:[], baseCode }
const slabRate = (slabs, v, fallback) => { for (const s of Array.isArray(slabs) ? slabs : []) { if (v >= Number(s.from || 0) && (s.to === null || s.to === undefined || s.to === '' || v <= Number(s.to))) return { rate: s.rate_per_kg ?? s.rate_per_km ?? s.rate, slab: s }; } return { rate: fallback, slab: null }; };
const volKg = (o, div) => { if (o.volumetric_weight !== null && o.volumetric_weight > 0) return o.volumetric_weight; if (o.length_cm && o.width_cm && o.height_cm && div > 0) return (o.length_cm * o.width_cm * o.height_cm * (o.pieces || 1)) / div; if (o.volume_cbm > 0 && div > 0) return (o.volume_cbm * 1000000) / div; return 0; };
const cbmOf = (o) => (o.volume_cbm > 0 ? o.volume_cbm : (o.length_cm && o.width_cm && o.height_cm ? (o.length_cm * o.width_cm * o.height_cm * (o.pieces || 1)) / 1000000 : 0));
const chargeable = (o, cfg, def = 'higher') => { const a = o.actual_weight || 0; const v = volKg(o, Number(cfg.volumetric_divisor || 0)); const rule = cfg.chargeable_rule || def; return { actual: a, volumetric: Math.round(v * 100) / 100, kg: rule === 'actual' ? a : Math.max(a, v), rule, divisor: Number(cfg.volumetric_divisor || 0) || null }; };
const addList = (comps, list, prefix, label) => { for (const a of Array.isArray(list) ? list : []) if (gt0(a.amount)) comps.push({ code: `${prefix}_${str(a.name).toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 24) || 'x'}`, label: str(a.name) || label, amount: dec(a.amount), basis: 'fixed' }); };
const push = (comps, code, label, amount, basis) => { if (amount > 0n) comps.push({ code, label, amount, basis }); };
function overrideBase(ov, normal, kg, km, label) {
  if (!ov) return { amount: normal, label, applied: false };
  const r = dec(ov.special_rate);
  const amount = ov.rate_type === 'per_kg' ? mul(r, kg) : ov.rate_type === 'per_km' ? mul(r, km) : r;
  return { amount, label: `${label} (contract rate)`, applied: true, converted: true };
}

const CALC = {
  domestic(o, t, ov) {
    const c = t.config; const comps = []; const km = o.distance_km ?? Number(c.distance_km || 0); const wt = o.actual_weight; const meta = { chargeable_weight_kg: wt, distance_km: km };
    const dr = slabRate(c.distance_slabs, km, c.rate_per_km); const wr = slabRate(c.weight_slabs, wt, c.rate_per_kg);
    const wBasis = c.weight_basis === 'tonne' ? wt / 1000 : wt;
    const distance = mul(dr.rate || 0, km); const weight = mul(wr.rate || 0, wBasis); let base = distance + weight + dec(c.base_charge || 0);
    const notes = []; if (gt0(c.min_freight) && base < dec(c.min_freight)) { base = dec(c.min_freight); notes.push('Minimum freight charge applied.'); }
    const b = overrideBase(ov, base, wt, km, 'Base freight'); comps.push({ code: 'base_freight', label: b.label, amount: b.amount, basis: b.applied ? 'contract' : 'distance+weight', rate_slabs: { distance: dr.slab, weight: wr.slab } });
    const baseForPct = b.amount;
    push(comps, 'loading', 'Loading charges', dec(c.loading), 'fixed'); push(comps, 'unloading', 'Unloading charges', dec(c.unloading), 'fixed'); push(comps, 'toll', 'Toll charges', dec(c.toll), 'fixed');
    push(comps, 'fuel_surcharge', `Fuel surcharge (${c.fuel_pct}%)`, pctOf(baseForPct, c.fuel_pct || 0), 'percent'); addList(comps, c.additional, 'extra', 'Additional charge');
    return { comps, meta, notes, review: [], approvals: [], contractUsed: b.applied };
  },
  ftl(o, t, ov) {
    const c = t.config; const comps = []; const km = o.distance_km ?? Number(c.distance_km || 0); const wt = o.actual_weight || 0; const notes = []; const review = [];
    const cap = Number(c.vehicle_capacity_kg || 0); if (cap > 0 && wt > cap) throw err(422, `Cargo weight ${wt} kg exceeds the ${t.vehicle_type} capacity of ${cap} kg.`, { actual_weight: [`Exceeds vehicle capacity (${cap} kg).`] }, 'CAPACITY_EXCEEDED');
    let base = gt0(c.fixed_trip_rate) ? dec(c.fixed_trip_rate) : mul(c.rate_per_km || 0, km); if (gt0(c.min_trip_charge) && base < dec(c.min_trip_charge)) { base = dec(c.min_trip_charge); notes.push('Minimum trip charge applied.'); }
    const b = overrideBase(ov, base, wt, km, 'Trip freight'); comps.push({ code: 'base_freight', label: b.label, amount: b.amount, basis: b.applied ? 'contract' : (gt0(c.fixed_trip_rate) ? 'fixed trip' : 'distance') });
    push(comps, 'fuel_surcharge', `Fuel surcharge (${c.fuel_pct}%)`, pctOf(b.amount, c.fuel_pct || 0), 'percent'); push(comps, 'toll', 'Toll charges', dec(c.toll), 'fixed'); push(comps, 'loading_unloading', 'Loading / unloading', dec(c.loading_unloading), 'fixed');
    push(comps, 'waiting', `Waiting charges (${o.waiting_hours} h)`, mul(c.waiting_per_hour || 0, o.waiting_hours), 'hourly');
    return { comps, meta: { chargeable_weight_kg: wt, distance_km: km, vehicle_capacity_kg: cap || null, truck_category: c.truck_category || null, load_factor_pct: cap ? Math.round((wt / cap) * 1000) / 10 : null }, notes, review, approvals: [], contractUsed: b.applied };
  },
  ltl(o, t, ov) {
    const c = t.config; const comps = []; const cw = chargeable(o, c, 'higher'); const notes = [];
    const sr = slabRate(c.weight_slabs, cw.kg, c.rate_per_kg); let base = mul(sr.rate || 0, cw.kg);
    if (gt0(c.min_charge) && base < dec(c.min_charge)) { base = dec(c.min_charge); notes.push('Minimum charge applied.'); }
    const b = overrideBase(ov, base, cw.kg, 0, 'LTL freight'); comps.push({ code: 'base_freight', label: b.label, amount: b.amount, basis: b.applied ? 'contract' : `${cw.kg} kg x ${sr.rate}`, weight_slab: sr.slab });
    push(comps, 'handling', 'Handling charges', dec(c.handling), 'fixed'); push(comps, 'consolidation', 'Consolidation charges', dec(c.consolidation), 'fixed'); addList(comps, c.surcharges, 'sur', 'Surcharge');
    push(comps, 'fuel_surcharge', `Fuel surcharge (${c.fuel_pct || 0}%)`, pctOf(b.amount, c.fuel_pct || 0), 'percent');
    return { comps, meta: { actual_weight_kg: cw.actual, volumetric_weight_kg: cw.volumetric, chargeable_weight_kg: cw.kg, chargeable_rule: cw.rule, volumetric_divisor: cw.divisor, volume_cbm: cbmOf(o) || null }, notes, review: [], approvals: [], contractUsed: b.applied };
  },
  international(o, t, ov) {
    const c = t.config; const comps = []; const cw = chargeable(o, c, 'higher'); const cbm = cbmOf(o); const notes = [];
    const wCharge = mul(c.rate_per_kg || 0, cw.kg); const vCharge = mul(c.rate_per_cbm || 0, cbm); let base = wCharge > vCharge ? wCharge : vCharge;
    if (gt0(c.min_charge) && base < dec(c.min_charge)) { base = dec(c.min_charge); notes.push('Minimum charge applied.'); }
    const b = overrideBase(ov, base, cw.kg, 0, 'Freight'); comps.push({ code: 'base_freight', label: b.label, amount: b.amount, basis: b.applied ? 'contract' : (wCharge >= vCharge ? 'weight' : 'volume') });
    push(comps, 'origin_handling', 'Origin handling', dec(c.origin_handling), 'fixed'); push(comps, 'dest_handling', 'Destination handling', dec(c.dest_handling), 'fixed'); push(comps, 'customs_service', 'Customs service charges', dec(c.customs), 'fixed');
    push(comps, 'fuel_surcharge', `Fuel surcharge (${c.fuel_pct || 0}%)`, pctOf(b.amount, c.fuel_pct || 0), 'percent'); push(comps, 'security', 'Security surcharge', dec(c.security), 'fixed'); push(comps, 'documentation', 'Documentation', dec(c.documentation), 'fixed'); push(comps, 'other', 'Other charges', dec(c.other), 'fixed');
    return { comps, meta: { actual_weight_kg: cw.actual, volumetric_weight_kg: cw.volumetric, chargeable_weight_kg: cw.kg, volume_cbm: cbm || null, transit_days: c.transit_days || null, corridor: c.corridor || null, direction: t.direction || null }, notes, review: [], approvals: [], contractUsed: b.applied };
  },
  air(o, t, ov) {
    const c = t.config; const comps = []; const cw = chargeable(o, { ...c, volumetric_divisor: c.volumetric_divisor || 6000 }, 'higher'); const notes = [];
    const sr = slabRate(c.weight_slabs, cw.kg, c.rate_per_kg); let base = mul(sr.rate || 0, cw.kg);
    if (gt0(c.min_charge) && base < dec(c.min_charge)) { base = dec(c.min_charge); notes.push('Minimum charge applied.'); }
    const b = overrideBase(ov, base, cw.kg, 0, 'Air freight'); comps.push({ code: 'base_freight', label: b.label, amount: b.amount, basis: b.applied ? 'contract' : `${cw.kg} kg x ${sr.rate}`, weight_slab: sr.slab });
    push(comps, 'fuel_surcharge', 'Fuel surcharge', gt0(c.fuel_per_kg) ? mul(c.fuel_per_kg, cw.kg) : pctOf(b.amount, c.fuel_pct || 0), gt0(c.fuel_per_kg) ? 'per kg' : 'percent');
    push(comps, 'security', 'Security surcharge', gt0(c.security_per_kg) ? mul(c.security_per_kg, cw.kg) : dec(c.security), gt0(c.security_per_kg) ? 'per kg' : 'fixed'); push(comps, 'handling', 'Handling', dec(c.handling), 'fixed'); push(comps, 'documentation', 'Documentation', dec(c.documentation), 'fixed'); push(comps, 'customs_service', 'Customs service', dec(c.customs), 'fixed');
    return { comps, meta: { actual_weight_kg: cw.actual, volumetric_weight_kg: cw.volumetric, chargeable_weight_kg: cw.kg, volumetric_divisor: cw.divisor, transit_days: c.transit_days || null, carrier: t.carrier || null }, notes, review: [], approvals: [], contractUsed: b.applied };
  },
  sea(o, t, ov) {
    const c = t.config; const comps = []; const notes = []; const meta = { sea_type: o.sea_type, transit_days: c.transit_days || null, carrier: t.carrier || null };
    let base; let qty = 1;
    if (o.sea_type === 'FCL') {
      qty = o.container_qty; const key = Object.keys(c.container_rates || {}).find((k) => eq(k, o.container_type));
      if (!key || !gt0(c.container_rates[key])) throw err(422, `No ${o.container_type} rate is configured on tariff ${t.tariff_no}.`, { container_type: [`Container type ${o.container_type} is not offered on this route.`] }, 'CONTAINER_NOT_OFFERED');
      base = mul(c.container_rates[key], qty); meta.container_type = key; meta.container_qty = qty;
    } else {
      const cbm = cbmOf(o); const tonnes = (o.actual_weight || 0) / 1000; const byCbm = mul(c.lcl_rate_per_cbm || 0, cbm); const byT = mul(c.lcl_rate_per_tonne || 0, tonnes); base = byCbm > byT ? byCbm : byT;
      if (gt0(c.lcl_min_charge) && base < dec(c.lcl_min_charge)) { base = dec(c.lcl_min_charge); notes.push('Minimum LCL charge applied.'); } meta.volume_cbm = cbm || null; meta.weight_kg = o.actual_weight;
    }
    const b = overrideBase(ov, base, o.actual_weight || 0, 0, 'Ocean freight'); comps.push({ code: 'base_freight', label: b.label, amount: b.amount, basis: b.applied ? 'contract' : o.sea_type });
    const per = o.sea_type === 'FCL' ? qty : 1;
    push(comps, 'port_handling', 'Port handling', mul(c.port_handling || 0, per), o.sea_type === 'FCL' ? 'per container' : 'fixed'); push(comps, 'thc', 'Terminal handling (THC)', mul(c.thc || 0, per), o.sea_type === 'FCL' ? 'per container' : 'fixed');
    push(comps, 'documentation', 'Documentation', dec(c.documentation), 'fixed'); push(comps, 'bas', `Bunker adjustment (${c.bas_pct || 0}%)`, pctOf(b.amount, c.bas_pct || 0), 'percent');
    push(comps, 'security', 'Security charges', mul(c.security || 0, per), 'fixed'); push(comps, 'customs_service', 'Customs service', dec(c.customs), 'fixed');
    return { comps, meta, notes, review: [], approvals: [], contractUsed: b.applied };
  },
  specialized(o, t, ov) {
    const c = t.config; const comps = []; const review = []; const approvals = []; const notes = []; const km = o.distance_km ?? Number(c.distance_km || 0); const wt = o.actual_weight;
    if (o.hazardous && !c.hazardous_authorized) throw err(422, 'Hazardous cargo is not authorized under this tariff. Obtain compliance authorization first.', { hazardous: ['Hazardous cargo not authorized.'] }, 'HAZARDOUS_NOT_AUTHORIZED');
    if (o.hazardous) { review.push('Hazardous cargo requires compliance approval.'); approvals.push('Hazardous materials authorization'); }
    if (o.vehicle_type && t.vehicle_type && !eq(o.vehicle_type, t.vehicle_type)) throw err(422, `Required vehicle is ${t.vehicle_type}; ${o.vehicle_type} is not compatible with this cargo tariff.`, { vehicle_type: [`Use ${t.vehicle_type}.`] }, 'VEHICLE_INCOMPATIBLE');
    const lim = (k, v, label) => { if (Number(c[k]) > 0 && v > Number(c[k])) review.push(`${label} ${v} exceeds the standard limit ${c[k]}; exceptional transport needs manual review.`); };
    lim('max_weight_kg', wt, 'Weight (kg)'); lim('max_length_cm', o.length_cm || 0, 'Length (cm)'); lim('max_width_cm', o.width_cm || 0, 'Width (cm)'); lim('max_height_cm', o.height_cm || 0, 'Height (cm)');
    if (Number(c.vehicle_capacity_kg) > 0 && wt > Number(c.vehicle_capacity_kg)) throw err(422, `Cargo weight ${wt} kg exceeds the required ${t.vehicle_type || 'vehicle'} capacity of ${c.vehicle_capacity_kg} kg.`, { actual_weight: ['Exceeds vehicle capacity.'] }, 'CAPACITY_EXCEEDED');
    const base = dec(c.base_rate) + mul(c.rate_per_km || 0, km); const b = overrideBase(ov, base, wt, km, 'Transportation');
    comps.push({ code: 'base_freight', label: b.label, amount: b.amount, basis: b.applied ? 'contract' : 'base + distance' });
    for (const [k, label, appr] of [['route_survey', 'Route survey', 'Route survey'], ['permit', 'Permit charges', 'Transport permit'], ['escort', 'Escort charges', 'Escort arrangement'], ['equipment', 'Special equipment', null], ['handling', 'Special handling', null], ['loading_equipment', 'Loading equipment', null], ['unloading_equipment', 'Unloading equipment', null]]) { if (gt0(c[k])) { comps.push({ code: k, label, amount: dec(c[k]), basis: 'fixed' }); if (appr) approvals.push(appr); } }
    push(comps, 'fuel_surcharge', `Fuel surcharge (${c.fuel_pct || 0}%)`, pctOf(b.amount, c.fuel_pct || 0), 'percent'); addList(comps, c.additional, 'extra', 'Additional charge');
    if (c.always_review) review.push('This cargo category always requires manual pricing review.');
    return { comps, meta: { chargeable_weight_kg: wt, distance_km: km, required_vehicle: t.vehicle_type || null, required_trailer: c.trailer_type || null, dimensions_cm: [o.length_cm, o.width_cm, o.height_cm] }, notes, review, approvals, contractUsed: b.applied };
  },
};

// ───────────── main entry
async function calculate(raw, opt = {}) {
  await require('./Pricing').housekeeping(false).catch(() => {});
  const o = normalize(raw); validate(o); const date = o.pickup_date; const notes = [];
  const tariff = await resolveTariff(o, date);
  const R = await rates(); const tcur = tariff.currency || 'XAF'; const out_cur = o.currency || tcur;
  if (!R[tcur]) throw err(422, `Tariff currency ${tcur} has no exchange rate configured.`, { currency: [`Unsupported currency ${tcur}.`] });
  if (!R[out_cur]) throw err(422, `Currency ${out_cur} is not supported.`, { currency: [`Unsupported currency ${out_cur}.`] });
  const dp = dpOf(out_cur);
  const cr = await resolveContract(o, tariff, date, notes);
  let ov = null; if (cr && cr.rate) ov = { ...cr.rate, special_rate: toNum(convert(dec(cr.rate.special_rate), cr.rate.currency || tcur, tcur, R), 6) };
  const r = CALC[o.kind](o, tariff, ov); notes.push(...r.notes);
  const fx = (a) => convert(a, tcur, out_cur, R); const rd = (a) => divRound(a, 10n ** BigInt(6 - dp)) * 10n ** BigInt(6 - dp);
  const components = r.comps.map((x) => ({ code: x.code, label: x.label, basis: x.basis, amount: toNum(fx(x.amount), dp), ...(x.weight_slab ? { weight_slab: x.weight_slab } : {}) }));
  let subtotal = 0n; for (const x of components) subtotal += fromNum(x.amount, dp);
  // discount: at most one, never stacked on a contract special rate unless the contract allows it
  const discounts = []; let discountDec = 0n;
  if (cr && cr.contract) {
    const c = cr.contract; const type = c.discount_type || ''; const pct = Number(c.discount_pct || 0); const fixed = Number(c.fixed_discount || 0);
    let ok = pct > 0 || fixed > 0;
    if (ok && r.contractUsed && !c.stack_discount) { ok = false; notes.push('Contract special rate applied; the contract discount is not stacked on top.'); }
    if (ok && /volume/i.test(type) && Number(c.min_monthly_volume) > 0) {
      const m = date.slice(0, 7); const cnt = await one("SELECT COUNT(*) n FROM bookings WHERE customer_id=:c AND deleted_at IS NULL AND status NOT IN ('Cancelled','Rejected') AND pickup_date >= :a AND pickup_date <= :b", { c: o.customer_id, a: `${m}-01`, b: `${m}-31` });
      if (Number(cnt.n) < Number(c.min_monthly_volume)) { ok = false; notes.push(`Volume discount needs ${c.min_monthly_volume} bookings this month (${cnt.n} so far).`); }
    }
    if (ok) {
      const useFixed = /fixed/i.test(type) || (pct <= 0 && fixed > 0);
      let amt = useFixed ? fx(convert(dec(fixed), c.currency || tcur, tcur, R)) : pctOf(subtotal, pct); amt = rd(amt); if (amt > subtotal) amt = subtotal;
      if (amt > 0n) { discountDec = amt; discounts.push({ code: 'contract_discount', label: `${type || 'Contract discount'}${useFixed ? '' : ` (${pct}%)`} - ${c.contract_no}`, amount: -toNum(amt, dp) }); }
    }
  }
  const net = subtotal - discountDec; let taxRate = Number(tariff.tax_pct || 0); let masterFixed = 0;
  if (!(taxRate > 0)) { try { const mt = await require('./MasterItems').taxFor({ country: tariff.origin_country || 'CM', service: tariff.service_type, mode: tariff.mode, date: (typeof date === 'string' && date) || undefined }); if (mt) { taxRate = mt.rate; masterFixed = mt.fixed || 0; } } catch (e) { /* keep tariff tax */ } }   // Master Data tax rule when the tariff carries no tax of its own
  const taxDec = masterFixed > 0 ? rd(fromNum(masterFixed, dp)) : rd(pctOf(net, taxRate));
  const taxes = masterFixed > 0 ? [{ code: 'tax', label: 'Tax (fixed)', rate: 0, amount: toNum(taxDec, dp) }] : taxRate > 0 ? [{ code: 'tax', label: `VAT (${taxRate}%)`, rate: taxRate, amount: toNum(taxDec, dp) }] : [];
  const total = net + taxDec;
  const created = new Date(); const ref = `PC-${created.toISOString().slice(2, 10).replace(/-/g, '')}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  const until = [day(tariff.effective_until), cr && cr.contract ? day(cr.contract.end_date) : null].filter(Boolean).sort()[0] || null;
  const result = {
    reference: ref, calculated_at: created.toISOString(), kind: o.kind, scope: ['domestic', 'ftl', 'ltl', 'specialized'].includes(o.kind) ? 'Domestic' : 'International', currency: out_cur,
    tariff: { id: tariff.id, tariff_no: tariff.tariff_no, version: tariff.version, name: tariff.name, currency: tcur }, contract: cr && cr.contract ? { id: cr.contract.id, contract_no: cr.contract.contract_no, version: cr.contract.version, special_rate_applied: !!r.contractUsed } : null,
    exchange_rate: tcur === out_cur ? null : { from: tcur, to: out_cur, rate: toNum(divRound(R[tcur] * SC, R[out_cur]), 6) },
    inputs: r.meta, base_amount: (components.find((x) => x.code === 'base_freight') || {}).amount || 0, components, charges_total: toNum(subtotal, dp), discounts, discount_total: -toNum(discountDec, dp) * -1,
    subtotal: toNum(net, dp), taxes, tax_total: toNum(taxDec, dp), total: toNum(total, dp), notes,
    validity: { priced_for: date, tariff_effective_until: day(tariff.effective_until), contract_end: cr && cr.contract ? day(cr.contract.end_date) : null, valid_until: until, recommended_quote_validity_days: 14 },
    manual_review: { required: r.review.length > 0, reasons: r.review }, approvals_required: [...new Set(r.approvals)],
  };
  result.discount_total = toNum(discountDec, dp);
  if (opt.persist !== false) {
    await sequelize.query('INSERT INTO pricing_calculations (reference, kind, customer_id, tariff_id, tariff_version, contract_id, currency, subtotal, discount_total, tax_total, total, input, breakdown, calculated_by, source, created_at) VALUES (:r,:k,:c,:t,:tv,:ct,:cu,:s,:d,:x,:tt,:i,:b,:u,:src,:at)',
      { replacements: { r: ref, k: o.kind, c: o.customer_id, t: tariff.id, tv: tariff.version, ct: cr && cr.contract ? cr.contract.id : null, cu: out_cur, s: toNum(subtotal, dp), d: toNum(discountDec, dp), x: toNum(taxDec, dp), tt: toNum(total, dp), i: JSON.stringify(o), b: JSON.stringify(result), u: opt.user ? opt.user.id : null, src: opt.source || 'admin', at: created } });
    result.calculation_id = (await one('SELECT id FROM pricing_calculations WHERE reference=:r', { r: ref })).id;
  }
  return result;
}

/** Customer-safe projection: no internal tariff ids/rates, no other customers' contract detail. */
function publicView(r) {
  return { reference: r.reference, kind: r.kind, currency: r.currency, chargeable_weight_kg: (r.inputs || {}).chargeable_weight_kg ?? null, transit_days: (r.inputs || {}).transit_days ?? null,
    items: r.components.map((c) => ({ code: c.code, label: c.label, amount: c.amount })), discounts: r.discounts.map((d) => ({ label: d.label.split(' - ')[0], amount: d.amount })), taxes: r.taxes.map((t) => ({ label: t.label, amount: t.amount })),
    total: r.total, valid_until: r.validity.valid_until, requires_manual_review: r.manual_review.required, calculated_at: r.calculated_at, estimate: true };
}

/** Compare alternatives (e.g. FTL vs LTL) for the same cargo; failures are reported per option, never hidden. */
async function compare(raw, kinds, opt = {}) {
  const list = (kinds && kinds.length ? kinds : ['ftl', 'ltl']).map((k) => KIND_ALIAS[str(k).toLowerCase()] || str(k).toLowerCase()); const options = [];
  for (const k of list) { try { const r = await calculate({ ...raw, kind: k }, { ...opt, persist: opt.persist !== false }); options.push({ kind: k, ok: true, total: r.total, currency: r.currency, tariff_no: r.tariff.tariff_no, chargeable_weight_kg: (r.inputs || {}).chargeable_weight_kg, reference: r.reference, calculation: r }); } catch (e) { options.push({ kind: k, ok: false, error: e.message, code: e.code || null, errors: e.errors || {} }); } }
  const okOnes = options.filter((x) => x.ok); const cur = new Set(okOnes.map((x) => x.currency)); const best = cur.size === 1 && okOnes.length ? okOnes.reduce((a, b) => (b.total < a.total ? b : a)) : null;
  return { options, cheapest: best ? best.kind : null, comparable: cur.size <= 1 };
}

module.exports = { calculate, compare, publicView, resolveTariff, normalize, KINDS, dec, toNum, dpOf, rates, convert, err, parse, day, today, str, q, one };
