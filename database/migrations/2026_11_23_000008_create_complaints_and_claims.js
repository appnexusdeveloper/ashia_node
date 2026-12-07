'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('complaints', {
      id: S.id(), number: S.string(20).unique(), shipment_id: S.fk('shipments'), customer_id: S.fk('customers'), category: S.string(30),
      raised_on: S.date(), owner_id: S.fk('users').nullable(), status: S.string(20).def('Open').index(), ...S.timestamps(), ...S.softDeletes(),
    });
    await S.create('claims', {
      id: S.id(), number: S.string(20).unique(), shipment_id: S.fk('shipments'), customer_id: S.fk('customers'), type: S.string(30),
      claimed: S.decimal(12, 2), assessed: S.decimal(12, 2).nullable(), insurer: S.string(80).nullable(),
      status: S.string(20).def('Pending').index(), decided_by: S.fk('users').nullable(), ...S.timestamps(), ...S.softDeletes(),
    });
  },
  async down({ context: qi }) { await schema(qi).drop('claims', 'complaints'); },
};
