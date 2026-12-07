'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('expenses', {
      id: S.id(), number: S.string(20).unique(), category: S.string(30).index(), user_id: S.fk('users'), // submitted by
      branch: S.string(80).nullable(), amount: S.decimal(12, 2), spent_on: S.date(), status: S.string(20).def('Pending').index(),
      decided_by: S.fk('users').nullable(), // approver / rejecter
      ...S.timestamps(), ...S.softDeletes(),
    });
  },
  async down({ context: qi }) { await schema(qi).drop('expenses'); },
};
