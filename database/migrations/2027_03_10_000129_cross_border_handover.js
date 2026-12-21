'use strict';
const schema = require('../schema');
/** Relay handover (SRS 6.4): one record joins two legs; completes only when both sides confirm. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('xb_leg_handovers', { id: S.id(), shipment_id: S.bigint().index(), from_leg_id: S.bigint(), to_leg_id: S.bigint(), location: S.string(160).nullable(), transfer_yard_id: S.bigint().nullable(), trailer_ref: S.string(60).nullable(), seals_before: S.string(120).nullable(), seals_after: S.string(120).nullable(), qty_given: S.integer().nullable(), qty_received: S.integer().nullable(), photos: S.text().nullable(), handover_code: S.string(8), giver_confirmed_at: S.timestamp().nullable(), receiver_confirmed_at: S.timestamp().nullable(), status: S.string(12).def('pending'), notes: S.string(255).nullable(), ...S.timestamps() });
  },
  async down({ context: qi }) { await qi.dropTable('xb_leg_handovers'); },
};
