'use strict';
// Customer app completion: auth extras (2FA, email verify, Google), settings, company, addresses, payment methods, sessions,
// KYC + draft uploads, signed downloads/PDFs, statistics, refunds, disputes, booking confirm, locations, international routes.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') {
  throw new Error('These tests create records. Run them with `npm test` (isolated SQLite) - refusing to write to the configured database.');
}
process.env.APP_ENV = process.env.APP_ENV || 'local';
process.env.BIDDING_FLOW = 'admin';   // fixed tariff / admin quote flow; the default transporter-bidding flow is covered by bidding.test.js and road_auto_flow.test.js
const app = require('../../src/app');
const models = require('../../src/models');

let server; let base; let A; let B; let custA; let userA;
const realFetch = global.fetch; const stub = { handler: null };
global.fetch = (url, opts) => (stub.handler && /nominatim|oauth2\.googleapis/.test(String(url)) ? stub.handler(String(url)) : realFetch(url, opts));
const jres = (data, status = 200) => Promise.resolve(new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } }));

async function api(method, path, { body, token } = {}) {
  const res = await realFetch(`${base}/api/v1${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text(); let b; try { b = JSON.parse(text); } catch (e) { b = text; }
  return { status: res.status, body: b, headers: res.headers };
}
async function upload(path, token, fields, file) {
  const fd = new FormData(); for (const [k, v] of Object.entries(fields || {})) fd.append(k, v);
  if (file) fd.append(file.field || 'file', new Blob([file.data], { type: file.type || 'application/octet-stream' }), file.name);
  const res = await realFetch(`${base}/api/v1${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: fd });
  return { status: res.status, body: await res.json() };
}
const run = (q, r = {}) => models.sequelize.query(q, { replacements: r });
const sql = (q, r = {}) => models.sequelize.query(q, { replacements: r, type: 'SELECT' });
const stamp = Date.now().toString().slice(-6);
const days = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF'); const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(32)]);
async function register(type, n) {
  const phone = `+23765${stamp}${n}`;
  const r = await api('POST', '/auth/register', { body: { name: `CC ${n}`, phone, email: `c${n}${stamp}@example.com`, password: 'Passw0rd!x', account_type: type } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); return { token: r.body.data.access_token, id: r.body.data.user.id, phone, email: `c${n}${stamp}@example.com` };
}

test.before(async () => {
  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
  const at = new Date();
  await run("INSERT INTO tariffs (route,distance_km,vehicle_class,base_rate,per_km,valid_from,status,created_at,updated_at) VALUES ('Douala → Yaoundé',240,'Light',40000,300,:d,'Active',:t,:t)", { d: days(-1), t: at });
  const a = await register('individual', 1); const b = await register('company', 2); A = a.token; B = b.token; userA = a;
  await api('GET', '/customer/profile', { token: A }); await api('GET', '/customer/profile', { token: B });
  [custA] = await sql("SELECT id FROM customers WHERE name='CC 1'");
});
test.after(() => { global.fetch = realFetch; server.close(); });

test('auth: me, password change, aliases, email verification', async () => {
  assert.equal((await api('GET', '/auth/me')).status, 401);
  assert.equal((await api('GET', '/auth/me', { token: A })).body.data.email_verified, false);
  assert.equal((await api('POST', '/auth/otp/request', { body: { login: userA.phone } })).status, 200);
  assert.equal((await api('POST', '/auth/password/forgot', { body: { login: userA.email } })).status, 200);
  assert.equal((await api('POST', '/auth/password/forgot/whatsapp', { body: { phone: '12' } })).status, 422);
  assert.equal((await api('POST', '/auth/password/forgot/whatsapp', { body: { phone: userA.phone } })).status, 200);
  const se = await api('POST', '/auth/email/verification/send', { token: A }); assert.equal(se.status, 200);
  const tok = se.body.data.debug_link.split('/').pop();
  assert.equal((await api('GET', '/auth/email/verify/badtoken')).status, 422);
  assert.equal((await api('GET', `/auth/email/verify/${tok}`)).status, 200);
  assert.equal((await api('GET', `/auth/email/verify/${tok}`)).status, 422);                    // single use
  assert.equal((await api('POST', '/auth/email/verification/resend', { token: A })).status, 200);   // already verified: idempotent
  assert.equal((await api('GET', '/auth/me', { token: A })).body.data.email_verified, true);
  const p = (o) => ({ token: A, body: { current_password: 'Passw0rd!x', password: 'NewPassw0rd!y', ...o } });
  assert.equal((await api('POST', '/auth/password/change', p({ current_password: 'wrong' }))).status, 422);
  assert.equal((await api('POST', '/auth/password/change', p({ password: 'short' }))).status, 422);
  assert.equal((await api('POST', '/auth/password/change', p({ password: 'Passw0rd!x' }))).status, 422);   // same
  assert.equal((await api('POST', '/auth/password/change', p({}))).status, 200);
  assert.equal((await api('POST', '/auth/login', { body: { login: userA.email, password: 'Passw0rd!x' } })).status, 401);
  assert.equal((await api('POST', '/auth/login', { body: { login: userA.email, password: 'NewPassw0rd!y' } })).status, 200);
  userA.password = 'NewPassw0rd!y';
});

test('two-factor sign-in: enable, challenge, verify, disable', async () => {
  const L = () => api('POST', '/auth/login', { body: { login: userA.email, password: userA.password } });
  assert.equal((await api('PATCH', '/customer/two-factor', { token: A, body: { enabled: true } })).status, 422);
  assert.equal((await api('PATCH', '/customer/two-factor', { token: A, body: { enabled: true, password: 'nope' } })).status, 422);
  assert.equal((await api('PATCH', '/customer/two-factor', { token: A, body: { enabled: true, password: userA.password } })).body.data.two_factor, true);
  const ch = await L(); assert.equal(ch.body.data.requires_2fa, true); assert.equal(ch.body.data.access_token, undefined);
  assert.equal((await api('POST', '/auth/2fa/verify', { body: { challenge: 'x.y', otp: '123456' } })).status, 401);
  assert.equal((await api('POST', '/auth/2fa/verify', { body: { challenge: ch.body.data.challenge, otp: '000000' } })).status, 422);
  const ok = await api('POST', '/auth/2fa/verify', { body: { challenge: ch.body.data.challenge, otp: ch.body.data.debug_otp } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body)); assert.ok(ok.body.data.access_token);
  assert.equal((await api('PATCH', '/customer/two-factor', { token: ok.body.data.access_token, body: { enabled: false, password: userA.password } })).body.data.two_factor, false);
  assert.ok((await L()).body.data.access_token);
});

test('google sign-in: not configured, invalid, and valid token', async () => {
  assert.equal((await api('POST', '/auth/google', { body: {} })).status, 422);
  assert.equal((await api('POST', '/auth/google', { body: { id_token: 'abc' } })).status, 501);
  process.env.GOOGLE_CLIENT_ID = 'cid-123';
  try {
    stub.handler = () => jres({ aud: 'other', email: 'g@example.com', email_verified: 'true' });
    assert.equal((await api('POST', '/auth/google', { body: { id_token: 'abc' } })).status, 401);
    stub.handler = () => jres({ aud: 'cid-123', email: `g${stamp}@example.com`, email_verified: 'true', name: 'Gee Test' });
    const r = await api('POST', '/auth/google', { body: { id_token: 'abc' } }); assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.user.role, 'individual'); assert.equal((await api('GET', '/auth/me', { token: r.body.data.access_token })).body.data.email_verified, true);
  } finally { delete process.env.GOOGLE_CLIENT_ID; stub.handler = null; }
});

test('settings, contact, company', async () => {
  assert.equal((await api('PATCH', '/customer/settings/language', { token: A, body: { language: 'xx' } })).status, 422);
  assert.equal((await api('PATCH', '/customer/settings/language', { token: A, body: { language: 'fr' } })).body.data.language, 'fr');
  assert.equal((await api('PATCH', '/customer/settings/country', { token: A, body: { country: 'ZZ' } })).status, 422);
  assert.equal((await api('PATCH', '/customer/settings/country', { token: A, body: { country: 'cm' } })).body.data.country, 'CM');
  assert.equal((await api('PATCH', '/customer/account-type', { token: A, body: { account_type: 'driver' } })).status, 422);
  assert.equal((await api('PATCH', '/customer/preferences', { token: A, body: { currency: 'GBP' } })).status, 422);
  assert.equal((await api('PATCH', '/customer/preferences', { token: A, body: { color: 'red' } })).status, 422);
  assert.equal((await api('PATCH', '/customer/preferences', { token: A, body: { currency: 'eur' } })).body.data.currency, 'EUR');
  const profilePrefs = await api('PATCH', '/customer/profile/preferences', { token: A, body: { business_sector: 'oil_gas', preferred_services: ['RF-FTL', 'RF-LTL', 'INTL', 'AIR', 'SEA', 'EXP', 'COLD', 'WH'], notifications_enabled: true } });
  assert.equal(profilePrefs.status, 200);
  assert.equal(profilePrefs.body.data.business_sector, 'oil_gas');
  assert.equal(profilePrefs.body.data.notifications_enabled, true);
  assert.deepEqual(profilePrefs.body.data.preferred_services, ['RF-FTL', 'RF-LTL', 'INTL', 'AIR', 'SEA', 'EXP', 'COLD', 'WH']);
  const [storedPrefs] = await sql('SELECT preferences, notification_prefs FROM customer_profiles WHERE customer_id=:c', { c: custA.id });
  assert.equal(JSON.parse(storedPrefs.preferences).business_sector, 'oil_gas');
  assert.equal(JSON.parse(storedPrefs.notification_prefs).notifications_enabled, true);
  assert.equal((await api('PATCH', '/customer/profile/preferences', { token: A, body: { preferred_services: ['UNKNOWN'] } })).status, 422);
  assert.equal((await api('PATCH', '/customer/profile/preferences', { token: A, body: { notifications_enabled: 'yes' } })).status, 422);
  assert.equal((await api('PATCH', '/customer/notification-preferences', { token: A, body: { push: 'yes' } })).status, 422);
  assert.equal((await api('PATCH', '/customer/notification-preferences', { token: A, body: { sms: true } })).body.data.sms, true);
  assert.equal((await api('POST', '/customer/consents', { token: A, body: { type: 'terms', accepted: false } })).status, 422);
  assert.equal((await api('POST', '/customer/consents', { token: A, body: { type: 'terms', version: '1', accepted: true } })).status, 201);

  assert.equal((await api('PATCH', '/customer/profile/contact', { token: A, body: { email: 'bad' } })).status, 422);
  assert.equal((await api('PATCH', '/customer/profile/contact', { token: A, body: { email: `c2${stamp}@example.com` } })).status, 422);   // taken by B
  const nc = await api('PATCH', '/customer/profile/contact', { token: A, body: { email: `new${stamp}@example.com`, alt_phone: `+23767${stamp}9` } });
  assert.equal(nc.body.data.email_verified, false); assert.equal(nc.body.data.alt_phone_verified, false);
  const sv = await api('POST', '/customer/profile/phone/verify', { token: A }); assert.ok(sv.body.data.debug_otp);
  assert.equal((await api('POST', '/customer/profile/phone/verify', { token: A, body: { otp: '000000' } })).status, 422);
  assert.equal((await api('POST', '/customer/profile/phone/verify', { token: A, body: { otp: sv.body.data.debug_otp } })).body.data.verified, true);
  assert.equal((await api('POST', '/customer/profile/phone/verify', { token: A })).status, 409);

  assert.equal((await api('PUT', '/customer/company', { token: A, body: { legal_name: 'X Ltd' } })).status, 409);       // individual account
  assert.equal((await api('PUT', '/customer/company', { token: B, body: {} })).status, 422);
  assert.equal((await api('PUT', '/customer/company', { token: B, body: { legal_name: 'Sonara SARL', industry: 'nope' } })).status, 422);
  assert.equal((await api('PUT', '/customer/company', { token: B, body: { legal_name: 'Sonara SARL', industry: 'oil_gas', legal_entity: 'sarl', email: 'info@sonara.cm' } })).status, 200);
  assert.equal((await api('PUT', '/customer/company/registration', { token: B, body: { rccm: 'x', nif: 'M0123456789' } })).status, 422);
  assert.equal((await api('PUT', '/customer/company/registration', { token: B, body: { rccm: 'RC/DLA/2020/B/1234', nif: 'M0123456789', capital: 5000000, registered_on: days(5) } })).status, 422);   // future date
  assert.equal((await api('PUT', '/customer/company/registration', { token: B, body: { rccm: 'RC/DLA/2020/B/1234', nif: 'M0123456789', capital: 5000000, registered_on: '2020-03-01' } })).status, 200);
  const co = (await api('GET', '/customer/company', { token: B })).body.data; assert.equal(co.company.legal_name, 'Sonara SARL'); assert.equal(co.registration.nif, 'M0123456789');
  assert.equal((await sql("SELECT name FROM customers WHERE name='Sonara SARL'")).length, 1);   // customer record renamed
});

test('addresses, payment methods, sessions, closure, wallet', async () => {
  const addr = { label: 'Warehouse', line1: 'Rue Joss, Bonanjo', city: 'Douala', kind: 'pickup', lat: 4.05, lon: 9.7 };
  assert.equal((await api('POST', '/customer/addresses', { token: A, body: {} })).status, 422);
  assert.equal((await api('POST', '/customer/addresses', { token: A, body: { ...addr, lat: 95 } })).status, 422);
  const a1 = await api('POST', '/customer/addresses', { token: A, body: addr }); assert.equal(a1.status, 201); assert.equal(!!a1.body.data.is_default, true);   // first becomes default
  const a2 = await api('POST', '/customer/addresses', { token: A, body: { label: 'Office', line1: 'Av. Kennedy', city: 'Yaoundé', is_default: true } });
  const list = (await api('GET', '/customer/addresses', { token: A })).body.data; assert.equal(list.length, 2); assert.equal(list.filter((x) => x.is_default).length, 1); assert.equal(list[0].label, 'Office');
  assert.equal((await api('GET', `/customer/addresses/${a1.body.data.id}`, { token: B })).status, 404);
  assert.equal((await api('PATCH', `/customer/addresses/${a1.body.data.id}`, { token: A, body: { city: 'Kribi' } })).body.data.city, 'Kribi');
  assert.equal((await api('PATCH', `/customer/addresses/${a1.body.data.id}`, { token: A, body: {} })).status, 422);
  assert.equal((await api('PATCH', '/customer/preferences', { token: A, body: { default_address_id: a1.body.data.id } })).status, 200);
  assert.equal((await api('PATCH', '/customer/preferences', { token: B, body: { default_address_id: a1.body.data.id } })).status, 422);   // not B's
  assert.equal((await api('DELETE', `/customer/addresses/${a2.body.data.id}`, { token: A })).status, 200);
  assert.equal((await api('GET', '/customer/addresses', { token: A })).body.data[0].is_default ? true : false, true);   // default promoted

  assert.equal((await api('POST', '/customer/payment-methods', { token: A, body: { type: 'card', brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2099, card_number: '4242424242424242' } })).status, 422);
  assert.equal((await api('POST', '/customer/payment-methods', { token: A, body: { type: 'card', brand: 'visa', last4: '4242', exp_month: 1, exp_year: 2020 } })).status, 422);
  assert.equal((await api('POST', '/customer/payment-methods', { token: A, body: { type: 'mobile_money', provider: 'vodafone', phone: '+237670000001' } })).status, 422);
  const pm = await api('POST', '/customer/payment-methods', { token: A, body: { type: 'mobile_money', provider: 'mtn', phone: '+237670000001' } }); assert.equal(pm.status, 201); assert.equal(pm.body.data.label, 'MTN Money •••0001');
  assert.equal((await api('POST', '/customer/payment-methods', { token: A, body: { type: 'mobile_money', provider: 'mtn', phone: '+237670000001' } })).status, 409);
  const card = await api('POST', '/customer/payment-methods', { token: A, body: { type: 'card', brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2099, is_default: true } });
  assert.equal((await api('GET', '/customer/payment-methods', { token: A })).body.data[0].id, card.body.data.id);
  assert.equal((await api('DELETE', `/customer/payment-methods/${pm.body.data.id}`, { token: B })).status, 404);
  assert.equal((await api('DELETE', `/customer/payment-methods/${pm.body.data.id}`, { token: A })).status, 200);

  const ss = (await api('GET', '/customer/sessions', { token: A })).body.data; assert.ok(ss.length >= 1);
  assert.equal((await api('DELETE', `/customer/sessions/${ss[0].id}`, { token: B })).status, 404);
  assert.equal((await api('DELETE', `/customer/sessions/${ss[0].id}`, { token: A })).status, 200);
  assert.equal((await api('GET', '/customer/wallet', { token: A })).body.data.has_credit_account, false);
  await run("INSERT INTO credit_accounts (customer_id, credit_limit, payment_terms, status, created_at, updated_at) VALUES (:c,500000,'Net 30','Active',:t,:t)", { c: custA.id, t: new Date() });
  assert.equal((await api('GET', '/customer/wallet', { token: A })).body.data.available, 500000);

  await run('INSERT INTO invoices (number, customer_id, issued_on, due_on, amount, paid, created_at, updated_at) VALUES (:n,:c,:i,:d,900,0,:t,:t)', { n: `INV-CC${stamp}`, c: custA.id, i: days(-1), d: days(9), t: new Date() });
  assert.equal((await api('POST', '/customer/account-closure', { token: A, body: { password: 'wrong' } })).status, 422);
  assert.equal((await api('POST', '/customer/account-closure', { token: A, body: { password: userA.password } })).status, 409);   // owes money
  await run("UPDATE invoices SET paid=amount WHERE number=:n", { n: `INV-CC${stamp}` });
  assert.equal((await api('POST', '/customer/account-closure', { token: A, body: { password: userA.password, reason: 'Moving' } })).status, 201);
  assert.equal((await api('POST', '/customer/account-closure', { token: A, body: { password: userA.password } })).status, 409);   // already requested
});

test('KYC upload/replace/delete/verification and signed downloads', async () => {
  const req = (await api('GET', '/customer/kyc-requirements', { token: B })).body.data; assert.equal(req.account_type, 'company'); assert.equal(req.requirements.length, 5);
  assert.equal((await upload('/customer/kyc-documents', B, { doc_type: 'passport' }, { data: PDF, name: 'a.pdf' })).status, 422);
  assert.equal((await upload('/customer/kyc-documents', B, { doc_type: 'rccm_certificate' }, null)).status, 422);                         // no file
  assert.equal((await upload('/customer/kyc-documents', B, { doc_type: 'rccm_certificate' }, { data: PDF, name: 'a.exe' })).status, 422);   // bad ext
  assert.equal((await upload('/customer/kyc-documents', B, { doc_type: 'rccm_certificate' }, { data: Buffer.from('not a pdf'), name: 'a.pdf' })).status, 422);   // bad content
  const up = await upload('/customer/kyc-documents', B, { doc_type: 'rccm_certificate', expires_on: days(300) }, { data: PDF, name: 'rccm.pdf', type: 'application/pdf' });
  assert.equal(up.status, 201, JSON.stringify(up.body)); const id = up.body.data.id;
  assert.equal((await upload('/customer/kyc-documents', B, { doc_type: 'rccm_certificate' }, { data: PDF, name: 'again.pdf' })).status, 409);
  assert.equal((await upload(`/customer/kyc-documents/${id}/replace`, A, {}, { data: PDF, name: 'x.pdf' })).status, 404);               // other customer
  assert.equal((await upload(`/customer/kyc-documents/${id}/replace`, B, {}, { data: PNG, name: 'new.png' })).body.data.original_name, 'new.png');
  const v = (await api('GET', '/customer/verification', { token: B })).body.data; assert.equal(v.missing.length, 4); assert.equal(v.can_resubmit, false);
  assert.equal((await api('POST', '/customer/verification/resubmit', { token: B })).status, 409);
  const dl = await api('GET', `/documents/kyc-${id}/download-url`, { token: B }); assert.equal(dl.status, 200);
  const file = await realFetch(dl.body.data.url); assert.equal(file.status, 200); assert.equal(file.headers.get('content-type'), 'image/png');
  assert.equal((await realFetch(dl.body.data.url.slice(0, -3) + 'abc')).status, 403);                                                   // tampered signature
  assert.equal((await api('GET', `/documents/kyc-${id}/download-url`, { token: A })).status, 404);
  await run("UPDATE customer_documents SET status='Rejected', reject_reason='Blurry' WHERE id=:i", { i: id });
  assert.equal((await api('GET', '/customer/verification', { token: B })).body.data.can_resubmit, true);
  assert.equal((await api('POST', '/customer/verification/resubmit', { token: B })).status, 422);                                        // rejected + missing docs
  await run("UPDATE customer_documents SET status='Verified' WHERE id=:i", { i: id });
  assert.equal((await api('DELETE', `/customer/kyc-documents/${id}`, { token: B })).status, 409);                                        // verified is locked
  await run("UPDATE customer_documents SET status='Pending' WHERE id=:i", { i: id });
  assert.equal((await api('DELETE', `/customer/kyc-documents/${id}`, { token: B })).status, 200);
});

test('draft photos/documents, booking PDF, shipment documents, share links', async () => {
  const d = await api('POST', '/customer/bookings/drafts', { token: A, body: { service: 'international_freight', origin: 'Douala', destination: "N'Djamena" } }); const id = d.body.data.id;
  assert.equal((await upload(`/customer/bookings/drafts/${id}/photos`, A, {}, { field: 'photos', data: PDF, name: 'x.pdf' })).status, 422);      // photos must be images
  const ph = await upload(`/customer/bookings/drafts/${id}/photos`, A, {}, { field: 'photos', data: PNG, name: 'cargo.png' }); assert.equal(ph.status, 201, JSON.stringify(ph.body));
  assert.equal((await upload(`/customer/bookings/drafts/${id}/documents`, A, { doc_type: 'bogus' }, { data: PDF, name: 'i.pdf' })).status, 422);
  assert.equal((await upload(`/customer/bookings/drafts/${id}/documents`, B, { doc_type: 'commercial_invoice' }, { data: PDF, name: 'i.pdf' })).status, 404);
  assert.equal((await upload(`/customer/bookings/drafts/${id}/documents`, A, { doc_type: 'commercial_invoice' }, { data: PDF, name: 'invoice.pdf' })).status, 201);
  const rv = (await api('GET', `/customer/bookings/drafts/${id}/review`, { token: A })).body.data;
  assert.equal(rv.files.length, 2); assert.ok(rv.missing_documents.includes('packing_list')); assert.ok(!rv.missing_documents.includes('commercial_invoice'));

  const b = await api('POST', '/customer/bookings', { token: A, body: {
    service: 'Road Freight FTL', origin: 'Douala', destination: 'Yaoundé', pickup_date: days(3),
    pickup_address: 'Bonabéri', pickup_contact_name: 'Sender', pickup_contact_phone: '+237600000001',
    delivery_address: 'Mvan', delivery_contact_name: 'Receiver', delivery_contact_phone: '+237600000002',
    cargo_category: 'food', cargo_description: 'Rice bags', weight_kg: 1200, quantity: 1, vehicle_class: 'light',
  } });
  assert.equal(b.status, 201, JSON.stringify(b.body)); assert.ok(b.body.data.amount > 0);
  const bid = b.body.data.id;
  const url = await api('GET', `/customer/bookings/${bid}/download-url`, { token: A }); assert.equal(url.status, 200);
  const pdf = await realFetch(url.body.data.url); assert.equal(pdf.headers.get('content-type'), 'application/pdf'); assert.equal((await pdf.text()).slice(0, 5), '%PDF-');
  assert.equal((await api('GET', `/customer/bookings/${bid}/download-url`, { token: B })).status, 404);
  const sh = await api('POST', '/documents/share', { token: A, body: { document_ids: [`booking-${bid}`], expires_in_hours: 24 } }); assert.equal(sh.body.data.links.length, 1);
  assert.equal((await api('POST', '/documents/share', { token: A, body: { document_ids: [] } })).status, 422);
  assert.equal((await api('POST', '/documents/share', { token: A, body: { document_ids: ['booking-999999'] } })).status, 422);
  assert.equal((await api('POST', '/documents/share', { token: A, body: { document_ids: [`booking-${bid}`], expires_in_hours: 999 } })).status, 422);

  await run("INSERT INTO shipments (number, booking_id, customer_id, service, origin, destination, eta, value, status, created_at, updated_at) VALUES (:n,:b,:c,'Road Freight FTL','Douala','Yaoundé',:e,100,'In Transit',:t,:t)", { n: `TRP-CC${stamp}`, b: bid, c: custA.id, e: days(2), t: new Date() });
  const [s] = await sql('SELECT id FROM shipments WHERE number=:n', { n: `TRP-CC${stamp}` });
  const docs = (await api('GET', `/customer/shipments/${s.id}/documents`, { token: A })).body.data; assert.ok(docs.some((x) => x.id === `booking-${bid}`));
  assert.equal((await api('GET', `/customer/shipments/${s.id}/documents`, { token: B })).status, 404);
  assert.equal((await api('PATCH', `/customer/shipments/${s.id}/delivery-instructions`, { token: A, body: { receiver_phone: '12' } })).status, 422);
  assert.equal((await api('PATCH', `/customer/shipments/${s.id}/delivery-instructions`, { token: A, body: { receiver_name: 'Paul Biya', instructions: 'Call at the gate' } })).body.data.receiver_name, 'Paul Biya');
  assert.equal((await api('PATCH', `/customer/shipments/${s.id}/delivery-instructions`, { token: B, body: { instructions: 'x' } })).status, 404);
});

test('statistics, announcements, refunds, dispute, confirm, policy, approval', async () => {
  assert.equal((await api('GET', '/customer/dashboard/statistics?range=1y', { token: A })).status, 422);
  const st = (await api('GET', '/customer/dashboard/statistics?range=30d', { token: A })).body.data; assert.ok(st.total >= 1); assert.equal(st.by_status['In Transit'] >= 1, true);
  const tr = (await api('GET', '/customer/dashboard/statistics/trend?range=7d', { token: A })).body.data; assert.equal(tr.points.length, 7); assert.equal(tr.points.reduce((s, p) => s + p.shipments, 0) >= 1, true);
  assert.equal((await api('GET', '/customer/dashboard/statistics/trend?range=12m', { token: A })).body.data.interval, 'month');
  assert.equal((await api('GET', '/customer/dashboard/statistics/service-breakdown', { token: A })).body.data.services[0].service, 'Road Freight FTL');
  await run("INSERT INTO offers (code, description, usage_limit, valid_until, status, created_at, updated_at) VALUES (:c,'10% off',0,:v,'Active',:t,:t), (:d,'old',0,:p,'Active',:t,:t)", { c: `OFF${stamp}`, d: `OLD${stamp}`, v: days(10), p: days(-10), t: new Date() });
  const an = (await api('GET', '/customer/announcements', { token: A })).body.data; assert.ok(an.some((o) => o.code === `OFF${stamp}`)); assert.ok(!an.some((o) => o.code === `OLD${stamp}`));

  const bk = (await api('GET', '/customer/bookings', { token: A })).body.data.items[0];
  assert.equal((await api('POST', `/bookings/${bk.id}/confirm`, { token: A })).status, 409);                 // still Pending
  assert.equal((await api('GET', `/customer/bookings/${bk.id}/approval`, { token: A })).body.data.approval_status, 'pending');
  await run("UPDATE bookings SET status='Approved' WHERE id=:i", { i: bk.id });
  assert.equal((await api('GET', `/customer/bookings/${bk.id}/approval`, { token: A })).body.data.approval_status, 'approved');
  assert.equal((await api('POST', `/bookings/${bk.id}/confirm`, { token: B })).status, 404);
  assert.equal((await api('POST', `/bookings/${bk.id}/confirm`, { token: A })).body.data.status, 'Confirmed');
  assert.equal((await api('POST', `/bookings/${bk.id}/confirm`, { token: A })).status, 409);
  assert.equal((await api('GET', `/bookings/${bk.id}/cancellation-policy`, { token: A })).body.data.can_request_cancellation, true);   // in transit: cancellation is allowed at the 25% tier
  await run("UPDATE shipments SET status='Pending' WHERE booking_id=:b", { b: bk.id });
  const pol = (await api('GET', `/bookings/${bk.id}/cancellation-policy`, { token: A })).body.data; assert.equal(pol.can_request_cancellation, true);
  await run("UPDATE bookings SET status='Rejected' WHERE id=:i", { i: bk.id });
  assert.equal((await api('GET', `/bookings/${bk.id}/cancellation-policy`, { token: A })).body.data.can_request_cancellation, false);

  await run("INSERT INTO booking_changes (booking_id, change_type, reason, fee, refund, status, created_at, updated_at) VALUES (:b,'Cancellation','Changed plans',50,400,'Refunded',:t,:t)", { b: bk.id, t: new Date() });
  const rf = (await api('GET', '/customer/refunds', { token: A })).body.data; assert.equal(rf.cancellation_refunds.length, 1); assert.equal(rf.cancellation_refunds[0].refund, 400);
  const other = (await api('GET', '/customer/refunds', { token: B })).body.data; assert.equal(other.cancellation_refunds.length, 0); assert.equal(other.items.length, 0);

  const [inv] = await sql('SELECT id FROM invoices WHERE customer_id=:c LIMIT 1', { c: custA.id });
  await run("INSERT INTO payments (number, invoice_id, customer_id, method, amount, fee, paid_on, status, created_at, updated_at) VALUES (:n,:i,:c,'Card',900,0,:d,'Success',:t,:t)", { n: `PAY-CC${stamp}`, i: inv.id, c: custA.id, d: days(0), t: new Date() });
  const [pay] = await sql('SELECT id FROM payments WHERE number=:n', { n: `PAY-CC${stamp}` });
  assert.equal((await api('POST', `/customer/payments/${pay.id}/dispute`, { token: A, body: { reason: 'no' } })).status, 422);
  assert.equal((await api('POST', `/customer/payments/${pay.id}/dispute`, { token: B, body: { reason: 'Charged twice' } })).status, 404);
  const dp = await api('POST', `/customer/payments/${pay.id}/dispute`, { token: A, body: { reason: 'Charged twice for one invoice' } }); assert.equal(dp.status, 201); assert.equal(dp.body.data.ticket.priority, 'High');
  assert.equal((await api('POST', `/customer/payments/${pay.id}/dispute`, { token: A, body: { reason: 'Charged twice for one invoice' } })).status, 409);
});

test('public info, locations, international routes, availability', async () => {
  assert.equal((await api('GET', '/legal/terms')).body.data.type, 'terms'); assert.equal((await api('GET', '/legal/cookies')).status, 404);
  assert.equal((await api('GET', '/languages')).body.data.length, 2); assert.equal((await api('GET', '/mobile/onboarding')).body.data.length, 3); assert.equal((await api('GET', '/mobile/config')).body.data.api_version, 'v1');
  assert.equal((await api('GET', '/services/domestic_road_freight')).body.data.services.length, 2);
  assert.equal((await api('GET', '/locations/search?q=ab')).status, 422);
  stub.handler = () => jres([{ display_name: 'Douala, Littoral, Cameroon', lat: '4.05', lon: '9.70', type: 'city' }]);
  assert.equal((await api('GET', '/locations/search?q=Douala')).body.data[0].lat, 4.05);
  stub.handler = () => jres({ display_name: 'Douala, Cameroon', address: { city: 'Douala', country_code: 'cm' } });
  assert.equal((await api('GET', '/locations/reverse-geocode?lat=4.05&lon=9.7')).body.data.country, 'CM');
  assert.equal((await api('GET', '/locations/reverse-geocode?lat=999&lon=9.7')).status, 422);
  stub.handler = () => jres({}, 500); assert.equal((await api('GET', '/locations/search?q=Douala')).status, 503); stub.handler = null;
  const rt = (await api('POST', '/routes/international', { body: { origin_country: 'CM', destination_country: 'CG' } })).body.data; assert.deepEqual(rt.transit, ['GA']); assert.equal(rt.border_crossings, 2);
  assert.equal((await api('POST', '/routes/international', { body: { origin_country: 'CM', destination_country: 'CM' } })).status, 422);
  assert.equal((await api('POST', '/routes/international', { body: { origin_country: 'TD', destination_country: 'NG' } })).status, 422);
  assert.equal((await api('POST', '/service-availability', { body: { origin: 'Douala' } })).status, 422);
  assert.equal((await api('POST', '/service-availability', { body: { origin: 'Douala', destination: 'Mars' } })).body.data.available, false);
});
