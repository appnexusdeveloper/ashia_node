'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) { const S = schema(qi); await S.addColumns('business_categories', { order_fields: S.text().nullable() }); },
  async down({ context: qi }) { const S = schema(qi); await S.dropColumns('business_categories', ['order_fields']); },
};
