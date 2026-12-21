'use strict';
// Driver Administration extras: transporter-app application intake (scoped to the caller), GPS device registry + feed, scheduled sweep wiring.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
const Ops = require('../../src/services/driver/ops');
const sq = models.sequelize;
let server; let base; let T1; let T2;
const stamp = Date.now().toString().slice(-6);
const plus = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
async function api(method, path, { body, token, form } = {}) {
  const init = { method, headers: token ? { authorization: `Bearer ${token}` } : {} };
  if (form) init.body = form; else if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await fetch(`${base}/api/v1${path}`, init); const t = await res.text(); let b; try { b = JSON.parse(t); } catch (e) { b = t; } return { status: res.status, body: b };
}
const reg = async (n) => (await api('POST', '/auth/register', { body: { name: `DA Partner ${n} ${stamp}`, phone: `+23768${stamp}${n}`, email: `da${n}${stamp}@example.com`, password: 'Passw0rd!x', account_type: 'transporter' } })).body.data.access_token;
const appForm = (o = {}) => { const fd = new FormData(); Object.entries({ first_name: 'Mobi', last_name: 'Driver', dob: '1988-02-02', phone: `+23769${stamp}1`, country: 'Cameroon', address: 'Douala', licence_no: `MOB-${stamp}`, licence_category: 'CE', licence_expiry: plus(400), emergency_contact: 'Z · +237 6', medical_fit: 'true', transporter_id: '999999', ...o }).forEach(([k, v]) => fd.append(k, v)); fd.append('licence_document', new Blob(['%PDF-1.4\n%%EOF'], { type: 'application/pdf' }), 'l.pdf'); return fd; };

test.before(async () => { server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; T1 = await reg(1); T2 = await reg(2);
  // partners must be verified, KYC-approved and Active before the transporter app lets them act (server-side lock); this is the throwaway test DB
  for (const t of [T1, T2]) await api('GET', '/partner/profile', { token: t });   // creates the partner record
  await sq.query("UPDATE app_accounts SET phone_verified_at = :t", { replacements: { t: new Date() } });
  await sq.query("UPDATE transporters SET status = 'Active', kyc_status = 'Approved', onboarding_status = 'Approved'"); });
test.after(() => server.close());

test('transporter app: driver application intake is scoped to the caller and de-duplicated', async () => {
  assert.equal((await api('POST', '/partner/driver-applications', { form: appForm() })).status, 401);
  let r = await api('POST', '/partner/driver-applications', { token: T1, form: appForm({ licence_no: '' }) }); assert.equal(r.status, 422, JSON.stringify(r.body));
  r = await api('POST', '/partner/driver-applications', { token: T1, form: appForm() }); assert.equal(r.status, 201, JSON.stringify(r.body)); const id = r.body.data.id; assert.equal(r.body.data.status, 'Submitted');
  const [row] = await sq.query('SELECT transporter_id, source FROM driver_applications WHERE id = :i', { replacements: { i: id }, type: 'SELECT' });
  assert.notEqual(Number(row.transporter_id), 999999, 'transporter_id from the body is ignored'); assert.equal(row.source, 'Transporter App');
  r = await api('POST', '/partner/driver-applications', { token: T1, form: appForm() }); assert.equal(r.status, 409, 'duplicate open application');
  assert.equal((await api('GET', `/partner/driver-applications/${id}`, { token: T1 })).status, 200);
  assert.equal((await api('GET', `/partner/driver-applications/${id}`, { token: T2 })).status, 404, 'another transporter cannot read it');
  r = await api('GET', '/partner/driver-applications', { token: T2 }); assert.equal(r.status, 200); assert.equal(r.body.data.rows.length, 0);
  r = await api('GET', '/partner/driver-applications', { token: T1 }); assert.equal(r.body.data.rows.length, 1);
});

test('GPS devices: registry, feed updates last position, unknown/inactive devices rejected', async () => {
  const admin = { id: null, name: 'Test', role: 'super_admin' }; const ts = new Date().toISOString().slice(0, 19).replace('T', ' ');
  await sq.query(`INSERT INTO vehicles (plate, type, status, created_at, updated_at) VALUES ('GPS-${stamp}','Truck','Available','${ts}','${ts}')`);
  const [v] = await sq.query("SELECT id FROM vehicles WHERE plate = :p", { replacements: { p: `GPS-${stamp}` }, type: 'SELECT' });
  await assert.rejects(Ops.saveDevice({ device_id: 'x' }, admin)); const d = await Ops.saveDevice({ device_id: `DEV-${stamp}`, vehicle_id: v.id }, admin); assert.equal(d.status, 'Active');
  await assert.rejects(Ops.saveDevice({ device_id: `DEV-${stamp}` }, admin), /already registered/);
  assert.equal(d.last_latitude, null, 'no position until the feed reports one');
  process.env.GPS_INGEST_KEY = 'test-gps-key-0123456789';
  const post = (b) => fetch(base + '/api/gps/positions', { method: 'POST', headers: { 'content-type': 'application/json', 'x-gps-key': process.env.GPS_INGEST_KEY }, body: JSON.stringify(b) });
  let r = await post({ device_id: 'NOPE-DEV', lat: 4, lng: 9 }); assert.equal(r.status, 422);
  r = await post({ device_id: `DEV-${stamp}`, lat: 4.05, lng: 9.7, speed: 40 }); assert.equal(r.status, 422, 'no in-flight shipment on the vehicle, but the device is still seen');
  const [g] = await sq.query('SELECT last_latitude, last_seen_at FROM driver_gps_devices WHERE id = :i', { replacements: { i: d.id }, type: 'SELECT' }); assert.equal(Number(g.last_latitude), 4.05); assert.ok(g.last_seen_at);
  await Ops.saveDevice({ status: 'Inactive' }, admin, d.id); r = await post({ device_id: `DEV-${stamp}`, lat: 4, lng: 9 }); assert.equal(r.status, 422);
  delete process.env.GPS_INGEST_KEY;
});
