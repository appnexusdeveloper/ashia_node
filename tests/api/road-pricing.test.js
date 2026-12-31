'use strict';
// Road-freight pricing engine: worked example, price_on_request cases, snapshot, lock. Run with `npm test` (isolated SQLite).
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
const RP = require('../../src/services/RoadPricing');
const { sequelize } = require('../../src/models');
const NC = { pickup: { city: 'Noida', state: 'Uttar Pradesh', country: 'India', lat: 28.5355, lng: 77.391 }, delivery: { city: 'Chandigarh', state: 'Chandigarh', country: 'India', lat: 30.7333, lng: 76.7794 }, weight_kg: 800, volume_m3: 3.84, packages: 40, pickup_at: '2027-03-01T11:00:00' };
const line = (r, c) => r.lines.find((l) => l.code === c);
const cents = (s) => Math.round(Number(s) * 100);

test('Noida to Chandigarh: lines, IGST, vehicle class, totals add up', async () => {
  const r = await RP.estimate(NC);
  assert.equal(r.price_on_request, false); assert.equal(r.currency, 'INR'); assert.equal(r.vehicle.code, 'pickup8'); assert.equal(r.route.distance_km, 272);
  assert.deepEqual(r.route.states_crossed, ['Uttar Pradesh', 'Delhi', 'Haryana', 'Chandigarh']);
  assert.equal(line(r, 'freight').amount, '6528.00');            // 272 km x 24 (101-300 km band, pickup 8 ft)
  assert.ok(line(r, 'toll') && line(r, 'levy_entry_fee_delhi') && line(r, 'levy_state_tax_haryana') && line(r, 'levy_permit'));
  assert.ok(!line(r, 'levy_state_tax_rajasthan')); assert.ok(!line(r, 'insurance'));   // no declared value
  assert.deepEqual(r.taxes.map((t) => t.code), ['igst']); assert.equal(r.gst.type, 'IGST');
  const sum = r.lines.reduce((s, l) => s + cents(l.amount), 0);
  assert.equal(sum, cents(r.taxable_value)); assert.equal(cents(r.taxable_value) + cents(r.tax_total) + cents(r.rounding), cents(r.total));
  assert.match(r.total, /^\d+\.\d{2}$/); assert.ok(r.snapshot_id); assert.ok(r.lines.every((l) => l.rule));
  const again = await RP.estimate(NC, { persist: false }); assert.equal(again.total.split('.')[0].length > 0, true); assert.equal(again.total, r.total);   // deterministic
});

test('customer view hides the rule ids', async () => { const r = RP.publicView(await RP.estimate(NC, { persist: false })); assert.ok(r.lines.every((l) => !('rule' in l))); });

test('declared value adds insurance; facilities and express add lines', async () => {
  assert.ok(!line(await RP.estimate({ ...NC, declared_value: 200000 }, { persist: false }), 'insurance'), 'insurance is only charged when ticked (or compulsory for the category)');
  const r = await RP.estimate({ ...NC, declared_value: 200000, facilities: ['loading_help', 'packing', 'insurance'], express: true });
  assert.equal(line(r, 'insurance').amount, '300.00'); assert.ok(line(r, 'facility_loading_help')); assert.equal(line(r, 'facility_packing').amount, '261.12'); assert.equal(line(r, 'surcharge_express').amount, '1305.60');
});

test('same-state booking gets CGST + SGST', async () => {
  const r = await RP.estimate({ pickup: { city: 'Noida', state: 'Uttar Pradesh', country: 'India', lat: 28.5, lng: 77.4 }, delivery: { city: 'Lucknow', state: 'Uttar Pradesh', country: 'India', lat: 26.85, lng: 80.95 }, weight_kg: 500, volume_m3: 1 });
  assert.equal(r.price_on_request, false); assert.deepEqual(r.taxes.map((t) => t.code), ['cgst', 'sgst']); assert.ok(['route', 'estimated'].includes(r.route.source), r.route.source); assert.equal(r.is_firm, false);   // 'route' when a maps key is configured, else straight line x road factor
});

test('night pickup adds the surcharge', async () => { const r = await RP.estimate({ ...NC, pickup_at: '2027-03-01T23:30:00' }); assert.ok(line(r, 'surcharge_night')); });

test('part load uses chargeable weight per kg with a minimum', async () => {
  const r = await RP.estimate({ ...NC, load_type: 'ltl', weight_kg: 100, volume_m3: 0.2 }); assert.equal(r.price_on_request, false); assert.equal(line(r, 'freight').amount, '600.00'); assert.ok(line(r, 'freight').note);   // 100 kg x 2.8 = 280, below the 600 minimum
});

test('price_on_request instead of an error', async () => {
  const noLane = await RP.estimate({ pickup: { city: 'Nowhere', country: 'India' }, delivery: { city: 'Elsewhere', country: 'India' }, weight_kg: 100 }, { persist: false }); assert.equal(noLane.price_on_request, true); assert.ok(noLane.reason);
  const huge = await RP.estimate({ ...NC, weight_kg: 90000 }, { persist: false }); assert.equal(huge.price_on_request, true); assert.equal(huge.route.distance_km, 272);
  const long = await RP.estimate({ ...NC, length_cm: 2000, width_cm: 100, height_cm: 100 }, { persist: false }); assert.equal(long.price_on_request, true);
  const noW = await RP.estimate({ ...NC, weight_kg: 0 }, { persist: false }); assert.equal(noW.price_on_request, true);
  const fac = await RP.estimate({ ...NC, facilities: ['crane_xyz', 'loading_help'] }, { persist: false }); assert.equal(fac.price_on_request, false); assert.equal(fac.unavailable_services[0].code, 'crane_xyz'); assert.ok(line(fac, 'facility_loading_help'));
});

test('several vehicles when the cargo exceeds the biggest class', async () => { const r = await RP.estimate({ ...NC, weight_kg: 20000, volume_m3: 30 }, { persist: false }); assert.equal(r.price_on_request, false); assert.equal(r.vehicle.quantity, 2); });

test('lock: fresh snapshot locks once, expired is refused', async () => {
  const r = await RP.estimate({ ...NC, customer_id: 9001 });
  const ok = await RP.lock(r.snapshot_id, 5001, 9001); assert.ok(ok.ok);
  assert.equal((await RP.lock(r.snapshot_id, 5002, 9001)).error, 'PRICE_ALREADY_USED');
  assert.equal((await RP.lock('RP-nope', 1, 9001)).error, 'PRICE_NOT_FOUND');
  const r2 = await RP.estimate({ ...NC, customer_id: 9001 }); await sequelize.query("UPDATE road_price_snapshots SET valid_until='2020-01-01 00:00:00' WHERE reference=:r", { replacements: { r: r2.snapshot_id } });
  assert.equal((await RP.lock(r2.snapshot_id, 5003, 9001)).error, 'PRICE_EXPIRED');
});
