'use strict';
/**
 * Exception handling (Laravel Handler parity):
 *  - ValidationError  -> HTML: redirect back with flashed errors + old input; JSON: 422 {message, errors}
 *  - HttpError/abort  -> HTML: `auth/denied` view with the code (403/404 like the Laravel fallback pages); JSON: {message}
 *  - 419 (CSRF), 429, 5xx -> small self-contained pages (Laravel's generic error views)
 */
const config = require('../config');
const { ValidationError } = require('../validators/Validator');

const TITLES = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed', 419: 'Page Expired', 422: 'Unprocessable Content', 429: 'Too Many Requests', 500: 'Server Error', 503: 'Service Unavailable' };

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Laravel's minimal error page (errors::minimal) */
function plainPage(code, title, detail) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>`
    + '<style>html,body{height:100%;margin:0;background:#fff;color:#636b6f;font-family:ui-sans-serif,system-ui,sans-serif}.c{display:flex;height:100%;align-items:center;justify-content:center;letter-spacing:.2em;text-transform:uppercase;font-size:18px}.c span{padding:0 16px}.c .b{border-right:2px solid #9ca3af}pre{white-space:pre-wrap;text-transform:none;letter-spacing:0;font-size:12px;max-width:900px}</style></head>'
    + `<body><div class="c"><span class="b">${code}</span><span>${esc(title)}</span></div>${detail ? `<pre>${esc(detail)}</pre>` : ''}</body></html>`;
}

function statusOf(err) { return err.status || err.statusCode || (err.type === 'entity.parse.failed' ? 400 : (/^LIMIT_/.test(String(err.code || '')) ? 413 : 500)); }

// eslint-disable-next-line no-unused-vars
module.exports = function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);

  if (err instanceof ValidationError) {
    if (req.expectsJson && req.expectsJson()) return res.status(422).json({ message: err.message, errors: err.errors });
    if (req.withErrors) { req.withErrors(err.errors); req.withInput(); }
    return res.back();
  }

  const status = statusOf(err);
  // expectsJson() is attached after the multipart parser, so upload errors (file too large) must also honour the Accept header.
  const wantsJson = (req.expectsJson && req.expectsJson()) || /application\/json/.test(String((req.headers && req.headers.accept) || ''));
  if (status >= 500) console.error(`[error] ${req.method} ${req.originalUrl}`, err);

  if (wantsJson) {
    const body = { message: status >= 500 && !config.app.debug ? 'Server Error' : (status === 413 && /^LIMIT_/.test(String(err.code || '')) ? 'The uploaded file is too large.' : (err.message || TITLES[status] || 'Error')) };
    if (status === 419 && !err.message) body.message = 'CSRF token mismatch.';
    if (status >= 500 && config.app.debug) { body.exception = err.name; body.trace = String(err.stack || '').split('\n').slice(0, 15); }
    return res.status(status).json(body);
  }

  if ((status === 403 || status === 404) && res.render) {
    return res.status(status).render('auth/denied', { code: status }, (viewErr, html) => {
      if (viewErr) return res.status(status).type('html').send(plainPage(status, TITLES[status]));
      return res.status(status).type('html').send(html);
    });
  }
  if (status === 419) return res.status(419).type('html').send(plainPage(419, 'Page Expired'));
  const detail = status >= 500 && config.app.debug ? String(err.stack || err.message) : (status < 500 && err.message && !TITLES[status] ? err.message : '');
  return res.status(status).type('html').send(plainPage(status, TITLES[status] || (status >= 500 ? 'Server Error' : 'Error'), detail));
};
module.exports.plainPage = plainPage;
