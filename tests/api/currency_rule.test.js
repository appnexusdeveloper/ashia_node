'use strict';
// Currency rule: domestic = the country's own currency, international = USD / EUR / CNY; master data + unit rules.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const models = require('../../src/models');
const CR = require('../../src/support/CurrencyRule');
const Fx = require('../../src/services/Currencies');

test('decide(): domestic uses the country currency, international USD/EUR/CNY', () => {
  assert.deepEqual(CR.decide({ origin: 'Mumbai', destination: 'Delhi' }), { scope: 'domestic', currency: 'INR', country: 'IN' });
  assert.equal(CR.decide({ origin: 'Douala', destination: 'Yaounde' }).currency, 'XAF');
  assert.equal(CR.decide({ origin: "N'Djamena", destination: 'Moundou', currency: 'XAF' }).currency, 'XAF');
  assert.equal(CR.decide({ origin: 'Lagos', destination: 'Abuja' }).currency, 'NGN');
  assert.deepEqual(CR.decide({ origin: 'Mumbai', destination: 'Douala' }), { scope: 'international', currency: 'USD', country: null });
  assert.equal(CR.decide({ origin: 'Mumbai', destination: 'Douala', currency: 'cny' }).currency, 'CNY');
});

test('decide(): wrong currency is a 422 currency field error', () => {
  const bad = (i) => { try { CR.decide(i); } catch (e) { return e; } return null; };
  let e = bad({ origin: 'Mumbai', destination: 'Delhi', currency: 'XAF' });
  assert.equal(e.status, 422); assert.ok(e.fieldErrors.currency[0].includes('INR'));
  e = bad({ origin: 'Mumbai', destination: 'Douala', currency: 'INR' });
  assert.equal(e.status, 422); assert.ok(e.fieldErrors.currency[0].includes('USD, EUR, CNY'));
  e = bad({ origin: 'Mumbai', destination: 'Delhi', scope: 'international' });
  assert.ok(e.fieldErrors.scope);
});

test('bid currency must equal the load currency; expense currencies; minor units', () => {
  assert.equal(CR.assertSameCurrency('', 'INR'), 'INR');
  assert.throws(() => CR.assertSameCurrency('XAF', 'INR'), (e) => e.status === 422 && !!e.fieldErrors.currency);
  assert.deepEqual(CR.expenseCurrencies('IN'), ['INR', 'USD', 'EUR', 'CNY']);
  assert.equal(CR.toMinor(10.5, 'INR'), 1050); assert.equal(CR.toMinor(1500, 'XAF'), 1500);
});

test('currency master: base USD, INR/EUR/CNY present, names match codes, dated rates', async () => {
  const rows = await Fx.list(); const by = Object.fromEntries(rows.map((r) => [r.code, r]));
  assert.equal(rows.filter((r) => r.is_base).length, 1); assert.equal(by.USD.is_base, true);
  for (const c of ['INR', 'EUR', 'CNY', 'XAF', 'NGN']) assert.ok(by[c], c);
  assert.equal(by.XAF.name, 'Central African CFA Franc'); assert.equal(by.INR.name, 'Indian Rupee'); assert.equal(by.AOA.name, 'Angolan Kwanza');
  assert.ok(by.XAF.rate_to_usd < 0.01 && by.NGN.rate_to_usd < 0.01); assert.equal(rows.filter((r) => r.code === 'AOA').length, 1);
  assert.ok(rows.every((r) => r.rate_date && r.source));
  const conv = await Fx.convert(1000000, 'XAF', 'USD'); assert.ok(conv > 1000 && conv < 2000);
  const snap = await Fx.snapshot('INR', 100); assert.equal(snap.fx_base, 'USD'); assert.ok(snap.fx_rate > 0 && snap.amount_usd > 0);
  await Fx.upsert({ id: null }, { code: 'INR', name: 'Indian Rupee', rate_to_usd: 0.0115, source: 'Manual', rate_date: '2026-12-14', status: 'Active' });
  assert.equal((await Fx.get('INR')).rate_to_usd, 0.0115); assert.ok((await Fx.history('INR')).length >= 2);
  await assert.rejects(() => Fx.upsert(null, { code: 'USD', name: 'US Dollar', rate_to_usd: 2, source: 'x' }));
});
test.after(() => models.sequelize.close());
