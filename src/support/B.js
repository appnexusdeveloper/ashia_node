'use strict';

/** Block DSL – every screen is a list of blocks rendered in a 12-col grid. */

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** PHP array union `left + right`: keys of left win, missing keys of right appended. */
function union(left, right) {
  const out = { ...left };
  for (const k of Object.keys(right)) {
    if (!has(out, k)) out[k] = right[k];
  }
  return out;
}

/** PHP `array_pad(explode('|', s), n, '')` */
function padExplode(s, n) {
  const p = String(s).split('|');
  while (p.length < n) p.push('');
  return p;
}

/** PHP `$v ?: $default` for strings ('' and '0' are falsy). */
const elvis = (v, d) => (v === '' || v === '0' || v === null || v === undefined ? d : v);

/** PHP (int) cast of a numeric-ish string. */
const toInt = (v) => {
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? 0 : n;
};

class B {
  /** K('Label|Value|+12.6%|icon|color', ...) */
  static kpis(...items) {
    const o = [];
    for (const s of items) {
      const p = padExplode(s, 5);
      o.push({ label: p[0], value: p[1], delta: p[2], icon: elvis(p[3], 'bar-chart-3'), color: elvis(p[4], 'blue') });
    }
    return { t: 'kpis', items: o, span: 12 };
  }

  static chart(title, kind = 'line', span = 6, o = {}) {
    o = union(o, { labels: null, series: ['Shipments', 'Bookings'], items: null, base: 600, var: 160, h: 230, n: 8, sub: '' });
    return union({ t: 'chart', title, kind, span }, o);
  }

  static table(title, ds, span = 12, o = {}) {
    o = union(o, { n: null, filters: false, actions: [], select: false, link: null, tabs: [], search: true, export: false });
    return union({ t: 'table', title, ds, span }, o);
  }

  static bars(title, items, span = 6) {
    return { t: 'bars', title, items, span };
  }

  static timeline(title, items, span = 6) {
    return { t: 'timeline', title, items, span };
  }

  static alerts(title, items, span = 6) {
    return { t: 'alerts', title, items, span };
  }

  static profile(p) {
    return union({ t: 'profile', span: 12 }, p);
  }

  static info(title, pairs, span = 6) {
    return { t: 'info', title, pairs, span };
  }

  static form(title, fields, span = 12, o = {}) {
    o = union(o, { buttons: ['Cancel', 'Save'], cols: 2 });
    return union({ t: 'form', title, fields, span }, o);
  }

  static steps(title, steps, current, span = 12) {
    return { t: 'steps', title, steps, current, span };
  }

  static map(title, span = 8, o = {}) {
    return union(union({ t: 'map', title, span }, o), { h: 380 });
  }

  static board(title, cols, span = 12) {
    return { t: 'board', title, cols, span };
  }

  static matrix(title, span = 12) {
    return { t: 'matrix', title, span };
  }

  static toggles(title, items, span = 6) {
    return { t: 'toggles', title, items, span };
  }

  static calendar(title, span = 12, events = []) {
    return { t: 'calendar', title, span, events };
  }

  static cards(title, items, span = 12, cols = 4) {
    return { t: 'cards', title, items, span, cols };
  }

  static docs(title, items, span = 6) {
    return { t: 'docs', title, items, span };
  }

  static state(kind, title, text, span = 12) {
    return { t: 'state', kind, title, text, span };
  }

  static states(span = 12) {
    return { t: 'states', span };
  }

  static tabs(items, span = 12) {
    return { t: 'tabs', items, span };
  }

  static builder(title, span = 12) {
    return { t: 'builder', title, span };
  }

  // ----- shortcuts for fields: F('Label', 'type', 'value', span, ['opts'])
  static f(label, type = 'text', value = '', span = 1, opts = []) {
    return { label, type, value, span, opts };
  }

  /**
   * quickly build a list of pair strings.
   * Accepts a plain object (insertion order; NOTE integer-like keys would be reordered by JS)
   * or an array of [key, value] pairs.
   */
  static pairs(a) {
    const entries = Array.isArray(a) ? a.map((kv) => [kv[0], kv[1]]) : Object.entries(a);
    return entries.map(([k, v]) => [k, v]);
  }

  /** Bar items: 'Label|$value|pct' */
  static barItems(...items) {
    const o = [];
    for (const s of items) {
      const p = String(s).split('|');
      o.push({
        label: p[0],
        value: p[1] !== undefined ? p[1] : '',
        pct: toInt(p[2] !== undefined ? p[2] : 50),
        color: p[3] !== undefined ? p[3] : null,
      });
    }
    return o;
  }

  /** Timeline items: 'Title|Text|Time|color' */
  static tl(...items) {
    const o = [];
    for (const s of items) {
      const p = padExplode(s, 4);
      o.push({ title: p[0], text: p[1], time: p[2], color: elvis(p[3], 'blue') });
    }
    return o;
  }

  /** Card items: 'icon|Title|Subtitle|Status|Metric' */
  static ci(...items) {
    const o = [];
    for (const s of items) {
      const p = padExplode(s, 5);
      o.push({ icon: p[0], title: p[1], sub: p[2], status: p[3], metric: p[4] });
    }
    return o;
  }

  /** Doc items: 'Name|meta|Status' */
  static di(...items) {
    const o = [];
    for (const s of items) {
      const p = padExplode(s, 3);
      o.push({ name: p[0], meta: p[1], status: p[2] });
    }
    return o;
  }
}

module.exports = B;
