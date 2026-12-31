'use strict';
// Test-mode payments: declarations, on-demand invoice for an Approved booking, instant fake settlement, method fields.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local'; process.env.PAYMENT_MODE = 'fake';
const app = require('../../src/app');
const models = require('../../src/models');
let server; let base; let A;
async function api(method, path, { body, token } = {}) {
  const res = await fetch(`${base}/api/v1${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
const sql = (q, r = {}) => models.sequelize.query(q, { replacements: r, type: 'SELECT' });
const stamp = Date.now().toString().slice(-6);
test.before(async () => {
  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
  const r = await api('POST', '/auth/register', { body: { name: 'Pay Test', phone: `+23769${stamp}1`, email: `p${stamp}@example.com`, password: 'Passw0rd!x', account_type: 'individual' } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); A = r.body.data.access_token;
});
test.after(() => server.close());
// Test mode takes payment from the test wallet only, so each payment below is funded first.
const fund = async (amount) => { const r = await api('POST', '/customer/wallet/test-topup', { token: A, body: { amount } }); assert.ok(r.status < 300, JSON.stringify(r.body)); };

test('methods expose code/label/sub_label/icon/is_enabled plus id/name; test mode offers only the wallet', async () => {
  const anon = (await api('GET', '/payments/methods')).body.data; assert.deepEqual(anon.map((x) => x.code), ['wallet']); assert.equal(anon[0].is_enabled, false);
  await fund(1000);
  const m = (await api('GET', '/payments/methods', { token: A })).body.data[0];
  assert.deepEqual([m.id, m.name, m.label, m.icon, m.is_enabled, m.mode], ['wallet', 'Wallet', 'Wallet', 'wallet', true, 'test']);
});

test('approved booking without invoice: declaration, then fake payment settles it', async () => {
  await api('GET', '/customer/bookings', { token: A });   // ensures the customer profile exists
  const [cu] = await sql('SELECT id c FROM customers ORDER BY id DESC LIMIT 1');
  const t = new Date();
  await models.sequelize.query("INSERT INTO bookings (number, customer_id, pickup_date, service, origin, destination, status, amount, currency, created_at, updated_at) VALUES (:n,:c,:t,'Road','Douala','Yaoundé','Approved',5,'XAF',:t,:t)", { replacements: { n: `BKG-FP${stamp}`, c: cu.c, t } });
  const [bk] = await sql('SELECT id FROM bookings WHERE number=:n', { n: `BKG-FP${stamp}` });
  assert.equal((await api('POST', `/customer/bookings/${bk.id}/declarations`, { token: A, body: { accepted: false } })).status, 422);
  const d = await api('POST', `/customer/bookings/${bk.id}/declarations`, { token: A, body: { accepted: true } }); assert.equal(d.status, 201, JSON.stringify(d.body));
  assert.equal((await api('POST', '/payments/intents', { token: A, body: { booking_id: String(bk.id), method: 'mobile_money' } })).status, 422, 'test mode: wallet only');
  await fund(1000);
  const p = await api('POST', '/payments/intents', { token: A, body: { booking_id: String(bk.id), method: 'wallet' } });
  assert.equal(p.status, 201, JSON.stringify(p.body)); assert.equal(p.body.data.status, 'succeeded'); assert.equal(p.body.data.payment_status, 'Paid'); assert.equal(p.body.data.test_payment, true);
  const [inv] = await sql('SELECT amount, paid FROM invoices WHERE booking_id=:b', { b: bk.id }); assert.equal(Number(inv.paid), Number(inv.amount));
  assert.equal(p.body.data.currency, 'XAF'); assert.equal(p.body.data.booking_id, bk.id);
  const g = await api('GET', `/payments/${p.body.data.id}`, { token: A }); assert.equal(g.body.data.currency, 'XAF'); assert.equal(g.body.data.booking_id, bk.id);
  const b = await api('GET', `/customer/bookings/${bk.id}`, { token: A }); assert.equal(b.body.data.payment_status, 'FULLY_PAID'); assert.equal(b.body.data.status, 'Confirmed');
  assert.equal(b.body.data.amount_paid, 5); assert.equal(b.body.data.balance_due, 0); assert.ok(b.body.data.last_paid_at); assert.equal(b.body.data.payments.length, 1); assert.equal(b.body.data.payments[0].number, p.body.data.number); assert.equal(b.body.data.payments[0].currency, 'XAF');
  const [row] = await sql('SELECT payment_status FROM bookings WHERE id=:b', { b: bk.id }); assert.equal(row.payment_status, 'Paid');
  assert.equal((await api('POST', '/payments/intents', { token: A, body: { booking_id: String(bk.id), method: 'wallet' } })).status, 409, 'already paid');
});

test('quoted quote: GET shape, accept raises invoice + approves booking, decline stores reason', async () => {
  await api('GET', '/customer/bookings', { token: A });
  const [cu] = await sql('SELECT id c FROM customers ORDER BY id DESC LIMIT 1'); const t = new Date(); const d = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10);
  await models.sequelize.query("INSERT INTO bookings (number, customer_id, pickup_date, service, origin, destination, status, amount, currency, created_at, updated_at) VALUES (:n,:c,:t,'Road','Douala','Yaoundé','Pending',0,'XAF',:t,:t)", { replacements: { n: `BKG-QQ${stamp}`, c: cu.c, t } });
  const [bk] = await sql('SELECT id FROM bookings WHERE number=:n', { n: `BKG-QQ${stamp}` });
  const mk = async (n, booking) => { await models.sequelize.query("INSERT INTO quotations (number, customer_id, service, route, amount, margin, valid_until, status, booking_id, currency, lines, created_at, updated_at) VALUES (:n,:c,'Road','Douala → Yaoundé',1000,0,:v,'Approved',:b,'XAF',:l,:t,:t)", { replacements: { n, c: cu.c, v: d, b: booking || null, l: JSON.stringify({ cargo: { description: 'X', weight_kg: 5, quantity: 1 }, line_items: [{ code: 'base', label: 'Base', amount: 1000 }] }), t } }); return (await sql('SELECT id FROM quotations WHERE number=:n', { n }))[0].id; };
  const q1 = await mk(`QT-T1${stamp}`, bk.id); const q2 = await mk(`QT-T2${stamp}`);
  const g = (await api('GET', `/quotes/${q1}`, { token: A })).body.data;
  assert.equal(g.status_label, 'Quoted'); assert.equal(g.line_items.length, 1); assert.equal(g.cargo.weight_kg, 5); assert.equal(g.requires_quote, false);
  assert.equal((await api('POST', `/quotes/${q1}/accept`, { token: A })).status, 200);
  const [inv] = await sql('SELECT amount FROM invoices WHERE booking_id=:b', { b: bk.id }); assert.equal(Number(inv.amount), 1000);
  assert.equal((await sql('SELECT status FROM bookings WHERE id=:b', { b: bk.id }))[0].status, 'Approved');
  const dc = await api('POST', `/quotes/${q2}/decline`, { token: A, body: { reason: 'Too expensive' } }); assert.equal(dc.status, 200); assert.equal(dc.body.data.status, 'Declined');
  assert.equal((await sql("SELECT note FROM quote_events WHERE quotation_id=:q AND kind='decline'", { q: q2 }))[0].note, 'Too expensive');
});

test('admin pricing turns an Under Review quote into a customer-visible Quoted quote', async () => {
  const QP = require('../../src/services/QuotePricing');
  await api('GET', '/customer/bookings', { token: A });
  const [cu] = await sql('SELECT id c FROM customers ORDER BY id DESC LIMIT 1'); const t = new Date();
  await models.sequelize.query("INSERT INTO quotations (number, customer_id, service, route, amount, margin, valid_until, status, currency, lines, created_at, updated_at) VALUES (:n,:c,'Road','Sarh → Douala',0,0,:v,'Under Review','XAF',:l,:t,:t)", { replacements: { n: `QT-PR${stamp}`, c: cu.c, v: new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10), l: JSON.stringify({ cargo: { description: 'Cotton', weight_kg: 900, quantity: 9 } }), t } });
  const [qt] = await sql('SELECT id FROM quotations WHERE number=:n', { n: `QT-PR${stamp}` });
  const before = (await api('GET', `/quotes/${qt.id}`, { token: A })).body.data; assert.equal(before.status, 'Under Review'); assert.equal(before.requires_quote, true);
  await assert.rejects(() => QP.price(qt.id, { base: 0 }, null), (e) => e.status === 422);
  const out = await QP.price(qt.id, { base: 100000, fuel: 10000, handling: 5000, valid_days: 7 }, null);
  assert.equal(out.amount, 115000 + Math.round(115000 * 0.1925)); assert.equal(out.customer_status, 'Quoted');
  const after = (await api('GET', `/quotes/${qt.id}`, { token: A })).body.data;
  assert.equal(after.status, 'Quoted'); assert.equal(after.status_label, 'Quoted'); assert.equal(after.amount, out.amount); assert.deepEqual(after.line_items.map((x) => x.code), ['base', 'fuel', 'handling', 'tax']);
  assert.ok((await api('GET', '/quotes?status=Quoted', { token: A })).body.data.items.some((x) => x.id === qt.id));
  assert.equal((await api('POST', `/quotes/${qt.id}/accept`, { token: A })).status, 200);
});

test('confirmation endpoint, paid_at timestamps and vehicle fallback', async () => {
  await api('GET', '/customer/bookings', { token: A });
  const [cu] = await sql('SELECT id c FROM customers ORDER BY id DESC LIMIT 1'); const t = new Date();
  await models.sequelize.query("INSERT INTO bookings (number, customer_id, pickup_date, service, origin, destination, status, amount, currency, load_type, created_at, updated_at) VALUES (:n,:c,:t,'Road','Douala','Kribi','Approved',2000,'XAF','FTL',:t,:t)", { replacements: { n: `BKG-CF${stamp}`, c: cu.c, t } });
  const [bk] = await sql('SELECT id FROM bookings WHERE number=:n', { n: `BKG-CF${stamp}` });
  await fund(5000);
  const p = await api('POST', '/payments/intents', { token: A, body: { booking_id: String(bk.id), method: 'wallet' } }); assert.equal(p.status, 201, JSON.stringify(p.body));
  assert.match(p.body.data.paid_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  const c = await api('GET', `/customer/bookings/${bk.id}/confirmation`, { token: A }); assert.equal(c.status, 200, JSON.stringify(c.body));
  const d = c.body.data; assert.equal(d.booking_number, `BKG-CF${stamp}`); assert.equal(d.status, 'Confirmed'); assert.equal(d.total, 2000); assert.equal(d.amount_paid, 2000); assert.equal(d.balance_due, 0);
  assert.deepEqual(d.route, { origin: 'Douala', destination: 'Kribi' }); assert.ok(d.pickup_date); assert.equal(d.vehicle, 'FTL'); assert.equal(d.receipt.receipt_no, `RCT-${p.body.data.number}`); assert.ok(d.receipt.paid_at);
  const r = (await api('GET', `/payments/${p.body.data.id}/receipt`, { token: A })).body.data; assert.ok(r.paid_at); assert.equal(r.payment.paid_at, r.paid_at);
  const det = (await api('GET', `/customer/bookings/${bk.id}`, { token: A })).body.data; assert.equal(det.vehicle, 'FTL'); assert.ok(det.payments[0].paid_at);
  assert.equal((await api('GET', '/customer/bookings/999999/confirmation', { token: A })).status, 404);
});

test('parcel_express: draft, parcel validation, then submit', async () => {
  const svc = (await api('GET', '/services')).body.data.map((s) => s.id);
  for (const id of ['parcel_express', 'warehousing', 'project_heavy', 'specialized_hazardous', 'bulk', 'sea_freight']) assert.ok(svc.includes(id), id);
  const lv = (await api('GET', '/parcel/service-levels')).body.data.map((x) => x.id); assert.deepEqual(lv, ['economy', 'standard', 'express', 'same_day']);
  const dr = await api('POST', '/customer/bookings/drafts', { token: A, body: { service: 'parcel_express', service_code: 'parcel_express', current_step: 'pickup' } }); assert.equal(dr.status, 201, JSON.stringify(dr.body));
  const P = `/customer/bookings/drafts/${dr.body.data.id}/parcel`;
  const bad = await api('PUT', P, { token: A, body: { weight_kg: 80, service_level: 'teleport' } }); assert.equal(bad.status, 422);
  for (const k of ['receiver_name', 'receiver_phone', 'category', 'weight_kg', 'dimensions.length_cm', 'service_level', 'declaration', 'origin', 'pickup_address', 'delivery_address']) assert.ok(bad.body.error.field_errors[k], k + ' ' + JSON.stringify(bad.body));
  const ok = await api('PUT', P, { token: A, body: { origin: 'Douala', destination: 'Yaoundé', pickup_address: 'Akwa', delivery_address: 'Bastos', receiver_name: 'Marie', receiver_phone: '+237677000111', category: 'documents', weight_kg: 2.5, dimensions: { length_cm: 30, width_cm: 20, height_cm: 10 }, service_level: 'express', declaration: true } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body)); assert.deepEqual(ok.body.data.sections_done, ['route', 'cargo', 'vehicle', 'schedule', 'handling']);
  const sub = await api('POST', `/customer/bookings/drafts/${dr.body.data.id}/submit`, { token: A }); assert.equal(sub.status, 201, JSON.stringify(sub.body));
});

test('parcel pricing: weight band x distance zone x service level (not the truck tariff)', async () => {
  const t = new Date();
  await models.sequelize.query("INSERT INTO tariffs (route, distance_km, vehicle_class, base_rate, per_km, valid_from, status, created_at, updated_at) VALUES (:r, 480, 'Light', 60000, 280, :d, 'Active', :t, :t)", { replacements: { r: "N'Djamena → Moundou", d: '2026-01-01', t } });
  const body = { origin: "N'Djamena", destination: 'Moundou', weight_kg: 3, dimensions: { length_cm: 20, width_cm: 15, height_cm: 10 } };
  const r = (await api('POST', '/parcel/quote', { body })).body.data;
  const by = Object.fromEntries(r.levels.map((l) => [l.service_level, l]));
  assert.equal(by.standard.freight, 5000); assert.equal(by.economy.freight, 4000); assert.equal(by.express.freight, 7500);
  assert.equal(by.same_day.available, false); assert.match(by.same_day.reason, /300 km/); assert.equal(by.standard.zone, 'regional'); assert.equal(by.standard.weight_band_kg, 5);
  const dr = await api('POST', '/customer/bookings/drafts', { token: A, body: { service: 'parcel_express' } });
  const P = `/customer/bookings/drafts/${dr.body.data.id}/parcel`;
  const put = await api('PUT', P, { token: A, body: { ...body, pickup_address: 'A', delivery_address: 'B', receiver_name: 'M', receiver_phone: '+23566000111', category: 'documents', service_level: 'express', declaration: true } });
  assert.equal(put.status, 200, JSON.stringify(put.body)); assert.equal(put.body.data.pricing.total, 7500);
  assert.equal((await api('PUT', P, { token: A, body: { ...body, pickup_address: 'A', delivery_address: 'B', receiver_name: 'M', receiver_phone: '+23566000111', category: 'documents', service_level: 'same_day', declaration: true } })).status, 422);
  const sub = await api('POST', `/customer/bookings/drafts/${dr.body.data.id}/submit`, { token: A }); assert.equal(sub.status, 201, JSON.stringify(sub.body)); assert.equal(Number(sub.body.data.amount), 7500); assert.ok(sub.body.data.invoice); assert.equal(Number(sub.body.data.invoice.amount), 7500);
});

test('parcel_express drafts filled through the generic cargo/vehicle steps are still priced as parcels', async () => {
  const dr = await api('POST', '/customer/bookings/drafts', { token: A, body: { service: 'parcel_express', origin: "N'Djamena", destination: 'Moundou', pickup_address: 'A', delivery_address: 'B' } });
  const id = dr.body.data.id; const D = `/customer/bookings/drafts/${id}`;
  await api('PATCH', D, { token: A, body: { pickup_contact_name: 'S', pickup_contact_phone: '+23566000001', delivery_contact_name: 'R', delivery_contact_phone: '+23566000002' } });
  await api('PUT', `${D}/cargo`, { token: A, body: { category: 'general', description: 'Parcel', weight_kg: 3, quantity: 1 } });
  await api('PUT', `${D}/vehicle`, { token: A, body: { vehicle_class: 'light' } });
  await api('PUT', `${D}/schedule`, { token: A, body: { pickup_date: new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10), slot: '08:00-10:00' } });
  await api('PUT', `${D}/handling`, { token: A, body: { loading: 'manual', unloading: 'manual' } });
  const rv = (await api('GET', `${D}/review`, { token: A })).body.data; assert.equal(rv.pricing.pricing_model, 'parcel'); assert.equal(rv.pricing.total, 5000);
  const sub = await api('POST', `${D}/submit`, { token: A }); assert.equal(sub.status, 201, JSON.stringify(sub.body)); assert.equal(Number(sub.body.data.amount), 5000); assert.ok(sub.body.data.invoice); assert.equal(Number(sub.body.data.invoice.amount), 5000);
});

test('warehousing: warehouses list, own sections, price, submit', async () => {
  const t = new Date();
  await models.sequelize.query("INSERT INTO warehouses (name, city, capacity, type, status, address, storage_types, rate_per_m2, created_at, updated_at) VALUES ('WH-T1','Moundou',500,'Ambient','Operational','Route de Kélo',:s,1800,:t,:t)", { replacements: { s: JSON.stringify(['Ambient', 'Bonded']), t } });
  await models.sequelize.query("INSERT INTO warehouses (name, city, capacity, type, status, created_at, updated_at) VALUES ('warehouse-junk','noida',1000,'Cold Chain','Operational',:t,:t)", { replacements: { t } });
  const wl = (await api('GET', '/warehouses')).body.data; const w = wl.find((x) => x.name === 'WH-T1');
  assert.ok(w); assert.deepEqual(w.storage_types, ['Ambient', 'Bonded']); assert.equal(w.capacity_m2, 500); assert.equal(w.rate_per_m2, 1800); assert.ok(!wl.some((x) => x.name === 'warehouse-junk'), 'unpriced junk hidden');
  const dr = await api('POST', '/customer/bookings/drafts', { token: A, body: { service: 'warehousing' } }); assert.equal(dr.status, 201, JSON.stringify(dr.body));
  const id = dr.body.data.id; const D = `/customer/bookings/drafts/${id}`;
  assert.equal((await api('POST', `${D}/submit`, { token: A })).status, 422);
  assert.equal((await api('PATCH', D, { token: A, body: { warehouse: { warehouse_id: String(w.id), storage_type: 'Cold Chain' } } })).status, 422, 'type not offered');
  const p1 = await api('PATCH', D, { token: A, body: { warehouse: { warehouse_id: String(w.id), storage_type: 'Bonded' } } }); assert.equal(p1.status, 200, JSON.stringify(p1.body));
  const p2 = await api('PATCH', D, { token: A, body: { storage: { space: 100, space_unit: 'm2', duration: 'short_term', conditions: [], handling_requests: ['pick_pack'] } } }); assert.equal(p2.status, 200, JSON.stringify(p2.body));
  assert.deepEqual(p2.body.data.sections_done, ['warehouse', 'storage']); assert.ok(p2.body.data.data.storage.start_date);
  const rv = (await api('GET', `${D}/review`, { token: A })).body.data; assert.equal(rv.pricing.total, 100 * 1800 * 1 + 25000); assert.equal(rv.ready_to_submit, true);
  assert.equal((await api('PUT', `${D}/storage`, { token: A, body: { space: 9999, duration: 'short_term' } })).status, 422, 'over capacity');
  const sub = await api('POST', `${D}/submit`, { token: A }); assert.equal(sub.status, 201, JSON.stringify(sub.body));
  assert.equal(Number(sub.body.data.amount), 205000); assert.equal(sub.body.data.requires_quote, false); assert.equal(sub.body.data.status, 'Submitted'); assert.ok(sub.body.data.invoice); assert.equal(Number(sub.body.data.invoice.amount), 205000); assert.equal(sub.body.data.payment_status, 'unpaid');
  const det = await api('GET', `/customer/bookings/${sub.body.data.id}`, { token: A }); assert.equal(det.status, 200, JSON.stringify(det.body)); assert.equal(Number(det.body.data.amount), 205000);
  const dd = det.body.data; assert.equal(dd.booking_kind, 'warehousing'); assert.equal(dd.icon, 'warehouse'); assert.equal(dd.service_code, 'warehousing'); assert.equal(dd.show_route, false); assert.equal(dd.vehicle, null);
  assert.equal(dd.warehouse.name, 'WH-T1'); assert.equal(dd.warehouse.storage_type, 'Bonded'); assert.equal(dd.storage.space, 100); assert.equal(dd.storage.duration_months, 1); assert.ok(dd.start_date); assert.equal(dd.route_label, 'WH-T1, Moundou');
  assert.equal((await api('GET', `/customer/bookings/${sub.body.data.id}/confirmation`, { token: A })).body.data.booking_kind, 'warehousing');
});
