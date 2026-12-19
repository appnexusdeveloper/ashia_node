'use strict';
const schema = require('../schema');
/**
 * Road-freight pricing setup (server-calculated price at booking time). Every number the engine uses lives in these tables
 * (Admin editable, effective-dated); the seed below is DEMO India data that the accountant / operations must confirm.
 */
const D = '2020-01-01';
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const t = new Date(); const ts = { created_at: t, updated_at: t };
    const common = () => ({ status: S.string(10).def('Active').index(), effective_from: S.date().def(D), effective_to: S.date().nullable(), version: S.uint().def(1), ...S.timestamps() });
    await S.create('rp_settings', { id: S.id(), country: S.string(40).index(), key: S.string(40), value: S.string(255).nullable(), note: S.string(200).nullable(), ...S.timestamps() });
    await S.create('rp_vehicle_classes', { id: S.id(), code: S.string(24).unique(), name: S.string(80), capacity_kg: S.decimal(12, 2), capacity_m3: S.decimal(8, 2), max_length_m: S.decimal(6, 2), toll_class: S.string(20), mileage_kmpl: S.decimal(6, 2), min_charge: S.decimal(12, 2), country: S.string(40).def('India'), sort_order: S.uint().def(0), active: S.boolean().def(true), ...S.timestamps() });
    await S.create('rp_rates', { id: S.id(), country: S.string(40).def('India').index(), vehicle_class: S.string(24).nullable().index(), basis: S.string(10).def('per_km'), from_place: S.string(80).nullable(), to_place: S.string(80).nullable(), band_from_km: S.decimal(8, 1).def(0), band_to_km: S.decimal(8, 1).nullable(), rate: S.decimal(12, 4), min_charge: S.decimal(12, 2).nullable(), ...common() });
    await S.create('rp_lanes', { id: S.id(), country: S.string(40).def('India'), from_city: S.string(80).index(), from_state: S.string(60).nullable(), to_city: S.string(80).index(), to_state: S.string(60).nullable(), distance_km: S.decimal(8, 1), states_crossed: S.json().nullable(), remote: S.boolean().def(false), one_way_return_empty: S.boolean().def(false), active: S.boolean().def(true), ...S.timestamps() });
    await S.create('rp_fuel_prices', { id: S.id(), country: S.string(40).def('India'), state: S.string(60).index(), diesel_price: S.decimal(10, 2), effective_from: S.date().def(D), source: S.string(40).def('manual'), ...S.timestamps() });
    await S.create('rp_tolls', { id: S.id(), country: S.string(40).def('India'), from_state: S.string(60).nullable(), to_state: S.string(60).nullable(), toll_class: S.string(20), amount: S.decimal(12, 2).nullable(), per_km: S.decimal(8, 3).nullable(), is_estimate: S.boolean().def(true), ...common() });
    await S.create('rp_levies', { id: S.id(), country: S.string(40).def('India'), state: S.string(60).nullable(), vehicle_class: S.string(24).nullable(), charge_type: S.string(20), name: S.string(80), basis: S.string(12).def('per_entry'), amount: S.decimal(12, 2), ...common() });
    await S.create('rp_insurance', { id: S.id(), country: S.string(40).def('India'), cargo_category: S.string(60), rate_pct: S.decimal(6, 3), min_premium: S.decimal(12, 2).def(0), compulsory: S.boolean().def(false), ...common() });
    await S.create('rp_facilities', { id: S.id(), country: S.string(40).def('India'), code: S.string(30).index(), name: S.string(80), basis: S.string(14).def('fixed'), amount: S.decimal(12, 4), vehicle_classes: S.json().nullable(), active: S.boolean().def(true), ...S.timestamps() });
    await S.create('rp_surcharges', { id: S.id(), country: S.string(40).def('India'), code: S.string(24).index(), name: S.string(80), basis: S.string(10).def('pct'), value: S.decimal(12, 4), config: S.json().nullable(), active: S.boolean().def(true), ...S.timestamps() });
    await S.create('road_price_snapshots', { id: S.id(), reference: S.string(30).unique(), customer_id: S.bigint().nullable().index(), booking_id: S.bigint().nullable().index(), status: S.string(14).def('Estimate').index(), price_on_request: S.boolean().def(false), currency: S.string(3).nullable(), total: S.string(24).nullable(), valid_until: S.timestamp().nullable(), input: S.json().nullable(), output: S.json().nullable(), rule_versions: S.json().nullable(), ...S.timestamps() });
    await S.create('rp_audit', { id: S.id(), table_name: S.string(30), row_id: S.bigint().nullable(), action: S.string(12), user_id: S.bigint().nullable(), reason: S.string(200).nullable(), before: S.json().nullable(), after: S.json().nullable(), created_at: S.timestamp().nullable() });

    const set = (k, v, note) => ({ country: 'India', key: k, value: String(v), note: note || null, ...ts });
    await qi.bulkInsert('rp_settings', [
      set('currency', 'INR'), set('density_factor', 5000, 'cm3 per kg: volumetric kg = L x W x H x packages / factor'), set('diesel_base', 90, 'Diesel price (per litre) the rate cards were built on'), set('valid_hours', 24),
      set('rounding', 1, 'Round the total to the nearest N (0 = no rounding)'), set('gst_rate', 18, 'CONFIRM WITH ACCOUNTANT'), set('gst_sac', '996511', 'CONFIRM WITH ACCOUNTANT'), set('ashia_state', 'Uttar Pradesh', "ASHIA's registered state"),
      set('gst_place_of_supply', 'delivery', 'delivery | pickup: compared with ashia_state to choose CGST+SGST or IGST'), set('gst_reverse_charge', 0), set('max_vehicles', 3), set('night_from', 21), set('night_to', 6),
      set('holidays', '[]', 'JSON list of YYYY-MM-DD'), set('detention_free_hours', 4), set('detention_per_hour', 250), set('road_factor', 1.3, 'Straight-line x factor when a lane has no stored distance'), set('fuel_clamp_zero', 1),
    ]);
    await qi.bulkInsert('rp_vehicle_classes', [
      { code: 'ace', name: 'Small pickup (Tata Ace)', capacity_kg: 750, capacity_m3: 3.5, max_length_m: 2.1, toll_class: 'LCV', mileage_kmpl: 18, min_charge: 1500, country: 'India', sort_order: 1, active: true, ...ts },
      { code: 'pickup8', name: 'Pickup 8 ft', capacity_kg: 1500, capacity_m3: 6, max_length_m: 2.4, toll_class: 'LCV', mileage_kmpl: 14, min_charge: 2200, country: 'India', sort_order: 2, active: true, ...ts },
      { code: 'truck14', name: 'Truck 14 ft', capacity_kg: 4000, capacity_m3: 18, max_length_m: 4.3, toll_class: 'TRUCK2', mileage_kmpl: 8, min_charge: 3500, country: 'India', sort_order: 3, active: true, ...ts },
      { code: 'truck19', name: 'Truck 19 ft', capacity_kg: 9000, capacity_m3: 32, max_length_m: 5.8, toll_class: 'TRUCK2', mileage_kmpl: 6, min_charge: 5000, country: 'India', sort_order: 4, active: true, ...ts },
      { code: 'truck32', name: 'Truck 32 ft multi-axle', capacity_kg: 15000, capacity_m3: 60, max_length_m: 9.7, toll_class: 'MAV', mileage_kmpl: 4, min_charge: 8000, country: 'India', sort_order: 5, active: true, ...ts },
    ]);
    const bands = [[0, 100], [100, 300], [300, 600], [600, null]]; const rows = [];
    const card = { ace: [22, 19, 17, 15], pickup8: [28, 24, 21, 19], truck14: [38, 33, 29, 26], truck19: [52, 45, 40, 36], truck32: [75, 66, 59, 54] };
    for (const [c, r] of Object.entries(card)) bands.forEach(([f, to], i) => rows.push({ country: 'India', vehicle_class: c, basis: 'per_km', band_from_km: f, band_to_km: to, rate: r[i], status: 'Active', effective_from: D, version: 1, ...ts }));
    [3.5, 2.8, 2.4, 2.1].forEach((r, i) => rows.push({ country: 'India', vehicle_class: null, basis: 'per_kg', band_from_km: bands[i][0], band_to_km: bands[i][1], rate: r, min_charge: 600, status: 'Active', effective_from: D, version: 1, ...ts }));
    await qi.bulkInsert('rp_rates', rows);
    await qi.bulkInsert('rp_lanes', [
      { country: 'India', from_city: 'Noida', from_state: 'Uttar Pradesh', to_city: 'Chandigarh', to_state: 'Chandigarh', distance_km: 272, states_crossed: JSON.stringify(['Uttar Pradesh', 'Delhi', 'Haryana', 'Chandigarh']), remote: false, one_way_return_empty: false, active: true, ...ts },
      { country: 'India', from_city: 'Noida', from_state: 'Uttar Pradesh', to_city: 'Jaipur', to_state: 'Rajasthan', distance_km: 330, states_crossed: JSON.stringify(['Uttar Pradesh', 'Delhi', 'Haryana', 'Rajasthan']), remote: false, one_way_return_empty: false, active: true, ...ts },
    ]);
    await qi.bulkInsert('rp_fuel_prices', [['Uttar Pradesh', 90.7], ['Delhi', 87.6], ['Haryana', 87.9], ['Chandigarh', 94.2], ['Rajasthan', 90.5]].map(([state, p]) => ({ country: 'India', state, diesel_price: p, effective_from: D, source: 'manual', ...ts })));
    await qi.bulkInsert('rp_tolls', [
      { country: 'India', from_state: 'Uttar Pradesh', to_state: 'Chandigarh', toll_class: 'LCV', amount: 780, is_estimate: true, status: 'Active', effective_from: D, version: 1, ...ts },
      { country: 'India', toll_class: 'LCV', per_km: 2.1, is_estimate: true, status: 'Active', effective_from: D, version: 1, ...ts },
      { country: 'India', toll_class: 'TRUCK2', per_km: 4.2, is_estimate: true, status: 'Active', effective_from: D, version: 1, ...ts },
      { country: 'India', toll_class: 'MAV', per_km: 6.5, is_estimate: true, status: 'Active', effective_from: D, version: 1, ...ts },
    ]);
    const lv = (state, charge_type, name, basis, amount) => ({ country: 'India', state, vehicle_class: null, charge_type, name, basis, amount, status: 'Active', effective_from: D, version: 1, ...ts });
    await qi.bulkInsert('rp_levies', [lv('Delhi', 'entry_fee', 'Delhi entry fee', 'per_entry', 100), lv('Haryana', 'state_tax', 'Haryana state tax', 'per_entry', 150), lv('Chandigarh', 'entry_fee', 'Chandigarh entry fee', 'per_entry', 100), lv('Rajasthan', 'state_tax', 'Rajasthan state tax', 'per_entry', 150), lv(null, 'permit', 'ARTO / permit fee', 'per_trip', 250)]);
    const ins = (cargo_category, rate_pct, min_premium, compulsory) => ({ country: 'India', cargo_category, rate_pct, min_premium, compulsory, status: 'Active', effective_from: D, version: 1, ...ts });
    await qi.bulkInsert('rp_insurance', [ins('General', 0.15, 150, false), ins('Electronics', 0.5, 300, false), ins('Fragile', 0.4, 250, false), ins('Hazardous', 0.8, 500, true)]);
    const fc = (code, name, basis, amount) => ({ country: 'India', code, name, basis, amount, active: true, ...ts });
    await qi.bulkInsert('rp_facilities', [fc('loading_help', 'Loading help', 'fixed', 400), fc('unloading_help', 'Unloading help', 'fixed', 400), fc('helper', 'Extra helper', 'fixed', 500), fc('tarpaulin', 'Tarpaulin cover', 'fixed', 300), fc('gps_tracking', 'GPS tracking', 'fixed', 250), fc('security_escort', 'Security escort', 'per_km', 12), fc('packing', 'Packing', 'pct_freight', 4), fc('e_way_bill', 'E-way bill help', 'fixed', 150), fc('pod_copy', 'Proof-of-delivery copy', 'fixed', 100)]);
    const sc = (code, name, basis, value, config) => ({ country: 'India', code, name, basis, value, config: config ? JSON.stringify(config) : null, active: true, ...ts });
    await qi.bulkInsert('rp_surcharges', [sc('night', 'Night pickup', 'pct', 10), sc('holiday', 'Holiday pickup', 'pct', 15), sc('express', 'Express service', 'pct', 20), sc('remote', 'Remote / hilly area', 'pct', 10), sc('return_empty', 'Return-empty (one-way remote lane)', 'pct', 12), sc('extra_drop', 'Extra drop', 'fixed', 500)]);
  },
  async down({ context: qi }) { for (const x of ['rp_audit', 'road_price_snapshots', 'rp_surcharges', 'rp_facilities', 'rp_insurance', 'rp_levies', 'rp_tolls', 'rp_fuel_prices', 'rp_lanes', 'rp_rates', 'rp_vehicle_classes', 'rp_settings']) await qi.dropTable(x).catch(() => {}); },
};
