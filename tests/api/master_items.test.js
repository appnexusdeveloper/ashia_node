'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test`.');
process.env.APP_ENV = process.env.APP_ENV || 'local';
require('../../src/app'); const M = require('../../src/services/MasterItems'); const BC = require('../../src/support/BookingConfig');

test('cargo type: create, validation, duplicate, restricted excluded from booking list, deactivate', async () => {
  const r = await M.save('cargo-types', { name: 'Test Pharma Z', classification: 'special', temperature_controlled: 'true', transport_modes: ['Road', 'Air'] }, 1);
  assert.ok(r.id); assert.ok(BC.SPECIAL_CATEGORIES.includes('Test Pharma Z'));
  await assert.rejects(() => M.save('cargo-types', { name: 'test pharma z', classification: 'special' }), /already exists/);
  await assert.rejects(() => M.save('cargo-types', { name: 'X', classification: 'bogus' }), /Invalid/);
  await M.save('cargo-types', { id: r.id, name: 'Test Pharma Z', classification: 'special', restricted: 'true' }, 1);
  assert.ok(!BC.SPECIAL_CATEGORIES.includes('Test Pharma Z'));
  assert.equal((await M.cargoRule('Test Pharma Z')).attrs.restricted, true);
  await M.save('cargo-types', { id: r.id, name: 'Test Pharma Z', classification: 'general' }, 1); assert.ok(BC.CARGO_CATEGORIES.includes('Test Pharma Z'));
  assert.equal((await M.toggle('cargo-types', r.id, 1)).status, 'Disabled'); assert.ok(!BC.CARGO_CATEGORIES.includes('Test Pharma Z'));
  assert.ok((await M.history(r.id)).length >= 3);
});
test('vehicle type: capacity validation + kg lookup; service category list; system items protected', async () => {
  await assert.rejects(() => M.save('vehicle-types', { name: 'Bad V', category: 'Truck', transport_mode: 'Road', max_weight: '-5', weight_unit: 'kg' }), /valid number/);
  await M.save('vehicle-types', { name: 'Test 10T Rigid', category: 'Truck', transport_mode: 'Road', max_weight: '10', weight_unit: 't', axles: '3' }, 1);
  assert.equal(await M.vehicleCapacityKg('Test 10T Rigid'), 10000); assert.ok(BC.VEHICLE_TYPES.includes('Test 10T Rigid'));
  const sc = await M.save('service-categories', { name: 'Test Warehousing Z', service_type: 'Warehousing', applicability: 'Domestic' }, 1);
  assert.ok(BC.BOOKING_TYPES.includes('Test Warehousing Z') && BC.BOOKING_TYPES.includes('Domestic Freight'));
  const sys = (await M.list('service-categories', { search: 'Domestic Freight' })).rows[0];
  await assert.rejects(() => M.toggle('service-categories', sys.id), /Built-in/);
  await assert.rejects(() => M.save('service-categories', { id: sys.id, name: 'Renamed', service_type: 'Road Freight', applicability: 'Both' }), /cannot be renamed/);
  await assert.rejects(() => M.get('service-categories', 999999), /not found/);
  await M.toggle('service-categories', sc.id, 1);
});

test('tax rules: effective-date lookup, overlap rejected, document rules scoped', async () => {
  const base = { country: 'CM', tax_type: 'VAT', amount_type: 'Percentage', rate: '15', calc_method: 'On subtotal', effective_from: '2030-01-01', effective_until: '2030-12-31' };
  const t = await M.save('tax-vat', { name: 'Test VAT 2030', ...base }, 1);
  await assert.rejects(() => M.save('tax-vat', { name: 'Test VAT Overlap', ...base, effective_from: '2030-06-01', effective_until: '' }), /Overlaps/);
  await assert.rejects(() => M.save('tax-vat', { name: 'Bad Rate', ...base, rate: '150', effective_from: '2031-01-01' }), /valid number/);
  await assert.rejects(() => M.save('tax-vat', { name: 'Bad Dates', ...base, effective_from: '2031-05-01', effective_until: '2031-01-01' }), /not be before/);
  assert.equal((await M.taxFor({ country: 'CM', date: '2030-05-05' })).rate, 15);
  assert.equal(await M.taxFor({ country: 'CM', date: '2029-05-05' }), null);
  assert.equal(await M.taxFor({ country: 'GA', date: '2030-05-05' }), null);
  await M.toggle('tax-vat', t.id, 1); assert.equal(await M.taxFor({ country: 'CM', date: '2030-05-05' }), null);
  await M.save('document-rules', { name: 'Test Hazmat Cert', category: 'Safety / Dangerous goods', mandatory: 'true', cargo_classification: 'special', country: 'cm', transport_modes: ['Road'] }, 1);
  await M.save('cargo-types', { name: 'Test Special Cargo Q', classification: 'special' }, 1);
  const hit = await M.requiredDocuments({ country: 'CM', mode: 'Road', cargo: 'Test Special Cargo Q' }); assert.ok(hit.some((d) => d.name === 'Test Hazmat Cert' && d.mandatory));
  assert.ok(!(await M.requiredDocuments({ country: 'CM', mode: 'Road', cargo: 'General Cargo' })).some((d) => d.name === 'Test Hazmat Cert'));
  assert.ok(!(await M.requiredDocuments({ country: 'GA', mode: 'Road', cargo: 'Test Special Cargo Q' })).some((d) => d.name === 'Test Hazmat Cert'));
  assert.equal((await M.missingDocuments({ country: 'CM', mode: 'Road', cargo: 'Test Special Cargo Q' }, [])).length >= 1, true);
});

test('country partner options: eligibility by country/service/mode/date, duplicates, invalid partner; currency rate history', async () => {
  const { sequelize } = require('../../src/models'); const now = new Date();
  await sequelize.query("INSERT INTO transporters (code, name, country, status, created_at, updated_at) VALUES ('TQ1','Test Hauler Q','CM','Active',:n,:n)", { replacements: { n: now } });
  const [{ id }] = await sequelize.query("SELECT id FROM transporters WHERE code='TQ1'", { type: 'SELECT' });
  const b = { country: 'CM', partner_id: String(id), partner_type: 'Transporter', transport_modes: ['Road'], priority: '2', effective_from: '2020-01-01' };
  await M.save('country-partners', b, 1);
  await assert.rejects(() => M.save('country-partners', b, 1), /already exists/); await assert.rejects(() => M.save('country-partners', { ...b, partner_id: '999999' }, 1), /existing partner/);
  assert.equal((await M.eligiblePartners({ country: 'CM', mode: 'Road' })).some((p) => p.name === 'Test Hauler Q'), true);
  assert.equal((await M.eligiblePartners({ country: 'CM', mode: 'Air' })).some((p) => p.name === 'Test Hauler Q'), false);
  assert.equal((await M.eligiblePartners({ country: 'GA', mode: 'Road' })).length, 0); assert.equal((await M.eligiblePartners({ country: 'CM', mode: 'Road', date: '2019-01-01' })).length, 0);
  const Cur = require('../../src/services/Currencies'); const e = await Cur.rateOn('EUR', '2099-01-01'); assert.ok(e && e.rate_to_usd > 0); assert.equal(await Cur.rateOn('ZZZ'), null);
});
