'use strict';
/** 'Additional Information Required' (31 chars) did not fit customers.kyc_status varchar(20) nor
 * customer_kyc_records.status varchar(30) on PostgreSQL, causing a 500 on KYC "Request Additional
 * Information" for both individual and corporate customers. customer_requests.kyc_status (30) is
 * widened too for the same reason, even though no current code path writes the long value there. */
const TABLES = [
  { table: 'customers', column: 'kyc_status' },
  { table: 'customer_kyc_records', column: 'status' },
  { table: 'customer_requests', column: 'kyc_status' },
];
module.exports = {
  async up({ context: qi }) {
    const dialect = qi.sequelize.getDialect();
    if (dialect === 'sqlite') return; // length is not enforced
    for (const { table, column } of TABLES) {
      if (dialect === 'postgres') await qi.sequelize.query(`ALTER TABLE ${table} ALTER COLUMN ${column} TYPE VARCHAR(40)`);
      else await qi.sequelize.query(`ALTER TABLE ${table} MODIFY ${column} VARCHAR(40)`);
    }
  },
  async down() { /* widening is not reverted: shortening could truncate or fail on existing values */ },
};
