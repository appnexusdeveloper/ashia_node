'use strict';
/**
 * KPI definitions for the pricing, fleet, compliance, credit and branch-target tables (see MetricSpecs).
 * Merged into MetricSpecs at load time. All figures come from live records.
 */
const dayjs = require('dayjs');
const php = require('../utils/compat');

const db = () => require('../models');
const X = () => require('../services/EntitiesExtra').helpers;
const N = (v) => php.number_format(v);
const D1 = (v) => (v === null ? '—' : php.number_format(v, 1));
const P = (num, den) => (den > 0 ? php.number_format((num / den) * 100, 1) + '%' : '—');
const today = () => dayjs().format('YYYY-MM-DD');
const ago = (d) => dayjs().subtract(d, 'day').format('YYYY-MM-DD HH:mm:ss');

const SOFT = new Map();
async function soft(t) {
  if (!SOFT.has(t)) SOFT.set(t, !!(await db().sequelize.getQueryInterface().describeTable(t)).deleted_at);
  return SOFT.get(t) ? 'deleted_at IS NULL AND ' : '';
}
async function rows(t, where = '1=1', r = {}, cols = '*', extra = '') {
  return db().sequelize.query(`SELECT ${cols} FROM "${t}" WHERE ${await soft(t)}(${where}) ${extra}`, { replacements: r, type: db().QueryTypes.SELECT });
}
async function agg(t, expr, where = '1=1', r = {}) {
  const [x] = await rows(t, where, r, `${expr} AS v`);
  return x && x.v !== null && x.v !== undefined ? Number(x.v) : 0;
}
const count = (t, where, r) => agg(t, 'COUNT(*)', where, r);
const sum = (t, col, where, r) => agg(t, `COALESCE(SUM(${col}), 0)`, where, r);
const avg = async (t, col, where, r) => { const [x] = await rows(t, where, r, `AVG(${col}) AS v, COUNT(${col}) AS n`); return x && Number(x.n) > 0 ? Number(x.v) : null; };

const rcCount = (kind, where, r) => count('rate_cards', `kind = '${kind}' AND (${where || '1=1'})`, r);
const rcAvg = async (kind, col, where) => { const a = await avg('rate_cards', col, `kind = '${kind}' AND ${col} > 0 AND (${where || '1=1'})`); return a === null ? '—' : N(a); };
const days = (kind, label) => async () => { const a = await avg('rate_cards', 'transit_days', `kind = '${kind}' AND transit_days > 0`); return a === null ? '—' : D1(a) + ' ' + label; };

async function docStats(table) {
  const cust = table === 'customer_documents';
  const r = await rows(table, '1=1', {}, cust ? 'expires_on, verified_by' : 'expires_on, issued_on');
  const st = r.map((x) => ((cust ? x.verified_by : x.issued_on) ? X().expiryStatus(x.expires_on) : 'Pending'));
  const c = (v) => st.filter((x) => x === v).length;
  return { total: r.length, expiring: c('Expiring'), expired: c('Expired'), pending: c('Pending'), valid: c('Valid') };
}
async function targetsNow() {
  const out = [];
  for (const t of await rows('branch_targets', 'period = :p', { p: dayjs().format('YYYY-MM') })) { const a = await X().achieved(t); out.push({ t, a, st: X().targetStatus(t, a) }); }
  return out;
}
async function insStatus() {
  return (await rows('vehicle_insurance', '1=1', {}, 'expires_on, premium')).map((x) => ({ s: X().expiryStatus(x.expires_on), p: Number(x.premium) }));
}

const SPECS = {
  'pricing/pricing-dashboard': {
    'Active Tariffs': async () => N((await count('tariffs', "status = 'Active'")) + (await count('rate_cards', "status = 'Active'"))),
    'Avg. Margin': async () => { const a = await avg('quotations', 'margin'); return a === null ? '—' : D1(a) + '%'; },
    'Quotes Pending': async () => N(await count('quotations', "status IN ('Pending', 'Under Review')")),
    'Win Rate': async () => P(await count('quotations', "status = 'Approved'"), await count('quotations', "status IN ('Approved', 'Rejected')")),
  },
  'pricing/quotation-approval': {
    'Pending Quotes': async () => N(await count('quotations', "status IN ('Pending', 'Under Review')")),
    'Approved Today': async () => N(await count('quotations', "status = 'Approved' AND updated_at >= :d", { d: today() })),
    Rejected: async () => N(await count('quotations', "status = 'Rejected'")),
    'Avg. Margin': async () => { const a = await avg('quotations', 'margin', "status = 'Approved'"); return a === null ? '—' : D1(a) + '%'; },
  },
  'pricing/domestic-tariffs': {
    'Active Routes': async () => N(await count('tariffs', "status = 'Active'")),
    'Avg. Rate / km': async () => { const a = await avg('tariffs', 'per_km', "status = 'Active' AND per_km > 0"); return a === null ? '—' : N(a); },
    'Pending Changes': async () => N(await count('tariffs', "status = 'Draft'")),
    Expired: async () => N(await count('tariffs', "status = 'Expired'")),
  },
  'pricing/intl-pricing': {
    Corridors: async () => N(await agg('rate_cards', 'COUNT(DISTINCT lane)', "kind = 'intl'")),
    'Avg. Rate': async () => rcAvg('intl', 'rate1'),
    'Avg. Transit': days('intl', 'days'),
    Pending: async () => N(await rcCount('intl', "status = 'Pending'")),
  },
  'pricing/ftl-ltl': {
    'FTL Routes': async () => N(await rcCount('ftl', 'rate1 > 0')),
    'LTL Routes': async () => N(await rcCount('ftl', 'rate2 > 0')),
    'Avg. FTL': async () => rcAvg('ftl', 'rate1'),
    'Avg. LTL / t': async () => rcAvg('ftl', 'rate2'),
  },
  'pricing/air-pricing': {
    Airlines: async () => N(await agg('rate_cards', 'COUNT(DISTINCT label)', "kind = 'air'")),
    Lanes: async () => N(await agg('rate_cards', 'COUNT(DISTINCT lane)', "kind = 'air'")),
    'Avg. Rate / kg': async () => rcAvg('air', 'rate1'),
    'Avg. Min. Charge': async () => rcAvg('air', 'rate2'),
  },
  'pricing/sea-pricing': {
    'Port Pairs': async () => N(await agg('rate_cards', 'COUNT(DISTINCT lane)', "kind = 'sea'")),
    'Avg. 20ft': async () => rcAvg('sea', 'rate1', "label = '20 ft'"),
    'Avg. 40ft': async () => rcAvg('sea', 'rate1', "label = '40 ft'"),
    Transit: days('sea', 'days'),
  },
  'pricing/heavy-pricing': {
    Categories: async () => N(await agg('rate_cards', 'COUNT(DISTINCT lane)', "kind = 'heavy'")),
    'Avg. Base': async () => rcAvg('heavy', 'rate1'),
    'Permits Needed': async () => P(await rcCount('heavy', 'rate3 > 0'), await rcCount('heavy')),
    'Escort Required': async () => P(await rcCount('heavy', "label <> 'Not required'"), await rcCount('heavy')),
  },
  'pricing/contract-rates': {
    'Contract Customers': async () => N(await agg('contract_rates', 'COUNT(DISTINCT customer_id)', "status = 'Active'")),
    'Avg. Discount': async () => { const a = await avg('contract_rates', 'discount_pct', "status = 'Active'"); return a === null ? '—' : D1(a) + '%'; },
    'Expiring (60d)': async () => N(await count('contract_rates', "status = 'Active' AND valid_until <= :d", { d: dayjs().add(60, 'day').format('YYYY-MM-DD') })),
    'Pending Approval': async () => N(await count('contract_rates', "status = 'Pending'")),
  },
  'fleet/vehicle-insurance': {
    Insured: async () => N((await insStatus()).filter((x) => x.s !== 'Expired').length),
    'Expiring (30d)': async () => N((await insStatus()).filter((x) => x.s === 'Expiring').length),
    Expired: async () => N((await insStatus()).filter((x) => x.s === 'Expired').length),
    'Annual Premium': async () => N((await insStatus()).filter((x) => x.s !== 'Expired').reduce((a, x) => a + x.p, 0)),
  },
  'fleet/vehicle-maintenance': {
    Scheduled: async () => N(await count('maintenance_orders', "status = 'Scheduled'")),
    'In Workshop': async () => N(await count('maintenance_orders', "status = 'In Progress'")),
    Overdue: async () => N(await count('maintenance_orders', "status <> 'Completed' AND due_on < :d", { d: today() })),
    'Cost (30d)': async () => N(await sum('maintenance_orders', 'cost', "status = 'Completed' AND updated_at >= :d", { d: ago(30) })),
  },
  'fleet/fuel-expenses': {
    'Fuel Cost (30d)': async () => N(await sum('fuel_logs', 'cost', 'logged_on >= :d', { d: ago(30).slice(0, 10) })),
    'Avg. Consumption': async () => {
      const r = await rows('fuel_logs', 'odometer_km IS NOT NULL', {}, 'vehicle_id, litres, odometer_km', 'ORDER BY vehicle_id, odometer_km');
      let km = 0; let l = 0; const last = {};
      for (const x of r) {
        const p = last[x.vehicle_id];
        if (p !== undefined && Number(x.odometer_km) > p) { km += Number(x.odometer_km) - p; l += Number(x.litres); }
        last[x.vehicle_id] = Number(x.odometer_km);
      }
      return km > 0 ? D1((l / km) * 100) + ' L/100km' : '—';
    },
    'Tolls & Permits': async () => N(await sum('expenses', 'amount', "(LOWER(category) LIKE '%toll%' OR LOWER(category) LIKE '%permit%') AND spent_on >= :d", { d: ago(30).slice(0, 10) })),
    Anomalies: async () => {
      const by = {};
      (await rows('fuel_logs', '1=1', {}, 'vehicle_id, litres')).forEach((x) => { (by[x.vehicle_id] = by[x.vehicle_id] || []).push(Number(x.litres)); });
      return N(Object.values(by).filter((a) => a.length >= 3).reduce((n, a) => { const m = a.reduce((s, v) => s + v, 0) / a.length; return n + a.filter((v) => v > m * 1.5).length; }, 0));
    },
  },
  'customers/documents-compliance': {
    Documents: async () => N((await docStats('customer_documents')).total),
    'Expiring (30d)': async () => N((await docStats('customer_documents')).expiring),
    Expired: async () => N((await docStats('customer_documents')).expired),
    'Compliance Rate': async () => { const d = await docStats('customer_documents'); return P(d.valid + d.expiring, d.total); },
  },
  'drivers/driver-documents': {
    Documents: async () => N((await docStats('driver_documents')).total),
    'Expiring (30d)': async () => N((await docStats('driver_documents')).expiring),
    Expired: async () => N((await docStats('driver_documents')).expired),
    'Pending Review': async () => N((await docStats('driver_documents')).pending),
  },
  'customers/credit-limits': {
    'Total Credit Extended': async () => N(await sum('credit_accounts', 'credit_limit', "status = 'Active'")),
    Utilised: async () => { let u = 0; for (const a of await rows('credit_accounts', "status = 'Active'", {}, 'customer_id')) u += await X().outstanding(a.customer_id); return N(u); },
    'Over 90% Utilised': async () => {
      let n = 0;
      for (const a of await rows('credit_accounts', '1=1', {}, 'customer_id, credit_limit')) if (Number(a.credit_limit) > 0 && (await X().outstanding(a.customer_id)) / Number(a.credit_limit) > 0.9) n++;
      return N(n);
    },
    'Under Review': async () => N(await count('credit_accounts', "status = 'Under Review'")),
  },
};

const targets = {
  'Targets Met': async () => { const t = await targetsNow(); return t.length ? `${t.filter((x) => x.st === 'Completed').length} / ${t.length}` : '—'; },
  'At Risk': async () => N((await targetsNow()).filter((x) => x.st === 'At Risk').length),
  'Total Target': async () => N((await targetsNow()).reduce((a, x) => a + Number(x.t.revenue_target), 0)),
  Achieved: async () => N((await targetsNow()).reduce((a, x) => a + x.a.rev, 0)),
};
SPECS['branches/branch-targets'] = targets;
SPECS['branches/branch-dashboard'] = { 'Targets Met': targets['Targets Met'] };

// ── system health: read from the running process / queue tables
const os = require('node:os');
SPECS['monitoring/system-health'] = {
  CPU: async () => { const l = os.loadavg()[0]; const c = process.cpuUsage(); const busy = (c.user + c.system) / 1e6 / Math.max(1, process.uptime()); return D1(l > 0 ? Math.min(100, (l / os.cpus().length) * 100) : Math.min(100, busy * 100)) + '%'; },
  Memory: async () => P(process.memoryUsage().rss, os.totalmem()),
  'Queue Backlog': async () => N(await count('jobs')),
  'Failed Jobs': async () => N(await count('failed_jobs')),
};

// ── payments & cash, derived from recorded payments, expenses and payouts
const received = () => sum('payments', 'amount', "status = 'Success'");
SPECS['payments/provider-management'] = {
  'Avg. Success': async () => P(await count('payments', "status = 'Success'"), await count('payments')),
  'Avg. Fee': async () => { const a = await avg('payments', 'fee', "status = 'Success'"); return a === null ? '—' : N(a); },
  'Volume (30d)': async () => N(await sum('payments', 'amount', "status = 'Success' AND paid_on >= :d", { d: ago(30).slice(0, 10) })),
  Providers: async () => N(await agg('payments', 'COUNT(DISTINCT method)')),
};
SPECS['payments/verification'] = { 'Verified Today': async () => N(await count('payments', "status = 'Success' AND updated_at >= :d", { d: today() })) };
SPECS['finance/finance-dashboard'] = {
  'Cash Balance': async () => {
    const out = (await sum('expenses', 'amount', "status = 'Paid'")) + (await agg('transporter_payouts', 'COALESCE(SUM(gross - commission), 0)', "status = 'Paid'")) + (await agg('driver_payouts', 'COALESCE(SUM(allowance + bonus), 0)', "status = 'Paid'"));
    return N((await received()) - (await sum('payments', 'fee', "status = 'Success'")) - out);
  },
};
SPECS['transporters/transporter-performance'] = { 'Claim Rate': async () => P(await count('claims'), await count('shipments')) };

module.exports = SPECS;
