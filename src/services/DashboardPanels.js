'use strict';
/**
 * Port of app/Services/DashboardPanels.php.
 *
 * Replaces the remaining sample blocks on the Executive-module dashboards with blocks built from database aggregates.
 * ASYNC CONTRACT: `await DashboardPanels.apply(screen, c)` (static, async) and `await new DashboardPanels(c).alertKpis()`.
 * `c` is the object returned by `await ExecutiveDashboard.make(req, user)`. All panel methods are async (DB access).
 * PHP array union (`a + b`, left wins) is implemented by plus(), which also keeps PHP key order (left keys first).
 */
const dayjs = require('dayjs');
dayjs.extend(require('dayjs/plugin/utc'));
const { number_format, round } = require('../utils/compat');
const Fmt = require('../support/Fmt');
const ExecutiveDashboard = require('./ExecutiveDashboard');

const { Q } = ExecutiveDashboard;
const { n, today, fmtTs, fmtDate, dayText, dateOnly } = ExecutiveDashboard.helpers;
const { toDay, diffForHumans } = ExecutiveDashboard;

/** PHP array union operator `$a + $b`. */
function plus(a, b) {
  const out = { ...a };
  for (const k of Object.keys(b)) if (!Object.prototype.hasOwnProperty.call(out, k)) out[k] = b[k];
  return out;
}
const sum = (a) => a.reduce((x, y) => x + y, 0);
const cmp = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));

class DashboardPanels {
  constructor(c) {
    this.c = c;
  }

  static async apply(screen, c) {
    const p = new DashboardPanels(c);
    for (let i = 0; i < screen.blocks.length; i++) {
      const b = screen.blocks[i];
      const m = {
        'Revenue by Branch (USD)': 'revenueByBranch',
        'Recent Invoices': 'recentInvoices',
        'Fleet Utilisation (%)': 'utilisationTrend',
        'Top Utilised Vehicles': 'topVehicles',
        'Top Drivers': 'topDrivers',
        'Top Transporters': 'topTransporters',
        'On-time Performance Trend': 'onTimeTrend',
        'Customer Segments': 'customersByKyc',
        'New vs Returning Customers': 'newVsReturning',
        'Top Customers by Revenue': 'topCustomers',
        'Branch Footprint': 'branchMap',
        'Target Achievement': 'revenueShare',
        'Branch Performance (Top 5)': 'branchTable',
        'Live Alerts': 'liveAlerts',
        'Pending Executive Approvals': 'approvals',
      }[(b && b.title) || ''] || null;
      if (m) screen.blocks[i] = plus(await p[m](b), { dyn: true });
    }
    return screen;
  }

  // ───────────── helpers

  table(b, cols, rows, empty = 'No records for the selected filters.') {
    return { t: 'dtable', title: b.title, span: b.span !== undefined && b.span !== null ? b.span : 12, cols, rows, empty };
  }

  chart(b, series, labels, names = null) {
    const total = sum(series.map((s) => sum(s.data)));
    return total > 0 ? plus({ series: names || series.map((s) => s.name), real: { labels, series } }, b) : plus(b, { empty: true });
  }

  items(b, rows) {
    const t = sum(rows.map((r) => r[1]));
    return t > 0 ? plus({ items: rows, sub: number_format(t) }, b) : plus(b, { empty: true });
  }

  /** Dispatches whose shipment falls in the selected range / geography. */
  dispatches() {
    const q = new Q('dispatches').join('INNER JOIN shipments ON shipments.id = dispatches.shipment_id').whereNull('shipments.deleted_at')
      .whereBetween('shipments.created_at', fmtTs(this.c.from), fmtTs(this.c.to));
    return this.c.geo(q, 'shipments.branch_id');
  }

  // ───────────── revenue / customers

  async revenueByBranch(b) {
    const rows = (await this.c.branchRows()).filter((r) => (r.revenue || 0) > 0);
    const max = Math.max(1, ...rows.map((r) => r.revenue));
    return rows.length
      ? plus({ items: rows.map((r) => ({ label: r.name, value: Fmt.money(r.revenue, 'XAF '), pct: Math.trunc(round(r.revenue / max * 100)), color: null })) }, b)
      : plus(plus({ items: [] }, b), { empty: true });
  }

  async recentInvoices(b) {
    if (!this.c.canSeeRevenue) return this.table(b, ['Invoice'], [], 'Invoices are restricted for your role.');
    const data = await this.c.invoices().join('LEFT JOIN customers ON customers.id = invoices.customer_id')
      .rows(`invoices.number, customers.name AS cname, ${dayText('invoices.issued_on')} AS issued_on, ${dayText('invoices.due_on')} AS due_on, invoices.amount, invoices.paid`,
        { order: 'invoices.issued_on DESC, invoices.id DESC', limit: 6 });
    const now = dayjs.utc();
    const rows = data.map((i) => {
      const amount = n(i.amount); const paid = n(i.paid);
      const due = toDay(i.due_on);
      const status = paid >= amount ? 'Paid' : (paid > 0 ? 'Partial' : (due.isBefore(now) ? 'Overdue' : 'Pending'));   // Invoice::getStatusAttribute
      return [i.number, i.cname || '—', toDay(i.issued_on).format('MMM DD, YYYY'), due.format('MMM DD, YYYY'), amount, status];
    });
    return this.table(b, [['Invoice', 'link'], 'Customer', 'Issued', 'Due', ['Amount', 'money'], ['Status', 'status']], rows, 'No invoices in this period.');
  }

  async topCustomers(b) {
    if (!this.c.canSeeRevenue) return this.table(b, ['Customer'], [], 'Revenue figures are restricted for your role.');
    const data = await this.c.invoices().join('INNER JOIN customers ON customers.id = invoices.customer_id')
      .rows('customers.name AS nm, COUNT(*) AS inv, SUM(invoices.amount) AS a, SUM(invoices.paid) AS p', { group: 'customers.id, customers.name', order: 'a DESC', limit: 6 });
    const rows = data.map((r) => [r.nm, n(r.inv), n(r.a), n(r.a) - n(r.p)]);
    return this.table(b, ['Customer', ['Invoices', 'num'], ['Revenue (USD)', 'money'], ['Outstanding', 'money']], rows, 'No invoiced revenue in this period.');
  }

  async customersByKyc(b) {
    const data = await new Q('customers').whereInSub('id', this.c.ships(), 'customer_id').rows('kyc_status AS k, COUNT(*) AS c', { group: 'kyc_status', order: 'c DESC' });
    const by = data.map((r) => [r.k, n(r.c)]);
    return plus({ title: 'Customer Segments (by KYC status)' }, this.items(b, by));
  }

  async newVsReturning(b) {
    const [unit, keys, labels] = this.c.buckets();
    const pairs = await this.c.ships().rows(`customer_id, ${dayText('shipments.created_at')} AS d`, { distinct: true });
    const cids = [...new Set(pairs.map((p) => p.customer_id).filter((v) => v !== null && v !== undefined).map(Number))];
    const first = await new Q('shipments').whereIn('customer_id', cids).pluck('customer_id, MIN(created_at) AS f', 'customer_id', 'f', { group: 'customer_id' });
    const nw = {}; const ret = {};
    for (const k of keys) { nw[k] = 0; ret[k] = 0; }
    const groups = new Map();
    for (const p of pairs) {
      const k = fmtDate(this.c.bucketStart(toDay(p.d), unit));
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(p);
    }
    for (const [k, grp] of groups) {
      if (!Object.prototype.hasOwnProperty.call(nw, k)) continue;
      for (const cid of [...new Set(grp.map((p) => Number(p.customer_id)))]) {
        // "new" = the customer's very first shipment falls inside this bucket
        const isNew = fmtDate(this.c.bucketStart(toDay(first[cid]), unit)) === k;
        if (isNew) nw[k]++; else ret[k]++;
      }
    }
    return this.chart(b, [{ name: 'New', data: keys.map((k) => nw[k]) }, { name: 'Returning', data: keys.map((k) => ret[k]) }], labels);
  }

  // ───────────── fleet / drivers / transporters

  async utilisationTrend(b) {
    const [unit, keys, labels] = this.c.buckets();
    const fleet = await this.c.fleet('Vehicle').where('status != ?', 'Maintenance').count();
    const data = [];
    for (const k of keys) {   // vehicles on an active dispatch at the end of each bucket / vehicles in service
      let end = toDay(k).endOf('day');
      end = unit === 'week' ? end.add(6, 'day') : (unit === 'month' ? end.add(1, 'month').subtract(1, 'day') : end);
      if (this.c.to.isBefore(end)) end = this.c.to;
      const q = new Q('dispatches').join('INNER JOIN shipments ON shipments.id = dispatches.shipment_id').whereNull('shipments.deleted_at').whereNotNull('dispatches.vehicle_id')
        .whereNotNull('dispatches.dispatched_at').where('dispatches.dispatched_at <= ?', fmtTs(end))
        .where('dispatches.completed_at IS NULL OR dispatches.completed_at > ?', fmtTs(end)).where('dispatches.status != ?', 'Cancelled');
      this.c.geo(q, 'shipments.branch_id');
      const cnt = await q.countDistinct('dispatches.vehicle_id');
      data.push(fleet > 0 ? round(Math.min(100, cnt / fleet * 100), 1) : 0);
    }
    return this.chart(b, [{ name: 'Utilisation', data }], labels);
  }

  async topVehicles(b) {
    const data = await this.dispatches().join('INNER JOIN vehicles ON vehicles.id = dispatches.vehicle_id').where('dispatches.status != ?', 'Cancelled')
      .rows('vehicles.plate AS plate, vehicles.type AS type, vehicles.status AS status, COUNT(*) AS trips', { group: 'vehicles.id, vehicles.plate, vehicles.type, vehicles.status', order: 'trips DESC', limit: 6 });
    const rows = data.map((r) => [r.plate, r.type, n(r.trips), r.status]);
    return this.table(b, ['Plate', 'Type', ['Trips', 'num'], ['Status', 'status']], rows, 'No vehicle trips in this period.');
  }

  async topDrivers(b) {
    const data = await this.dispatches().join('INNER JOIN drivers ON drivers.id = dispatches.driver_id').where('dispatches.status != ?', 'Cancelled')
      .rows('drivers.name AS name, drivers.rating AS rating, drivers.status AS status, COUNT(*) AS trips', { group: 'drivers.id, drivers.name, drivers.rating, drivers.status', order: 'trips DESC, drivers.rating DESC', limit: 6 });
    const rows = data.map((r) => [r.name, n(r.trips), n(r.rating), r.status]);
    return this.table(b, ['Driver', ['Trips', 'num'], ['Rating', 'rating'], ['Status', 'status']], rows, 'No driver trips in this period.');
  }

  async topTransporters(b) {
    const data = await this.dispatches().join('INNER JOIN transporters ON transporters.id = dispatches.transporter_id').where('dispatches.status != ?', 'Cancelled')
      .rows('transporters.name AS name, transporters.country AS country, transporters.rating AS rating, transporters.status AS status, COUNT(*) AS trips',
        { group: 'transporters.id, transporters.name, transporters.country, transporters.rating, transporters.status', order: 'trips DESC', limit: 6 });
    const rows = data.map((r) => [r.name, r.country === null || r.country === undefined ? '—' : r.country, n(r.trips), n(r.rating), r.status]);
    return this.table(b, ['Transporter', 'Country', ['Trips', 'num'], ['Rating', 'rating'], ['Status', 'status']], rows, 'No transporter trips in this period.');
  }

  async onTimeTrend(b) {
    const [unit, keys, labels] = this.c.buckets();
    const d = dayText('delivered_at');
    const r = await this.c.ships().where('status = ?', 'Delivered').whereNotNull('delivered_at').whereNotNull('eta').whereBetween('delivered_at', fmtTs(this.c.from), fmtTs(this.c.to))
      .rows(`${d} AS d, COUNT(*) AS n, SUM(CASE WHEN ${dateOnly('delivered_at')} <= eta THEN 1 ELSE 0 END) AS ok`, { group: d });
    const nn = {}; const okk = {};
    for (const x of r) { nn[x.d] = x.n; okk[x.d] = x.ok; }
    const N = this.c.fold(nn, unit, keys);
    const OK = this.c.fold(okk, unit, keys);
    const data = N.map((t, i) => (t > 0 ? round(OK[i] / t * 100, 1) : 0));
    return this.chart(b, [{ name: 'On-time %', data }], labels);
  }

  // ───────────── branches / map

  async branchTable(b) {
    const rows = (await this.c.branchRows()).slice(0, 5).map((r) => [r.name, r.country, r.shipments, r.bookings, r.revenue, r.growth[0]]);
    return this.table(b, ['Branch', 'Country', ['Shipments', 'num'], ['Bookings', 'num'], ['Revenue (USD)', 'money'], 'Growth'], rows, 'No branches for the selected filters.');
  }

  async revenueShare(b) {
    const rows = (await this.c.branchRows()).filter((r) => r.shipments > 0);
    const total = Math.max(1, sum(rows.map((r) => r.shipments)));
    return plus({ title: 'Shipment Share by Branch' }, rows.length
      ? plus({ items: rows.slice(0, 6).map((r) => ({ label: r.name, value: number_format(r.shipments) + ' · ' + round(r.shipments / total * 100) + '%', pct: Math.trunc(round(r.shipments / total * 100)), color: null })) }, b)
      : plus(plus({ items: [] }, b), { empty: true }));
  }

  async branchMap(b) {
    const m = await this.c.map();
    return plus(b, { pins: m.pins, routes: m.routes });
  }

  // ───────────── alerts & approvals

  async liveAlerts(b) {
    const items = [];
    const delayed = await this.c.geo(new Q('shipments').where('status = ?', 'Delayed'), 'shipments.branch_id').rows('number, origin, destination, updated_at', { order: 'updated_at DESC', limit: 5 });
    for (const s of delayed) items.push(['Shipment Delay Alert', `${s.number} (${s.origin} → ${s.destination}) is delayed.`, diffForHumans(s.updated_at), 'red', 'alert-triangle']);
    for (const a of await this.c.alerts()) {
      if (a[0] !== 'Shipment Delay Alert' && a[0] !== 'All clear') items.push([a[0], a[1], a[2], a[3], a[4] === 'triangle-alert' ? 'alert-triangle' : a[4], a[5] || null]);
    }
    if (this.c.canSeeRevenue) {
      const q = new Q('invoices').where('paid < amount').where('due_on < ?', fmtDate(today()));
      if (this.c.geoActive()) q.whereInSub('shipment_id', this.c.geo(new Q('shipments')), 'id');
      const cnt = await q.count();
      if (cnt > 0) items.push(['Overdue Invoices', `${cnt} ` + (cnt === 1 ? 'invoice is' : 'invoices are') + ' past due.', '', 'amber', 'credit-card']);
    }
    return plus({ items: items.length ? items : [['All clear', 'No delays, maintenance, approvals or overdue invoices.', 'now', 'green', 'check-circle']] }, b);
  }

  async approvals(b) {
    const rows = [];
    const fmt = (v) => toDay(v).format('MMM DD, YYYY');
    const bk = await this.c.geo(new Q('bookings').whereIn('status', ['Pending', 'Under Review']), 'bookings.branch_id')
      .rows('number, origin, destination, amount, created_at, status', { order: 'created_at DESC', limit: 6 });
    for (const x of bk) rows.push(['Booking', x.number, x.origin + ' → ' + x.destination, n(x.amount), fmt(x.created_at), x.status]);
    if (!this.c.geoActive()) {   // these records have no branch, so they only appear for the whole network
      for (const x of await new Q('customer_documents').where('status = ?', 'Pending').whereNotNull('file_path').rows('id, doc_type, original_name, customer_id, created_at', { order: 'created_at DESC', limit: 4 })) {
        const cu = await new Q('customers').where('id = ?', x.customer_id).rows('name', { limit: 1 });
        rows.push(['KYC document', `KYC-${x.id}`, `${(cu[0] && cu[0].name) || 'Customer'} · ${String(x.doc_type).replace(/_/g, ' ')}`, 0, fmt(x.created_at), 'Pending']);
      }
      for (const x of await new Q('expenses').where('status = ?', 'Pending').rows('number, category, amount, created_at', { order: 'created_at DESC', limit: 4 })) {
        rows.push(['Expense', x.number, x.category, n(x.amount), fmt(x.created_at), 'Pending']);
      }
      for (const x of await new Q('transporter_payouts').where('status = ?', 'Pending').rows('number, gross, commission, created_at', { order: 'created_at DESC', limit: 3 })) {
        rows.push(['Transporter payout', x.number, 'Net payout', round(n(x.gross) - n(x.commission), 2), fmt(x.created_at), 'Pending']);   // TransporterPayout::net()
      }
      for (const x of await new Q('driver_payouts').where('status = ?', 'Pending').rows('number, allowance, bonus, created_at', { order: 'created_at DESC', limit: 3 })) {
        rows.push(['Driver payout', x.number, 'Allowance + bonus', round(n(x.allowance) + n(x.bonus), 2), fmt(x.created_at), 'Pending']);   // DriverPayout::net()
      }
    }
    rows.sort((a, z) => cmp(z[4], a[4]));   // strcmp on the formatted date, as in PHP
    return this.table(b, ['Type', ['Reference', 'link'], 'Details', 'Amount', 'Requested', ['Status', 'status']], rows.slice(0, 6).map((r) => [r[0], r[1], r[2], Fmt.money(r[3], 'XAF '), r[4], r[5]]), 'Nothing is waiting for approval.');   // one reporting currency (XAF)
  }

  // ───────────── KPI values for the Business Alerts screen

  /** @return {Promise<Object<string,string>>} */
  async alertKpis() {
    const c = this.c;
    const delayed = await c.ships().where('status = ?', 'Delayed').count();
    const overdue = await c.geo(new Q('shipments').whereIn('status', ['In Transit', 'Pending', 'Dispatched', 'Arrived at Hub', 'Out for Delivery', 'Confirmed', 'Pending Pickup', 'Picked Up']).whereNotNull('eta').where('eta < ?', fmtDate(today())), 'shipments.branch_id').count();
    const risk = (await c.statusCounts())['At Risk'];
    const maint = await c.fleet('Vehicle').where('status = ?', 'Maintenance').count();
    const pending = await c.geo(new Q('bookings').whereIn('status', ['Pending', 'Under Review']), 'bookings.branch_id').count();
    const resolved = await c.geo(new Q('shipments').where('status = ?', 'Delivered').where(`${dateOnly('delivered_at')} = ?`, fmtDate(today())), 'shipments.branch_id').count();
    return { 'Critical Alerts': number_format(delayed + overdue), Warnings: number_format(risk + maint), 'Approvals Waiting': number_format(pending), 'Resolved Today': number_format(resolved) };
  }
}

module.exports = DashboardPanels;
