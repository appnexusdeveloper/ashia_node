'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class FailedJob extends Base {
}

module.exports = (sequelize) => {
  FailedJob.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    uuid: { type: D.STRING(255) },
    connection: { type: D.TEXT },
    queue: { type: D.TEXT },
    payload: { type: D.TEXT },
    exception: { type: D.TEXT },
    failed_at: { type: D.DATE },
  }, { sequelize, modelName: 'FailedJob', tableName: 'failed_jobs', timestamps: false });
  return FailedJob;
};
