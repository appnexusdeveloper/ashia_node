'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class Offer extends Base {
}

module.exports = (sequelize) => {
  Offer.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    code: { type: D.STRING(30) },
    description: { type: D.STRING(255) },
    usage_limit: { type: D.INTEGER },
    valid_until: { type: D.DATEONLY },
    status: { type: D.STRING(20) },
  }, { sequelize, modelName: 'Offer', tableName: 'offers', paranoid: true });
  return Offer;
};
