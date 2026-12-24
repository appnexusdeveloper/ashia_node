'use strict';
const schema = require('../schema');
/** Bidding: say WHY a transporter was excluded (e.g. "UP14TS2401 (Rigid truck): capacity 1,500 kg is below the 2,000 kg required.") next to the exclusion_reason code. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const cols = await qi.describeTable('booking_distribution_recipients');
    if (!cols.exclusion_detail) await S.addColumns('booking_distribution_recipients', { exclusion_detail: S.string(255).nullable() });
  },
  async down({ context: qi }) { await qi.removeColumn('booking_distribution_recipients', 'exclusion_detail').catch(() => {}); },
};
