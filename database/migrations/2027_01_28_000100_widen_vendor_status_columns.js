'use strict';
/** 'Additional Information Required' (31) did not fit varchar(30) on PostgreSQL/MySQL (SQLite ignores the length). */
const COLS = [['vendors', 'status', "NOT NULL DEFAULT 'Pending'"], ['vendor_status_history', 'from_status', 'NULL'], ['vendor_status_history', 'to_status', 'NOT NULL']];
module.exports = {
  async up({ context: qi }) {
    const dialect = qi.sequelize.getDialect();
    if (dialect === 'sqlite') return; // length is not enforced
    for (const [t, c, rest] of COLS) {
      if (dialect === 'postgres') await qi.sequelize.query(`ALTER TABLE ${t} ALTER COLUMN ${c} TYPE VARCHAR(40)`);
      else await qi.sequelize.query(`ALTER TABLE ${t} MODIFY ${c} VARCHAR(40) ${rest}`);
    }
  },
  async down() { /* widening is not reverted: shortening could truncate or fail on existing values */ },
};
