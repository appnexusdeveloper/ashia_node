'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class Campaign extends Base {
}

module.exports = (sequelize) => {
  Campaign.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    name: { type: D.STRING(255) },
    channel: { type: D.STRING(30) },
    audience: { type: D.INTEGER },
    starts_on: { type: D.DATEONLY },
    status: { type: D.STRING(20) },
  }, { sequelize, modelName: 'Campaign', tableName: 'campaigns', paranoid: true });
  return Campaign;
};
