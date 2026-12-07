'use strict';
/** Laravel abort() equivalents. `throw new HttpError(404, 'Not found')` / `abort(403)` / `abort_if(cond, 403)` / `abort_unless(cond, 403)`. */
class HttpError extends Error {
  constructor(status, message) {
    super(message || '');
    this.name = 'HttpError';
    this.status = status;
    this.statusCode = status;
  }
}
function abort(code, msg) { throw new HttpError(code, msg); }
function abort_if(cond, code, msg) { if (cond) throw new HttpError(code, msg); }
function abort_unless(cond, code, msg) { if (!cond) throw new HttpError(code, msg); }
HttpError.abort = abort;
HttpError.abort_if = abort_if;
HttpError.abort_unless = abort_unless;
module.exports = HttpError;
module.exports.HttpError = HttpError;
module.exports.abort = abort;
module.exports.abort_if = abort_if;
module.exports.abort_unless = abort_unless;
Object.defineProperty(module.exports, 'ValidationError', { enumerable: true, get() { return require('../validators/Validator').ValidationError; } });
