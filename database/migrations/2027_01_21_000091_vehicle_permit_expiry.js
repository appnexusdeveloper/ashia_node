'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('vehicles', { permit_expiry: S.date().nullable() });
    // backfill expiries already uploaded from the Transporter app
    try {
      const { sequelize } = require('../../src/models'); const PA = require('../../src/services/PartnerAppAdmin');
      const ids = await sequelize.query("SELECT DISTINCT ref_id FROM partner_records WHERE scope='vehicle' AND kind='vehicle_document' AND ref_id IS NOT NULL", { type: 'SELECT' });
      for (const r of ids) await PA.syncVehicleExpiries(r.ref_id);
    } catch (_) { /* best effort */ }
  },
  async down({ context: qi }) { await schema(qi).dropColumns('vehicles', ['permit_expiry']); },
};
