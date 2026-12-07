'use strict';
/** Query + formatting helpers shared by the database-backed KPI/chart definitions. */
const dayjs = require('dayjs');
dayjs.extend(require('dayjs/plugin/utc'));
const php = require('../utils/compat');

const db = () => require('../models');
const SOFT = new Map();
async function soft(t) {
  if (!SOFT.has(t)) SOFT.set(t, !!(await db().sequelize.getQueryInterface().describeTable(t)).deleted_at);
  return SOFT.get(t) ? 'deleted_at IS NULL AND ' : '';
}
const rows = async (t, where = '1=1', r = {}, cols = '*', extra = '') =>
  db().sequelize.query(`SELECT ${cols} FROM "${t}" WHERE ${await soft(t)}(${where}) ${extra}`, { replacements: r, type: db().QueryTypes.SELECT });
const raw = (sql, r = {}) => db().sequelize.query(sql, { replacements: r, type: db().QueryTypes.SELECT });
async function agg(t, expr, where = '1=1', r = {}) {
  const [x] = await rows(t, where, r, `${expr} AS v`);
  return x && x.v !== null && x.v !== undefined ? Number(x.v) : 0;
}
const count = (t, where, r) => agg(t, 'COUNT(*)', where, r);
const sum = (t, col, where, r) => agg(t, `COALESCE(SUM(${col}), 0)`, where, r);
const avg = async (t, col, where, r) => { const [x] = await rows(t, where, r, `AVG(${col}) AS v, COUNT(${col}) AS n`); return x && Number(x.n) > 0 ? Number(x.v) : null; };

const N = (v) => php.number_format(v);
const D1 = (v) => (v === null || v === undefined || Number.isNaN(v) ? '—' : php.number_format(v, 1));
const P = (num, den) => (den > 0 ? php.number_format((num / den) * 100, 1) + '%' : '—');
const today = () => dayjs().format('YYYY-MM-DD');
const ago = (d) => dayjs().subtract(d, 'day').format('YYYY-MM-DD HH:mm:ss');
const days = (a, b) => (dayjs(b).valueOf() - dayjs(a).valueOf()) / 86400000;

/** Weekly / monthly / daily buckets: fn(from, to) -> number. Returns { labels, data }. */
async function buckets(unit, n, fn) {
  const labels = []; const data = [];
  for (let i = n - 1; i >= 0; i--) {
    const s = dayjs().subtract(i, unit).startOf(unit === 'week' ? 'week' : unit);
    labels.push(s.format(unit === 'month' ? 'MMM YY' : unit === 'hour' ? 'HH:mm' : 'MMM DD'));
    data.push(Number(await fn(s.format('YYYY-MM-DD HH:mm:ss'), s.add(1, unit).format('YYYY-MM-DD HH:mm:ss'))) || 0);
  }
  return { labels, data };
}
const items = (list) => (list.reduce((a, r) => a + Number(r[1]), 0) > 0 ? { items: list.map((r) => [r[0], Number(r[1])]), sub: '' } : null);
const series = (labels, ...ss) => (ss.some((s) => s.data.some((v) => v > 0)) ? { series: ss.map((s) => s.name), real: { labels, series: ss.map((s) => ({ name: s.name, data: s.data })) } } : null);
const group = async (sql, r = {}) => items((await raw(sql, r)).map((x) => [String(x.k ?? 'Unspecified'), x.v]));

module.exports = { dayjs, php, db, rows, raw, agg, count, sum, avg, N, D1, P, today, ago, days, buckets, items, series, group };
