'use strict';
/** Real-data dashboards for the Executive Dashboard module (one builder per screen). Output: { kpis:[[label,value,tint]], bars:[{title,items:[[label,n]]}], table:{title,cols,rows}|null }. */
const { sequelize } = require('../models');
const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' }).catch(() => []);
const one = async (sql, r) => (await q(sql, r))[0] || {};
const n = (v) => Number(v) || 0;
const fmt = (v) => Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 });
const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '—');
const pct = (a, b) => (b ? `${(a / b * 100).toFixed(1)}%` : '—');
const group = async (sql, r) => (await q(sql, r)).map((x) => [String(x.k == null || x.k === '' ? 'Unknown' : x.k), n(x.c)]);
const since = (days) => new Date(Date.now() - days * 86400000);
const money = async (where = "status <> 'Cancelled'") => (await q(`SELECT COALESCE(NULLIF(currency,''),'XAF') cur, SUM(amount) s FROM bookings WHERE deleted_at IS NULL AND ${where} GROUP BY 1 ORDER BY s DESC`)).map((x) => `${x.cur} ${fmt(x.s)}`).join(' · ') || '0';

const B = {
  async revenue() {
    const inv = await one('SELECT COALESCE(SUM(amount),0) a, COALESCE(SUM(paid),0) p, COUNT(*) c FROM invoices WHERE deleted_at IS NULL');
    const od = await one('SELECT COUNT(*) c FROM invoices WHERE deleted_at IS NULL AND due_on < :t AND paid < amount', { t: new Date() });
    return { kpis: [['Booked revenue', await money(), 'yellow'], ['Invoiced', fmt(inv.a), 'blue'], ['Collected', fmt(inv.p), 'green'], ['Receivables', fmt(n(inv.a) - n(inv.p)), 'pink'], ['Overdue invoices', od.c || 0, 'purple'], ['Collection rate', pct(n(inv.p), n(inv.a)), 'sky']],
      bars: [{ title: 'Booked revenue by service', items: await group("SELECT service k, SUM(amount) c FROM bookings WHERE deleted_at IS NULL AND status <> 'Cancelled' GROUP BY service ORDER BY c DESC LIMIT 8") }],
      table: { title: 'Recent invoices', cols: ['Invoice', 'Customer', 'Issued', 'Due', 'Amount', 'Paid'], rows: (await q('SELECT i.number, c.name, i.issued_on, i.due_on, i.amount, i.paid FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id WHERE i.deleted_at IS NULL ORDER BY i.id DESC LIMIT 10')).map((r) => [r.number, r.name, day(r.issued_on), day(r.due_on), fmt(r.amount), fmt(r.paid)]) } };
  },
  async bookings() {
    const s = await one("SELECT COUNT(*) t, SUM(CASE WHEN status='Delivered' THEN 1 ELSE 0 END) d FROM shipments WHERE deleted_at IS NULL");
    const b = await one("SELECT COUNT(*) t, SUM(CASE WHEN status='Cancelled' THEN 1 ELSE 0 END) x FROM bookings WHERE deleted_at IS NULL");
    return { kpis: [['Total shipments', s.t || 0, 'blue'], ['Delivered', s.d || 0, 'green'], ['Total bookings', b.t || 0, 'yellow'], ['Cancellation rate', pct(n(b.x), n(b.t)), 'pink'], ['Bookings (30 days)', (await one('SELECT COUNT(*) c FROM bookings WHERE deleted_at IS NULL AND created_at >= :s', { s: since(30) })).c || 0, 'purple']],
      bars: [{ title: 'Shipments by status', items: await group('SELECT status k, COUNT(*) c FROM shipments WHERE deleted_at IS NULL GROUP BY status ORDER BY c DESC') }, { title: 'Bookings by service', items: await group('SELECT service k, COUNT(*) c FROM bookings WHERE deleted_at IS NULL GROUP BY service ORDER BY c DESC LIMIT 8') },
        { title: 'Top routes by volume', items: await group("SELECT origin || ' → ' || destination k, COUNT(*) c FROM bookings WHERE deleted_at IS NULL GROUP BY origin, destination ORDER BY c DESC LIMIT 8") }], table: null };
  },
  async fleet() {
    const v = await one('SELECT COUNT(*) t FROM vehicles WHERE deleted_at IS NULL');
    const st = await group('SELECT status k, COUNT(*) c FROM vehicles WHERE deleted_at IS NULL GROUP BY status ORDER BY c DESC'); const of = (x) => (st.find((r) => r[0] === x) || [0, 0])[1];
    const busy = await one("SELECT COUNT(DISTINCT vehicle_id) c FROM dispatches WHERE status = 'Assigned' AND vehicle_id IS NOT NULL");
    return { kpis: [['Vehicles', v.t || 0, 'purple'], ['Available', of('Available'), 'green'], ['In maintenance', of('Maintenance'), 'yellow'], ['On a trip', busy.c || 0, 'blue'], ['Utilisation', pct(n(busy.c), n(v.t)), 'sky']],
      bars: [{ title: 'Fleet by status', items: st }, { title: 'Fleet by type', items: await group('SELECT type k, COUNT(*) c FROM vehicles WHERE deleted_at IS NULL GROUP BY type ORDER BY c DESC LIMIT 8') }], table: null };
  },
  async people() {
    const d = await one("SELECT COUNT(*) t, AVG(CASE WHEN rating > 0 THEN rating END) r FROM drivers WHERE deleted_at IS NULL");
    const t = await one("SELECT COUNT(*) t, AVG(CASE WHEN rating > 0 THEN rating END) r FROM transporters WHERE deleted_at IS NULL");
    const top = (tb) => q(`SELECT name, rating, status FROM ${tb} WHERE deleted_at IS NULL ORDER BY rating DESC, id LIMIT 8`);
    return { kpis: [['Drivers', d.t || 0, 'blue'], ['Transporters', t.t || 0, 'pink'], ['Avg driver rating', d.r ? n(d.r).toFixed(1) : '—', 'yellow'], ['Avg transporter rating', t.r ? n(t.r).toFixed(1) : '—', 'green']],
      bars: [{ title: 'Drivers by status', items: await group('SELECT status k, COUNT(*) c FROM drivers WHERE deleted_at IS NULL GROUP BY status') }, { title: 'Transporters by status', items: await group('SELECT status k, COUNT(*) c FROM transporters WHERE deleted_at IS NULL GROUP BY status') }],
      table: { title: 'Top drivers by rating', cols: ['Driver', 'Rating', 'Status'], rows: (await top('drivers')).map((r) => [r.name, n(r.rating).toFixed(1), r.status]).concat([['—', '—', '—']].slice(0, 0)) } };
  },
  async customers() {
    const c = await one('SELECT COUNT(*) t FROM customers WHERE deleted_at IS NULL');
    return { kpis: [['Customers', c.t || 0, 'blue'], ['New (30 days)', (await one('SELECT COUNT(*) c FROM customers WHERE deleted_at IS NULL AND created_at >= :s', { s: since(30) })).c || 0, 'green'], ['KYC pending', (await one("SELECT COUNT(*) c FROM customers WHERE deleted_at IS NULL AND kyc_status = 'Pending'")).c || 0, 'yellow'],
      ['With bookings', (await one('SELECT COUNT(DISTINCT customer_id) c FROM bookings WHERE deleted_at IS NULL')).c || 0, 'purple']],
      bars: [{ title: 'Customers by KYC status', items: await group('SELECT kyc_status k, COUNT(*) c FROM customers WHERE deleted_at IS NULL GROUP BY kyc_status') }, { title: 'Customers by city', items: await group('SELECT city k, COUNT(*) c FROM customers WHERE deleted_at IS NULL GROUP BY city ORDER BY c DESC LIMIT 8') }],
      table: { title: 'Top customers by bookings', cols: ['Customer', 'Bookings', 'Booked amount'], rows: (await q("SELECT c.name, COUNT(b.id) n, COALESCE(SUM(b.amount),0) a FROM customers c JOIN bookings b ON b.customer_id = c.id AND b.deleted_at IS NULL WHERE c.deleted_at IS NULL GROUP BY c.id, c.name ORDER BY n DESC LIMIT 10")).map((r) => [r.name, r.n, fmt(r.a)]) } };
  },
  async branches() {
    const t = await one("SELECT COUNT(*) t FROM branches WHERE status = 'Active'");
    return { kpis: [['Active branches', t.t || 0, 'blue'], ['Countries', (await one('SELECT COUNT(DISTINCT country) c FROM branches')).c || 0, 'purple']],
      bars: [{ title: 'Branches by country', items: await group('SELECT country k, COUNT(*) c FROM branches GROUP BY country ORDER BY c DESC') }],
      table: { title: 'Branches', cols: ['Code', 'Branch', 'City', 'Country', 'Status'], rows: (await q('SELECT code, name, city, country, status, is_hq FROM branches ORDER BY is_hq DESC, name')).map((r) => [r.code, r.name + (r.is_hq ? ' (HQ)' : ''), r.city, r.country, r.status]) } };
  },
  async alerts() {
    const FG = require('./FleetGeo'); const da = await FG.delayedAtRisk().catch(() => ({ summary: { delayed: 0, at_risk: 0 } })); const ex = await FG.exceptions(1).catch(() => ({ summary: { last_24h: 0, critical: 0 } }));
    const od = (await one('SELECT COUNT(*) c FROM invoices WHERE deleted_at IS NULL AND due_on < :t AND paid < amount', { t: new Date() })).c || 0;
    const kyc = (await one("SELECT COUNT(*) c FROM customers WHERE deleted_at IS NULL AND kyc_status = 'Pending'")).c || 0;
    const pend = (await one("SELECT COUNT(*) c FROM bookings WHERE deleted_at IS NULL AND status IN ('Pending','Submitted')")).c || 0;
    return { kpis: [['Delayed shipments', da.summary.delayed, 'pink'], ['At risk', da.summary.at_risk, 'yellow'], ['Tracking exceptions (24h)', ex.summary.last_24h, 'blue'], ['Overdue invoices', od, 'purple']],
      bars: [], table: { title: 'What needs attention', cols: ['Alert', 'Count', 'Where'], rows: [['Delayed shipments', da.summary.delayed, 'Global Operations → Delayed & At-Risk'], ['Shipments at risk', da.summary.at_risk, 'Global Operations → Delayed & At-Risk'], ['Critical tracking exceptions (24h)', ex.summary.critical, 'Global Operations → Exceptions'], ['Overdue invoices', od, 'Finance'], ['Customer KYC pending', kyc, 'Customers → KYC'], ['Bookings awaiting action', pend, 'Bookings']] } };
  },
};
module.exports = { build: (name) => (B[name] ? B[name]() : null), names: Object.keys(B) };
