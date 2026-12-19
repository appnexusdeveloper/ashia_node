'use strict';
const { DataTypes: D } = require('sequelize');
const { User } = require('./User');

/** Customer / driver / partner mobile-app account (table `app_accounts`). Same behaviour as User (password hashing, checkPassword) but never listed with portal staff. */
class AppUser extends User {}

module.exports = (sequelize) => {
  AppUser.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    name: { type: D.STRING(255) }, email: { type: D.STRING(255) }, email_verified_at: { type: D.DATE }, phone_verified_at: { type: D.DATE }, firebase_verified_at: { type: D.DATE },
    password: { type: D.STRING(255) }, remember_token: { type: D.STRING(100) }, role: { type: D.STRING(40) }, is_active: { type: D.BOOLEAN }, branch_id: { type: D.BIGINT },
    phone: { type: D.STRING(30) }, partner_id: { type: D.BIGINT }, partner_status: { type: D.STRING(20) }, locale: { type: D.STRING(10) }, country: { type: D.STRING(2) },
    account_type: { type: D.STRING(30) }, scope_transporter_id: { type: D.BIGINT },
  }, { sequelize, modelName: 'AppUser', tableName: 'app_accounts' });
  AppUser.addHook('beforeSave', 'hashedCast', async (u) => {
    if (u.changed('password')) { const v = u.getDataValue('password'); if (v !== null && v !== undefined && !User.isHashed(v)) u.setDataValue('password', await User.hashPassword(v)); }
  });
  return AppUser;
};
