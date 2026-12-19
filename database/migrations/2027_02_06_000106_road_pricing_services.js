'use strict';
const schema = require('../schema');
/** One list of service codes for the app's Additional Services and the pricing engine: add the missing catalogue rows (editable in Admin). */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const t = new Date();
    const rows = await qi.sequelize.query("SELECT code FROM rp_facilities WHERE country='India'", { type: 'SELECT' }); const have = new Set(rows.map((r) => r.code));
    const add = [{ country: 'India', code: 'sms_alerts', name: 'SMS delivery alerts', basis: 'fixed', amount: 20, active: true, created_at: t, updated_at: t }].filter((r) => !have.has(r.code));
    if (add.length) await qi.bulkInsert('rp_facilities', add);
    await S.addColumns('bookings', { price_snapshot_id: S.string(30).nullable() });
  },
  async down() {},
};
