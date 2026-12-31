'use strict';
/**
 * Local / test server only: one approved transporter with a vehicle and driver in Mumbai, to test a Bandra -> Colaba move.
 * Run: npm run migrate && node scripts/seed-local-test.js   (set TEST_PASSWORD to choose the app password). Safe to re-run.
 */
require('dotenv').config();
const crypto = require('node:crypto');
if (process.env.NODE_ENV === 'production' || process.env.APP_ENV === 'production' || !['127.0.0.1', 'localhost', undefined, ''].includes(process.env.DB_HOST)) {
  console.error('Refused: this script writes test data and runs only against a local database.'); process.exit(1);
}
const app = require('../src/app');
const { sequelize } = require('../src/models');

const PLACE = { lat: 19.0596, lng: 72.8295 };   // Bandra
const CODE = 'TEST-MUM';
const USERS = { transporter: { name: 'Test Transport Mumbai', email: 'test.transporter.mumbai@example.com', phone: '+919000000101' }, driver: { name: 'Test Driver Mumbai', email: 'test.driver.mumbai@example.com', phone: '+919000000102' } };
const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });

(async () => {
  if ((await q('SELECT id FROM transporters WHERE code = :c', { c: CODE })).length) { console.log('The Mumbai test transporter already exists; nothing changed.'); return; }
  const password = process.env.TEST_PASSWORD || `Test-${crypto.randomBytes(6).toString('hex')}`;
  const server = app.listen(0); await new Promise((r) => server.once('listening', r));
  const ids = {};
  for (const [type, u] of Object.entries(USERS)) {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...u, password, account_type: type }) });
    const j = await r.json(); if (!r.ok) throw new Error(`Could not register the ${type}: ${JSON.stringify(j)}`);
    ids[type] = j.data.user.id;
  }
  server.close();
  const n = new Date(); const until = new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10);
  await run('UPDATE app_accounts SET phone_verified_at = :n, is_active = :y WHERE id IN (:ids)', { n, y: true, ids: Object.values(ids) });
  if (!(await q('SELECT id FROM transporters WHERE user_id = :u', { u: ids.transporter })).length) await run("INSERT INTO transporters (code, name, user_id, created_at, updated_at) VALUES (:c,:nm,:u,:n,:n)", { c: CODE, nm: USERS.transporter.name, u: ids.transporter, n });
  await run("UPDATE transporters SET code = :c, status = 'Active', kyc_status = 'Approved', onboarding_status = 'Approved', country = 'India', rating = 4.5, base_lat = :la, base_lng = :lo, live_lat = :la, live_lng = :lo, live_updated_at = :n WHERE user_id = :u", { c: CODE, la: PLACE.lat, lo: PLACE.lng, n, u: ids.transporter });
  const [t] = await q('SELECT id FROM transporters WHERE code = :c', { c: CODE });
  await run("INSERT INTO vehicles (plate, type, transporter_id, capacity, status, verification_status, payload_kg, insurance_expiry, fitness_expiry, permit_expiry, created_at, updated_at) VALUES ('MH-02-TE-0001','Small pickup (Tata Ace)',:t,'750 kg','Available','Verified',750,:d,:d,:d,:n,:n)", { t: t.id, d: until, n });
  await run("INSERT INTO drivers (code, name, phone, status, verification_status, transporter_id, user_id, created_at, updated_at) VALUES ('TEST-DRV-MUM',:nm,:p,'Available','Verified',:t,:u,:n,:n)", { nm: USERS.driver.name, p: USERS.driver.phone, t: t.id, u: ids.driver, n });
  const [d] = await q("SELECT id FROM drivers WHERE code = 'TEST-DRV-MUM'");
  await run("INSERT INTO driver_records (driver_id, kind, status, data, created_at, updated_at) VALUES (:d,'availability','submitted',:x,:n,:n)", { d: d.id, x: JSON.stringify({ online: true }), n });
  console.log('Created the Mumbai test transporter, vehicle MH-02-TE-0001 and driver.');
  for (const [type, u] of Object.entries(USERS)) console.log(`  ${type}: ${u.email} / ${u.phone}`);
  console.log(`  password (shown once): ${password}`);
})().then(() => process.exit(0)).catch((e) => { console.error(e.message); process.exit(1); });
