'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

/** No updated_at; created_at (datetime) defaults to now. subject() is the morphTo (async). */
class StatusHistory extends Base {
  /** morphTo('subject'): resolves the model named by subject_type ('App\\Models\\Shipment'). */
  async subject(options = {}) {
    const name = String(this.subject_type || '').split('\\').pop();
    const M = this.sequelize.models[name];
    return M ? M.findByPk(this.subject_id, { paranoid: false, ...options }) : null;
  }
}

module.exports = (sequelize) => {
  StatusHistory.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    subject_type: { type: D.STRING(255) },
    subject_id: { type: D.BIGINT },
    from_status: { type: D.STRING(30) },
    to_status: { type: D.STRING(30) },
    note: { type: D.STRING(255) },
    user_id: { type: D.BIGINT },
    created_at: { type: D.DATE, defaultValue: D.NOW },
  }, { sequelize, modelName: 'StatusHistory', tableName: 'status_histories', timestamps: false });
  return StatusHistory;
};
