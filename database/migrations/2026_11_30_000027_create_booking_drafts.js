'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    // Customer-app booking wizard state: one JSON document per draft, converted to a bookings row on submit.
    await S.create('booking_drafts', {
      id: S.id(), customer_id: S.fk('customers').index(), status: S.string(12).def('Draft').index(), data: S.json().nullable(),
      booking_id: S.bigint().nullable(), ...S.timestamps(),
    });
  },
  async down({ context: qi }) { await qi.dropTable('booking_drafts'); },
};
