'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

/** Casts: allowance/bonus float. net() = round(allowance + bonus, 2). */
class DriverPayout extends Base {
  net() { return Math.round((this.allowance + this.bonus + Number.EPSILON) * 100) / 100; }
}

module.exports = (sequelize) => {
  DriverPayout.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    number: { type: D.STRING(20) },
    driver_id: { type: D.BIGINT },
    allowance: { type: D.DECIMAL(12,2), ...Base.floatAttr('allowance') },
    bonus: { type: D.DECIMAL(12,2), ...Base.floatAttr('bonus') },
    method: { type: D.STRING(30) },
    status: { type: D.STRING(20) },
    decided_by: { type: D.BIGINT },
  }, { sequelize, modelName: 'DriverPayout', tableName: 'driver_payouts', paranoid: true });
  return DriverPayout;
};
