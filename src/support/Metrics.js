'use strict';
/**
 * Real KPI values computed from the relational tables (port of app/Support/Metrics.php).
 *
 * DB access: the Eloquent builders of the PHP code are replaced by a tiny fluent raw-SQL builder (QB, below) that
 * mirrors the Laravel builder methods used here (where/whereIn/whereBetween/join/selectRaw/groupBy/get/count/sum/...).
 * The ExecutiveDashboard (ctx) methods ships()/books()/invoices()/fleet()/geo() are expected to return builders with the
 * SAME fluent API (the Node ExecutiveDashboard may reuse Metrics.QB). Metrics::$ctx lives in requestContext.
 */
const dayjs = require('dayjs');
dayjs.extend(require('dayjs/plugin/utc'));
const requestContext = require('./requestContext');
const php = require('../utils/compat');
const Fmt = require('./Fmt');
const Store = require('./Store');
const Domain = require('../services/Domain');

const { number_format, round, array_sum } = php;

// ───────────────────────────── helpers

const isDay = (v) => dayjs.isDayjs(v) || v instanceof Date;
const fmtDt = (d) => dayjs.utc(d).format('YYYY-MM-DD HH:mm:ss');
const fmtD = (d) => dayjs.utc(d).format('YYYY-MM-DD');
const bindv = (v) => (isDay(v) ? fmtDt(v) : v);
const now = () => dayjs.utc();
const today = () => dayjs.utc().format('YYYY-MM-DD');

/** PHP array `+`: left keys win, then the right-hand keys that are not present are appended. */
/** Database-backed chart definition (DatasetMetrics.CHART) -> finished block, or null when none is defined. */
async function chartSpec(key, b) {
  const f = (require('./DatasetMetrics').CHART[key] || {})[b.title || ''];
  if (!f) return null;
  const r = await f();
  return r ? plus(r, b) : plus(b, { empty: true });
}
function plus(a, b) {
  const o = { ...a };
  for (const k of Object.keys(b)) if (!(k in o)) o[k] = b[k];
  return o;
}

/** Deep copy of plain arrays/objects (PHP arrays are values). */
function cl(v) {
  if (Array.isArray(v)) return v.map(cl);
  if (v && Object.getPrototypeOf(v) === Object.prototype) {
    const o = {};
    for (const k of Object.keys(v)) o[k] = cl(v[k]);
    return o;
  }
  return v;
}

const db = () => require('../models');

const _tables = new Set();
async function hasTable(name) {   // Schema::hasTable
  if (_tables.has(name)) return true;
  const ok = await db().db.hasTable(name);
  if (ok) _tables.add(name);
  return ok;
}

// ───────────────────────────── fluent facade over ExecutiveDashboard.Q (the shared raw-SQL builder)
// Eloquent builders of the PHP code -> QB (Laravel-like fluent API) wrapping a Q. Query objects returned by the
// ExecutiveDashboard (ships()/books()/invoices()/fleet()) are raw Q's and are wrapped with W(q).

const Q = () => require('../services/ExecutiveDashboard').Q;

class QB {
  constructor(q) { this.q = q; this._sel = null; this._grp = null; this._ord = null; this._dist = false; }

  where(col, op, val) {
    if (val === undefined) { val = op; op = '='; }
    this.q.where(`${col} ${op} ?`, bindv(val));
    return this;
  }
  whereKey(id) { return this.where('id', id); }
  whereRaw(sql, binds = []) { this.q.whereRaw(sql, binds); return this; }
  whereNull(col) { this.q.whereNull(col); return this; }
  whereNotNull(col) { this.q.whereNotNull(col); return this; }
  whereDate(col, val) { this.q.where(`DATE(${col}) = ?`, val); return this; }
  whereBetween(col, [a, z]) { this.q.whereBetween(col, bindv(a), bindv(z)); return this; }
  whereIn(col, vals) {
    if (vals instanceof QB) this.q.whereInSub(col, vals.q, vals._sel || 'id');
    else this.q.whereIn(col, vals);
    return this;
  }
  whereNotIn(col, vals) {
    vals = Array.from(vals);
    if (!vals.length) return this;
    this.q.where(`${col} NOT IN (${vals.map(() => '?').join(', ')})`, ...vals);
    return this;
  }
  join(table, a, op, b) { this.q.join(`INNER JOIN ${table} ON ${a} ${op} ${b}`); return this; }
  select(col) { this._sel = col; return this; }
  selectRaw(sql) { this._sel = sql; return this; }
  groupBy(col) { this._grp = col; return this; }
  orderByDesc(col) { this._ord = col + ' DESC'; return this; }
  distinct() { this._dist = true; return this; }

  _o() { const o = {}; if (this._grp) o.group = this._grp; if (this._ord) o.order = this._ord; if (this._dist) o.distinct = true; return o; }
  async get() { return this.q.rows(this._sel || '*', this._o()); }
  async first() { return this.q.first(this._sel || '*', this._o()); }
  async value(col) { const r = await this.first(); return r && r[col] !== undefined ? r[col] : null; }
  async pluck(valueCol, keyCol) {
    const out = {};
    for (const r of await this.get()) out[r[keyCol]] = r[valueCol];
    return out;
  }
  async count(col = '*') { return this._dist && col !== '*' ? this.q.countDistinct(col) : this.q.count(col); }
  async sum(expr) { return Number(await this.q.sum(expr)) || 0; }
  async avg(expr) { const v = await this.q.scalar(`AVG(${expr})`); return v === null || v === undefined ? null : Number(v); }
}

const W = (q) => new QB(q);
const T = (table) => new QB(new (Q())(table));
const SOFT = { Shipment: 'shipments', Booking: 'bookings', Invoice: 'invoices', Vehicle: 'vehicles', Driver: 'drivers', Customer: 'customers', Expense: 'expenses', Payment: 'payments', TransporterPayout: 'transporter_payouts', DriverPayout: 'driver_payouts', Transporter: 'transporters' };
/** Eloquent model query (SoftDeletes scope applied: Q does it for its known tables, payments explicitly). */
const M = (name) => { const q = T(SOFT[name]); if (name === 'Payment') q.whereNull('payments.deleted_at'); return q; };

/** TransporterPayout::net() / DriverPayout::net() summed over the rows of a query. */
const tpNet = async (q) => (await q.get()).reduce((a, p) => a + round(Number(p.gross) - Number(p.commission), 2), 0);
const dpNet = async (q) => (await q.get()).reduce((a, p) => a + round(Number(p.allowance) + Number(p.bonus), 2), 0);

/** Workflow::readyForDispatch() equivalent: pending shipments that have no Assigned/Completed dispatch. */
function readyForDispatch() {
  return M('Shipment').where('shipments.status', 'Pending')
    .whereRaw("NOT EXISTS (SELECT 1 FROM dispatches WHERE dispatches.shipment_id = shipments.id AND dispatches.status IN ('Assigned', 'Completed'))");
}

// ───────────────────────────── time buckets (Carbon semantics)

function subMonths(d, i) {   // Carbon subMonths() with overflow
  return dayjs.utc(new Date(Date.UTC(d.year(), d.month() - i, d.date(), d.hour(), d.minute(), d.second(), d.millisecond())));
}
const startOfWeek = (d) => d.subtract((d.day() + 6) % 7, 'day').startOf('day');

/** @returns {Promise<[string[], number[]]>} */
async function monthly(n, fn) {
  const l = []; const v = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = subMonths(now(), i);
    l.push(d.format('MMM'));
    v.push(round(Number(await fn(d.startOf('month'), d.endOf('month'))) || 0, 2));
  }
  return [l, v];
}
async function weekly(n, fn) {
  const l = []; const v = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = now().subtract(i * 7, 'day');
    const s = startOfWeek(d);
    l.push(s.format('MMM DD'));
    v.push(Number(await fn(s, s.add(6, 'day').endOf('day'))) || 0);
  }
  return [l, v];
}

const pct = (n, d) => (d > 0 ? number_format(n / d * 100, 1) + '%' : '—');

// ───────────────────────────── Metrics

class Metrics {
  /** Dashboard filters for the current request (per-request state, was a static). */
  static get ctx() { return requestContext.get('metrics.ctx', null); }
  static set ctx(v) { requestContext.set('metrics.ctx', v || null); }

  static async apply(module, screen, s) {
    s = cl(s);
    const ctx = Metrics.ctx;
    if (ctx && module === 'dashboard') {   // dashboards: every block is filter-aware
      const DashboardPanels = require('../services/DashboardPanels');
      s = await DashboardPanels.apply(s, ctx);
      if (screen === 'business-alerts') {
        const k = await (new DashboardPanels(ctx)).alertKpis();
        for (const [i, b] of s.blocks.entries()) {
          if ((b.t || '') === 'kpis') {
            for (const [j, it] of b.items.entries()) {
              s.blocks[i].items[j].value = (k[it.label] !== null && k[it.label] !== undefined) ? k[it.label] : '—';
              s.blocks[i].items[j].delta = '';
            }
          }
        }
      }
    }
    if (!Metrics.SCREENS.includes(`${module}/${screen}`)) {
      return screen === 'business-alerts' && module === 'dashboard' ? s : Metrics.generic(s, `${module}/${screen}`);
    }
    for (const [i, b] of s.blocks.entries()) {
      const t = b.t || '';
      if (t === 'kpis') {
        s.blocks[i] = await Metrics.applyBlock(b, `${module}/${screen}`);
      } else if ((t === 'chart' || t === 'bars') && (b.dyn === undefined || b.dyn === null)) {
        s.blocks[i] = (await chartSpec(`${module}/${screen}`, b)) || await Metrics.chart(b);
      }
    }
    return s;
  }

  // ───────────── every other screen

  /**
   * Screens without a curated mapping: KPIs and charts are derived from the screen's own table when
   * that table runs on real data; otherwise they show "—" / "No data yet". Never a sample number.
   */
  static async generic(s, key = '') {
    const cur = await Metrics.curated(key);
    let ds = null;
    for (const b of s.blocks) {
      if ((b.t || '') === 'table' && Domain.handles(b.ds)) { ds = b.ds; break; }
    }
    const t = ds ? await Store.table(ds) : null;
    for (const [i, b] of s.blocks.entries()) {
      const type = b.t || '';
      if (type === 'kpis') {
        for (const [j, k] of b.items.entries()) {
          const ck = (cur.kpi && cur.kpi[k.label]) || (require('./MetricSpecs')[key] || {})[k.label];
          s.blocks[i].items[j].value = ck ? await ck() : (t ? ((await Metrics.fromTable(ds, t, k.label)) ?? '—') : '—');
          s.blocks[i].items[j].delta = '';
        }
      } else if (type === 'chart' || type === 'bars') {
        const cc = cur.chart && cur.chart[b.title || ''];
        s.blocks[i] = cc ? await cc(b) : ((await chartSpec(key, b)) || (t ? Metrics.chartFromTable(ds, t, b) : plus(b, { empty: true })));
      }
    }
    return s;
  }

  /** Real KPIs / charts for dashboards whose data lives in other tables. */
  static async curated(key) {
    const dbq = (t) => T(t).whereNull(`${t}.deleted_at`);   // DB::table($t)->whereNull('deleted_at')
    const line = (series, labels) => (b) => series.reduce((a, x) => a + array_sum(x.data), 0) > 0
      ? plus({ series: series.map((x) => x.name), real: { labels, series } }, b) : plus(b, { empty: true });
    const items = (rows) => (b) => rows.reduce((a, r) => a + Number(r[1]), 0) > 0 ? plus({ items: rows, sub: '' }, b) : plus(b, { empty: true });
    const wk = async (f) => (await weekly(8, f))[1];
    const wl = (await weekly(8, async () => 0))[0];

    switch (key) {
      case 'support/support-dashboard':
        return {
          kpi: {
            'Open Tickets': async () => number_format(await dbq('tickets').where('status', '!=', 'Resolved').count()),
            'Avg. First Response': async () => {
              const t = await dbq('tickets').whereNotNull('first_response_at').get();
              if (!t.length) return '—';
              const h = t.reduce((a, x) => a + (dayjs(x.first_response_at).valueOf() - dayjs(x.created_at).valueOf()) / 60000 / 60, 0) / t.length;
              return h < 1 ? round(h * 60) + ' min' : number_format(h, 1) + ' h';
            },
            CSAT: async () => {
              const r = await dbq('tickets').where('csat', '>', 0).get();
              return r.length ? number_format(r.reduce((a, x) => a + Number(x.csat), 0) / r.length, 1) + ' / 5' : '—';
            },
            'Resolved Today': async () => number_format(await dbq('tickets').where('status', 'Resolved').whereDate('updated_at', today()).count()),
            'SLA Breached': async () => {
              const SLA_HOURS = require('../services/Entities').SLA_HOURS;
              const rows = await dbq('tickets').where('status', '!=', 'Resolved').get();
              return number_format(rows.filter((t) => dayjs(t.created_at).add((SLA_HOURS[t.priority] ?? 24), 'hour').isBefore(dayjs.utc())).length);
            },
          },
          chart: {
            'Tickets by Channel': items(await Promise.all(['App', 'Phone', 'Email', 'WhatsApp'].map(async (ch) => [ch, await dbq('tickets').where('channel', ch).count()]))),
            'Ticket Volume': line([{ name: 'Tickets', data: await wk((a, z) => dbq('tickets').whereBetween('created_at', [a, z]).count()) }], wl),
          },
        };
      case 'marketplace/marketplace-overview':
      case 'marketplace/available-loads':
      case 'marketplace/transporter-bids':
      case 'marketplace/load-awards': {
        const { MarketplaceLoad: L, MarketplaceBid: B, Op } = db();
        const day0 = now().startOf('day').toDate();
        const pct = (n) => (n === null ? '—' : (n > 0 ? '+' : '') + number_format(n, 1) + '%');
        const savings = async () => {
          const aw = await L.findAll({ where: { status: 'Awarded' }, attributes: ['budget', 'awarded_bid_id'] });
          const bids = await B.findAll({ where: { id: aw.map((l) => l.awarded_bid_id) }, attributes: ['id', 'amount'] });
          const amt = Object.fromEntries(bids.map((b) => [b.id, Number(b.amount)]));
          const v = aw.filter((l) => Number(l.budget) > 0 && amt[l.awarded_bid_id] !== undefined).map((l) => (Number(l.budget) - amt[l.awarded_bid_id]) / Number(l.budget) * 100);
          return v.length ? v.reduce((a, x) => a + x, 0) / v.length : null;
        };
        const status = async (st) => L.count({ where: { status: st } });
        const loadWk = await weekly(8, (a, z) => L.count({ where: { created_at: { [Op.between]: [a.toDate(), z.toDate()] } } }));
        const bidWk = await weekly(8, (a, z) => B.count({ where: { created_at: { [Op.between]: [a.toDate(), z.toDate()] } } }));
        return {
          kpi: {
            'Open Loads': async () => number_format(await status('Open')),
            Open: async () => number_format(await status('Open')),
            'Active Bidders': async () => number_format((await B.findAll({ where: { status: 'Submitted' }, attributes: ['transporter_id'], group: ['transporter_id'] })).length),
            'Bids Today': async () => number_format(await B.count({ where: { created_at: { [Op.gte]: day0 } } })),
            'Avg. Savings': async () => { const v = await savings(); return v === null ? '—' : number_format(v, 1) + '%'; },
            'Awarded (7d)': async () => number_format(await L.count({ where: { status: 'Awarded', updated_at: { [Op.gte]: now().subtract(7, 'day').toDate() } } })),
            'Awarded (30d)': async () => number_format(await L.count({ where: { status: 'Awarded', updated_at: { [Op.gte]: now().subtract(30, 'day').toDate() } } })),
            'Closing Today': async () => number_format(await L.count({ where: { status: 'Open', closes_at: { [Op.between]: [day0, now().endOf('day').toDate()] } } })),
            'No Bids Yet': async () => number_format((await L.findAll({ where: { status: 'Open' }, include: [{ association: 'bids', required: false }] })).filter((l) => l.bids.length === 0).length),
            'Avg. Budget': async () => { const a = await L.findAll({ where: { status: 'Open' }, attributes: ['budget'] }); return a.length ? number_format(a.reduce((x, l) => x + Number(l.budget), 0) / a.length) : '—'; },
            'Pending Review': async () => number_format(await B.count({ where: { status: 'Submitted' } })),
            Accepted: async () => number_format(await B.count({ where: { status: 'Accepted' } })),
            'Avg. Bid vs Budget': async () => {
              const bids = await B.findAll({ include: [{ association: 'load' }] });
              const v = bids.filter((b) => Number(b.load.budget) > 0).map((b) => (Number(b.amount) - Number(b.load.budget)) / Number(b.load.budget) * 100);
              return v.length ? pct(v.reduce((a, x) => a + x, 0) / v.length) : '—';
            },
            'Total Value': async () => number_format(Number(await B.sum('amount', { where: { status: 'Accepted' } })) || 0),
            'Repeat Winners': async () => {
              const w = await B.findAll({ where: { status: 'Accepted' }, attributes: ['transporter_id'] });
              const c = {}; w.forEach((x) => { c[x.transporter_id] = (c[x.transporter_id] || 0) + 1; });
              const n = Object.keys(c).length; return n ? number_format(Object.values(c).filter((v) => v > 1).length / n * 100) + '%' : '—';
            },
          },
          chart: {
            'Loads & Bids': line([{ name: 'Loads Posted', data: loadWk[1] }, { name: 'Bids Received', data: bidWk[1] }], loadWk[0]),
            'Loads by Status': items(await Promise.all(['Open', 'Awarded', 'Cancelled'].map(async (st) => [st, await status(st)]))),
          },
        };
      }
      case 'pricing/pricing-dashboard': {
        const qs = await Promise.all(['Pending', 'Approved', 'Rejected'].map(async (st) => [st, await dbq('quotations').where('status', st).count()]));
        return { kpi: {}, chart: { 'Quote Outcomes': items(qs) } };
      }
      case 'fleet/fuel-expenses': {
        const cost = await wk((a, z) => dbq('fuel_logs').whereBetween('logged_on', [fmtD(a), fmtD(z)]).sum('cost'));
        return { kpi: {}, chart: { 'Fuel Spend': line([{ name: 'Fuel cost', data: cost }], wl) } };
      }
      case 'branches/branch-targets': {
        const H = require('../services/EntitiesExtra').helpers;
        const list = await db().sequelize.query('SELECT t.*, b.name AS bname FROM branch_targets t JOIN branches b ON b.id = t.branch_id WHERE t.deleted_at IS NULL AND t.period = :p', { replacements: { p: dayjs().format('YYYY-MM') }, type: 'SELECT' });
        const rows = [];
        for (const t of list) { const a = await H.achieved(t); rows.push([t.bname, Number(t.revenue_target) > 0 ? Math.round(a.rev / Number(t.revenue_target) * 1000) / 10 : 0]); }
        return { kpi: {}, chart: { 'Achievement by Branch': (b) => (rows.length ? plus({ series: ['Achievement %'], real: { labels: rows.map((r) => r[0]), series: [{ name: 'Achievement %', data: rows.map((r) => r[1]) }] } }, b) : plus(b, { empty: true })) } };
      }
      case 'hr/hr-dashboard': {
        const head = await T('employees').join('departments', 'departments.id', '=', 'employees.department_id').whereNull('employees.deleted_at')
          .where('employees.status', 'Active').selectRaw('departments.name n, count(*) c').groupBy('departments.name').orderByDesc('c').get();
        return {
          kpi: {
            Employees: async () => number_format(await dbq('employees').where('status', 'Active').count()),
            'On Leave': async () => number_format(await dbq('employees').where('status', 'On Leave').count()),
            'Attrition (12m)': async () => {
              const left = await dbq('employees').where('status', 'Terminated').where('left_on', '>=', fmtD(now().subtract(1, 'year'))).count();
              const base = (await dbq('employees').whereIn('status', ['Active', 'On Leave']).count()) + left;
              return base ? number_format(left / base * 100, 1) + '%' : '—';
            },
          },
          chart: {
            'Headcount by Department': items(head.map((r) => [r.n, Number(r.c) | 0])),
            'Hires vs Exits': line([{ name: 'Hires', data: (await monthly(8, (a, z) => dbq('employees').whereBetween('joined_on', [a, z]).count()))[1] }], (await monthly(8, async () => 0))[0]),
          },
        };
      }
      case 'crm/crm-dashboard': {
        const stageRows = [];
        for (const st of ['New', 'Contacted', 'Qualified', 'Proposal', 'Won', 'Lost']) stageRows.push([st, await dbq('leads').where('stage', st).count()]);
        return {
          kpi: {
            'Open Leads': async () => number_format(await dbq('leads').whereNotIn('stage', ['Won', 'Lost']).count()),
            'Pipeline Value': async () => Fmt.money(await dbq('leads').whereNotIn('stage', ['Won', 'Lost']).sum('est_value')),
            'Win Rate': async () => pct(await dbq('leads').where('stage', 'Won').count(), await dbq('leads').whereIn('stage', ['Won', 'Lost']).count()),
            'Avg. Deal': async () => { const n = await dbq('leads').where('stage', 'Won').count(); return n ? Fmt.money(await dbq('leads').where('stage', 'Won').sum('est_value') / n) : '—'; },
          },
          chart: {
            'Pipeline by Stage': items(stageRows),
            'Leads vs Won': line([
              { name: 'Leads', data: await wk((a, z) => dbq('leads').whereBetween('created_at', [a, z]).count()) },
              { name: 'Won', data: await wk((a, z) => dbq('leads').where('stage', 'Won').whereBetween('updated_at', [a, z]).count()) },
            ], wl),
          },
        };
      }
      case 'warehouse/warehouse-overview': {
        const Stock = require('../services/Stock');
        const whRows = async () => (await Stock.table('warehouses')).rows;
        return {
          kpi: {
            Warehouses: async () => number_format(await dbq('warehouses').count()),
            'Total Capacity': async () => number_format(await dbq('warehouses').sum('capacity')),
            Utilisation: async () => {
              const rows = await whRows();
              return rows.length && array_sum(rows.map((r) => r[2])) > 0
                ? number_format(array_sum(rows.map((r) => r[2] * r[3] / 100)) / array_sum(rows.map((r) => r[2])) * 100, 1) + '%' : '—';
            },
            'Inbound Today': async () => number_format(await T('stock_movements').where('type', 'in').whereDate('planned_on', today()).count()),
            'Outbound Today': async () => number_format(await T('stock_movements').where('type', 'out').whereDate('planned_on', today()).count()),
          },
          chart: {
            'Utilisation by Warehouse': async (b) => {
              const rows = await whRows();
              return rows.length ? plus({ series: ['Utilisation %'], real: { labels: rows.map((r) => r[0]), series: [{ name: 'Utilisation %', data: rows.map((r) => r[3]) }] } }, b) : plus(b, { empty: true });
            },
            'Stock by Category': async (b) => {
              const { InventoryItem } = db();
              const by = new Map();
              for (const i of await InventoryItem.findAll()) {
                by.set(i.name, (by.get(i.name) || 0) + Math.max(0, await i.onHand()));
              }
              const sorted = [...by.entries()].sort((x, y) => y[1] - x[1]);   // arsort (stable)
              return array_sum(sorted.map((e) => e[1])) > 0 ? plus({ items: sorted.map((e) => [e[0], e[1]]), sub: '' }, b) : plus(b, { empty: true });
            },
          },
        };
      }
      default: return {};
    }
  }

  /** Count of records ("Total …") or of records in a status/category named by the KPI label. */
  static async fromTable(ds, t, label) {
    const key = php.strtolower(php.trim(label));
    if (/^(total|all)\b/.test(key)) return number_format(t.rows.length);
    const opts = await Domain.options(ds);
    for (const [ci, c] of t.cols.entries()) {
      if (!['status', 'pill'].includes(c.type)) continue;
      let n = 0;
      for (const r of t.rows) { if (php.strtolower(String(r[ci] ?? '')) === key) n++; }
      if (n > 0 || ((opts && opts[ci]) || []).map((x) => php.strtolower(String(x))).includes(key)) return number_format(n);
    }
    return null;
  }

  /** Donut / horizontal bar charts titled by status or category become a distribution of that column. */
  static chartFromTable(ds, t, b) {
    const title = php.strtolower(b.title || '');
    if ((b.t || '') !== 'chart' || !['donut', 'hbar'].includes(b.kind || '')) return plus(b, { empty: true });
    // Only use a column whose own name appears in the chart title ("... by Priority" -> the Priority column).
    for (const [ci, c] of t.cols.entries()) {
      if (!['status', 'pill'].includes(c.type) || !title.includes(php.strtolower(php.trim(c.label)))) continue;
      const counts = new Map();
      for (const r of t.rows) {
        const v = String(r[ci] ?? '');
        if (v !== '') counts.set(v, (counts.get(v) || 0) + 1);
      }
      const sorted = [...counts.entries()].sort((x, y) => y[1] - x[1]);
      return sorted.length ? plus({ items: sorted.map((e) => [e[0], e[1]]), sub: '' }, b) : plus(b, { empty: true });
    }
    return plus(b, { empty: true });
  }

  static async applyBlock(b, key = '') {
    b = cl(b);
    const ctx = Metrics.ctx;
    const m = ctx ? await Metrics.scopedValues(ctx) : await Metrics.values();
    for (const [i, k] of b.items.entries()) {
      const spec = !ctx && (require('./MetricSpecs')[key] || {})[k.label];
      b.items[i].value = (m[k.label] !== null && m[k.label] !== undefined) ? m[k.label] : (spec ? await spec() : '—');
      b.items[i].delta = '';
      if (ctx) b.items[i].label = String(k.label).split('(30d)').join('(period)');
    }
    return b;
  }

  /** The same KPIs as values(), computed for the selected date range / country / branch. Figures with no branch link show "—" under a geo filter. */
  static async scopedValues(c) {
    if (!(await hasTable('expenses'))) return {};
    const n = (v) => number_format(v);
    const money = (v) => (c.canSeeRevenue ? Fmt.money(v) : 'Restricted');
    const geo = c.geoActive();
    const ship = Number(await W(c.ships()).count());
    const book = Number(await W(c.books()).count());
        const vsRows = await W(c.fleet('Vehicle')).selectRaw('status, COUNT(*) c').groupBy('status').pluck('c', 'status');
    const vs = {}; for (const k of Object.keys(vsRows)) vs[k] = Number(vsRows[k]);
    const vsSum = (keys) => Object.keys(vs).filter((k) => !keys || keys.includes(k)).reduce((a, k) => a + vs[k], 0);
    const vehicles = vsSum();
    const maint = vs.Maintenance || 0;
    const onTrip = vs['On Trip'] || 0;
    const avail = vs.Available || 0;
    const inv = await W(c.invoices()).selectRaw('COALESCE(SUM(invoices.amount),0) a, COALESCE(SUM(invoices.paid),0) p').first();
    const invoiced = Number(inv.a);
    const from = dayjs.utc(c.from); const to = dayjs.utc(c.to);
    const range = [from, to];
    let cost = null; let haul = null;
    if (!geo) {   // expenses and payouts are not tied to a branch, so these only exist for the whole network
      cost = Number(await M('Expense').whereIn('status', ['Approved', 'Paid']).whereBetween('spent_on', [fmtD(from), fmtD(to)]).sum('amount'));
      haul = Number(await M('TransporterPayout').whereIn('status', ['Approved', 'Paid']).whereBetween('created_at', range).sum('gross - commission'))
        + Number(await M('DriverPayout').whereIn('status', ['Approved', 'Paid']).whereBetween('created_at', range).sum('allowance + bonus'));
    }
    const pay = M('Payment').where('status', 'Success').whereBetween('paid_on', [fmtD(from), fmtD(to)]);
    if (geo) pay.whereIn('invoice_id', T('invoices').select('id').whereIn('shipment_id', W(c.geo(T('shipments').select('id').q)).select('id')));
    const dialect = db().sequelize.getDialect();
    const hExpr = dialect === 'sqlite' ? 'AVG((julianday(delivered_at) - julianday(created_at)) * 24)'
      : (dialect === 'postgres' ? 'AVG(FLOOR(EXTRACT(EPOCH FROM (delivered_at - created_at)) / 3600))' : 'AVG(TIMESTAMPDIFF(HOUR, created_at, delivered_at))');
    const days = await W(c.ships()).whereNotNull('delivered_at').selectRaw(hExpr + ' h').value('h');
    const ot = await W(c.ships()).where('status', 'Delivered').whereNotNull('delivered_at').whereNotNull('eta')
      .selectRaw('COUNT(*) n, COALESCE(SUM(CASE WHEN DATE(delivered_at) <= eta THEN 1 ELSE 0 END),0) ok').first();
    const customers = Number(await W(c.ships()).distinct().count('customer_id'));
    const st = async (s) => n(await W(c.ships()).where('status', s).count());
    const branches = () => {
      const q = T('branches').where('status', 'Active');
      if (c.branchId) q.whereKey(c.branchId);
      if (!c.branchId && c.country) q.where('country', c.country);
      return q;
    };
    const dash = (v, ok = true) => (ok && v !== null ? v : '—');
    const cls = c.constructor || {};
    const ACTIVE_VEHICLE = cls.ACTIVE_VEHICLE || ['Available', 'On Trip'];
    const ACTIVE_DRIVER = cls.ACTIVE_DRIVER || ['Available', 'On Trip'];
    const avgRating = geo ? null : await M('Driver').whereIn('status', ACTIVE_DRIVER).where('rating', '>', 0).avg('rating');
    const otN = ot ? Number(ot.n) : 0;

    return {
      'Total Shipments': n(ship), 'Total Bookings': n(book),
      'Operating Cost': dash(cost === null ? null : money(cost)),
      'Gross Profit': dash(haul === null || !c.canSeeRevenue ? null : money(invoiced - haul)),
      'Net Margin': dash(haul === null || invoiced <= 0 || !c.canSeeRevenue ? null : number_format((invoiced - haul - cost) / invoiced * 100, 1) + '%'),
      Payables: '—',
      'Total Revenue': money(invoiced), 'Revenue (30d)': money(invoiced),
      Receivables: money(invoiced - Number(inv.p)),
      'Collections (30d)': money(await pay.sum('amount')),
      'Conversion Rate': pct(await W(c.ships()).whereNotNull('booking_id').count(), book),
      'Cancellation Rate': pct(await W(c.books()).where('status', 'Rejected').count(), book),
      'Avg. Delivery Time': days === null || days === undefined ? '—' : number_format(Number(days) / 24, 1) + ' days',
      'Active Vehicles': n(vsSum(ACTIVE_VEHICLE)), 'Active Drivers': n(await c.activeDrivers()), 'Active Transporters': n(await c.activeTransporters()),
      'Total Vehicles': n(vehicles), 'On Trip': n(onTrip), Available: n(avail), Maintenance: n(maint), 'In Maintenance': n(maint),
      'Idle Vehicles': n(avail), 'Unassigned Vehicles': n(avail),
      Utilisation: pct(onTrip, vehicles - maint),
      'Total Customers': n(customers),
      'Avg. Revenue / Customer': customers > 0 ? money(invoiced / customers) : '—',
      'In Transit': n(await W(c.ships()).whereIn('status', ['In Transit','Dispatched','Arrived at Hub','Out for Delivery','Delivery Attempted']).count()), Delivered: await st('Delivered'), Delayed: await st('Delayed'),
      'Pending Dispatch': n(await W(c.geo(readyForDispatch().q, 'shipments.branch_id')).count()),
      'On-time Rate': ot && otN > 0 ? number_format(Number(ot.ok) / otN * 100, 1) + '%' : '—',
      'Avg. Driver Rating': geo ? '—' : (avgRating ? number_format(avgRating, 1) + ' / 5' : '—'),
      'Active Branches': n(await branches().count()),
      Regions: n(await branches().distinct().count('country')),
    };
  }

  static async values() {
    const cached = requestContext.get('metrics.cache', null);   // was: private static ?array $cache (request-scoped)
    if (cached !== null) return cached;
    const keep = (v) => { requestContext.set('metrics.cache', v); return v; };
    if (!(await hasTable('expenses'))) return keep({});
    const n = (v) => number_format(v);
    const ship = await M('Shipment').count();
    const book = await M('Booking').count();
    const vehicles = await M('Vehicle').count();
    const maint = await M('Vehicle').where('status', 'Maintenance').count();
    const onTrip = await M('Vehicle').where('status', 'On Trip').count();
    const avail = await M('Vehicle').where('status', 'Available').count();
    const invoiced = Number(await M('Invoice').sum('amount'));
    const paid = Number(await M('Invoice').sum('paid'));
    const cost = Number(await M('Expense').whereIn('status', ['Approved', 'Paid']).sum('amount'));
    const haulage = Number(await tpNet(M('TransporterPayout').whereIn('status', ['Approved', 'Paid'])))
      + Number(await dpNet(M('DriverPayout').whereIn('status', ['Approved', 'Paid'])));
    const since = now().subtract(30, 'day').startOf('day');
    const dRows = await M('Shipment').whereNotNull('delivered_at').get();
    const days = dRows.map((s) => (dayjs(s.delivered_at).valueOf() - dayjs(s.created_at).valueOf()) / 3600000 / 24);

    return keep({
      'Total Shipments': n(ship),
      'Total Bookings': n(book),
      'Operating Cost': Fmt.money(cost),
      'Gross Profit': invoiced > 0 ? Fmt.money(invoiced - haulage) : '—',
      'Net Margin': invoiced > 0 ? number_format((invoiced - haulage - cost) / invoiced * 100, 1) + '%' : '—',
      Payables: Fmt.money(Number(await M('Expense').where('status', 'Approved').sum('amount')) + Number(await tpNet(M('TransporterPayout').where('status', 'Approved')))),
      'Total Revenue': Fmt.money(invoiced),
      'Revenue (30d)': Fmt.money(await M('Invoice').where('issued_on', '>=', since).sum('amount')),
      Receivables: Fmt.money(invoiced - paid),
      'Collections (30d)': Fmt.money(await M('Payment').where('status', 'Success').where('paid_on', '>=', since).sum('amount')),
      'Conversion Rate': pct(await M('Shipment').whereNotNull('booking_id').count(), book),
      'Cancellation Rate': pct(await M('Booking').where('status', 'Rejected').count(), book),
      'Avg. Delivery Time': !days.length ? '—' : number_format(days.reduce((a, x) => a + x, 0) / days.length, 1) + ' days',
      'Active Vehicles': n(vehicles - maint),
      'Active Drivers': n(await M('Driver').where('status', '!=', 'Suspended').count()),
      'Active Transporters': n(await M('Transporter').where('status', 'Active').count()),
      'Total Vehicles': n(vehicles),
      'On Trip': n(onTrip),
      Available: n(avail),
      Maintenance: n(maint),
      'In Maintenance': n(maint),
      'Idle Vehicles': n(avail),
      'Unassigned Vehicles': n(avail),
      Utilisation: pct(onTrip, vehicles - maint),
      'Total Customers': n(await M('Customer').count()),
      'In Transit': n(await M('Shipment').whereIn('status', ['In Transit','Dispatched','Arrived at Hub','Out for Delivery','Delivery Attempted']).count()),
      Delivered: n(await M('Shipment').where('status', 'Delivered').count()),
      // Delayed = flagged Delayed, or still active past its expected delivery date (same rule as the Delayed & At-Risk screen).
      Delayed: n(Number(await M('Shipment').where('status', 'Delayed').count()) + Number(await M('Shipment').whereIn('status', ['Created','Confirmed','Pending','Pending Pickup','Picked Up','Dispatched','In Transit','Arrived at Hub','Out for Delivery','On Hold','Delivery Attempted']).where('eta', '<', fmtD(dayjs())).count())),
      'Pending Dispatch': n(await readyForDispatch().count()),
    });
  }

  // ───────────── charts

  /** Replace a chart block's sample data with real data, or mark it empty when none exists. */
  static async chart(b) {
    const none = plus(b, { empty: true });
    if (!(await hasTable('expenses'))) return none;
    const title = b.title || '';
    const line = (series, labels) => {
      const total = series.reduce((a, x) => a + array_sum(x.data), 0);
      return total > 0 ? plus({ series: series.map((x) => x.name), real: { labels, series } }, b) : plus(b, { empty: true });
    };
    const items = (rows) => (rows.reduce((a, r) => a + Number(r[1]), 0) > 0 ? plus({ items: rows, sub: '' }, b) : plus(b, { empty: true }));
    const c = Metrics.ctx;
    const dialect = db().sequelize.getDialect();
    const S = () => (c ? W(c.ships()) : M('Shipment'));
    const V = () => (c ? W(c.fleet('Vehicle')) : M('Vehicle'));
    const by = async (q, col, sum = null) => {
      const rows = await q.selectRaw(col + ' k, ' + (sum ? `sum(${sum})` : 'count(*)') + ' v').groupBy('k').orderByDesc('v').get();
      return rows.map((r) => [String(r.k), Number(r.v)]);
    };
    const INV = (a, z) => (c ? W(c.invoices(a, z)) : M('Invoice').whereBetween('issued_on', [a, z]));

    switch (title) {
      case 'Revenue vs Cost (12 months)': {
        const series = [{ name: 'Revenue', data: (await monthly(12, (a, z) => INV(a, z).sum('invoices.amount')))[1] }];
        if (!(c && c.geoActive())) {
          series.push({ name: 'Cost', data: (await monthly(12, async (a, z) => Number(await M('Expense').whereIn('status', ['Approved', 'Paid']).whereBetween('spent_on', [a, z]).sum('amount'))
            + Number(await tpNet(M('TransporterPayout').whereIn('status', ['Approved', 'Paid']).whereBetween('created_at', [a, z])))))[1] });
        }
        return line(series, (await monthly(12, async () => 0))[0]);
      }
      case 'Cash Flow':
        return line([{ name: 'Inflow', data: (await monthly(11, (a, z) => M('Payment').where('status', 'Success').whereBetween('paid_on', [a, z]).sum('amount')))[1] },
          { name: 'Outflow', data: (await monthly(11, (a, z) => M('Expense').where('status', 'Paid').whereBetween('spent_on', [a, z]).sum('amount')))[1] }], (await monthly(11, async () => 0))[0]);
      case 'Revenue by Service':
        return items(await by((c ? W(c.invoices()) : M('Invoice')).join('shipments', 'shipments.id', '=', 'invoices.shipment_id'), 'shipments.service', 'invoices.amount'));
      case 'Shipments by Status': return items(await by(S(), 'status'));
      case 'Top Routes by Volume':
        return items((await by(S(), dialect === 'sqlite' ? "origin || ' → ' || destination" : "concat(origin, ' → ', destination)")).slice(0, 6));
      case 'Fleet by Type': return items(await by(V(), 'type'));
      case 'Fleet Status': return items(await by(V(), 'status'));
      case 'Shipment Trend': {
        if (c) {
          const t = await c.trend();
          return t.empty ? plus(b, { empty: true }) : plus({ series: t.series.map((x) => x.name), real: { labels: t.labels, series: t.series } }, b);
        }
        return line([
          { name: 'Shipments', data: (await weekly(8, (a, z) => M('Shipment').whereBetween('created_at', [a, z]).count()))[1] },
          { name: 'Bookings', data: (await weekly(8, (a, z) => M('Booking').whereBetween('created_at', [a, z]).count()))[1] },
        ], (await weekly(8, async () => 0))[0]);
      }
      case 'New vs Returning Customers':
        return line([{ name: 'New', data: (await monthly(8, (a, z) => M('Customer').whereBetween('created_at', [a, z]).count()))[1] }], (await monthly(8, async () => 0))[0]);
      case 'Bookings by Service (weekly)': return Metrics.bookingsByService(b);
      default: return none;   // no honest data source yet (branch, currency, country, segment, utilisation history)
    }
  }

  /** Real data for the Executive Overview widgets: [service donut rows, revenue-by-service rows, trend chart, total shipments]. */
  static async executive() {
    const meta = { 'Road Freight': ['Road Freight', 'truck', '#1765C0'], International: ['International Freight', 'globe', '#7C5CFC'],
      'Air Freight': ['Air Freight', 'plane', '#F5B800'], 'Sea Freight': ['Sea Freight', 'ship', '#E5484D'], Warehousing: ['Warehousing', 'warehouse', '#22A559'] };
    const ready = await hasTable('payments');
    const cntRaw = ready ? await M('Shipment').selectRaw('service, count(*) c').groupBy('service').pluck('c', 'service') : {};
    const amtRaw = ready ? await M('Invoice').join('shipments', 'shipments.id', '=', 'invoices.shipment_id').selectRaw('shipments.service s, sum(invoices.amount) a').groupBy('shipments.service').pluck('a', 's') : {};
    const cnt = {}; for (const k of Object.keys(cntRaw)) cnt[k] = Number(cntRaw[k]);
    const amt = {}; for (const k of Object.keys(amtRaw)) amt[k] = Number(amtRaw[k]);
    const tc = Math.max(1, Object.values(cnt).reduce((a, x) => a + x, 0));
    const ta = Math.max(1, Object.values(amt).reduce((a, x) => a + x, 0));
    const max = Math.max(1, Object.values(amt).length ? Math.max(...Object.values(amt)) : 0);
    const svc = []; const rev = [];
    for (const k of Object.keys(meta)) {
      const [label, icon, color] = meta[k];
      svc.push([label, Math.trunc(round((cnt[k] || 0) / tc * 100)), color]);
      rev.push([label, Fmt.money(amt[k] || 0), round((amt[k] || 0) / ta * 100) + '%', Math.trunc(round((amt[k] || 0) / max * 100)), icon, color]);
    }
    const labels = ready ? (await weekly(7, async () => 0))[0] : [];
    const trend = { kind: 'line', labels, series: ready ? [
      { name: 'Shipments', data: (await weekly(7, (a, z) => M('Shipment').whereBetween('created_at', [a, z]).count()))[1] },
      { name: 'Bookings', data: (await weekly(7, (a, z) => M('Booking').whereBetween('created_at', [a, z]).count()))[1] },
    ] : [] };
    return [svc, rev, trend, ready ? await M('Shipment').count() : 0];
  }

  static async bookingsByService(b) {
    const services = (await M('Booking').select('service').distinct().get()).map((r) => r.service);
    const c = Metrics.ctx;
    const series = [];
    for (const svc of services) {
      series.push({ name: svc, data: (await weekly(6, (a, z) => (c ? W(c.geo(M('Booking').q, 'bookings.branch_id')) : M('Booking')).where('service', svc).whereBetween('created_at', [a, z]).count()))[1] });
    }
    return services.length ? plus({ series: services, real: { labels: (await weekly(6, async () => 0))[0], series } }, b) : plus(b, { empty: true });
  }

  static monthly(n, fn) { return monthly(n, fn); }
  static weekly(n, fn) { return weekly(n, fn); }
}

/** module/screen => true */
Metrics.SCREENS = [
  'dashboard/enterprise-overview', 'dashboard/revenue-financial', 'dashboard/shipment-booking-analytics',
  'dashboard/fleet-performance', 'dashboard/customer-analytics', 'finance/finance-dashboard',
  'fleet/fleet-dashboard', 'global-ops/global-overview', 'dispatch/dispatch-dashboard',
  'dashboard/driver-transporter-performance', 'dashboard/branch-regional',
];
Metrics.QB = QB;

module.exports = Metrics;
