'use strict';
/**
 * Road-freight pricing engine (booking time). Server-side only; every number comes from the rp_* tables (Admin editable).
 * Order: chargeable weight > vehicle class > freight > fuel > toll > levies > facilities > surcharges > insurance > discount > tax > rounding.
 * Never throws for a missing rate: it returns { price_on_request: true, reason } so the booking can go to manual / quotation pricing.
 * Money is returned as decimal strings with a currency. Calculation uses BigInt decimals (no floating point on money).
 */
const { sequelize } = require('../models');
const PE = require('./PricingEngine');

const { dec, toNum, dpOf } = PE; const SC = 1000000n;
const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const str = (v) => (v == null ? '' : String(v).trim());
const eq = (a, b) => str(a).toLowerCase() === str(b).toLowerCase();
const num = (v, d = null) => { const n = Number(v); return v === '' || v == null || !Number.isFinite(n) ? d : n; };
const parse = (v, d) => { if (v && typeof v === 'object') return v; try { return v ? JSON.parse(v) : d; } catch (e) { return d; } };
const divRound = (n, d) => { const neg = (n < 0n) !== (d < 0n); const x = n < 0n ? -n : n; const y = d < 0n ? -d : d; const r = (x * 2n + y) / (2n * y); return neg ? -r : r; };
const mul = (a, b) => divRound(dec(a) * dec(b), SC);
const pct = (a, p) => divRound(dec(a) * dec(p), 100n * SC);
const live = (r, date) => (!r.status || r.status === 'Active') && String(r.effective_from || '0000').slice(0, 10) <= date && (!r.effective_to || String(r.effective_to).slice(0, 10) >= date);

const rad = (d) => (d * Math.PI) / 180;
function haversineKm(a, b) { const R = 6371; const dLat = rad(b.lat - a.lat); const dLng = rad(b.lng - a.lng); const x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(x)); }

function point(p) { const x = p && typeof p === 'object' ? p : {}; return { address: str(x.address), city: str(x.city), state: str(x.state), country: str(x.country), lat: num(x.lat ?? x.latitude), lng: num(x.lng ?? x.longitude) }; }

async function settings(country) { const m = {}; for (const r of await q('SELECT key, value FROM rp_settings WHERE country=:c', { c: country })) m[r.key] = r.value; return m; }
const sNum = (s, k, d) => num(s[k], d);

/** Normalised inputs (accepts pickup/delivery objects or flat origin_* / dest_* fields). */
const COUNTRY_CODES = { IN: 'India', CM: 'Cameroon', TD: 'Chad', GA: 'Gabon', CF: 'Central African Republic' };
/** Accept a country name in any letter case or an ISO code (IN / in) and return the name the rp_* tables use. */
function countryName(v) { const s = str(v); if (!s) return ''; const up = s.toUpperCase(); if (COUNTRY_CODES[up]) return COUNTRY_CODES[up]; return Object.values(COUNTRY_CODES).find((n) => n.toLowerCase() === s.toLowerCase()) || s; }
function normalize(raw) {
  const x = raw || {}; const p = point(x.pickup || { city: x.origin_city || x.origin, state: x.origin_state, country: x.origin_country, lat: x.pickup_lat, lng: x.pickup_lng, address: x.pickup_address });
  const d = point(x.delivery || { city: x.dest_city || x.destination, state: x.dest_state, country: x.dest_country || x.destination_country, lat: x.delivery_lat, lng: x.delivery_lng, address: x.delivery_address });
  const m = (cm, mm) => (num(cm, 0) || (num(mm, 0) * 100));
  const L = m(x.length_cm, x.length_m); const W = m(x.width_cm, x.width_m); const H = m(x.height_cm, x.height_m);
  const CC = { IN: 'India', CM: 'Cameroon', TD: 'Chad', GA: 'Gabon', CF: 'Central African Republic' }; const cc = (o) => CC[String(o.country_code || '').toUpperCase()] || '';
  p.country = p.country || cc(x.pickup || {}); d.country = d.country || cc(x.delivery || {});
  const slot = str(x.pickup_slot); const pa = x.pickup_at || null; const dateOnly = (v) => v && !/[T ]\d{1,2}:\d{2}/.test(String(v));
  return {
    pickup: p, delivery: d, pickup_slot: slot, country: countryName(x.country || p.country || d.country) || 'India', weight_kg: num(x.weight_kg ?? x.actual_weight, 0), volume_m3: num(x.volume_m3 ?? x.volume_cbm, 0), length_cm: L, width_cm: W, height_cm: H,
    packages: Math.max(1, parseInt(x.packages ?? x.pieces, 10) || 1), cargo_category: str(x.cargo_category || x.cargo_type) || 'General', declared_value: num(x.declared_value, 0), load_type: str(x.load_type).toLowerCase() === 'ltl' ? 'ltl' : 'ftl',
    facilities: (Array.isArray(x.facilities) ? x.facilities : (typeof x.facilities === 'string' ? x.facilities.split(',') : (Array.isArray(x.services) ? x.services : (typeof x.services === 'string' ? x.services.split(',') : [])))).map((f) => str(f && f.code ? f.code : f)).filter(Boolean), pickup_at: pa || x.pickup_date || null, time_known: !!slot || (!!pa && !dateOnly(pa)), express: x.express === true || x.express === 'true' || x.express === 1,
    extra_drops: Math.max(0, parseInt(x.extra_drops, 10) || 0), return_trip: x.return_trip === true || x.return_trip === 'true', distance_km: num(x.distance_km), customer_id: x.customer_id ? Number(x.customer_id) : null,
  };
}

const ALIAS = { escort: 'security_escort', packaging: 'packing', tracking_plus: 'gps_tracking' };   // one list of codes for the app's services and the engine's facilities
const POR = (reason, extra = {}) => ({ price_on_request: true, is_firm: false, reason, lines: [], taxes: [], total: null, currency: extra.currency || null, valid_until: null, ...extra });

async function estimate(raw, opt = {}) {
  const o = normalize(raw); const used = {}; // rule versions used
  const date = (o.pickup_at ? new Date(o.pickup_at) : new Date()); const day = (Number.isNaN(date.getTime()) ? new Date() : date).toISOString().slice(0, 10);
  const S = await settings(o.country);
  const currency = S.currency;
  if (!currency) return finish(o, POR(`Pricing is not set up for ${o.country}.`), opt);
  const dp = dpOf(currency); const out = (a) => toNum(a, dp).toFixed(dp);
  const miss = [];
  if (!(o.weight_kg > 0)) miss.push('weight'); if (!o.pickup.city && o.pickup.lat == null) miss.push('pickup'); if (!o.delivery.city && o.delivery.lat == null) miss.push('delivery');
  if (miss.length) return finish(o, POR(`Missing data to price this booking: ${miss.join(', ')}.`, { currency, missing: miss }), opt);

  // ── 1. chargeable weight
  const density = sNum(S, 'density_factor', 5000); const volKg = o.length_cm && o.width_cm && o.height_cm ? (o.length_cm * o.width_cm * o.height_cm * o.packages) / density : (o.volume_m3 > 0 ? (o.volume_m3 * 1000000) / density : 0);
  const chargeable = Math.round(Math.max(o.weight_kg, volKg) * 100) / 100; const volume = o.volume_m3 > 0 ? o.volume_m3 : (o.length_cm && o.width_cm && o.height_cm ? (o.length_cm * o.width_cm * o.height_cm * o.packages) / 1e6 : 0);
  const longest = Math.max(o.length_cm, o.width_cm, o.height_cm) / 100;

  // ── route: lane (Admin distance + states) else straight line x road factor
  const lanes = await q('SELECT * FROM rp_lanes WHERE country=:c AND active=:a', { c: o.country, a: true });
  const lane = lanes.find((l) => eq(l.from_city, o.pickup.city) && eq(l.to_city, o.delivery.city));
  let km = o.distance_km; let states = []; let routeSource = 'client';
  if (lane) { km = Number(lane.distance_km); states = parse(lane.states_crossed, []); routeSource = 'lane'; }
  else if (!(km > 0) && o.pickup.lat != null && o.delivery.lat != null) {
    // the real road distance (the same one the route screens show) before a straight line x factor, which can be 20% longer than the road (180 km vs 152 km)
    let rk = null; try { rk = await Promise.race([require('./Maps').routeKm(o.pickup.lat, o.pickup.lng, o.delivery.lat, o.delivery.lng), new Promise((r) => setTimeout(() => r(null), 2500))]); } catch (e) { rk = null; }
    if (rk > 0) { km = rk; routeSource = 'route'; } else { km = Math.round(haversineKm(o.pickup, o.delivery) * sNum(S, 'road_factor', 1.3)); routeSource = 'estimated'; }
  }
  if (!states.length) states = [...new Set([o.pickup.state, o.delivery.state].filter(Boolean))];
  const route = { distance_km: km || null, states_crossed: states, source: routeSource };
  if (!(km > 0)) return finish(o, POR('The road distance for this lane is not available yet.', { currency, route, chargeable_weight_kg: chargeable }), opt);

  // ── 2. vehicle class (smallest that fits; several vehicles if the biggest is not enough)
  const classes = (await q('SELECT * FROM rp_vehicle_classes WHERE country=:c AND active=:a ORDER BY capacity_kg', { c: o.country, a: true })).filter((c) => !c.local_only || Number(c.local_only) === 0);
  if (!classes.length) return finish(o, POR('No vehicle classes are configured.', { currency, route }), opt);
  const fits = (c) => o.weight_kg <= Number(c.capacity_kg) && (!volume || volume <= Number(c.capacity_m3)) && (!longest || longest <= Number(c.max_length_m));
  let vc = classes.find(fits); let qty = 1;
  if (!vc) {
    vc = classes[classes.length - 1]; if (longest > Number(vc.max_length_m)) return finish(o, POR(`The longest cargo side (${longest.toFixed(1)} m) is longer than our biggest vehicle.`, { currency, route }), opt);
    qty = Math.max(Math.ceil(o.weight_kg / Number(vc.capacity_kg)), volume ? Math.ceil(volume / Number(vc.capacity_m3)) : 1);
    if (qty > sNum(S, 'max_vehicles', 3)) return finish(o, POR('The cargo is too big for our vehicles; a quotation is needed.', { currency, route }), opt);
  }
  const vehicle = { code: vc.code, name: vc.name, quantity: qty, toll_class: vc.toll_class };

  // ── 3. freight
  const rateRows = (await q('SELECT * FROM rp_rates WHERE country=:c', { c: o.country })).filter((r) => live(r, day));
  const inBand = (r) => km >= Number(r.band_from_km) && (r.band_to_km == null || km <= Number(r.band_to_km));
  const spec = (r) => (r.from_place && eq(r.from_place, o.pickup.city) ? 2 : 0) + (r.to_place && eq(r.to_place, o.delivery.city) ? 2 : 0) + (r.from_place && !eq(r.from_place, o.pickup.city) ? -9 : 0) + (r.to_place && !eq(r.to_place, o.delivery.city) ? -9 : 0);
  const pick = (list) => list.filter((r) => spec(r) >= 0 && inBand(r)).sort((a, b) => spec(b) - spec(a) || (b.version || 0) - (a.version || 0))[0];
  const RD = 10n ** BigInt(6 - dp); const rd = (a) => divRound(a, RD) * RD;   // every amount is rounded to the currency's decimals the moment it is made, so the lines shown add up exactly
  const lines = []; const add = (code, label, amount, rule, note) => { amount = rd(amount); if (amount !== 0n) lines.push({ code, label, amount, rule, ...(note ? { note } : {}) }); };
  let freight; let freightNote;
  // Contract rate (item 168): an active contract for this customer, in this currency, replaces the rate-card rate. Order: contract rate, then contract discount.
  let contract = null; let contractRate = null; let contractNote = null;
  if (o.customer_id) {
    contract = (await q("SELECT id, contract_no, discount_pct, fixed_discount, currency FROM pricing_contracts WHERE customer_id=:c AND status='Active' AND deleted_at IS NULL AND start_date <= :d AND end_date >= :d ORDER BY id DESC", { c: o.customer_id, d: day }).catch(() => []))[0] || null;
    if (contract && contract.currency && contract.currency !== currency) { contractNote = `Contract ${contract.contract_no} is in ${contract.currency}: only its percentage discount applies to this ${currency} booking.`; contract = { ...contract, fixed_discount: 0 }; if (!(Number(contract.discount_pct) > 0)) contract = null; }   // a percentage is currency-free; a fixed amount is not
    if (contract && !contractNote && o.load_type !== 'ltl') {
      const cr = (await q("SELECT * FROM pricing_contract_rates WHERE contract_id=:i AND status='Active'", { i: contract.id }).catch(() => []))
        .filter((r) => (!r.origin_city || eq(r.origin_city, o.pickup.city)) && (!r.dest_city || eq(r.dest_city, o.delivery.city)) && (!r.vehicle_type || eq(r.vehicle_type, vc.name) || eq(r.vehicle_type, vc.code)) && Number(r.special_rate) > 0)
        .sort((a, b) => ((b.origin_city ? 1 : 0) + (b.dest_city ? 1 : 0) + (b.vehicle_type ? 1 : 0)) - ((a.origin_city ? 1 : 0) + (a.dest_city ? 1 : 0) + (a.vehicle_type ? 1 : 0)));
      contractRate = cr[0] || null;
    }
  }
  if (contractRate && o.load_type !== 'ltl') {
    freight = contractRate.rate_type === 'per_km' ? rd(mul(contractRate.special_rate, km)) : dec(contractRate.special_rate); const min = dec(vc.min_charge || 0); if (freight < min) { freight = min; freightNote = 'Minimum charge for this vehicle class applied.'; }
    freight = freight * BigInt(qty); add('freight', `Freight (${km} km${qty > 1 ? `, ${qty} vehicles` : ''}) - contract rate`, freight, `contract_rate#${contractRate.id} (${contract.contract_no})`, freightNote || 'Contract rate replaces the rate card.'); used.contract_rate = contractRate.id;
  } else if (o.load_type === 'ltl') {
    const r = pick(rateRows.filter((x) => x.basis === 'per_kg')); if (!r) return finish(o, POR('No part-load rate is set for this distance.', { currency, route, vehicle }), opt);
    freight = rd(mul(r.rate, chargeable)); const min = dec(r.min_charge || 0); if (freight < min) { freight = min; freightNote = 'Minimum part-load charge applied.'; } used.rate = r.id; add('freight', `Part-load freight (${chargeable} kg)`, freight, `rate_card#${r.id} v${r.version}`, freightNote);
  } else {
    const r = pick(rateRows.filter((x) => x.basis === 'per_km' && x.vehicle_class === vc.code)); if (!r) return finish(o, POR(`No rate is set for ${vc.name} on this distance.`, { currency, route, vehicle }), opt);
    freight = rd(mul(r.rate, km)); const min = dec(vc.min_charge || 0); if (freight < min) { freight = min; freightNote = 'Minimum charge for this vehicle class applied.'; }
    freight = freight * BigInt(qty); used.rate = r.id; add('freight', `Freight (${km} km${qty > 1 ? `, ${qty} vehicles` : ''})`, freight, `rate_card#${r.id} v${r.version}`, freightNote);
  }
  // one-way return-empty factor (included in freight, shown as a note)
  const sur = (await q('SELECT * FROM rp_surcharges WHERE country=:c AND active=:a', { c: o.country, a: true })); const S1 = (code) => sur.find((s) => s.code === code);
  if (lane && lane.one_way_return_empty && S1('return_empty')) { const a = rd(pct(freight, S1('return_empty').value)); freight += a; lines[0].amount = freight; lines[0].note = `Includes ${S1('return_empty').value}% return-empty factor.`; }

  // ── 4. fuel adjustment (distance / mileage x (today's diesel - base diesel))
  const fuelRows = await q('SELECT * FROM rp_fuel_prices WHERE country=:c AND effective_from <= :d ORDER BY effective_from DESC, id DESC', { c: o.country, d: day });
  const fuelOf = (st) => fuelRows.find((f) => eq(f.state, st)); const fp = fuelOf(o.pickup.state) || fuelRows[0]; const baseDiesel = sNum(S, 'diesel_base', null);
  if (fp && baseDiesel != null && Number(vc.mileage_kmpl) > 0) {
    let diff = dec(fp.diesel_price) - dec(baseDiesel); if (diff < 0n && sNum(S, 'fuel_clamp_zero', 1)) diff = 0n;
    const litres = dec((km / Number(vc.mileage_kmpl)).toFixed(4)) * BigInt(qty); const a = divRound(litres * diff, SC); add('fuel', 'Fuel adjustment', a, `diesel ${fp.diesel_price}/L (${fp.state}, from ${String(fp.effective_from).slice(0, 10)}) vs base ${baseDiesel}/L`, `${km} km / ${vc.mileage_kmpl} km per L = ${(km / Number(vc.mileage_kmpl)).toFixed(1)} L x ${(Number(fp.diesel_price) - baseDiesel).toFixed(2)} per L`);
  }

  // ── 5. toll
  const tollRows = (await q('SELECT * FROM rp_tolls WHERE country=:c AND toll_class=:t', { c: o.country, t: vc.toll_class })).filter((r) => live(r, day));
  const laneToll = tollRows.find((r) => r.amount != null && r.from_state && eq(r.from_state, o.pickup.state) && eq(r.to_state, o.delivery.state)); const kmToll = tollRows.find((r) => r.per_km != null && !r.from_state);
  const tr = laneToll || kmToll; let tollEstimate = false;
  if (tr) { let a = laneToll ? dec(laneToll.amount) : mul(kmToll.per_km, km); a *= BigInt(qty); if (o.return_trip) a *= 2n; tollEstimate = !!tr.is_estimate; add('toll', `Toll (${vc.toll_class})${o.return_trip ? ' incl. return' : ''}`, a, `toll#${tr.id} v${tr.version}`, tollEstimate ? 'Estimate; actual toll may differ.' : null); }

  // ── 6. levies per state crossed
  const levies = (await q('SELECT * FROM rp_levies WHERE country=:c', { c: o.country })).filter((r) => live(r, day) && (!r.vehicle_class || r.vehicle_class === vc.code));
  const entered = states.filter((s) => !eq(s, o.pickup.state));
  for (const l of levies) {
    if (l.basis === 'per_trip' && !l.state) add(`levy_${l.charge_type}`, l.name, dec(l.amount) * BigInt(qty), `levy#${l.id} v${l.version}`);
    else if (l.state && entered.some((s) => eq(s, l.state))) add(`levy_${l.charge_type}_${str(l.state).toLowerCase().replace(/\W+/g, '_')}`, l.name, dec(l.amount) * BigInt(qty), `levy#${l.id} v${l.version}`);
  }

  // ── 7. facilities (a requested facility with no price makes the booking price-on-request rather than silently free)
  const catalog = await q('SELECT * FROM rp_facilities WHERE country=:c AND active=:a', { c: o.country, a: true }); const unavailable = []; const wantInsurance = o.facilities.some((f) => eq(f, 'insurance'));
  for (const raw of o.facilities) {
    if (eq(raw, 'insurance')) continue; const code = ALIAS[raw] || raw;
    const f = catalog.find((x) => eq(x.code, code)); if (!f) { unavailable.push({ code: raw, reason: 'This service is not offered for this booking.' }); continue; }
    if (f.vehicle_classes && parse(f.vehicle_classes, []).length && !parse(f.vehicle_classes, []).includes(vc.code)) { unavailable.push({ code: raw, reason: `Not available with ${vc.name}.` }); continue; }
    const a = f.basis === 'per_km' ? mul(f.amount, km) : f.basis === 'per_kg' ? mul(f.amount, chargeable) : f.basis === 'pct_freight' ? pct(freight, f.amount) : f.basis === 'per_hour' ? dec(f.amount) : dec(f.amount);
    add(`facility_${f.code}`, f.name, a, `facility#${f.id}`, f.basis === 'pct_freight' ? `${Number(f.amount)}% of freight` : f.basis === 'per_km' ? `${Number(f.amount)} per km` : null);
  }

  // ── 8. surcharges
  const sm = /^(\d{1,2}):?(\d{2})?\s*[-–to]+\s*(\d{1,2})/i.exec(o.pickup_slot); let hr = null; let hrEnd = null;
  if (sm) { hr = Number(sm[1]); hrEnd = Number(sm[3]); } else if (o.time_known && o.pickup_at && !Number.isNaN(new Date(o.pickup_at).getTime())) { hr = new Date(o.pickup_at).getHours(); hrEnd = hr; }   // a date alone is NOT a time: no night surcharge
  const nf = sNum(S, 'night_from', 21); const nt = sNum(S, 'night_to', 6); const isNight = (h) => h >= nf || h < nt;
  if (hr != null && S1('night') && isNight(hr) && (hrEnd == null || isNight(Math.max(hr, hrEnd - 1) % 24))) add('surcharge_night', S1('night').name, pct(freight, S1('night').value), 'surcharge:night', `Pickup ${o.pickup_slot || hr + ':00'} is inside the night window ${nf}:00-${nt}:00.`);
  if (S1('holiday') && parse(S.holidays, []).includes(day)) add('surcharge_holiday', S1('holiday').name, pct(freight, S1('holiday').value), 'surcharge:holiday');
  if (o.express && S1('express')) add('surcharge_express', S1('express').name, pct(freight, S1('express').value), 'surcharge:express');
  if (lane && lane.remote && S1('remote')) add('surcharge_remote', S1('remote').name, pct(freight, S1('remote').value), 'surcharge:remote');
  if (o.extra_drops > 0 && S1('extra_drop')) add('surcharge_extra_drop', `${S1('extra_drop').name} x ${o.extra_drops}`, dec(S1('extra_drop').value) * BigInt(o.extra_drops), 'surcharge:extra_drop');

  // ── 9. insurance
  const ir = (await q('SELECT * FROM rp_insurance WHERE country=:c', { c: o.country })).filter((r) => live(r, day)); const cat = ir.find((r) => eq(r.cargo_category, o.cargo_category)) || ir.find((r) => eq(r.cargo_category, 'General'));
  const notes = []; if (contractNote) notes.push(contractNote); else if (o.customer_id && !contract) notes.push('No active contract for this customer.');
  if (!cat && wantInsurance) unavailable.push({ code: 'insurance', reason: 'No insurance rule for this cargo category.' });
  if (cat) {
    const compulsory = cat.compulsory === true || cat.compulsory === 1 || cat.compulsory === '1';   // insurance is charged only when the customer ticked it, or the category makes it compulsory
    if (!wantInsurance && !compulsory) { /* optional and not requested: no insurance line */ }
    else if (o.declared_value > 0) { let a = pct(o.declared_value, cat.rate_pct); const min = dec(cat.min_premium); if (a < min) a = min; add('insurance', `Cargo insurance (${cat.cargo_category})`, a, `insurance#${cat.id} v${cat.version}`); }
    else if (wantInsurance) unavailable.push({ code: 'insurance', reason: 'Enter the declared goods value to price insurance.' });
    else notes.push(`Insurance is compulsory for ${cat.cargo_category} cargo: enter the declared goods value.`);
  }

  // ── 10. discount (active customer contract percentage)
  let discount = 0n; let discountLabel = null; const taxableGross = lines.reduce((s, l) => s + l.amount, 0n);
  if (contract) {
    const c = contract; let d1 = 0n;
    if (Number(c.discount_pct) > 0) d1 += rd(pct(taxableGross, Math.min(100, Number(c.discount_pct))));
    if (Number(c.fixed_discount) > 0) d1 += dec(c.fixed_discount);
    if (d1 > 0n) { discount = d1 > taxableGross ? taxableGross : d1; discountLabel = `Contract ${c.contract_no} (${[Number(c.discount_pct) > 0 ? c.discount_pct + '%' : '', Number(c.fixed_discount) > 0 ? c.fixed_discount + ' fixed' : ''].filter(Boolean).join(' + ')})`; used.contract = c.id; }
  }
  const taxable = taxableGross - discount;

  // ── 12. Tax (CGST + SGST inside ASHIA's registered state, IGST between states)
  const rate = sNum(S, 'gst_rate', 0); const taxes = []; const supplyState = S.gst_place_of_supply === 'pickup' ? o.pickup.state : o.delivery.state; const intra = !!supplyState && eq(supplyState, S.ashia_state);
  let taxTotal = 0n;
  if (rate > 0 && !(sNum(S, 'gst_reverse_charge', 0))) {
    if (intra) { const half = rd(pct(taxable, rate / 2)); taxes.push({ code: 'cgst', label: `CGST (${rate / 2}%)`, rate: rate / 2, amount: half }, { code: 'sgst', label: `SGST (${rate / 2}%)`, rate: rate / 2, amount: half }); taxTotal = half * 2n; }
    else { taxTotal = rd(pct(taxable, rate)); taxes.push({ code: 'igst', label: `IGST (${rate}%)`, rate, amount: taxTotal }); }
  } else if (rate > 0) notes.push('Tax is payable by the recipient under reverse charge.');

  // ── 13. total + rounding
  let total = taxable + taxTotal; let rounding = 0n; const step = sNum(S, 'rounding', 1);
  if (step > 0) { const st = dec(step); const r = divRound(total, st) * st; rounding = r - total; total = r; }
  const validHours = sNum(S, 'valid_hours', 24); const validUntil = new Date(Date.now() + validHours * 3600000).toISOString();
  const result = {
    price_on_request: false, is_firm: !tollEstimate && routeSource !== 'estimated' && routeSource !== 'route', currency, route, chargeable_weight_kg: chargeable, vehicle, load_type: o.load_type,
    lines: lines.map((l) => ({ code: l.code, label: l.label, amount: out(l.amount), rule: l.rule, ...(l.note ? { note: l.note } : {}) })),
    subtotal: out(taxableGross), discount: out(discount), discount_label: discountLabel, taxable_amount: out(taxable), taxable_value: out(taxable), grand_total_before_rounding: out(taxable + taxTotal),
    taxes: taxes.map((t) => ({ code: t.code, label: t.label, rate: t.rate, amount: out(t.amount) })), tax_total: out(taxTotal), rounding: out(rounding), total: out(total), grand_total: out(total), valid_until: validUntil, distance_km: km, vehicle_class: vc.name, unavailable_services: unavailable, pickup_slot_used: o.pickup_slot || (o.time_known ? 'time of pickup_at' : null),
    tax: { sac: S.gst_sac || null, place_of_supply: supplyState || null, registered_state: S.ashia_state || null, type: rate > 0 ? (intra ? 'CGST+SGST' : 'IGST') : 'none' },
    gst: { sac: S.gst_sac || null, place_of_supply: supplyState || null, registered_state: S.ashia_state || null, type: rate > 0 ? (intra ? 'CGST+SGST' : 'IGST') : 'none' }, notes,
  };
  return finish(o, result, opt, used);
}

/** Save a snapshot (inputs, rule versions, outputs) so any price can be explained and replayed. */
async function finish(o, result, opt = {}, used = {}) {
  const ref = `RP-${new Date().toISOString().slice(2, 10).replace(/-/g, '')}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`; result.snapshot_id = ref;
  if (opt.persist === false) return result;
  const t = new Date();
  await sequelize.query('INSERT INTO road_price_snapshots (reference, customer_id, status, price_on_request, currency, total, valid_until, input, output, rule_versions, created_at, updated_at) VALUES (:r,:c,:s,:p,:cu,:t,:v,:i,:o,:u,:at,:at)',
    { replacements: { r: ref, c: o.customer_id, s: 'Estimate', p: !!result.price_on_request, cu: result.currency || null, t: result.total, v: result.valid_until ? new Date(result.valid_until) : null, i: JSON.stringify(o), o: JSON.stringify(result), u: JSON.stringify(used), at: t } });
  return result;
}

/** Build the pricing input from a SAVED draft so the app can never price numbers that differ from the draft. The draft wins on every field it holds; the body only adds what a draft cannot carry (state, express, load type, extra drops). */
function fromDraft(draft, body) {
  const d = (draft && draft.data) || {}; const r = d.route || {}; const c = d.cargo || {}; const s = d.schedule || {}; const b = body || {}; const pk = (c.packages || [])[0] || {}; const bp = b.pickup || {}; const bd = b.delivery || {};
  const side = (k, o) => ({ ...o, city: r[k === 'pickup' ? 'origin' : 'destination'] || o.city, address: r[`${k}_address`] || o.address, country: r[`${k}_country`] || o.country, lat: r[`${k}_lat`] ?? o.lat ?? o.latitude, lng: r[`${k}_lng`] ?? o.lng ?? o.longitude });
  const m = (v) => (Number(v) > 0 ? Number(v) * 100 : undefined);
  return { ...b, pickup: side('pickup', bp), delivery: side('delivery', bd), weight_kg: c.weight_kg ?? b.weight_kg, volume_m3: c.volume_m3 ?? b.volume_m3, packages: c.quantity ?? b.packages, cargo_category: c.category ?? b.cargo_category, declared_value: c.declared_value ?? b.declared_value,
    length_cm: m(pk.length_m) ?? b.length_cm, width_cm: m(pk.width_m) ?? b.width_cm, height_cm: m(pk.height_m) ?? b.height_cm, facilities: Array.isArray(d.addons) ? d.addons : (b.facilities || []), pickup_date: s.pickup_date || b.pickup_date, pickup_slot: s.pickup_slot || s.slot || s.time_slot || b.pickup_slot,
    load_type: b.load_type, draft_id: draft && draft.id };
}

/** Chargeable weight for the cargo step: the larger of the real and the volumetric weight (Admin density factor). */
async function chargeableWeight({ weight_kg, length_m, width_m, height_m, quantity, volume_m3, country }) {
  const S = await settings(str(country) || 'India'); const density = sNum(S, 'density_factor', 5000); const qty = Math.max(1, Number(quantity) || 1);
  const vol = Number(volume_m3) > 0 ? Number(volume_m3) : (Number(length_m) * Number(width_m) * Number(height_m) * qty) || 0;
  const volKg = vol > 0 ? (vol * 1000000) / density : 0; const real = Number(weight_kg) || 0;
  return { volumetric_weight_kg: Math.round(volKg * 100) / 100, chargeable_weight_kg: Math.round(Math.max(real, volKg) * 100) / 100, density_factor: density };
}

/** Customer-safe view: no rule ids, no margin / payout. */
const publicView = (r) => ({ ...r, lines: (r.lines || []).map(({ rule, ...l }) => l) });

const MSG = { PRICE_NOT_FOUND: 'This price was not found. Please get a new price.', PRICE_ALREADY_USED: 'This price was already used for another booking. Please get a new price.', PRICE_EXPIRED: 'This price has expired. Please get a new price.' };
/** Validate a snapshot for a customer without locking it. */
async function check(snapshotId, customerId) {
  const [s] = await q('SELECT * FROM road_price_snapshots WHERE reference=:r', { r: snapshotId });
  const fail = (error) => ({ error, message: MSG[error] });
  if (!s || (s.customer_id && customerId && Number(s.customer_id) !== Number(customerId))) return fail('PRICE_NOT_FOUND');
  if (s.status === 'Locked') return fail('PRICE_ALREADY_USED');
  if (s.valid_until && new Date(s.valid_until) < new Date()) return fail('PRICE_EXPIRED');
  return { snapshot: s };
}
/** Lock a snapshot onto a booking at submit time (same transaction as the booking when `tx` is given). */
async function lock(snapshotId, bookingId, customerId, tx) {
  if (!tx) { const c = await check(snapshotId, customerId); if (c.error) return c; }   // inside a transaction the caller has already run check() (no extra reads while the booking write is open)
  await sequelize.query("UPDATE road_price_snapshots SET status='Locked', booking_id=:b, updated_at=:t WHERE reference=:r AND status <> 'Locked'", { replacements: { b: bookingId, t: new Date(), r: snapshotId }, ...(tx ? { transaction: tx } : {}) });
  return { ok: true };
}

/** At submit: keep the country the customer priced with when the address row has none, and save every ticked service as its own line. */
async function saveBookingExtras(tx, bookingId, snap) {
  const inp = parse(snap.input, {}); const o = parse(snap.output, {}); const t = new Date();
  // The point and country the customer priced with fill whatever the address row lacks (never overwrite a value the booking already has).
  for (const [type, side] of [['Pickup', 'pickup'], ['Delivery', 'delivery']]) {
    const a = inp[side] || {}; const rep = { b: bookingId, t: type };
    if (a.country) await sequelize.query("UPDATE booking_addresses SET country=:c WHERE booking_id=:b AND type=:t AND (country IS NULL OR country='')", { transaction: tx, replacements: { ...rep, c: a.country } });
    if (a.state) await sequelize.query("UPDATE booking_addresses SET state=:c WHERE booking_id=:b AND type=:t AND (state IS NULL OR state='')", { transaction: tx, replacements: { ...rep, c: a.state } });
    if (a.lat != null && a.lng != null && Number.isFinite(Number(a.lat)) && Number.isFinite(Number(a.lng))) await sequelize.query("UPDATE booking_addresses SET latitude=:la, longitude=:lo, geo_source='device' WHERE booking_id=:b AND type=:t AND (latitude IS NULL OR longitude IS NULL)", { transaction: tx, replacements: { ...rep, la: Number(a.lat), lo: Number(a.lng) } });
  }
  await require('./LocalMoves').setMoveType(bookingId, tx);
  // The vehicle class ASHIA priced with is the booking's required vehicle (the customer does not choose one).
  const vc = o.vehicle; if (vc && vc.name) {
    const vt = `${vc.name}${vc.quantity > 1 ? ` x ${vc.quantity}` : ''}`.slice(0, 60); const lt = o.load_type === 'ltl' ? 'LTL' : 'FTL';
    const [ex] = await sequelize.query('SELECT id FROM booking_transport_requirements WHERE booking_id=:b', { transaction: tx, replacements: { b: bookingId }, type: 'SELECT' });
    if (ex) await sequelize.query("UPDATE booking_transport_requirements SET vehicle_type=COALESCE(vehicle_type, :v), transport_mode=COALESCE(transport_mode, 'Road'), load_type=COALESCE(load_type, :l), updated_at=:t WHERE booking_id=:b", { transaction: tx, replacements: { v: vt, l: lt, t, b: bookingId } });
    else await sequelize.query("INSERT INTO booking_transport_requirements (booking_id, transport_mode, vehicle_type, load_type, created_at, updated_at) VALUES (:b,'Road',:v,:l,:t,:t)", { transaction: tx, replacements: { v: vt, l: lt, t, b: bookingId } });
  }
  for (const l of (o.lines || []).filter((x) => x.code === 'insurance' || String(x.code).startsWith('facility_'))) await sequelize.query('INSERT INTO booking_services (booking_id, code, name, amount, currency, rule, note, snapshot_id, created_at, updated_at) VALUES (:b,:c,:n,:a,:cu,:r,:no,:s,:t,:t)', { transaction: tx, replacements: { b: bookingId, c: String(l.code).replace(/^facility_/, ''), n: l.label, a: Number(l.amount), cu: o.currency, r: l.rule || null, no: l.note || null, s: snap.reference, t } });
}

/** Self-heal: the tables / column the submit writes to are created if a migration has not run on this database. Runs once per process, never inside a transaction. */
let ensured = false;
async function ensureSchema() {
  if (ensured) return; const schema = require('../../database/schema'); const S = schema(sequelize.getQueryInterface());
  await S.addColumns('bookings', { price_snapshot_id: S.string(30).nullable() });
  await S.create('booking_services', { id: S.id(), booking_id: S.bigint().index(), code: S.string(40), name: S.string(120), amount: S.decimal(14, 2).def(0), currency: S.string(3).nullable(), rule: S.string(120).nullable(), note: S.string(255).nullable(), snapshot_id: S.string(30).nullable(), ...S.timestamps() });
  ensured = true;
}
/** Auxiliary writes at submit (pricing record, service lines) run in a savepoint: if one fails it is logged and rolled back alone; the booking itself is never lost to it. */
async function safely(tx, label, fn) {
  try { await sequelize.transaction({ transaction: tx }, (sp) => fn(sp)); return true; } catch (e) { console.error(`[road-pricing] ${label} failed: ${e && e.message}`); return false; }
}

/** The locked price of a booking as the customer sees it (no rule ids, payout or margin). */
/** Write the locked price into booking_pricing (what Admin's pricing step, summary and history read). Inside the submit transaction. */
async function saveBookingPricing(tx, bookingId, snap) {
  const o = parse(snap.output, {}); const L = o.lines || []; const by = (c) => L.filter((l) => c(l.code)).reduce((s, l) => s + Number(l.amount), 0); const used = new Set();
  const take = (code) => { const v = L.filter((l) => l.code === code).reduce((s, l) => s + Number(l.amount), 0); used.add(code); return v; };
  const freight = take('freight'); const loading = take('facility_loading_help'); const unloading = take('facility_unloading_help'); const insurance = take('insurance');
  const additional = Math.round((L.reduce((s, l) => s + Number(l.amount), 0) - freight - loading - unloading - insurance) * 100) / 100;
  const rate = (o.taxes || []).reduce((s, t) => s + Number(t.rate || 0), 0); const t = new Date();
  const [mv] = await sequelize.query('SELECT MAX(version) v FROM booking_pricing WHERE booking_id=:b', { replacements: { b: bookingId }, transaction: tx, type: 'SELECT' }); const ver = Number((mv && mv.v) || 0) + 1;
  await sequelize.query('UPDATE booking_pricing SET is_current=:f WHERE booking_id=:b', { replacements: { f: false, b: bookingId }, transaction: tx });
  await sequelize.query(`INSERT INTO booking_pricing (booking_id, version, is_current, freight, loading, unloading, handling, insurance, additional, discount, tax_rate, tax, total, currency, payment_terms, source, tariff_id, quotation_id, locked, note, created_by, created_at, updated_at)
    VALUES (:b,:ver,:t,:fr,:lo,:un,0,:ins,:ad,:di,:tr,:tx,:tot,:cu,NULL,'road_pricing',NULL,NULL,:lk,:note,NULL,:at,:at)`,
  { transaction: tx, replacements: { b: bookingId, ver, t: true, fr: freight, lo: loading, un: unloading, ins: insurance, ad: additional, di: Number(o.discount || 0), tr: rate, tx: Number(o.tax_total || 0), tot: Number(o.total), cu: o.currency, lk: true, note: `Price snapshot ${snap.reference}${Number(o.rounding) ? `; rounding ${o.rounding}` : ''}`, at: t } });
}

async function bookingPricing(bookingId) {
  const [s] = await q("SELECT output, status FROM road_price_snapshots WHERE booking_id=:b AND price_on_request=:f ORDER BY id DESC", { b: bookingId, f: false }); if (!s) return null;
  const o = publicView(parse(s.output, {}));
  return { currency: o.currency, is_estimate: !o.is_firm, locked: s.status === 'Locked', lines: o.lines.map((l) => ({ label: l.label, amount: l.amount, ...(l.note ? { note: l.note } : {}) })), subtotal: o.subtotal, discount: o.discount, taxable_amount: o.taxable_amount, taxes: o.taxes.map((t) => ({ label: t.label, amount: t.amount })), rounding: o.rounding, grand_total: o.grand_total, total: o.total, valid_until: o.valid_until, vehicle_class: o.vehicle_class, distance_km: o.distance_km };
}

/** GET /additional-services: every service with price, currency, unit, description (price_xaf kept for old apps). */
async function servicesCatalogue(query, ADDONS) {
  const CC = { IN: 'India', CM: 'Cameroon', TD: 'Chad' }; const country = str(query.country) || CC[String(query.country_code || '').toUpperCase()] || 'India'; const S = await settings(country); const currency = S.currency || null;
  const cat = await q('SELECT * FROM rp_facilities WHERE country=:c AND active=:a', { c: country, a: true }); const ins = (await q('SELECT * FROM rp_insurance WHERE country=:c', { c: country })).find((r) => eq(r.cargo_category, 'General'));
  const dv = num(query.declared_value, 0); const dp = dpOf(currency || 'XAF'); const unitOf = { fixed: 'per booking', per_km: 'per km', per_kg: 'per kg', per_hour: 'per hour', pct_freight: '% of freight' };
  return Object.entries(ADDONS).map(([id, [name, xaf]]) => {
    const base = { id, code: id, name, label: name, price_xaf: xaf };
    if (id === 'insurance') {
      if (!ins || !currency) return { ...base, available: false, price: null, currency, reason: 'Insurance is not offered for this country.' };
      const amt = dv > 0 ? (() => { let a = pct(dv, ins.rate_pct); const min = dec(ins.min_premium); return a < min ? min : a; })() : null;
      return { ...base, available: true, price: amt == null ? null : toNum(amt, dp).toFixed(dp), currency, unit: 'of declared value', description: `${Number(ins.rate_pct)}% of declared value, minimum ${Number(ins.min_premium)} ${currency}`, rule: `${Number(ins.rate_pct)}% of declared value` };
    }
    const f = cat.find((x) => eq(x.code, ALIAS[id] || id)); if (!f || !currency) return { ...base, available: false, price: null, currency, reason: 'This service is not available for this route.' };
    return { ...base, available: true, price: toNum(dec(f.amount), dp).toFixed(dp), currency, unit: unitOf[f.basis] || 'per booking', description: f.name };
  });
}

module.exports = { estimate, publicView, lock, check, bookingPricing, saveBookingPricing, saveBookingExtras, fromDraft, chargeableWeight, ensureSchema, safely, servicesCatalogue, normalize };
