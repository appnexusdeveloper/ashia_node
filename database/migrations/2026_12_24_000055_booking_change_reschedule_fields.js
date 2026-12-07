'use strict';
const schema = require('../schema');

/** Reschedule requests store their target, new date and slot as fields (not inside the reason text). */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('booking_changes', { target: S.string(12).nullable(), new_date: S.date().nullable(), slot: S.string(30).nullable() });
  },
  async down({ context: qi }) { await schema(qi).dropColumns('booking_changes', ['target', 'new_date', 'slot']); },
};
