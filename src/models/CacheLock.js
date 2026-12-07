'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class CacheLock extends Base {
}

module.exports = (sequelize) => {
  CacheLock.init({
    key: { type: D.STRING(255), primaryKey: true },
    owner: { type: D.STRING(255) },
    expiration: { type: D.INTEGER },
  }, { sequelize, modelName: 'CacheLock', tableName: 'cache_locks', timestamps: false });
  return CacheLock;
};
