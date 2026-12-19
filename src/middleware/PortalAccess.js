'use strict';
/** Port of app/Http/Middleware/PortalAccess.php. */
const Gate = require('../policies/gate');
const registry = require('../routes/registry');

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS', 'TRACE']);

module.exports = async function portalAccess(req, res, next) {
  const u = req.user;
  if (u && !u.is_active) {
    req.logout();
    await req.invalidateSession();
    req.regenerateToken();
    req.withErrors({ email: 'Your account is disabled.' });
    return res.redirect(registry.route('login', {}, true, req));
  }
  if (u && req.session['2fa_ok'] !== true) {
    if (process.env.APP_ENV === 'local') console.log(`[auth] ${req.method} ${req.originalUrl} -> /2fa (session ${String(req.sessionID).slice(0, 8)} not 2FA-verified)`);
  }
  if (u && req.session['2fa_ok'] !== true) return res.redirect(registry.route('2fa', {}, true, req));
  if (u && SAFE.has(req.method) && req.accepts('html') && !/^\/(admin\/users\/security-policies|admin\/iam-api|api\/|logout)/.test(req.originalUrl)) {
    try { const I = require('../services/Iam'); const st = await I.tfaStatus(u.id); if (st.required && !st.enabled && (I.can(u, 'users', 'view'))) return res.redirect('/admin/users/security-policies?enrol=1'); } catch (_) { /* never block on lookup failure */ }
  }
  const gate = Gate.forUser(u);
  if (!SAFE.has(req.method) && !gate.allows('portal.write')) return res.status(403).render('auth/denied', { code: 403 });
  const module = req.params && req.params.module;
  if (module && !gate.allows('portal.view-module', module)) return res.status(403).render('auth/denied', { code: 403 });
  return next();
};
