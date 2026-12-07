'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class Vendor extends Base {
}

module.exports = (sequelize) => {
  Vendor.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    code: { type: D.STRING(20) },
    name: { type: D.STRING(255) },
    category: { type: D.STRING(30) },
    contact: { type: D.STRING(120) },
    rating: { type: D.DECIMAL(2,1) },
    status: { type: D.STRING(20) },
  }, { sequelize, modelName: 'Vendor', tableName: 'vendors', paranoid: true });
  return Vendor;
};
