'use strict';
/** HS256 JWT access tokens (no extra dependency) + opaque hashed refresh tokens + hashed OTPs. */
const crypto = require('node:crypto');
const config = require('../config');

const ACCESS_TTL = Number(process.env.API_ACCESS_TTL || 3600);            // seconds
const REFRESH_TTL = Number(process.env.API_REFRESH_TTL || 60 * 86400);    // seconds
const b64 = (b) => Buffer.from(b).toString('base64url');
const sign = (data) => crypto.createHmac('sha256', String(config.session.secret || config.session.key || config.app.key || 'dev')).update(data).digest('base64url');
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function signAccess(user) {
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64(JSON.stringify({ sub: String(user.id), role: user.role, iat: now, exp: now + ACCESS_TTL }))}`;
  return `${body}.${sign(body)}`;
}
function verifyAccess(token) {
  const p = String(token || '').split('.');
  if (p.length !== 3) return null;
  const good = sign(`${p[0]}.${p[1]}`);
  if (p[2].length !== good.length || !crypto.timingSafeEqual(Buffer.from(p[2]), Buffer.from(good))) return null;
  try { const c = JSON.parse(Buffer.from(p[1], 'base64url').toString()); return c.exp > Date.now() / 1000 ? c : null; } catch (_) { return null; }
}
const newRefresh = () => crypto.randomBytes(40).toString('base64url');
// TESTING: all OTPs (email/phone verify, reset, 2FA, delivery) are the fixed code below.
// Set STATIC_OTP=off in .env to restore random codes before going live.
const STATIC_OTP = '123456';
const newOtp = () => process.env.STATIC_OTP === 'off' ? String(crypto.randomInt(0, 1000000)).padStart(6, '0') : STATIC_OTP;
const _randomOtp = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');

module.exports = { ACCESS_TTL, REFRESH_TTL, signAccess, verifyAccess, newRefresh, newOtp, sha };
