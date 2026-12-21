'use strict';

module.exports = {
  // Close open assignment rows that no longer match the driver's current vehicle (left open by older release paths).
  async up() {
    const { sequelize } = require('../../src/models');
    await sequelize.query('UPDATE driver_vehicle_assignments SET released_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE released_at IS NULL AND NOT EXISTS (SELECT 1 FROM drivers d WHERE d.id = driver_vehicle_assignments.driver_id AND d.vehicle_id = driver_vehicle_assignments.vehicle_id)');
  },
  async down() {},
};
