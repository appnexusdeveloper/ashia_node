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
      let u;
      try { u = await m.User.findByPk(id); }
      catch (e) {
        // IAM migration (users.username etc.) not applied yet: load only the base columns so the portal keeps working until `npm run migrate` runs.
        if (!/column .* does not exist/i.test(String(e && e.message))) throw e;
        const iam = ['username', 'designation', 'department_id', 'user_type', 'account_status', 'failed_logins', 'locked_until', 'last_login_at', 'must_change_password', 'require_2fa', 'tfa_enabled', 'expires_at'];
        u = await m.User.findByPk(id, { attributes: { exclude: iam } });
      }
      if (u) {
        // IAM: suspended/deactivated/expired accounts and revoked/expired/idle sessions are signed out on the very next request
        let dead = false;
        try { const I = require('../services/Iam'); dead = (u.account_status && u.account_status !== 'active') || (u.expires_at && new Date(u.expires_at) < new Date()) || !(await I.sessionAlive(req)); } catch (_) { dead = false; }
        if (dead) { delete req.session.userId; req.session['2fa_ok'] = false; } else req.user = u;
      } else delete req.session.userId;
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
