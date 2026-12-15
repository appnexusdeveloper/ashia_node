'use strict';
const { DataTypes: D } = require('sequelize');
const bcrypt = require('bcryptjs');
const Base = require('./_base');

const ROUNDS = Number(process.env.BCRYPT_ROUNDS || 12);
const isHashed = (v) => typeof v === 'string' && /^\$2[abxy]\$\d{2}\$.{53}$/.test(v);

/**
 * Port of App\Models\User (Authenticatable).
 *  - fillable: name,email,role,is_active,branch_id,password (Sequelize has no mass-assignment guard; callers pass what they want)
 *  - hidden: password, remember_token  (removed by toJSON())
 *  - casts: email_verified_at datetime, password 'hashed' -> beforeSave hook hashes any non-bcrypt value with bcryptjs (rounds 12)
 *  - User.ABILITIES role -> abilities; user.hasAbility(ability)
 *  - User.hashPassword(plain) / user.checkPassword(plain) (accepts Laravel $2y$ hashes)
 */
class User extends Base {
  /** Role -> abilities. write = create/edit, delete = remove, admin = settings/users. */
  static get ABILITIES() {
    return {
      super_admin: ['read', 'write', 'delete', 'admin'],
      admin: ['read', 'write', 'delete'],
      manager: ['read', 'write'],
      viewer: ['read'],
    };
  }

  hasAbility(ability) {
    const list = Object.prototype.hasOwnProperty.call(User.ABILITIES, this.role) ? User.ABILITIES[this.role] : [];
    return list.includes(ability);
  }

  static hashPassword(plain) { return bcrypt.hash(String(plain), ROUNDS); }
  static isHashed(v) { return isHashed(v); }

  /** Laravel's $2y$ prefix is the same algorithm as $2a$/$2b$. */
  checkPassword(plain) {
    const h = String(this.getDataValue('password') || '').replace(/^\$2y\$/, '$2a$');
    return bcrypt.compare(String(plain), h);
  }

  toJSON() {
    const o = { ...super.toJSON() };
    delete o.password;
    delete o.remember_token;
    return o;
  }
}

module.exports = (sequelize) => {
  User.init({
    id: { type: D.BIGINT, primaryKey: true, autoIncrement: true },
    name: { type: D.STRING(255) },
    email: { type: D.STRING(255) },
    email_verified_at: { type: D.DATE },
    phone_verified_at: { type: D.DATE },
    password: { type: D.STRING(255) },
    remember_token: { type: D.STRING(100) },
    role: { type: D.STRING(40) },
    is_active: { type: D.BOOLEAN },
    branch_id: { type: D.BIGINT },
    phone: { type: D.STRING(30) },
    partner_id: { type: D.BIGINT },
    partner_status: { type: D.STRING(20) },
    locale: { type: D.STRING(10) },
    country: { type: D.STRING(2) },
    account_type: { type: D.STRING(30) },
  }, { sequelize, modelName: 'User', tableName: 'users' });

  // 'hashed' cast: hash on assignment unless the value is already a bcrypt hash.
  User.addHook('beforeSave', 'hashedCast', async (user) => {
    if (user.changed('password')) {
      const v = user.getDataValue('password');
      if (v !== null && v !== undefined && !isHashed(v)) user.setDataValue('password', await User.hashPassword(v));
    }
  });
  return User;
};
