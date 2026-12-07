'use strict';
// Smart WMS end-to-end: registration → approval → storage → receiving → inventory → dispatch → billing → payment, plus RBAC & tenant isolation.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
process.env.WMS_INGEST_TOKEN = 'test-ingest-secret';
const app = require('../../src/app');
const models = require('../../src/models');
const T = require('../../src/services/ApiTokens');

let server; let base; const tok = {}; const ctx = {};
const call = async (who, method, path, body, headers = {}) => {
  const r = await fetch(`${base}/api/v1/warehouse${path}`, { method, headers: { 'content-type': 'application/json', ...(who ? { authorization: 'Bearer ' + tok[who] } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({})); return { status: r.status, ...j };
};
const ok = (r, s = 200) => { assert.equal(r.status, s, JSON.stringify(r.error || r)); return r.data; };

test.before(async () => {
  await models.sequelize.authenticate();
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  const mk = async (key, role) => { const u = await models.User.create({ name: key, email: `${key}@wmslnk.test`, role, password: 'Pass@12345', is_active: true }); tok[key] = T.signAccess(u).token || T.signAccess(u); if (typeof tok[key] === 'object') tok[key] = tok[key].access_token || tok[key].token; return u; };
  ctx.admin = await mk('admin', 'super_admin'); await mk('mgr', 'warehouse_manager'); await mk('sec', 'security_personnel'); await mk('fin', 'finance_billing');
  const cu1 = await mk('cust1', 'customer'); const cu2 = await mk('cust2', 'customer');
  const q = (sql, r) => models.sequelize.query(sql, { replacements: r });
  for (const [k, u, n] of [['c1', cu1, 'Lnk Cust One'], ['c2', cu2, 'Lnk Cust Two']]) { await q("INSERT INTO customers (code,name,status,kyc_status,user_id,created_at,updated_at) VALUES (:c,:n,'Active','Verified',:u,datetime('now'),datetime('now'))", { c: 'WL' + k, n, u: u.id }); ctx[k] = (await models.Customer.findOne({ where: { code: 'WL' + k } })).id; }
});
test.after(async () => { server.close(); await models.sequelize.close(); });

const q = async (sql, r) => (await models.sequelize.query(sql, { replacements: r, type: 'SELECT' }));
const ins = async (table, o) => { const k = Object.keys(o); await models.sequelize.query(`INSERT INTO ${table} (${k.join(',')}, created_at, updated_at) VALUES (${k.map((x) => ':' + x).join(',')}, datetime('now'), datetime('now'))`, { replacements: o }); return (await q(`SELECT id FROM ${table} ORDER BY id DESC LIMIT 1`))[0].id; };
const setup = async () => {
  const w = ok(await call('admin', 'POST', '/crud/warehouses', { name: 'Links Hub', wtype: 'normal', capacity: 1000, area_sqm: 900 }), 201); ctx.wh = w.id;
  ok(await call('admin', 'POST', `/warehouses/${ctx.wh}/status`, { status: 'Approved' })); ok(await call('admin', 'POST', `/warehouses/${ctx.wh}/status`, { status: 'Active' }));
  const mk = async (parent, level, code, extra = {}) => ok(await call('admin', 'POST', '/crud/wms_locations', { warehouse_id: ctx.wh, parent_id: parent, level, code, ...extra }), 201).id;
  const b = await mk(null, 'building', 'LB'); const f = await mk(b, 'floor', 'LF'); const z = await mk(f, 'zone', 'LZ'); const a = await mk(z, 'aisle', 'LA'); const r = await mk(a, 'rack', 'LR'); const s = await mk(r, 'shelf', 'LS'); await mk(s, 'bin', 'LBIN', { capacity: 500 });
  ctx.prod = ok(await call('admin', 'POST', '/crud/wms_products', { sku: 'LNK-1', name: 'Link item', category: 'General', barcode: '7101', customer_id: ctx.c1, reorder_level: 80, unit_cost: 10, weight: 1 }), 201).id;
  ctx.booking = await ins('bookings', { customer_id: ctx.c1, number: 'BK-LNK-1', service: 'Road', origin: 'Douala', destination: 'Yaounde', pickup_date: '2030-01-01', status: 'Approved' });
  ctx.ship = await ins('shipments', { number: 'SH-LNK-1', booking_id: ctx.booking, customer_id: ctx.c1, service: 'Road', origin: 'Douala', destination: 'Yaounde', status: 'In Transit' });
  ctx.tr = await ins('transporters', { code: 'TRL1', name: 'Link Transport', status: 'Active' }); ctx.tr2 = await ins('transporters', { code: 'TRL2', name: 'Other Transport', status: 'Active' });
  ctx.veh = await ins('vehicles', { plate: 'LT-100-AA', type: 'Truck', transporter_id: ctx.tr, status: 'Available', verification_status: 'Verified' });
  ctx.vehBad = await ins('vehicles', { plate: 'LT-200-BB', type: 'Truck', transporter_id: ctx.tr, status: 'Available', verification_status: 'Pending' });
  ctx.drv = await ins('drivers', { code: 'DL1', name: 'Link Driver', phone: '+237600000', licence: 'LIC1', licence_expiry: '2099-01-01', transporter_id: ctx.tr, status: 'Active', verification_status: 'Verified' });
  ok(await call('admin', 'POST', '/crud/wms_customers', { warehouse_id: ctx.wh, customer_id: ctx.c1 }), 201);
};
test('L1. receiving links to a booking/shipment, validates customer, syncs shipment and raises low-stock alert', async () => {
  await setup();
  const bk = ok(await call('admin', 'GET', `/links/bookings?customer_id=${ctx.c1}`)); assert.ok(bk.some((x) => x.id === ctx.booking), 'booking pick list');
  assert.ok(ok(await call('admin', 'GET', '/links/shipments')).some((x) => x.id === ctx.ship));
  assert.equal((await call('admin', 'GET', '/links/nope')).status, 404);
  assert.equal((await call('admin', 'POST', '/receipts', { warehouse_id: ctx.wh, customer_id: ctx.c2, supplier: 'S', booking_id: ctx.booking, items: [{ product_id: ctx.prod, expected_qty: 10 }] })).status, 422, 'booking of another customer rejected');
  assert.equal((await call('admin', 'POST', '/receipts', { warehouse_id: ctx.wh, supplier: 'S', shipment_id: 999999, items: [{ product_id: ctx.prod, expected_qty: 10 }] })).status, 422, 'unknown shipment rejected');
  const rc = ok(await call('admin', 'POST', '/receipts', { warehouse_id: ctx.wh, supplier: 'S', vehicle_no: 'V', shipment_id: ctx.ship, items: [{ product_id: ctx.prod, expected_qty: 50 }] }), 201);
  assert.equal(rc.booking_id, ctx.booking, 'booking derived from shipment'); assert.equal(rc.customer_id, ctx.c1, 'customer derived from shipment');
  const a = (b = {}) => call('admin', 'POST', `/receipts/${rc.id}/advance`, b); const it = rc.items[0].id;
  ok(await a()); ok(await a({ vehicle_no: 'V' })); ok(await a()); ok(await a({ documents_ok: true })); ok(await a());
  ok(await a({ items: [{ id: it, received_qty: 50 }] })); ok(await a({ result: 'Approved' })); ok(await a({ items: [{ id: it, code: 'LNK-1' }] })); ok(await a()); ok(await a()); ok(await a()); ok(await a());
  assert.equal((await q('SELECT status FROM shipments WHERE id=:i', { i: ctx.ship }))[0].status, 'Arrived at Hub', 'shipment updated by receiving');
  assert.ok((await q("SELECT id FROM status_histories WHERE subject_id=:i AND to_status='Arrived at Hub'", { i: ctx.ship })).length >= 1, 'shipment history preserved');
  const al = await q("SELECT id FROM wms_alerts WHERE kind='low_stock' AND ref_id=:p", { p: ctx.prod }); assert.equal(al.length, 1, 'low stock alert (50 <= reorder 80)');
});
test('L2. dispatch validates transporter/vehicle/driver eligibility and moves the shipment to In Transit (never Delivered)', async () => {
  await q("UPDATE shipments SET status='Picked Up', picked_up_at=datetime('now') WHERE id=:i", { i: ctx.ship });
  const d = ok(await call('admin', 'POST', '/dispatches', { warehouse_id: ctx.wh, customer_id: ctx.c1, shipment_id: ctx.ship, items: [{ product_id: ctx.prod, requested_qty: 20 }] }), 201);
  assert.equal(d.booking_id, ctx.booking, 'booking resolved from shipment');
  const a = (b = {}) => call('admin', 'POST', `/dispatches/${d.id}/advance`, b); const di = d.items[0].id;
  ok(await a()); ok(await a()); ok(await a()); ok(await a()); ok(await a({ items: [{ id: di, picked_qty: 20 }] })); ok(await a({ items: [{ id: di, packed_qty: 20 }] })); ok(await a({ qc_passed: true })); ok(await a()); ok(await a());
  assert.equal((await a({ transporter_id: ctx.tr2, vehicle_id: ctx.veh, driver_id: ctx.drv })).status, 422, 'vehicle/driver of another transporter');
  assert.equal((await a({ transporter_id: ctx.tr, vehicle_id: ctx.vehBad, driver_id: ctx.drv })).status, 422, 'unverified vehicle');
  await q("UPDATE drivers SET licence_expiry='2000-01-01' WHERE id=:i", { i: ctx.drv }); assert.equal((await a({ transporter_id: ctx.tr, vehicle_id: ctx.veh, driver_id: ctx.drv })).status, 422, 'expired licence');
  await q("UPDATE drivers SET licence_expiry='2099-01-01' WHERE id=:i", { i: ctx.drv });
  const va = ok(await a({ transporter_id: ctx.tr, vehicle_id: ctx.veh, driver_id: ctx.drv })); assert.equal(va.vehicle_no, 'LT-100-AA'); assert.equal(va.driver_name, 'Link Driver'); assert.equal(va.transporter_id, ctx.tr);
  ok(await a()); ok(await a({ items: [{ id: di, dispatch_qty: 20 }] }));
  const s = (await q('SELECT status FROM shipments WHERE id=:i', { i: ctx.ship }))[0].status; assert.equal(s, 'In Transit'); assert.notEqual(s, 'Delivered');
  assert.ok((await q("SELECT id FROM status_histories WHERE subject_id=:i AND to_status='In Transit'", { i: ctx.ship })).length >= 1);
});
