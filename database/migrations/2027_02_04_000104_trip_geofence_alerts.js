'use strict';
const schema = require('../schema');
/** Route/geofence alert feed: wider event column (off_route, stopped_too_long, ...), depot optional, trip pings, per-transporter alert settings. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const pg = qi.sequelize.getDialect() === 'postgres';
    if (pg) { await qi.sequelize.query('ALTER TABLE geofence_events ALTER COLUMN event TYPE VARCHAR(24)'); await qi.sequelize.query('ALTER TABLE geofence_events ALTER COLUMN depot_id DROP NOT NULL'); }
    else { try { await qi.changeColumn('geofence_events', 'event', { type: require('sequelize').DataTypes.STRING(24), allowNull: false }); await qi.changeColumn('geofence_events', 'depot_id', { type: require('sequelize').DataTypes.BIGINT, allowNull: true }); } catch (e) { /* sqlite keeps the declared length */ } }
    await S.addColumns('geofence_events', { booking_id: S.bigint().nullable(), dispatch_id: S.bigint().nullable(), checkpoint_name: S.string(120).nullable(), minutes: S.uint().nullable(), note: S.string(255).nullable() });
    await S.create('trip_pings', {
      id: S.id(), dispatch_id: S.bigint().index(), driver_id: S.bigint().index(), captured_at: S.timestamp().index(), lat: S.decimal(10, 7), lng: S.decimal(10, 7), accuracy: S.decimal(8, 2).nullable(), speed: S.decimal(8, 2).nullable(), heading: S.decimal(6, 2).nullable(),
      is_mock: S.boolean().def(false), created_at: S.timestamp().nullable(),
    });
    await S.create('partner_geofence_settings', { id: S.id(), transporter_id: S.bigint().unique(), events: S.json().nullable(), quiet_hours: S.json().nullable(), ...S.timestamps() });
  },
  async down({ context: qi }) { for (const t of ['partner_geofence_settings', 'trip_pings']) await qi.dropTable(t).catch(() => {}); await schema(qi).dropColumns('geofence_events', ['booking_id', 'dispatch_id', 'checkpoint_name', 'minutes', 'note']).catch(() => {}); },
};
