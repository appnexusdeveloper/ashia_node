'use strict';
const schema = require('../schema');
/** Trip control: ONE canonical trip stage per booking (trip_state) plus its timeline (trip_stage_events). Admin moves, driver actions and transporter actions all write here, and every app reads the same stage. Idempotent: services/TripControl.js creates the tables on first use if they are missing. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const names = (await qi.showAllTables()).map((x) => (typeof x === 'string' ? x : x.tableName || x.name));
    if (!names.includes('trip_state')) {
      await S.create('trip_state', {
        id: S.id(), booking_id: S.bigint().index(), shipment_id: S.bigint().nullable(), stage: S.string(24).def('confirmed'), on_hold: S.boolean().def(false), hold_kind: S.string(12).nullable(), hold_reason: S.string(255).nullable(),
        pod_status: S.string(12).def('pending'), pos_lat: S.decimal(10, 7).nullable(), pos_lng: S.decimal(10, 7).nullable(), pos_label: S.string(160).nullable(), pos_set_at: S.timestamp().nullable(), pos_set_by: S.string(120).nullable(), ...S.timestamps(),
      });
      await S.index('trip_state', ['booking_id'], { unique: true });
    }
    if (!names.includes('trip_stage_events')) {
      await S.create('trip_stage_events', {
        id: S.id(), booking_id: S.bigint().index(), shipment_id: S.bigint().nullable(), kind: S.string(12).def('move'), from_stage: S.string(24).nullable(), stage: S.string(24), note: S.string(500).nullable(), location: S.string(160).nullable(),
        lat: S.decimal(10, 7).nullable(), lng: S.decimal(10, 7).nullable(), occurred_at: S.timestamp(), actor_type: S.string(14).def('admin'), actor_id: S.bigint().nullable(), actor_name: S.string(120).nullable(), ...S.timestamps(),
      });
    }
  },
  async down({ context: qi }) { const S = schema(qi); await S.drop('trip_stage_events').catch(() => {}); await S.drop('trip_state').catch(() => {}); },
};
