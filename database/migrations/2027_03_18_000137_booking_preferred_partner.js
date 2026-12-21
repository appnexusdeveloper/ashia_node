'use strict';
const schema = require('../schema');
/** Customer's optional preferred partner (validated against Master Data > Partner Options by Country when chosen). Dispatch lists it first. */
module.exports = {
  async up({ context: qi }) { const S = schema(qi); await S.addColumns('bookings', { preferred_partner_id: S.bigint().nullable() }); },
  async down({ context: qi }) { const S = schema(qi); await S.dropColumns('bookings', ['preferred_partner_id']); },
};
