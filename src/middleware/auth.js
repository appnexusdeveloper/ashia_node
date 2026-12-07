'use strict';
/**
 * Authentication: `loadUser` (Auth guard: session -> req.user) and `auth` (Laravel 'auth' middleware).
 * Models come from ../models (another agent); without them the app answers 503 with a clear message.
 */
const registry = require('../routes/registry');

function models() {
  try { return require('../models'); } catch (err) { if (err.code === 'MODULE_NOT_FOUND' && /models/.test(err.message)) return null; throw err; }
}

/** Resolve the signed-in user for this request (req.user = model instance or null). */
async function loadUser(req, res, next) {
  req.user = null;
  const id = req.session && req.session.userId;
  if (id) {
    const m = models();
    if (m && m.User) {
      const u = await m.User.findByPk(id);
      if (u) req.user = u; else delete req.session.userId;
    }
  }
  next();
}

/** ->middleware('auth'): guests are redirected to the login route (JSON/XHR gets 401). */
function auth(req, res, next) {
  if (req.user) return next();
  if (req.expectsJson()) return res.status(401).json({ message: 'Unauthenticated.' });
  return res.redirect(registry.route('login', {}, true, req));
}

module.exports = { loadUser, auth, models };
