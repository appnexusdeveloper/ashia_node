'use strict';
const schema = require('../schema');
/** R41: the pre-trip inspection of a smart-alert booking is done by the transporter's team and reviewed (approved / rejected) by Admin. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('booking_inspections', {
      id: S.id(), booking_id: S.bigint().index(), transporter_id: S.bigint().index(), vehicle_id: S.bigint().nullable(), driver_id: S.bigint().nullable(), status: S.string(12).def('submitted').index(),
      checklist: S.text().nullable(), odometer: S.decimal(12, 1).nullable(), fuel_level: S.decimal(5, 1).nullable(), fuel_added: S.decimal(8, 1).nullable(), notes: S.text().nullable(), declaration: S.boolean().def(false),
      photos: S.text().nullable(), submitted_at: S.timestamp().nullable(), reviewed_by: S.string(120).nullable(), review_note: S.string(500).nullable(), reviewed_at: S.timestamp().nullable(), ...S.timestamps(),
    });
  },
  async down({ context: qi }) { await qi.dropTable('booking_inspections'); },
};
