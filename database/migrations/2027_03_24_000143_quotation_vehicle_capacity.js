'use strict';
const schema = require('../schema');
/** Transporter quotation: vehicle capacity entered in the app. */
module.exports = {
  async up({ context: qi }) { await schema(qi).addColumns('smart_quotations', { vehicle_capacity: schema(qi).string(40).nullable() }); },
  async down({ context: qi }) { await schema(qi).dropColumns('smart_quotations', ['vehicle_capacity']).catch(() => {}); },
};
