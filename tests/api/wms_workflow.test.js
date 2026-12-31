'use strict';
// Warehouse workflow controls: booking → hold → payment → inbound → release → billing → closure, plus the mandatory rules.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
process.env.WMS_INGEST_TOKEN = 'test-ingest-secret';
process.env.WMS_PAYMENT_SECRET = 'test-pay-secret';
const app = require('../../src/app');
const models = require('../../src/models');
const T = require('../../src/services/ApiTokens');

let server; let base; const tok = {}; const ctx = {};
const call = async (who, method, path, body, headers = {}) => {
  const r = await fetch(`${base}/api/v1/warehouse${path}`, { method, headers: { 'content-type': 'application/json', ...(who ? { authorization: 'Bearer ' + tok[who] } : {}), ...headers }, body: body ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined });
  const j = await r.json().catch(() => ({})); return { status: r.status, ...j };
};
const ok = (r, s = 200) => { assert.equal(r.status, s, JSON.stringify(r.error || r)); return r.data; };
const sql = (s, r) => models.sequelize.query(s, { replacements: r, type: 'SELECT' });
const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);

test.before(async () => {
  await models.sequelize.authenticate();
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  const mk = async (key, role) => { const u = await models.User.create({ name: key, email: `${key}@wmsflow.test`, role, password: 'Pass@12345', is_active: true }); const t = T.signAccess(u); tok[key] = typeof t === 'string' ? t : t.token || t.access_token; return u; };
  await mk('admin', 'super_admin'); await mk('admin2', 'super_admin'); await mk('op', 'warehouse_operator');
  const cu1 = await mk('cust1', 'customer'); const cu2 = await mk('cust2', 'customer');
  for (const [k, u] of [['c1', cu1], ['c2', cu2]]) {
    await models.sequelize.query("INSERT INTO customers (code,name,status,kyc_status,user_id,created_at,updated_at) VALUES (:c,:c,'Active','Verified',:u,datetime('now'),datetime('now'))", { replacements: { c: 'WF' + k, u: u.id } });
    ctx[k] = (await models.Customer.findOne({ where: { code: 'WF' + k } })).id;
  }
  const w = ok(await call('admin', 'POST', '/crud/warehouses', { name: 'Flow Hub', wtype: 'normal', capacity: 100 }), 201); ctx.wh = w.id;
  for (const s of ['Approved', 'Active']) ok(await call('admin', 'POST', `/warehouses/${ctx.wh}/status`, { status: s }));
  const loc = async (parent, level, code, extra = {}) => ok(await call('admin', 'POST', '/crud/wms_locations', { warehouse_id: ctx.wh, parent_id: parent, level, code, ...extra }), 201).id;
  let p = null; for (const l of ['building', 'floor', 'zone', 'aisle', 'rack', 'shelf']) p = await loc(p, l, 'F-' + l);
  ctx.bin = await loc(p, 'bin', 'F-BIN', { capacity: 100 });
  ctx.prod = ok(await call('admin', 'POST', '/crud/wms_products', { sku: 'FLOW-1', name: 'Flow box', customer_id: ctx.c1 }), 201).id;
  ok(await call('admin', 'POST', '/crud/wms_pricing', { name: 'Storage', warehouse_id: ctx.wh, charge_type: 'storage', basis: 'unit_day', rate: 10 }), 201);
});
test.after(async () => { server.close(); await models.sequelize.close(); });

const request = (who, qty) => call(who, 'POST', '/customer/bookings', { warehouse_id: ctx.wh, service_model: 'storage', goods: 'Boxes of soap', quantity: qty, start_date: day(0), end_date: day(9), status: 'CONFIRMED', quote_total: 1 });

test('W1. request → itemised quote → capacity hold; no overbooking; expiry releases; ownership', async () => {
  const b = ok(await request('cust1', 60), 201); ctx.b = b.id;
  assert.equal(b.status, 'SUBMITTED', 'client cannot choose status'); assert.equal(Number(b.quote_total), 0);
  assert.equal((await call('cust2', 'GET', `/customer/bookings/${b.id}`)).status, 404);
  const q = ok(await call('cust1', 'POST', `/customer/bookings/${b.id}/quote`, { extras: [{ description: 'sneaky', amount: 1 }] }));
  assert.equal(q.status, 'QUOTED'); assert.equal(Number(q.quote_total), 60 * 10 * 10); assert.equal(q.quote.length, 1);
  const other = ok(await request('cust2', 60), 201); ok(await call('cust2', 'POST', `/customer/bookings/${other.id}/quote`, {}));
  const held = ok(await call('cust1', 'POST', `/customer/bookings/${b.id}/accept`, {}));
  assert.equal(held.status, 'AWAITING_PAYMENT'); assert.ok(held.hold_expires_at && held.payment_ref); ctx.payRef = held.payment_ref;
  assert.equal(ok(await call('cust1', 'POST', `/customer/bookings/${b.id}/accept`, {})).payment_ref, held.payment_ref, 'retry does not hold twice');
  assert.equal((await call('cust2', 'POST', `/customer/bookings/${other.id}/accept`, {})).status, 409, 'only 40 units left');
  const exp = ok(await request('cust2', 30), 201); ok(await call('cust2', 'POST', `/customer/bookings/${exp.id}/quote`, {})); ok(await call('cust2', 'POST', `/customer/bookings/${exp.id}/accept`, {}));
  await sql("UPDATE wms_bookings SET hold_expires_at='2000-01-01 00:00:00' WHERE id=:i", { i: exp.id });
  assert.equal(ok(await call('cust2', 'GET', '/customer/bookings')).find((x) => x.id === exp.id).status, 'EXPIRED');
});

test('W2. payment counts only after server-side verification; webhook is signed and idempotent', async () => {
  const items = [{ product_id: ctx.prod, expected_qty: 60 }];
  assert.equal((await call('admin', 'POST', '/receipts', { warehouse_id: ctx.wh, supplier: 'S', storage_booking_id: ctx.b, items })).status, 409, 'no inbound before confirmation');
  const sub = ok(await call('cust1', 'POST', `/customer/bookings/${ctx.b}/payments`, { gateway_ref: 'BANK-1', amount: 6000 }));
  assert.equal(sub.status, 'AWAITING_PAYMENT'); assert.equal(sub.payment_status, 'PENDING');
  const hook = (body, secret) => { const raw = JSON.stringify(body); return call(null, 'POST', '/payments/webhook', raw, { 'x-signature': crypto.createHmac('sha256', secret).update(raw).digest('hex') }); };
  const good = { reference: ctx.payRef, transaction_id: 'GW-1', amount: 6000, currency: 'XAF', status: 'success' };
  assert.equal((await hook(good, 'wrong')).status, 401);
  assert.equal((await hook({ ...good, currency: 'EUR' }, 'test-pay-secret')).status, 409);
  ok(await hook(good, 'test-pay-secret'), 202); ok(await hook(good, 'test-pay-secret'), 202);
  const b = ok(await call('admin', 'GET', `/bookings/${ctx.b}`));
  assert.equal(b.status, 'CONFIRMED'); assert.equal(Number(b.amount_paid), 6000, 'duplicate callback counted once');
});

test('W3. inbound against the booking: excess is held, damaged recorded, booking becomes ACTIVE', async () => {
  const base_ = { warehouse_id: ctx.wh, supplier: 'S', storage_booking_id: ctx.b, vehicle_no: 'V1' };
  assert.equal((await call('admin', 'POST', '/receipts', { ...base_, items: [{ product_id: ctx.prod, expected_qty: 61 }] })).status, 409, 'more than booked');
  const rc = ok(await call('admin', 'POST', '/receipts', { ...base_, items: [{ product_id: ctx.prod, expected_qty: 50 }] }), 201); const it = rc.items[0].id;
  const a = (b = {}) => call('admin', 'POST', `/receipts/${rc.id}/advance`, b);
  for (const b of [{}, {}, {}, { documents_ok: true }, {}, { items: [{ id: it, received_qty: 53, damaged_qty: 1 }] }, { result: 'Approved' }, { items: [{ id: it, code: 'FLOW-1' }] }, {}, {}, {}, {}]) ok(await a(b));
  const stock = ok(await call('admin', 'GET', `/crud/wms_stock?warehouse_id=${ctx.wh}`)).rows;
  const sum = (s) => stock.filter((x) => x.status === s).reduce((n, x) => n + x.quantity, 0);
  assert.deepEqual([sum('Available'), sum('On Hold'), sum('Damaged')], [50, 3, 1]);
  const mine = ok(await call('cust1', 'GET', '/customer/discrepancies')); assert.deepEqual(mine.map((d) => d.kind).sort(), ['damaged', 'excess']);
  ok(await call('cust1', 'POST', `/customer/discrepancies/${mine[0].id}/acknowledge`, {}));
  for (const d of mine) ok(await call('admin', 'POST', `/discrepancies/${d.id}/resolve`, { disposition: 'accept' }));
  assert.equal(ok(await call('admin', 'GET', `/bookings/${ctx.b}`)).status, 'ACTIVE');
});

test('W4. ledger is immutable; large adjustments need a second person; holds need a supervisor; retries post once', async () => {
  const [mv] = await sql('SELECT id FROM wms_movements LIMIT 1');
  assert.equal((await call('admin', 'PUT', `/crud/wms_movements/${mv.id}`, { quantity: 999 })).status, 403);
  assert.equal((await call('admin', 'DELETE', `/crud/wms_movements/${mv.id}`)).status, 403);
  const row = ok(await call('admin', 'GET', `/crud/wms_stock?warehouse_id=${ctx.wh}&status=Available&sort=quantity&dir=desc`)).rows[0]; ctx.stock = row.id;
  assert.equal((await call('admin', 'DELETE', `/crud/wms_stock/${row.id}`)).status, 403);
  ok(await call('admin', 'POST', '/crud/wms_settings', { skey: 'dual_approval_units', svalue: '10' }), 201);
  const p = ok(await call('admin', 'POST', `/inventory/${row.id}/adjust`, { delta: -20, reason: 'count variance' }));
  assert.equal(p.pending_approval, true); assert.equal(p.quantity, row.quantity, 'nothing posted yet');
  assert.equal((await call('admin', 'POST', `/adjustments/${p.adjustment_id}/decide`, { approve: true })).status, 403, 'not your own');
  ok(await call('admin2', 'POST', `/adjustments/${p.adjustment_id}/decide`, { approve: false }));
  ok(await call('op', 'POST', `/inventory/${row.id}/adjust`, { status: 'On Hold', reason: 'QA check' }));
  assert.equal((await call('op', 'POST', `/inventory/${row.id}/adjust`, { status: 'Available', reason: 'fine now' })).status, 403, 'operator cannot lift a hold');
  ok(await call('admin', 'POST', `/inventory/${row.id}/adjust`, { status: 'Available', reason: 'QA passed' }));
  const key = { 'idempotency-key': 'adj-1' };
  const a = ok(await call('admin', 'POST', `/inventory/${row.id}/adjust`, { delta: -2, reason: 'breakage' }, key));
  const again = ok(await call('admin', 'POST', `/inventory/${row.id}/adjust`, { delta: -2, reason: 'breakage' }, key));
  assert.equal(again.quantity, a.quantity); assert.equal(a.quantity, row.quantity - 2);
});

test('W5. release needs a verified collector and the right handover code; held stock is not dispatched', async () => {
  const col = ok(await call('cust1', 'POST', '/customer/collectors', { name: 'Jean', id_number: 'ID-7', status: 'Verified' }), 201);
  assert.equal(col.status, 'Pending');
  const body = { warehouse_id: ctx.wh, customer_id: ctx.c1, collector_id: col.id, items: [{ product_id: ctx.prod, requested_qty: 5 }] };
  assert.equal((await call('admin', 'POST', '/dispatches', body)).status, 409, 'unverified collector');
  ok(await call('admin', 'POST', `/collectors/${col.id}/status`, { status: 'Verified' }));
  const d = ok(await call('admin', 'POST', '/dispatches', body), 201); const a = (b = {}) => call('admin', 'POST', `/dispatches/${d.id}/advance`, b);
  for (const b of [{}, {}, {}, {}, {}, {}, { qc_passed: true }, {}, {}, { vehicle_no: 'T1', driver_name: 'Paul' }, {}]) ok(await a(b));
  assert.equal((await call('cust2', 'POST', `/customer/dispatches/${d.id}/release-code`)).status, 404);
  const { release_code: code } = ok(await call('cust1', 'POST', `/customer/dispatches/${d.id}/release-code`));
  assert.equal((await a({ release_code: '000000' })).status, 409);
  assert.equal((await sql("SELECT COUNT(*) n FROM wms_alerts WHERE ref_type='dispatch' AND ref_id=:i", { i: d.id }))[0].n, 1, 'failed attempt alerted');
  assert.equal('release_code_hash' in ok(await call('admin', 'GET', `/dispatches/${d.id}`)), false);
  assert.equal(ok(await a({ release_code: code })).delivery_status, 'In Transit');
});

test('W6. temperature breach holds affected lots; resent device events are processed once', async () => {
  const s = ok(await call('admin', 'POST', '/crud/wms_sensors', { sensor_code: 'FLOW-S', warehouse_id: ctx.wh, location_id: ctx.bin, temp_max: 8 }), 201);
  const dev = ok(await call('admin', 'POST', '/devices/register', { device_code: 'FLOW-D', dtype: 'Temperature Sensor', warehouse_id: ctx.wh }), 201);
  await models.sequelize.query('UPDATE wms_sensors SET device_id=:d WHERE id=:i', { replacements: { d: dev.id, i: s.id } });
  const send = () => call(null, 'POST', '/ingest/sensor', { device_code: 'FLOW-D', temperature: 20, event_id: 'e-1' }, { 'x-device-token': dev.device_token });
  ok(await send(), 202); assert.equal(ok(await send(), 202).duplicate, true);
  assert.equal((await sql('SELECT COUNT(*) n FROM wms_readings WHERE sensor_id=:i', { i: s.id }))[0].n, 1);
  assert.equal((await sql("SELECT COUNT(*) n FROM wms_stock WHERE location_id=:l AND quantity>0 AND status='Available'", { l: ctx.bin }))[0].n, 0);
});

test('W7. deposit is applied to the invoice; closure is blocked until stock, claims and money are settled', async () => {
  let r = await call('admin', 'POST', `/bookings/${ctx.b}/close`); assert.equal(r.status, 409); assert.match(r.error.message, /still in stock/);
  assert.equal((await call('admin', 'POST', `/warehouses/${ctx.wh}/status`, { status: 'Inactive' })).status, 409, 'warehouse closure blocked');
  const inv = ok(await call('admin', 'POST', '/billing/generate', { customer_id: ctx.c1, warehouse_id: ctx.wh, period_start: day(0), period_end: day(0) }), 201);
  assert.equal(inv.status, 'Paid'); assert.equal(inv.outstanding, 0); assert.equal(inv.payments[0].method, 'Deposit');
  const claim = ok(await call('cust1', 'POST', '/customer/claims', { booking_id: ctx.b, kind: 'damage', description: 'One box crushed' }), 201);
  assert.equal((await call('admin', 'POST', `/claims/${claim.id}/status`, { status: 'RESOLVED' })).status, 409);
  for (const status of ['EVIDENCE_PENDING', 'CUSTOMER_REVIEW', 'APPROVED', 'RESOLVED']) ok(await call('admin', 'POST', `/claims/${claim.id}/status`, { status, resolution: 'agreed' }));
  // empty the warehouse through approved movements only
  for (const x of ok(await call('admin', 'GET', `/crud/wms_stock?warehouse_id=${ctx.wh}&per_page=200`)).rows.filter((s) => s.quantity > 0)) {
    const p = ok(await call('admin', 'POST', `/inventory/${x.id}/adjust`, { delta: -x.quantity, reason: 'returned to owner' }));
    if (p.pending_approval) ok(await call('admin2', 'POST', `/adjustments/${p.adjustment_id}/decide`, { approve: true }));
  }
  r = await call('admin', 'POST', `/bookings/${ctx.b}/close`); assert.match(r.error.message, /unused deposit/);
  const bal = ok(await call('admin', 'GET', `/bookings/${ctx.b}`)).deposit_balance;
  ok(await call('admin', 'POST', `/bookings/${ctx.b}/refund`, { amount: bal, reason: 'unused deposit' }));
  assert.equal(ok(await call('admin', 'POST', `/bookings/${ctx.b}/close`)).status, 'CLOSED');
  const set = ok(await call('admin', 'POST', '/settlements', { warehouse_id: ctx.wh, period_start: day(0), period_end: day(0), margin_pct: 20 }), 201);
  assert.equal(Number(set.margin) + Number(set.payable), Number(set.gross));
  ok(await call('admin', 'POST', `/settlements/${set.id}/status`, { status: 'REVIEW' }));
  assert.equal((await call('admin', 'POST', `/settlements/${set.id}/status`, { status: 'APPROVED' })).status, 403);
  ok(await call('admin2', 'POST', `/settlements/${set.id}/status`, { status: 'APPROVED' }));
});
