'use strict';
/**
 * Named-route registry + Laravel-style URL generation (route(), url(), asset()).
 * Routes are registered by src/routes/web.js through `registry.add(...)`; views and controllers call `registry.route(...)`.
 * Generated URLs are ABSOLUTE (Laravel default) using the current request's scheme/host (or APP_URL outside a request).
 */
const qs = require('qs');
const config = require('../config');
const requestContext = require('../support/requestContext');

const routes = new Map(); // name -> {name, methods, uri, middleware}

// Laravel UrlGenerator::$dontEncode - characters that stay unescaped in generated URLs.
const DONT_ENCODE = { '%2F': '/', '%40': '@', '%3A': ':', '%3B': ';', '%2C': ',', '%3D': '=', '%2B': '+', '%21': '!', '%2A': '*', '%7C': '|' };

/** PHP rawurlencode() */
function rawurlencode(v) {
  return encodeURIComponent(String(v)).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}
function dontEncode(s) { return s.replace(/%(2F|40|3A|3B|2C|3D|2B|21|2A|7C)/g, (m) => DONT_ENCODE[m]); }

function root(req) {
  req = req || requestContext.request();
  let r;
  if (req && typeof req.get === 'function' && req.get('host')) r = `${req.protocol}://${req.get('host')}`;
  else r = String(config.app.url || 'http://localhost').replace(/\/+$/, '');
  if (config.app.env === 'production' && String(config.app.url).startsWith('https://')) r = r.replace(/^http:/, 'https:'); // URL::forceScheme('https')
  return r;
}

/** Laravel url($path): absolute URL for a path. */
function to(path, req) {
  path = path === undefined || path === null ? '' : String(path);
  if (/^(#|\/\/|https?:\/\/|mailto:|tel:|sms:|javascript:)/i.test(path)) return path;
  const r = root(req);
  return (r + '/' + path.replace(/^\/+|\/+$/g, '')).replace(/\/+$/, '');
}

function asset(path, req) { return to(path, req); }

function add(def) {
  if (def.name) routes.set(def.name, def);
  return def;
}
function has(name) { return routes.has(name); }
function get(name) { return routes.get(name) || null; }
function all() { return [...routes.values()]; }

function placeholders(uri) { return [...uri.matchAll(/\{(\w+)\??\}/g)].map((m) => m[1]); }

function toQuery(obj) {
  const clean = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined) continue;
    clean[k] = v === true ? 1 : v === false ? 0 : v;
  }
  if (!Object.keys(clean).length) return '';
  return dontEncode(qs.stringify(clean, { arrayFormat: 'indices', encodeValuesOnly: false, format: 'RFC3986', skipNulls: true }));
}

/**
 * route(name, params, absolute=true)
 *  - array params => positional (fill placeholders in order)
 *  - object params => by placeholder name; integer-like keys fill remaining placeholders in order; other keys => query string
 */
function route(name, params = {}, absolute = true, req) {
  const def = routes.get(name);
  if (!def) throw new Error(`Route [${name}] not defined.`);
  const holes = placeholders(def.uri);
  let named = {}; let positional = []; const extra = {};
  if (Array.isArray(params)) positional = params.slice();
  else if (params !== null && typeof params === 'object') {
    for (const [k, v] of Object.entries(params)) {
      if (holes.includes(k)) named[k] = v;
      else if (/^\d+$/.test(k)) positional.push([Number(k), v]);
      else extra[k] = v;
    }
    positional = positional.sort((a, b) => a[0] - b[0]).map((x) => x[1]);
  } else if (params !== undefined && params !== null) positional = [params];
  // Laravel: extra positional values beyond placeholders become query-less (ignored); missing => error
  const values = {};
  const free = holes.filter((h) => !(h in named));
  free.forEach((h, i) => { if (i < positional.length) values[h] = positional[i]; });
  Object.assign(values, named);
  let uri = def.uri.replace(/\{(\w+)(\??)\}/g, (m, key, opt) => {
    const v = values[key];
    if (v === undefined || v === null || v === '') {
      if (opt) return '';
      throw new Error(`Missing required parameter for [Route: ${name}] [URI: ${def.uri}] [Missing parameter: ${key}].`);
    }
    return dontEncode(rawurlencode(v && v.id !== undefined && typeof v === 'object' ? v.id : v));
  }).replace(/\/+$/, '');
  if (uri === '') uri = '/';
  const query = toQuery(extra);
  const path = (uri.startsWith('/') ? uri : '/' + uri);
  const rel = path + (query ? '?' + query : '');
  if (!absolute) return rel;
  return (root(req) + (path === '/' ? '' : path) + (query ? '?' + query : '')).replace(/^(https?:\/\/[^/]+)$/, '$1');
}

module.exports = { routes, add, has, get, all, route, to, asset, root, rawurlencode, placeholders, toQuery };
