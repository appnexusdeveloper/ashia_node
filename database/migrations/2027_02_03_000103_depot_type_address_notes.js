'use strict';
const schema = require('../schema');
/** Depot type (yard, hub, fuel, border, customer, parking, other), address and notes. */
module.exports = {
  async up({ context: qi }) { const S = schema(qi); await S.addColumns('partner_depots', { type: S.string(12).def('yard'), address: S.string(255).nullable(), notes: S.string(500).nullable() }); },
  async down({ context: qi }) { await schema(qi).dropColumns('partner_depots', ['type', 'address', 'notes']).catch(() => {}); },
};
