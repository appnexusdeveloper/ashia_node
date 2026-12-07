'use strict';
/**
 * Smoke test for services/ExecutiveDashboard + DashboardPanels.
 *   DB_DIALECT=sqlite DB_STORAGE=<scratch>.sqlite node scripts/verify-dashboard.js
 * Migrates, inserts a few rows with raw SQL, then runs data(), every panel and alertKpis().
 */
const fs = require('fs');
const path = require('path');
const dayjs = require('dayjs');
dayjs.extend(require('dayjs/plugin/utc'));
const { sequelize } = require('../src/config/database');
if (!fs.existsSync(path.join(__dirname, '../src/models/index.js'))) {   // models agent not done: services only need { sequelize }
  const p = path.join(__dirname, '../src/models/index.js');
  require.cache[p] = { id: p, filename: p, loaded: true, exports: { sequelize } };
}
const { up } = require('../database/scripts/migrate');
const ExecutiveDashboard = require('../src/services/ExecutiveDashboard');
const DashboardPanels = require('../src/services/DashboardPanels');

const ts = (d) => d.format('YYYY-MM-DD HH:mm:ss');
async function ins(table, row) {
  const keys = Object.keys(row);
  await sequelize.query(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`, { replacements: keys.map((k) => row[k]) });
}
async function cols(table) { return sequelize.getQueryInterface().describeTable(table); }

(async () => {
  await up();
  const now = dayjs.utc();
  const [[b]] = await sequelize.query("SELECT id FROM branches WHERE code='DLA'");
  const [[y]] = await sequelize.query("SELECT id FROM branches WHERE code='YAO'");
  const base = { created_at: ts(now), updated_at: ts(now) };
  const u = await cols('users');
  await ins('users', { name: 'T', email: 't@t.t', password: 'x', ...(u.role ? { role: 'super_admin' } : {}), ...base }).catch((e) => console.log('user insert skipped:', e.message));
  const custCols = await cols('customers');
  const cust = { code: 'C1', name: 'ACME', email: 'a@a.a', phone: '1', type: 'Corporate', city: 'Douala', kyc_status: 'Verified', ...base };
  const cRow = {}; for (const k of Object.keys(cust)) if (custCols[k]) cRow[k] = cust[k];
  await ins('customers', cRow);
  const [[c]] = await sequelize.query('SELECT id FROM customers LIMIT 1');
  const shipCols = await cols('shipments');
  for (let i = 0; i < 6; i++) {
    const row = { number: 'SHP' + i, customer_id: c.id, service: i % 2 ? 'Road Freight' : 'Air Freight', origin: 'Douala', destination: 'Yaoundé', status: ['In Transit', 'Delivered', 'Delayed'][i % 3],
      eta: now.add(i - 3, 'day').format('YYYY-MM-DD'), branch_id: i % 2 ? b.id : y.id, created_at: ts(now.subtract(i, 'day')), updated_at: ts(now), customer_rating: 4, value: 100, weight_kg: 5 };
    if (row.status === 'Delivered') row.delivered_at = ts(now.subtract(1, 'day'));
    const r = {}; for (const k of Object.keys(row)) if (shipCols[k]) r[k] = row[k];
    await ins('shipments', r);
  }
  const [[s]] = await sequelize.query('SELECT id FROM shipments LIMIT 1');
  const invCols = await cols('invoices');
  const inv = { number: 'INV1', customer_id: c.id, shipment_id: s.id, issued_on: now.format('YYYY-MM-DD'), due_on: now.subtract(2, 'day').format('YYYY-MM-DD'), amount: 1250.5, paid: 0, ...base };
  const iR = {}; for (const k of Object.keys(inv)) if (invCols[k]) iR[k] = inv[k];
  await ins('invoices', iR);

  const user = { id: 1, role: 'super_admin', is_active: 1, branch_id: null };
  for (const q of [{}, { range: '7d' }, { range: 'all' }, { range: 'custom', from: '2026-01-01', to: '2026-12-31' }, { country: 'Cameroon' }, { branch: String(y.id) }]) {
    const c2 = await ExecutiveDashboard.make({ query: q }, user);
    const d = await c2.data();
    console.log(JSON.stringify(q), c2.label(), c2.span(), 'kpis', JSON.stringify(d.kpis), 'status', JSON.stringify(d.status), 'countries', c2.countries().length, 'branches', c2.branches().length);
    if (!d.trend || !d.alerts.length) throw new Error('bad payload');
  }
  const c3 = await ExecutiveDashboard.make({ query: { range: 'all' } }, user);
  const titles = ['Revenue by Branch (USD)', 'Recent Invoices', 'Fleet Utilisation (%)', 'Top Utilised Vehicles', 'Top Drivers', 'Top Transporters', 'On-time Performance Trend', 'Customer Segments', 'New vs Returning Customers',
    'Top Customers by Revenue', 'Branch Footprint', 'Target Achievement', 'Branch Performance (Top 5)', 'Live Alerts', 'Pending Executive Approvals'];
  const out = await DashboardPanels.apply({ blocks: titles.map((t) => ({ title: t })) }, c3);
  for (const bl of out.blocks) console.log(bl.title, '->', bl.dyn ? 'ok' : 'NOT APPLIED', JSON.stringify(bl).slice(0, 140));
  console.log('alertKpis', JSON.stringify(await new DashboardPanels(c3).alertKpis()));
  console.log('SMOKE OK');
  await sequelize.close();
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
