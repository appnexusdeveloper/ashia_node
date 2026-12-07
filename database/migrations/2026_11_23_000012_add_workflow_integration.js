'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('bookings', {
      cargo_description: S.string(255).nullable(), weight_kg: S.decimal(10, 2).nullable(), pickup_address: S.string(255).nullable(),
      delivery_address: S.string(255).nullable(), approved_at: S.timestamp().nullable(),
    });
    await S.addColumns('shipments', {
      dispatched_at: S.timestamp().nullable(), receiver_name: S.string(120).nullable(), receiver_phone: S.string(40).nullable(),
      pod_path: S.string().nullable(), delivery_confirmed_by: S.fk('users', { nullOnDelete: true }),
    });
    await S.addColumns('dispatches', { transporter_id: S.fk('transporters').nullable(), dispatched_at: S.timestamp().nullable(), completed_at: S.timestamp().nullable() });
    // One immutable trail of status changes for bookings, shipments and dispatches (= tracking history).
    const made = await S.create('status_histories', {
      id: S.id(), subject_type: S.string(), subject_id: S.bigint(), from_status: S.string(30).nullable(), to_status: S.string(30),
      note: S.string().nullable(), user_id: S.fk('users', { nullOnDelete: true }), created_at: S.timestamp().def(S.CURRENT_TIMESTAMP),
    });
    if (made) await S.index('status_histories', ['subject_type', 'subject_id']);
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.drop('status_histories');
    await S.dropColumns('dispatches', ['transporter_id', 'dispatched_at', 'completed_at']);
    await S.dropColumns('shipments', ['delivery_confirmed_by', 'dispatched_at', 'receiver_name', 'receiver_phone', 'pod_path']);
    await S.dropColumns('bookings', ['cargo_description', 'weight_kg', 'pickup_address', 'delivery_address', 'approved_at']);
  },
};
