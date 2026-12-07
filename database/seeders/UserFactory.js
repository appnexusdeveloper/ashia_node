'use strict';
/** Port of database/factories/UserFactory.php (no faker dependency: deterministic-enough random names / unique safe emails). */
const crypto = require('crypto');
const { User } = require('../../src/models');

const FIRST = ['Amina', 'Jean', 'Marie', 'Paul', 'Grace', 'Samuel', 'Esther', 'Victor', 'Clarisse', 'Roger'];
const LAST = ['Mbarga', 'Nkoulou', 'Tchouaméni', 'Fotso', 'Ndiaye', 'Eto', 'Biya', 'Ngono', 'Mvondo', 'Kamga'];
let seq = 0;
let sharedPassword = null;

class UserFactory {
  /** The current password being used by the factory. */
  static async password() { return sharedPassword || (sharedPassword = await User.hashPassword('password')); }

  static async definition() {
    const f = FIRST[Math.floor(Math.random() * FIRST.length)];
    const l = LAST[Math.floor(Math.random() * LAST.length)];
    seq += 1;
    return {
      name: `${f} ${l}`,
      email: `${f}.${l}.${Date.now().toString(36)}${seq}@example.org`.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, ''),
      email_verified_at: new Date(),
      password: await UserFactory.password(),
      remember_token: crypto.randomBytes(8).toString('hex').slice(0, 10),
    };
  }

  /** Indicate that the model's email address should be unverified. */
  static async unverified(overrides = {}) { return { ...(await UserFactory.definition()), email_verified_at: null, ...overrides }; }

  static async make(overrides = {}) { return User.build({ ...(await UserFactory.definition()), ...overrides }); }
  static async create(overrides = {}) { return User.create({ ...(await UserFactory.definition()), ...overrides }); }
}

module.exports = UserFactory;
