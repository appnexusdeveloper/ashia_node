'use strict';
const schema = require('../schema');

/** GPS tracker registry: a device is bound to a vehicle (and optionally a driver). Positions are never invented - last_* columns are set only by the machine feed. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('driver_gps_devices', {
      id: S.id(), device_id: S.string(60).unique(), imei: S.string(30).nullable(), vehicle_id: S.fk('vehicles', { nullOnDelete: true }).nullable().index(), driver_id: S.fk('drivers', { nullOnDelete: true }).nullable().index(),
      status: S.string(16).def('Active').index(), last_seen_at: S.timestamp().nullable(), last_latitude: S.decimal(10, 6).nullable(), last_longitude: S.decimal(10, 6).nullable(), last_speed: S.decimal(8, 2).nullable(), note: S.string(255).nullable(),
      ...S.timestamps(), ...S.softDeletes(),
    });
  },
  async down({ context: qi }) { await schema(qi).drop('driver_gps_devices'); },
};
