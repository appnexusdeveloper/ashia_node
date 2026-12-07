'use strict';
const schema = require('../schema');

/** Staff-facing fleet notifications (the existing `notifications` table is customer-only). dedupe_key keeps expiry reminders to one per document/period. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('fleet_notifications', {
      id: S.id(), type: S.string(40).index(), severity: S.string(10).def('info'), title: S.string(160), body: S.string(500).nullable(), vehicle_id: S.fk('vehicles', { nullOnDelete: true }).nullable().index(),
      dedupe_key: S.string(120).nullable().unique(), read_at: S.timestamp().nullable().index(), read_by: S.fk('users', { nullOnDelete: true }).nullable(), ...S.timestamps(),
    });
  },
  async down({ context: qi }) { await schema(qi).drop('fleet_notifications'); },
};
