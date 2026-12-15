'use strict';
// OTP_STATIC (dev/test only): fixed OTP 123456 for register/resend/verify; off by default; refused in production.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
const StaticOtp = require('../../src/support/StaticOtp');

let server; let base; const stamp = Date.now().toString().slice(-6);
async function api(method, path, { body, tok } = {}) {
  const init = { method, headers: { ...(tok ? { authorization: `Bearer ${tok}` } : {}) } };
  if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await fetch(`${base}/api/v1${path}`, init); let b; try { b = await res.json(); } catch (e) { b = {}; } return { status: res.status, body: b };
}
const reg = (n) => api('POST', '/partner/register', { body: { name: `Static Otp ${n} ${stamp}`, phone: `+23570${stamp.slice(1)}${n}`, email: `so${n}${stamp}@example.com`, password: 'Passw0rd!x', account_type: 'transporter' } });
test.before(async () => { await models.sequelize.authenticate(); await require('../../src/middleware/session').init(); server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(async () => { delete process.env.OTP_STATIC; server.close(); await models.sequelize.close(); });

test('flag off: 123456 is rejected unless it is the real code; no debug_otp', async () => {
  process.env.OTP_STATIC = 'false'; const r = await reg(1); assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.notEqual(r.body.data.debug_otp, '123456');   // random code (the test runner enables ALLOW_DEBUG_OTP separately)
  const v = await api('POST', '/auth/otp/verify', { body: { login: `+23570${stamp.slice(1)}1`, otp: '123456' } }); assert.equal(v.status, 422);
});

test('flag on: OTP is 123456, debug_otp returned, verify works and unlocks onboarding', async () => {
  process.env.OTP_STATIC = 'true'; const r = await reg(2); assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.data.debug_otp, '123456'); const tok = r.body.data.access_token;
  assert.equal((await api('PUT', '/partner/onboarding/type', { tok, body: { partner_type: 'transport_company' } })).body.error.code, 'PHONE_NOT_VERIFIED');
  const rs = await api('POST', '/auth/otp/resend', { body: { login: `+23570${stamp.slice(1)}2` } }); assert.equal(rs.body.data.debug_otp, '123456');
  const bad = await api('POST', '/auth/otp/verify', { body: { login: `+23570${stamp.slice(1)}2`, otp: '000000' } }); assert.equal(bad.status, 422);
  const v = await api('POST', '/auth/otp/verify', { body: { login: `+23570${stamp.slice(1)}2`, otp: '123456' } }); assert.equal(v.status, 200, JSON.stringify(v.body)); assert.equal(v.body.data.phone_verified, true);
  const co = await api('PUT', '/partner/onboarding/type', { tok: v.body.data.access_token, body: { partner_type: 'transport_company' } }); assert.notEqual((co.body.error || {}).code, 'PHONE_NOT_VERIFIED'); assert.equal(co.status, 200, JSON.stringify(co.body));
});

test('production: flag is ignored and startup is refused', () => {
  process.env.OTP_STATIC = 'true'; const prev = process.env.NODE_ENV; process.env.NODE_ENV = 'production';
  try { assert.equal(StaticOtp.enabled(), false); assert.throws(() => StaticOtp.assertSafe(), /not allowed/); } finally { process.env.NODE_ENV = prev; if (prev === undefined) delete process.env.NODE_ENV; }
});
