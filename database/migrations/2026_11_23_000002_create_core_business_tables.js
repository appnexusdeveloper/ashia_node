'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('customers', {
      id: S.id(), code: S.string(20).unique(), name: S.string(), phone: S.string(40).nullable(), city: S.string(80).nullable(),
      kyc_status: S.string(20).def('Pending'), status: S.string(20).def('Active'), ...S.timestamps(), ...S.softDeletes(),
    });
    await S.create('bookings', {
      id: S.id(), number: S.string(20).unique(), customer_id: S.fk('customers'), service: S.string(40), origin: S.string(80),
      destination: S.string(80), pickup_date: S.date(), amount: S.decimal(12, 2).def(0), status: S.string(20).def('Pending').index(),
      ...S.timestamps(), ...S.softDeletes(),
    });
    await S.create('shipments', {
      id: S.id(), number: S.string(20).unique(), booking_id: S.fk('bookings').nullable().unique(), customer_id: S.fk('customers'),
      service: S.string(40), origin: S.string(80), destination: S.string(80), eta: S.date().nullable(), value: S.decimal(12, 2).def(0),
      status: S.string(20).def('Pending').index(), delivered_at: S.timestamp().nullable(), ...S.timestamps(), ...S.softDeletes(),
    });
    await S.create('invoices', {
      id: S.id(), number: S.string(24).unique(), customer_id: S.fk('customers'), shipment_id: S.fk('shipments').nullable().unique(),
      issued_on: S.date(), due_on: S.date(), amount: S.decimal(12, 2), paid: S.decimal(12, 2).def(0), ...S.timestamps(), ...S.softDeletes(),
    });
  },
  async down({ context: qi }) { await schema(qi).drop('invoices', 'shipments', 'bookings', 'customers'); },
};
