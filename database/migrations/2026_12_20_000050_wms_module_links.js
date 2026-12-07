'use strict';
const schema = require('../schema');

/** Smart WMS ↔ Bookings / Shipments / Transporters / Vehicles / Drivers: real nullable foreign keys on receipts and dispatches. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('wms_receipts', { booking_id: S.fk('bookings').nullable().index(), shipment_id: S.fk('shipments').nullable().index(), transporter_id: S.fk('transporters').nullable(), vehicle_id: S.fk('vehicles').nullable(), driver_id: S.fk('drivers').nullable() });
    await S.addColumns('wms_dispatches', { booking_id: S.fk('bookings').nullable().index(), transporter_id: S.fk('transporters').nullable(), vehicle_id: S.fk('vehicles').nullable(), driver_id: S.fk('drivers').nullable() });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.dropColumns('wms_receipts', ['booking_id', 'shipment_id', 'transporter_id', 'vehicle_id', 'driver_id']);
    await S.dropColumns('wms_dispatches', ['booking_id', 'transporter_id', 'vehicle_id', 'driver_id']);
  },
};
