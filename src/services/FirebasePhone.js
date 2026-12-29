'use strict';
/**
 * Firebase phone-auth ID token verification (no OTP is generated or stored here).
 * Same checks as Admin SDK verifyIdToken(): RS256 signature against Google's securetoken certs, aud = project id,
 * iss = https://securetoken.google.com/<project>, expiry, sub; plus phone-only rules: sign_in_provider = 'phone',
 * auth_time/iat not older than 5 minutes. The project id comes from the push service account (FCM_PROJECT_ID / key), default aashia-e279b.
 * Also: short-lived signed phone_proof_token (register / reset-password) and in-memory per-phone rate limits.
 */
const crypto = require('node:crypto');
const { ApiError } = require('../utils/apiResponse');
const T = require('./ApiTokens');

const CERTS_URL = process.env.FIREBASE_CERTS_URL || 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const MAX_AGE = Number(process.env.FIREBASE_MAX_TOKEN_AGE || 300);   // seconds
const PROOF_TTL = 600;                                                // seconds
let certs = null; let certsExp = 0;

function projectId() {
  if (process.env.FIREBASE_PROJECT_ID) return process.env.FIREBASE_PROJECT_ID;
  if (process.env.FCM_PROJECT_ID) return process.env.FCM_PROJECT_ID;
  return 'aashia-e279b';
}
async function loadCerts() {
  if (certs && certsExp > Date.now()) return certs;
  const res = await fetch(CERTS_URL); if (!res.ok) throw new ApiError(503, 'Phone sign-in is temporarily unavailable. Try again shortly.', {}, 'FIREBASE_UNAVAILABLE');
  const m = /max-age=(\d+)/.exec(res.headers.get('cache-control') || ''); certs = await res.json(); certsExp = Date.now() + (m ? Number(m[1]) : 3600) * 1000; return certs;
}
const bad = (msg) => new ApiError(401, msg || 'The phone verification is invalid or has expired.', { id_token: [msg || 'The phone verification is invalid or has expired.'] }, 'INVALID_FIREBASE_TOKEN');

/** Returns { phone (E.164), uid, authTime }. Throws ApiError 401 on any failed check. */
async function verifyIdToken(idToken) {
  if (!String(idToken || '').trim()) throw bad('The id_token is required.');
  const parts = String(idToken).trim().split('.'); if (parts.length !== 3) throw bad('The phone verification token is malformed. Please verify your phone number again.');
  let h; let c; try { h = JSON.parse(Buffer.from(parts[0], 'base64url').toString()); c = JSON.parse(Buffer.from(parts[1], 'base64url').toString()); } catch (e) { throw bad(); }
  if (h.alg !== 'RS256' || !h.kid) throw bad();
  const pem = (await loadCerts())[h.kid]; if (!pem) throw bad();
  const okSig = crypto.createVerify('RSA-SHA256').update(`${parts[0]}.${parts[1]}`).verify(pem, Buffer.from(parts[2], 'base64url')); if (!okSig) throw bad();
  const pid = projectId(); const now = Math.floor(Date.now() / 1000); const skew = 60;
  if (c.aud !== pid || c.iss !== `https://securetoken.google.com/${pid}`) throw bad();
  if (!c.sub || typeof c.sub !== 'string') throw bad();
  if (!(c.exp > now) || !(c.iat <= now + skew)) throw bad('The phone verification has expired. Request a new code.');
  const t = Number(c.auth_time || c.iat); if (!t || now - t > MAX_AGE || t > now + skew) throw bad('The phone verification has expired. Request a new code.');
  if (!c.firebase || c.firebase.sign_in_provider !== 'phone') throw bad('Only phone sign-in is accepted.');
  if (!/^\+[1-9]\d{7,14}$/.test(String(c.phone_number || ''))) throw bad();
  return { phone: c.phone_number, uid: c.sub, authTime: t };
}

// ── phone_proof_token: HMAC-signed { phone, exp }, for register / reset-password ──
const sign = (d) => crypto.createHmac('sha256', T.sha('firebase-proof|' + (require('../config').session.secret || require('../config').app.key || 'dev'))).update(d).digest('base64url');
function issueProof(phone) { const body = Buffer.from(JSON.stringify({ p: phone, e: Math.floor(Date.now() / 1000) + PROOF_TTL, n: crypto.randomBytes(8).toString('hex') })).toString('base64url'); return `${body}.${sign(body)}`; }
/** Returns the E.164 phone the proof was issued for, or throws 422. */
function checkProof(token) {
  const [b, s] = String(token || '').split('.'); const e = () => new ApiError(422, 'The phone verification is invalid or has expired.', { phone_proof_token: ['The phone verification is invalid or has expired.'] });
  if (!b || !s) throw e(); const g = sign(b); if (s.length !== g.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(g))) throw e();
  try { const c = JSON.parse(Buffer.from(b, 'base64url').toString()); if (c.e < Date.now() / 1000) throw e(); return c.p; } catch (x) { throw e(); }
}

/** Spends a proof: returns its phone once, then 422. Call it after every other check, just before the change. Only a hash is stored. */
const spending = new Set();
async function useProof(token) {
  const phone = checkProof(token); const h = T.sha(token);
  const used = () => new ApiError(422, 'This phone verification has already been used. Verify your phone number again.', { phone_proof_token: ['This phone verification has already been used.'] });
  if (spending.has(h)) throw used(); spending.add(h); setTimeout(() => spending.delete(h), PROOF_TTL * 1000).unref();   // claimed before any await, so two requests cannot both pass
  const { sequelize } = require('../models'); const n = new Date();
  const [row] = await sequelize.query("SELECT id FROM api_otps WHERE purpose = 'phone_proof' AND code_hash = :h", { replacements: { h }, type: 'SELECT' });
  if (row) throw used();
  await sequelize.query("INSERT INTO api_otps (login, purpose, code_hash, attempts, expires_at, consumed_at, created_at, updated_at) VALUES (:l,'phone_proof',:h,0,:e,:n,:n,:n)", { replacements: { l: phone.replace(/^\+/, ''), h, e: new Date(n.getTime() + PROOF_TTL * 1000), n } });
  return phone;
}

// ── per-phone rate limit (per-IP is the route middleware) ──
const hits = new Map();
function rateLimitPhone(phone, max = Number(process.env.FIREBASE_PHONE_LIMIT || 10), windowSec = 600) {
  const now = Date.now(); const arr = (hits.get(phone) || []).filter((x) => now - x < windowSec * 1000); arr.push(now); hits.set(phone, arr);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((x) => now - x < windowSec * 1000)) hits.delete(k);
  if (arr.length > max) throw new ApiError(429, 'Too many attempts. Try again later.', {}, 'RATE_LIMITED');
}

module.exports = { verifyIdToken, issueProof, checkProof, useProof, rateLimitPhone, projectId };
