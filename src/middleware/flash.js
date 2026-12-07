'use strict';
/**
 * Request helpers + Laravel flash-session semantics.
 *   - req.all()/input()/only()/boolean()/expectsJson()/validate()
 *   - flash: data written with req.flash(k, v) is visible on the NEXT request only (aged at the start of every request,
 *     like Illuminate\Session\Store::ageFlashData()).
 *   - req.withErrors / req.withInput / res.back() / res.backWith() = redirect()->back()->with*()
 *   - session lifecycle: req.regenerateSession(), req.invalidateSession(), req.regenerateToken(), req.login(), req.logout()
 */
const { expectsJson } = require('../helpers/http');
const { make, ValidationError, toBoolean } = require('../validators/Validator');
const registry = require('../routes/registry');

const DONT_FLASH = ['current_password', 'password', 'password_confirmation'];

const promisify = (fn, ctx) => new Promise((resolve, reject) => fn.call(ctx, (err) => (err ? reject(err) : resolve())));

function middleware(req, res, next) {
  // ---- input helpers
  const bodyObj = () => (req.body && typeof req.body === 'object' ? req.body : {});
  req.all = () => ({ ...(req.query || {}), ...bodyObj() });
  req.input = (key, def = null) => { if (key === undefined) return req.all(); const v = req.all()[key]; return v === undefined ? def : v; };
  req.only = (...keys) => { const src = req.all(); const o = {}; for (const k of keys.flat()) if (k in src) o[k] = src[k]; return o; };
  req.except = (...keys) => { const o = { ...req.all() }; for (const k of keys.flat()) delete o[k]; return o; };
  req.boolean = (key, def = false) => { const v = req.all()[key]; return v === undefined ? def : toBoolean(v); };
  req.expectsJson = () => expectsJson(req);
  req.validate = (rules, messages = {}, attributes = {}) => {
    const r = make(req.all(), rules, messages, attributes);
    if (r.fails) throw new ValidationError(r.errors);
    return r.validated;
  };

  // ---- flash
  const sess = req.session;
  if (sess) {
    const f = sess._flash;
    if (f) { sess._flash = { old: f.new || {}, new: {} }; } // age
    req.flashData = () => (req.session && req.session._flash && req.session._flash.old) || {};
    req.flash = (key, value) => {
      if (!req.session) return;
      const fl = req.session._flash || (req.session._flash = { old: {}, new: {} });
      fl.new = fl.new || {};
      fl.new[key] = value;
      req.session._flash = fl; // mark modified
    };
    req.reflash = () => { const fl = req.session._flash; if (fl) { fl.new = { ...fl.old, ...fl.new }; } };
    req.withErrors = (errors) => {
      const bag = {};
      for (const [k, v] of Object.entries(errors || {})) bag[k] = Array.isArray(v) ? v : [v];
      req.flash('errors', bag);
    };
    req.withInput = (input) => {
      const src = input || req.all();
      const o = {};
      for (const [k, v] of Object.entries(src)) if (!DONT_FLASH.includes(k)) o[k] = v;
      req.flash('_old_input', o);
    };
  }

  // ---- persist the session BEFORE any redirect leaves the server.
  // express-session flushes the redirect headers while the (async, PostgreSQL) session write is still running, so the
  // browser's follow-up request can read the old session (e.g. "2fa_ok" still false -> bounced back to /2fa).
  const sendRedirect = res.redirect.bind(res);
  res.redirect = function redirect(...args) {
    if (req.session && typeof req.session.save === 'function') {
      return req.session.save((err) => {
        if (err) console.error('[session] save before redirect failed:', err.message);
        sendRedirect(...args);
      });
    }
    return sendRedirect(...args);
  };

  // ---- redirect()->back()
  res.back = (fallback = '/') => {
    const ref = req.get('Referer') || req.get('Referrer');
    return res.redirect(ref || registry.to(fallback, req));
  };
  /** back()->with(flash)->withErrors(errors)->withInput(input) */
  res.backWith = ({ flash = {}, errors = null, input = null } = {}) => {
    for (const [k, v] of Object.entries(flash)) req.flash(k, v);
    if (errors) req.withErrors(errors);
    if (input) req.withInput(input);
    return res.back();
  };

  // ---- session lifecycle (Laravel Session::regenerate / invalidate / regenerateToken, Auth::login / logout)
  req.regenerateSession = async () => {
    if (!req.session) return;
    const keep = { ...req.session }; delete keep.cookie;
    await promisify(req.session.regenerate, req.session);
    Object.assign(req.session, keep);
  };
  /** Session::invalidate(): flush everything and issue a new session id. */
  req.invalidateSession = async () => {
    if (!req.session) return;
    await promisify(req.session.regenerate, req.session);
  };
  req.regenerateToken = () => { if (req.session) req.session._token = require('node:crypto').randomBytes(30).toString('base64url').slice(0, 40); };
  req.login = (user, remember = false) => {
    req.session.userId = user.id;
    req.user = user;
    if (remember) req.session.cookie.maxAge = 5 * 365 * 24 * 60 * 60 * 1000; // Laravel "remember me" lasts 5 years
    req.session.remember = !!remember;
  };
  req.logout = () => { if (req.session) { delete req.session.userId; } req.user = null; };
  next();
}

module.exports = middleware;
module.exports.DONT_FLASH = DONT_FLASH;
