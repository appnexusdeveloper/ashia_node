'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('transporter_payouts', {
      id: S.id(), number: S.string(20).unique(), transporter_id: S.fk('transporters'), gross: S.decimal(12, 2),
      commission: S.decimal(12, 2).def(0), method: S.string(30), status: S.string(20).def('Pending').index(),
      decided_by: S.fk('users').nullable(), ...S.timestamps(), ...S.softDeletes(),
    });
    await S.addColumns('dispatches', { payout_id: S.fk('transporter_payouts', { nullOnDelete: true }) });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.dropColumns('dispatches', ['payout_id']);
    await S.drop('transporter_payouts');
  },
};
