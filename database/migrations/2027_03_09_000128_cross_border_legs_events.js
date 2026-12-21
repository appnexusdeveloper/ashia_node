'use strict';
const schema = require('../schema');
/** Cross-border Phase 4: shipment legs, customs filings, border events (idempotent), rejected-event diagnostic log, border dwell. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const T = () => S.timestamps();
    await S.create('xb_shipment_legs', { id: S.id(), shipment_id: S.bigint().index(), booking_id: S.bigint().nullable(), seq: S.integer().def(1), leg_type: S.string(20), border_post_id: S.bigint().nullable(), from_location: S.string(120).nullable(), to_location: S.string(120).nullable(), transporter_id: S.bigint().nullable(), payout_amount: S.decimal(14, 2).nullable(), payout_currency: S.string(3).nullable(), status: S.string(14).def('planned'), last_milestone: S.string(30).nullable(), ...T() });
    await S.create('xb_customs_filings', { id: S.id(), shipment_id: S.bigint().index(), border_post_id: S.bigint().nullable(), type: S.string(10), responsible_party: S.string(20).def('broker'), broker_id: S.bigint().nullable(), reference: S.string(60).nullable(), status: S.string(12).def('pending'), rejection_reason: S.string(255).nullable(), release_receipt: S.string(120).nullable(), submitted_at: S.timestamp().nullable(), released_at: S.timestamp().nullable(), version: S.integer().def(1), ...T() });
    await S.create('xb_border_events', { id: S.id(), shipment_id: S.bigint().index(), leg_id: S.bigint().nullable(), type: S.string(30), border_post_id: S.bigint().nullable(), event_time: S.timestamp(), device_time: S.timestamp().nullable(), server_time: S.timestamp(), lat: S.decimal(10, 6).nullable(), lng: S.decimal(10, 6).nullable(), evidence: S.text().nullable(), actor: S.string(20).def('driver'), idempotency_key: S.string(80).unique(), ...T() });
    await S.create('xb_rejected_events', { id: S.id(), shipment_id: S.bigint().index(), type: S.string(30), reason: S.string(255), payload: S.text().nullable(), ...T() });
    await S.create('xb_border_dwell', { id: S.id(), shipment_id: S.bigint().index(), border_post_id: S.bigint().nullable(), side: S.string(8).def('export'), arrival_at: S.timestamp(), departure_at: S.timestamp().nullable(), hold_minutes: S.integer().def(0), ...T() });
  },
  async down({ context: qi }) { for (const t of ['xb_border_dwell', 'xb_rejected_events', 'xb_border_events', 'xb_customs_filings', 'xb_shipment_legs']) await qi.dropTable(t); },
};
