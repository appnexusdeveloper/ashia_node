'use strict';
const schema = require('../schema');

/** A fleet expense can name the vendor / service provider it is payable to (Vendors & Service Providers directory). */
module.exports = {
  async up({ context: qi }) { const S = schema(qi); await S.addColumns('vehicle_expenses', { vendor_id: S.fk('vendors', { nullOnDelete: true }).nullable() }); },
  async down({ context: qi }) { await schema(qi).dropColumns('vehicle_expenses', ['vendor_id']); },
};
