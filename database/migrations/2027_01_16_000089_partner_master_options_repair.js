'use strict';
const schema = require('../schema');

/** Repair: migration 000087 gained partner_master_options after it had already run on some databases. Idempotent. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const T = () => S.timestamps();
    if (!(await S.hasTable('partner_master_options'))) {
      await S.create('partner_master_options', { id: S.id(), kind: S.string(20).index(), country: S.string(3).def('*').index(), code: S.string(60), name: S.string(160), required: S.boolean().def(false), status: S.string(10).def('Active'), sort: S.integer().def(100), ...T() });
      await S.index('partner_master_options', ['kind', 'country', 'code'], { unique: true, name: 'partner_master_unique' });
    }
    if (!(await S.hasColumn('customer_addresses', 'building'))) await S.addColumns('customer_addresses', { building: S.string(160).nullable() });
    if (!(await S.hasColumn('customer_addresses', 'landmark'))) await S.addColumns('customer_addresses', { landmark: S.string(160).nullable() });
    if (!(await S.hasColumn('invoices', 'fx_base'))) await S.addColumns('invoices', { fx_base: S.string(3).nullable(), fx_rate: S.decimal(20, 10).nullable(), fx_rate_date: S.date().nullable(), fx_source: S.string(80).nullable(), amount_usd: S.decimal(16, 2).nullable() });
  },
  async down() { /* repair only */ },
};
