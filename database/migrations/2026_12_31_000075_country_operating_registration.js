'use strict';
const schema = require('../schema');

/** "Operating for transporter registration" toggle per country (Admin > Country Management). Seeded for the original 7 + India. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const cols = await qi.describeTable('countries'); if (!cols.operating_registration) await S.addColumns('countries', { operating_registration: S.boolean().def(false) });   // re-runnable
    await qi.sequelize.query("UPDATE countries SET operating_registration = :on WHERE iso2 IN ('TD','CM','CF','GA','CG','NE','NG','IN')", { replacements: { on: true } });
  },
  async down({ context: qi }) { const S = schema(qi); await S.dropColumns('countries', ['operating_registration']); },
};
