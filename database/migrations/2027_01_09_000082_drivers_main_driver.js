'use strict';
/** co_driver drivers link to a main driver (drivers.id of the same transporter). */
module.exports = {
  async up({ context: qi }) { const t = await qi.describeTable('drivers'); if (!t.main_driver_id) await qi.addColumn('drivers', 'main_driver_id', { type: require('sequelize').DataTypes.BIGINT, allowNull: true }); },
  async down({ context: qi }) { await qi.removeColumn('drivers', 'main_driver_id'); },
};
