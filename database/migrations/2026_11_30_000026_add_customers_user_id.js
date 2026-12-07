'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    // Links a mobile-app user (account_type individual/company) to its customer record.
    await S.addColumns('customers', { user_id: S.bigint().nullable().index() });
  },
  async down({ context: qi }) { await schema(qi).dropColumns('customers', ['user_id']); },
};
