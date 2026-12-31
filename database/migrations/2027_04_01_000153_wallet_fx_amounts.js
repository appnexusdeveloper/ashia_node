'use strict';
const schema = require('../schema');

/** A wallet entry converted from another currency keeps the original amount and the rate used. Additive only. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('wallet_transactions', { original_amount: S.decimal(18, 2).nullable(), original_currency: S.string(3).nullable(), fx_rate: S.decimal(18, 6).nullable() });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.dropColumns('wallet_transactions', ['original_amount', 'original_currency', 'fx_rate']);
  },
};
