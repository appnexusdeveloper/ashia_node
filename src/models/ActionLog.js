'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class ActionLog extends Base {
}

module.exports = (sequelize) => {
  ActionLog.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    user_id: { type: D.BIGINT },
    label: { type: D.STRING(255) },
    page: { type: D.STRING(255) },
    context: { type: D.STRING(255) },
    event: { type: D.STRING(30) },
  }, { sequelize, modelName: 'ActionLog', tableName: 'action_log' });
  return ActionLog;
};
