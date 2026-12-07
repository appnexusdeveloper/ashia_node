'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class Lead extends Base {
}

module.exports = (sequelize) => {
  Lead.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    name: { type: D.STRING(255) },
    contact: { type: D.STRING(120) },
    source: { type: D.STRING(30) },
    est_value: { type: D.DECIMAL(12,2) },
    owner_id: { type: D.BIGINT },
    last_contact: { type: D.DATEONLY },
    stage: { type: D.STRING(20) },
  }, { sequelize, modelName: 'Lead', tableName: 'leads', paranoid: true });
  return Lead;
};
