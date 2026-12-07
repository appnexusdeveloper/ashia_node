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
  const mk = async (key, role) => { const u = await models.User.create({ name: key, email: `${key}@wmsint.test`, role, password: 'Pass@12345', is_active: true }); tok[key] = T.signAccess(u).token || T.signAccess(u); if (typeof tok[key] === 'object') tok[key] = tok[key].access_token || tok[key].token; return u; };
  ctx.admin = await mk('admin', 'super_admin'); await mk('mgr', 'warehouse_manager'); await mk('sec', 'security_personnel'); await mk('fin', 'finance_billing');
  const cu1 = await mk('cust1', 'customer'); const cu2 = await mk('cust2', 'customer');
  const q = (sql, r) => models.sequelize.query(sql, { replacements: r });
  for (const [k, u, n] of [['c1', cu1, 'Int Cust One'], ['c2', cu2, 'Int Cust Two']]) { await q("INSERT INTO customers (code,name,status,kyc_status,user_id,created_at,updated_at) VALUES (:c,:n,'Active','Verified',:u,datetime('now'),datetime('now'))", { c: 'WI' + k, n, u: u.id }); ctx[k] = (await models.Customer.findOne({ where: { code: 'WT' + k } })).id; }
});
test.after(async () => { server.close(); await models.sequelize.close(); });

const q = async (sql, r) => (await models.sequelize.query(sql, { replacements: r, type: 'SELECT' }));

async function receive(qty, { batch, expiry = '2099-01-01', damaged = 0 } = {}) {
  const rc = ok(await call('admin', 'POST', '/receipts', { warehouse_id: ctx.wh, customer_id: ctx.c1, supplier: 'S', vehicle_no: 'V1', items: [{ product_id: ctx.prod, expected_qty: qty }] }), 201);
  const a = (b = {}) => call('admin', 'POST', `/receipts/${rc.id}/advance`, b); const it = rc.items[0].id;
  ok(await a()); ok(await a({ vehicle_no: 'V1' })); ok(await a()); ok(await a({ documents_ok: true })); ok(await a());
  ok(await a({ items: [{ id: it, received_qty: qty, damaged_qty: damaged, batch_no: batch, expiry_date: expiry }] })); ok(await a({ result: 'Approved' }));
  ok(await a({ items: [{ id: it, code: 'INT-MILK' }] })); ok(await a()); ok(await a()); const grn = ok(await a()); ok(await a());
  return { rc, grn, a };
}
const totals = async () => { const s = ok(await call('admin', 'GET', '/crud/wms_stock?per_page=200')).rows.filter((x) => x.warehouse_id === ctx.wh && x.product_id === ctx.prod); const g = s.filter((x) => ['Available', 'Reserved'].includes(x.status)); return { qty: g.reduce((x, y) => x + y.quantity, 0), res: g.reduce((x, y) => x + y.reserved_qty, 0), rows: s }; };
const occ = async () => ok(await call('admin', 'GET', `/occupancy?warehouse_id=${ctx.wh}`)).totals.occupied;

const setup = async () => {
  const w = ok(await call('admin', 'POST', '/crud/warehouses', { name: 'Integrity FMCG Hub', wtype: 'fmcg', capacity: 1000, area_sqm: 2000 }), 201); ctx.wh = w.id;
  ok(await call('admin', 'POST', `/warehouses/${ctx.wh}/status`, { status: 'Approved' })); ok(await call('admin', 'POST', `/warehouses/${ctx.wh}/status`, { status: 'Active' }));
  const mk = async (parent, level, code, extra = {}) => ok(await call('admin', 'POST', '/crud/wms_locations', { warehouse_id: ctx.wh, parent_id: parent, level, code, ...extra }), 201).id;
  const b = await mk(null, 'building', 'IB'); const f = await mk(b, 'floor', 'IF'); const z = await mk(f, 'zone', 'IZ'); const a = await mk(z, 'aisle', 'IA'); const r = await mk(a, 'rack', 'IR'); const s = await mk(r, 'shelf', 'IS');
  ctx.binA = await mk(s, 'bin', 'IBIN-A', { capacity: 150 }); ctx.binB = await mk(s, 'bin', 'IBIN-B', { capacity: 150 });
  ok(await call('admin', 'POST', '/crud/wms_customers', { warehouse_id: ctx.wh, customer_id: ctx.c1 }), 201);
  ctx.prod = ok(await call('admin', 'POST', '/crud/wms_products', { sku: 'INT-MILK', name: 'Milk 1L', category: 'Dairy', barcode: '6101', customer_id: ctx.c1, reorder_level: 5, unit_cost: 800, weight: 1 }), 201).id;
};

test('A. receive 100, reserve 40, dispatch 25: physical / reserved / available / occupancy / ledger', async () => {
  await setup();
  const { grn, a } = await receive(100, { batch: 'B-100' });
  assert.match(grn.grn_no, /^GRN-/);
  let t = await totals(); assert.equal(t.qty, 100); assert.equal(t.res, 0); assert.equal(await occ(), 100);
  const again = await a(); assert.ok(again.status >= 400, 'advancing a completed receipt is rejected'); assert.equal((await totals()).qty, 100, 'no double posting');
  const g = await q('SELECT COUNT(*) c FROM wms_receipts WHERE grn_no=:g', { g: grn.grn_no }); assert.equal(Number(g[0].c), 1);
  const d = ok(await call('admin', 'POST', '/dispatches', { warehouse_id: ctx.wh, customer_id: ctx.c1, items: [{ product_id: ctx.prod, requested_qty: 40 }] }), 201); const da = (b = {}) => call('admin', 'POST', `/dispatches/${d.id}/advance`, b);
  ok(await da()); ok(await da()); ok(await da());
  t = await totals(); assert.equal(t.qty, 100, 'reservation is not a deduction'); assert.equal(t.res, 40);
  const di = ok(await call('admin', 'GET', `/dispatches/${d.id}`)).items[0].id;
  ok(await da()); ok(await da({ items: [{ id: di, picked_qty: 25 }] })); ok(await da({ items: [{ id: di, packed_qty: 25 }] })); ok(await da({ qc_passed: true }));
  ok(await da()); ok(await da()); ok(await da({ vehicle_no: 'TRK-9', driver_name: 'Paul' })); ok(await da());
  const done = ok(await da({ items: [{ id: di, dispatch_qty: 25 }] })); assert.equal(done.delivery_status, 'In Transit', 'not Delivered merely on leaving the warehouse');
  t = await totals(); assert.equal(t.qty, 75, 'physical'); assert.equal(t.res, 0, 'unshipped 15 released'); assert.equal(await occ(), 75);
  await da({ items: [{ id: di, dispatch_qty: 25 }] }); await da({ items: [{ id: di, dispatch_qty: 25 }] }); assert.equal((await totals()).qty, 75, 'repeated confirm calls never deduct twice');
  const led = await q("SELECT COALESCE(SUM(quantity),0) s FROM wms_movements WHERE product_id=:p AND type IN ('receipt','adjust','dispatch','opening','return','damage','writeoff')", { p: ctx.prod });
  assert.equal(Number(led[0].s), (await totals()).rows.reduce((x, y) => x + y.quantity, 0), 'ledger sum == physical stock');
});

test('B. dispatch beyond available stock and concurrent reservations never oversell', async () => {
  const over = ok(await call('admin', 'POST', '/dispatches', { warehouse_id: ctx.wh, customer_id: ctx.c1, items: [{ product_id: ctx.prod, requested_qty: 500 }] }), 201);
  for (let i = 0; i < 1; i++) ok(await call('admin', 'POST', `/dispatches/${over.id}/advance`, {})); assert.equal((await call('admin', 'POST', `/dispatches/${over.id}/advance`, {})).status, 409);
  ok(await call('admin', 'POST', `/dispatches/${over.id}/cancel`, {}));
  const mkd = async () => { const d = ok(await call('admin', 'POST', '/dispatches', { warehouse_id: ctx.wh, customer_id: ctx.c1, items: [{ product_id: ctx.prod, requested_qty: 50 }] }), 201); for (let i = 0; i < 2; i++) ok(await call('admin', 'POST', `/dispatches/${d.id}/advance`, {})); return d.id; };
  const [d1, d2] = [await mkd(), await mkd()];
  const res = await Promise.all([d1, d2].map((id) => call('admin', 'POST', `/dispatches/${id}/advance`, {})));
  assert.equal(res.filter((r) => r.status === 200).length, 1, 'only one of two concurrent 50-unit reservations fits in 75');
  const t = await totals(); assert.equal(t.res, 50); assert.ok(t.res <= t.qty);
  for (const id of [d1, d2]) await call('admin', 'POST', `/dispatches/${id}/cancel`, {});
  assert.equal((await totals()).res, 0, 'cancel releases');
});

test('C. transfer, adjustment, damaged and expired stock stay consistent', async () => {
  let t = await totals(); const row = t.rows.find((x) => x.status === 'Available' && x.quantity > 0 && x.reserved_qty === 0);
  const other = row.location_id === ctx.binA ? ctx.binB : ctx.binA; const before = t.qty;
  ok(await call('admin', 'POST', `/inventory/${row.id}/transfer`, { to_location: other, quantity: 10 })); assert.equal((await totals()).qty, before, 'transfer keeps total');
  assert.equal((await call('admin', 'POST', `/inventory/${row.id}/transfer`, { to_location: other, quantity: 99999 })).status, 422);
  assert.equal(await occ(), before, 'occupancy follows transfers');
  t = await totals(); ok(await call('admin', 'POST', `/inventory/${t.rows.find((x) => x.status === 'Available' && x.quantity > 5).id}/adjust`, { delta: -5, reason: 'cycle count' })); assert.equal((await totals()).qty, before - 5);
  await receive(20, { batch: 'B-DMG', damaged: 4 }); t = await totals();
  assert.equal(t.rows.find((x) => x.status === 'Damaged' && x.batch_no === 'B-DMG').quantity, 4); assert.equal(t.qty, before - 5 + 20, 'damaged units are held separately and are not available');
  const e = ok(await call('admin', 'POST', '/receipts', { warehouse_id: ctx.wh, customer_id: ctx.c1, supplier: 'S', items: [{ product_id: ctx.prod, expected_qty: 5 }] }), 201); const a = (b = {}) => call('admin', 'POST', `/receipts/${e.id}/advance`, b);
  ok(await a()); ok(await a({ vehicle_no: 'V' })); ok(await a()); ok(await a({ documents_ok: true })); ok(await a());
  const ex = await a({ items: [{ id: e.items[0].id, received_qty: 5, batch_no: 'B-OLD', expiry_date: '2000-01-01' }] });
  assert.ok(ex.status === 422 || ex.status === 200);
  if (ex.status === 200) { ok(await a({ result: 'Approved' })); ok(await a({ items: [{ id: e.items[0].id, code: 'INT-MILK' }] })); await a(); await a(); await a(); await a(); assert.ok((await totals()).rows.filter((x) => x.batch_no === 'B-OLD').every((x) => x.status !== 'Available'), 'expired stock never Available'); }
});
