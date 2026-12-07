'use strict';
/**
 * View globals (see MIGRATION_CONTRACT.md section 5 and VIEW_CONVENTIONS.md section 4).
 * `build(req, res)` returns the locals object merged into every EJS render. Also exports the stand-alone helpers
 * (e, icon, vite, ...) for non-view code.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const dayjs = require('dayjs');
const config = require('../config');
const registry = require('../routes/registry');
const Gate = require('../policies/gate');

// ───────────────────────── e() : Blade-identical escaping ─────────────────────────
function e(v) {
  if (v === null || v === undefined || v === false) return '';
  if (v === true) return '1';
  return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}

// ───────────────────────── icon(): components/icon.blade.php ─────────────────────────
/**
 * <x-icon name="home" style=".." class=".."/> => <i data-lucide="home" class="ic" style=".."></i>
 * Reproduces ComponentAttributeBag::merge(['class' => 'ic']) + __toString().
 */
function icon(name, attrs = {}) {
  name = name === null || name === undefined ? 'circle' : name;
  attrs = attrs || {};
  const defaults = { class: 'ic' };
  const appendable = []; const rest = [];
  for (const [k, v] of Object.entries(attrs)) (k === 'class' || k === 'style' ? appendable : rest).push([k, v]);
  const merged = {};
  for (const [k, v] of Object.entries(defaults)) merged[k] = v;
  for (const [k, v] of appendable) {
    let value = v; let def = defaults[k] !== undefined ? defaults[k] : '';
    if (k === 'style') {
      value = /;$/.test(String(value)) ? String(value) : String(value) + ';';
      if (def !== '') def = /;$/.test(def) ? def : def + ';';
    }
    const parts = [def, value].filter((x) => x !== '' && x !== null && x !== undefined && x !== false);
    merged[k] = [...new Set(parts.map(String))].join(' ');
  }
  for (const [k, v] of rest) merged[k] = v;
  let str = '';
  for (const [k, v] of Object.entries(merged)) {
    if (v === false || v === null || v === undefined) continue;
    const val = v === true ? k : v;
    str += ` ${k}="${String(val).trim().replace(/"/g, '\\"')}"`;
  }
  return `<i data-lucide="${e(name)}"${str}></i>`;
}

// ───────────────────────── vite(): @vite equivalent ─────────────────────────
let manifestCache = { mtime: 0, data: null, file: null };
function manifest(buildDirectory = 'build') {
  const file = path.join(config.paths.public, buildDirectory, 'manifest.json');
  const st = fs.statSync(file); // throws if the build is missing (same failure mode as Laravel's ViteManifestNotFoundException)
  if (manifestCache.file !== file || manifestCache.mtime !== st.mtimeMs) manifestCache = { file, mtime: st.mtimeMs, data: JSON.parse(fs.readFileSync(file, 'utf8')) };
  return manifestCache.data;
}
const isCssPath = (p) => /\.(css|less|sass|scss|styl|stylus|pcss|postcss)(\?[^.]*)?$/.test(p);

function vite(entrypoints, buildDirectory = 'build') {
  entrypoints = Array.isArray(entrypoints) ? entrypoints : [entrypoints];
  const hot = path.join(config.paths.public, 'hot');
  if (fs.existsSync(hot)) {
    const base = fs.readFileSync(hot, 'utf8').trim().replace(/\/+$/, '');
    return ['@vite/client', ...entrypoints].map((en) => (isCssPath(en)
      ? `<link rel="stylesheet" href="${base}/${en}" />` : `<script type="module" src="${base}/${en}"></script>`)).join('');
  }
  const mf = manifest(buildDirectory);
  const tags = []; const preloads = [];
  const url = (file) => registry.asset(`${buildDirectory}/${file}`);
  const tagFor = (u) => (isCssPath(u) ? `<link rel="stylesheet" href="${u}" />` : `<script type="module" src="${u}"></script>`);
  const findByFile = (file) => { for (const [k, v] of Object.entries(mf)) if (v.file === file) return [k, v]; return [undefined, undefined]; };
  const addPreload = (src, u, chunk) => preloads.push({ src, u, chunk });
  for (const entry of entrypoints) {
    const chunk = mf[entry];
    if (!chunk) throw new Error(`Unable to locate file in Vite manifest: ${entry}.`);
    addPreload(chunk.src, url(chunk.file), chunk);
    for (const imp of chunk.imports || []) {
      addPreload(imp, url(mf[imp].file), mf[imp]);
      for (const css of mf[imp].css || []) {
        const [k, c] = findByFile(css);
        addPreload(k, url(css), c);
        tags.push(tagFor(url(css)));
      }
    }
    tags.push(tagFor(url(chunk.file)));
    for (const css of chunk.css || []) {
      const [k, c] = findByFile(css);
      addPreload(k, url(css), c);
      tags.push(tagFor(url(css)));
    }
  }
  const uniq = (arr) => [...new Set(arr)];
  const allTags = uniq(tags);
  const stylesheets = allTags.filter((t) => t.startsWith('<link'));
  const scripts = allTags.filter((t) => !t.startsWith('<link'));
  const seen = new Set();
  const pre = preloads.filter((p) => { const k = JSON.stringify([p.src, p.u]); if (seen.has(k)) return false; seen.add(k); return true; });
  const sorted = [...pre.filter((p) => isCssPath(p.u)), ...pre.filter((p) => !isCssPath(p.u))];
  const preTags = sorted.map((p) => (isCssPath(p.u) ? `<link rel="preload" as="style" href="${p.u}" />` : `<link rel="modulepreload" as="script" href="${p.u}" />`));
  return preTags.join('') + stylesheets.join('') + scripts.join('');
}

// ───────────────────────── small PHP/Laravel helpers ─────────────────────────
function empty(v) {
  if (v === null || v === undefined || v === false || v === 0 || v === '' || v === '0') return true;
  if (typeof v === 'number' && Number.isNaN(v)) return true;
  if (Array.isArray(v)) return v.length === 0;
  if (v instanceof Map || v instanceof Set) return v.size === 0;
  if (typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) return Object.keys(v).length === 0;
  return false;
}

/** Blade @class([...]) / Arr::toCssClasses */
function classes(list) {
  const out = [];
  const walk = (x) => {
    if (x === null || x === undefined || x === false) return;
    if (Array.isArray(x)) { x.forEach(walk); return; }
    if (typeof x === 'object') { for (const [k, v] of Object.entries(x)) if (v) out.push(k); return; }
    out.push(String(x));
  };
  walk(list);
  return out.join(' ');
}

const Str = {
  random(n = 16) { const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'; const b = crypto.randomBytes(n); let s = ''; for (let i = 0; i < n; i++) s += a[b[i] % a.length]; return s; },
  limit(s, n = 100, end = '...') { s = String(s ?? ''); const ch = Array.from(s); return ch.length <= n ? s : ch.slice(0, n).join('').trimEnd() + end; },
  slug(s, sep = '-') { return String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, sep).replace(new RegExp(`^\\${sep}+|\\${sep}+$`, 'g'), ''); },
  ucfirst(s) { s = String(s ?? ''); return s.charAt(0).toUpperCase() + s.slice(1); },
  upper(s) { return String(s ?? '').toUpperCase(); },
  lower(s) { return String(s ?? '').toLowerCase(); },
  title(s) { return String(s ?? '').toLowerCase().replace(/(^|[\s_-])(\p{L})/gu, (m, a, b) => a + b.toUpperCase()); },
};

function wildcardRegex(pattern) {
  return new RegExp('^' + String(pattern).split('*').map((x) => x.replace(/[.+?^${}()|[\]\\/]/g, '\\$&')).join('.*') + '$');
}

// ───────────────────────── per-request builders ─────────────────────────
function messageBag(data) {
  const bag = data && typeof data === 'object' ? data : {};
  const list = (k) => (Array.isArray(bag[k]) ? bag[k] : (bag[k] === undefined ? [] : [bag[k]]));
  return {
    any() { return Object.keys(bag).some((k) => list(k).length > 0); },
    count() { return Object.keys(bag).reduce((n, k) => n + list(k).length, 0); },
    has(key) { return Array.isArray(key) ? key.every((k) => list(k).length > 0) : list(key).length > 0; },
    first(key = null, def = '') { if (key === null) { for (const k of Object.keys(bag)) if (list(k).length) return list(k)[0]; return def; } return list(key)[0] ?? def; },
    get(key) { return list(key); },
    all() { return Object.keys(bag).flatMap((k) => list(k)); },
    keys() { return Object.keys(bag); },
    toObject() { return bag; },
  };
}

function requestFacade(req) {
  const input = () => (typeof req.all === 'function' ? req.all() : { ...(req.query || {}), ...(req.body || {}) });
  const api = {
    query(key, def = null) { if (key === undefined || key === null) return { ...(req.query || {}) }; const v = (req.query || {})[key]; return v === undefined ? def : v; },
    input(key, def = null) { if (key === undefined) return input(); const v = input()[key]; return v === undefined ? def : v; },
    all() { return input(); },
    only(keys) { keys = Array.isArray(keys) ? keys : Array.from(arguments); const src = input(); const o = {}; for (const k of keys) if (k in src) o[k] = src[k]; return o; },
    has(key) { return key in input(); },
    path() { return (req.path || '/').replace(/^\/+|\/+$/g, '') || '/'; },
    is(...patterns) { const p = api.path(); return patterns.flat().some((pat) => wildcardRegex(String(pat).replace(/^\/+|\/+$/g, '') || '/').test(p)); },
    routeIs(...patterns) { const n = req.route_name; return !!n && patterns.flat().some((pat) => wildcardRegex(pat).test(n)); },
    url() { return registry.to(req.path, req); },
    fullUrl() { return registry.to(req.originalUrl || req.url, req); },
    ip() { return req.ip; },
    method() { return req.method; },
    route(key) { return key === undefined ? (req.params || {}) : (req.params || {})[key]; },
    user() { return req.user || null; },
    header(k, d = null) { return (req.get && req.get(k)) || d; },
    boolean(k, d = false) { const v = input()[k]; return v === undefined ? d : ['1', 'true', 'on', 'yes', true, 1].includes(typeof v === 'string' ? v.toLowerCase() : v); },
  };
  const fn = function request(key, def) { return key === undefined ? api : api.input(key, def); };
  return Object.assign(fn, api);
}

function sessionHelper(req) {
  return function session(key, def = null) {
    if (key === undefined) return req.session || {};
    const flash = req.flashData ? req.flashData() : {};
    if (flash && key in flash) return flash[key];
    if (req.session && req.session[key] !== undefined) return req.session[key];
    return def;
  };
}

function csrfToken(req) {
  if (!req.session) return '';
  if (!req.session._token) req.session._token = Str.random(40);
  return req.session._token;
}

/** Lazily-resolved support modules (a module that does not exist yet resolves to undefined). */
function supportModules() {
  const out = {};
  const mods = { Portal: '../support/Portal', Access: '../support/Access', Mock: '../support/Mock', Fmt: '../support/Fmt', Geo: '../support/Geo', B: '../support/B', Metrics: '../support/Metrics' };
  for (const [k, p] of Object.entries(mods)) {
    try { out[k] = require(p); } catch (err) { if (err.code !== 'MODULE_NOT_FOUND') throw err; out[k] = undefined; }
  }
  return out;
}

function translate(key, replace = {}) {
  let s = String(key);
  for (const [k, v] of Object.entries(replace || {})) s = s.replace(new RegExp(':' + k, 'g'), String(v));
  return s;
}

/** The locals injected into every template. */
function build(req, res) {
  req = req || {};
  const user = req.user || null;
  const gate = Gate.forUser(user);
  const flash = req.flashData ? req.flashData() : {};
  const errBag = messageBag(flash.errors);
  const oldInput = flash._old_input || {};
  const urlFn = function url(p) {
    if (p === undefined) {
      const root = registry.root(req);
      return { toString: () => root, current: () => registry.to(req.path, req), previous: (fb = '/') => (req.get && req.get('Referer')) || registry.to(fb, req), full: () => registry.to(req.originalUrl || req.url, req) };
    }
    return registry.to(p, req);
  };
  return {
    route: (name, params, absolute = true) => registry.route(name, params, absolute, req),
    url: urlFn,
    url_current: () => registry.to(req.path, req),
    asset: (p) => registry.asset(p, req),
    vite: (entries, dir) => vite(entries, dir),
    csrf_token: () => csrfToken(req),
    csrf_field: () => `<input type="hidden" name="_token" value="${e(csrfToken(req))}" autocomplete="off">`,
    method_field: (m) => `<input type="hidden" name="_method" value="${e(m)}">`,
    session: sessionHelper(req),
    errors: errBag,
    old: (key, def = null) => (key in oldInput && oldInput[key] !== undefined ? oldInput[key] : def),
    auth_user: user,
    auth: () => ({ user: () => user, id: () => (user ? user.id : null), check: () => !!user, guest: () => !user }),
    can: (ability, ...args) => gate.allows(ability, ...args),
    icon,
    e,
    request: requestFacade(req),
    Route: { has: (n) => registry.has(n), currentRouteName: () => req.route_name || null },
    today: () => dayjs().startOf('day'),
    now: () => dayjs(),
    config: (key, def = null) => config.get(key, def),
    __: translate,
    app_locale: () => config.app.locale,
    empty,
    classes,
    Str,
    ...supportModules(),
  };
}

module.exports = { e, icon, vite, build, empty, classes, Str, messageBag, requestFacade, csrfToken, isCssPath };
