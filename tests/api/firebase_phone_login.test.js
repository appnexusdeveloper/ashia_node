'use strict';
// Firebase phone-OTP sign-in: token checks, per-app login, driver activation by phone, verify-phone proof, register/reset reuse.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const PID = 'aashia-e279b';
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const certServer = http.createServer((q, s) => { s.setHeader('content-type', 'application/json'); s.setHeader('cache-control', 'max-age=60'); s.end(JSON.stringify({ k1: publicKey.export({ type: 'spki', format: 'pem' }) })); });
let certUrl;
const stamp = Date.now().toString().slice(-6);

const mint = (phone, over = {}, key = privateKey) => {
  const now = Math.floor(Date.now() / 1000);
  const c = { aud: PID, iss: `https://securetoken.google.com/${PID}`, sub: 'uid' + phone, iat: now, auth_time: now, exp: now + 3600, phone_number: phone, firebase: { sign_in_provider: 'phone', identities: { phone: [phone] } }, ...over };
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' })).toString('base64url'); const p = Buffer.from(JSON.stringify(c)).toString('base64url');
  return `${h}.${p}.${crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key).toString('base64url')}`;
};

let app; let models; let server; let base;
test.before(async () => {
  await new Promise((r) => certServer.listen(0, r)); certUrl = `http://127.0.0.1:${certServer.address().port}/`;
  process.env.FIREBASE_CERTS_URL = certUrl; process.env.FIREBASE_PROJECT_ID = PID; process.env.FIREBASE_PHONE_LIMIT = '1000';
  app = require('../../src/app'); models = require('../../src/models');
  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.close(); certServer.close(); });
const post = async (path, body) => { const r = await fetch(`${base}/api/v1${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => ({})) }; };

test('token checks: bad signature, wrong aud, old, non-phone provider all 401', async () => {
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey; const now = Math.floor(Date.now() / 1000); const ph = `+2376${stamp}01`;
  for (const t of ['junk', mint(ph, {}, other), mint(ph, { aud: 'other' }), mint(ph, { auth_time: now - 400, iat: now - 400 }), mint(ph, { exp: now - 5 }), mint(ph, { firebase: { sign_in_provider: 'password' } })]) {
    const r = await post('/partner/auth/firebase/login', { id_token: t }); assert.equal(r.status, 401, JSON.stringify(r.body)); assert.equal(r.body.error.code, 'INVALID_FIREBASE_TOKEN');
  }
  assert.equal((await post('/partner/auth/firebase/login', {})).status, 422);
});

test('unknown phone: 404 ACCOUNT_NOT_FOUND with field_errors, in every app', async () => {
  for (const p of ['/partner/auth/firebase/login', '/customer/auth/firebase/login', '/driver/auth/firebase/login']) {
    const r = await post(p, { id_token: mint(`+2376${stamp}99`) }); assert.equal(r.status, 404); assert.equal(r.body.error.code, 'ACCOUNT_NOT_FOUND'); assert.ok(r.body.error.field_errors.phone);
  }
});

test('partner and customer login by phone; Pending status still returns a token; wrong app is not found', async () => {
  const pp = `+2376${stamp}11`; const cp = `+2376${stamp}12`;
  await models.User.create({ name: 'P', phone: pp, email: `p${stamp}@t.io`, password: 'Passw0rd!x', role: 'transporter', account_type: 'transporter', partner_status: 'pending', is_active: true });
  await models.User.create({ name: 'C', phone: cp, email: `c${stamp}@t.io`, password: 'Passw0rd!x', role: 'individual', account_type: 'individual', is_active: true });
  const a = await post('/partner/auth/firebase/login', { id_token: mint(pp), device_id: 'd1', platform: 'android' });
  assert.equal(a.status, 200, JSON.stringify(a.body)); assert.ok(a.body.data.access_token); assert.equal(a.body.data.status, 'pending'); assert.ok(a.body.data.partner);
  const u = await models.User.findOne({ where: { phone: pp } }); assert.ok(u.firebase_verified_at && u.phone_verified_at);
  const c = await post('/customer/auth/firebase/login', { id_token: mint(cp) }); assert.equal(c.status, 200); assert.ok(c.body.data.customer);
  assert.equal((await post('/customer/auth/firebase/login', { id_token: mint(pp) })).status, 404);
  assert.equal((await post('/partner/auth/firebase/login', { id_token: mint(cp) })).status, 404);
});

test('driver added by a transporter is activated by the first Firebase login, no password', async () => {
  const dp = `+2376${stamp}13`; const d = await models.Driver.create({ code: `FDR${stamp}`, name: 'Fire Driver', phone: dp, status: 'Pending' });
  const r = await post('/driver/auth/firebase/login', { id_token: mint(dp), device_id: 'd', platform: 'android' });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.data.must_set_password, false); assert.equal(r.body.data.driver.code, d.code); assert.ok(r.body.data.access_token);
  await d.reload(); assert.ok(d.user_id); const u = await models.AppUser.findByPk(d.user_id); assert.ok(u.phone_verified_at && u.firebase_verified_at);
  const again = await post('/driver/auth/firebase/login', { id_token: mint(dp) }); assert.equal(again.status, 200); assert.equal(again.body.data.driver.id, d.id);
});

test('verify-phone proof is accepted by register and reset-password', async () => {
  const np = `+2376${stamp}14`;
  const v = await post('/auth/firebase/verify-phone', { id_token: mint(np) }); assert.equal(v.status, 200); assert.equal(v.body.data.verified, true); const proof = v.body.data.phone_proof_token;
  const bad = await post('/auth/register', { name: 'Nina', phone: `+2376${stamp}15`, password: 'Passw0rd!x', phone_proof_token: proof }); assert.equal(bad.status, 422);
  const reg = await post('/auth/register', { name: 'Nina', phone: np, password: 'Passw0rd!x', email: `n${stamp}@t.io`, phone_proof_token: proof }); assert.equal(reg.status, 201, JSON.stringify(reg.body)); assert.equal(reg.body.data.otp_sent, false);
  const rs = await post('/auth/reset-password', { login: np, password: 'NewPassw0rd!y', phone_proof_token: (await post('/auth/firebase/verify-phone', { id_token: mint(np) })).body.data.phone_proof_token }); assert.equal(rs.status, 200, JSON.stringify(rs.body));
  assert.equal((await post('/auth/login', { login: np, password: 'NewPassw0rd!y' })).status, 200);
  assert.equal((await post('/auth/reset-password', { login: np, password: 'Another1!zz', phone_proof_token: 'x.y' })).status, 422);
});
