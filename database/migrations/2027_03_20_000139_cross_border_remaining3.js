'use strict';
const schema = require('../schema');
/** FX settings per currency, country timezone, event signature flag. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const T = () => S.timestamps();
    await S.create('xb_fx_settings', { id: S.id(), currency: S.string(3).unique(), rate_source: S.string(60).nullable(), validity_days: S.integer().def(3), rounding: S.string(10).def('half_up'), ...T() });
    await S.addColumns('xb_countries', { timezone: S.string(60).nullable() });
    await S.addColumns('xb_border_events', { signature_valid: S.boolean().nullable() });
  },
  async down({ context: qi }) { const S = schema(qi); await S.dropColumns('xb_border_events', ['signature_valid']); await S.dropColumns('xb_countries', ['timezone']); await qi.dropTable('xb_fx_settings'); },
};
