'use strict';
// Quote-required bookings: submit -> quote request -> staff prices -> customer accepts -> invoice paid -> booking Confirmed; tiered cancellation fees.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') {
  throw new Error('These tests create records. Run them with `npm test` (isolated SQLite) - refusing to write to the configured database.');
}
process.env.APP_ENV = process.env.APP_ENV || 'local';
process.env.BIDDING_FLOW = 'admin';   // fixed tariff / admin quote flow; the default transporter-bidding flow is covered by bidding.test.js and road_auto_flow.test.js
const app = require('../../src/app');
const models = require('../../src/models');

let server; let base; let A; let B;
async function api(method, path, { body, token } = {}) {
  const res = await fetch(`${base}/api/v1${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
const run = (q, r = {}) => models.sequelize.query(q, { replacements: r });
const stamp = Date.now().toString().slice(-6);
const days = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
async function register(type, n) {
  const r = await api('POST', '/auth/register', { body: { name: `Flow ${n}`, phone: `+23768${stamp}${n}`, email: `f${n}${stamp}@example.com`, password: 'Passw0rd!x', account_type: type } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.data.access_token;
}
const D = (id) => `/customer/bookings/drafts/${id}`;

test.before(async () => {
  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
  A = await register('individual', 1); B = await register('company', 2);
  await run("INSERT INTO tariffs (route, distance_km, vehicle_class, base_rate, per_km, valid_from, status, created_at, updated_at) VALUES ('Douala → Yaoundé', 240, 'Heavy', 100000, 500, :d, 'Active', :t, :t)", { d: days(-5), t: new Date() });
});
test.after(() => server.close());

async function submitDraft(token, fixedPricing) {
  const c = await api('POST', '/customer/bookings/drafts', { token, body: { service: 'domestic_road_freight_ftl', origin: 'Douala', destination: 'Yaoundé', pickup_address: 'Bonabéri', delivery_address: 'Mvan' } }); assert.equal(c.status, 201, JSON.stringify(c.body)); const id = c.body.data.id;
  await api('PATCH', D(id), { token, body: { pickup_contact_name: 'S', pickup_contact_phone: '+237600000001', delivery_contact_name: 'R', delivery_contact_phone: '+237600000002' } });
  await api('PUT', `${D(id)}/cargo`, { token, body: { category: 'food', nature: 'bagged', description: 'Rice bags', weight_kg: 9000, quantity: 9 } });
  await api('PUT', `${D(id)}/vehicle`, { token, body: { vehicle_class: 'heavy' } }); await api('PUT', `${D(id)}/schedule`, { token, body: { pickup_date: days(3), slot: '08:00-10:00' } });
  await api('PUT', `${D(id)}/handling`, { token, body: { loading: 'dock', unloading: 'forklift' } });
  if (!fixedPricing) await run("UPDATE tariffs SET status = 'Draft'");        // pricing no longer fixed for this route
  const r = await api('POST', `${D(id)}/submit`, { token }); if (!fixedPricing) await run("UPDATE tariffs SET status = 'Active'"); return r;
}

test('fixed pricing: no quote, requires_quote false', async () => {
  const r = await submitDraft(A, true); assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.data.requires_quote, false); assert.equal(r.body.data.quote_id, null);
  const d = await api('GET', `/customer/bookings/${r.body.data.id}`, { token: A }); assert.equal(d.body.data.requires_quote, false); assert.equal(d.body.data.quote, null);
});

test('manual pricing: quote request is created, priced by staff, accepted, paid -> booking Confirmed', async () => {
  const r = await submitDraft(A, false); assert.equal(r.status, 201, JSON.stringify(r.body)); const bk = r.body.data;
  assert.equal(bk.requires_quote, true); assert.ok(bk.quote_id); assert.equal(bk.quote.status, 'Under Review');
  assert.equal(Number((await models.sequelize.query('SELECT COUNT(*) n FROM invoices WHERE booking_id=:b AND deleted_at IS NULL', { replacements: { b: bk.id }, type: 'SELECT' }))[0].n), 0, 'quotation-required bookings do not receive an invoice until priced and accepted');
  const list = await api('GET', '/quotes', { token: A }); const qt = list.body.data.items.find((x) => x.id === bk.quote_id); assert.ok(qt, 'quote is in GET /quotes');
  assert.equal(qt.status, 'Under Review'); assert.equal(qt.booking_id, bk.id); assert.equal(qt.booking_no, bk.number); assert.equal(qt.origin, 'Douala'); assert.equal(qt.destination, 'Yaoundé'); assert.equal(qt.cargo.description, 'Rice bags'); assert.equal(qt.currency, 'XAF');
  assert.equal((await api('GET', '/quotes', { token: B })).body.data.items.length, 0, 'other customers do not see it');
  const det = await api('GET', `/customer/bookings/${bk.id}`, { token: A }); assert.equal(det.body.data.requires_quote, true); assert.equal(det.body.data.quote_id, bk.quote_id);
  assert.equal((await api('POST', `/quotes/${bk.quote_id}/accept`, { token: A })).status, 409, 'not priced yet');
  await run("UPDATE quotations SET amount = 300000, status = 'Approved' WHERE id = :i", { i: bk.quote_id });                // staff prices the quote
  const ac = await api('POST', `/quotes/${bk.quote_id}/accept`, { token: A }); assert.equal(ac.status, 200, JSON.stringify(ac.body));
  const after = (await api('GET', `/customer/bookings/${bk.id}`, { token: A })).body.data; assert.equal(after.status, 'Approved'); assert.equal(Number(after.amount), 300000);
  const [inv] = await models.sequelize.query('SELECT id, amount FROM invoices WHERE booking_id = :b', { replacements: { b: bk.id }, type: 'SELECT' }); assert.equal(Number(inv.amount), 300000);
  const pay = await api('POST', '/payments/intents', { token: A, body: { invoice_id: inv.id, method: 'mobile_money' } }); assert.ok([200, 201, 422].includes(pay.status), JSON.stringify(pay.body));
  const Billing = require('../../src/services/Billing'); const t = new Date();
  await run("INSERT INTO payments (number, invoice_id, customer_id, method, amount, fee, paid_on, status, created_at, updated_at) SELECT 'TXN-QF1', id, customer_id, 'Cash', 100000, 0, :d, 'Success', :t, :t FROM invoices WHERE id = :i", { d: days(0), t, i: inv.id });
  await Billing.recalc(await models.Invoice.findByPk(inv.id)); assert.equal((await api('GET', `/customer/bookings/${bk.id}`, { token: A })).body.data.status, 'Approved', 'part payment does not confirm');
  await run("INSERT INTO payments (number, invoice_id, customer_id, method, amount, fee, paid_on, status, created_at, updated_at) SELECT 'TXN-QF2', id, customer_id, 'Cash', 200000, 0, :d, 'Success', :t, :t FROM invoices WHERE id = :i", { d: days(0), t, i: inv.id });
  await Billing.recalc(await models.Invoice.findByPk(inv.id)); assert.equal((await api('GET', `/customer/bookings/${bk.id}`, { token: A })).body.data.status, 'Confirmed', 'full payment confirms the booking');
  const pol = (await api('GET', `/bookings/${bk.id}/cancellation-policy`, { token: A })).body.data;       // confirmed, paid 300000 -> 10% fee
  assert.equal(pol.tier, 'confirmed'); assert.equal(pol.fee_percent, 10); assert.equal(pol.fee_minor, 30000); assert.equal(pol.refund_minor, 270000); assert.match(pol.fee_policy, /10%/);
});

test('tiered cancellation fee by stage; unpaid = 0; delivered not allowed', async () => {
  const r = await submitDraft(A, true); assert.equal(r.status, 201); const id = r.body.data.id; const amount = Number(r.body.data.amount); assert.ok(amount > 0);
  const pol = async () => (await api('GET', `/bookings/${id}/cancellation-policy`, { token: A })).body.data; const t = new Date();
  let p = await pol(); assert.equal(p.tier, 'before_confirmation'); assert.equal(p.fee_percent, 0); assert.equal(p.fee_minor, 0); assert.equal(p.refund_minor, 0); assert.equal(p.can_request_cancellation, true);
  await run("UPDATE bookings SET status = 'Confirmed' WHERE id = :i", { i: id }); p = await pol(); assert.equal(p.tier, 'confirmed'); assert.equal(p.fee_minor, 0, 'unpaid -> no fee'); assert.equal(p.refund_minor, 0); assert.match(p.fee_policy, /10%/);
  const cid = (await models.sequelize.query('SELECT customer_id FROM bookings WHERE id = :i', { replacements: { i: id }, type: 'SELECT' }))[0].customer_id;
  await run("INSERT INTO invoices (number, customer_id, booking_id, issued_on, due_on, amount, paid, created_at, updated_at) VALUES ('INV-TIER1', :c, :b, :d, :d, :a, :a, :t, :t)", { c: cid, b: id, d: days(0), a: amount, t });
  p = await pol(); assert.equal(p.fee_minor, Math.round(amount * 0.10)); assert.equal(p.refund_minor, amount - Math.round(amount * 0.10)); assert.equal(p.currency, 'XAF');
  await run("INSERT INTO shipments (number, booking_id, customer_id, service, origin, destination, status, created_at, updated_at) VALUES ('SH-TIER1', :b, :c, 'Road', 'Douala', 'Yaoundé', 'In Transit', :t, :t)", { b: id, c: cid, t });
  p = await pol(); assert.equal(p.tier, 'dispatched'); assert.equal(p.fee_minor, Math.round(amount * 0.25)); assert.equal(p.can_request_cancellation, true); assert.match(p.fee_policy, /25%/);
  process.env.CANCELLATION_FEE_PERCENT_DISPATCHED = '30'; p = await pol(); assert.equal(p.fee_minor, Math.round(amount * 0.30), 'percentages come from env'); delete process.env.CANCELLATION_FEE_PERCENT_DISPATCHED;
  await run("UPDATE shipments SET status = 'Delivered' WHERE number = 'SH-TIER1'"); p = await pol(); assert.equal(p.can_request_cancellation, false); assert.match(p.reason, /delivered|completed/i); assert.equal(p.fee_minor, null);
});
