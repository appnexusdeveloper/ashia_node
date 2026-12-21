'use strict';
const schema = require('../schema');
/** Per-country retention for personal data (passport/visa/licence numbers). */
module.exports = {
  async up({ context: qi }) { const S = schema(qi); await S.addColumns('xb_countries', { retention_days: S.integer().def(1825) }); await S.addColumns('xb_driver_docs', { purged_at: S.timestamp().nullable() }); },
  async down({ context: qi }) { const S = schema(qi); await S.dropColumns('xb_countries', ['retention_days']); await S.dropColumns('xb_driver_docs', ['purged_at']); },
};
