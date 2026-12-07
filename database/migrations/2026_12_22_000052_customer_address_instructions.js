'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const cols = await qi.describeTable('customer_addresses');
    if (!cols.instructions) await schema(qi).addColumns('customer_addresses', { instructions: schema(qi).string(500).nullable() });
  },
  async down({ context: qi }) { await schema(qi).dropColumns('customer_addresses', ['instructions']); },
};
