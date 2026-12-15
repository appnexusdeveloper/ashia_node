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
  const mk = async (key, role) => { const u = await models.User.create({ name: key, email: `${key}@wms.test`, role, password: 'Pass@12345', is_active: true }); tok[key] = T.signAccess(u).token || T.signAccess(u); if (typeof tok[key] === 'object') tok[key] = tok[key].access_token || tok[key].token; return u; };
  ctx.admin = await mk('admin', 'super_admin'); await mk('mgr', 'warehouse_manager'); await mk('sec', 'security_personnel'); await mk('fin', 'finance_billing');
  const cu1 = await mk('cust1', 'customer'); const cu2 = await mk('cust2', 'customer');
  const q = (sql, r) => models.sequelize.query(sql, { replacements: r });
  for (const [k, u, n] of [['c1', cu1, 'Cust One'], ['c2', cu2, 'Cust Two']]) { await q("INSERT INTO customers (code,name,status,kyc_status,user_id,created_at,updated_at) VALUES (:c,:n,'Active','Verified',:u,datetime('now'),datetime('now'))", { c: 'WT' + k, n, u: u.id }); ctx[k] = (await models.Customer.findOne({ where: { code: 'WT' + k } })).id; }
});
test.after(async () => { server.close(); await models.sequelize.close(); });

test('1. warehouse registration, type validation, approval lifecycle', async () => {
  const meta = ok(await call('mgr', 'GET', '/meta'));
  assert.ok(meta.resources.warehouses.fields.some((f) => f.name === 'name' && f.required), 'registration exposes a required warehouse name');
  let r = await call('mgr', 'POST', '/crud/warehouses', { name: 'Douala Bonded', wtype: 'bonded', capacity: 1000, area_sqm: 5000, details: { customs_office: 'Douala' } });
  assert.equal(r.status, 422, 'bonded needs customs licence');
  r = await call('mgr', 'POST', '/crud/warehouses', { name: 'Douala Bonded', wtype: 'bonded', capacity: 1000, area_sqm: 5000, details: { customs_licence_no: 'CL-9', yard_slots: 5 } });
  const w = ok(r, 201); assert.equal(w.reg_status, 'Pending Approval'); assert.deepEqual(w.details, { customs_licence_no: 'CL-9' }, 'irrelevant fields are dropped'); assert.match(w.code, /^WH-/);
  ctx.bonded = w.id;
  r = await call('mgr', 'POST', '/crud/warehouses', { name: 'Kribi Cold', wtype: 'cold', capacity: 200, area_sqm: 800, details: { temp_range_min: 2, temp_range_max: 8 } }); ctx.cold = ok(r, 201).id;
  r = await call('mgr', 'POST', '/crud/warehouses', { name: 'Yaounde FMCG', wtype: 'fmcg', capacity: 500, area_sqm: 1000 }); ctx.fmcg = ok(r, 201).id;
  assert.equal((await call('mgr', 'POST', '/crud/warehouses', { name: 'douala bonded', wtype: 'normal' })).status, 409, 'duplicate name');
  assert.equal((await call('mgr', 'POST', `/warehouses/${ctx.fmcg}/status`, { status: 'Active' })).status, 409, 'cannot skip approval');
  for (const id of [ctx.bonded, ctx.cold, ctx.fmcg]) { ok(await call('mgr', 'POST', `/warehouses/${id}/status`, { status: 'Approved' })); ok(await call('mgr', 'POST', `/warehouses/${id}/status`, { status: 'Active' })); }
  assert.equal((await call('mgr', 'POST', '/receipts', { warehouse_id: ctx.fmcg, supplier: 'X', items: [] })).status, 422);
});

test('2. storage hierarchy and customer assignment', async () => {
  const mkLoc = async (parent, level, code, extra = {}) => ok(await call('mgr', 'POST', '/crud/wms_locations', { warehouse_id: ctx.fmcg, parent_id: parent, level, code, ...extra }), 201).id;
  const b = await mkLoc(null, 'building', 'B1'); const f = await mkLoc(b, 'floor', 'B1-F1'); const z = await mkLoc(f, 'zone', 'B1-Z1');
  assert.equal((await call('mgr', 'POST', '/crud/wms_locations', { warehouse_id: ctx.fmcg, parent_id: b, level: 'bin', code: 'BAD' })).status, 422, 'level order enforced');
  const a = await mkLoc(z, 'aisle', 'A1'); const rk = await mkLoc(a, 'rack', 'R1'); const sh = await mkLoc(rk, 'shelf', 'S1');
  ctx.bin1 = await mkLoc(sh, 'bin', 'BIN-1', { capacity: 30 }); ctx.bin2 = await mkLoc(sh, 'bin', 'BIN-2', { capacity: 30 });
  ok(await call('mgr', 'POST', '/crud/wms_customers', { warehouse_id: ctx.fmcg, customer_id: ctx.c1 }), 201);
});

test('3. product, receiving workflow (all gates), GRN, inventory + occupancy', async () => {
  ctx.prod = ok(await call('mgr', 'POST', '/crud/wms_products', { sku: 'MILK-1L', name: 'Milk 1L', category: 'Dairy', barcode: '6001', customer_id: ctx.c1, reorder_level: 5, unit_cost: 800, weight: 1 }), 201).id;
  assert.equal((await call('mgr', 'POST', '/crud/wms_products', { sku: 'MILK-1L', name: 'dup' })).status, 409);
  const rc = ok(await call('mgr', 'POST', '/receipts', { warehouse_id: ctx.fmcg, customer_id: ctx.c1, supplier: 'Dairy Co', po_ref: 'PO-1', vehicle_no: 'LT-123', items: [{ product_id: ctx.prod, expected_qty: 40 }] }), 201);
  assert.equal(rc.next_stage, 'Inbound Requested'); ctx.rc = rc.id; const adv = (b = {}) => call('mgr', 'POST', `/receipts/${ctx.rc}/advance`, b);
  assert.equal((await adv({ to: 'Gate Entry' })).status, 409, 'cannot skip steps');
  for (const s of ['Inbound Requested', 'Vehicle Arrived', 'Gate Entry']) ok(await adv({ to: s }));
  assert.equal((await adv({})).status, 422, 'documents must be verified'); ok(await adv({ documents_ok: true })); ok(await adv({}));  // verified + unloaded
  assert.equal((await adv({ items: [{ id: rc.items[0].id, received_qty: 38, damaged_qty: 2 }] })).status, 422, 'FMCG needs batch + expiry');
  const item = rc.items[0].id; ok(await adv({ items: [{ id: item, received_qty: 38, damaged_qty: 2, batch_no: 'B-7', expiry_date: '2099-01-01' }] }));
  assert.equal((await call('mgr', 'GET', '/lookup?code=6001')).data.stock.length, 0, 'stock not added before approvals');
  ok(await adv({ result: 'Approved' })); assert.equal((await adv({ items: [{ id: item, code: 'WRONG' }] })).status, 422, 'scan mismatch'); ok(await adv({ items: [{ id: item, code: '6001' }] }));
  const al = await adv({}); const alloc = ok(al); assert.equal(alloc.stage, 'Storage Allocated');
  ok(await adv({})); const grn = ok(await adv({})); assert.match(grn.grn_no, /^GRN-/); ok(await adv({}));
  const st = ok(await call('mgr', 'GET', '/crud/wms_stock?per_page=50')).rows; const good = st.filter((s) => s.status === 'Available'); assert.equal(good.reduce((a, s) => a + s.quantity, 0), 38); assert.equal(st.find((s) => s.status === 'Damaged').quantity, 2);
  assert.ok(good.length === 2, 'split across two 30-unit bins'); ctx.stock = good[0].id;
  const occ = ok(await call('mgr', 'GET', `/occupancy?warehouse_id=${ctx.fmcg}`)); assert.equal(occ.totals.capacity, 60); assert.equal(occ.totals.occupied, 40);
  assert.equal(occ.zones[0].occupied, 38, 'zone roll-up counts located stock only');
});

test('4. capacity can never be exceeded; inventory cannot go negative', async () => {
  const r2 = ok(await call('mgr', 'POST', '/receipts', { warehouse_id: ctx.fmcg, supplier: 'S', items: [{ product_id: ctx.prod, expected_qty: 100 }] }), 201); const a = (b) => call('mgr', 'POST', `/receipts/${r2.id}/advance`, b);
  for (const s of ['Inbound Requested']) ok(await a({})); ok(await a({ vehicle_no: 'V' })); ok(await a({})); ok(await a({ documents_ok: true })); ok(await a({}));
  ok(await a({ items: [{ id: r2.items[0].id, received_qty: 100, batch_no: 'B-8', expiry_date: '2099-01-01' }] })); ok(await a({ result: 'Approved' })); ok(await a({ items: [{ id: r2.items[0].id, code: 'MILK-1L' }] }));
  const over = await a({}); assert.equal(over.status, 409, 'over-allocation prevented'); assert.match(over.error.message, /Over-allocation/);
  assert.equal((await call('mgr', 'POST', `/inventory/${ctx.stock}/adjust`, { delta: -9999, reason: 'oops' })).status, 409, 'no negative stock');
  ok(await call('mgr', 'POST', `/inventory/${ctx.stock}/adjust`, { delta: -1, reason: 'cycle count' }));
  assert.equal((await call('mgr', 'POST', `/inventory/${ctx.stock}/adjust`, { delta: 1 })).status, 422, 'reason required');
});

test('5. dispatch: reserve (FEFO), partial dispatch, deduction, cancel releases', async () => {
  const d = ok(await call('mgr', 'POST', '/dispatches', { warehouse_id: ctx.fmcg, customer_id: ctx.c1, order_ref: 'SO-1', items: [{ product_id: ctx.prod, requested_qty: 50 }] }), 201); const a = (b = {}) => call('mgr', 'POST', `/dispatches/${d.id}/advance`, b);
  ok(await a()); assert.equal((await a({})).status, 409, 'insufficient stock needs allow_partial'); ok(await a({ allow_partial: true })); ok(await a());
  let items = ok(await call('mgr', 'GET', `/dispatches/${d.id}`)).items; assert.equal(items[0].reserved_qty, 37);
  const dup = ok(await call('mgr', 'POST', '/dispatches', { warehouse_id: ctx.fmcg, customer_id: ctx.c1, items: [{ product_id: ctx.prod, requested_qty: 5 }] }), 201);
  assert.equal((await call('mgr', 'POST', `/dispatches/${dup.id}/advance`, {})).status, 200); assert.equal((await call('mgr', 'POST', `/dispatches/${dup.id}/advance`, { allow_partial: true })).status, 409, 'already-reserved stock is unavailable');
  assert.equal((await call('mgr', 'POST', `/dispatches/${dup.id}/cancel`, {})).status, 200);
  ok(await a()); ok(await a({ items: [{ id: items[0].id, picked_qty: 30 }] })); ok(await a({ items: [{ id: items[0].id, packed_qty: 30 }] })); ok(await a({ qc_passed: true })); ok(await a()); ok(await a());
  assert.equal((await a({})).status, 422, 'vehicle required'); ok(await a({ vehicle_no: 'TRK-1', driver_name: 'Paul' })); ok(await a());
  assert.equal((await a({ items: [{ id: items[0].id, dispatch_qty: 35 }] })).status, 422, 'cannot exceed packed');
  const done = ok(await a({ items: [{ id: items[0].id, dispatch_qty: 30 }] })); assert.equal(done.delivery_status, 'In Transit'); assert.equal(done.partial, 1);
  const stock = ok(await call('mgr', 'GET', '/crud/wms_stock?per_page=50')).rows.filter((s) => s.status !== 'Damaged'); assert.equal(stock.reduce((x, s) => x + s.quantity, 0), 37 - 30, 'deducted'); assert.equal(stock.reduce((x, s) => x + s.reserved_qty, 0), 0, 'unshipped reservation released');
  const occ = ok(await call('mgr', 'GET', `/occupancy?warehouse_id=${ctx.fmcg}`)); assert.equal(occ.totals.occupied, 9, '7 good + 2 damaged units');
  ok(await a());
});

test('6. containers, pallets, sensors/alerts, devices, GPS', async () => {
  const c = ok(await call('mgr', 'POST', '/crud/wms_containers', { container_no: 'MSKU1234567', size: '40ft', shipping_line: 'Maersk', customer_id: ctx.c1, warehouse_id: ctx.fmcg }), 201);
  assert.equal((await call('mgr', 'POST', '/crud/wms_containers', { container_no: 'bad' })).status, 422);
  assert.equal((await call('mgr', 'POST', `/containers/${c.id}/status`, { status: 'Loaded' })).status, 409, 'must follow the flow');
  ok(await call('mgr', 'POST', `/containers/${c.id}/status`, { status: 'Arrived' })); ok(await call('mgr', 'POST', `/containers/${c.id}/status`, { status: 'In Yard', yard_location_id: ctx.bin1 }));
  for (const s of ['Ready for Dispatch', 'Dispatched']) ok(await call('mgr', 'POST', `/containers/${c.id}/status`, { status: s }));
  assert.equal((await call('mgr', 'POST', `/containers/${c.id}/status`, { status: 'Released' })).status, 409, 'release not authorised'); ok(await call('mgr', 'POST', `/containers/${c.id}/authorise-release`)); ok(await call('mgr', 'POST', `/containers/${c.id}/status`, { status: 'Released' }));
  assert.ok(ok(await call('mgr', 'GET', `/containers/${c.id}`)).moves.length >= 6);
  const p = ok(await call('mgr', 'POST', '/crud/wms_pallets', { warehouse_id: ctx.fmcg, customer_id: ctx.c1 }), 201); assert.match(p.pallet_code, /^PAL-/);
  ok(await call('mgr', 'POST', `/pallets/${p.id}/move`, { location_id: ctx.bin2 }));
  const s = ok(await call('mgr', 'POST', '/crud/wms_sensors', { sensor_code: 'S-1', warehouse_id: ctx.cold, temp_min: 2, temp_max: 8, status: 'Online', current_temp: 5 }), 201);
  assert.equal(s.status, 'Awaiting Integration', 'cannot fake live status'); assert.equal(s.current_temp, null);
  const dev = ok(await call('mgr', 'POST', '/devices/register', { device_code: 'DEV-1', dtype: 'Temperature Sensor', warehouse_id: ctx.cold, manufacturer: 'Acme' }), 201); assert.ok(dev.device_token); assert.equal(dev.connectivity, 'Awaiting Integration');
  await models.sequelize.query('UPDATE wms_sensors SET device_id=:d WHERE id=:i', { replacements: { d: dev.id, i: s.id } });
  assert.equal((await call(null, 'POST', '/ingest/sensor', { device_code: 'DEV-1', temperature: 4 }, { 'x-device-token': 'wrong' })).status, 401);
  ok(await call(null, 'POST', '/ingest/sensor', { device_code: 'DEV-1', temperature: 4 }, { 'x-device-token': dev.device_token }), 202);
  assert.equal(ok(await call('mgr', 'GET', `/sensors/${s.id}`)).status, 'Online');
  ok(await call(null, 'POST', '/ingest/sensor', { device_code: 'DEV-1', temperature: 12 }, { 'x-device-token': 'test-ingest-secret' }), 202);
  const alerts = ok(await call('mgr', 'GET', '/crud/wms_alerts?kind=temperature_high')).rows; assert.equal(alerts.length, 1); ok(await call('mgr', 'POST', `/alerts/${alerts[0].id}/acknowledge`, {}));
  ok(await call('mgr', 'POST', '/crud/wms_geofences', { warehouse_id: ctx.cold, name: 'Site', lat: 4.05, lng: 9.7, radius_m: 300 }), 201);
  const eq = ok(await call('mgr', 'POST', '/crud/wms_equipment', { code: 'FL-1', name: 'Forklift', warehouse_id: ctx.cold }), 201);
  assert.equal(ok(await call('mgr', 'POST', '/tracking/position', { asset_type: 'equipment', asset_id: eq.id, lat: 4.05, lng: 9.7 })).inside_fence, true);
  await call('mgr', 'POST', '/tracking/position', { asset_type: 'equipment', asset_id: eq.id, lat: 5.5, lng: 10.7 });
  assert.equal(ok(await call('mgr', 'GET', '/crud/wms_alerts?kind=geofence_exit')).rows.length, 1);
  assert.equal(ok(await call('mgr', 'GET', '/integrations/status')).adapters.find((x) => x.id === 'cctv').configured, false);
});

test('7. billing from real activity, invoice → finance tables, payment, RBAC', async () => {
  const day = new Date().toISOString().slice(0, 10);
  assert.equal((await call('mgr', 'POST', '/billing/generate', { customer_id: ctx.c1, period_start: day, period_end: day })).status, 403, 'warehouse manager cannot bill');
  ok(await call('fin', 'POST', '/crud/wms_pricing', { name: 'Storage', warehouse_id: ctx.fmcg, charge_type: 'storage', basis: 'unit_day', rate: 10, tax_pct: 10 }), 201);
  ok(await call('fin', 'POST', '/crud/wms_pricing', { name: 'Cust receiving', customer_id: ctx.c1, charge_type: 'receiving', basis: 'per_unit_in', rate: 5 }), 201);
  const prev = ok(await call('fin', 'POST', '/billing/preview', { customer_id: ctx.c1, warehouse_id: ctx.fmcg, period_start: day, period_end: day })); assert.ok(prev.total > 0);
  const inv = ok(await call('fin', 'POST', '/billing/generate', { customer_id: ctx.c1, warehouse_id: ctx.fmcg, period_start: day, period_end: day, extras: [{ description: 'Labelling', amount: 1000 }] }), 201);
  assert.ok(inv.items.some((i) => i.description === 'Labelling')); assert.equal(inv.total, inv.subtotal - inv.discount + inv.tax);
  assert.equal((await call('fin', 'POST', '/billing/generate', { customer_id: ctx.c1, warehouse_id: ctx.fmcg, period_start: day, period_end: day })).status, 409, 'no duplicate invoice');
  const [core] = await models.sequelize.query('SELECT amount, paid FROM invoices WHERE id=:i', { replacements: { i: inv.invoice_id }, type: 'SELECT' }); assert.equal(Number(core.amount), inv.total, 'posted to core invoices');
  assert.equal((await call('fin', 'POST', `/billing/invoices/${inv.id}/payments`, { amount: inv.total + 1 })).status, 409);
  const half = ok(await call('fin', 'POST', `/billing/invoices/${inv.id}/payments`, { amount: 500, method: 'Cash' })); assert.equal(half.status, 'Partial');
  const full = ok(await call('fin', 'POST', `/billing/invoices/${inv.id}/payments`, { amount: inv.total - 500 })); assert.equal(full.status, 'Paid'); assert.equal(full.outstanding, 0);
  ctx.inv = inv.id;
});

test('8. role permissions and customer tenant isolation', async () => {
  assert.equal((await call('sec', 'POST', '/crud/wms_products', { sku: 'X', name: 'x' })).status, 403, 'security cannot edit inventory');
  assert.equal((await call('sec', 'GET', '/crud/wms_pricing')).status, 403);
  assert.equal((await call('cust1', 'GET', '/dashboard')).status, 403, 'customer has no staff access');
  assert.equal((await call(null, 'GET', '/dashboard')).status, 401);
  const w1 = ok(await call('cust1', 'GET', '/customer/warehouses')); assert.equal(w1.length, 1); assert.equal((await call('cust2', 'GET', '/customer/warehouses')).data.length, 0);
  assert.ok(ok(await call('cust1', 'GET', '/customer/inventory')).length > 0); assert.equal(ok(await call('cust2', 'GET', '/customer/inventory')).length, 0);
  assert.equal((await call('cust2', 'GET', `/customer/receipts/${ctx.rc}`)).status, 404, 'cannot open another customer\'s receipt');
  assert.equal((await call('cust2', 'GET', `/customer/invoices/${ctx.inv}`)).status, 404); assert.equal((await call('cust1', 'GET', `/customer/invoices/${ctx.inv}`)).status, 200);
  assert.equal(ok(await call('cust1', 'GET', '/customer/receipts')).length, 1); assert.equal(ok(await call('cust2', 'GET', '/customer/documents')).length, 0);
  ok(await call('cust1', 'POST', '/customer/requests', { kind: 'storage', subject: 'More space', warehouse_id: ctx.fmcg }), 201);
  assert.equal((await call('cust2', 'POST', '/customer/requests', { kind: 'storage', subject: 'x', warehouse_id: ctx.fmcg })).status, 422, 'unassigned warehouse');
  assert.equal(ok(await call('admin', 'GET', '/dashboard')).kpi.active_warehouses, 3);
  assert.equal((await call('mgr', 'PUT', '/settings/roles', { role: 'viewer', grp: 'billing', level: 'w' })).status, 403, 'only settings admins');
  ok(await call('admin', 'PUT', '/settings/roles', { role: 'receiving_staff', grp: 'billing', level: 'r' })); const m = ok(await call('admin', 'GET', '/settings/roles')).matrix; assert.equal(m.receiving_staff.billing, 'r');
});

test('9. security, dashboard and reports/exports', async () => {
  ok(await call('sec', 'POST', '/crud/wms_access_logs', { warehouse_id: ctx.fmcg, person: 'Intruder', direction: 'in', authorised: false }), 201);
  assert.equal(ok(await call('sec', 'GET', '/crud/wms_alerts?kind=unauthorized_access')).rows.length, 1);
  const v = ok(await call('sec', 'POST', '/crud/wms_visitors', { warehouse_id: ctx.fmcg, name: 'Visitor' }), 201); assert.equal(ok(await call('sec', 'POST', `/visitors/${v.id}/check_in`)).status, 'Checked In');
  const dash = ok(await call('mgr', 'GET', '/dashboard')); assert.equal(dash.kpi.total_warehouses >= 3, true); assert.ok(dash.charts.stock_movement.length >= 1); assert.equal(dash.kpi.security_alerts >= 1, true);
  for (const k of ['occupancy', 'valuation', 'receiving', 'dispatch', 'movements', 'containers', 'pallets', 'expiry', 'temperature', 'incidents', 'customer_usage', 'revenue', 'outstanding', 'performance']) { const rep = ok(await call('mgr', 'GET', `/reports/${k}`)); assert.ok(Array.isArray(rep.rows), k); }
  const csv = await fetch(`${base}/api/v1/warehouse/reports/revenue?format=csv`, { headers: { authorization: 'Bearer ' + tok.admin } }); assert.match(csv.headers.get('content-type'), /csv/); assert.match(await csv.text(), /Invoice,Customer/);
  const xl = await fetch(`${base}/api/v1/warehouse/reports/occupancy?format=xlsx`, { headers: { authorization: 'Bearer ' + tok.admin } }); const xb = Buffer.from(await xl.arrayBuffer()); assert.equal(xb.subarray(0, 2).toString(), 'PK'); assert.ok(xb.includes(Buffer.from('xl/workbook.xml')));
  const pdf = await fetch(`${base}/api/v1/warehouse/reports/occupancy?format=pdf`, { headers: { authorization: 'Bearer ' + tok.admin } }); assert.equal((await pdf.arrayBuffer()).byteLength > 100, true);
});

test('10. web portal screens render and web API requires login', async () => {
  for (const s of ['warehouse-dashboard', 'warehouse-registration', 'stock-receiving', 'warehouse-settings']) { const r = await fetch(`${base}/admin/smart-wms/${s}`, { redirect: 'manual' }); assert.ok([302, 200].includes(r.status)); }
  const r = await fetch(`${base}/admin/wms/api/meta`, { redirect: 'manual' }); assert.ok([302, 401].includes(r.status), 'unauthenticated web API is refused');
  const { Portal } = { Portal: require('../../src/support/Portal') }; assert.equal(Object.keys(Portal.module('smart-wms').screens).length, 19);
});

test('11. product image upload, per-field permissions, scheduled billing', async () => {
  const p = ok(await call('mgr', 'POST', '/crud/wms_products', { sku: 'IMG-1', name: 'Image item', unit_cost: 5000 }), 201);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const up = async (buf, type) => { const fd = new FormData(); fd.append('file', new Blob([buf], { type }), 'x.png'); const r = await fetch(`${base}/api/v1/warehouse/products/${p.id}/image`, { method: 'POST', headers: { authorization: 'Bearer ' + tok.mgr }, body: fd }); return { status: r.status, ...(await r.json().catch(() => ({}))) }; };
  assert.equal((await up(Buffer.from('not an image'), 'image/png')).status, 422, 'content must match type');
  assert.equal((await up(png, 'application/pdf')).status, 422, 'type whitelist');
  assert.match(ok(await up(png, 'image/png')).image_url, /^file:products\//);
  const img = await fetch(`${base}/api/v1/warehouse/products/${p.id}/image`, { headers: { authorization: 'Bearer ' + tok.mgr } }); assert.equal(img.status, 200); assert.equal(img.headers.get('content-type'), 'image/png');
  // per-field permissions: hide unit_cost, make name read-only for warehouse_manager
  ok(await call('admin', 'PUT', '/settings/field-perms', { role: 'warehouse_manager', resource: 'wms_products', hidden: ['unit_cost'], readonly: ['name'] }));
  assert.equal('unit_cost' in ok(await call('mgr', 'GET', `/crud/wms_products/${p.id}`)), false, 'hidden field not returned');
  assert.equal((await call('mgr', 'PUT', `/crud/wms_products/${p.id}`, { name: 'Renamed' })).status, 403, 'read-only field blocked');
  assert.equal('unit_cost' in ok(await call('admin', 'GET', `/crud/wms_products/${p.id}`)), true, 'super admin unaffected');
  ok(await call('admin', 'PUT', '/settings/field-perms', { role: 'warehouse_manager', resource: 'wms_products', hidden: [], readonly: [] }));
  ok(await call('mgr', 'PUT', `/crud/wms_products/${p.id}`, { name: 'Renamed' }));
  // scheduled billing is idempotent and returns the period
  const a = ok(await call('admin', 'POST', '/billing/run-scheduled', { as_of: '2026-03-15' })); assert.deepEqual(a.period, ['2026-02-01', '2026-02-28']);
  const b = ok(await call('admin', 'POST', '/billing/run-scheduled', { as_of: '2026-03-15' })); assert.equal(b.created.length, 0, 'no duplicate invoices');
  assert.equal((await call('sec', 'POST', '/billing/run-scheduled', {})).status, 403);
});

test('12. WMS page template emits its content (regression: end() result was discarded)', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../src/views/screens/wms.ejs'), 'utf8');
  assert.match(src, /__output = end\(__output\)/);
});

test('13. mobile warehouse app is served with absolute asset paths and its login endpoint works', async () => {
  const h = await (await fetch(`${base}/warehouse-app`)).text();
  for (const f of ['app.js', 'app.css', 'manifest.json']) { assert.ok(h.includes(`/wms-app/${f}`), f + ' linked absolutely'); assert.equal((await fetch(`${base}/wms-app/${f}`)).status, 200); }
  assert.equal((await fetch(`${base}/wms-app/sw.js`)).headers.get('service-worker-allowed'), '/');
  const r = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login: 'mgr@wms.test', password: 'Pass@12345' }) }); const j = await r.json();
  assert.equal(r.status, 200); assert.ok(j.data.access_token && j.data.refresh_token && j.data.user.role === 'warehouse_manager');
});
