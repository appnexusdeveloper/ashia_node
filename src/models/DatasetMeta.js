'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class DatasetMeta extends Base {
}

module.exports = (sequelize) => {
  DatasetMeta.init({
    dataset: { type: D.STRING(255), primaryKey: true },
    seeded_at: { type: D.DATE },
  }, { sequelize, modelName: 'DatasetMeta', tableName: 'dataset_meta', timestamps: false });
  return DatasetMeta;
};
