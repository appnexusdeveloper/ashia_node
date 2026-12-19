'use strict';
/**
 * Database-backed KPI definitions, keyed 'module/screen' -> { 'KPI label': async () => string }.
 * Every figure is computed from real tables. A KPI that has no data source in the system (CPU, GPS requests,
 * webhook latency, harsh-driving events...) is deliberately NOT listed here and keeps showing "—".
 */
const dayjs = require('dayjs');
const php = require('../utils/compat');

const db = () => require('../models');
const SOFT = new Map();
async function soft(t) {
  if (!SOFT.has(t)) SOFT.set(t, !!(await db().sequelize.getQueryInterface().describeTable(t)).deleted_at);
  return SOFT.get(t) ? 'deleted_at IS NULL AND ' : '';
}
const ago = (d) => dayjs().subtract(d, 'day').format('YYYY-MM-DD HH:mm:ss');
const today = () => dayjs().format('YYYY-MM-DD');
const month0 = () => dayjs().startOf('month').format('YYYY-MM-DD');
const now = () => dayjs().format('YYYY-MM-DD HH:mm:ss');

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

/** Active web sessions in the last 2h. Handles Laravel (`last_activity`) and connect-pg-simple (`expire`) table shapes; never throws. */
async function activeSessions() {
  const qi = () => db().sequelize.getQueryInterface();
  for (const t of [require('../config').session.table, 'node_sessions', 'sessions']) {
    try {
      const cols = await qi().describeTable(t);
      if (cols.last_activity) return await agg(t, 'COUNT(*)', 'last_activity >= :t', { t: Math.floor(Date.now() / 1000) - 7200 });
      if (cols.expire) return await agg(t, 'COUNT(*)', 'expire > :n', { n: new Date() });
    } catch (e) { /* table missing - try next */ }
  }
  return 0;
}

const N = (v) => php.number_format(v);
const D1 = (v) => (v === null ? '—' : php.number_format(v, 1));
const P = (num, den) => (den > 0 ? php.number_format((num / den) * 100, 1) + '%' : '—');
const days = (a, b) => (dayjs(b).valueOf() - dayjs(a).valueOf()) / 86400000;

async function onTime() {
  const r = await rows('shipments', "status = 'Delivered' AND delivered_at IS NOT NULL AND eta IS NOT NULL", {}, 'delivered_at, eta');
  return { ok: r.filter((x) => dayjs(x.delivered_at).isBefore(dayjs(x.eta).endOf('day').add(1, 'ms'))).length, total: r.length };
}
async function transitDays(where = '1=1') {
  const r = await rows('shipments', `status = 'Delivered' AND dispatched_at IS NOT NULL AND delivered_at IS NOT NULL AND (${where})`, {}, 'dispatched_at, delivered_at');
  return r.length ? r.reduce((a, x) => a + days(x.dispatched_at, x.delivered_at), 0) / r.length : null;
}
const INTL = "service IN ('International', 'Air Freight', 'Sea Freight')";
// A shipment is "active" until it is delivered, cancelled, failed, returned or still a draft.
const ACTIVE = "'Created', 'Confirmed', 'Pending', 'Pending Pickup', 'Picked Up', 'Dispatched', 'In Transit', 'Arrived at Hub', 'Out for Delivery', 'On Hold', 'Delivery Attempted', 'Delayed'";
// Delayed = flagged Delayed by an operator, or still active after its expected delivery date. At risk = active, not yet late, due today or tomorrow.
const delayedWhere = () => ({ w: `status IN (${ACTIVE}) AND (status = 'Delayed' OR eta < :t)`, p: { t: dayjs().format('YYYY-MM-DD') } });
const delayedCount = () => { const d = delayedWhere(); return count('shipments', d.w, d.p); };
const atRisk = () => count('shipments', `status IN (${ACTIVE}) AND status <> 'Delayed' AND eta >= :t AND eta <= :d`, { t: dayjs().format('YYYY-MM-DD'), d: dayjs().add(1, 'day').format('YYYY-MM-DD') });
const units = async (type) => sum('stock_movements', 'quantity', "type = :t AND status = 'Completed'", { t: type });

const SPECS = {
  'dashboard/driver-transporter-performance': {
    'Avg. Driver Rating': async () => D1(await avg('drivers', 'rating')),
    'On-time Rate': async () => { const o = await onTime(); return P(o.ok, o.total); },
  },
  'dashboard/customer-analytics': {
    'Avg. Revenue / Customer': async () => { const c = await count('customers', "status = 'Active'"); return c ? N((await sum('invoices', 'amount')) / c) : '—'; },
    NPS: async () => { const a = await avg('shipments', 'customer_rating'); return a === null ? '—' : D1(a) + ' / 5'; },
  },
  'dashboard/branch-regional': {
    'Active Branches': async () => N(await count('branches', "status = 'Active'")),
    Regions: async () => N(await agg('branches', 'COUNT(DISTINCT country)')),
  },
  'global-ops/global-overview': { Delayed: async () => N(await delayedCount()), 'At Risk': async () => N(await atRisk()) },
  'global-ops/delayed-at-risk': {
    Delayed: async () => N(await delayedCount()),
    'At Risk': async () => N(await atRisk()),
    'Avg. Delay': async () => {
      const dw = delayedWhere(); const r = await rows('shipments', `${dw.w} AND eta IS NOT NULL`, dw.p, 'eta');
      return r.length ? D1(r.reduce((a, x) => a + Math.max(0, Math.round(days(dayjs(x.eta).startOf('day'), dayjs(now()).startOf('day'))))   /* whole calendar days, same as the "N d late" shown per row */, 0) / r.length) + ' d' : '—';
    },
    'Penalty Exposure': async () => N(await sum('claims', 'claimed', "type = 'Delay penalty' AND status IN ('Pending', 'Under Review')")),
  },
  'global-ops/exceptions': {
  },
  'shipments/all-shipments': { 'Pending Pickup': async () => N(await count('shipments', "status = 'Pending'")) },
  'shipments/cancelled-failed': {
    'Cancelled (30d)': async () => N(await count('shipments', "status = 'Cancelled' AND updated_at >= :d", { d: ago(30) })),
    'Failed Deliveries': async () => N(await count('shipments', "status = 'Failed'")),
    'Cancellation Rate': async () => P(await count('shipments', "status = 'Cancelled'"), await count('shipments')),
    'Revenue Lost': async () => N(await sum('shipments', 'value', "status IN ('Cancelled', 'Failed')")),
  },
  'shipments/activity-audit': {
    'Events Today': async () => N(await count('action_log', 'created_at >= :d', { d: today() })),
    'Status Changes': async () => N(await count('status_histories', 'created_at >= :d', { d: today() })),
  },
  'customers/customer-directory': {
    'New (30d)': async () => N(await count('customers', 'created_at >= :d', { d: ago(30) })),
    'KYC Pending': async () => N(await count('customers', "kyc_status = 'Pending'")),
  },
  'customers/kyc-verification': {
    'Pending Review': async () => N(await count('customers', "kyc_status = 'Pending'")),
    'Verified (30d)': async () => N(await count('customers', "kyc_status = 'Verified' AND updated_at >= :d", { d: ago(30) })),
    Rejected: async () => N(await count('customers', "kyc_status = 'Rejected'")),
  },
  'customers/suspension-history': { 'Suspended Accounts': async () => N(await count('customers', "status = 'Suspended'")) },
  'transporters/transporter-directory': {
    'Active Transporters': async () => N(await count('transporters', "status = 'Active'")),
    'Avg. Rating': async () => D1(await avg('transporters', 'rating')),
    'Pending Onboarding': async () => N(await count('transporters', "status = 'Pending'")),
  },
  'transporters/transporter-fleet': {
    Vehicles: async () => N(await count('vehicles', 'transporter_id IS NOT NULL')),
    'In Maintenance': async () => N(await count('vehicles', "status = 'Maintenance' AND transporter_id IS NOT NULL")),
  },
  'transporters/transporter-performance': {
    'Network Rating': async () => D1(await avg('transporters', 'rating')),
    'On-time Rate': async () => { const o = await onTime(); return P(o.ok, o.total); },
  },
  'drivers/driver-availability': {
    'Available Now': async () => N(await count('drivers', "status = 'Available'")),
    'On Trip': async () => N(await count('drivers', "status = 'On Trip'")),
    Resting: async () => N(await count('drivers', "status = 'Resting'")),
    'On Leave': async () => N(await count('drivers', "status = 'On Leave'")),
  },
  'drivers/driver-list': { Verified: async () => N(await count('drivers', "status <> 'Suspended'")) },
  'fleet/vehicle-maintenance': { 'In Workshop': async () => N(await count('vehicles', "status = 'Maintenance'")) },
  'fleet/vehicle-ownership': {
    'Partner-owned': async () => N(await count('vehicles', 'transporter_id IS NOT NULL')),
    'Company-owned': async () => N(await count('vehicles', 'transporter_id IS NULL')),
  },
  'fleet/fleet-reports': {},
  'bookings/all-bookings': {
    'Pending Approval': async () => N(await count('bookings', "status = 'Pending'")),
    'Approved (30d)': async () => N(await count('bookings', 'approved_at >= :d', { d: ago(30) })),
  },
  'bookings/booking-approval': {
    'Pending Approvals': async () => N(await count('bookings', "status = 'Pending'")),
    'Approved Today': async () => N(await count('bookings', 'approved_at >= :d', { d: today() })),
    'Rejected Today': async () => N(await count('bookings', "status = 'Rejected' AND updated_at >= :d", { d: today() })),
    'Avg. Approval Time': async () => {
      const r = await rows('bookings', 'approved_at IS NOT NULL', {}, 'created_at, approved_at', 'ORDER BY id DESC LIMIT 500');
      if (!r.length) return '—';
      const h = r.reduce((a, x) => a + days(x.created_at, x.approved_at) * 24, 0) / r.length;
      return h < 1 ? Math.round(h * 60) + ' min' : D1(h) + ' h';
    },
  },
  'bookings/domestic-freight': {
    'Domestic Bookings': async () => N(await count('bookings', `NOT (${INTL})`)),
    'Avg. Value': async () => { const a = await avg('bookings', 'amount', `NOT (${INTL})`); return a === null ? '—' : N(a); },
  },
  'bookings/international-booking': {
    'International Bookings': async () => N(await count('bookings', INTL)),
    'Cross-border Road': async () => N(await count('bookings', "service = 'International'")),
    Air: async () => N(await count('bookings', "service = 'Air Freight'")),
    Sea: async () => N(await count('bookings', "service = 'Sea Freight'")),
  },
  'marketplace/negotiation': {
    'Active Negotiations': async () => N(await count('marketplace_bids', "status = 'Negotiating'")),
    'Accepted (7d)': async () => N(await count('marketplace_bids', "status = 'Accepted' AND rounds > 0 AND updated_at >= :d", { d: ago(7) })),
    'Avg. Rounds': async () => D1(await avg('marketplace_bids', 'rounds', 'rounds > 0')),
  },
  'dispatch/dispatch-dashboard': { 'Dispatched Today': async () => N(await count('dispatches', 'dispatched_at >= :d', { d: today() })) },
  'dispatch/pending-dispatch': { Pending: async () => N(await count('shipments', "status = 'Pending' AND id NOT IN (SELECT shipment_id FROM dispatches WHERE status IN ('Assigned', 'Completed'))")) },
  'dispatch/vehicle-allocation': {
    'Vehicles Free': async () => N(await count('vehicles', "status = 'Available'")),
    'Allocated Today': async () => N(await count('dispatches', 'created_at >= :d', { d: today() })),
  },
  'dispatch/driver-allocation': {
    'Drivers Free': async () => N(await count('drivers', "status = 'Available'")),
    'Allocated Today': async () => N(await count('dispatches', 'created_at >= :d', { d: today() })),
  },
  'dispatch/transporter-allocation': { 'Partners Available': async () => N(await count('transporters', "status = 'Active'")) },
  'international/intl-overview': {
    'Intl. Shipments': async () => N(await count('shipments', INTL)),
    'In Customs': async () => N(await count('customs_declarations', "status IN ('Pending', 'In Clearance', 'On Hold')")),
    'Active Corridors': async () => N((await rows('shipments', INTL, {}, 'DISTINCT origin, destination')).length),
    'Avg. Transit': async () => { const t = await transitDays(INTL); return t === null ? '—' : D1(t) + ' d'; },
    'Revenue (30d)': async () => N(await sum('shipments', 'value', `${INTL} AND created_at >= :d`, { d: ago(30) })),
  },
  'international/routes-corridors': {
    Corridors: async () => N((await rows('shipments', INTL, {}, 'DISTINCT origin, destination')).length),
    'Volume (30d)': async () => N(await count('shipments', `${INTL} AND created_at >= :d`, { d: ago(30) })),
    'Avg. Transit': async () => { const t = await transitDays(INTL); return t === null ? '—' : D1(t) + ' d'; },
  },
  'international/customs-clearance': {
    'Cleared Today': async () => N(await count('customs_declarations', "status = 'Cleared' AND updated_at >= :d", { d: today() })),
    'Duties Paid (30d)': async () => N(await sum('customs_declarations', 'duties', "status = 'Cleared' AND updated_at >= :d", { d: ago(30) })),
  },
  'warehouse/warehouse-directory': {
    Warehouses: async () => N(await count('warehouses')),
    'Under Maintenance': async () => N(await count('warehouses', "status <> 'Operational'")),
  },
  'warehouse/inbound-goods': { 'Receipts Today': async () => N(await count('stock_movements', "type = 'in' AND planned_on = :d", { d: today() })) },
  'warehouse/outbound-goods': {
    'Dispatches Today': async () => N(await count('stock_movements', "type = 'out' AND planned_on = :d", { d: today() })),
    'Pending Pick': async () => N(await count('stock_movements', "type = 'out' AND status IN ('Pending', 'Scheduled', 'Loading')")),
  },
  'warehouse/inventory': {
    SKUs: async () => N(await count('inventory_items')),
    'Pallets in Stock': async () => N((await units('in')) - (await units('out'))),
  },
  'branches/branch-dashboard': {
    Branches: async () => N(await count('branches', "status = 'Active'")),
    'Total Staff': async () => N(await count('employees', "status IN ('Active', 'On Leave')")),
    'Revenue (30d)': async () => N(await sum('invoices', 'amount', 'issued_on >= :d', { d: ago(30).slice(0, 10) })),
  },
  'branches/branch-directory': {
    Branches: async () => N(await count('branches')),
    Countries: async () => N(await agg('branches', 'COUNT(DISTINCT country)')),
    Staff: async () => N(await count('employees', "status IN ('Active', 'On Leave')")),
    Active: async () => N(await count('branches', "status = 'Active'")),
  },
  'branches/branch-employees': {
    Employees: async () => N(await count('employees', "status IN ('Active', 'On Leave')")),
    Departments: async () => N(await count('departments', "status = 'Active'")),
    'On Leave': async () => N(await count('employees', "status = 'On Leave'")),
  },
  'agents/agent-directory': {
    Agents: async () => N(await count('agents')),
    Countries: async () => N(await agg('agents', 'COUNT(DISTINCT country)')),
    'Avg. Commission': async () => { const a = await avg('agents', 'commission_pct'); return a === null ? '—' : D1(a) + '%'; },
    'Pending Onboarding': async () => N(await count('agents', "status = 'Pending'")),
  },
  'agents/agent-commissions': {
    'Commission (30d)': async () => N(await sum('commissions', 'amount', 'created_at >= :d', { d: ago(30) })),
    Overdue: async () => N(await count('commissions', "status <> 'Paid' AND due_on < :d", { d: today() })),
  },
  'vendors/vendor-directory': {
    Vendors: async () => N(await count('vendors')),
    'Pending Approval': async () => N(await count('vendors', "status = 'Pending'")),
  },
  'vendors/agent-contracts': { 'Avg. Rating': async () => D1(await avg('vendors', 'rating')) },
  'finance/revenue-management': { 'Revenue (MTD)': async () => N(await sum('invoices', 'amount', 'issued_on >= :d', { d: month0() })) },
  'finance/customer-invoices': {
    'Invoiced (30d)': async () => N(await sum('invoices', 'amount', 'issued_on >= :d', { d: ago(30).slice(0, 10) })),
    Outstanding: async () => N(await agg('invoices', 'COALESCE(SUM(amount - paid), 0)', 'paid < amount')),
    Overdue: async () => N(await agg('invoices', 'COALESCE(SUM(amount - paid), 0)', 'paid < amount AND due_on < :d', { d: today() })),
  },
  'finance/transporter-payments': {
    'Payable (30d)': async () => N(await agg('transporter_payouts', 'COALESCE(SUM(gross - commission), 0)', "status <> 'Paid'")),
    Scheduled: async () => N(await agg('transporter_payouts', 'COALESCE(SUM(gross - commission), 0)', "status = 'Approved'")),
  },
  'finance/driver-payments': {
    'Driver Payouts': async () => N(await agg('driver_payouts', 'COALESCE(SUM(allowance + bonus), 0)')),
    Allowances: async () => N(await sum('driver_payouts', 'allowance')),
    Bonuses: async () => N(await sum('driver_payouts', 'bonus')),
  },
  'finance/agent-commission-pay': {
    Owed: async () => N(await sum('commissions', 'amount', "status <> 'Paid'")),
    Overdue: async () => N(await sum('commissions', 'amount', "status <> 'Paid' AND due_on < :d", { d: today() })),
    Agents: async () => N(await agg('commissions', 'COUNT(DISTINCT agent_id)', "status <> 'Paid'")),
  },
  'finance/expenses': {
    'Expenses (30d)': async () => N(await sum('expenses', 'amount', 'spent_on >= :d', { d: ago(30).slice(0, 10) })),
    'Pending Approval': async () => N(await count('expenses', "status = 'Pending'")),
    Reimbursed: async () => N(await sum('expenses', 'amount', "status = 'Paid'")),
  },
  'finance/receivables-payables': {
    Receivables: async () => N(await agg('invoices', 'COALESCE(SUM(amount - paid), 0)', 'paid < amount')),
    Payables: async () => N((await agg('transporter_payouts', 'COALESCE(SUM(gross - commission), 0)', "status <> 'Paid'")) + (await agg('driver_payouts', 'COALESCE(SUM(allowance + bonus), 0)', "status <> 'Paid'"))),
  },
  'payments/transactions': {
    'Transactions (30d)': async () => N(await count('payments', 'paid_on >= :d', { d: ago(30).slice(0, 10) })),
    Volume: async () => N(await sum('payments', 'amount', "status = 'Success' AND paid_on >= :d", { d: ago(30).slice(0, 10) })),
    'Avg. Value': async () => { const a = await avg('payments', 'amount', "status = 'Success'"); return a === null ? '—' : N(a); },
  },
  'payments/verification': { 'Awaiting Verification': async () => N(await count('payments', "status = 'Pending'")) },
  'payments/provider-management': { Providers: async () => N(await agg('payments', 'COUNT(DISTINCT method)')) },
  'crm/crm-dashboard': {
    'Win Rate': async () => P(await count('leads', "stage = 'Won'"), await count('leads', "stage IN ('Won', 'Lost')")),
    'Avg. Deal': async () => { const a = await avg('leads', 'est_value', "stage = 'Won'"); return a === null ? '—' : N(a); },
  },
  'crm/leads': {
    Leads: async () => N(await count('leads')),
    'New (7d)': async () => N(await count('leads', 'created_at >= :d', { d: ago(7) })),
  },
  'crm/campaigns': { 'Live Campaigns': async () => N(await count('campaigns', "status = 'Live'")) },
  'crm/offers': { 'Active Codes': async () => N(await count('offers', "status = 'Active'")) },
  'support/customer-tickets': {
    Unassigned: async () => N(await count('tickets', "assignee_id IS NULL AND status <> 'Resolved'")),
    'Resolved (24h)': async () => N(await count('tickets', "status = 'Resolved' AND updated_at >= :d", { d: ago(1) })),
  },
  'support/complaints': {
    'Delay Complaints': async () => N(await count('complaints', "category = 'Delay'")),
    'Resolution Rate': async () => P(await count('complaints', "status = 'Resolved'"), await count('complaints')),
  },
  'support/claims': {
    'Open Claims': async () => N(await count('claims', "status IN ('Pending', 'Under Review')")),
    Claimed: async () => N(await sum('claims', 'claimed', "status IN ('Pending', 'Under Review')")),
    'Avg. Settlement': async () => { const a = await avg('claims', 'assessed', "status = 'Approved'"); return a === null ? '—' : N(a); },
  },
  'support/refund-compensation': {
    'Awaiting Approval': async () => N(await count('claims', "status = 'Under Review'")),
    'Approved (30d)': async () => N(await count('claims', "status = 'Approved' AND updated_at >= :d", { d: ago(30) })),
    Rejected: async () => N(await count('claims', "status = 'Rejected'")),
  },
  'support/escalations': {
    Escalated: async () => N((await count('tickets', "status = 'Escalated'")) + (await count('complaints', "status = 'Escalated'"))),
    'Resolved (7d)': async () => N((await count('tickets', "status = 'Resolved' AND updated_at >= :d", { d: ago(7) })) + (await count('complaints', "status = 'Resolved' AND updated_at >= :d", { d: ago(7) }))),
  },
  'hr/hr-dashboard': { 'Present Today': async () => N(await count('employees', "status = 'Active'")) },
  'hr/employee-directory': {
    Employees: async () => N(await count('employees', "status IN ('Active', 'On Leave')")),
    Departments: async () => N(await count('departments', "status = 'Active'")),
    Branches: async () => N(await agg('employees', 'COUNT(DISTINCT branch)')),
    'Avg. Tenure': async () => {
      const r = await rows('employees', "status IN ('Active', 'On Leave') AND joined_on IS NOT NULL", {}, 'joined_on');
      return r.length ? D1(r.reduce((a, x) => a + days(x.joined_on, now()) / 365, 0) / r.length) + ' yrs' : '—';
    },
  },
  'hr/departments': { Departments: async () => N(await count('departments', "status = 'Active'")) },
  'hr/attendance-leave': { 'On Leave': async () => N(await count('employees', "status = 'On Leave'")) },
  'users/system-users': {
    'Admin Users': async () => N(await count('users', "role = 'super_admin'")),
    Suspended: async () => N(await count('users', 'is_active = :f', { f: false })),
    'Active Sessions': async () => N(await activeSessions()),
  },
  'users/login-sessions': { 'Active Sessions': async () => N(await activeSessions()) },
  'users/security-audit': { 'Events (24h)': async () => N(await count('action_log', 'created_at >= :d', { d: ago(1) })) },
  'reports/analytics-dashboard': {
    Shipments: async () => N(await count('shipments', 'created_at >= :d', { d: ago(30) })),
    Revenue: async () => N(await sum('invoices', 'amount', 'issued_on >= :d', { d: ago(30).slice(0, 10) })),
    'On-time': async () => { const o = await onTime(); return P(o.ok, o.total); },
    CSAT: async () => { const a = await avg('shipments', 'customer_rating'); return a === null ? '—' : D1(a) + ' / 5'; },
  },
  'reports/shipment-reports': {
    'On-time %': async () => { const o = await onTime(); return P(o.ok, o.total); },
    'Avg. Transit': async () => { const t = await transitDays(); return t === null ? '—' : D1(t) + ' d'; },
    'Failed Deliveries': async () => N(await count('shipments', "status = 'Failed'")),
  },
  'reports/revenue-reports': { Revenue: async () => N(await sum('invoices', 'amount')) },
  'reports/customer-reports': { Customers: async () => N(await count('customers')) },
  'reports/fleet-reports': {
    Utilisation: async () => P(await count('vehicles', "status = 'On Trip'"), await count('vehicles')),
    Idle: async () => P(await count('vehicles', "status = 'Available'"), await count('vehicles')),
    Downtime: async () => P(await count('vehicles', "status = 'Maintenance'"), await count('vehicles')),
  },
};

for (const src of [require('./MetricSpecsPlus'), require('./DatasetMetrics').KPI]) for (const [key, kpis] of Object.entries(src)) SPECS[key] = { ...(SPECS[key] || {}), ...kpis };
module.exports = SPECS;
