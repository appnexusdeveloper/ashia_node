'use strict';
const schema = require('../schema');
/** Each service the customer ticked (insurance, tracking, SMS alerts ...) saved on the booking as its own priced line, so Admin and the transporter can see it. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('booking_services', { id: S.id(), booking_id: S.bigint().index(), code: S.string(40), name: S.string(120), amount: S.decimal(14, 2).def(0), currency: S.string(3).nullable(), rule: S.string(120).nullable(), note: S.string(255).nullable(), snapshot_id: S.string(30).nullable(), ...S.timestamps() });
  },
  async down({ context: qi }) { await qi.dropTable('booking_services').catch(() => {}); },
};
