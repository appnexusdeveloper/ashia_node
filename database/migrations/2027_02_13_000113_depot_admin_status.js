'use strict';
const schema = require('../schema');
/** Depot directory (item 143): Admin can verify or disable a transporter's depot. Disabled depots are ignored by route plans and geofence checks. */
module.exports = {
  async up({ context: qi }) { const S = schema(qi); await S.addColumns('partner_depots', { admin_status: S.string(12).def('Unverified'), admin_note: S.string(255).nullable(), admin_by: S.string(120).nullable(), admin_at: S.timestamp().nullable() }); },
  async down({ context: qi }) { await schema(qi).dropColumns('partner_depots', ['admin_status', 'admin_note', 'admin_by', 'admin_at']).catch(() => {}); },
};
