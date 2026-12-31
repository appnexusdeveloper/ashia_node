'use strict';
const schema = require('../schema');

/** Parcel & Express workflow (ASHIA_Parcel_Express_Workflow.pdf v3.0): quote lock, parcel status machine, events, hubs, settings. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const T = () => S.timestamps();
    await S.create('parcel_quotes', {
      id: S.id(), quote_ref: S.string(24).unique(), inputs: S.text(), pricing: S.text(), valid_until: S.timestamp(), ...T(),
    });
    await S.create('parcel_orders', {
      id: S.id(), booking_id: S.bigint().unique(), customer_id: S.bigint().index(), number: S.string(30).unique(),
      status: S.string(24).index(), prev_status: S.string(24).nullable(), level: S.string(12),
      amount: S.decimal(12, 2).def(0), currency: S.string(3), pricing: S.text().nullable(), promised_at: S.timestamp().nullable(),
      origin_hub: S.string(20).nullable(), destination_hub: S.string(20).nullable(), manifest_code: S.string(30).nullable().index(), current_hub: S.string(20).nullable(),
      transporter_id: S.bigint().nullable().index(), offered_to: S.bigint().nullable().index(), offer_deadline: S.timestamp().nullable(), tried: S.text().nullable(),
      driver_id: S.bigint().nullable().index(), run_code: S.string(30).nullable(), attempts: S.integer().def(0),
      hold_reason: S.string(255).nullable(), hold_owner: S.string(30).nullable(), hold_deadline: S.timestamp().nullable(),
      revised: S.text().nullable(), evidence: S.text().nullable(), otp_fallback: S.text().nullable(),
      refund_due: S.decimal(12, 2).def(0), refund_status: S.string(16).nullable(), refund_reference: S.string(60).nullable(),
      claim_status: S.string(12).nullable(), claim_note: S.string(255).nullable(), settlement_status: S.string(16).nullable(),
      paid_at: S.timestamp().nullable(), ...T(),
    });
    await S.create('parcel_events', {
      id: S.id(), parcel_id: S.bigint().index(), event_uid: S.string(80).nullable().unique(), from_status: S.string(24).nullable(), to_status: S.string(24).nullable(),
      action: S.string(40), actor_type: S.string(12), actor_id: S.bigint().nullable(), note: S.string(255).nullable(), data: S.text().nullable(), conflict: S.boolean().def(false), ...T(),
    });
    await S.create('parcel_hubs', { id: S.id(), code: S.string(20).unique(), name: S.string(80), city: S.string(80), active: S.boolean().def(true), ...T() });
    await S.create('parcel_settings', { id: S.id(), name: S.string(40).unique(), value: S.string(1000), ...T() });
  },
  async down({ context: qi }) { await schema(qi).drop('parcel_settings', 'parcel_hubs', 'parcel_events', 'parcel_orders', 'parcel_quotes'); },
};
