'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');
const ResolvesBranch = require('./Concerns/ResolvesBranch');

class Vehicle extends Base {
}

module.exports = (sequelize) => {
  Vehicle.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    plate: { type: D.STRING(20) },
    type: { type: D.STRING(60) },
    transporter_id: { type: D.BIGINT },
    capacity: { type: D.STRING(40) },
    location: { type: D.STRING(80) },
    status: { type: D.STRING(20) },
    branch_id: { type: D.BIGINT },
    verification_status: { type: D.STRING(20) },
  }, { sequelize, modelName: 'Vehicle', tableName: 'vehicles', paranoid: true });
  ResolvesBranch(Vehicle);
  return Vehicle;
};
