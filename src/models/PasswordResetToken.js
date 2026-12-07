'use strict';
const { DataTypes: D } = require('sequelize');
const Base = require('./_base');

class PasswordResetToken extends Base {
}

module.exports = (sequelize) => {
  PasswordResetToken.init({
    email: { type: D.STRING(255), primaryKey: true },
    token: { type: D.STRING(255) },
    created_at: { type: D.DATE },
  }, { sequelize, modelName: 'PasswordResetToken', tableName: 'password_reset_tokens', timestamps: true, updatedAt: false });
  return PasswordResetToken;
};
