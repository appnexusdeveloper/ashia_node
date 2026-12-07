'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) { await schema(qi).addColumns('campaigns', { message: schema(qi).string(300).nullable() }); },
  async down({ context: qi }) { await schema(qi).dropColumns('campaigns', ['message']); },
};
