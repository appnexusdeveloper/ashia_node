'use strict';
/** 'Award Pending Approval' (22) and 'Counteroffer Received' (21) did not fit varchar(20) on PostgreSQL (SQLite ignores the length). */
const TABLES = ['marketplace_loads', 'marketplace_bids', 'marketplace_awards'];
module.exports = {
  async up({ context: qi }) {
    const dialect = qi.sequelize.getDialect();
    if (dialect === 'sqlite') return; // length is not enforced
    for (const t of TABLES) {
      if (dialect === 'postgres') await qi.sequelize.query(`ALTER TABLE ${t} ALTER COLUMN status TYPE VARCHAR(40)`);
      else await qi.sequelize.query(`ALTER TABLE ${t} MODIFY status VARCHAR(40) NOT NULL`);
    }
  },
  async down() { /* widening is not reverted: shortening could truncate or fail on existing values */ },
};
