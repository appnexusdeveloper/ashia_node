'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

/** Cast: data array (JSON). */
class DatasetRecord extends Base {
}

module.exports = (sequelize) => {
  DatasetRecord.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    dataset: { type: D.STRING(255) },
    position: { type: D.INTEGER },
    data: { type: D.JSON },
    created_by: { type: D.BIGINT },
    updated_by: { type: D.BIGINT },
  }, { sequelize, modelName: 'DatasetRecord', tableName: 'dataset_records', paranoid: true });
  return DatasetRecord;
};
