'use strict';
// Mobile API v1: public routes, device preferences, service catalogue and the customer-app endpoints (auth, scoping, validation).
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') {
  throw new Error('These tests create records. Run them with `npm test` (isolated SQLite) - refusing to write to the configured database.');
}
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');

let server; let base;
const J = { 'content-type': 'application/json' };
async function api(method, path, { body, token, headers } = {}) {
  const res = await fetch(`${base}/api/v1${path}`, { method, headers: { ...J, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(headers || {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
const sql = (q, r = {}) => models.sequelize.query(q, { replacements: r, type: 'SELECT' });
const run = (q, r = {}) => models.sequelize.query(q, { replacements: r });
const stamp = Date.now().toString().slice(-6);
const today = new Date().toISOString().slice(0, 10);
const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);

async function register(type, n) {
  const phone = `+23767${stamp}${n}`;
  const r = await api('POST', '/auth/register', { body: { name: `Test ${type} ${n}`, phone, email: `t${n}${stamp}@example.com`, password: 'Passw0rd!x', account_type: type } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { token: r.body.data.access_token, userId: r.body.data.user.id };
}

test.before(async () => {
  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
  const at = new Date();
  await run("INSERT INTO tariffs (route,distance_km,vehicle_class,base_rate,per_km,valid_from,status,created_at,updated_at) VALUES ('Douala → Yaoundé',240,'Light',40000,300,:d,'Active',:t,:t)", { d: today, t: at });
});
test.after(() => server.close());

test('unknown route is a JSON 404; wrong method is not routed', async () => {
  assert.equal((await api('GET', '/nope')).body.error.code, 'NOT_FOUND');
  assert.equal((await api('DELETE', '/services')).status, 404);
});

test('device preferences: public, per device, merged, validated', async () => {
  const h = { 'x-device-id': `dev-${stamp}` };
  const g = await api('GET', '/mobile/device/preferences', { headers: h });
  assert.equal(g.status, 200); assert.equal(g.body.data.preferences.language, 'en');
  assert.equal((await api('PUT', '/mobile/device/preferences', { headers: h, body: { language: 'fr' } })).status, 200);
  await api('PATCH', '/mobile/device/preferences', { headers: h, body: { theme: 'dark' } });
  const after = (await api('GET', '/mobile/device/preferences', { headers: h })).body.data.preferences;
  assert.equal(after.language, 'fr'); assert.equal(after.theme, 'dark');
  assert.equal((await api('PUT', '/mobile/device/preferences', { body: { language: 'fr' } })).status, 422);   // no device id, no token
  assert.equal((await api('PUT', '/mobile/device/preferences', { headers: h, body: {} })).status, 422);
});

test('service catalogue: list, filters, detail, sub-services, unknown id', async () => {
  const all = await api('GET', '/services'); assert.equal(all.status, 200); assert.ok(all.body.data.length >= 5);
  assert.ok((await api('GET', '/services?group=international')).body.data.every((s) => s.group === 'international'));
  assert.equal((await api('GET', '/services/air_freight')).body.data.code, 'AIR');
  assert.ok((await api('GET', '/services/air_freight/sub-services')).body.data.length > 0);
  assert.equal((await api('GET', '/services/nope')).status, 404);
});

test('customer endpoints require a customer account', async () => {
  assert.equal((await api('GET', '/customer/profile')).status, 401);
  assert.equal((await api('GET', '/customer/profile', { token: 'garbage' })).status, 401);
  const tr = await register('transporter', 1);
  assert.equal((await api('GET', '/customer/bookings', { token: tr.token })).status, 403);   // wrong account type
});

test('partner registration, address phones and vehicle compliance follow app contract', async () => {
  const prevOtp = process.env.ALLOW_DEBUG_OTP; process.env.ALLOW_DEBUG_OTP = '0'; const prevEnv = process.env.NODE_ENV; process.env.NODE_ENV = 'test';   // this contract check runs with debug codes disabled, as in production
  let reg; try { reg = await api('POST', '/partner/register', { body: { name: `Partner ${stamp}`, phone: `+23760${stamp}4`, email: `partner${stamp}@example.com`, password: 'Passw0rd!x', account_type: 'company' } }); } finally { if (prevOtp === undefined) delete process.env.ALLOW_DEBUG_OTP; else process.env.ALLOW_DEBUG_OTP = prevOtp; if (prevEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevEnv; }
  assert.equal(reg.status, 201, JSON.stringify(reg.body)); assert.equal(reg.body.data.user.role, 'transporter'); assert.equal(reg.body.data.debug_otp, undefined);
  const token = reg.body.data.access_token; await models.sequelize.query('UPDATE app_accounts SET phone_verified_at=CURRENT_TIMESTAMP WHERE id=:i', { replacements: { i: reg.body.data.user.id } });   // onboarding needs a verified phone
  const prof = await api('GET', '/partner/profile', { token }); assert.equal(prof.status, 200);
  const invalidPhone = await api('PUT', '/partner/onboarding/address', { token, body: { city: 'N\'Djamena', state: 'Test State', country: 'TD', phone: '+2356612345656' } });
  assert.equal(invalidPhone.status, 422); assert.ok(invalidPhone.body.error.field_errors.phone);
  assert.equal((await api('PUT', '/partner/onboarding/address', { token, body: { city: 'N\'Djamena', state: 'Test State', country: 'TD', phone: '+23566123456' } })).status, 200);
  // item 72: vehicles are locked until KYC + onboarding are approved and the transporter is Active (done in the back-office)
  assert.equal((await api('POST', '/partner/vehicles', { token, body: {} })).body.error.code, 'PARTNER_NOT_ACTIVE');
  await run("UPDATE transporters SET status='Active', onboarding_status='Approved', kyc_status='Approved' WHERE user_id=:u", { u: reg.body.data.user.id });
  const badVehicle = await api('POST', '/partner/vehicles', { token, body: { plate: `TD${stamp}X`, type: 'rigid_truck', capacity: '-5t' } }); assert.equal(badVehicle.status, 422);
  const vehicle = await api('POST', '/partner/vehicles', { token, body: { plate: `TD${stamp}Y`, type: 'rigid_truck', capacity: '5t' } });
  assert.equal(vehicle.status, 201, JSON.stringify(vehicle.body)); assert.equal(vehicle.body.data.verification_status, 'Pending'); assert.equal(vehicle.body.data.assignable, false);
});

test('customer: profile, bookings, shipments, invoices are scoped to the caller', async () => {
  const a = await register('individual', 2); const b = await register('company', 3);
  const pa = await api('GET', '/customer/profile', { token: a.token });
  assert.equal(pa.status, 200); assert.match(pa.body.data.code, /^CA-/);
  assert.equal((await api('PATCH', '/customer/profile', { token: a.token, body: { name: 'A' } })).status, 422);
  assert.equal((await api('PATCH', '/customer/profile', { token: a.token, body: {} })).status, 422);
  assert.equal((await api('PATCH', '/customer/profile', { token: a.token, body: { city: 'Douala' } })).body.data.city, 'Douala');

  // Tariff price + invoice at booking time is the quotation-first flow (bid_selection 'admin'); under the default 'customer' flow a road booking has no price until the customer picks a transporter.
  await run("INSERT INTO smart_alert_settings (name, value, created_at, updated_at) VALUES ('bid_selection','admin',:t,:t)", { t: new Date() });
  // booking validation
  assert.equal((await api('POST', '/customer/bookings', { token: a.token, body: {} })).status, 422);
  assert.equal((await api('POST', '/customer/bookings', { token: a.token, body: { service: 'Road Freight FTL', origin: 'Douala', destination: 'Yaoundé', pickup_date: '2000-01-01' } })).status, 422);
  const created = await api('POST', '/customer/bookings', { token: a.token, body: {
    service: 'Road Freight FTL', origin: 'Douala', destination: 'Yaoundé', pickup_date: tomorrow,
    pickup_address: 'Bonabéri', pickup_contact_name: 'Sender', pickup_contact_phone: '+237600000001',
    delivery_address: 'Mvan', delivery_contact_name: 'Receiver', delivery_contact_phone: '+237600000002',
    cargo_category: 'general', cargo_description: 'Test cargo', weight_kg: 1200, quantity: 1, vehicle_class: 'light',
  } });
  assert.equal(created.status, 201, JSON.stringify(created.body)); assert.equal(created.body.data.status, 'Submitted'); assert.equal(created.body.data.payment_status, 'unpaid');
  assert.ok(created.body.data.amount > 0); assert.ok(created.body.data.invoice); assert.equal(Number(created.body.data.invoice.amount), Number(created.body.data.amount));
  const bid = created.body.data.id;
  const adminDetail = await require('../../src/services/BookingOps').get(bid);
  assert.deepEqual(adminDetail.missing, []);
  assert.equal(adminDetail.addresses.Pickup.name, 'Sender');
  assert.equal(Number(adminDetail.cargo.weight), 1200);
  assert.ok(Number(adminDetail.pricing[0].total) > 0);
  const countBeforeUnsupported = Number((await sql('SELECT COUNT(*) n FROM bookings')).at(0).n);
  const unsupported = await api('POST', '/customer/bookings', { token: a.token, body: {
    service: 'Road Freight FTL', origin: 'Mars', destination: 'Yaoundé', pickup_date: tomorrow,
    pickup_address: 'A', pickup_contact_name: 'Sender', pickup_contact_phone: '+237600000001',
    delivery_address: 'B', delivery_contact_name: 'Receiver', delivery_contact_phone: '+237600000002',
    cargo_category: 'general', cargo_description: 'Test cargo', weight_kg: 1200, quantity: 1, vehicle_class: 'light',
  } });
  assert.equal(unsupported.status, 422);
  assert.equal(Number((await sql('SELECT COUNT(*) n FROM bookings')).at(0).n), countBeforeUnsupported);
  assert.equal((await api('GET', `/customer/bookings/${bid}`, { token: a.token })).body.data.number, created.body.data.number);
  assert.equal((await api('GET', `/customer/bookings/${bid}`, { token: b.token })).status, 404);      // other customer's booking
  assert.equal((await api('GET', '/customer/bookings/abc', { token: a.token })).status, 404);
  assert.equal((await api('GET', '/customer/bookings', { token: b.token })).body.data.meta.total, 0);
  assert.equal((await api('GET', '/customer/bookings?status=Submitted', { token: a.token })).body.data.meta.total, 1);

  // shipment + invoice + payment for customer A
  const [cust] = await sql('SELECT id FROM customers WHERE user_id=:u', { u: a.userId });
  const num = `TRP-T${stamp}`;
  await run("INSERT INTO shipments (number, booking_id, customer_id, service, origin, destination, eta, value, status, created_at, updated_at) VALUES (:n,:b,:c,'Road Freight FTL','Douala','Yaoundé',:e,500,'In Transit',:t,:t)", { n: num, b: bid, c: cust.id, e: tomorrow, t: new Date() });
  const [ship] = await sql('SELECT id FROM shipments WHERE number=:n', { n: num });
  await run("INSERT INTO status_histories (subject_type, subject_id, from_status, to_status, note, created_at) VALUES ('App\\Models\\Shipment',:i,'Pending','In Transit','Departed Douala',:t)", { i: ship.id, t: new Date() });
  const ls = await api('GET', '/customer/shipments?status=In%20Transit', { token: a.token });
  assert.equal(ls.body.data.items[0].number, num);
  assert.equal((await api('GET', `/customer/shipments/${ship.id}`, { token: b.token })).status, 404);
  assert.equal((await api('GET', `/customer/shipments/${ship.id}/pod`, { token: a.token })).status, 409);   // not delivered yet
  const tl = await api('GET', `/shipments/${ship.id}/tracking`, { token: a.token });
  assert.equal(tl.body.data.events.length, 1); assert.equal(tl.body.data.events[0].to_status, 'In Transit');
  assert.equal((await api('GET', `/shipments/${ship.id}/tracking`, { token: b.token })).status, 404);
  const pub = await api('GET', `/shipments/track/${num}`);                                                  // public, no money/customer data
  assert.equal(pub.status, 200); assert.equal(pub.body.data.value, undefined); assert.equal((await api('GET', '/shipments/track/NOPE')).status, 404);

  await run('INSERT INTO invoices (number, customer_id, shipment_id, issued_on, due_on, amount, paid, created_at, updated_at) VALUES (:n,:c,:s,:i,:d,1000,400,:t,:t)', { n: `INV-T${stamp}`, c: cust.id, s: ship.id, i: today, d: tomorrow, t: new Date() });
  const [inv] = await sql('SELECT id FROM invoices WHERE number=:n', { n: `INV-T${stamp}` });
  await run("INSERT INTO payments (number, invoice_id, customer_id, method, amount, fee, paid_on, status, created_at, updated_at) VALUES (:n,:i,:c,'Mobile Money',400,0,:d,'Success',:t,:t)", { n: `PAY-T${stamp}`, i: inv.id, c: cust.id, d: today, t: new Date() });
  const iv = await api('GET', `/customer/invoices/${inv.id}`, { token: a.token });
  assert.equal(iv.body.data.balance, 600); assert.equal(iv.body.data.payments.length, 1);
  assert.equal((await api('GET', `/customer/invoices/${inv.id}`, { token: b.token })).status, 404);
  assert.equal((await api('GET', '/customer/payments', { token: a.token })).body.data.meta.total, 1);
  const st = await api('GET', '/customer/account-statement', { token: a.token });
  assert.equal(st.body.data.outstanding_balance, 600 + Number(created.body.data.invoice.balance)); assert.equal(st.body.data.open_invoices.length, 2);
  const dash = await api('GET', '/customer/dashboard', { token: a.token });
  assert.equal(dash.body.data.shipments.in_transit, 1); assert.equal(dash.body.data.outstanding_balance, 600 + Number(created.body.data.invoice.balance));
  assert.equal((await api('GET', '/customer/dashboard', { token: b.token })).body.data.shipments.total, 0);
});
