'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class Commission extends Base {
}

module.exports = (sequelize) => {
  Commission.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    number: { type: D.STRING(20) },
    agent_id: { type: D.BIGINT },
    period: { type: D.STRING(20) },
    shipments: { type: D.INTEGER },
    amount: { type: D.DECIMAL(12,2) },
    due_on: { type: D.DATEONLY },
    status: { type: D.STRING(20) },
    decided_by: { type: D.BIGINT },
  }, { sequelize, modelName: 'Commission', tableName: 'commissions', paranoid: true });
  return Commission;
};
