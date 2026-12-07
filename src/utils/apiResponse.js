'use strict';
/** Transporter App API envelope: {success,data,message} / {success:false,error:{code,message,field_errors,request_id}}. */
const crypto = require('node:crypto');

const CODES = { 400: 'BAD_REQUEST', 401: 'UNAUTHENTICATED', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 405: 'METHOD_NOT_ALLOWED', 409: 'CONFLICT', 422: 'VALIDATION_ERROR', 429: 'TOO_MANY_REQUESTS', 500: 'SERVER_ERROR' };

class ApiError extends Error {
  constructor(status, message, fieldErrors, code) {
    super(message); this.status = status; this.code = code || CODES[status] || 'SERVER_ERROR'; this.fieldErrors = fieldErrors || {};
  }
}
const requestId = (req) => req.requestId || (req.requestId = 'req_' + crypto.randomBytes(8).toString('hex'));
const ok = (res, data = {}, message = 'OK', status = 200) => res.status(status).json({ success: true, data, message });
const fail = (req, res, status, message, fieldErrors = {}, code) =>
  res.status(status).json({ success: false, error: { code: code || CODES[status] || 'SERVER_ERROR', message, field_errors: fieldErrors, request_id: requestId(req) } });

module.exports = { ApiError, ok, fail, requestId, CODES };
