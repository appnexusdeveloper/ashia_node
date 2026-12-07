'use strict';
/**
 * Request body/query parsing with PHP-compatible nested keys (`f[0]=a&f[1]=b`, `d[key]=v`) using qs with a very large arrayLimit,
 * plus Laravel's global TrimStrings + ConvertEmptyStringsToNull middleware and `_method` spoofing.
 */
const express = require('express');
const qs = require('qs');

const QS_OPTS = { arrayLimit: 100000, allowSparse: false, parameterLimit: 100000, depth: 20, allowPrototypes: false, plainObjects: false };
const parseQs = (s) => qs.parse(s, QS_OPTS);

let multer = null;
try { multer = require('multer'); } catch (_) { /* optional */ }

function urlencoded() {
  const text = express.text({ type: 'application/x-www-form-urlencoded', limit: '5mb' });
  return function urlencodedQs(req, res, next) {
    text(req, res, (err) => {
      if (err) return next(err);
      if (typeof req.body === 'string') req.body = parseQs(req.body);
      next();
    });
  };
}

function multipart() {
  if (!multer) return (req, res, next) => next();
  const up = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } }).any();
  return (req, res, next) => ((req.is('multipart/form-data')) ? up(req, res, next) : next());
}

const NO_TRIM = ['current_password', 'password', 'password_confirmation'];
function clean(v, key) {
  if (typeof v === 'string') { const t = NO_TRIM.includes(key) ? v : v.trim(); return t === '' ? null : t; }
  if (Array.isArray(v)) return v.map((x) => clean(x, key));
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) !== Buffer.prototype) { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = clean(x, k); return o; }
  return v;
}
function convertStrings(req, res, next) {
  if (req.body && typeof req.body === 'object') req.body = clean(req.body);
  else if (req.body === undefined || typeof req.body === 'string') req.body = {};
  Object.defineProperty(req, 'query', { value: clean(req.query || {}), writable: true, configurable: true, enumerable: true }); // Express 5: query is a getter
  next();
}

/** `_method` field (POST only) or X-HTTP-Method-Override header => PUT/PATCH/DELETE, like Laravel's method spoofing. */
function methodOverride(req, res, next) {
  if (req.method === 'POST') {
    const m = (req.body && req.body._method) || req.get('X-HTTP-Method-Override');
    if (m && ['PUT', 'PATCH', 'DELETE'].includes(String(m).toUpperCase())) req.method = String(m).toUpperCase();
  }
  next();
}

module.exports = { parseQs, QS_OPTS, urlencoded, multipart, json: () => express.json({ limit: '5mb' }), convertStrings, methodOverride };
