'use strict';
/**
 * Illuminate\Auth\Access\Gate equivalent: Gate.define(ability, fn|[PolicyClass, method]); Gate.forUser(u).allows(ability, ...args).
 * `can(ability, ...args)` in views is Gate.forUser(req.user).allows(...).
 */
const { HttpError } = require('../utils/HttpError');

const abilities = new Map();

class Authorizer {
  constructor(user) { this.user = user || null; }
  _check(ability, args) {
    const def = abilities.get(ability);
    if (!def) return false;
    return !!def(this.user, ...args);
  }
  allows(ability, ...args) { return this._check(ability, args); }
  denies(ability, ...args) { return !this._check(ability, args); }
  can(ability, ...args) { return this._check(ability, args); }
  cannot(ability, ...args) { return !this._check(ability, args); }
  authorize(ability, ...args) {
    if (!this._check(ability, args)) throw new HttpError(403, 'This action is unauthorized.');
    return true;
  }
}

const Gate = {
  /** define('portal.write', [PortalPolicy, 'write']) or define(name, (user, ...args) => bool) */
  define(ability, callback) {
    if (Array.isArray(callback)) {
      const [Cls, method] = callback;
      const inst = typeof Cls === 'function' ? new Cls() : Cls;
      abilities.set(ability, (user, ...args) => inst[method](user, ...args));
    } else abilities.set(ability, callback);
  },
  has(ability) { return abilities.has(ability); },
  forUser(user) { return new Authorizer(user); },
  allows(user, ability, ...args) { return new Authorizer(user).allows(ability, ...args); },
  Authorizer,
};

module.exports = Gate;
