'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class Cache extends Base {
}

module.exports = (sequelize) => {
  Cache.init({
    key: { type: D.STRING(255), primaryKey: true },
    value: { type: D.TEXT },
    expiration: { type: D.INTEGER },
  }, { sequelize, modelName: 'Cache', tableName: 'cache', timestamps: false });
  return Cache;
};
