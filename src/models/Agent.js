'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class Agent extends Base {
}

module.exports = (sequelize) => {
  Agent.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    code: { type: D.STRING(20) },
    name: { type: D.STRING(255) },
    country: { type: D.STRING(60) },
    routes: { type: D.INTEGER },
    commission_pct: { type: D.DECIMAL(4,1) },
    rating: { type: D.DECIMAL(2,1) },
    contract_ends: { type: D.DATEONLY },
    status: { type: D.STRING(20) },
  }, { sequelize, modelName: 'Agent', tableName: 'agents', paranoid: true });
  return Agent;
};
