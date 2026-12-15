'use strict';
const schema = require('../schema');

/**
 * Currency master (Master Data -> Currency & Exchange Rate Management).
 * USD is the reporting base currency; every rate is "USD per 1 unit" with a date and a source, kept in history.
 * Invoices copy the rate they were issued with (fx_* columns), so they are never recalculated later.
 * Indicative rates: maintain them from the admin screen (rates for XAF/XOF follow the EUR peg 655.957).
 */
const ROWS = [
  // code, name, symbol, decimals, rate_to_usd, source
  ['USD', 'US Dollar', '$', 2, 1, 'Base currency'],
  ['EUR', 'Euro', '€', 2, 1.05, 'ECB reference (initial)'],
  ['CNY', 'Chinese Yuan Renminbi', '¥', 2, 0.139, 'PBoC reference (initial)'],
  ['INR', 'Indian Rupee', '₹', 2, 0.0112, 'RBI reference (initial)'],
  ['XAF', 'Central African CFA Franc', 'FCFA', 0, 0.0016, 'BEAC - EUR peg 655.957'],
  ['XOF', 'West African CFA Franc', 'CFA', 0, 0.0016, 'BCEAO - EUR peg 655.957'],
  ['NGN', 'Nigerian Naira', '₦', 2, 0.00065, 'CBN reference (initial)'],
  ['GBP', 'Pound Sterling', '£', 2, 1.27, 'Manual (initial)'],
  ['AOA', 'Angolan Kwanza', 'Kz', 2, 0.0011, 'BNA reference (initial)'],
];

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const T = () => S.timestamps(); const day = new Date().toISOString().slice(0, 10); const now = new Date();
    await S.create('currencies', { id: S.id(), code: S.string(3).unique(), name: S.string(80), symbol: S.string(8).nullable(), decimals: S.integer().def(2), rate_to_usd: S.decimal(20, 10).def(1), rate_date: S.date(), source: S.string(80).nullable(), is_base: S.boolean().def(false), status: S.string(12).def('Active').index(), ...T() });
    await S.create('currency_rate_history', { id: S.id(), code: S.string(3).index(), rate_to_usd: S.decimal(20, 10), rate_date: S.date(), source: S.string(80).nullable(), changed_by: S.bigint().nullable(), ...T() });
    const have = new Set((await qi.sequelize.query('SELECT code FROM currencies', { type: 'SELECT' })).map((r) => r.code));
    for (const [code, name, symbol, decimals, rate, source] of ROWS) {
      if (have.has(code)) continue;
      await qi.bulkInsert('currencies', [{ code, name, symbol, decimals, rate_to_usd: rate, rate_date: day, source, is_base: code === 'USD', status: 'Active', created_at: now, updated_at: now }]);
      await qi.bulkInsert('currency_rate_history', [{ code, rate_to_usd: rate, rate_date: day, source, created_at: now, updated_at: now }]);
    }
    // the old generic (mock-seeded, mislabelled) currency rows are replaced by the real master
    if (await S.hasTable('dataset_records')) await qi.sequelize.query("DELETE FROM dataset_records WHERE dataset = 'currencies'");
    // India is an operating country: make sure branches can be created there (their currency defaults to INR from the country)
    if (await S.hasTable('regional_countries')) await qi.sequelize.query("UPDATE regional_countries SET status = 'Active', currency = 'INR' WHERE iso2 = 'IN'");
    // admin-managed partner master data per country (business types, KYC document types); seeded lazily from the code defaults
    await S.create('partner_master_options', { id: S.id(), kind: S.string(20).index(), country: S.string(3).def('*').index(), code: S.string(60), name: S.string(160), required: S.boolean().def(false), status: S.string(10).def('Active'), sort: S.integer().def(100), ...T() });
    await S.index('partner_master_options', ['kind', 'country', 'code'], { unique: true, name: 'partner_master_unique' });
    // address details (building / landmark) on the customer address book
    await S.addColumns('customer_addresses', { building: S.string(160).nullable(), landmark: S.string(160).nullable() });
    // exchange rate used on an invoice is stored on the invoice
    await S.addColumns('invoices', { fx_base: S.string(3).nullable(), fx_rate: S.decimal(20, 10).nullable(), fx_rate_date: S.date().nullable(), fx_source: S.string(80).nullable(), amount_usd: S.decimal(16, 2).nullable() });
  },
  async down({ context: qi }) { const S = schema(qi); await S.dropColumns('invoices', ['fx_base', 'fx_rate', 'fx_rate_date', 'fx_source', 'amount_usd']); await S.drop('partner_master_options'); await S.drop('currency_rate_history'); await S.drop('currencies'); },
};
