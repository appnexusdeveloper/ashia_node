'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class Warehouse extends Base {
}

module.exports = (sequelize) => {
  Warehouse.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    name: { type: D.STRING(255) },
    city: { type: D.STRING(80) },
    capacity: { type: D.INTEGER },
    manager: { type: D.STRING(120) },
    type: { type: D.STRING(20) },
    status: { type: D.STRING(20) },
  }, { sequelize, modelName: 'Warehouse', tableName: 'warehouses', paranoid: true });
  return Warehouse;
};
