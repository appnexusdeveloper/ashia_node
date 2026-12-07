'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) { await schema(qi).addColumns('marketplace_bids', { valid_until: schema(qi).timestamp().nullable() }); },
  async down({ context: qi }) { await schema(qi).dropColumns('marketplace_bids', ['valid_until']); },
};
