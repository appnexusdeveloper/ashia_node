'use strict';
const schema = require('../schema');
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('agent_fx_rates', { id: S.id(), from_currency: S.string(3), to_currency: S.string(3), rate: S.decimal(16, 6), source: S.string(80), effective_date: S.date(), created_by: S.bigint().nullable(), ...S.timestamps() });
    await S.index('agent_fx_rates', ['from_currency', 'to_currency', 'effective_date'], { name: 'agent_fx_lookup' });
    await S.addColumns('bookings', { agent_id: S.bigint().nullable().index(), agent_agreement_id: S.bigint().nullable() });
  },
  async down({ context: qi }) { const S = schema(qi); await S.dropColumns('bookings', ['agent_agreement_id', 'agent_id']); await S.drop('agent_fx_rates'); },
};
