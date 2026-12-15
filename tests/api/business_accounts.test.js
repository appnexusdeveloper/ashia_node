'use strict';
// Business account controls: duplicate registration, approval/suspension, credit limit enforcement, audit trail, routes registered.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
const X = require('../../src/services/OrderEngine');
const BA = require('../../src/services/BusinessAccounts');

const stamp = Date.now().toString().slice(-7); const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const run = (q, r = {}) => models.sequelize.query(q, { replacements: r });
const mkCustomer = async (n) => { const code = `BT-${stamp}${n}`; await run("INSERT INTO customers (code, name, kyc_status, status, created_at, updated_at) VALUES (:c,:n,'Pending','Active',:t,:t)", { c: code, n: `Biz ${n}`, t: new Date() }); return (await X.one('SELECT id FROM customers WHERE code=:c', { c: code })).id; };
const prof = (reg) => ({ category: 'construction_company', business_name: 'Acme Build', reg_no: reg, payment_terms: 'Net 30' });
let seq = 0;
const order = (cid) => X.createTransport(cid, { category: 'construction', pickup: `Douala ${++seq}`, dropoff: 'Yaounde', scheduled_date: day(2), quantity: 10, unit: 'ton', material: 'Cement' }, null);
let server, base;

test('duplicate registration numbers are rejected across customers (format-insensitive)', async () => {
  const a = await mkCustomer(1); const b = await mkCustomer(2);
  await X.saveProfile(a, prof(`RC/DLA/${stamp}`));
  await assert.rejects(X.saveProfile(b, prof(`rc-dla-${stamp}`)), /already exists/);
  await X.saveProfile(a, { ...prof(`RC/DLA/${stamp}`), business_name: 'Acme Build Ltd' }); // own record can be re-saved
});

test('approve, suspend (blocks orders), reactivate, with audit trail', async () => {
  const c = await mkCustomer(3); await X.saveProfile(c, prof(`RC/YDE/${stamp}`)); const u = { id: null };
  let p = await BA.setStatus(c, 'approve', '', u); assert.ok(p.approved_at); await assert.rejects(BA.setStatus(c, 'approve', '', u), /already approved/);
  await assert.rejects(BA.setStatus(c, 'suspend', '', u), (e) => JSON.stringify(e.errors || e.fieldErrors || {}).includes('reason'));
  p = await BA.setStatus(c, 'suspend', 'Unpaid invoices', u); assert.equal(p.status, 'Suspended');
  await assert.rejects(order(c), /not active/);
  await BA.setStatus(c, 'reactivate', '', u); assert.ok((await order(c)).ref);
  const d = await BA.detail(c); assert.deepEqual(d.audit.map((x) => x.action).reverse(), ['approve', 'suspend', 'reactivate']);
});

test('credit limit is enforced when charges are set, and cannot drop below outstanding', async () => {
  const c = await mkCustomer(4); await X.saveProfile(c, prof(`RC/BFN/${stamp}`)); const u = { id: null };
  await assert.rejects(BA.setCredit(c, { credit_limit: -5 }), (e) => JSON.stringify(e.errors || e.fieldErrors || {}).includes('zero or more'));
  await BA.setCredit(c, { credit_limit: 1000, credit_period_days: 30 }, u);
  const o1 = await order(c); await X.setCharges(await X.one('SELECT * FROM transport_orders WHERE id=:i', { i: o1.id }), { amount: 700 }, u);
  const o2 = await order(c); const row2 = await X.one('SELECT * FROM transport_orders WHERE id=:i', { i: o2.id });
  await assert.rejects(X.setCharges(row2, { amount: 400 }, u), /Credit limit exceeded/);
  await X.setCharges(row2, { amount: 300 }, u);
  await assert.rejects(BA.setCredit(c, { credit_limit: 500 }, u), /below the current outstanding/);
  assert.equal(await BA.outstanding(c), 1000);
});

test('new account-control routes are registered (auth required, not 404)', async () => {
  server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`;
  for (const [m, p] of [['GET', '/admin/orders-api/business/customers/1'], ['POST', '/admin/orders-api/business/customers/1/status'], ['POST', '/admin/orders-api/business/customers/1/credit']]) {
    const r = await fetch(base + p, { method: m, redirect: 'manual', headers: { accept: 'application/json' } }); assert.notEqual(r.status, 404, `${m} ${p}`);
  }
  server.close();
});
