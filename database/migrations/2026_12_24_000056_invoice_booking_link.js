'use strict';
const schema = require('../schema');

/** An invoice raised for an accepted quote belongs to a booking (no shipment exists yet); paying it confirms the booking. */
module.exports = {
  async up({ context: qi }) { const S = schema(qi); await S.addColumns('invoices', { booking_id: S.fk('bookings', { nullOnDelete: true }).nullable().index() }); },
  async down({ context: qi }) { await schema(qi).dropColumns('invoices', ['booking_id']); },
};
