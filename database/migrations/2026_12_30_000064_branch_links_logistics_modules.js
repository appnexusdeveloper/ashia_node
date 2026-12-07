'use strict';
const schema = require('../schema');

/** Branch attribution for dispatch, load marketplace, international freight and import/export (derived from the linked shipment / booking / order). */
const TABLES = ['dispatches', 'marketplace_loads', 'marketplace_awards', 'air_freight_bookings', 'sea_freight_bookings', 'ie_freight_bookings', 'ie_clearances'];
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    for (const t of TABLES) { await S.addColumns(t, { branch_id: S.fk('branches', { nullOnDelete: true }) }); await S.index(t, 'branch_id'); }
    await require('../../src/services/BranchOps').attribute();
  },
  async down() {},
};
