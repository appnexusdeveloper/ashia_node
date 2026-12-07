'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    // Customer actions on a quotation (negotiate / revision request) for the admin team to review.
    await S.create('quote_events', {
      id: S.id(), quotation_id: S.fk('quotations').index(), kind: S.string(16), amount: S.decimal(14, 2).nullable(), note: S.string(255).nullable(), ...S.timestamps(),
    });
  },
  async down({ context: qi }) { await qi.dropTable('quote_events'); },
};
