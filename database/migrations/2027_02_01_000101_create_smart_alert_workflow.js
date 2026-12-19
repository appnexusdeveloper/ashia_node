'use strict';
const schema = require('../schema');

/** Smart-alert booking workflow: transporter locations, radius distributions + recipients, quotations, admin pricing/offer (separate booking / payment / payout statuses) and a pricing audit trail. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('transporters', {
      base_lat: S.decimal(10, 7).nullable(), base_lng: S.decimal(10, 7).nullable(),
      live_lat: S.decimal(10, 7).nullable(), live_lng: S.decimal(10, 7).nullable(), live_updated_at: S.timestamp().nullable(),
      alerts_opt_out: S.boolean().def(false),
    });
    await S.addColumns('booking_addresses', { latitude: S.decimal(10, 7).nullable(), longitude: S.decimal(10, 7).nullable() });
    await S.create('smart_alert_settings', { id: S.id(), name: S.string(60).unique(), value: S.string(255), ...S.timestamps() });
    await S.create('booking_distributions', {
      id: S.id(), booking_id: S.fk('bookings').index(), seq: S.uint().def(1), radius_km: S.decimal(8, 2), pickup_lat: S.decimal(10, 7), pickup_lng: S.decimal(10, 7),
      status: S.string(20).def('MATCHING'), matched_count: S.uint().def(0), notified_count: S.uint().def(0), quote_deadline: S.timestamp().nullable(),
      trigger_type: S.string(30).def('approval'), note: S.string(255).nullable(), created_by: S.bigint().nullable(), started_at: S.timestamp().nullable(), completed_at: S.timestamp().nullable(), ...S.timestamps(),
    });
    await S.index('booking_distributions', ['booking_id', 'seq'], { unique: true });
    await S.create('booking_distribution_recipients', {
      id: S.id(), distribution_id: S.fk('booking_distributions').index(), booking_id: S.bigint().index(), transporter_id: S.bigint().index(),
      distance_km: S.decimal(9, 3).nullable(), location_source: S.string(12).nullable(), location_updated_at: S.timestamp().nullable(),
      eligible: S.boolean().def(true), exclusion_reason: S.string(60).nullable(), status: S.string(14).def('CREATED'),
      sent_at: S.timestamp().nullable(), viewed_at: S.timestamp().nullable(), quoted_at: S.timestamp().nullable(), ...S.timestamps(),
    });
    await S.index('booking_distribution_recipients', ['distribution_id', 'transporter_id'], { unique: true });
    await S.create('smart_quotations', {
      id: S.id(), booking_id: S.bigint().index(), distribution_id: S.bigint().nullable(), transporter_id: S.bigint().index(), amount: S.decimal(14, 2), currency: S.string(3).def('XAF'),
      eta_days: S.uint().nullable(), valid_until: S.timestamp().nullable(), terms: S.string(500).nullable(), status: S.string(14).def('SUBMITTED'), ...S.timestamps(),
    });
    await S.index('smart_quotations', ['booking_id', 'transporter_id'], { unique: true });
    await S.create('booking_offers', {
      id: S.id(), booking_id: S.bigint().unique(), quotation_id: S.bigint().nullable(), transporter_id: S.bigint(), customer_price: S.decimal(14, 2), transporter_payout: S.decimal(14, 2),
      tax_amount: S.decimal(14, 2).def(0), margin_amount: S.decimal(14, 2), margin_pct: S.decimal(7, 2), exception_reason: S.string(255).nullable(),
      payment_policy: S.string(12).def('FULL'), advance_amount: S.decimal(14, 2).def(0), paid_amount: S.decimal(14, 2).def(0),
      customer_status: S.string(14).def('OFFERED'), booking_status: S.string(32).def('WAITING_FOR_CUSTOMER_ACCEPTANCE'), payment_status: S.string(20).def('UNPAID'), payout_status: S.string(12).def('PENDING'),
      payout_reference: S.string(80).nullable(), accepted_at: S.timestamp().nullable(), approved_by: S.bigint().nullable(), ...S.timestamps(),
    });
    await S.create('offer_payments', { id: S.id(), booking_id: S.bigint().index(), gateway_ref: S.string(80).unique(), amount: S.decimal(14, 2), status: S.string(12).def('VERIFIED'), ...S.timestamps() });
    await S.create('pricing_audit_logs', {
      id: S.id(), booking_id: S.bigint().index(), action: S.string(40), old_price: S.decimal(14, 2).nullable(), new_price: S.decimal(14, 2).nullable(), old_payout: S.decimal(14, 2).nullable(), new_payout: S.decimal(14, 2).nullable(),
      reason: S.string(255).nullable(), admin_id: S.bigint().nullable(), ...S.timestamps(),
    });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    for (const t of ['pricing_audit_logs', 'offer_payments', 'booking_offers', 'smart_quotations', 'booking_distribution_recipients', 'booking_distributions', 'smart_alert_settings']) await qi.dropTable(t).catch(() => {});
    await S.dropColumns('booking_addresses', ['latitude', 'longitude']).catch(() => {});
    await S.dropColumns('transporters', ['base_lat', 'base_lng', 'live_lat', 'live_lng', 'live_updated_at', 'alerts_opt_out']).catch(() => {});
  },
};
