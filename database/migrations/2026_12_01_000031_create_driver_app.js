'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('drivers', { user_id: S.fk('users', { nullOnDelete: true }).nullable() });
    // One row per driver-app record: inspections, expenses, incidents, events, pings, documents, messages, tickets, requests ... keyed by `kind`.
    await S.create('driver_records', {
      id: S.id(), driver_id: S.fk('drivers').index(), dispatch_id: S.fk('dispatches').nullable().index(), kind: S.string(40).index(),
      status: S.string(30).nullable(), ref: S.string(80).nullable(), data: S.json().nullable(), ...S.timestamps(),
    });
  },
  async down({ context: qi }) { const S = schema(qi); await qi.dropTable('driver_records'); await S.dropColumns('drivers', ['user_id']); },
};
