'use strict';
const php = require('../utils/compat');
const Mock = require('./Mock');

class Fmt {
  static chart(b) {
    if (b.real !== undefined && b.real !== null) {
      // ['kind' => $b['kind']] + $b['real']  (left wins, left keys first)
      const out = { kind: b.kind };
      for (const [k, v] of Object.entries(b.real)) if (!(k in out)) out[k] = v;
      return out;
    }
    const n = (b.n !== undefined && b.n !== null) ? b.n : 8;
    const labels = (b.labels !== undefined && b.labels !== null) ? b.labels : (n > 8 ? Mock.months(b.n) : Mock.days(n));
    const series = [];
    b.series.forEach((name, i) => {
      series.push({ name, data: Mock.series(labels.length, php.intval(b.base), php.intval(b.var), php.crc32(b.title + name), i === 0 ? 0.12 : 0.05) });
    });
    return { kind: b.kind, labels, series };
  }

  static donut(b) {
    const labels = b.items.map((i) => i[0]);
    const data = b.items.map((i) => i[1]);
    return { labels, data, colors: Fmt.PALETTE.slice(0, labels.length) };
  }

  static money(v, cur = '$') {
    const f = php.floatval(v);
    return cur + php.number_format(f, f === php.intval(v) ? 0 : 2);
  }

  static delta(d) {
    d = php.trim(String(d));
    if (d === '' || d === '—' || d === '0') return ['flat', d];
    if (d.startsWith('+')) return ['up', d];
    if (d.startsWith('−') || d.startsWith('-')) return ['down', d];
    return ['flat', d];
  }
}

Fmt.PALETTE = ['#1765C0', '#7C5CFC', '#F5B800', '#E5484D', '#22A559', '#0EA5E9'];

module.exports = Fmt;
