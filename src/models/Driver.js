'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class Driver extends Base {
}

module.exports = (sequelize) => {
  Driver.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    code: { type: D.STRING(20) },
    name: { type: D.STRING(255) },
    phone: { type: D.STRING(40) },
    licence: { type: D.STRING(60) },
    rating: { type: D.DECIMAL(2,1) },
    status: { type: D.STRING(20) },
    user_id: { type: D.BIGINT },
    transporter_id: { type: D.BIGINT },
    branch_id: { type: D.BIGINT },
    vehicle_id: { type: D.BIGINT },
    verification_status: { type: D.STRING(20) },
    driver_type: { type: D.STRING(20) },
    main_driver_id: { type: D.BIGINT },
    driver_type_locked: { type: D.BOOLEAN, defaultValue: false },
  }, { sequelize, modelName: 'Driver', tableName: 'drivers', paranoid: true });
  return Driver;
};
