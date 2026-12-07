'use strict';
/**
 * EJS (async) rendering with Blade-style layouts. See VIEW_CONVENTIONS.md for the template-side API:
 *   layout(name), section(name, text), begin(name, __output, mode?) / __output = end(__output), yieldContent(name, default),
 *   hasSection(name), stack(name).
 */
const path = require('node:path');
const ejs = require('ejs');
const config = require('../config');
const helpers = require('./viewHelpers');
const phpUtil = require('../utils/compat');

const VIEWS = config.paths.views;

function resolveName(name) { return String(name).replace(/\./g, '/').replace(/\.ejs$/, '').replace(/^\/+/, ''); }
function fileFor(name) {
  const rel = resolveName(name);
  const f = path.join(VIEWS, rel + '.ejs');
  if (!f.startsWith(VIEWS)) throw new Error('Invalid view name: ' + name);
  return f;
}

/** Fresh section/layout state for one render pass (shared by the view, its layouts and all includes). */
function makeState() {
  const st = { sections: {}, stacks: {}, layout: null, open: [] };
  const api = {
    layout(name) { st.layout = name; return ''; },
    /** inline string section (Blade escapes inline @section('x','text')); first definition wins (child before layout). */
    section(name, text) {
      if (!(name in st.sections)) st.sections[name] = helpers.e(text);
      return '';
    },
    begin(name, output, mode) { st.open.push({ name, mode: mode || 'section', start: String(output).length }); return ''; },
    end(output) {
      const o = st.open.pop();
      if (!o) throw new Error('end() called without begin()');
      output = String(output);
      const text = output.slice(o.start);
      if (o.mode === 'push' || o.mode === 'append') (st.stacks[o.name] = st.stacks[o.name] || []).push(text);
      else if (o.mode === 'prepend') (st.stacks[o.name] = st.stacks[o.name] || []).unshift(text);
      else if (!(o.name in st.sections)) st.sections[o.name] = text;
      return output.slice(0, o.start);
    },
    yieldContent(name, def = '') { return name in st.sections ? st.sections[name] : (def === null || def === undefined ? '' : String(def)); },
    hasSection(name) { return name in st.sections; },
    stack(name, def = '') { return st.stacks[name] ? st.stacks[name].join('') : def; },
  };
  return { st, api };
}

const baseOpts = () => ({
  async: true,
  root: VIEWS,
  views: [VIEWS],
  escape: helpers.e,
  _with: true,
  cache: config.app.env === 'production',
  compileDebug: config.app.debug,
  rmWhitespace: false,
});

/** Render a view (by Laravel-style name 'screens.page' or 'screens/page') to an HTML string. */
async function renderToString(view, locals = {}, req = null, res = null) {
  const { st, api } = makeState();
  const data = { ...helpers.build(req, res), ...(res && res.locals ? res.locals : {}), ...locals, ...api, db: require('../models').db, number_format: phpUtil.number_format, md5: phpUtil.md5, require: (p) => require(String(p).startsWith('.') ? path.resolve(__dirname, p) : p) };
  let html = '';
  let current = view;
  for (let depth = 0; depth < 10; depth++) {
    st.layout = null;
    html = await ejs.renderFile(fileFor(current), data, baseOpts());
    if (!st.layout) return html;
    current = st.layout; // Blade: content outside sections is discarded, the parent layout is rendered with the collected sections
  }
  throw new Error('Layout nesting too deep.');
}

/** Installs res.render (Express-compatible signature: render(view, locals?, cb?)). */
function middleware(req, res, next) {
  res.render = function render(view, locals, cb) {
    if (typeof locals === 'function') { cb = locals; locals = {}; }
    return renderToString(view, locals || {}, req, res).then((html) => {
      if (typeof cb === 'function') return cb(null, html);
      if (!res.get('Content-Type')) res.type('html');
      return res.send(html);
    }).catch((err) => {
      if (typeof cb === 'function') return cb(err);
      return next(err);
    });
  };
  res.view = res.render;
  next();
}

module.exports = { renderToString, middleware, makeState, fileFor, resolveName };
