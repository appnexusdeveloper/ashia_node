'use strict';
/** Port of app/Http/Middleware/EnsureAbility.php. Usage: ensureAbility('write') => Gate 'portal.write'. Server-side RBAC for mutating routes. */
const Gate = require('../policies/gate');
const { HttpError } = require('../utils/HttpError');

module.exports = function ensureAbility(ability) {
  return function canDo(req, res, next) {
    const u = req.user;
    if (!u || !u.is_active || !Gate.forUser(u).allows('portal.' + ability)) {
      if (req.expectsJson()) return res.status(403).json({ message: 'You do not have permission to do this.' });
      return next(new HttpError(403, 'You do not have permission to perform this action.'));
    }
    return next();
  };
};
