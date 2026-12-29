'use strict';
/** One-off security sign-out: a database backup with session data was exposed. Every web and app user signs in again. */
module.exports = {
  async up({ context: qi }) {
    await qi.sequelize.query('DELETE FROM sessions');
    await qi.sequelize.query('UPDATE api_refresh_tokens SET revoked_at = :n WHERE revoked_at IS NULL', { replacements: { n: new Date() } });
  },
  async down() { /* sessions cannot be restored */ },
};
