'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class JobBatch extends Base {
}

module.exports = (sequelize) => {
  JobBatch.init({
    id: { type: D.STRING(255), primaryKey: true },
    name: { type: D.STRING(255) },
    total_jobs: { type: D.INTEGER },
    pending_jobs: { type: D.INTEGER },
    failed_jobs: { type: D.INTEGER },
    failed_job_ids: { type: D.TEXT },
    options: { type: D.TEXT },
    cancelled_at: { type: D.INTEGER },
    created_at: { type: D.INTEGER },
    finished_at: { type: D.INTEGER },
  }, { sequelize, modelName: 'JobBatch', tableName: 'job_batches', timestamps: false });
  return JobBatch;
};
