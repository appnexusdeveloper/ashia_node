'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class Job extends Base {
}

module.exports = (sequelize) => {
  Job.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    queue: { type: D.STRING(255) },
    payload: { type: D.TEXT },
    attempts: { type: D.INTEGER },
    reserved_at: { type: D.INTEGER },
    available_at: { type: D.INTEGER },
    created_at: { type: D.INTEGER },
  }, { sequelize, modelName: 'Job', tableName: 'jobs', timestamps: false });
  return Job;
};
