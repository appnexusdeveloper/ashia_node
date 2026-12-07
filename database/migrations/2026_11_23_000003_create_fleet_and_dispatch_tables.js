'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('transporters', {
      id: S.id(), code: S.string(20).unique(), name: S.string().unique(), country: S.string(60).nullable(),
      rating: S.decimal(2, 1).def(0), status: S.string(20).def('Active').index(), ...S.timestamps(), ...S.softDeletes(),
    });
    await S.create('vehicles', {
      id: S.id(), plate: S.string(20).unique(), type: S.string(60), transporter_id: S.fk('transporters').nullable(),
      capacity: S.string(40).nullable(), location: S.string(80).nullable(), status: S.string(20).def('Available').index(),
      ...S.timestamps(), ...S.softDeletes(),
    });
    await S.create('drivers', {
      id: S.id(), code: S.string(20).unique(), name: S.string(), phone: S.string(40).nullable(), licence: S.string(60).nullable(),
      rating: S.decimal(2, 1).def(0), status: S.string(20).def('Available').index(), ...S.timestamps(), ...S.softDeletes(),
    });
    await S.create('dispatches', {
      id: S.id(), shipment_id: S.fk('shipments').unique(), vehicle_id: S.fk('vehicles').nullable(), driver_id: S.fk('drivers').nullable(),
      status: S.string(20).def('Pending').index(), ...S.timestamps(),
    });
  },
  async down({ context: qi }) { await schema(qi).drop('dispatches', 'drivers', 'vehicles', 'transporters'); },
};
