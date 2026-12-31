'use strict';
/** Insurance details captured on an air freight booking. */
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) { await schema(qi).addColumns('af_shipments', { insurance: schema(qi).text().nullable() }); },
  async down({ context: qi }) { await schema(qi).dropColumns('af_shipments', ['insurance']); },
};
