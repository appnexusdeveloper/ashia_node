'use strict';
// Driver app uploads/profile data appear in the admin driver record; driver-type endpoint; employment next step.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app'); const models = require('../../src/models');
let server; let base; let T; let drv; const stamp = Date.now().toString().slice(-6); const phone = `+23767${stamp}1`;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(32)]);
async function api(method, path, { body, token = T, form } = {}) {
  const init = { method, headers: token ? { authorization: `Bearer ${token}` } : {} };
  if (form) init.body = form; else if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
  const r = await fetch(`${base}/api/v1/driver${path}`, init); const t = await r.text(); let b; try { b = JSON.parse(t); } catch (e) { b = t; } return { status: r.status, body: b };
}
const up = (path, fields, field) => { const fd = new FormData(); for (const [k, v] of Object.entries(fields || {})) fd.append(k, v); fd.append(field || 'file', new Blob([PNG], { type: 'image/png' }), 'a.png'); return api('POST', path, { form: fd }); };
const settle = () => new Promise((r) => setTimeout(r, 400));

test.before(async () => {
  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
  drv = await models.Driver.create({ code: `DRV${stamp}`, name: 'Sync Driver', phone, status: 'Under Review' });
  const v = await api('POST', '/auth/activate/verify-details', { body: { driver_id: drv.code, phone }, token: null });
  const o = await api('POST', '/auth/otp/verify', { body: { login: phone, otp: v.body.data.debug_otp }, token: null }); T = o.body.data.access_token;
});
test.after(() => server.close());

test('app uploads and profile reach the admin driver record', async () => {
  assert.equal((await api('PUT', '/profile/emergency-contact', { body: { name: 'Marie', phone: '+237670000001', relationship: 'Spouse' } })).status, 200);
  assert.equal((await api('PUT', '/profile/address', { body: { street: '12 Rue X', city: 'Douala', region: 'Littoral', country: 'Cameroon', nationality: 'Cameroonian' } })).status, 200);
  assert.equal((await api('PUT', '/profile/contact', { body: { email: `sync${stamp}@example.com` } })).status, 200);
  assert.equal((await up('/profile/photo', {}, 'photo')).status, 200);
  assert.equal((await api('PUT', '/licence', { body: { number: `LIC${stamp}`, issue_date: '2022-01-01', expiry_date: '2030-01-01' } })).status, 200);
  assert.equal((await up('/licence/documents', { side: 'front' }, 'front')).status, 201);
  assert.equal((await up('/documents', { type: 'national_id', number: 'ID123' })).status, 201);
  await settle();
  const AS = require('../../src/services/driver/AppSync'); await AS.syncDriver(drv.id);
  const core = require('../../src/services/driver/core'); const admin = { id: 1, name: 'Admin', role: 'super_admin', permissions: ['*'] };
  const d = await core.get(drv.id, admin);
  assert.equal(d.email, `sync${stamp}@example.com`); assert.match(d.emergency_contact, /Marie/); assert.match(d.address, /Douala/); assert.ok(d.photo, 'photo');
  const lic = await core.licences(drv.id, admin); const L = (lic.licences || lic)[0]; assert.ok(L && L.front_path, 'licence front image');
  const docs = await core.documents(drv.id, admin); assert.ok(docs.documents.some((x) => x.doc_type === 'Identity Proof'), 'identity document');
  const again = await AS.syncDriver(drv.id); assert.equal(again.documents, 0, 'idempotent');
});

test('driver-type endpoint and the employment next step', async () => {
  assert.equal((await api('PUT', '/profile/driver-type', { body: { driver_type: 'bogus' } })).status, 422);
  const r = await api('PUT', '/profile/driver-type', { body: { driver_type: 'owner_operator' } }); assert.equal(r.status, 200); assert.equal(r.body.data.employment_type, 'Independent');
  const core = require('../../src/services/driver/core'); const d = await core.get(drv.id, { id: 1, name: 'Admin', role: 'super_admin', permissions: ['*'] });
  assert.equal(d.app_driver_type.code, 'owner_operator'); assert.ok(Array.isArray(d.next_steps));
});

test('unverified driver: cannot go online, restricted dashboard, wallet lists identity docs + selfie, photo URL works', async () => {
  const on = await api('PUT', '/availability/status', { body: { online: true } }); assert.equal(on.status, 403, JSON.stringify(on.body)); assert.equal(on.body.error.code, 'NOT_ELIGIBLE');
  assert.equal((await api('PUT', '/availability/status', { body: { online: false } })).status, 200);
  assert.equal((await models.Driver.findByPk(drv.id)).status, 'Under Review', 'going offline must not overwrite an ineligible driver status');
  const dash = await api('GET', '/dashboard'); assert.equal(dash.status, 200); assert.deepEqual(dash.body.data.quick_actions, []); assert.equal(dash.body.data.restricted, true);
  assert.equal((await up('/verification/selfie', {}, 'selfie')).status, 201);
  const docs = await api('GET', '/documents'); const kinds = docs.body.data.map((x) => x.type); assert.ok(kinds.includes('national_id') && kinds.includes('selfie') && kinds.includes('licence'), kinds.join());
  const pr = await api('GET', '/profile'); assert.ok(pr.body.data.photo_url, 'photo_url');
  const img = await fetch(pr.body.data.photo_url.replace(/^https?:\/\/[^/]+/, base), { headers: { authorization: `Bearer ${T}` } }); assert.equal(img.status, 200);
  assert.equal((await fetch(`${base}/api/v1/driver/profile/photo`)).status, 401);
});

test('profile address shape and placeholder email', async () => {
  assert.equal((await api('PUT', '/profile/address', { body: { address: '5 Avenue Y', city: 'Yaoundé', country: 'Cameroon', nationality: 'Cameroonian' } })).status, 200);
  const p = (await api('GET', '/profile')).body.data;
  assert.equal(p.address.address, '5 Avenue Y'); assert.equal(p.address.city, 'Yaoundé'); assert.equal(p.address.nationality, 'Cameroonian');
  await models.AppUser.update({ email: '23566004003@phone.ashia.local' }, { where: { phone } });
  assert.equal((await api('GET', '/profile')).body.data.email, null);
});
