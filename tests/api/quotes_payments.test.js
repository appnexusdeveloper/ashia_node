'use strict';
// Customer app quotes (request/accept/decline/negotiate/revision), booking change requests and payments.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') {
  throw new Error('These tests create records. Run them with `npm test` (isolated SQLite) - refusing to write to the configured database.');
}
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');

let server; let base; let A; let B; let custA;
async function api(method, path, { body, token } = {}) {
  const res = await fetch(`${base}/api/v1${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
const run = (q, r = {}) => models.sequelize.query(q, { replacements: r });
const sql = (q, r = {}) => models.sequelize.query(q, { replacements: r, type: 'SELECT' });
const stamp = Date.now().toString().slice(-6);
const days = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
async function register(type, n) {
  const r = await api('POST', '/auth/register', { body: { name: `QP ${n}`, phone: `+23769${stamp}${n}`, email: `q${n}${stamp}@example.com`, password: 'Passw0rd!x', account_type: type } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.data.access_token;
}

test.before(async () => {
  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
  A = await register('individual', 1); B = await register('company', 2);
  await api('GET', '/customer/profile', { token: A }); await api('GET', '/customer/profile', { token: B });
  [custA] = await sql("SELECT id FROM customers WHERE name='QP 1'");
  const t = new Date();
  for (const [cls, base_, perKm] of [['Heavy', 100000, 500], ['Medium', 60000, 350]]) {
    await run("INSERT INTO tariffs (route, distance_km, vehicle_class, base_rate, per_km, valid_from, status, created_at, updated_at) VALUES ('Douala → Bafoussam', 250, :c, :b, :p, :d, 'Active', :t, :t)", { c: cls, b: base_, p: perKm, d: days(-3), t });
  }
});
test.after(() => server.close());

test('quotes: request, list, options, accept/decline/negotiate/revision rules, ownership', async () => {
  const bad = { service: 'air_freight', origin: 'Douala', destination: 'Douala' };
  assert.equal((await api('POST', '/quotes', { token: A, body: {} })).status, 422);
  assert.equal((await api('POST', '/quotes', { token: A, body: bad })).status, 422);
  assert.equal((await api('POST', '/quotes', { token: A, body: { service: 'domestic_road_freight_ftl', origin: 'Douala', destination: 'Libreville', vehicle_class: 'light' } })).status, 422);   // no tariff

  const priced = await api('POST', '/quotes', { token: A, body: { service: 'domestic_road_freight_ftl', origin: 'Douala', destination: 'Bafoussam', vehicle_class: 'heavy', addons: ['insurance'], notes: 'Urgent' } });
  assert.equal(priced.status, 201, JSON.stringify(priced.body)); assert.equal(priced.body.data.status, 'Quoted'); assert.equal(priced.body.data.amount, 100000 + 500 * 250 + 15000);
  const manual = await api('POST', '/quotes', { token: A, body: { service: 'air_freight', origin: 'Douala', destination: 'Paris' } });
  assert.equal(manual.body.data.status, 'Under Review'); assert.equal(manual.body.data.amount, 0);

  assert.equal((await api('GET', '/quotes', { token: A })).body.data.meta.total, 2);
  assert.equal((await api('GET', '/quotes?status=Pending', { token: A })).body.data.items.length, 1);
  assert.equal((await api('GET', '/quotes', { token: B })).body.data.meta.total, 0);
  assert.equal((await api('GET', `/quotes/${priced.body.data.id}`, { token: B })).status, 404);
  assert.equal((await api('GET', `/quotes/${priced.body.data.id}`, { token: A })).body.data.events[0].note, 'Urgent');
  const opts = await api('GET', `/quotes/${priced.body.data.id}/options`, { token: A });
  assert.deepEqual(opts.body.data.vehicle_options.map((o) => o.vehicle_class), ['medium', 'heavy']);

  assert.equal((await api('POST', `/quotes/${manual.body.data.id}/accept`, { token: A })).status, 409);          // unpriced
  assert.equal((await api('POST', `/quotes/${priced.body.data.id}/accept`, { token: B })).status, 404);
  assert.equal((await api('POST', `/quotes/${priced.body.data.id}/negotiate`, { token: A, body: { offered_amount: 999999999 } })).status, 422);   // not lower
  assert.equal((await api('POST', `/quotes/${priced.body.data.id}/revision`, { token: A, body: {} })).status, 422);
  const neg = await api('POST', `/quotes/${priced.body.data.id}/negotiate`, { token: A, body: { offered_amount: 200000, note: 'Repeat client' } });
  assert.equal(neg.body.data.status, 'Under Review');
  assert.equal((await api('POST', `/quotes/${priced.body.data.id}/accept`, { token: A })).status, 409);          // back with the team

  const q2 = await api('POST', '/quotes', { token: A, body: { service: 'domestic_road_freight_ftl', origin: 'Bafoussam', destination: 'Douala', vehicle_class: 'medium' } });
  const acc = await api('POST', `/quotes/${q2.body.data.id}/accept`, { token: A });
  assert.equal(acc.body.data.status, 'Accepted');
  assert.equal((await api('POST', `/quotes/${q2.body.data.id}/accept`, { token: A })).status, 409);
  assert.equal((await api('POST', `/quotes/${q2.body.data.id}/decline`, { token: A })).status, 409);

  await run("UPDATE quotations SET valid_until=:d WHERE id=:i", { d: days(-1), i: manual.body.data.id }); await run("UPDATE quotations SET status='Approved', amount=500 WHERE id=:i", { i: manual.body.data.id });
  assert.equal((await api('POST', `/quotes/${manual.body.data.id}/accept`, { token: A })).status, 409);          // expired
  assert.equal((await api('POST', `/quotes/${manual.body.data.id}/decline`, { token: A, body: { reason: 'Too late' } })).body.data.status, 'Declined');
});

test('booking cancel / modify / reschedule create admin change requests', async () => {
  await run("INSERT INTO bookings (number, customer_id, service, origin, destination, pickup_date, amount, status, created_at, updated_at) VALUES (:n,:c,'Road Freight FTL','Douala','Yaoundé',:d,1000,'Approved',:t,:t)", { n: `BKG-QP${stamp}`, c: custA.id, d: days(5), t: new Date() });
  const [bk] = await sql('SELECT id FROM bookings WHERE number=:n', { n: `BKG-QP${stamp}` });
  assert.equal((await api('POST', `/bookings/${bk.id}/cancel`, { token: A, body: {} })).status, 422);
  assert.equal((await api('POST', `/bookings/${bk.id}/cancel`, { token: B, body: { reason: 'x' } })).status, 404);
  assert.equal((await api('POST', `/bookings/${bk.id}/reschedule`, { token: A, body: { new_date: days(-1) } })).status, 422);
  const rs = await api('POST', `/bookings/${bk.id}/reschedule`, { token: A, body: { new_date: days(9), reason: 'Truck delay' } });
  assert.equal(rs.status, 201); assert.equal(rs.body.data.change_type, 'Reschedule'); assert.equal(rs.body.data.reason, 'Truck delay'); assert.equal(rs.body.data.new_date, days(9));
  assert.equal((await api('POST', `/bookings/${bk.id}/cancel`, { token: A, body: { reason: 'Changed plans' } })).status, 409);   // open request exists
  await run("UPDATE booking_changes SET status='Approved' WHERE booking_id=:b", { b: bk.id });
  await run("UPDATE booking_modifications SET status='Approved' WHERE booking_id=:b", { b: bk.id }); await run("UPDATE bookings SET status='Approved' WHERE id=:b AND status LIKE 'Modification%'", { b: bk.id });   // the admin side was decided too
  const cn = await api('POST', `/bookings/${bk.id}/cancel`, { token: A, body: { reason: 'Changed plans' } });
  assert.equal(cn.status, 201); assert.equal(cn.body.data.change_type, 'Cancellation'); assert.equal(cn.body.data.status, 'Requested');
  await run("UPDATE bookings SET status='Rejected' WHERE id=:b", { b: bk.id });
  await run("UPDATE booking_changes SET status='Approved' WHERE booking_id=:b", { b: bk.id });
  assert.equal((await api('POST', `/bookings/${bk.id}/modify`, { token: A, body: { reason: 'More cargo' } })).status, 409);       // rejected booking
});

test('payments: methods, intent validation, duplicate guard, retry and receipt rules', async () => {
  assert.deepEqual((await api('GET', '/payments/methods')).body.data.filter((m) => m.id !== 'wallet').map((m) => m.id), ['mobile_money', 'upi', 'card', 'bank_transfer']);
  const t = new Date();
  await run('INSERT INTO invoices (number, customer_id, issued_on, due_on, amount, paid, created_at, updated_at) VALUES (:n,:c,:i,:d,1000,200,:t,:t)', { n: `INV-QP${stamp}`, c: custA.id, i: days(-2), d: days(10), t });
  const [inv] = await sql('SELECT id FROM invoices WHERE number=:n', { n: `INV-QP${stamp}` });
  const body = (o) => ({ token: A, body: { invoice_id: inv.id, method: 'mobile_money', ...o } });
  assert.equal((await api('POST', '/payments/intents', { token: A, body: {} })).status, 404);
  assert.equal((await api('POST', '/payments/intents', { token: B, body: { invoice_id: inv.id, method: 'card' } })).status, 404);   // not B's invoice
  assert.equal((await api('POST', '/payments/intents', body({ method: 'bitcoin' }))).status, 422);
  assert.equal((await api('POST', '/payments/intents', body({ amount: 0 }))).status, 422);
  assert.equal((await api('POST', '/payments/intents', body({ amount: 801 }))).status, 422);   // > balance 800
  const pi = await api('POST', '/payments/intents', body({ amount: 300 }));
  assert.equal(pi.status, 201, JSON.stringify(pi.body)); assert.equal(pi.body.data.status, 'Pending'); assert.equal(pi.body.data.method, 'Mobile Money');
  const [{ paid }] = await sql('SELECT paid FROM invoices WHERE id=:i', { i: inv.id }); assert.equal(Number(paid), 200);   // an intent never marks money received
  assert.equal((await api('POST', '/payments/intents', body({}))).status, 409);                // one open payment per invoice
  const id = pi.body.data.id;
  assert.equal((await api('GET', `/payments/${id}`, { token: B })).status, 404);
  assert.equal((await api('GET', `/payments/${id}`, { token: A })).body.data.number, pi.body.data.number);
  assert.equal((await api('POST', `/payments/${id}/retry`, { token: A })).status, 409);        // not failed
  assert.equal((await api('GET', `/customer/payments/${id}/receipt`, { token: A })).status, 409);   // not successful
  await run("UPDATE payments SET status='Failed' WHERE id=:i", { i: id });
  assert.equal((await api('POST', `/payments/${id}/retry`, { token: A })).body.data.status, 'Pending');
  await run("UPDATE payments SET status='Success' WHERE id=:i", { i: id });
  const rc = await api('GET', `/customer/payments/${id}/receipt`, { token: A });
  assert.equal(rc.status, 200); assert.equal(rc.body.data.payment.amount, 300); assert.equal(rc.body.data.invoice.total, 1000);
  assert.equal((await api('GET', `/customer/payments/${id}/receipt`, { token: B })).status, 404);
});
