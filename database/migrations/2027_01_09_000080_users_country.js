'use strict';
/** Optional country (ISO-2, e.g. CM) sent by the mobile apps on register. */
module.exports = {
  async up({ context: qi }) {
    const t = await qi.describeTable('users');
    if (!t.country) await qi.addColumn('users', 'country', { type: require('sequelize').DataTypes.STRING(2), allowNull: true });
  },
  async down({ context: qi }) { await qi.removeColumn('users', 'country'); },
};
