'use strict';
const schema = require('../schema');

/** Shared truck loading: 1 to 3 customer bookings on one trip. Additive only; full-truck bookings keep sharing_mode NULL. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('bookings', { sharing_mode: S.string(10).nullable(), date_flex_days: S.integer().nullable(), load_volume_m3: S.decimal(12, 3).nullable() });
    await S.addColumns('vehicles', { max_volume_m3: S.decimal(12, 3).nullable() });
    await S.create('shared_trips', {
      id: S.id(), transporter_id: S.bigint().index(), vehicle_id: S.bigint(), driver_id: S.bigint().index(), trip_date: S.date(),
      status: S.string(20), started_at: S.timestamp().nullable(), completed_at: S.timestamp().nullable(), ...S.timestamps(),
    });
    await S.create('shared_trip_bookings', {
      id: S.id(), trip_id: S.bigint().index(), booking_id: S.bigint().index(), weight_kg: S.decimal(12, 2), volume_m3: S.decimal(12, 3), packages: S.integer(),
      status: S.string(20), pickup_code: S.string(6), delivery_code: S.string(6), ...S.timestamps(),
    });
    await S.create('shared_trip_stops', {
      id: S.id(), trip_id: S.bigint().index(), booking_id: S.bigint(), type: S.string(10), seq: S.integer(), status: S.string(20), latitude: S.decimal(10, 7), longitude: S.decimal(10, 7),
      counted: S.integer().nullable(), count_note: S.string(255).nullable(), photo_path: S.string(255).nullable(), code_attempts: S.integer(), locked_until: S.timestamp().nullable(),
      arrived_at: S.timestamp().nullable(), done_at: S.timestamp().nullable(), ...S.timestamps(),
    });
    await S.create('shared_trip_events', {
      id: S.id(), trip_id: S.bigint().index(), booking_id: S.bigint().nullable(), action: S.string(255), actor: S.string(60), created_at: S.timestamp().nullable(),
    });
  },
  async down({ context: qi }) {
    for (const t of ['shared_trip_events', 'shared_trip_stops', 'shared_trip_bookings', 'shared_trips']) await qi.dropTable(t);
    const S = schema(qi);
    await S.dropColumns('bookings', ['sharing_mode', 'date_flex_days', 'load_volume_m3']);
    await S.dropColumns('vehicles', ['max_volume_m3']);
  },
};
