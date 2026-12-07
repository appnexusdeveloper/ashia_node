'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class BlockOverride extends Base {
}

module.exports = (sequelize) => {
  BlockOverride.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    block_key: { type: D.STRING(255) },
    data: { type: D.JSON },
  }, { sequelize, modelName: 'BlockOverride', tableName: 'block_overrides' });
  return BlockOverride;
};
