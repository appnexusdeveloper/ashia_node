'use strict';
/**
 * KPI + chart definitions for the remaining screens.
 *  - Figures computed from the system's own tables use SQL (shipments, invoices, payments, bids ...).
 *  - Reference / master-data screens (wallets, safety scores, ports, taxes, API keys ...) are entered by users into
 *    dataset_records; their figures are computed from exactly those rows (nothing is pre-filled).
 * Anything with no recorded source is intentionally absent and keeps showing "—".
 */
const H = require('./MetricHelpers');
const { dayjs, rows, raw, agg, count, sum, avg, N, D1, P, today, ago, days, buckets, items, series, group } = H;

// ───────────────────────── dataset_records reader + tiny condition language
async function ds(name) {
  const recs = await H.db().DatasetRecord.findAll({ where: { dataset: name }, order: [['position', 'ASC'], ['id', 'ASC']], raw: true });
  return recs.map((r) => { let d = r.data; if (typeof d === 'string') d = JSON.parse(d); return Array.isArray(d) ? d : Object.values(d || {}); });
}
const num = (v) => { if (typeof v === 'number') return v; const m = String(v ?? '').replace(/,/g, '').match(/-?\d+(\.\d+)?/); return m ? Number(m[0]) : null; };
const date = (v) => { const d = dayjs(String(v ?? '')); return String(v ?? '').trim() && d.isValid() ? d : null; };
function test(v, cond) {
  const i = cond.indexOf(':'); const op = i < 0 ? cond : cond.slice(0, i); const arg = i < 0 ? '' : cond.slice(i + 1);
  const s = String(v ?? '').trim(); const low = s.toLowerCase();
  switch (op) {
    case 'eq': return low === arg.toLowerCase();
    case 'ne': return low !== arg.toLowerCase();
    case 'in': return arg.toLowerCase().split('|').includes(low);
    case 'has': return arg.toLowerCase().split('|').some((x) => low.includes(x));
    case 'nonempty': return s !== '' && s !== '—';
    case 'gt': return num(v) !== null && num(v) > Number(arg);
    case 'gte': return num(v) !== null && num(v) >= Number(arg);
    case 'lt': return num(v) !== null && num(v) < Number(arg);
    case 'today': { const d = date(v); return !!d && d.format('YYYY-MM-DD') === today(); }
    case 'past': { const d = date(v); return !!d && !d.isAfter(dayjs()) && d.isAfter(dayjs().subtract(Number(arg) + 1, 'day')); }
    case 'within': { const d = date(v); return !!d && !d.isBefore(dayjs().startOf('day')) && d.isBefore(dayjs().add(Number(arg) + 1, 'day')); }
    default: return false;
  }
}
const pick = (list, f = {}) => list.filter((r) => Object.entries(f).every(([c, cond]) => test(r[c], cond)));
const vals = (list, c) => list.map((r) => num(r[c])).filter((x) => x !== null);

const cnt = (d, f) => async () => N(pick(await ds(d), f).length);
const sm = (d, c, f) => async () => N(vals(pick(await ds(d), f), c).reduce((a, x) => a + x, 0));
const av = (d, c, f, suf = '') => async () => { const v = vals(pick(await ds(d), f), c); return v.length ? D1(v.reduce((a, x) => a + x, 0) / v.length) + suf : '—'; };
const mx = (d, c, suf = '') => async () => { const v = vals(await ds(d), c); return v.length ? N(Math.max(...v)) + suf : '—'; };
const mxd = (d, c) => async () => { const v = (await ds(d)).map((r) => date(r[c])).filter(Boolean); return v.length ? dayjs(Math.max(...v.map((x) => x.valueOf()))).format('YYYY-MM-DD') : '—'; };
const dist = (d, c, f) => async () => N(new Set(pick(await ds(d), f).map((r) => String(r[c] ?? '').trim().toLowerCase()).filter(Boolean)).size);
const pc = (d, fn, fd) => async () => { const l = await ds(d); return P(pick(l, fn).length, pick(l, fd || {}).length); };
const top = (d, c) => async () => { const m = {}; (await ds(d)).forEach((r) => { const k = String(r[c] ?? '').trim(); if (k) m[k] = (m[k] || 0) + 1; }); const e = Object.entries(m).sort((a, b) => b[1] - a[1])[0]; return e ? e[0] : '—'; };
const arg = (d, lc, vc) => async () => { const l = (await ds(d)).filter((r) => num(r[vc]) !== null).sort((a, b) => num(b[vc]) - num(a[vc])); return l[0] ? String(l[0][lc]) : '—'; };
const first = (d, c, f) => async () => { const l = pick(await ds(d), f); return l[0] ? String(l[0][c]) : '—'; };

const grp = (d, c) => async () => { const m = {}; (await ds(d)).forEach((r) => { const k = String(r[c] ?? '').trim() || 'Unspecified'; m[k] = (m[k] || 0) + 1; }); return items(Object.entries(m)); };
const grs = (d, lc, vc) => async () => { const m = {}; (await ds(d)).forEach((r) => { const k = String(r[lc] ?? '').trim() || 'Unspecified'; m[k] = (m[k] || 0) + (num(r[vc]) || 0); }); return items(Object.entries(m)); };

// ───────────────────────── SQL helpers for derived figures
const invoiced = (where, r) => sum('invoices', 'amount', where, r);
const costOfService = async () => (await agg('transporter_payouts', 'COALESCE(SUM(gross - commission), 0)')) + (await agg('driver_payouts', 'COALESCE(SUM(allowance + bonus), 0)'));
const repeatShare = async () => {
  const r = await raw('SELECT customer_id, COUNT(*) c FROM shipments WHERE deleted_at IS NULL AND customer_id IS NOT NULL GROUP BY customer_id');
  return { total: r.length, repeat: r.filter((x) => Number(x.c) > 1).length };
};
const fuelPerKm = async () => {
  const r = await rows('fuel_logs', 'odometer_km IS NOT NULL', {}, 'vehicle_id, cost, odometer_km', 'ORDER BY vehicle_id, odometer_km');
  let km = 0; let c = 0; const last = {};
  for (const x of r) { const p = last[x.vehicle_id]; if (p !== undefined && Number(x.odometer_km) > p) { km += Number(x.odometer_km) - p; c += Number(x.cost); } last[x.vehicle_id] = Number(x.odometer_km); }
  return km > 0 ? N(c / km) : '—';
};
const byBranchRevenue = () => group(`SELECT b.name AS k, COALESCE(SUM(i.amount), 0) AS v FROM invoices i JOIN shipments s ON s.id = i.shipment_id JOIN branches b ON b.id = s.branch_id
  WHERE i.deleted_at IS NULL GROUP BY b.name`);
const targetsNow = async () => {
  const X = require('../services/EntitiesExtra').helpers; const out = [];
  for (const t of await rows('branch_targets', 'period = :p', { p: dayjs().format('YYYY-MM') })) { const a = await X.achieved(t); const b = (await raw('SELECT name FROM branches WHERE id = :i', { i: t.branch_id }))[0]; out.push({ t, a, name: b ? b.name : '' }); }
  return out;
};
const openTickets = () => rows('tickets', "status <> 'Resolved'", {}, 'priority, created_at');
const SLA = { Critical: 4, High: 8, Medium: 24, Low: 48 };

const resolvedAvgDays = async (table, where) => {
  const r = await rows(table, where, {}, 'created_at, updated_at');
  return r.length ? r.reduce((a, x) => a + days(x.created_at, x.updated_at), 0) / r.length : null;
};
const dayCounts = (table, dateCol, where, n = 7) => buckets('day', n, (a, z) => count(table, `${where || '1=1'} AND ${dateCol} >= :a AND ${dateCol} < :z`, { a, z }));

const KPI = {
  'dashboard/fleet-performance': { 'Fuel Cost / km': fuelPerKm },
  'dashboard/customer-analytics': {
    'Corporate Accounts': cnt('corporates'),
    'Retention Rate': async () => { const r = await repeatShare(); return P(r.repeat, r.total); },
  },
  'dashboard/branch-regional': {
    'Top Branch': async () => { const t = (await targetsNow()).sort((a, b) => b.a.rev - a.a.rev)[0]; return t && t.a.rev > 0 ? t.name : '—'; },
    'Target Achievement': async () => { const t = await targetsNow(); return P(t.reduce((a, x) => a + x.a.rev, 0), t.reduce((a, x) => a + Number(x.t.revenue_target), 0)); },
  },
  'global-ops/global-overview': { 'Countries Active': async () => N(await require('../services/GlobalOpsLive').activeCountries()) },
  'global-ops/exceptions': {
    // Counted from the exceptions register itself (not from customer complaints or claims).
    'Open Exceptions': cnt('exceptions', { 5: 'ne:Resolved' }),
    Critical: cnt('exceptions', { 3: 'eq:Critical', 5: 'ne:Resolved' }),
    'Resolved (7d)': async () => {
      const since = Date.now() - 7 * 86400000;
      const recs = await H.db().DatasetRecord.findAll({ where: { dataset: 'exceptions' }, raw: true });
      return N(recs.filter((r) => { let d = r.data; if (typeof d === 'string') d = JSON.parse(d); return Array.isArray(d) && String(d[5]).toLowerCase() === 'resolved' && new Date(r.updated_at).getTime() >= since; }).length);
    },
  },
  'shipments/activity-audit': {
    'Manual Overrides': cnt('audit_events', { 2: 'has:override' }),
    'Flagged Actions': cnt('audit_events', { 2: 'has:flag' }),
  },
  'customers/corporate-directory': {
    'Corporate Accounts': cnt('corporates'),
    'Credit Exposure': sm('corporates', 4),
    'Overdue Accounts': cnt('corporates', { 6: 'eq:Overdue' }),
    'Key Accounts': cnt('corporates', { 6: 'eq:Key' }),
  },
  'customers/corporate-details': {
    'Shipments (YTD)': async () => N(await count('shipments', 'created_at >= :d', { d: dayjs().startOf('year').format('YYYY-MM-DD') })),
    'Revenue (YTD)': async () => N(await invoiced('issued_on >= :d', { d: dayjs().startOf('year').format('YYYY-MM-DD') })),
    Outstanding: async () => N(await agg('invoices', 'COALESCE(SUM(amount - paid), 0)', 'paid < amount')),
    'On-time Rate': async () => { const r = await rows('shipments', "status = 'Delivered' AND delivered_at IS NOT NULL AND eta IS NOT NULL", {}, 'delivered_at, eta'); return P(r.filter((x) => !dayjs(x.delivered_at).isAfter(dayjs(x.eta).endOf('day'))).length, r.length); },
  },
  'customers/suspension-history': { 'Reactivated (30d)': cnt('cust_history', { 2: 'has:reactivat', 0: 'past:30' }) },
  'transporters/transporter-profile': {
    'Completed Trips': async () => N(await count('dispatches', "status = 'Completed'")),
    'Revenue Generated': async () => N(await sum('transporter_payouts', 'gross')),
    Claims: async () => N(await count('claims')),
    'Payout Pending': async () => N(await agg('transporter_payouts', 'COALESCE(SUM(gross - commission), 0)', "status <> 'Paid'")),
  },
  'transporters/transporter-kyc': {
    'Fully Compliant': cnt('kyc', { 6: 'in:verified|approved|compliant' }),
    'Non-compliant': cnt('kyc', { 6: 'in:rejected|non-compliant' }),
    'Pending Review': cnt('kyc', { 6: 'in:pending|under review' }),
  },
  'transporters/transporter-contracts': {
    'Active Contracts': cnt('contracts', { 6: 'eq:Active' }),
    'Expiring (60d)': cnt('contracts', { 5: 'within:60' }),
    'Avg. Commission': av('contracts', 3, {}, '%'),
    'Commission (30d)': async () => N(await sum('transporter_payouts', 'commission', 'created_at >= :d', { d: ago(30) })),
  },
  'transporters/transporter-performance': {
    'Acceptance Rate': async () => P(await count('marketplace_bids', "status = 'Accepted'"), await count('marketplace_bids', "status IN ('Accepted', 'Rejected')")),
  },
  'drivers/driver-list': {
    'Licences Expiring': async () => N(await count('driver_documents', "doc_type = 'Driving Licence' AND expires_on >= :a AND expires_on <= :z", { a: today(), z: dayjs().add(30, 'day').format('YYYY-MM-DD') })),
  },
  'drivers/licence-verification': {
    Verified: cnt('licences', { 6: 'eq:Verified' }), Pending: cnt('licences', { 6: 'eq:Pending' }),
    Expired: cnt('licences', { 6: 'eq:Expired' }), 'Fraud Flags': cnt('licences', { 6: 'in:flagged|fraud' }),
  },
  'drivers/driver-safety': {
    'Avg. Safety Score': av('safety', 1),
    'Drivers Below 70': cnt('safety', { 1: 'lt:70' }),
  },
  'drivers/driver-disciplinary': {
    'Open Cases': cnt('disciplinary', { 5: 'in:open|under review' }),
    'Suspended Drivers': async () => N(await count('drivers', "status = 'Suspended'")),
    'Retrained (90d)': cnt('disciplinary', { 3: 'has:retrain', 4: 'past:90' }),
  },
  'fleet/vehicle-ownership': {
    Unassigned: async () => N(await count('vehicles', "status = 'Available'")),
    'Assigned Today': async () => N(await count('dispatches', 'created_at >= :d', { d: today() })),
  },
  'fleet/vehicle-analytics': {
    Utilisation: async () => P(await count('vehicles', "status = 'On Trip'"), await count('vehicles')),
    'Idle Time': async () => P(await count('vehicles', "status = 'Available'"), await count('vehicles')),
    'Revenue / Vehicle': async () => { const v = await count('vehicles'); return v ? N((await sum('shipments', 'value', "status = 'Delivered'")) / v) : '—'; },
  },
  'bookings/special-cargo': {
    'Permits Required': async () => N(await count('rate_cards', "kind = 'heavy' AND rate3 > 0")),
    'Escort Needed': async () => N(await count('rate_cards', "kind = 'heavy' AND label <> 'Not required'")),
    'Avg. Premium': async () => { const a = await avg('rate_cards', 'rate3', "kind = 'heavy' AND rate3 > 0"); return a === null ? '—' : N(a); },
  },
  'bookings/booking-modification': {
    'Cancellations (30d)': async () => N(await count('bookings', "status = 'Cancelled' AND updated_at >= :d", { d: ago(30) })),
    'Refunds Pending': cnt('refunds', { 6: 'in:pending|open' }),
  },
  'dispatch/dispatch-dashboard': {
    'Avg. Allocation Time': async () => {
      const r = await raw('SELECT s.created_at AS a, d.dispatched_at AS b FROM dispatches d JOIN shipments s ON s.id = d.shipment_id WHERE d.dispatched_at IS NOT NULL ORDER BY d.id DESC LIMIT 500');
      if (!r.length) return '—'; const h = r.reduce((a, x) => a + days(x.a, x.b) * 24, 0) / r.length; return h < 1 ? Math.round(h * 60) + ' min' : D1(h) + ' h';
    },
  },
  'dispatch/pending-dispatch': {
    Critical: cnt('dispatch_requests', { 5: 'in:critical|urgent' }),
    'Avg. Wait': async () => { const r = await rows('shipments', "status = 'Pending'", {}, 'created_at'); if (!r.length) return '—'; const h = r.reduce((a, x) => a + days(x.created_at, dayjs()) * 24, 0) / r.length; return h < 1 ? Math.round(h * 60) + ' min' : D1(h) + ' h'; },
  },
  'dispatch/vehicle-allocation': { 'Suggested Matches': cnt('vehicle_alloc'), 'Avg. Match Score': av('vehicle_alloc', 4, {}, '%') },
  'dispatch/driver-allocation': {
    'Rested ≥ 8h': cnt('driver_alloc', { 3: 'gte:8' }),
    'Cross-border Qualified': async () => N(await agg('driver_documents', 'COUNT(DISTINCT driver_id)', "doc_type = 'Cross-border Permit' AND (expires_on IS NULL OR expires_on >= :d)", { d: today() })),
  },
  'dispatch/transporter-allocation': {
    'Avg. Acceptance': async () => P(await count('marketplace_bids', "status = 'Accepted'"), await count('marketplace_bids', "status IN ('Accepted', 'Rejected')")),
    'Outsourced Jobs': async () => N(await count('marketplace_loads', "status = 'Awarded'")),
  },
  'dispatch/dispatch-approval': {
    'Awaiting Approval': cnt('approvals', { 6: 'eq:Pending' }),
    'Approved Today': cnt('approvals', { 6: 'eq:Approved', 4: 'today' }),
    Rejected: cnt('approvals', { 6: 'eq:Rejected' }),
  },
  'dispatch/job-reassignment': { 'Reassignments (7d)': cnt('reassign', { 4: 'past:7' }), 'Top Reason': top('reassign', 2) },
  'international/country-management': { Countries: cnt('countries'), Corridors: sm('countries', 2), Agents: async () => N(await count('agents')), 'Open Shipments': async () => N(await count('shipments', "status IN ('Pending', 'In Transit', 'Delayed')")) },
  'international/routes-corridors': { 'High-risk': cnt('corridors', { 4: 'eq:High' }) },
  'international/border-crossings': {
    'Border Posts': cnt('borders'), 'Avg. Wait': av('borders', 2, {}, ' h'), Congested: cnt('borders', { 4: 'in:high|congested' }),
    'Crossings Today': async () => N(await count('customs_declarations', 'submitted_on = :d', { d: today() })),
  },
  'international/shipping-partners': { Partners: cnt('partners'), Forwarders: cnt('partners', { 1: 'has:forward' }), Brokers: cnt('partners', { 1: 'has:broker' }), 'Avg. Rating': av('partners', 4) },
  'international/air-carriers': { Carriers: cnt('carriers'), 'Weekly Capacity': sm('carriers', 3), 'On-time': av('carriers', 4, {}, '%') },
  'international/sea-ports': { 'Vessels in Port': sm('ports', 2), 'Containers (30d)': sm('ports', 6), 'Avg. Dwell': av('ports', 3, {}, ' d') },
  'warehouse/storage-billing': {
    'Billed (30d)': sm('storage_billing', 5), Outstanding: sm('storage_billing', 5, { 6: 'ne:Paid' }), 'Pallet-days': sm('storage_billing', 3), 'Avg. Rate': av('storage_billing', 4),
  },
  'warehouse/warehouse-reports': {
    Utilisation: async () => {
      const total = (await rows('warehouses', '1=1', {}, 'capacity')).reduce((t, w) => t + (num(w.capacity) || 0), 0);
      const onHand = (await sum('stock_movements', 'quantity', "type = 'in' AND status = 'Completed'")) - (await sum('stock_movements', 'quantity', "type = 'out' AND status = 'Completed'"));
      return total > 0 ? P(onHand, total) : '—';
    },
  },
  'branches/regional-management': { Regions: cnt('regions'), 'Best Region': arg('regions', 0, 5), Revenue: sm('regions', 5), Shipments: sm('regions', 4) },
  'agents/agent-commissions': { Statements: async () => N(await count('commissions')) },
  'vendors/agent-contracts': {
    'On-time Delivery': av('agent_perf', 3, {}, '%'), Disputes: sm('agent_perf', 4), 'Contracts Expiring': cnt('contracts', { 5: 'within:60' }),
    'Avg. Rating': async () => { const a = await avg('agents', 'rating', 'rating > 0'); return a === null ? '—' : D1(a); },
  },
  'finance/revenue-management': {
    Target: async () => N((await targetsNow()).reduce((a, x) => a + Number(x.t.revenue_target), 0)),
    Achievement: async () => { const t = await targetsNow(); return P(t.reduce((a, x) => a + x.a.rev, 0), t.reduce((a, x) => a + Number(x.t.revenue_target), 0)); },
    Projected: async () => { const mtd = await invoiced('issued_on >= :d', { d: dayjs().startOf('month').format('YYYY-MM-DD') }); return N((mtd / Math.max(1, dayjs().date())) * dayjs().daysInMonth()); },
  },
  'finance/receivables-payables': {
    DSO: async () => { const rev = await invoiced('issued_on >= :d', { d: ago(90).slice(0, 10) }); const ar = await agg('invoices', 'COALESCE(SUM(amount - paid), 0)', 'paid < amount'); return rev > 0 ? D1((ar / rev) * 90) + ' d' : '—'; },
    DPO: async () => {
      const cost = (await agg('transporter_payouts', 'COALESCE(SUM(gross - commission), 0)', 'created_at >= :d', { d: ago(90) })) + (await agg('driver_payouts', 'COALESCE(SUM(allowance + bonus), 0)', 'created_at >= :d', { d: ago(90) }));
      const ap = (await agg('transporter_payouts', 'COALESCE(SUM(gross - commission), 0)', "status <> 'Paid'")) + (await agg('driver_payouts', 'COALESCE(SUM(allowance + bonus), 0)', "status <> 'Paid'"));
      return cost > 0 ? D1((ap / cost) * 90) + ' d' : '—';
    },
  },
  'finance/reconciliation': {
    Reconciled: cnt('recon', { 5: 'in:matched|reconciled' }), Unmatched: cnt('recon', { 5: 'eq:Unmatched' }), Disputed: cnt('recon', { 5: 'eq:Disputed' }), Sources: dist('recon', 1),
  },
  'finance/profitability': {
    'Gross Margin': async () => { const r = await invoiced('1=1'); return r > 0 ? P(r - (await costOfService()), r) : '—'; },
    'Operating Margin': async () => { const r = await invoiced('1=1'); return r > 0 ? P(r - (await costOfService()) - (await sum('expenses', 'amount', "status = 'Paid'")), r) : '—'; },
    EBITDA: async () => N((await invoiced('1=1')) - (await costOfService()) - (await sum('expenses', 'amount', "status = 'Paid'"))),
  },
  'payments/refunds-disputes': {
    'Open Cases': cnt('refunds', { 6: 'in:open|pending|under review' }),
    'Refunded (30d)': sm('refunds', 3, { 6: 'eq:Refunded', 4: 'past:30' }),
    'Disputes Won': cnt('refunds', { 5: 'has:dispute', 6: 'eq:Won' }),
  },
  'payments/wallet-admin': {
    'Active Wallets': cnt('wallets', { 5: 'eq:Active' }), 'Total Balance': sm('wallets', 2), 'Top-ups (30d)': sm('wallets', 3), Frozen: cnt('wallets', { 5: 'eq:Frozen' }),
  },
  'crm/corporate-relationships': { 'At-risk Accounts': cnt('corporates', { 6: 'in:at-risk|at risk' }) },
  'crm/campaigns': { 'Reach (30d)': async () => N(await sum('campaigns', 'audience', 'starts_on >= :d', { d: ago(30).slice(0, 10) })) },
  'support/customer-tickets': {
    'SLA at Risk': async () => N((await openTickets()).filter((t) => { const left = (SLA[t.priority] ?? 24) - days(t.created_at, dayjs()) * 24; return left >= 0 && left < (SLA[t.priority] ?? 24) * 0.25; }).length),
  },
  'support/transporter-tickets': {
    'Payment Queries': async () => N(await count('tickets', "LOWER(subject) LIKE '%payment%' OR LOWER(subject) LIKE '%payout%'")),
    'Contract Queries': async () => N(await count('tickets', "LOWER(subject) LIKE '%contract%'")),
    'Avg. Resolution': async () => { const a = await resolvedAvgDays('tickets', "status = 'Resolved'"); return a === null ? '—' : D1(a * 24) + ' h'; },
  },
  'support/driver-tickets': {
    'Urgent (on trip)': async () => N(await count('tickets', "status <> 'Resolved' AND priority IN ('Critical', 'High')")),
    'App Issues': async () => N(await count('tickets', "LOWER(subject) LIKE '%app%'")),
    'Avg. Resolution': async () => { const a = await resolvedAvgDays('tickets', "status = 'Resolved'"); return a === null ? '—' : D1(a * 24) + ' h'; },
  },
  'support/escalations': {
    'Avg. Age': async () => { const r = [...await rows('tickets', "status = 'Escalated'", {}, 'created_at'), ...await rows('complaints', "status = 'Escalated'", {}, 'created_at')]; return r.length ? D1(r.reduce((a, x) => a + days(x.created_at, dayjs()), 0) / r.length) + ' d' : '—'; },
  },
  'hr/departments': {
    Designations: async () => N(await agg('employees', 'COUNT(DISTINCT designation)', 'designation IS NOT NULL')),
    Largest: async () => { const r = await raw('SELECT d.name AS k, COUNT(*) AS v FROM employees e JOIN departments d ON d.id = e.department_id WHERE e.deleted_at IS NULL GROUP BY d.name ORDER BY v DESC LIMIT 1'); return r[0] ? r[0].k : '—'; },
  },
  'hr/attendance-leave': { Present: cnt('attendance', { 5: 'in:present|on time' }), Absent: cnt('attendance', { 5: 'eq:Absent' }), 'Late Arrivals': cnt('attendance', { 5: 'eq:Late' }) },
  'hr/employee-performance': {
    'Avg. Rating': av('emp_perf', 4), 'Targets Met': pc('emp_perf', { 3: 'gte:100' }), 'Reviews Due': cnt('emp_perf', { 5: 'within:30' }), 'Top Performers': cnt('emp_perf', { 4: 'gte:4.5' }),
  },
  'users/role-management': {
    Roles: async () => N(Object.keys(require('./Access').ROLES).length),
    'Custom Roles': async () => '0',
    'Users Assigned': async () => N(await count('users', 'is_active = :a', { a: true })),
    'Last Change': async () => { const r = await raw('SELECT MAX(updated_at) AS v FROM users'); return r[0] && r[0].v ? dayjs(r[0].v).format('YYYY-MM-DD') : '—'; },
  },
  'users/login-sessions': { 'Logins (24h)': async () => N(await count('action_log', "LOWER(event) LIKE '%login%' AND created_at >= :d", { d: ago(1) })) },
  'users/security-audit': { 'High Severity': cnt('audit_logs', { 5: 'in:high|critical' }) },
  'master/service-categories': { Services: cnt('services'), Active: cnt('services', { 4: 'eq:Active' }), 'Mobile Enabled': cnt('services', { 3: 'in:yes|enabled|on|true' }), 'Tax Rules': cnt('taxes') },
  'master/cargo-types': { 'Cargo Types': cnt('cargo'), Hazardous: cnt('cargo', { 1: 'has:hazard|adr|dangerous' }), 'Temperature-controlled': cnt('cargo', { 2: 'has:temp|reefer|cold|chill' }), 'Special Permit': cnt('cargo', { 2: 'has:permit' }) },
  'master/vehicle-types': { 'Vehicle Types': cnt('vehicle_types'), 'Max Payload': mx('vehicle_types', 1, ' t'), 'Avg. Base Rate': av('vehicle_types', 4), Active: cnt('vehicle_types', { 5: 'eq:Active' }) },
  'master/geography': { Countries: dist('geo', 2), Regions: dist('geo', 1), Cities: cnt('geo'), Hubs: cnt('geo', { 4: 'in:yes|hub|true' }) },
  'master/currencies': {
    'Base Currency': first('currencies', 0, { 2: 'eq:1' }), 'Active Currencies': cnt('currencies', { 5: 'eq:Active' }), 'Last Rate Update': mxd('currencies', 3), 'Auto-update': cnt('currencies', { 4: 'has:auto|api|feed' }),
  },
  'master/tax-vat': { 'Tax Rules': cnt('taxes'), 'Default VAT': async () => (await first('taxes', 1, { 0: 'eq:vat' })()) !== '—' ? first('taxes', 1, { 0: 'eq:vat' })() : first('taxes', 1, { 0: 'has:vat' })(), 'Exempt Services': cnt('taxes', { 1: 'in:0|0%|exempt' }) },
  'master/document-rules': { 'Document Types': cnt('doctypes'), Mandatory: cnt('doctypes', { 2: 'in:yes|true|mandatory' }), 'Expiry-tracked': cnt('doctypes', { 3: 'in:yes|true' }), Reminders: cnt('doctypes', { 4: 'nonempty' }) },
  'integrations/integration-overview': { Connected: cnt('integrations_list', { 5: 'in:connected|active' }), Degraded: cnt('integrations_list', { 5: 'eq:Degraded' }) },
  'integrations/payment-integration': { Providers: cnt('gateways'), Success: av('gateways', 3, {}, '%'), Sandbox: cnt('gateways', { 1: 'eq:Sandbox' }) },
  'integrations/api-keys': { 'Active Keys': cnt('apikeys', { 5: 'eq:Active' }), Revoked: cnt('apikeys', { 5: 'eq:Revoked' }) },
  'integrations/webhooks': { Endpoints: cnt('webhooks'), Failed: cnt('webhooks', { 5: 'in:failed|error' }) },
  'reports/analytics-dashboard': { 'Gross Margin': async () => { const r = await invoiced('1=1'); return r > 0 ? P(r - (await costOfService()), r) : '—'; } },
  'reports/revenue-reports': {
    'Cost of Service': async () => N(await costOfService()),
    'Gross Profit': async () => N((await invoiced('1=1')) - (await costOfService())),
    Margin: async () => { const r = await invoiced('1=1'); return r > 0 ? P(r - (await costOfService()), r) : '—'; },
  },
  'reports/customer-reports': {
    Retention: async () => { const r = await repeatShare(); return P(r.repeat, r.total); },
    Churn: async () => { const all = await raw('SELECT customer_id, MAX(created_at) m FROM shipments WHERE deleted_at IS NULL AND customer_id IS NOT NULL GROUP BY customer_id'); return P(all.filter((x) => days(x.m, dayjs()) > 90).length, all.length); },
    LTV: async () => { const c = await agg('invoices', 'COUNT(DISTINCT customer_id)'); return c ? N((await invoiced('1=1')) / c) : '—'; },
  },
  'reports/fleet-reports': { 'Cost / km': fuelPerKm },
  'monitoring/backup-maintenance': { 'Last Backup': mxd('backups', 3), 'Backups Retained': cnt('backups') },
};

const CHART = {
  'dashboard/revenue-financial': { 'Revenue by Branch (USD)': byBranchRevenue },
  'branches/branch-dashboard': { 'Revenue by Branch': byBranchRevenue },
  'reports/branch-reports': { 'Revenue by Branch': byBranchRevenue },
  'dashboard/fleet-performance': { 'Fleet Utilisation (%)': () => group('SELECT status AS k, COUNT(*) AS v FROM vehicles WHERE deleted_at IS NULL GROUP BY status') },
  'dashboard/customer-analytics': { 'Customer Segments': async () => items([['Repeat', (await repeatShare()).repeat], ['One-time', (await repeatShare()).total - (await repeatShare()).repeat]]) },
  'dashboard/branch-regional': {
    'Target Achievement': async () => { const t = await targetsNow(); return series(t.map((x) => x.name), { name: 'Achievement %', data: t.map((x) => (Number(x.t.revenue_target) > 0 ? Math.round((x.a.rev / Number(x.t.revenue_target)) * 1000) / 10 : 0)) }); },
  },
  'global-ops/global-overview': { 'Shipments by Country': async () => H.items(await require('../services/GlobalOpsLive').shipmentsByCountry()) },
  'shipments/cancelled-failed': {
    'Reasons for Cancellation': grp('cancelled', 3),
    'Cancellations Trend': async () => { const b = await buckets('week', 8, (a, z) => count('shipments', "status = 'Cancelled' AND updated_at >= :a AND updated_at < :z", { a, z })); return series(b.labels, { name: 'Cancelled', data: b.data }); },
  },
  'customers/corporate-details': {
    'Monthly Shipments': async () => { const b = await buckets('month', 8, (a, z) => count('shipments', 'created_at >= :a AND created_at < :z', { a, z })); return series(b.labels, { name: 'Shipments', data: b.data }); },
  },
  'transporters/transporter-profile': {
    'Trips per Month': async () => { const b = await buckets('month', 8, (a, z) => count('dispatches', 'created_at >= :a AND created_at < :z', { a, z })); return series(b.labels, { name: 'Trips', data: b.data }); },
  },
  'transporters/transporter-fleet': { 'Fleet Composition': () => group('SELECT type AS k, COUNT(*) AS v FROM vehicles WHERE deleted_at IS NULL AND transporter_id IS NOT NULL GROUP BY type') },
  'transporters/transporter-performance': {
    'Rating Distribution': () => group('SELECT CAST(rating AS INTEGER) AS k, COUNT(*) AS v FROM transporters WHERE deleted_at IS NULL AND rating > 0 GROUP BY CAST(rating AS INTEGER) ORDER BY k'),
  },
  'fleet/fuel-expenses': {
    'Expense Mix': async () => items([
      ['Fuel', await sum('fuel_logs', 'cost', 'logged_on >= :d', { d: ago(30).slice(0, 10) })],
      ['Maintenance', await sum('maintenance_orders', 'cost', "status = 'Completed' AND updated_at >= :d", { d: ago(30) })],
      ['Tolls & permits', await sum('expenses', 'amount', "(LOWER(category) LIKE '%toll%' OR LOWER(category) LIKE '%permit%') AND spent_on >= :d", { d: ago(30).slice(0, 10) })],
    ]),
  },
  'fleet/vehicle-analytics': {
    'Utilisation by Vehicle Type': () => group("SELECT type AS k, SUM(CASE WHEN status = 'On Trip' THEN 1 ELSE 0 END) AS v FROM vehicles WHERE deleted_at IS NULL GROUP BY type"),
  },
  'pricing/pricing-dashboard': {
    'Margin Trend': async () => { const b = await buckets('month', 8, async (a, z) => (await avg('quotations', 'margin', 'created_at >= :a AND created_at < :z', { a, z })) || 0); return series(b.labels, { name: 'Avg. margin %', data: b.data }); },
  },
  'international/intl-overview': { 'By Mode': () => group("SELECT service AS k, COUNT(*) AS v FROM shipments WHERE deleted_at IS NULL AND service IN ('International', 'Air Freight', 'Sea Freight') GROUP BY service") },
  'warehouse/warehouse-details': {
    'Inbound vs Outbound (7 days)': async () => {
      const i = await dayCounts('stock_movements', 'planned_on', "type = 'in'"); const o = await dayCounts('stock_movements', 'planned_on', "type = 'out'");
      return series(i.labels, { name: 'Inbound', data: i.data }, { name: 'Outbound', data: o.data });
    },
  },
  'agents/agent-coverage': { 'Coverage by Mode': grp('coverage', 2) },
  'finance/finance-dashboard': {
    'Cash Flow': async () => {
      const inn = await buckets('week', 8, (a, z) => sum('payments', 'amount', "status = 'Success' AND paid_on >= :a AND paid_on < :z", { a: a.slice(0, 10), z: z.slice(0, 10) }));
      const out = await buckets('week', 8, (a, z) => sum('expenses', 'amount', "status = 'Paid' AND spent_on >= :a AND spent_on < :z", { a: a.slice(0, 10), z: z.slice(0, 10) }));
      return series(inn.labels, { name: 'Received', data: inn.data }, { name: 'Expenses paid', data: out.data });
    },
  },
  'finance/revenue-management': {
    'Revenue by Month': async () => { const b = await buckets('month', 8, (a, z) => invoiced('issued_on >= :a AND issued_on < :z', { a: a.slice(0, 10), z: z.slice(0, 10) })); return series(b.labels, { name: 'Invoiced', data: b.data }); },
    'By Service': () => group('SELECT s.service AS k, COALESCE(SUM(i.amount), 0) AS v FROM invoices i JOIN shipments s ON s.id = i.shipment_id WHERE i.deleted_at IS NULL GROUP BY s.service'),
  },
  'finance/receivables-payables': {
    'Ageing Buckets': async () => {
      const r = await rows('invoices', 'paid < amount', {}, 'amount, paid, due_on'); const b = { Current: 0, '1–30 d': 0, '31–60 d': 0, '60+ d': 0 };
      r.forEach((x) => { const late = days(x.due_on, dayjs()); const k = late <= 0 ? 'Current' : late <= 30 ? '1–30 d' : late <= 60 ? '31–60 d' : '60+ d'; b[k] += Number(x.amount) - Number(x.paid); });
      return items(Object.entries(b));
    },
  },
  'payments/settlement-reports': { 'Settlement Volume': grs('settlements', 2, 3), 'By Provider': grs('settlements', 1, 3) },
  'reports/analytics-dashboard': { 'Revenue Mix': () => group('SELECT s.service AS k, COALESCE(SUM(i.amount), 0) AS v FROM invoices i JOIN shipments s ON s.id = i.shipment_id WHERE i.deleted_at IS NULL GROUP BY s.service') },
  'reports/shipment-reports': {
    'Deliveries by Day': async () => { const b = await dayCounts('shipments', 'delivered_at', "status = 'Delivered'", 7); return series(b.labels, { name: 'Delivered', data: b.data }); },
    'Delay Reasons': grp('delayed', 4),
  },
  'reports/fleet-reports': { 'Utilisation by Type': () => group("SELECT type AS k, SUM(CASE WHEN status = 'On Trip' THEN 1 ELSE 0 END) AS v FROM vehicles WHERE deleted_at IS NULL GROUP BY type") },
  'monitoring/system-health': {
    'Server Load': async () => { const r = require('../utils/runtimeStats'); r.sample(); const d = r.series(30); return series(d.map((x) => x.label), { name: 'CPU %', data: d.map((x) => x.load) }, { name: 'Memory %', data: d.map((x) => x.mem) }); },
    'Requests / min': async () => { const d = require('../utils/runtimeStats').series(30); return series(d.map((x) => x.label), { name: 'Requests', data: d.map((x) => x.req) }); },
  },
};

// ───────────────────────── figures fed by the operational logs and safety events
const since = (h) => ago(h / 24);
const hoursOf = (h) => (h < 1 ? (Math.round(h * 60) < 1 ? '< 1 min' : Math.round(h * 60) + ' min') : D1(h) + ' h');
/** Average hours between a dataset row's creation and its last update, for rows whose status cell matches. */
const durH = (name, col, cond) => async () => {
  const recs = await H.db().DatasetRecord.findAll({ where: { dataset: name }, raw: true });
  const hit = recs.filter((r) => { let d = r.data; if (typeof d === 'string') d = JSON.parse(d); return test(Array.isArray(d) ? d[col] : Object.values(d || {})[col], cond); });
  return hit.length ? hoursOf(hit.reduce((a, r) => a + days(r.created_at, r.updated_at) * 24, 0) / hit.length) : '—';
};
const kmDriven = async () => {
  const r = await rows('fuel_logs', 'odometer_km IS NOT NULL', {}, 'vehicle_id, odometer_km', 'ORDER BY vehicle_id, odometer_km');
  let km = 0; const last = {};
  for (const x of r) { const p = last[x.vehicle_id]; if (p !== undefined && Number(x.odometer_km) > p) km += Number(x.odometer_km) - p; last[x.vehicle_id] = Number(x.odometer_km); }
  return km;
};
const vacancies = async () => {
  const r = await raw('SELECT d.id, d.headcount, (SELECT COUNT(*) FROM employees e WHERE e.department_id = d.id AND e.deleted_at IS NULL AND e.status IN (\'Active\', \'On Leave\')) AS staff FROM departments d WHERE d.deleted_at IS NULL AND d.status = \'Active\'');
  return r.reduce((a, x) => a + Math.max(0, Number(x.headcount) - Number(x.staff)), 0);
};
const msgCount = (channel, status) => count('message_log', `channel = :c AND status IN (${status}) AND created_at >= :d`, { c: channel, d: ago(30) });
const apiWhere = (extra) => `created_at >= :d${extra ? ' AND ' + extra : ''}`;

Object.assign(KPI['drivers/driver-safety'] || (KPI['drivers/driver-safety'] = {}), {
  'Avg. Safety Score': async () => { const s = await require('../services/Safety').scores(); return s.length ? D1(s.reduce((a, x) => a + x.score, 0) / s.length) : '—'; },
  'Drivers Below 70': async () => N((await require('../services/Safety').scores()).filter((x) => x.score < 70).length),
  'Incidents (30d)': async () => N(await count('safety_events', "event_type IN ('Accident', 'Near miss') AND occurred_on >= :d", { d: ago(30).slice(0, 10) })),
  'Harsh Events / 1000 km': async () => { const km = await kmDriven(); const e = await count('safety_events', "event_type IN ('Harsh braking', 'Speeding')"); return km > 0 ? D1((e / km) * 1000) : '—'; },
});
KPI['integrations/integration-overview'] = {
  ...(KPI['integrations/integration-overview'] || {}),
  'API Calls (24h)': async () => N(await count('api_requests', apiWhere(), { d: ago(1) })),
  'Error Rate': async () => { const t = await count('api_requests', apiWhere(), { d: ago(1) }); return P(await count('api_requests', apiWhere('status >= 500'), { d: ago(1) }), t); },
};
KPI['integrations/api-keys'] = {
  ...(KPI['integrations/api-keys'] || {}),
  'Calls (24h)': async () => N(await count('api_requests', apiWhere(), { d: ago(1) })),
  'Rate-limited': async () => N(await count('api_requests', apiWhere('status = 429'), { d: ago(1) })),
};
KPI['integrations/webhooks'] = {
  ...(KPI['integrations/webhooks'] || {}),
  'Delivered (24h)': async () => N(await count('webhook_deliveries', 'ok = :t AND created_at >= :d', { t: true, d: ago(1) })),
  Failed: async () => N(await count('webhook_deliveries', 'ok = :f AND created_at >= :d', { f: false, d: ago(1) })),
  'Avg. Latency': async () => { const a = await avg('webhook_deliveries', 'duration_ms', 'created_at >= :d', { d: ago(1) }); return a === null ? '—' : Math.round(a) + ' ms'; },
};
KPI['integrations/payment-integration'] = { ...(KPI['integrations/payment-integration'] || {}), Webhooks: async () => N(await count('webhook_deliveries', 'created_at >= :d', { d: ago(1) })) };
KPI['crm/channels'] = {
  'Emails Sent': async () => N(await msgCount('Email', "'Sent', 'Delivered'")),
  'SMS Sent': async () => N(await msgCount('SMS', "'Sent', 'Delivered'")),
  'Push Sent': async () => N(await msgCount('Push', "'Sent', 'Delivered'")),
  'Delivery Rate': async () => { const all = await count('message_log', "status IN ('Sent', 'Delivered', 'Failed') AND created_at >= :d", { d: ago(30) }); return P(await count('message_log', "status IN ('Sent', 'Delivered') AND created_at >= :d", { d: ago(30) }), all); },
};
KPI['monitoring/system-health'] = {
  ...(KPI['monitoring/system-health'] || {}),
  'Uptime (30d)': async () => {
    const [f] = await rows('system_heartbeats', '1=1', {}, 'MIN(beat_at) AS first_beat');
    if (!f || !f.first_beat) return '—';
    const from = Math.max(dayjs(f.first_beat).valueOf(), dayjs().subtract(30, 'day').valueOf());
    const expected = Math.max(1, Math.floor((Date.now() - from) / 60000));
    const beats = await count('system_heartbeats', 'beat_at >= :d', { d: dayjs(from).format('YYYY-MM-DD HH:mm:ss') });
    return P(Math.min(beats, expected), expected);
  },
};
Object.assign(KPI['international/sea-ports'] || (KPI['international/sea-ports'] = {}), {
  'Port Fees (30d)': async () => N(await sum('expenses', 'amount', "LOWER(category) LIKE '%port%' AND spent_on >= :d", { d: ago(30).slice(0, 10) })),
});
Object.assign(KPI['monitoring/backup-maintenance'] || (KPI['monitoring/backup-maintenance'] = {}), { 'Restore Test': async () => { const l = (await ds('backups')).filter((r) => test(r[1], 'has:restore')); const d = l.map((r) => date(r[3])).filter(Boolean); return d.length ? dayjs(Math.max(...d.map((x) => x.valueOf()))).format('YYYY-MM-DD') : '—'; } });
KPI['users/login-sessions'] = {
  ...(KPI['users/login-sessions'] || {}),
  'Failed Attempts': async () => N(await count('action_log', "event = 'login_failed' AND created_at >= :d", { d: ago(1) })),
  'Logins (24h)': async () => N(await count('action_log', "event = 'login' AND created_at >= :d", { d: ago(1) })),
};
KPI['users/system-users'] = { ...(KPI['users/system-users'] || {}), '2FA Enabled': async () => N(await count('users', 'is_active = :a', { a: true })) };   // e-mail 2FA is mandatory at sign-in
KPI['hr/hr-dashboard'] = { ...(KPI['hr/hr-dashboard'] || {}), 'Open Positions': async () => N(await vacancies()) };
KPI['hr/departments'] = { ...(KPI['hr/departments'] || {}), Vacancies: async () => N(await vacancies()) };
KPI['branches/branch-employees'] = { ...(KPI['branches/branch-employees'] || {}), Vacancies: async () => N(await vacancies()) };
KPI['customers/kyc-verification'] = { ...(KPI['customers/kyc-verification'] || {}), 'Avg. Review Time': durH('cust_kyc', 6, 'in:verified|approved|rejected') };
KPI['global-ops/exceptions'] = { ...(KPI['global-ops/exceptions'] || {}), 'Avg. Resolution': durH('exceptions', 5, 'in:resolved|closed') };
KPI['payments/refunds-disputes'] = { ...(KPI['payments/refunds-disputes'] || {}), 'Avg. Resolution': durH('refunds', 6, 'in:refunded|resolved|won|closed|lost') };
KPI['fleet/vehicle-analytics'] = {
  ...(KPI['fleet/vehicle-analytics'] || {}),
  'Avg. km / day': async () => {
    const r = await rows('fuel_logs', 'odometer_km IS NOT NULL', {}, 'vehicle_id, logged_on, odometer_km', 'ORDER BY vehicle_id, logged_on');
    const by = {}; r.forEach((x) => { (by[x.vehicle_id] = by[x.vehicle_id] || []).push(x); });
    let km = 0; let d = 0;
    for (const l of Object.values(by)) if (l.length > 1) { km += Number(l[l.length - 1].odometer_km) - Number(l[0].odometer_km); d += Math.max(1, days(l[0].logged_on, l[l.length - 1].logged_on)); }
    return d > 0 && km > 0 ? N(km / d) : '—';
  },
};

const onTimeWeekly = async () => {
  const b = await buckets('week', 8, async (a, z) => {
    const r = await rows('shipments', "status = 'Delivered' AND delivered_at >= :a AND delivered_at < :z AND eta IS NOT NULL", { a, z }, 'delivered_at, eta');
    return r.length ? Math.round((r.filter((x) => !dayjs(x.delivered_at).isAfter(dayjs(x.eta).endOf('day'))).length / r.length) * 1000) / 10 : 0;
  });
  return series(b.labels, { name: 'On-time %', data: b.data });
};
Object.assign(CHART['dashboard/driver-transporter-performance'] || (CHART['dashboard/driver-transporter-performance'] = {}), { 'On-time Performance Trend': onTimeWeekly });
CHART['transporters/transporter-performance'] = { ...(CHART['transporters/transporter-performance'] || {}), 'On-time Trend': onTimeWeekly };
CHART['drivers/driver-safety'] = {
  'Safety Events per Week': async () => { const b = await buckets('week', 8, (a, z) => count('safety_events', 'occurred_on >= :a AND occurred_on < :z', { a: a.slice(0, 10), z: z.slice(0, 10) })); return series(b.labels, { name: 'Events', data: b.data }); },
  'Incident Types': () => group('SELECT event_type AS k, COUNT(*) AS v FROM safety_events WHERE deleted_at IS NULL GROUP BY event_type'),
};
CHART['fleet/vehicle-analytics'] = {
  ...(CHART['fleet/vehicle-analytics'] || {}),
  'Revenue by Type': () => group("SELECT v.type AS k, COALESCE(SUM(s.value), 0) AS v FROM dispatches d JOIN vehicles v ON v.id = d.vehicle_id JOIN shipments s ON s.id = d.shipment_id WHERE s.status = 'Delivered' GROUP BY v.type"),
};
CHART['reports/revenue-reports'] = {
  'Revenue vs Profit': async () => {
    const rev = await buckets('month', 8, (a, z) => invoiced('issued_on >= :a AND issued_on < :z', { a: a.slice(0, 10), z: z.slice(0, 10) }));
    const cost = await buckets('month', 8, async (a, z) => (await agg('transporter_payouts', 'COALESCE(SUM(gross - commission), 0)', 'created_at >= :a AND created_at < :z', { a, z })) + (await agg('driver_payouts', 'COALESCE(SUM(allowance + bonus), 0)', 'created_at >= :a AND created_at < :z', { a, z })));
    return series(rev.labels, { name: 'Revenue', data: rev.data }, { name: 'Gross profit', data: rev.data.map((v, i) => v - cost.data[i]) });
  },
};
CHART['international/sea-ports'] = {
  'Containers by Port': async () => items((await ds('ports')).map((r) => [String(r[0] ?? '').trim() || 'Unspecified', Number(r[6]) || 0]).filter((x) => x[1] > 0)),
};
CHART['crm/channels'] = {
  Engagement: async () => {
    const mk = (ch) => buckets('week', 8, (a, z) => count('message_log', 'channel = :c AND created_at >= :a AND created_at < :z', { c: ch, a, z }));
    const e = await mk('Email'); const s = await mk('SMS'); const p = await mk('Push');
    return series(e.labels, { name: 'Email', data: e.data }, { name: 'SMS', data: s.data }, { name: 'Push', data: p.data });
  },
};

// ───────────────────────── figures fed by the newly captured fields
const stockLevels = async () => {
  const r = await raw(`SELECT i.id, i.reorder_level AS rl, i.unit_cost AS uc,
    COALESCE((SELECT SUM(CASE WHEN m.type = 'in' THEN m.quantity ELSE -m.quantity END) FROM stock_movements m WHERE m.inventory_item_id = i.id AND m.status = 'Completed'), 0) AS onhand
    FROM inventory_items i WHERE i.deleted_at IS NULL`);
  return r.map((x) => ({ on: Number(x.onhand), rl: Number(x.rl), uc: Number(x.uc) }));
};
const monthSpendOverBudget = async () => {
  const from = dayjs().startOf('month').format('YYYY-MM-DD');
  let over = 0;
  for (const b of await rows('expense_budgets')) {
    const spent = await sum('expenses', 'amount', "category = :c AND spent_on >= :d AND status IN ('Approved', 'Paid')", { c: b.category, d: from });
    if (spent > Number(b.monthly_budget)) over++;
  }
  return over;
};
const ebitda = async () => (await invoiced('1=1')) - (await costOfService()) - (await sum('expenses', 'amount', "status = 'Paid'"));
KPI['warehouse/inventory'] = {
  ...(KPI['warehouse/inventory'] || {}),
  'Low Stock': async () => N((await stockLevels()).filter((x) => x.rl > 0 && x.on <= x.rl).length),
  'Stock Value': async () => N((await stockLevels()).reduce((a, x) => a + Math.max(0, x.on) * x.uc, 0)),
};
KPI['bookings/domestic-freight'] = { ...(KPI['bookings/domestic-freight'] || {}), FTL: async () => N(await count('bookings', "load_type = 'FTL'")), LTL: async () => N(await count('bookings', "load_type = 'LTL'")) };
KPI['bookings/special-cargo'] = {
  ...(KPI['bookings/special-cargo'] || {}),
  'Special Requests': async () => N(await count('bookings', "handling IS NOT NULL AND handling <> 'None'")),
  'Permits Required': async () => N(await count('bookings', "handling LIKE '%Permit%'")),
  'Escort Needed': async () => N(await count('bookings', "handling LIKE '%Escort%'")),
};
KPI['bookings/booking-modification'] = {
  ...(KPI['bookings/booking-modification'] || {}),
  'Modification Requests': async () => N(await count('booking_changes', "change_type = 'Modification'")),
  'Cancellations (30d)': async () => N(await count('booking_changes', "change_type = 'Cancellation' AND status IN ('Approved', 'Refunded') AND updated_at >= :d", { d: ago(30) })),
  'Refunds Pending': async () => N(await sum('booking_changes', 'refund', "status = 'Approved'")),
  'Fee Recovered': async () => N(await sum('booking_changes', 'fee', "status IN ('Approved', 'Refunded')")),
};
KPI['crm/offers'] = { ...(KPI['crm/offers'] || {}), 'Redemptions (30d)': async () => N(await count('bookings', 'offer_code IS NOT NULL AND created_at >= :d', { d: ago(30) })) };
KPI['finance/expenses'] = { ...(KPI['finance/expenses'] || {}), 'Over Budget': async () => ((await count('expense_budgets')) ? N(await monthSpendOverBudget()) + ' categories' : '—') };
KPI['finance/transporter-payments'] = { ...(KPI['finance/transporter-payments'] || {}), Disputed: async () => N(await agg('transporter_payouts', 'COALESCE(SUM(gross - commission), 0)', "status = 'Disputed'")) };
KPI['finance/profitability'] = {
  ...(KPI['finance/profitability'] || {}),
  'Net Profit': async () => { if (!(await count('finance_adjustments')) || (await invoiced('1=1')) <= 0) return '—'; return N((await ebitda()) - (await sum('finance_adjustments', 'amount'))); },
};
KPI['international/sea-ports'] = {
  ...(KPI['international/sea-ports'] || {}),
  'Containers (30d)': async () => N(await sum('shipments', 'containers', "service = 'Sea Freight' AND created_at >= :d", { d: ago(30) })),
};
CHART['international/sea-ports'] = { 'Containers by Port': () => group("SELECT destination AS k, COALESCE(SUM(containers), 0) AS v FROM shipments WHERE deleted_at IS NULL AND service = 'Sea Freight' GROUP BY destination") };

KPI['crm/campaigns'] = {
  ...(KPI['crm/campaigns'] || {}),
  'Avg. Open Rate': async () => P(await count('campaign_recipients', 'clicked_at IS NOT NULL'), await count('campaign_recipients', 'sent_at IS NOT NULL')),
  Conversions: async () => N((await raw('SELECT COUNT(DISTINCT cr.id) AS v FROM campaign_recipients cr WHERE cr.clicked_at IS NOT NULL AND EXISTS (SELECT 1 FROM bookings b WHERE b.customer_id = cr.customer_id AND b.deleted_at IS NULL AND b.created_at >= cr.clicked_at)'))[0].v),
};
CHART['integrations/maps-gps'] = {
  'Requests (24h)': async () => { const b = await buckets('hour', 24, (a, z) => count('maps_requests', 'created_at >= :a AND created_at < :z', { a, z })); return series(b.labels, { name: 'Requests', data: b.data }); },
};

module.exports = { KPI, CHART };
