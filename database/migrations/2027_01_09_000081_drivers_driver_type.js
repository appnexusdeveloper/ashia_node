'use strict';
/** How the driver works with ASHIA: ashia_employed | partner | owner_operator | co_driver. Locked when a transporter set it. */
module.exports = {
  async up({ context: qi }) {
    const { DataTypes: D } = require('sequelize'); const t = await qi.describeTable('drivers');
    if (!t.driver_type) await qi.addColumn('drivers', 'driver_type', { type: D.STRING(20), allowNull: true });
    if (!t.driver_type_locked) await qi.addColumn('drivers', 'driver_type_locked', { type: D.BOOLEAN, allowNull: false, defaultValue: false });
  },
  async down({ context: qi }) { await qi.removeColumn('drivers', 'driver_type_locked'); await qi.removeColumn('drivers', 'driver_type'); },
};
