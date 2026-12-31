'use strict';
// Transporter sign-up -> admin: record created, pending (not Approved), KYC submit, document verify/reject/purge, approval.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');

let server; let base; let csrf; const jar = {}; let T; let tid;
const stamp = Date.now().toString().slice(-6);
const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
async function req(path, opts = {}) {
  const res = await fetch(base + path, { redirect: 'manual', ...opts, headers: { cookie: cookies(), ...(opts.headers || {}) } });
  for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
  return res;
}
const token = (html) => (/name="_token" value="([^"]+)"/.exec(html) || [])[1];
const form = (path, body) => req(path, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
async function adm(method, path, body) {
  const r = await req('/admin/fp-api' + path, { method, body: body ? JSON.stringify(body) : undefined, headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, accept: 'application/json' } });
  const j = await r.json().catch(() => ({})); return { s: r.status, j, d: j.data };
}
async function api(method, path, { body, tok = T } = {}) {
  const init = { method, headers: { ...(tok ? { authorization: `Bearer ${tok}` } : {}) } };
  if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await fetch(`${base}/api/v1${path}`, init); let b; try { b = await res.json(); } catch (e) { b = {}; } return { status: res.status, body: b };
}
const PDF = Buffer.from('%PDF-1.4\n%%EOF');
const upDoc = async (type, expiry) => { const fd = new FormData(); fd.append('type', type); if (expiry) fd.append('expiry_date', expiry); fd.append('file', new Blob([PDF], { type: 'application/pdf' }), `${type}.pdf`); const res = await fetch(`${base}/api/v1/partner/documents`, { method: 'POST', headers: { authorization: `Bearer ${T}` }, body: fd }); return { status: res.status, body: await res.json() }; };

test.before(async () => {
  await models.sequelize.authenticate(); await require('../../src/services/IntlFreight').ensureReference();
  await models.sequelize.query('UPDATE countries SET operating_registration = 0');
  await models.sequelize.query("UPDATE countries SET operating_registration = 1 WHERE iso2 IN ('TD','CM','CF','GA','CG','NE','NG','IN')");
  await require('../../src/services/OperatingCountries').refresh(true);
  await require('../../src/middleware/session').init();
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  const login = await (await req('/login')).text();
  await form('/login', new URLSearchParams({ _token: token(login), email: 'admin@ashialogistics.com', password: 'Admin@12345' }).toString());
  const tf = await (await req('/2fa')).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf);
  await form('/2fa', `_token=${token(tf)}&${code[1].split('').map((d) => `code[]=${d}`).join('&')}`);
  csrf = /data-token="([^"]+)"/.exec(await (await req('/admin/transporters/transporter-kyc')).text())[1];
});
test.after(async () => { server.close(); await models.sequelize.close(); });

test('A16/A18/A19/A20: partner sign-up creates a pending transporter visible to admin', async () => {
  const bad = await api('POST', '/partner/register', { tok: null, body: { name: 'X Person', phone: `+23570${stamp}`, password: 'Passw0rd!x', account_type: 'individual' } });
  assert.equal(bad.status, 422, JSON.stringify(bad.body)); assert.ok(bad.body.error.field_errors.account_type);
  const phone = `+23569${stamp}`.slice(0, 12);
  const r = await api('POST', '/partner/register', { tok: null, body: { name: `Onb Trans ${stamp}`, phone, email: `onb${stamp}@example.com`, password: 'Passw0rd!x', account_type: 'transporter' } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); T = r.body.data.access_token || r.body.data.token;
  const gated = await api('PUT', '/partner/onboarding/type', { body: { partner_type: 'transporter' } }); assert.equal(gated.status, 403); assert.equal(gated.body.error.code, 'PHONE_NOT_VERIFIED');   // OTP gate
  await models.sequelize.query("UPDATE app_accounts SET phone_verified_at=CURRENT_TIMESTAMP WHERE phone=:p", { replacements: { p: phone } });
  const prof = await api('GET', '/partner/profile'); assert.equal(prof.status, 200);
  assert.equal(prof.body.data.sections.company.name, `Onb Trans ${stamp}`); assert.equal(prof.body.data.sections.address.phone, phone);
  assert.equal(prof.body.data.country, 'Chad');
  tid = prof.body.data.id;
  const d = await adm('GET', `/transporters/${tid}`); assert.equal(d.s, 200);
  assert.equal(d.d.onboarding_status, 'Pending'); assert.notEqual(d.d.status, 'Active'); assert.equal(d.d.email, `onb${stamp}@example.com`);
  const list = await adm('GET', '/transporters?onboarding=Pending&q=Onb%20Trans'); assert.ok((list.d.rows || list.d).some((x) => x.id === tid));
});

test('A22 phone lengths, A27 providers by country, A29 expiry in the past', async () => {
  const p = await api('POST', '/partner/register', { tok: null, body: { name: 'Bad Phone', phone: '+2351234', password: 'Passw0rd!x', account_type: 'transporter' } });
  assert.equal(p.status, 422); assert.ok(p.body.error.field_errors.phone);
  const td = await fetch(`${base}/api/v1/master/mobile-money-providers?country=TD`).then((r) => r.json()); assert.deepEqual(td.data.map((x) => x.code).sort(), ['airtel_money', 'moov_money']);
  const cm = await fetch(`${base}/api/v1/master/mobile-money-providers?country=CM`).then((r) => r.json()); assert.deepEqual(cm.data.map((x) => x.code).sort(), ['mtn_momo', 'orange_money']);
  const old = await upDoc('business_registration', '2020-01-01'); assert.equal(old.status, 422); assert.ok(old.body.error.field_errors.expiry_date, JSON.stringify(old.body));
});

test('A26/A28/A30: documents, KYC submit sync, admin verify/reject/purge, approval', async () => {
  await api('PUT', '/partner/profile/company', { body: { name: `Onb Trans ${stamp}`, registration_number: 'RC/DLA/1' } });
  const ids = {};
  for (const t of ['business_registration', 'tax_certificate', 'transport_licence', 'insurance', 'id_representative']) { const r = await upDoc(t, '2031-05-01'); assert.equal(r.status, 201, JSON.stringify(r.body)); ids[t] = r.body.data.id; }
  await api('PUT', '/partner/kyc/representative', { body: { name: 'Rep', id_type: 'national_id', id_number: 'A1' } });
  const sub = await api('POST', '/partner/kyc/submit'); assert.equal(sub.status, 201, JSON.stringify(sub.body)); assert.equal(sub.body.data.kyc_status, 'Pending Verification'); assert.equal(sub.body.data.changed, true);
  const tok = 'f'.repeat(512); const dv = await api('POST', '/partner/devices', { body: { token: tok, platform: 'android' } }); assert.equal(dv.status, 201, JSON.stringify(dv.body)); assert.equal((await api('POST', '/partner/devices', { body: { token: 'f'.repeat(513), platform: 'android' } })).status, 422); const badCountry = await api('PUT', '/partner/onboarding/address', { body: { city: 'Austin', state: 'Test State', country: 'US', phone: '+12025550123' } }); assert.equal(badCountry.status, 422);
  // address step: state is required, the country is saved as one code and read back by /partner/profile and the admin; approval needs country, city and state
  const noState = await api('PUT', '/partner/onboarding/address', { body: { city: 'Mumbai', country: 'IN', phone: '+919876543210' } }); assert.equal(noState.status, 422); assert.ok(noState.body.error.field_errors.state);
  assert.equal((await api('PUT', '/partner/onboarding/address', { body: { city: 'Mumbai', state: 'Maharashtra', country: 'india', phone: '+919876543210' } })).status, 200);
  const prof = await api('GET', '/partner/profile'); assert.equal(prof.body.data.sections.address.country, 'India'); assert.equal(prof.body.data.sections.address.state, 'Maharashtra'); assert.equal(prof.body.data.country, 'India');
  const [[row]] = await models.sequelize.query('SELECT country, city, state FROM transporters WHERE id = :i', { replacements: { i: prof.body.data.id } }); assert.deepEqual({ ...row }, { country: 'India', city: 'Mumbai', state: 'Maharashtra' });
  const F = require('../../src/services/FleetPartners');
  assert.throws(() => F.assertAddress({ country: 'IN', city: 'Mumbai', state: null }), /Missing: State/);
  // Country Management toggle drives the operating list: India is on by default, switching it off blocks it, on again allows it
  const inOk = await api('PUT', '/partner/onboarding/address', { body: { city: 'Mumbai', state: 'Test State', country: 'IN', phone: '+919876543210' } }); assert.equal(inOk.status, 200, JSON.stringify(inOk.body));
  assert.equal((await api('PUT', '/partner/onboarding/address', { body: { city: 'Mumbai', state: 'Test State', country: 'IN', phone: '+91987654321' } })).status, 422);   // +91 needs exactly 10 digits
  assert.equal((await api('PUT', '/partner/onboarding/address', { body: { city: 'Mumbai', state: 'Test State', country: 'IN', phone: '+9198765432101' } })).status, 422);
  const MC = require('../../src/services/OperatingCountries'); await require('../../src/services/IntlFreight').ensureReference(); await MC.refresh(true);
  await models.sequelize.query("UPDATE countries SET operating_registration=:v WHERE iso2='IN'", { replacements: { v: false } }); await MC.refresh(true);
  assert.equal((await api('PUT', '/partner/onboarding/address', { body: { city: 'Mumbai', state: 'Test State', country: 'IN', phone: '+919876543210' } })).status, 422);
  assert.equal((await (await fetch(`${base}/api/v1/master/countries`)).json()).data.find((c) => c.code === 'IN').operating, false);
  await models.sequelize.query("UPDATE countries SET operating_registration=:v WHERE iso2='IN'", { replacements: { v: true } }); await MC.refresh(true);
  assert.equal((await (await fetch(`${base}/api/v1/master/countries`)).json()).data.find((c) => c.code === 'IN').operating, true);
  const rs = await api('GET', '/partner/review-status'); assert.equal(rs.body.data.registration, 'pending_review'); assert.equal(rs.body.data.kyc, 'pending_review'); assert.equal(rs.body.data.kyc_status, 'Pending Verification');
  const rd = await api('GET', '/partner/dashboard/readiness'); assert.equal(rd.status, 403); assert.equal(rd.body.error.code, 'PARTNER_NOT_ACTIVE');   // locked until approval (item 72); compliance stays open
  const cp = await api('GET', '/partner/compliance'); assert.deepEqual(cp.body.data.items.filter((x) => x.required && x.status === 'missing').map((x) => x.type), ['gst_certificate', 'pan_card', 'goods_carriage_permit', 'incorporation_certificate']);   // the address is now in India, so India's extra documents are asked for
  assert.equal((await api('PUT', '/partner/onboarding/address', { body: { city: 'N\'Djamena', state: 'Test State', country: 'TD', phone: '+23566123456' } })).status, 200);   // back to Chad: the five uploaded documents are the required set
  const cpTd = await api('GET', '/partner/compliance'); assert.deepEqual(cpTd.body.data.items.filter((x) => x.required && x.status === 'missing').map((x) => x.type), []);
  const k = await adm('GET', `/transporters/${tid}/kyc`); assert.equal(k.d.transporter.kyc_status, 'Pending Verification'); assert.equal(k.d.appDocuments.length, 5); const subRow = k.d.history.find((h) => h.action === 'submitted'); assert.ok(subRow); assert.equal(subRow.actor, 'Partner (app)'); assert.equal(subRow.to_status, 'Pending Verification');
  assert.ok(k.d.appDocuments[0].file_url);
  const kl = await adm('GET', '/kyc'); assert.ok(kl.d.rows.some((x) => x.id === tid));
  const early = await adm('POST', `/transporters/${tid}/kyc`, { action: 'approve' }); assert.equal(early.s, 422);
  const noReason = await adm('PATCH', `/transporters/${tid}/app-documents/${ids.insurance}`, { decision: 'reject' }); assert.equal(noReason.s, 422);
  const rej = await adm('PATCH', `/transporters/${tid}/app-documents/${ids.insurance}`, { decision: 'reject', reason: 'Blurry scan' }); assert.equal(rej.s, 200);
  const notes = await api('GET', '/partner/review-notes'); assert.ok(notes.body.data.rejected_documents.some((x) => x.reason === 'Blurry scan'));
  const file = await req(`/admin/fp-api/app-documents/${ids.business_registration}/file?transporter_id=${tid}`); assert.equal(file.status, 200);
  for (const t of Object.keys(ids)) if (t !== 'insurance') assert.equal((await adm('PATCH', `/transporters/${tid}/app-documents/${ids[t]}`, { decision: 'approve' })).s, 200);
  const del = await adm('DELETE', `/transporters/${tid}/app-documents/${ids.insurance}`); assert.equal(del.s, 200);
  assert.equal((await adm('DELETE', `/transporters/${tid}/app-documents/${ids.tax_certificate}`)).s, 409);
  const blocked = await adm('POST', `/transporters/${tid}/kyc`, { action: 'approve' }); assert.equal(blocked.s, 422);
  const again = await upDoc('insurance', '2031-06-01'); assert.equal(again.status, 201);
  assert.equal((await adm('PATCH', `/transporters/${tid}/app-documents/${again.body.data.id}`, { decision: 'approve' })).s, 200);
  assert.equal((await adm('POST', `/transporters/${tid}/kyc`, { action: 'review' })).s, 200); const ok = await adm('POST', `/transporters/${tid}/kyc`, { action: 'approve' }); assert.equal(ok.s, 200, JSON.stringify(ok.j));
  const rd2 = await api('GET', '/partner/dashboard/readiness'); assert.equal(rd2.body.data.can_bid, true);
  const d = await adm('GET', `/transporters/${tid}`); assert.equal(d.d.status, 'Active'); assert.equal(d.d.kyc_status, 'Approved'); assert.equal(d.d.onboarding_status, 'Approved'); const hk = await adm('GET', `/transporters/${tid}/kyc`); const ap = hk.d.history.find((h) => h.action === 'approved'); assert.equal(ap.from_status, 'Under Review'); assert.equal(hk.d.history.find((h) => h.action === 'review_started').from_status, 'Pending Verification'); const nt = await api('GET', '/partner/review-notes'); assert.ok(nt.body.data.rejected_documents.every((x) => x.required === true)); const rs2 = await api('GET', '/partner/review-status'); assert.equal(rs2.body.data.kyc_status, 'Approved'); assert.equal(rs2.body.data.partner_status, 'Active');
});
