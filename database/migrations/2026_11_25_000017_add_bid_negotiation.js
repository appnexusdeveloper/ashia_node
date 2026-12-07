'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('marketplace_bids', { counter_amount: S.decimal(14, 2).nullable(), rounds: S.integer().def(0) });
  },
  async down({ context: qi }) { await schema(qi).dropColumns('marketplace_bids', ['counter_amount', 'rounds']); },
};
