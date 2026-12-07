'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('customs_declarations', {
      id: S.id(), number: S.string(20).unique(), shipment_id: S.fk('shipments').unique(), border: S.string(80), broker: S.string(120).nullable(),
      duties: S.decimal(12, 2).def(0), submitted_on: S.date(), status: S.string(20).def('Pending').index(),
      decided_by: S.fk('users').nullable(), ...S.timestamps(), ...S.softDeletes(),
    });
  },
  async down({ context: qi }) { await schema(qi).drop('customs_declarations'); },
};
