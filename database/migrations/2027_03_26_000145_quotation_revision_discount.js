'use strict';
const schema = require('../schema');
/** Quotation discount on the total charges: { type: 'percent' | 'amount', value } plus the resulting amount (before tax). */
module.exports = {
  async up({ context: qi }) { const S = schema(qi); await S.addColumns('quotation_revisions', { discount: S.json().nullable(), discount_total: S.decimal(16, 2).nullable() }); },
  async down({ context: qi }) { await schema(qi).dropColumns('quotation_revisions', ['discount', 'discount_total']).catch(() => {}); },
};
