'use strict';
/**
 * CSRF protection (Laravel PreventRequestForgery / VerifyCsrfToken parity).
 * Token lives in the session (`_token`); accepted from the `_token` body field or the X-CSRF-TOKEN / X-XSRF-TOKEN headers.
 * Mismatch => 419 "CSRF token mismatch.". Also emits the XSRF-TOKEN cookie like Laravel.
 */
const crypto = require('node:crypto');
const config = require('../config');
const { HttpError } = require('../utils/HttpError');
const { csrfToken } = require('../helpers/viewHelpers');

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

function safeEqual(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

module.exports = function csrf(req, res, next) {
  const token = req.session && req.session._token;
  if (!SAFE.has(req.method)) {
    let given = (req.body && req.body._token) || req.get('X-CSRF-TOKEN');
    if (!given) { const x = req.get('X-XSRF-TOKEN'); if (x) { try { given = decodeURIComponent(x); } catch (_) { given = x; } } }
    if (!token || !given || !safeEqual(token, given)) return next(new HttpError(419, 'CSRF token mismatch.'));
  }
  // Laravel adds the XSRF-TOKEN cookie to responses (readable by JS) once the session has a token.
  const onHeaders = () => {
    const t = req.session && req.session._token;
    if (t && !res.headersSent) res.cookie('XSRF-TOKEN', t, { httpOnly: false, sameSite: config.session.same_site, path: config.session.path, secure: config.session.secure === 'auto' ? req.secure : config.session.secure });
  };
  const send = res.send;
  res.send = function patched(...args) { onHeaders(); res.send = send; return send.apply(this, args); };
  const redirect = res.redirect;
  res.redirect = function patchedRedirect(...args) { onHeaders(); res.redirect = redirect; return redirect.apply(this, args); };
  req.csrfToken = () => csrfToken(req);
  next();
};
