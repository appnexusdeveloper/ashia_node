'use strict';
/** Support dashboard (all figures computed from the tables), SLA report, drill-downs, CSV / PDF export, lookups, reference data and SLA / escalation configuration. */
const K = require('./kit');
const T = require('./tickets');
const C = require('./cases');
const { q, one, err, s, D, can, need, inList, pick } = K;

const TJOIN = 'FROM tickets t LEFT JOIN customers c ON c.id = t.customer_id LEFT JOIN transporters tr ON tr.id = t.transporter_id LEFT JOIN drivers d ON d.id = t.driver_id LEFT JOIN shipments sh ON sh.id = t.shipment_id LEFT JOIN bookings bk ON bk.id = t.booking_id LEFT JOIN branches br ON br.id = t.branch_id LEFT JOIN users u ON u.id = t.assignee_id';
const mins = (a, b) => { const x = D(a); const y = D(b); return x && y ? (y.getTime() - x.getTime()) / 60000 : null; };
const avg = (arr) => { const v = arr.filter((n) => n !== null && Number.isFinite(n) && n >= 0); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
const r1 = (n) => (n === null ? null : Math.round(n * 10) / 10);
const tally = (rows, f, order) => { const m = new Map(); for (const r of rows) { const k = f(r) || 'Unspecified'; m.set(k, (m.get(k) || 0) + 1); } const a = [...m].map(([label, value]) => ({ label, value })); if (order) a.sort((x, y) => order.indexOf(x.label) - order.indexOf(y.label)); else a.sort((x, y) => y.value - x.value); return a; };
const ACT = new Set(T.ACTIVE);
const normQs = (qs) => { const o = { ...qs }; if (o.agent_id && !o.assignee_id) o.assignee_id = o.agent_id; if (o.ticket_type && !o.party_type) o.party_type = o.ticket_type; return o; };

async function dashboard(qs0, u) {
  need(u, 'dashboard'); const qs = normQs(qs0); const { sql, r } = T.where(qs, u, null); const now = new Date();
  const rows = await q(`SELECT t.id, t.number, t.party_type, t.status, t.priority, t.category, t.channel, t.branch_id, t.assignee_id, t.created_at, t.first_response_at, t.resolved_at, t.due_at, t.sla_state, t.escalation_level, t.csat, t.assignee_id, br.name branch_name, u.name agent_name ${TJOIN} WHERE ${sql} LIMIT 50000`, r);
  const active = (x) => ACT.has(x.status); const cnt = (f) => rows.filter(f).length;
  const finished = rows.filter((x) => x.resolved_at); const overdueActive = rows.filter((x) => active(x) && D(x.due_at) && D(x.due_at).getTime() < now.getTime());
  const met = finished.filter((x) => D(x.due_at) && D(x.resolved_at).getTime() <= D(x.due_at).getTime()).length; const denom = finished.length + overdueActive.length;
  const csat = avg(rows.map((x) => (x.csat == null ? null : Number(x.csat))));
  const cw = ['cp.deleted_at IS NULL']; const clw = ['cl.deleted_at IS NULL']; const rw = ['1=1']; const cr = {}; const sc = K.scopeSql(u, 'cp', ['owner_id', 'created_by']); const sc2 = K.scopeSql(u, 'cl', ['investigator_id', 'created_by']); Object.assign(cr, sc.r, sc2.r);
  if (qs.branch_id) { cw.push('cp.branch_id = :b'); clw.push('cl.branch_id = :b'); cr.b = qs.branch_id; } if (qs.customer_id) { cw.push('cp.customer_id = :cu'); clw.push('cl.customer_id = :cu'); rw.push('r.customer_id = :cu'); cr.cu = qs.customer_id; }
  if (qs.from) { cr.from = new Date(qs.from + 'T00:00:00Z'); cw.push('cp.created_at >= :from'); clw.push('cl.created_at >= :from'); rw.push('r.created_at >= :from'); } if (qs.to) { cr.to = new Date(new Date(qs.to + 'T00:00:00Z').getTime() + 86400000); cw.push('cp.created_at < :to'); clw.push('cl.created_at < :to'); rw.push('r.created_at < :to'); }
  const n = async (sqlx) => Number((await one(sqlx, cr)).n); const oc = inList(C.CACTIVE); const ol = inList(C.CLACTIVE.concat(['Pending', 'Under Review']));
  const complaints = await n(`SELECT COUNT(*) n FROM complaints cp WHERE ${cw.join(' AND ')}${sc.sql}`);
  const openDamage = await n(`SELECT COUNT(*) n FROM claims cl WHERE ${clw.join(' AND ')}${sc2.sql} AND cl.status IN (${ol}) AND cl.type LIKE '%amage%'`);
  const openLoss = await n(`SELECT COUNT(*) n FROM claims cl WHERE ${clw.join(' AND ')}${sc2.sql} AND cl.status IN (${ol}) AND (cl.type LIKE '%oss%' OR cl.type LIKE 'Missing%' OR cl.type = 'Theft')`);
  const pendRefund = await n(`SELECT COUNT(*) n FROM support_refund_requests r WHERE ${rw.join(' AND ')} AND r.status = 'Pending Approval' AND r.kind = 'Refund'`); const pendComp = await n(`SELECT COUNT(*) n FROM support_refund_requests r WHERE ${rw.join(' AND ')} AND r.status = 'Pending Approval' AND r.kind = 'Compensation'`);
  const openComplaints = await n(`SELECT COUNT(*) n FROM complaints cp WHERE ${cw.join(' AND ')}${sc.sql} AND cp.status IN (${oc})`);
  const tk = (label, key, value, extra = {}) => ({ key, label, value, drill: { type: 'tickets', params: extra.params || {} }, ...extra, params: undefined });
  const kpis = [
    tk('Total Support Tickets', 'total', rows.length), tk('New Tickets', 'new', cnt((x) => x.status === 'New' || (x.status === 'Open' && !x.assignee_id && !x.first_response_at)), { params: { status_group: 'new' } }),
    tk('Open Tickets', 'open', cnt((x) => x.status === 'Open'), { params: { status: 'Open' } }), tk('Assigned Tickets', 'assigned', cnt((x) => x.status === 'Assigned'), { params: { status: 'Assigned' } }), tk('In Progress Tickets', 'in_progress', cnt((x) => x.status === 'In Progress'), { params: { status: 'In Progress' } }),
    tk('Pending Customer Response', 'pending_customer', cnt((x) => x.status === 'Pending Customer Response'), { params: { status: 'Pending Customer Response' } }), tk('Pending Internal Response', 'pending_internal', cnt((x) => x.status === 'Pending Internal Response'), { params: { status: 'Pending Internal Response' } }),
    tk('Resolved Tickets', 'resolved', cnt((x) => x.status === 'Resolved'), { params: { status: 'Resolved' } }), tk('Closed Tickets', 'closed', cnt((x) => x.status === 'Closed'), { params: { status: 'Closed' } }), tk('Overdue Tickets', 'overdue', overdueActive.length, { params: { overdue: '1' }, tone: 'pink' }),
    tk('Escalated Tickets', 'escalated', cnt((x) => active(x) && Number(x.escalation_level) > 1), { params: { escalated: '1', status_group: 'active' }, tone: 'pink' }),
    { key: 'avg_first_response', label: 'Avg. First Response', value: r1(avg(rows.map((x) => mins(x.created_at, x.first_response_at)))), unit: 'min', drill: { type: 'sla' } }, { key: 'avg_resolution', label: 'Avg. Resolution Time', value: r1(avg(finished.map((x) => mins(x.created_at, x.resolved_at))) / 60 || null), unit: 'h', drill: { type: 'sla' } },
    { key: 'sla_compliance', label: 'SLA Compliance Rate', value: denom ? r1(met * 100 / denom) : null, unit: '%', drill: { type: 'sla' } }, { key: 'csat', label: 'Customer Satisfaction', value: r1(csat), unit: '/ 5', drill: { type: 'tickets', params: { status_group: '' } } },
    { key: 'complaints', label: 'Total Shipment Complaints', value: complaints, link: '/admin/support/complaints' }, { key: 'open_complaints', label: 'Open Complaints', value: openComplaints, link: '/admin/support/complaints?status_group=open' },
    { key: 'open_damage', label: 'Open Damage Claims', value: openDamage, link: '/admin/support/claims?klass=Damage&status_group=open' }, { key: 'open_loss', label: 'Open Loss Claims', value: openLoss, link: '/admin/support/claims?klass=Loss&status_group=open' },
    { key: 'pending_refunds', label: 'Pending Refund Approvals', value: pendRefund, link: '/admin/support/refund-compensation?status=Pending%20Approval&kind=Refund' }, { key: 'pending_compensation', label: 'Pending Compensation Approvals', value: pendComp, link: '/admin/support/refund-compensation?status=Pending%20Approval&kind=Compensation' },
  ];
  // charts
  const day = (d) => D(d).toISOString().slice(0, 10); const end = qs.to ? new Date(qs.to + 'T00:00:00Z') : new Date(); const days = []; for (let i = 29; i >= 0; i--) days.push(new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate() - i)).toISOString().slice(0, 10));
  const created = {}; const resolved = {}; for (const x of rows) { const c = day(x.created_at); created[c] = (created[c] || 0) + 1; if (x.resolved_at) { const rr = day(x.resolved_at); resolved[rr] = (resolved[rr] || 0) + 1; } }
  const months = []; for (let i = 11; i >= 0; i--) months.push(new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - i, 1)).toISOString().slice(0, 7)); const mc = {}; const mr = {}; for (const x of rows) { const c = day(x.created_at).slice(0, 7); mc[c] = (mc[c] || 0) + 1; if (x.resolved_at) { const rr = day(x.resolved_at).slice(0, 7); mr[rr] = (mr[rr] || 0) + 1; } }
  const buckets = [['< 1 h', 60], ['1–4 h', 240], ['4–24 h', 1440], ['1–3 days', 4320], ['> 3 days', Infinity]]; const rt = buckets.map(([label, lim], i) => ({ label, value: finished.filter((x) => { const m = mins(x.created_at, x.resolved_at); return m !== null && m >= (i ? buckets[i - 1][1] : 0) && m < lim; }).length }));
  const breachBy = (f) => { const m = new Map(); for (const x of rows) { const k = f(x) || 'Unspecified'; const e = m.get(k) || { label: k, total: 0, breached: 0 }; e.total++; if (x.sla_state === 'breached') e.breached++; m.set(k, e); } return [...m.values()].sort((a, b) => b.breached - a.breached); };
  const cl = await q(`SELECT cl.type label, COUNT(*) count, COALESCE(SUM(cl.claimed),0) requested, COALESCE(SUM(cl.approved_amount),0) approved FROM claims cl WHERE ${clw.join(' AND ')}${sc2.sql} GROUP BY cl.type ORDER BY count DESC`, cr);
  const clst = await q(`SELECT cl.status label, COUNT(*) value FROM claims cl WHERE ${clw.join(' AND ')}${sc2.sql} GROUP BY cl.status ORDER BY value DESC`, cr);
  const rf = await q(`SELECT r.type label, COUNT(*) count, COALESCE(SUM(r.requested_amount),0) requested, COALESCE(SUM(r.approved_amount),0) approved, COALESCE(SUM(CASE WHEN r.status = 'Paid' THEN r.approved_amount ELSE 0 END),0) paid FROM support_refund_requests r WHERE ${rw.join(' AND ')} GROUP BY r.type ORDER BY count DESC`, cr);
  const num = (a) => a.map((x) => ({ ...x, count: Number(x.count), requested: Number(x.requested), approved: Number(x.approved), paid: x.paid === undefined ? undefined : Number(x.paid), value: x.value === undefined ? undefined : Number(x.value) }));
  const charts = {
    by_category: tally(rows, (x) => x.category), by_priority: tally(rows, (x) => x.priority, T.PRIORITIES), by_status: tally(rows, (x) => x.status, T.STATUSES), by_source: tally(rows, (x) => x.channel), by_branch: tally(rows, (x) => x.branch_name || 'No branch'), by_agent: tally(rows, (x) => x.agent_name || 'Unassigned'),
    by_party: tally(rows, (x) => ({ customer: 'Customer', transporter: 'Transporter', driver: 'Driver' }[x.party_type])), daily: days.map((d) => ({ label: d, created: created[d] || 0, resolved: resolved[d] || 0 })), monthly: months.map((m) => ({ label: m, created: mc[m] || 0, resolved: mr[m] || 0 })),
    sla_breach: { by_category: breachBy((x) => x.category), by_priority: breachBy((x) => x.priority) }, resolution_time: rt, claims: { by_type: num(cl), by_status: num(clst) }, refunds: { by_type: num(rf) },
  };
  return { generated_at: now, filters: qs, kpis, charts, truncated: rows.length >= 50000 };
}

/** Rows behind a KPI. `params` are the ticket filters the KPI uses. */
const dashTickets = (qs, u) => { need(u, 'dashboard'); return T.list(null, { ...normQs(qs), per_page: qs.per_page || 15 }, u); };

async function slaReport(qs0, u) {
  need(u, 'dashboard'); const qs = normQs(qs0); const { sql, r } = T.where(qs, u, null); const now = Date.now();
  const rows = await q(`SELECT t.category, t.priority, t.party_type, t.status, t.created_at, t.first_response_at, t.first_response_due_at, t.resolved_at, t.due_at, t.sla_state, t.escalation_level ${TJOIN} WHERE ${sql} LIMIT 50000`, r);
  const grp = (f) => { const m = new Map(); for (const x of rows) { const k = f(x) || 'Unspecified'; if (!m.has(k)) m.set(k, []); m.get(k).push(x); } return [...m].map(([label, xs]) => {
    const fin = xs.filter((x) => x.resolved_at); const metRes = fin.filter((x) => D(x.due_at) && D(x.resolved_at).getTime() <= D(x.due_at).getTime()).length; const od = xs.filter((x) => ACT.has(x.status) && D(x.due_at) && D(x.due_at).getTime() < now).length; const fr = xs.filter((x) => x.first_response_at); const frMet = fr.filter((x) => !D(x.first_response_due_at) || D(x.first_response_at).getTime() <= D(x.first_response_due_at).getTime()).length;
    return { label, total: xs.length, resolved: fin.length, breached: xs.filter((x) => x.sla_state === 'breached').length, overdue: od, escalated: xs.filter((x) => Number(x.escalation_level) > 1).length, avg_first_response_min: r1(avg(xs.map((x) => mins(x.created_at, x.first_response_at)))), avg_resolution_h: r1(avg(fin.map((x) => mins(x.created_at, x.resolved_at))) / 60 || null),
      first_response_compliance: fr.length ? r1(frMet * 100 / fr.length) : null, resolution_compliance: fin.length + od ? r1(metRes * 100 / (fin.length + od)) : null }; }).sort((a, b) => b.total - a.total); };
  const e = await q('SELECT status, level, sla_breached FROM support_escalations'); const total = rows.length;
  return { total, by_category: grp((x) => x.category), by_priority: grp((x) => x.priority), by_party: grp((x) => x.party_type), escalations: { total: e.length, open: e.filter((x) => ['Open', 'In Progress', 'Reopened'].includes(x.status)).length, breached: e.filter((x) => Number(x.sla_breached)).length, by_level: [2, 3, 4].map((l) => ({ level: l, count: e.filter((x) => Number(x.level) === l).length })) } };
}

/* ── export ── */
const SPEC = {
  customer_tickets: { title: 'Customer Support Tickets', run: (qs, u) => T.list('customer', { ...qs, per_page: 5000 }, u), cols: [['Ticket', 'number'], ['Subject', 'subject'], ['Customer', 'customer_name'], ['Category', 'category'], ['Priority', 'priority'], ['Status', 'status'], ['Agent', 'assignee_name'], ['Branch', 'branch_name'], ['Shipment', 'shipment_number'], ['Due', 'due_at'], ['SLA', 'sla_state'], ['Created', 'created_at']] },
  transporter_tickets: { title: 'Transporter Support Tickets', run: (qs, u) => T.list('transporter', { ...qs, per_page: 5000 }, u), cols: [['Ticket', 'number'], ['Subject', 'subject'], ['Transporter', 'transporter_name'], ['Category', 'category'], ['Priority', 'priority'], ['Status', 'status'], ['Agent', 'assignee_name'], ['Shipment', 'shipment_number'], ['Due', 'due_at'], ['SLA', 'sla_state'], ['Created', 'created_at']] },
  driver_tickets: { title: 'Driver Support Tickets', run: (qs, u) => T.list('driver', { ...qs, per_page: 5000 }, u), cols: [['Ticket', 'number'], ['Subject', 'subject'], ['Driver', 'driver_name'], ['Category', 'category'], ['Priority', 'priority'], ['Status', 'status'], ['Emergency', 'is_emergency'], ['Agent', 'assignee_name'], ['Vehicle', 'vehicle_plate'], ['Due', 'due_at'], ['SLA', 'sla_state'], ['Created', 'created_at']] },
  complaints: { title: 'Shipment Complaints', run: (qs, u) => C.complaints.list({ ...qs, per_page: 5000 }, u), cols: [['Complaint', 'number'], ['Customer', 'customer_name'], ['Shipment', 'shipment_number'], ['Category', 'category'], ['Priority', 'priority'], ['Status', 'status'], ['Investigator', 'owner_name'], ['Root cause', 'root_cause'], ['Raised', 'raised_on'], ['Resolved', 'resolved_at']] },
  claims: { title: 'Damage & Loss Claims', run: (qs, u) => C.claims.list({ ...qs, per_page: 5000 }, u), cols: [['Claim', 'number'], ['Customer', 'customer_name'], ['Shipment', 'shipment_number'], ['Type', 'type'], ['Status', 'status'], ['Requested', 'claimed'], ['Assessed', 'assessed'], ['Approved', 'approved_amount'], ['Currency', 'currency'], ['Investigator', 'investigator_name'], ['Settlement', 'settlement_status'], ['Created', 'created_at']] },
  refund_compensation: { title: 'Refund & Compensation Requests', run: (qs, u) => C.refunds.list({ ...qs, per_page: 5000 }, u), cols: [['Request', 'number'], ['Kind', 'kind'], ['Type', 'type'], ['Customer', 'customer_name'], ['Claim', 'claim_number'], ['Invoice', 'invoice_number'], ['Requested', 'requested_amount'], ['Approved', 'approved_amount'], ['Currency', 'currency'], ['Status', 'status'], ['Payment', 'payment_status'], ['Settlement ref', 'settlement_ref'], ['Created', 'created_at']] },
  escalations: { title: 'Escalations', run: (qs, u) => C.escalations.list({ ...qs, per_page: 5000 }, u), cols: [['Escalation', 'number'], ['Ticket', 'ticket_number'], ['Complaint', 'complaint_number'], ['Claim', 'claim_number'], ['Level', 'level'], ['Status', 'status'], ['Priority', 'priority'], ['Owner', 'to_name'], ['Reason', 'reason'], ['Due', 'due_at'], ['Resolution target', 'resolution_target_at'], ['Breached', 'sla_breached'], ['Created', 'created_at']] },
};
const cell = (v) => { if (v === null || v === undefined) return ''; const t = v instanceof Date ? v.toISOString() : String(v); return /^[=+\-@]/.test(t) ? `'${t}` : t; };   // spreadsheet formula injection guard
const csv = (rows) => '﻿' + rows.map((r) => r.map((c) => `"${cell(c).replace(/"/g, '""')}"`).join(',')).join('\r\n');
async function exportData(kind, qs, u, format) {
  need(u, 'export'); const sp = SPEC[kind]; if (!sp) throw err(404, 'Unknown export.'); const r = await sp.run(qs, u); const head = sp.cols.map((c) => c[0]); const body = r.items.map((x) => sp.cols.map((c) => x[c[1]]));
  if (format === 'pdf') return { type: 'application/pdf', ext: 'pdf', body: require('../../support/SimplePdf').render(sp.title, [`Generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} - ${r.items.length} record(s)`, '', ...body.slice(0, 400).map((row) => row.slice(0, 7).map(cell).join('  |  '))]) };
  return { type: 'text/csv; charset=utf-8', ext: 'csv', body: csv([head, ...body]) };
}
async function dashboardCsv(qs, u) { const d = await dashboard(qs, u); return csv([['KPI', 'Value', 'Unit'], ...d.kpis.map((k) => [k.label, k.value, k.unit || '']), [], ['Category', 'Tickets'], ...d.charts.by_category.map((x) => [x.label, x.value]), [], ['Priority', 'Tickets'], ...d.charts.by_priority.map((x) => [x.label, x.value]), [], ['Status', 'Tickets'], ...d.charts.by_status.map((x) => [x.label, x.value])]); }

/* ── lookups + reference ── */
async function lookup(type, qs, u) {
  need(u, 'view'); const like = `%${String(qs.q || '').toLowerCase().trim()}%`; const lim = ' ORDER BY id DESC LIMIT 20'; const cust = parseInt(qs.customer_id, 10) || 0;
  switch (type) {
    case 'customers': return (await q(`SELECT id, code, name, customer_type, email, phone, country, state, city, branch_id FROM customers WHERE deleted_at IS NULL AND (LOWER(name) LIKE :l OR LOWER(COALESCE(code,'')) LIKE :l OR LOWER(COALESCE(email,'')) LIKE :l OR COALESCE(phone,'') LIKE :l)${lim}`, { l: like })).map((x) => ({ ...x, label: `${x.code ? x.code + ' – ' : ''}${x.name}` }));
    case 'transporters': return (await q(`SELECT id, code, name, company_name, contact_person, email, phone, branch_id FROM transporters WHERE deleted_at IS NULL AND (LOWER(name) LIKE :l OR LOWER(COALESCE(code,'')) LIKE :l)${lim}`, { l: like })).map((x) => ({ ...x, label: `${x.code ? x.code + ' – ' : ''}${x.company_name || x.name}` }));
    case 'drivers': return (await q(`SELECT id, code, name, phone, transporter_id, branch_id FROM drivers WHERE deleted_at IS NULL AND (LOWER(name) LIKE :l OR LOWER(COALESCE(code,'')) LIKE :l OR COALESCE(phone,'') LIKE :l)${lim}`, { l: like })).map((x) => ({ ...x, label: `${x.code ? x.code + ' – ' : ''}${x.name}` }));
    case 'vehicles': return (await q(`SELECT id, plate, type, transporter_id FROM vehicles WHERE deleted_at IS NULL AND LOWER(plate) LIKE :l${lim}`, { l: like })).map((x) => ({ ...x, label: `${x.plate}${x.type ? ' – ' + x.type : ''}` }));
    case 'shipments': return (await q(`SELECT s.id, s.number, s.customer_id, s.booking_id, s.status, s.origin, s.destination, s.value, s.transporter_id, s.driver_id FROM shipments s WHERE s.deleted_at IS NULL AND LOWER(s.number) LIKE :l${cust ? ' AND s.customer_id = :c' : ''} ORDER BY s.id DESC LIMIT 20`, { l: like, c: cust })).map((x) => ({ ...x, label: `${x.number} – ${x.origin || ''} → ${x.destination || ''} (${x.status})` }));
    case 'bookings': return (await q(`SELECT id, number, customer_id, status FROM bookings WHERE deleted_at IS NULL AND LOWER(number) LIKE :l${cust ? ' AND customer_id = :c' : ''}${lim}`, { l: like, c: cust })).map((x) => ({ ...x, label: `${x.number} (${x.status})` }));
    case 'invoices': return (await q(`SELECT id, number, customer_id, amount, paid, currency FROM invoices WHERE deleted_at IS NULL AND LOWER(number) LIKE :l${cust ? ' AND customer_id = :c' : ''}${lim}`, { l: like, c: cust })).map((x) => ({ ...x, label: `${x.number} – paid ${x.paid} of ${x.amount} ${x.currency || ''}` }));
    case 'claims': return (await q(`SELECT id, number, customer_id, status, type, shipment_id FROM claims WHERE deleted_at IS NULL AND LOWER(number) LIKE :l${cust ? ' AND customer_id = :c' : ''}${lim}`, { l: like, c: cust })).map((x) => ({ ...x, status: C.norm(x.status), label: `${x.number} – ${x.type} (${C.norm(x.status)})` }));
    case 'complaints': return (await q(`SELECT id, number, customer_id, status, category FROM complaints WHERE deleted_at IS NULL AND LOWER(number) LIKE :l${cust ? ' AND customer_id = :c' : ''}${lim}`, { l: like, c: cust })).map((x) => ({ ...x, label: `${x.number} – ${x.category} (${x.status})` }));
    case 'tickets': return (await q(`SELECT id, number, subject, status, party_type FROM tickets WHERE deleted_at IS NULL AND (LOWER(number) LIKE :l OR LOWER(subject) LIKE :l)${cust ? ' AND customer_id = :c' : ''}${lim}`, { l: like, c: cust })).map((x) => ({ ...x, label: `${x.number} – ${x.subject}` }));
    default: throw err(404, 'Unknown lookup.');
  }
}
async function reference(u) {
  need(u, 'view'); const cfg = await K.settings(true);
  return { categories: T.CATS, ticket_statuses: T.STATUSES, priorities: T.PRIORITIES, sources: T.SOURCES, contact_methods: T.CONTACT, departments: T.DEPARTMENTS, complaint_categories: C.complaints.CCAT, complaint_statuses: C.complaints.CSTATUS, claim_types: C.claims.TYPES, claim_statuses: C.claims.STATUSES,
    refund_types: C.refunds.TYPES, refund_statuses: C.refunds.STATUSES, payment_methods: C.refunds.METHODS, escalation_statuses: C.escalations.STATUSES, escalation_levels: cfg.levels, refund_levels: cfg.refundLevels, kinds: ['Refund', 'Compensation'],
    agents: await q(`SELECT id, name, role, branch_id FROM users WHERE is_active = :a AND role IN (${inList(Object.keys(K.ROLE))}) ORDER BY name`, { a: true }), branches: await q("SELECT id, name FROM branches WHERE deleted_at IS NULL ORDER BY name"),
    sla_policies: await q('SELECT * FROM support_sla_policies ORDER BY priority, id'), settings: { business_days: cfg.days, business_start: cfg.raw.business_start, business_end: cfg.raw.business_end, utc_offset_hours: cfg.off, holidays: cfg.holidays, warn_at_percent: Math.round(cfg.warn * 100) }, permissions: K.perms(u), role: K.roleOf(u) };
}

/* ── configuration (SLA policies, business calendar, escalation levels) ── */
async function slaPolicySave(id, b, u) {
  need(u, 'settings'); const o = {};
  const f = (k, label) => { const v = parseInt(b[k], 10); if (!(v > 0 && v <= 525600)) throw err(422, `${label} must be a whole number of minutes between 1 and 525600.`, { [k]: 'Invalid.' }); return v; };
  o.name = s(b.name); if (!o.name) throw err(422, 'The policy name is required.', { name: 'Required.' }); o.priority = pick(b.priority, 'Priority', T.PRIORITIES); o.party_type = s(b.party_type) ? pick(b.party_type, 'Party type', ['customer', 'transporter', 'driver']) : null;
  o.category = s(b.category) ? String(s(b.category)).slice(0, 60) : null; o.branch_id = parseInt(b.branch_id, 10) || null; o.first_response_minutes = f('first_response_minutes', 'First response SLA'); o.resolution_minutes = f('resolution_minutes', 'Resolution SLA');
  if (o.first_response_minutes > o.resolution_minutes) throw err(422, 'The first-response target cannot be longer than the resolution target.', { first_response_minutes: 'Too long.' });
  o.business_hours = b.business_hours === undefined ? true : !!(b.business_hours === true || b.business_hours === 'true' || b.business_hours === 1); o.auto_escalate = b.auto_escalate === undefined ? true : !!(b.auto_escalate === true || b.auto_escalate === 'true' || b.auto_escalate === 1); o.active = b.active === undefined ? true : !!(b.active === true || b.active === 'true' || b.active === 1);
  if (id) { if (!(await one('SELECT id FROM support_sla_policies WHERE id = :i', { i: id }))) throw err(404, 'Policy not found.'); await K.upd('support_sla_policies', id, o); } else id = await K.ins('support_sla_policies', o);
  await K.log('settings', id, id ? 'sla_policy_saved' : 'sla_policy_created', { actor: K.A(u), detail: `${o.name} (${o.priority}): ${o.first_response_minutes}/${o.resolution_minutes} min`, sensitive: true }); return one('SELECT * FROM support_sla_policies WHERE id = :i', { i: id });
}
async function settingsSave(b, u) {
  need(u, 'settings'); const set = {}; const hm = (v) => /^([01]?\d|2[0-3]):[0-5]\d$/.test(String(v || ''));
  if (b.business_days !== undefined) { const d = [].concat(b.business_days).map(Number); if (!d.length || d.some((x) => !(x >= 0 && x <= 6))) throw err(422, 'Business days must be numbers 0 (Sunday) to 6.', { business_days: 'Invalid.' }); set.business_days = d.join(','); }
  if (b.business_start !== undefined) { if (!hm(b.business_start)) throw err(422, 'Use HH:MM for the opening time.', { business_start: 'Invalid.' }); set.business_start = b.business_start; } if (b.business_end !== undefined) { if (!hm(b.business_end)) throw err(422, 'Use HH:MM for the closing time.', { business_end: 'Invalid.' }); set.business_end = b.business_end; }
  const st = set.business_start || (await K.settings()).raw.business_start; const en = set.business_end || (await K.settings()).raw.business_end; if (st >= en && (set.business_start || set.business_end)) { if (String(st).padStart(5, '0') >= String(en).padStart(5, '0')) throw err(422, 'Closing time must be after opening time.', { business_end: 'Invalid.' }); }
  if (b.utc_offset_hours !== undefined) { const v = Number(b.utc_offset_hours); if (!(v >= -12 && v <= 14)) throw err(422, 'The UTC offset must be between -12 and 14.', { utc_offset_hours: 'Invalid.' }); set.utc_offset_hours = String(v); }
  if (b.holidays !== undefined) { const h = [].concat(b.holidays).filter(Boolean); if (h.some((x) => !K.isDay(x))) throw err(422, 'Holidays must be dates (YYYY-MM-DD).', { holidays: 'Invalid.' }); set.holidays = JSON.stringify(h); }
  if (b.warn_at_percent !== undefined) { const v = Number(b.warn_at_percent); if (!(v >= 10 && v <= 99)) throw err(422, 'The warning threshold must be between 10 and 99 percent.', { warn_at_percent: 'Invalid.' }); set.warn_at_percent = String(v); }
  if (b.escalation_levels !== undefined) { const lv = b.escalation_levels; if (!Array.isArray(lv) || lv.length < 2 || lv.some((l, i) => Number(l.level) !== i + 1 || !s(l.name) || !Array.isArray(l.roles) || !l.roles.length || l.roles.some((r) => !K.ROLE[r]))) throw err(422, 'Escalation levels must be numbered 1..n, each with a name and valid roles.', { escalation_levels: 'Invalid.' }); set.escalation_levels = JSON.stringify(lv.map((l) => ({ level: Number(l.level), name: String(l.name).slice(0, 60), roles: l.roles }))); }
  if (b.reopen_window_days !== undefined) { const v = parseInt(b.reopen_window_days, 10); if (!(v >= 0 && v <= 365)) throw err(422, 'The reopen window must be 0–365 days.', { reopen_window_days: 'Invalid.' }); set.reopen_window_days = String(v); }
  if (b.refund_levels !== undefined) { need(u, 'refund_approve'); const lv = b.refund_levels; if (!Array.isArray(lv) || !lv.length || lv.some((l) => !Array.isArray(l.roles) || !l.roles.length || l.roles.some((r) => !K.ROLE[r]) || (l.up_to !== null && l.up_to !== undefined && !(Number(l.up_to) > 0))) || lv[lv.length - 1].up_to != null) throw err(422, 'Refund approval levels need roles and increasing limits; the last level has no limit.', { refund_levels: 'Invalid.' }); set.refund_levels = JSON.stringify(lv.map((l) => ({ up_to: l.up_to == null ? null : Number(l.up_to), roles: l.roles }))); }
  if (!Object.keys(set).length) throw err(422, 'Nothing to update.');
  for (const [k, v] of Object.entries(set)) { if (await one('SELECT key FROM support_settings WHERE key = :k', { k })) await K.x('UPDATE support_settings SET value = :v, updated_at = :t WHERE key = :k', { k, v, t: new Date() }); else await K.x('INSERT INTO support_settings (key, value, created_at, updated_at) VALUES (:k,:v,:t,:t)', { k, v, t: new Date() }); }
  K.resetSettings(); await K.log('settings', 0, 'settings_saved', { actor: K.A(u), detail: `Updated: ${Object.keys(set).join(', ')}`, sensitive: true }); return reference(u);
}

module.exports = { dashboard, dashTickets, slaReport, exportData, dashboardCsv, lookup, reference, slaPolicySave, settingsSave, SPEC };
