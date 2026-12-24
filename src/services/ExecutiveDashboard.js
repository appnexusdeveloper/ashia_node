'use strict';
/**
 * Port of app/Services/ExecutiveDashboard.php.
 *
 * ASYNC CONTRACT (view authors rely on this):
 *   const c = await ExecutiveDashboard.make(req, user);   // make() is ASYNC (resolves filters, preloads dropdown data)
 *   SYNCHRONOUS on the returned object (no DB access, safe in EJS without await):
 *     c.label(), c.span(), c.countries(), c.branches() (both pre-loaded in make()), c.geoActive(),
 *     c.buckets(), c.bucketStart(d, unit), c.fold(perDay, unit, keys), c.geo(q, col), c.ships()/books()/invoices()/fleet()
 *     (these return a query-builder `Q`, nothing runs until a terminal call), and the public fields
 *     range, from, to (dayjs UTC), country, branchId, branchLocked, canSeeRevenue.
 *   ASYNC (must be awaited): data(), activeDrivers(), activeTransporters(), statusCounts(), trend(), revenueTrend(),
 *     branchRows(), map(), alerts(), and the terminal methods of Q (count/sum/min/max/rows/first).
 *
 * Eloquent builder -> `Q` (small SQL builder, exported as ExecutiveDashboard.Q). Soft-delete scope is applied to the base
 * table automatically (as Eloquent does); joined tables are NOT filtered unless the PHP did so explicitly.
 * Timezone: APP timezone is UTC (config/app.php) -> all dayjs values are UTC.
 * Carbon 3.x semantics preserved: diffInDays() is a float (so a 31-day range gives bucket unit 'week', as in PHP).
 */
const dayjs = require('dayjs');
dayjs.extend(require('dayjs/plugin/utc'));
const { number_format, round } = require('../utils/compat');

const Access = require('../support/Access');
const Fmt = require('../support/Fmt');

const SOFT = new Set(['shipments', 'bookings', 'invoices', 'customers', 'vehicles', 'drivers', 'transporters', 'expenses', 'transporter_payouts', 'driver_payouts']);
const sequelize = () => { try { return require('../models').sequelize; } catch (e) { if (e.code !== 'MODULE_NOT_FOUND') throw e; return require('../config/database').sequelize; } };
const dialect = () => sequelize().getDialect();

// ───────────── helpers

// One reporting currency for every money figure on the dashboard (invoices carry no currency; all are XAF).
const CUR = (process.env.DASHBOARD_CURRENCY || 'XAF') + ' ';
// Invoices can be in several currencies (domestic = local currency, international = USD/EUR/CNY). Money is never summed raw:
// every invoice amount is converted to the reporting currency with the currency-master rate (admin: Master Data -> Currency & Exchange Rate Management).
const AMT = "(invoices.amount * COALESCE((SELECT c.rate_to_usd FROM currencies c WHERE c.code = invoices.currency), 1) / COALESCE((SELECT c2.rate_to_usd FROM currencies c2 WHERE c2.code = '" + (process.env.DASHBOARD_CURRENCY || 'XAF').replace(/[^A-Za-z]/g, '') + "'), 1))";
/** "XAF 1,200,000 · INR 50,000": one total per currency, never summed across currencies. */
const perCur = (m) => { const e = Object.entries(m).filter(([, v]) => Math.abs(v) > 0.005).sort((a, b) => b[1] - a[1]); return e.length ? e.map(([c, v]) => Fmt.money(v, c + ' ')).join(' · ') : Fmt.money(0, CUR); };
const n = (v) => (v === null || v === undefined || v === '' ? 0 : Number(v));
const today = () => dayjs.utc().startOf('day');
const fmtTs = (d) => d.format('YYYY-MM-DD HH:mm:ss.SSS');
const fmtDate = (d) => d.format('YYYY-MM-DD');
/** Date | string (pg Date, sqlite 'YYYY-MM-DD HH:mm:ss.SSS +00:00', 'YYYY-MM-DD') -> dayjs UTC | null */
function toDay(v) {
  if (v === null || v === undefined || v === '') return null;
  if (dayjs.isDayjs(v)) return v.utc();
  if (v instanceof Date) return dayjs.utc(v);
  let s = String(v).trim();
  const m = s.match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?))?\s*(Z|[+-]\d{2}:?\d{2})?$/);
  if (m) {
    s = m[1] + (m[2] ? 'T' + m[2] : 'T00:00:00') + (m[3] ? (m[3] === 'Z' ? 'Z' : m[3].replace(/^([+-]\d{2})(\d{2})$/, '$1:$2')) : 'Z');
    return dayjs.utc(new Date(s));
  }
  return dayjs.utc(s);
}
/** SQL: text 'YYYY-MM-DD' of a date/timestamp column. */
const dayText = (col) => (dialect() === 'sqlite' ? `substr(${col}, 1, 10)` : `TO_CHAR(${col}, 'YYYY-MM-DD')`);
/** SQL: DATE(col) usable in comparisons with a date column. */
const dateOnly = (col) => (dialect() === 'sqlite' ? `substr(${col}, 1, 10)` : `CAST(${col} AS DATE)`);

/** Carbon::diffForHumans() (English, 1 part, relative to now). */
function diffForHumans(v) {
  const t = toDay(v);
  if (!t) return '';
  const now = dayjs.utc();
  const future = t.isAfter(now);
  const a = future ? now : t;
  const b = future ? t : now;
  const y = b.diff(a, 'year');
  let c = a.add(y, 'year');
  const mo = b.diff(c, 'month');
  c = c.add(mo, 'month');
  const d = b.diff(c, 'day');
  c = c.add(d, 'day');
  const h = b.diff(c, 'hour');
  c = c.add(h, 'hour');
  const mi = b.diff(c, 'minute');
  c = c.add(mi, 'minute');
  const s = b.diff(c, 'second');
  const w = Math.floor(d / 7);
  let cnt; let unit;
  if (y > 0) { cnt = y; unit = 'year'; } else if (mo > 0) { cnt = mo; unit = 'month'; } else if (w > 0) { cnt = w; unit = 'week'; } else if (d > 0) { cnt = d; unit = 'day'; } else if (h > 0) { cnt = h; unit = 'hour'; } else if (mi > 0) { cnt = mi; unit = 'minute'; } else { cnt = s; unit = 'second'; }
  return `${cnt} ${unit}${cnt === 1 ? '' : 's'}${future ? ' from now' : ' ago'}`;
}

/** Carbon::startOfWeek() (Monday). */
const startOfWeek = (d) => d.subtract((d.day() + 6) % 7, 'day').startOf('day');

/** Query-string value as PHP's (string)$request->query($k, $def). */
function qs(r, key, def) {
  const q = (r && r.query) || {};
  const v = q[key];
  if (v === undefined || v === null) return def;
  return Array.isArray(v) || typeof v === 'object' ? 'Array' : String(v);
}
/** PHP (int) cast of a string. */
function intval(s) {
  const m = String(s).trim().match(/^[+-]?\d+/);
  return m ? parseInt(m[0], 10) : 0;
}

// ───────────── tiny query builder (Eloquent / Query\Builder replacement)

class Q {
  constructor(table) {
    this.table = table;
    this.joins = [];
    this.wheres = [];
    this.binds = [];
    if (SOFT.has(table)) this.wheres.push(`${table}.deleted_at IS NULL`);
  }

  join(sql) { this.joins.push(sql); return this; }
  where(sql, ...b) { this.wheres.push(sql); this.binds.push(...b.flat()); return this; }
  whereRaw(sql, binds = []) { this.wheres.push(sql); this.binds.push(...binds); return this; }
  whereIn(col, arr) {
    arr = [...arr];
    if (!arr.length) return this.where('1 = 0');
    return this.where(`${col} IN (${arr.map(() => '?').join(', ')})`, ...arr);
  }
  whereNotNull(col) { return this.where(`${col} IS NOT NULL`); }
  whereNull(col) { return this.where(`${col} IS NULL`); }
  whereBetween(col, a, b) { return this.where(`${col} BETWEEN ? AND ?`, a, b); }
  whereInSub(col, sub, selectCol) {
    const s = sub.build(selectCol);
    return this.whereRaw(`${col} IN (${s.sql})`, s.binds);
  }

  build(select = '*', o = {}) {
    let sql = `SELECT ${o.distinct ? 'DISTINCT ' : ''}${select} FROM ${this.table}`;
    if (this.joins.length) sql += ' ' + this.joins.join(' ');
    if (this.wheres.length) sql += ' WHERE ' + this.wheres.map((w) => `(${w})`).join(' AND ');
    if (o.group) sql += ' GROUP BY ' + o.group;
    if (o.order) sql += ' ORDER BY ' + o.order;
    if (o.limit) sql += ' LIMIT ' + Number(o.limit);
    return { sql, binds: [...this.binds] };
  }

  async rows(select = '*', o = {}) {
    const { sql, binds } = this.build(select, o);
    return sequelize().query(sql, { replacements: binds, type: 'SELECT' });
  }
  async first(select = '*', o = {}) { const r = await this.rows(select, { ...o, limit: 1 }); return r[0] || null; }
  async scalar(expr) { const r = await this.first(`${expr} AS v`); return r ? r.v : null; }
  async count(col = '*') { return n(await this.scalar(`COUNT(${col})`)); }
  async countDistinct(col) { return n(await this.scalar(`COUNT(DISTINCT ${col})`)); }
  async sum(col) { return n(await this.scalar(`SUM(${col})`)); }
  async min(col) { return this.scalar(`MIN(${col})`); }
  async max(col) { return this.scalar(`MAX(${col})`); }
  /** pluck($valueCol, $keyCol) over an aggregate select: returns plain object keyed by key. */
  async pluck(select, keyAlias, valAlias, o = {}) {
    const out = {};
    for (const r of await this.rows(select, o)) out[r[keyAlias]] = r[valAlias];
    return out;
  }
}

// ───────────── class

class ExecutiveDashboard {
  static OPERATING = [['TD', 'Chad'], ['CM', 'Cameroon'], ['CF', 'Central African Republic'], ['GA', 'Gabon'], ['CG', 'Congo'], ['NE', 'Niger'], ['NG', 'Nigeria']];
  static PRESETS = { today: 'Today', '7d': 'Last 7 Days', '30d': 'Last 30 Days', '90d': 'Last 90 Days', mtd: 'This Month', lastmonth: 'Last Month', ytd: 'This Year', all: 'All Time', custom: 'Custom Range' };
  static SERVICES = { 'Road Freight': '#1765C0', International: '#7C5CFC', 'Air Freight': '#F5B800', 'Sea Freight': '#E5484D', Warehousing: '#22A559', 'Special Cargo': '#8B5CF6', 'Last-mile Delivery': '#0EA5A4', 'Bulk Cargo': '#D97706' };
  static ACTIVE_VEHICLE = ['Available', 'On Trip'];
  static ACTIVE_DRIVER = ['Available', 'On Trip'];
  /** Schematic map positions keyed by branch code. */
  static MAP_XY = { DLA: [88, 202], YAO: [140, 196], BFM: [112, 184], GOU: [172, 150], NGE: [188, 172], KBI: [96, 220], LBV: [112, 276], BGF: [374, 152] };
  static Q = Q;
  static toDay = toDay;
  static diffForHumans = diffForHumans;
  static helpers = { n, today, fmtTs, fmtDate, dayText, dateOnly };

  static async make(req, user) {
    const c = new ExecutiveDashboard(user);
    c.canSeeRevenue = !!(await Access.can(user, 'finance'));
    await c.resolveRange(req);
    await c.resolveGeo(req);
    await c.preload();
    return c;
  }

  constructor(user) {
    this.user = user || null;
    this.range = '30d';
    this.from = null;
    this.to = null;
    this.country = null;
    this.branchId = null;
    this.branchLocked = false;
    this.canSeeRevenue = false;
    this.countryBranches = null;
    this.prevFrom = null;
    this.prevTo = null;
    this._countries = [];
    this._branches = [];
  }

  // ───────────── filters

  async resolveRange(r) {
    let range = qs(r, 'range', '30d');
    range = Object.prototype.hasOwnProperty.call(ExecutiveDashboard.PRESETS, range) ? range : '30d';
    const t = today();
    let from; let to;
    switch (range) {
      case 'today': from = t; to = t; break;
      case '7d': from = t.subtract(6, 'day'); to = t; break;
      case '90d': from = t.subtract(89, 'day'); to = t; break;
      case 'mtd': from = t.startOf('month'); to = t; break;
      case 'lastmonth': from = t.subtract(1, 'month').startOf('month'); to = t.subtract(1, 'month').endOf('month'); break;
      case 'ytd': from = t.startOf('year'); to = t; break;
      case 'all': from = await this.earliest(); to = t; break;
      case 'custom': from = this.date(qs(r, 'from', null)) || t.subtract(29, 'day'); to = this.date(qs(r, 'to', null)) || t; break;
      default: from = t.subtract(29, 'day'); to = t;
    }
    if (from.isAfter(to)) [from, to] = [to, from];
    if (to.diff(from, 'year', true) >= 10) from = to.subtract(10, 'year');   // guard against absurd custom ranges
    this.range = range;
    this.from = from.startOf('day');
    this.to = to.endOf('day');
    if (range !== 'all') {   // previous period of equal length, for the up/down comparison
      const days = Math.round(this.to.startOf('day').diff(this.from, 'day', true)) + 1;
      this.prevTo = this.from.subtract(1, 'day').endOf('day');
      this.prevFrom = this.from.subtract(days, 'day').startOf('day');
    }
  }

  /** Carbon::createFromFormat('Y-m-d', $v)->startOfDay() or null */
  date(v) {
    if (typeof v !== 'string' || v === '') return null;
    const m = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (!m) return null;
    const mo = +m[2]; const d = +m[3];
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    return dayjs.utc(new Date(Date.UTC(+m[1], mo - 1, d))).startOf('day');   // PHP overflows e.g. Feb 31 -> Mar 3, so does Date.UTC
  }

  async earliest() {
    const vals = [await new Q('shipments').min('created_at'), await new Q('bookings').min('created_at'), await new Q('invoices').min('issued_on')]
      .filter((v) => v !== null && v !== undefined && v !== '').map((v) => toDay(v));
    if (!vals.length) return today().subtract(29, 'day');
    const min = vals.reduce((a, b) => (b.isBefore(a) ? b : a));
    return min.startOf('day');
  }

  async resolveGeo(r) {
    const locked = this.user ? this.user.branch_id : null;
    const branchExists = async (id, country) => {
      const q = new Q('branches').where('id = ?', id);
      if (country) q.where('country = ?', country);
      return (await q.count()) > 0;
    };
    if (locked && (await branchExists(locked))) {   // branch managers only ever see their own branch
      this.branchLocked = true;
      this.branchId = Number(locked);
      const row = await new Q('branches').where('id = ?', locked).first('country');
      this.country = row ? row.country : null;
    } else {
      const country = qs(r, 'country', '').replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, '');
      this.country = country !== '' && (await new Q('branches').where('country = ?', country).count()) > 0 ? country : null;
      const branch = intval(qs(r, 'branch', '0'));
      // a branch outside the selected country is ignored, so the two filters can never contradict each other
      this.branchId = branch && (await branchExists(branch, this.country)) ? branch : null;
    }
    if (!this.branchId && this.country) {
      this.countryBranches = (await new Q('branches').where('country = ?', this.country).rows('id')).map((x) => Number(x.id));
    }
  }

  /** Pre-load the dropdown data so countries()/branches() stay synchronous. */
  async preload() {
    if (this.branchLocked) {
      this._countries = [this.country];
    } else {
      const [branches, transporters] = await Promise.all([new Q('branches').rows('DISTINCT country', { order: 'country' }), new Q('transporters').whereNotNull('country').rows('DISTINCT country', { order: 'country' })]);
      this._countries = [...new Set([...branches, ...transporters].map((x) => x.country).filter(Boolean))].sort();
    }
    const q = new Q('branches');
    if (this.branchLocked) q.where('id = ?', this.branchId);
    if (!this.branchLocked && this.country) q.where('country = ?', this.country);
    this._branches = (await q.rows('id, name', { order: 'is_hq DESC, name ASC' })).map((b) => ({ id: Number(b.id), name: b.name }));
  }

  /** Dropdown options: only what the user may select. (sync, pre-loaded) */
  countries() { return this._countries; }
  branches() { return this._branches; }
  label() { return ExecutiveDashboard.PRESETS[this.range]; }
  span() { return this.from.format('MMM DD, YYYY') + ' – ' + this.to.format('MMM DD, YYYY'); }

  // ───────────── query scopes

  /** Restrict any Q whose table carries branch_id (or a joined column) to the selected country / branch. */
  geo(q, col = 'branch_id') {
    if (this.branchId) q.where(`${col} = ?`, this.branchId);
    else if (this.countryBranches !== null) q.whereIn(col, this.countryBranches);
    return q;
  }

  geoActive() { return this.branchId !== null || this.countryBranches !== null; }

  ships(a = null, z = null) { return this.geo(new Q('shipments').whereBetween('shipments.created_at', fmtTs(a || this.from), fmtTs(z || this.to)), 'shipments.branch_id'); }
  books(a = null, z = null) { return this.geo(new Q('bookings').whereBetween('bookings.created_at', fmtTs(a || this.from), fmtTs(z || this.to)), 'bookings.branch_id'); }

  invoices(a = null, z = null) {
    const q = new Q('invoices').whereBetween('invoices.issued_on', fmtDate(a || this.from), fmtDate(z || this.to));
    if (this.geoActive()) q.whereInSub('invoices.shipment_id', this.geo(new Q('shipments')), 'id');   // invoices of shipments in the selected geography only
    return q;
  }

  /** @param model 'Vehicle' | 'Driver' | table name | Sequelize model */
  fleet(model) {
    let table = model;
    if (model && typeof model !== 'string') table = typeof model.getTableName === 'function' ? model.getTableName() : model.tableName;
    table = { Vehicle: 'vehicles', Driver: 'drivers', Transporter: 'transporters' }[table] || table;
    if (table && typeof table === 'object') table = table.tableName;
    return this.geo(new Q(table));
  }

  // ───────────── payload

  /** Invoice totals per invoice currency for the selected period. */
  async revenueByCurrency() {
    const r = await this.invoices().pluck('COALESCE(invoices.currency, \'XAF\') AS c, SUM(invoices.amount) AS a', 'c', 'a', { group: "COALESCE(invoices.currency, 'XAF')" });
    return Object.fromEntries(Object.entries(r).map(([c, v]) => [c, n(v)]));
  }

  async data() {
    const ships = await this.ships().count();
    const books = await this.books().count();
    const revenue = this.canSeeRevenue ? await this.invoices().sum(AMT) : null;   // converted total: used only for the trend %, never displayed as money
    const revenueBy = this.canSeeRevenue ? await this.revenueByCurrency() : null;
    const vehicles = await this.fleet('Vehicle').whereIn('status', ExecutiveDashboard.ACTIVE_VEHICLE).count();
    const drivers = await this.activeDrivers();
    const transporters = await this.activeTransporters();

    let prev = null;
    if (this.prevFrom) {
      prev = {
        ships: await this.ships(this.prevFrom, this.prevTo).count(),
        books: await this.books(this.prevFrom, this.prevTo).count(),
        rev: this.canSeeRevenue ? await this.invoices(this.prevFrom, this.prevTo).sum(AMT) : null,
      };
    }

    const status = await this.statusCounts();
    const services = await this.serviceCounts();
    const branchRows = await this.branchRows();

    return {
      kpis: {
        'Total Shipments': [number_format(ships), this.delta(ships, prev ? prev.ships : null)],
        'Total Bookings': [number_format(books), this.delta(books, prev ? prev.books : null)],
        'Total Revenue': [revenueBy === null ? 'Restricted' : perCur(revenueBy), this.delta(revenue, prev ? prev.rev : null)],
        'Active Vehicles': [number_format(vehicles), ''],
        'Active Drivers': [number_format(drivers), ''],
        'Active Transporters': [number_format(transporters), ''],
      },
      status,
      totalShipments: ships,
      services,
      revenueByService: this.canSeeRevenue ? await this.revenueByService() : null,
      trend: await this.trend(),
      revenueTrend: this.canSeeRevenue ? await this.revenueTrend() : null,
      branches: branchRows.slice(0, 5),
      countries: this.countryRows(branchRows),
      recent: await this.recentShipments(),
      metrics: await this.metrics(vehicles),
      alerts: await this.alerts(),
      map: await this.map(),
    };
  }

  delta(cur, prev) {
    if (cur === null || cur === undefined || prev === null || prev === undefined || prev <= 0) return '';
    const p = (cur - prev) / prev * 100;
    return (p >= 0 ? '+' : '−') + number_format(Math.abs(p), 1) + '%';
  }

  async activeDrivers() {
    const q = new Q('drivers').whereIn('status', ExecutiveDashboard.ACTIVE_DRIVER);
    if (this.geoActive()) {
      // drivers have no home city: they belong to a branch directly or through a dispatch of that branch's shipments
      const g = this.geo(new Q('shipments').join('INNER JOIN dispatches ON dispatches.shipment_id = shipments.id'), 'shipments.branch_id').whereNotNull('dispatches.driver_id');
      const s = g.build('dispatches.driver_id');
      const own = this.branchId ? { sql: 'branch_id = ?', binds: [this.branchId] } : { sql: `branch_id IN (${this.countryBranches.map(() => '?').join(', ') || 'NULL'})`, binds: [...this.countryBranches] };
      if (!this.branchId && !this.countryBranches.length) own.sql = '1 = 0';
      q.whereRaw(`${own.sql} OR drivers.id IN (${s.sql})`, [...own.binds, ...s.binds]);
    }
    return q.count();
  }

  async activeTransporters() {
    const q = new Q('transporters').where('status = ?', 'Active');
    if (this.branchId) {   // transporters operating vehicles from that branch
      q.whereInSub('transporters.id', new Q('vehicles').where('branch_id = ?', this.branchId).whereNotNull('transporter_id'), 'transporter_id');
    } else if (this.country) {
      q.where('country = ?', this.country);
    }
    return q.count();
  }

  /** @return {{'In Transit':number,Delivered:number,Delayed:number,'At Risk':number,Pending:number}} */
  async statusCounts() {
    const by = await this.ships().pluck('status, COUNT(*) AS c', 'status', 'c', { group: 'status' });
    // At Risk = still In Transit but due within a day (or overdue) and not yet flagged Delayed. It is a subset of In Transit.
    // Same definitions as the Delayed & At-Risk screen: active (not flagged Delayed) shipments due today/tomorrow are At Risk; ones already past their ETA are late.
    const LIVE = ['Created', 'Confirmed', 'Pending', 'Pending Pickup', 'Picked Up', 'Dispatched', 'In Transit', 'Arrived at Hub', 'Out for Delivery', 'On Hold', 'Delivery Attempted'];
    const risk = await this.ships().whereIn('status', LIVE).whereNotNull('eta').where('eta >= ?', fmtDate(today())).where('eta <= ?', fmtDate(today().add(1, 'day'))).count();
    const late = await this.ships().whereIn('status', LIVE).whereNotNull('eta').where('eta < ?', fmtDate(today())).count();
    const sum = (l) => l.reduce((a, k) => a + n(by[k]), 0);   // lifecycle statuses fold into the dashboard's four buckets
    const IT = ['In Transit','Dispatched','Arrived at Hub','Out for Delivery','Delivery Attempted']; const PE = ['Pending','Draft','Created','Confirmed','Pending Pickup','Picked Up','On Hold'];
    const known = new Set([...IT, ...PE, 'Delivered', 'Delayed']);
    const other = Object.keys(by).filter((k) => !known.has(k)).reduce((a, k) => a + n(by[k]), 0);   // Cancelled, Returned, Failed...
    return { 'In Transit': sum(IT), Delivered: n(by.Delivered), Delayed: n(by.Delayed) + late, 'At Risk': risk, Pending: sum(PE), Other: other };
  }

  /** @return list of [label, share %, colour, count] */
  async serviceCounts() {
    const by = await this.ships().pluck('service, COUNT(*) AS c', 'service', 'c', { group: 'service' });
    const total = Object.values(by).reduce((s, v) => s + n(v), 0);
    const out = [];
    for (const [name, color] of Object.entries(ExecutiveDashboard.SERVICES)) {
      const c = n(by[name]);
      out.push([name === 'International' ? 'International Freight' : name, total ? round(c / total * 100, 1) : 0, color, c]);
    }
    const other = total - out.reduce((s, r) => s + r[3], 0);   // any service name outside the standard list
    if (other > 0) out.push(['Other', round(other / total * 100, 1), '#94A3B8', other]);
    return out;
  }

  async revenueByService() {
    const q = this.invoices().join('LEFT JOIN shipments ON shipments.id = invoices.shipment_id').join('LEFT JOIN bookings ON bookings.id = invoices.booking_id').whereRaw('shipments.deleted_at IS NULL', []);   // invoices raised on a booking (no shipment yet) count too
    const raw = await q.pluck(`COALESCE(shipments.service, bookings.service) AS s, SUM(${AMT}) AS a`, 's', 'a', { group: 'COALESCE(shipments.service, bookings.service)' });
    const canonical = (s) => ({ 'Road Freight FTL': 'Road Freight', 'Air': 'Air Freight', 'Air Cargo': 'Air Freight', 'Sea': 'Sea Freight', 'Ocean Freight': 'Sea Freight', 'International Freight': 'International', 'Specialised & Hazardous': 'Special Cargo', 'Project & Heavy Lift': 'Special Cargo', 'Parcel Express': 'Last-mile Delivery' }[s] || s);
    const by = {}; for (const [s, amount] of Object.entries(raw)) { const k = canonical(s || 'Unspecified'); by[k] = n(by[k]) + n(amount); }
    const vals = Object.values(by).map(n);
    const total = vals.reduce((s, v) => s + v, 0);
    const max = Math.max(1.0, vals.length ? Math.max(...vals) : 0);
    const icons = { 'Road Freight': 'truck', International: 'globe', 'Air Freight': 'plane', 'Sea Freight': 'ship', Warehousing: 'warehouse', 'Special Cargo': 'boxes', 'Last-mile Delivery': 'package', 'Bulk Cargo': 'container' };
    const out = [];
    for (const [name, color] of Object.entries(ExecutiveDashboard.SERVICES)) {
      const a = n(by[name]);
      out.push([name === 'International' ? 'International Freight' : name, Fmt.money(a, CUR), total ? round(a / total * 100) + '%' : '0%', Math.trunc(round(a / max * 100)), icons[name], color]);
    }
    const other = total - Object.keys(ExecutiveDashboard.SERVICES).reduce((s, k) => s + n(by[k]), 0);   // services outside the standard list: the rows always add up to the total
    if (other > 0.005) out.push(['Other', Fmt.money(other, CUR), total ? round(other / total * 100) + '%' : '0%', Math.trunc(round(other / max * 100)), 'package', '#94A3B8']);
    return out;
  }

  // ───────────── trends

  /** Day / week / month buckets that fit the selected range. @return [unit, keys, labels] (sync) */
  buckets() {
    const days = this.to.diff(this.from, 'day', true) + 1;   // Carbon 3 diffInDays() is fractional
    const unit = days <= 31 ? 'day' : (days <= 150 ? 'week' : 'month');
    const keys = [];
    const labels = [];
    let c = this.bucketStart(this.from, unit);
    while (!c.isAfter(this.to)) {
      keys.push(fmtDate(c));
      labels.push(c.format(unit === 'month' ? 'MMM YYYY' : 'MMM DD'));
      c = unit === 'day' ? c.add(1, 'day') : (unit === 'week' ? c.add(1, 'week') : c.add(1, 'month'));   // dayjs month add clamps = addMonthNoOverflow
    }
    return [unit, keys, labels];
  }

  bucketStart(d, unit) {
    d = toDay(d);
    return unit === 'week' ? startOfWeek(d) : (unit === 'month' ? d.startOf('month') : d.startOf('day'));
  }

  /** Fold per-day aggregates (plain object day => value, already grouped in SQL) into the chart buckets, zero-filling gaps. */
  fold(perDay, unit, keys) {
    const out = {};
    for (const k of keys) out[k] = 0;
    const entries = perDay instanceof Map ? [...perDay.entries()] : Object.entries(perDay || {});
    for (const [day, v] of entries) {
      const k = fmtDate(this.bucketStart(toDay(day), unit));
      if (Object.prototype.hasOwnProperty.call(out, k)) out[k] += n(v);
    }
    return keys.map((k) => out[k]);
  }

  async trend() {
    const [unit, keys, labels] = this.buckets();
    const s = await this.ships().pluck(`${dayText('shipments.created_at')} AS d, COUNT(*) AS c`, 'd', 'c', { group: dayText('shipments.created_at') });
    const b = await this.books().pluck(`${dayText('bookings.created_at')} AS d, COUNT(*) AS c`, 'd', 'c', { group: dayText('bookings.created_at') });
    const series = [
      { name: 'Shipments', data: this.fold(s, unit, keys).map((v) => Math.trunc(v)) },
      { name: 'Bookings', data: this.fold(b, unit, keys).map((v) => Math.trunc(v)) },
    ];
    const sum = (a) => a.reduce((x, y) => x + y, 0);
    return { kind: 'line', labels, series, empty: sum(series[0].data) + sum(series[1].data) === 0 };
  }

  async revenueTrend() {
    const [unit, keys, labels] = this.buckets();
    const r = await this.invoices().pluck(`${dayText('invoices.issued_on')} AS d, SUM(${AMT}) AS a`, 'd', 'a', { group: dayText('invoices.issued_on') });
    const data = this.fold(r, unit, keys).map((v) => round(v, 2));
    return { kind: 'bar', labels, series: [{ name: 'Revenue (USD)', data }], empty: data.reduce((x, y) => x + y, 0) <= 0 };
  }

  // ───────────── branch / country performance

  async activeBranches() {
    const q = new Q('branches').where('status = ?', 'Active');
    if (this.branchId) q.where('id = ?', this.branchId);
    if (!this.branchId && this.country) q.where('country = ?', this.country);
    return (await q.rows('id, code, name, city, country, latitude, longitude')).map((b) => ({ ...b, id: Number(b.id) }));
  }

  /** One row per branch in scope, sorted by revenue then shipments. */
  async branchRows() {
    const branches = await this.activeBranches();
    if (!branches.length) return [];
    const ids = branches.map((b) => b.id);
    const cnt = async (a, z) => new Q('shipments').whereIn('branch_id', ids).whereBetween('created_at', fmtTs(a), fmtTs(z)).pluck('branch_id, COUNT(*) AS c', 'branch_id', 'c', { group: 'branch_id' });
    const ship = await cnt(this.from, this.to);
    const prev = this.prevFrom ? await cnt(this.prevFrom, this.prevTo) : null;
    const book = await new Q('bookings').whereIn('branch_id', ids).whereBetween('created_at', fmtTs(this.from), fmtTs(this.to)).pluck('branch_id, COUNT(*) AS c', 'branch_id', 'c', { group: 'branch_id' });
    const rev = this.canSeeRevenue
      ? await new Q('invoices').join('INNER JOIN shipments ON shipments.id = invoices.shipment_id').whereNull('shipments.deleted_at').whereIn('shipments.branch_id', ids)
        .whereBetween('invoices.issued_on', fmtDate(this.from), fmtDate(this.to)).pluck(`shipments.branch_id AS b, SUM(${AMT}) AS a`, 'b', 'a', { group: 'shipments.branch_id' })
      : {};

    const rows = branches.map((b) => {
      const s = n(ship[b.id]);
      const p = prev ? n(prev[b.id]) : null;
      return { name: b.name, country: b.country, shipments: s, bookings: n(book[b.id]), revenue: this.canSeeRevenue ? n(rev[b.id]) : null, growth: this.growth(s, p) };
    });
    rows.sort((a, b) => ((b.revenue || 0) - (a.revenue || 0)) || (b.shipments - a.shipments));
    return rows;
  }

  /** @return [text, direction (up|down|flat)] */
  growth(cur, prev) {
    if (prev === null || (prev === 0 && cur === 0)) return ['—', 'flat'];
    if (prev === 0) return ['New', 'up'];
    const p = (cur - prev) / prev * 100;
    return [(p >= 0 ? '▲ +' : '▼ −') + number_format(Math.abs(p), 1) + '%', p > 0 ? 'up' : (p < 0 ? 'down' : 'flat')];
  }

  countryRows(branchRows) {
    const by = new Map();
    for (const r of branchRows) {
      if (!by.has(r.country)) by.set(r.country, { country: r.country, branches: 0, shipments: 0, bookings: 0, revenue: this.canSeeRevenue ? 0.0 : null });
      const c = by.get(r.country);
      c.branches++;
      c.shipments += r.shipments;
      c.bookings += r.bookings;
      if (this.canSeeRevenue) c.revenue += r.revenue;
    }
    if (!this.country) for (const [code, name] of ExecutiveDashboard.OPERATING) if (![...by.keys()].some((k) => String(k).toLowerCase() === name.toLowerCase() || String(k).toUpperCase() === code)) by.set(name, { country: name, branches: 0, shipments: 0, bookings: 0, revenue: this.canSeeRevenue ? 0.0 : null });   // Chad-first: every operating country is listed, zero rows included
    const rows = [...by.values()];
    rows.sort((a, b) => ((b.revenue || 0) - (a.revenue || 0)) || (b.shipments - a.shipments));
    return rows;
  }

  // ───────────── map

  /** Pins = branches in scope coloured by health; routes = active (In Transit / Delayed) shipments between two branches. */
  async map() {
    const MAP_XY = ExecutiveDashboard.MAP_XY;
    const branches = await this.activeBranches();
    const by = {};
    if (branches.length) {
      const rows = await this.ships().whereIn('branch_id', branches.map((b) => b.id)).rows('branch_id, status, COUNT(*) AS c', { group: 'branch_id, status' });
      for (const r of rows) (by[Number(r.branch_id)] = by[Number(r.branch_id)] || []).push(r);
    } else {
      await this.ships().whereIn('branch_id', []).rows('branch_id');   // keeps parity (empty IN -> no rows)
    }
    const pins = [];
    for (const b of branches) {
      if (!MAP_XY[b.code]) continue;
      const st = {};
      for (const r of by[b.id] || []) st[r.status] = n(r.c);
      const delayed = n(st.Delayed);
      const active = ['In Transit','Dispatched','Arrived at Hub','Out for Delivery','Delivery Attempted'].reduce((a, k) => a + n(st[k]), 0) + delayed;
      const total = Object.values(st).reduce((s, v) => s + v, 0);
      const [x, y] = MAP_XY[b.code];
      pins.push({ x, y, name: b.name, city: b.city, lat: b.latitude != null ? Number(b.latitude) : null, lng: b.longitude != null ? Number(b.longitude) : null, total, active, delayed, color: delayed > 0 ? '#E5484D' : (active > 0 ? '#1765C0' : (total > 0 ? '#22A559' : '#94A3B8')) });
    }
    const cities = (await new Q('branches').rows('id, city, code')).map((c) => ({ ...c, id: Number(c.id) }));
    const at = (place) => cities.find((c) => place && String(place).toLowerCase().startsWith(String(c.city).toLowerCase()));
    const routes = new Map();
    const q = await this.ships().whereIn('status', ['In Transit', 'Delayed', 'Dispatched', 'Arrived at Hub', 'Out for Delivery', 'Delivery Attempted']).whereNotNull('branch_id').rows('branch_id, destination, COUNT(*) AS c', { group: 'branch_id, destination' });
    for (const row of q) {
      const from = cities.find((c) => c.id === Number(row.branch_id));
      const to = at(row.destination);
      if (!from || !to || from.id === to.id || !MAP_XY[from.code] || !MAP_XY[to.code]) continue;
      const k = from.code + '>' + to.code;
      if (!routes.has(k)) routes.set(k, { x1: MAP_XY[from.code][0], y1: MAP_XY[from.code][1], x2: MAP_XY[to.code][0], y2: MAP_XY[to.code][1], label: from.city + ' → ' + to.city, count: 0 });
      routes.get(k).count += n(row.c);
    }
    return { pins, routes: [...routes.values()] };
  }

  // ───────────── tables, metrics, alerts

  async recentShipments() {
    const rows = await this.ships().join('LEFT JOIN customers ON customers.id = shipments.customer_id')
      .rows(`shipments.id, shipments.number, shipments.origin, shipments.destination, shipments.service, shipments.status, ${dialect() === 'sqlite' ? 'shipments.eta' : 'CAST(shipments.eta AS TEXT)'} AS eta, customers.name AS customer_name`,
        { order: 'shipments.created_at DESC, shipments.id DESC', limit: 5 });
    return rows.map((s) => { const row = [s.number, s.customer_name || '—', s.origin + ' → ' + s.destination, s.service, s.status, s.eta ? toDay(s.eta).format('MMM DD, YYYY') : '—']; row.push(s.id); return row; });   // 7th element = shipment id (not a column)   // id rides on the row (not a cell) so the number can link to the shipment page
  }

  async metrics(activeVehicles) {
    const ot = await this.ships().where('status = ?', 'Delivered').whereNotNull('delivered_at').whereNotNull('eta')
      .first(`COUNT(*) AS n, COALESCE(SUM(CASE WHEN ${dateOnly('delivered_at')} <= eta THEN 1 ELSE 0 END), 0) AS ok`);
    let onTrip = await this.fleet('Vehicle').where('status = ?', 'On Trip').count();
    try {   // vehicles on a live trip = distinct vehicles of dispatches whose shipment is still moving
      const live = await new Q('dispatches').join('INNER JOIN shipments ON shipments.id = dispatches.shipment_id').whereNotNull('dispatches.vehicle_id')
        .whereIn('shipments.status', ['Dispatched', 'In Transit', 'Arrived at Hub', 'Out for Delivery', 'Delivery Attempted', 'Delayed']).first('COUNT(DISTINCT dispatches.vehicle_id) AS c');
      onTrip = Math.max(onTrip, live ? n(live.c) : 0);
    } catch (e) { /* keep fleet status count */ }
    const r = await this.ships().whereNotNull('customer_rating').first('COUNT(*) AS n, AVG(customer_rating) AS a');
    const csat = r && n(r.n) > 0 ? number_format(n(r.a), 1) + ' / 5' : '—';   // average of ratings captured at delivery
    let profit = null;
    if (this.canSeeRevenue && !this.geoActive()) {   // payouts are not branch-specific, so profit is only exact for the whole network
      const a = [fmtTs(this.from), fmtTs(this.to)]; const a2 = a;
      const haul = await new Q('transporter_payouts').whereIn('status', ['Approved', 'Paid']).whereBetween('created_at', ...a).sum('gross - commission')
        + await new Q('driver_payouts').whereIn('status', ['Approved', 'Paid']).whereBetween('created_at', ...a).sum('allowance + bonus');
      profit = await this.revenueByCurrency(); profit.XAF = (profit.XAF || 0) - haul;   // payouts are recorded in XAF
      // approved / paid expenses are costs too, in their own currency (never summed across currencies)
      try { const ex = await new Q('expenses').whereIn('status', ['Approved', 'Paid']).whereNull('deleted_at').whereBetween('created_at', ...a2).pluck("COALESCE(currency, 'XAF') AS c, SUM(amount) AS a", 'c', 'a', { group: "COALESCE(currency, 'XAF')" }); for (const [c, v] of Object.entries(ex)) profit[c] = (profit[c] || 0) - n(v); } catch (e) { /* expenses table optional */ }
    }
    return [
      ['On-Time Delivery', ot && n(ot.n) > 0 ? number_format(n(ot.ok) / n(ot.n) * 100, 1) + '%' : '—', 'target', '#1765C0', '#e1edfd'],
      ['Vehicle Utilization', activeVehicles > 0 ? number_format(onTrip / activeVehicles * 100, 1) + '%' : '—', 'truck', '#1765C0', '#e1edfd'],
      ['Gross Profit', profit === null ? '—' : perCur(profit), 'trending-up', '#22A559', '#dff5e7'],
      ['Customer Satisfaction', csat, 'star', '#F59E0B', '#fff1d9'],
    ];
  }

  async alerts() {
    const out = []; const stamp = new Map();   // title -> when it last happened, so the newest alert is listed first
    const when = (v) => (v ? (toDay(v) ? toDay(v).valueOf() : 0) : 0);
    const newest = (title, v) => stamp.set(title, Math.max(stamp.get(title) || 0, when(v)));
    // Action items first: things an admin has to approve / review.
    const act = async (title, label, q, col, color, icon, link, detail = null) => {
      const c = await q.count(); if (!(c > 0)) return;
      const at = await q.max(col); newest(title, at); if (detail) { try { const top = await q.first('id', { order: col + ' DESC, id DESC' }); if (top) link = [link[0], link[1], detail + top.id]; } catch (e) { /* keep the list link */ } }
      out.push([title, `${c} ${label}`, at ? diffForHumans(at) : '', color, icon, link]);
    };
    const safe = async (fn) => { try { await fn(); } catch (e) { /* a missing table must never hide the other alerts */ } };
    if (!this.geoActive || !this.geoActive()) {
      await safe(() => act('KYC Approval Needed', 'customer KYC document(s) waiting for review.', new Q('customer_documents').where('status = ?', 'Pending').whereNotNull('file_path').whereNull('deleted_at'), 'created_at', 'amber', 'shield-alert', ['customers', 'kyc-verification']));
      await safe(() => act('Partner Submissions to Review', 'transporter / driver submission(s) waiting for approval.', new Q('partner_records').where('status = ?', 'pending_review'), 'created_at', 'amber', 'file-check', ['drivers', 'driver-reviews']));
      await safe(() => act('Expenses Awaiting Approval', 'expense(s) need a decision.', new Q('expenses').where('status = ?', 'Pending'), 'created_at', 'blue', 'receipt', ['finance', 'expenses']));
      await safe(() => act('Transporter Payouts Pending', 'payout(s) waiting for approval.', new Q('transporter_payouts').where('status = ?', 'Pending'), 'created_at', 'blue', 'banknote', ['finance', 'transporter-payments']));
      await safe(() => act('Driver Payouts Pending', 'payout(s) waiting for approval.', new Q('driver_payouts').where('status = ?', 'Pending'), 'created_at', 'blue', 'banknote', ['finance', 'driver-payments']));
      // customer-app items an admin has to act on: price a quote, approve a parcel / warehouse booking, see new payments
      await safe(() => act('Quote Requests Awaiting a Price', 'customer quote request(s) need pricing (Pricing → Quotation Approval).', new Q('quotations').whereIn('status', ['Pending', 'Under Review']).whereNull('deleted_at'), 'created_at', 'amber', 'file-clock', ['pricing', 'quotation-approval'], '/admin/pricing/quotation-approval/'));
      await safe(() => act('Quotes Accepted by Customers', 'quote(s) accepted by the customer in the last 7 days; payment and booking approval may still be pending.', new Q('quotations').where('status = ?', 'Accepted').whereNull('deleted_at').where('updated_at >= ?', new Date(Date.now() - 7 * 864e5)), 'updated_at', 'green', 'circle-check', ['pricing', 'quotation-approval'], '/admin/pricing/quotation-approval/'));
      await safe(() => act('Quotes Rejected or Expired', 'quotation(s) rejected by the customer or expired in the last 7 days; open Quotation Approval to issue a revised quotation.', new Q('quotations').whereIn('status', ['Declined', 'Expired']).whereNull('deleted_at').where('updated_at >= ?', new Date(Date.now() - 7 * 864e5)), 'updated_at', 'amber', 'file-x', ['pricing', 'quotation-approval'], '/admin/pricing/quotation-approval/'));
      const qLink = ['pricing', 'quotation-approval'];
      await safe(() => act('Quotations Awaiting Approval', 'quotation(s) submitted and waiting for approval.', new Q('quotations').whereIn('workflow', ['Pending Approval', 'Under Review']).whereNull('deleted_at'), 'updated_at', 'amber', 'file-clock', qLink, '/admin/pricing/quotation-approval/'));
      await safe(() => act('Approved Quotations to Send', 'approved quotation(s) not yet sent to the customer.', new Q('quotations').where('workflow = ?', 'Approved').whereNull('deleted_at'), 'updated_at', 'blue', 'send', qLink, '/admin/pricing/quotation-approval/'));
      await safe(() => act('Quotations Accepted - Convert to Booking', 'customer-accepted quotation(s) waiting to be converted to a booking.', new Q('quotations').where('workflow = ?', 'Customer Accepted').whereNull('deleted_at'), 'updated_at', 'green', 'circle-check', qLink, '/admin/pricing/quotation-approval/'));
      await safe(() => act('Quotations Declined by Customers', 'quotation(s) declined by the customer in the last 7 days.', new Q('quotations').where('workflow = ?', 'Customer Declined').whereNull('deleted_at').where('updated_at >= ?', new Date(Date.now() - 7 * 864e5)), 'updated_at', 'red', 'x-circle', qLink, '/admin/pricing/quotation-approval/'));
      await safe(() => act('Parcel & Express Bookings to Approve', 'parcel booking(s) submitted and waiting for approval.', new Q('bookings').where('status = ?', 'Pending').where('service = ?', 'Parcel Express').whereNull('deleted_at'), 'created_at', 'blue', 'package', ['bookings', 'all-bookings'], '/admin/bookings/booking-details/'));
      await safe(() => act('Warehousing Bookings to Approve', 'warehousing booking(s) submitted and waiting for approval.', new Q('bookings').where('status = ?', 'Pending').where('service = ?', 'Warehousing').whereNull('deleted_at'), 'created_at', 'blue', 'warehouse', ['bookings', 'all-bookings'], '/admin/bookings/booking-details/'));
      await safe(() => act('Customer Payments Received', 'payment(s) received in the last 24 hours.', new Q('payments').where('status = ?', 'Success').whereNull('deleted_at').where('created_at >= ?', new Date(Date.now() - 864e5)), 'created_at', 'green', 'banknote', ['payments', 'transactions']));
      await safe(() => act('New Bookings Awaiting Review', 'new booking(s) submitted and waiting for review / approval.', new Q('bookings').whereIn('status', ['Pending', 'Submitted']).whereNull('deleted_at').where("service NOT IN ('Parcel Express', 'Warehousing')"), 'created_at', 'blue', 'package', ['bookings', 'all-bookings'], '/admin/bookings/booking-details/'));
      await safe(() => act('Booking Modification Requests', 'booking modification request(s) need a decision.', new Q('booking_modifications').where('status = ?', 'Pending'), 'created_at', 'amber', 'repeat', ['bookings', 'booking-modification']));
      await safe(() => act('Booking Cancellation Requests', 'booking cancellation request(s) need a decision.', new Q('booking_cancellations').where('status = ?', 'Pending'), 'created_at', 'amber', 'repeat', ['bookings', 'booking-modification']));
      // CRM & Marketing action items
      const d0 = new Date().toISOString().slice(0, 10); const d7 = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10);
      await safe(() => act('Promotional Offers Awaiting Approval', 'promotional offer(s) submitted and waiting for approval.', new Q('crm_offers').where('approval = ?', 'Pending'), 'updated_at', 'amber', 'ticket', ['crm', 'offers']));
      await safe(() => act('Promotional Offers Expiring Soon', 'active offer(s) end within 7 days.', new Q('crm_offers').where('status = ?', 'Active').where('ends_on >= ?', d0).where('ends_on <= ?', d7), 'updated_at', 'amber', 'ticket', ['crm', 'offers']));
      await safe(() => act('Unassigned Leads', 'lead(s) need a sales employee.', new Q('crm_leads').whereIn('status', ['New', 'Unassigned']).whereNull('owner_id').whereNull('deleted_at'), 'created_at', 'blue', 'target', ['crm', 'leads']));
      await safe(() => act('Lead Follow-ups Due', 'lead follow-up(s) are due.', new Q('crm_activities').where('entity = ?', 'lead').where('kind = ?', 'Follow-up').whereNull('done_at').where('due_at <= ?', new Date()), 'due_at', 'red', 'calendar-clock', ['crm', 'leads']));
      await safe(() => act('Communication Templates Awaiting Approval', 'template(s) need approval before use.', new Q('crm_templates').where('approval = ?', 'Pending'), 'updated_at', 'amber', 'file-check', ['crm', 'templates']));
      await safe(() => act('Campaign Messages Failed', 'campaign message(s) failed in the last 24 hours (check provider settings).', new Q('crm_comm_logs').where('status = ?', 'Failed').where('created_at >= ?', new Date(Date.now() - 864e5)), 'created_at', 'red', 'mail-x', ['crm', 'templates']));
    }
    const delayed = () => this.geo(new Q('shipments').where('status = ?', 'Delayed'), 'shipments.branch_id');
    let cnt = await delayed().count();
    if (cnt > 0) {
      const last = await delayed().first('number, origin, destination, updated_at', { order: 'updated_at DESC' });
      newest('Shipment Delay Alert', last.updated_at);
      out.push(['Shipment Delay Alert', cnt === 1 ? `${last.number} (${last.origin} → ${last.destination}) is delayed.` : `${cnt} shipments are delayed; latest ${last.number} (${last.origin} → ${last.destination}).`, diffForHumans(last.updated_at), 'red', 'triangle-alert']);
    }
    const maint = () => this.fleet('Vehicle').where('status = ?', 'Maintenance');
    cnt = await maint().count();
    if (cnt > 0) {
      const mx = await maint().max('updated_at'); newest('Vehicles in Maintenance', mx);
      out.push(['Vehicles in Maintenance', `${cnt} ` + (cnt === 1 ? 'vehicle is' : 'vehicles are') + ' currently in maintenance.', mx ? diffForHumans(mx) : '', 'amber', 'wrench']);
    }
    const pend = () => this.geo(new Q('bookings').whereIn('status', ['Pending', 'Under Review']).where("service NOT IN ('Parcel Express', 'Warehousing')"), 'bookings.branch_id');
    cnt = await pend().count();
    if (cnt > 0) {
      newest('Bookings Awaiting Approval', await pend().max('created_at'));
      out.push(['Bookings Awaiting Approval', `${cnt} ` + (cnt === 1 ? 'booking needs' : 'bookings need') + ' review.', diffForHumans(await pend().max('created_at')), 'blue', 'info', ['bookings', 'all-bookings', '/admin/bookings/booking-details/' + ((await pend().first('id', { order: 'created_at DESC, id DESC' })) || {}).id]]);
    }
    const tq = new Q('transporters').where('status = ?', 'Active');
    if (this.country && !this.branchId) tq.where('country = ?', this.country);
    const t = await tq.first('name, created_at', { order: 'created_at DESC' });
    if (t && !toDay(t.created_at).isBefore(dayjs.utc().subtract(30, 'day'))) {
      newest('New Transporter Onboarded', t.created_at);
      out.push(['New Transporter Onboarded', `${t.name} has been approved and activated.`, diffForHumans(t.created_at), 'green', 'circle-check']);
    }
    out.sort((a, b) => (stamp.get(b[0]) || 0) - (stamp.get(a[0]) || 0));   // most recent first
    const nowMs = Date.now(); for (const o of out) if ((stamp.get(o[0]) || 0) > nowMs) o[2] = 'just now';   // never show a time in the future
    return out.length ? out : [['All clear', 'No delays, maintenance or approvals need attention.', 'now', 'green', 'circle-check']];
  }
}

module.exports = ExecutiveDashboard;
