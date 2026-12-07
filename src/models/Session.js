'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class Session extends Base {
}

module.exports = (sequelize) => {
  Session.init({
    id: { type: D.STRING(255), primaryKey: true },
    user_id: { type: D.BIGINT },
    ip_address: { type: D.STRING(45) },
    user_agent: { type: D.TEXT },
    payload: { type: D.TEXT },
    last_activity: { type: D.INTEGER },
  }, { sequelize, modelName: 'Session', tableName: 'sessions', timestamps: false });
  return Session;
};
