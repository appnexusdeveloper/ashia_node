'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('transporters', { user_id: S.fk('users', { nullOnDelete: true }).nullable() });
    await S.addColumns('drivers', { transporter_id: S.fk('transporters', { nullOnDelete: true }).nullable() });
    // Everything a transporter submits from the Partner app (profile sections, documents, trip events, invoices, tickets ...): kind + JSON payload.
    await S.create('partner_records', {
      id: S.id(), transporter_id: S.fk('transporters').index(), scope: S.string(20).nullable(), ref_id: S.bigint().nullable().index(),
      kind: S.string(40).index(), status: S.string(30).nullable(), ref: S.string(80).nullable(), data: S.json().nullable(), ...S.timestamps(),
    });
  },
  async down({ context: qi }) { const S = schema(qi); await qi.dropTable('partner_records'); await S.dropColumns('drivers', ['transporter_id']); await S.dropColumns('transporters', ['user_id']); },
};
