'use strict';
const schema = require('../schema');
/** Control tower (item 140): what Admin did about each trip exception (acknowledge, note, notify the customer), kept as an audit log. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('exception_actions', { id: S.id(), event_id: S.bigint().index(), booking_id: S.bigint().nullable().index(), action: S.string(20), note: S.string(500).nullable(), user_id: S.bigint().nullable(), user_name: S.string(120).nullable(), ...S.timestamps() });
  },
  async down({ context: qi }) { await qi.dropTable('exception_actions'); },
};
