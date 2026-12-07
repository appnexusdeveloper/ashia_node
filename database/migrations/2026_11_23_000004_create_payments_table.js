'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('payments', {
      id: S.id(), number: S.string(20).unique(), invoice_id: S.fk('invoices'), customer_id: S.fk('customers'), method: S.string(30),
      amount: S.decimal(12, 2), fee: S.decimal(12, 2).def(0), paid_on: S.date(), status: S.string(20).def('Success').index(),
      ...S.timestamps(), ...S.softDeletes(),
    });
  },
  async down({ context: qi }) { await schema(qi).drop('payments'); },
};
