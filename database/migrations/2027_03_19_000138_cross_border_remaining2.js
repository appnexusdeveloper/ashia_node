'use strict';
const schema = require('../schema');
/** Trip checklist, positions, leg closure, document owner, encrypted consignee tax ID, hold reason sharing. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const T = () => S.timestamps();
    await S.create('xb_trip_checklist', { id: S.id(), shipment_id: S.bigint().index(), item: S.string(40), passed: S.boolean().def(true), photo_ref: S.string(255).nullable(), note: S.string(255).nullable(), actor: S.string(60).nullable(), ...T() });
    await S.create('xb_positions', { id: S.id(), shipment_id: S.bigint().index(), lat: S.decimal(10, 6), lng: S.decimal(10, 6), recorded_at: S.timestamp(), near_post_id: S.bigint().nullable(), ...T() });
    await S.addColumns('xb_shipment_legs', { closure_status: S.string(12).nullable(), closure_note: S.string(255).nullable() });
    await S.addColumns('xb_booking_documents', { owner_id: S.bigint().nullable() });
    await S.addColumns('bookings', { consignee_tax_id_enc: S.text().nullable() });
    await S.addColumns('xb_border_dwell', { hold_reason: S.string(255).nullable(), hold_shared: S.boolean().def(false) });
  },
  async down({ context: qi }) { const S = schema(qi); await S.dropColumns('xb_border_dwell', ['hold_reason', 'hold_shared']); await S.dropColumns('bookings', ['consignee_tax_id_enc']); await S.dropColumns('xb_booking_documents', ['owner_id']); await S.dropColumns('xb_shipment_legs', ['closure_status', 'closure_note']); await qi.dropTable('xb_positions'); await qi.dropTable('xb_trip_checklist'); },
};
