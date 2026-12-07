'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    // Generic per-customer JSON records for small customer-app features (contacts, data requests, emergency contact, exceptions, corporate users/branches ...).
    await S.create('customer_records', {
      id: S.id(), customer_id: S.fk('customers').index(), kind: S.string(30).index(), ref: S.string(40).nullable().index(),
      status: S.string(20).nullable(), data: S.json().nullable(), ...S.timestamps(), ...S.softDeletes(),
    });
  },
  async down({ context: qi }) { await qi.dropTable('customer_records'); },
};
