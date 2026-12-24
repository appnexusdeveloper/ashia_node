'use strict';
const schema = require('../schema');
/** Quotation -> transporter bidding workflow: a separate transporter bid per booking (published only after the customer accepted the quotation), bid link on distributions and richer transporter quotations. Reuses booking_distributions / recipients (= bid invites) / smart_quotations (= transporter quotations). */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('transporter_bids', {
      id: S.id(), booking_id: S.fk('bookings').index(), seq: S.uint().def(1), status: S.string(32).def('BID_CREATED').index(), radius_km: S.decimal(8, 2).def(90), quote_deadline: S.timestamp().nullable(),
      vehicle_type: S.string(60).nullable(), min_capacity_kg: S.decimal(12, 2).nullable(), special_requirements: S.string(500).nullable(), eligibility_rules: S.string(500).nullable(), notes: S.string(500).nullable(),
      customer_quotation_id: S.bigint().nullable(), distribution_id: S.bigint().nullable(), eligible_count: S.uint().def(0), notified_count: S.uint().def(0),
      selected_quotation_id: S.bigint().nullable(), selected_transporter_id: S.bigint().nullable(), selected_at: S.timestamp().nullable(), selected_by: S.bigint().nullable(), selection_note: S.string(255).nullable(),
      published_at: S.timestamp().nullable(), closed_at: S.timestamp().nullable(), created_by: S.bigint().nullable(), ...S.timestamps(),
    });
    await S.index('transporter_bids', ['booking_id', 'seq'], { unique: true });
    await S.addColumns('booking_distributions', { bid_id: S.bigint().nullable() });
    await S.addColumns('smart_quotations', {
      bid_id: S.bigint().nullable(), additional_charges: S.decimal(14, 2).def(0), total: S.decimal(14, 2).nullable(), earliest_pickup_at: S.timestamp().nullable(),
      delivery_hours: S.uint().nullable(), vehicle_details: S.string(255).nullable(), comments: S.string(500).nullable(), version: S.uint().def(1), submitted_at: S.timestamp().nullable(), selection_key: S.string(60).nullable(),
    });
    await S.create('smart_quotation_versions', {
      id: S.id(), quotation_id: S.bigint().index(), version: S.uint(), amount: S.decimal(14, 2), additional_charges: S.decimal(14, 2).def(0), total: S.decimal(14, 2), snapshot: S.json().nullable(), ...S.timestamps(),
    });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await qi.dropTable('smart_quotation_versions').catch(() => {});
    await S.dropColumns('smart_quotations', ['bid_id', 'additional_charges', 'total', 'earliest_pickup_at', 'delivery_hours', 'vehicle_details', 'comments', 'version', 'submitted_at', 'selection_key']).catch(() => {});
    await S.dropColumns('booking_distributions', ['bid_id']).catch(() => {});
    await qi.dropTable('transporter_bids').catch(() => {});
  },
};
