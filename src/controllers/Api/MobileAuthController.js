'use strict';
/** Transporter App API v1: auth, app config, master data. Bodies are JSON; responses use the ApiResponse envelope. */
const models = require('../../models');
const config = require('../../config');
const T = require('../../services/ApiTokens');
const { ApiError, ok } = require('../../utils/apiResponse');
const COUNTRY_REFERENCE = require('../../support/MobileReference');
const StaticOtp = require('../../support/StaticOtp');

const { sequelize } = models;
const now = () => new Date();
const plus = (sec) => new Date(Date.now() + sec * 1000);
const str = (v) => (typeof v === 'string' ? v.trim() : (v == null ? '' : String(v).trim()));
const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const normPhone = (v) => { const s = str(v); return s.startsWith('+') ? '+' + s.replace(/\D/g, '') : s.replace(/\D/g, ''); };
const validPhone = (v) => require('../../support/Phones').valid(v);
const ACCOUNT_TYPES = ['individual', 'company', 'transporter', 'driver', 'fleet_owner', 'agent'];
const otpKey = (login) => (login.includes('@') ? login.toLowerCase() : normPhone(login).replace(/^\+/, ''));   // phones keyed by digits only, so +91.. and 91.. match

function validate(rules) {
  const errs = {};
  for (const [f, msg] of Object.entries(rules)) if (msg) errs[f] = [msg];
  if (Object.keys(errs).length) throw new ApiError(422, 'The given data was invalid.', errs);
}

// A customer who signed up by phone has only an internal placeholder address: show it as "no e-mail".
const customerEmail = (u) => (u.role === 'individual' && /@phone\.ashia\.local$/.test(u.email || '') ? null : u.email || null);
const publicUser = (u) => ({ country_code: require('../../support/CurrencyRule').userCountry(u), id: u.id, name: u.name, phone: u.phone || null, email: customerEmail(u), role: u.role, partner_id: u.partner_id == null ? null : u.partner_id, partner_status: u.partner_status || null, locale: u.locale || 'en', phone_verified: !!u.phone_verified_at });

async function findByLogin(login) {
  const l = str(login);
  if (!l) return null;
  const either = async (where) => (await models.AppUser.findOne({ where })) || models.User.findOne({ where });
  if (l.includes('@')) return either(sequelize.where(sequelize.fn('lower', sequelize.col('email')), l.toLowerCase()));
  const d = normPhone(l).replace(/^\+/, '');
  const c = new Set([d]);
  for (let k = 1; k <= 3; k++) if (d.length - k >= 8 && d.slice(0, k) === d.slice(k, 2 * k)) c.add(d.slice(k));   // app sent the country code twice (e.g. +91 + 91XXXXXXXXXX)
  const list = [...c]; list.push(...list.map((x) => '+' + x));
  const hit = await either({ phone: { [require('sequelize').Op.in]: list } });
  if (hit) return hit;
  // Stored numbers are E.164: a login typed without the country code is read as the default country's.
  const PN = require('../../services/PhoneNumbers'); const e164 = PN.toE164(l, require('../../support/CurrencyRule').defaultCountry());
  return e164 ? either({ phone: e164 }) : null;
}

const REFRESH_GRACE = new Map(); const REFRESH_GRACE_MS = Number(process.env.API_REFRESH_GRACE_SECONDS || 30) * 1000;
async function issueTokens(user, req) {
  const refresh = T.newRefresh();
  await sequelize.query('INSERT INTO api_refresh_tokens (user_id, token_hash, expires_at, user_agent, ip, created_at, updated_at) VALUES (:u,:h,:e,:ua,:ip,:n,:n)',
    { replacements: { u: user.id, h: T.sha(refresh), e: plus(T.REFRESH_TTL), ua: req && req.get ? String(req.get('User-Agent') || '').slice(0, 190) : null, ip: req && req.ip ? String(req.ip).slice(0, 64) : null, n: now() } });
  try { await require('../../services/Iam').recordLogin(req, { userId: user.id, username: user.email || user.phone || ('app#' + user.id), status: 'success', reason: 'mobile app (' + (user.role || user.account_type || 'app') + ')' }); } catch (_) { /* never blocks login */ }
  return { access_token: T.signAccess(user), refresh_token: refresh, token_type: 'Bearer', expires_in: T.ACCESS_TTL, user: publicUser(user) };
}

// Without a gateway no SMS can arrive; only local development (fixed or debug code) may carry on without one.
const smsOptional = () => StaticOtp.enabled() || devOtpOn();
function assertSms() {
  if (!process.env.SMS_GATEWAY_URL && !smsOptional()) throw new ApiError(503, 'SMS verification is not available right now.', {}, 'SMS_NOT_CONFIGURED');
}
/** The number the gateway gets: E.164, however the user typed it. */
const smsTarget = (user, login) => (login.includes('@') ? login.toLowerCase() : require('../../services/PhoneNumbers').store(user.phone || login, user.country));

async function createOtp(login, purpose, smsTo) {
  if (!login.includes('@') && purpose !== 'delivery') assertSms();
  const send = smsTo || login; login = otpKey(login);   // one key per phone/email so create and check always agree
  const code = StaticOtp.enabled() ? StaticOtp.CODE : T.newOtp();
  await sequelize.query('UPDATE api_otps SET consumed_at=:n WHERE login=:l AND purpose=:p AND consumed_at IS NULL', { replacements: { n: now(), l: login, p: purpose } });
  await sequelize.query('INSERT INTO api_otps (login, purpose, code_hash, attempts, expires_at, created_at, updated_at) VALUES (:l,:p,:h,0,:e,:n,:n)',
    { replacements: { l: login, p: purpose, h: T.sha(code), e: plus(600), n: now() } });
  if (devOtpOn()) console.log(`[otp] ${purpose} code for ${login}: ${code}`);   // local development only: never on a server
  if (send.includes('@') && !send.endsWith('@phone.ashia.local')) require('../../utils/mailer').send({ to: login, subject: 'Your ASHIA verification code', text: `Your verification code is ${code}. It expires in 10 minutes.` }).catch(() => {});
  if (!send.includes('@') && purpose !== 'delivery' && process.env.SMS_GATEWAY_URL) {   // success is reported only when the gateway accepts the message
    const sent = await require('../../services/Sms').send(send, `Your ASHIA verification code is ${code}. It expires in 10 minutes.`);
    if (!sent && !smsOptional()) throw new ApiError(502, 'The verification SMS could not be sent. Please try again later.', {}, 'SMS_SEND_FAILED');
  }
  return code;
}
async function checkOtp(login, purpose, code) {
  login = otpKey(login);
  const [row] = await sequelize.query('SELECT * FROM api_otps WHERE login=:l AND purpose=:p AND consumed_at IS NULL ORDER BY id DESC LIMIT 1', { replacements: { l: login, p: purpose }, type: 'SELECT' });
  if (StaticOtp.enabled() && str(code) === StaticOtp.CODE) return;   // dev/test flag OTP_STATIC (never in production)
  const bad = () => new ApiError(422, 'The code is invalid or has expired.', { otp: ['The code is invalid or has expired.'] });
  if (!row || new Date(row.expires_at) < now() || row.attempts >= 5) throw bad();
  if (row.code_hash !== T.sha(str(code))) { await sequelize.query('UPDATE api_otps SET attempts=attempts+1 WHERE id=:i', { replacements: { i: row.id } }); throw bad(); }
  await sequelize.query('UPDATE api_otps SET consumed_at=:n WHERE id=:i', { replacements: { n: now(), i: row.id } });
}
// debug_otp is returned ONLY when APP_ENV=development (or local/test); never in staging or production.
const devOtpOn = () => process.env.ALLOW_DEBUG_OTP !== '0' && ['development', 'local', 'test'].includes(String(config.app.env).toLowerCase()) && process.env.NODE_ENV !== 'production' && !process.env.RENDER && !process.env.RENDER_EXTERNAL_URL;
const devOtp = (code) => (devOtpOn() ? { debug_otp: code } : {});

const C = {
  async register(req, res) {
    const b = req.body || {};
    const name = str(b.name); const email = str(b.email).toLowerCase(); const phone = normPhone(b.phone); const password = String(b.password || '');
    const country = str(b.country).toUpperCase();
    const partnerRoute = /\/partner\/register(?:\?|$)/.test(req.originalUrl || req.path);
    const type = str(b.account_type) || (partnerRoute ? 'transporter' : 'individual');
    if (partnerRoute && !['transporter', 'fleet_owner', 'company'].includes(type)) throw new ApiError(422, 'The given data was invalid.', { account_type: ['A partner account must be a transporter, fleet owner or company.'] });
    validate({
      name: name.length < 2 ? 'The name field is required.' : null,
      phone: !validPhone(phone) ? 'A valid phone number is required.' : null,
      email: email && !isEmail(email) ? 'The email must be a valid email address.' : null,
      password: password.length < 8 ? 'The password must be at least 8 characters.' : null,
      country: country && !/^[A-Z]{2}$/.test(country) ? 'The country must be a 2-letter ISO code (e.g. CM).' : null,
      account_type: !ACCOUNT_TYPES.includes(type) ? `The account type must be one of: ${ACCOUNT_TYPES.join(', ')}.` : null,
    });
    if (b.phone_proof_token && normPhone(require('../../services/FirebasePhone').checkProof(b.phone_proof_token)) !== phone) throw new ApiError(422, 'The phone verification does not match this phone number.', { phone_proof_token: ['The phone verification does not match this phone number.'] });
    const dup = {};
    const PN = require('../../services/PhoneNumbers');
    if ((await PN.match('app_accounts', phone)).sure.length || await models.User.findOne({ where: { phone } })) dup.phone = ['The phone has already been taken.'];
    if (email && (await models.AppUser.findOne({ where: sequelize.where(sequelize.fn('lower', sequelize.col('email')), email) }) || await models.User.findOne({ where: sequelize.where(sequelize.fn('lower', sequelize.col('email')), email) }))) dup.email = ['The email has already been taken.'];
    if (Object.keys(dup).length) throw new ApiError(422, 'The given data was invalid.', dup);
    const user = await models.AppUser.create({
      name, phone, email: email || `${phone.replace('+', '')}@phone.ashia.local`, password, role: ['transporter', 'fleet_owner'].includes(type) || (partnerRoute && type === 'company') ? 'transporter' : type, is_active: true, country: country || null,
      partner_status: 'pending', account_type: type, locale: str(req.get('Accept-Language')).slice(0, 2).toLowerCase() === 'fr' ? 'fr' : 'en',
    });
    if (!partnerRoute && ['individual', 'company'].includes(type)) try { await require('../../services/CustomerMgmt').createRequest({ customer_type: type === 'company' ? 'Corporate' : 'Individual', name, email: email || null, phone, reg_no: str(b.registration_number) || (type === 'company' ? `PENDING-${user.id}` : null), contact_person: type === 'company' ? name : null, country: str(b.country) || null, user_id: user.id, source: 'Customer App' }); } catch (e) { /* the registration itself must not fail because the request log did */ }
    if (partnerRoute) {   // the company name typed at sign-up becomes the company's name (not the owner's)
      const cn = str(b.company_name || b.business_name || b.company); const PA = require('./PartnerAppController'); const rq = { apiUser: user, companyName: cn || undefined };
      await PA.partnerOf(rq); if (cn) await PA.saveCompanyName(rq, cn.slice(0, 255));
    }
    if (b.phone_proof_token) {   // phone already proven through Firebase: no code needed
      await user.update({ phone_verified_at: now(), firebase_verified_at: now() });
      return ok(res, { ...(await issueTokens(user, req)), otp_sent: false }, 'Registered.', 201);
    }
    let code = null;   // the account already exists here: report an unsent code instead of failing the registration
    try { code = await createOtp(phone, 'verify'); } catch (e) { if (!String(e.code).startsWith('SMS_')) throw e; }
    return ok(res, { ...(await issueTokens(user, req)), otp_sent: !!code, ...(code ? devOtp(code) : {}) }, code ? 'Registered. A verification code was sent.' : 'Registered, but the verification SMS could not be sent.', 201);
  },

  async login(req, res) {
    const b = req.body || {};
    validate({ login: !str(b.login) ? 'The login field is required.' : null, password: !b.password ? 'The password field is required.' : null });
    const user = await findByLogin(b.login);
    if (!user || !user.is_active || !(await user.checkPassword(b.password))) { try { await require('../../services/Iam').recordLogin(req, { userId: user ? user.id : null, username: String(b.login).slice(0, 190), status: 'failed', reason: !user ? 'unknown account' : !user.is_active ? 'account deactivated' : 'invalid credentials' }); } catch (_) { /* */ } throw new ApiError(401, 'Invalid credentials.'); }
    const AC = require('./CustomerAccountController');
    if (await AC.twoFactorRequired(user)) return ok(res, await AC.twoFactorChallenge(user), 'Verification code sent.');
    return ok(res, await issueTokens(user, req), 'Login successful.');
  },

  /** Item 106: refresh rotates the token, so two calls with the same token (app + push handler, a retry after a slow reply) used to make the 2nd fail and sign the user out.
   *  The result of a rotation is kept for REFRESH_GRACE_MS and handed to any repeat call with the SAME old token (concurrent calls share one in-flight rotation).
   *  After the window, or when the new pair was revoked (logout), the old token is rejected as before. */
  async refresh(req, res) {
    const rt = str((req.body || {}).refresh_token);
    validate({ refresh_token: !rt ? 'The refresh token field is required.' : null });
    const h = T.sha(rt); const nowMs = Date.now();
    for (const [k, v] of REFRESH_GRACE) if (nowMs - v.at > REFRESH_GRACE_MS) REFRESH_GRACE.delete(k);
    const hit = REFRESH_GRACE.get(h);
    if (hit) {
      const pair = await hit.p.catch(() => null);
      if (pair) {
        const [nr] = await sequelize.query('SELECT revoked_at, expires_at FROM api_refresh_tokens WHERE token_hash=:h', { replacements: { h: T.sha(pair.refresh_token) }, type: 'SELECT' });
        if (nr && !nr.revoked_at && new Date(nr.expires_at) > now()) return ok(res, pair, 'Token refreshed.');
      }
      throw new ApiError(401, 'Invalid or expired refresh token.', {}, 'REFRESH_TOKEN_INVALID');
    }
    const p = module.exports.rotate(req, rt, h); REFRESH_GRACE.set(h, { at: nowMs, p });
    try { return ok(res, await p, 'Token refreshed.'); } catch (e) { REFRESH_GRACE.delete(h); throw e; }
  },

  async rotate(req, rt, h) {
    const [row] = await sequelize.query('SELECT * FROM api_refresh_tokens WHERE token_hash=:h', { replacements: { h }, type: 'SELECT' });
    if (!row || row.revoked_at || new Date(row.expires_at) < now()) throw new ApiError(401, 'Invalid or expired refresh token.', {}, 'REFRESH_TOKEN_INVALID');
    const user = await models.findAccount(row.user_id);
    if (!user || !user.is_active) throw new ApiError(401, 'Invalid or expired refresh token.', {}, 'REFRESH_TOKEN_INVALID');
    await sequelize.query('UPDATE api_refresh_tokens SET revoked_at=:n WHERE id=:i', { replacements: { n: now(), i: row.id } });   // rotation
    return issueTokens(user, req);
  },

  async logout(req, res) {
    const rt = str((req.body || {}).refresh_token);
    if (rt) await sequelize.query('UPDATE api_refresh_tokens SET revoked_at=:n WHERE token_hash=:h AND revoked_at IS NULL', { replacements: { n: now(), h: T.sha(rt) } });
    else await sequelize.query('UPDATE api_refresh_tokens SET revoked_at=:n WHERE user_id=:u AND revoked_at IS NULL', { replacements: { n: now(), u: req.apiUser.id } });
    // Stop pushes to this device: by FCM token (token / fcm_token / device_token) or device id (X-Device-Id / device_id). Nothing identified = every device of the account, so a logged-out user never keeps receiving pushes.
    try {
      const b = req.body || {}; const tk = str(b.fcm_token || b.device_token || b.token); const dv = str(req.get('X-Device-Id') || b.device_id);
      const [cu] = await sequelize.query('SELECT id FROM customers WHERE user_id=:u', { replacements: { u: req.apiUser.id }, type: 'SELECT' });
      if (cu) { const Push = require('../../services/Push'); if (tk || dv) await Push.deactivate(cu.id, { token: tk, deviceId: dv }); else await sequelize.query("UPDATE device_tokens SET status='inactive', last_error='logged out', updated_at=:n WHERE customer_id=:c", { replacements: { n: now(), c: cu.id } }); }
    } catch (e) { /* never blocks logout */ }
    try { await require('../../services/Iam').audit(req.apiUser ? { id: req.apiUser.id, name: req.apiUser.name, role: req.apiUser.role } : null, req, { action: 'logout', module: 'auth', type: 'app_account', id: req.apiUser && req.apiUser.id }); } catch (_) { /* */ }
    return ok(res, {}, 'Logged out.');
  },

  async otpSend(req, res) {
    const b = req.body || {};
    const login = str(b.login || b.phone || b.email);
    validate({ login: !login ? 'The login field is required.' : null });
    if (!login.includes('@')) assertSms();
    const user = await findByLogin(login);
    const code = user ? await createOtp(otpKey(login), 'verify', smsTarget(user, login)) : null;     // do not reveal whether the account exists
    return ok(res, { sent: true, expires_in: 600, ...(code ? devOtp(code) : {}) }, 'Verification code sent.');
  },
  async otpResend(req, res) { return C.otpSend(req, res); },

  async otpVerify(req, res) {
    const b = req.body || {};
    const login = str(b.login || b.phone || b.email); const code = str(b.otp || b.code);
    validate({ login: !login ? 'The login field is required.' : null, otp: !code ? 'The otp field is required.' : null });
    const user = await findByLogin(login);
    if (!user) throw new ApiError(422, 'The code is invalid or has expired.', { otp: ['The code is invalid or has expired.'] });
    await checkOtp(otpKey(login), 'verify', code);
    const stamp = {}; if (!user.email_verified_at) stamp.email_verified_at = now(); if (!user.phone_verified_at) stamp.phone_verified_at = now(); if (Object.keys(stamp).length) await user.update(stamp);
    return ok(res, { ...(await issueTokens(user, req)), phone_verified: !!(user.phone_verified_at || stamp.phone_verified_at), email_verified: !!(user.email_verified_at || stamp.email_verified_at) }, 'Verified.');
  },

  async forgotPassword(req, res) {
    const b = req.body || {};
    const login = str(b.login || b.email || b.phone);
    validate({ login: !login ? 'The login field is required.' : null });
    if (!login.includes('@')) assertSms();
    const user = await findByLogin(login);
    const code = user ? await createOtp(otpKey(login), 'reset', smsTarget(user, login)) : null;
    return ok(res, { sent: true, ...(code ? devOtp(code) : {}) }, 'If the account exists, a reset code has been sent.');
  },
  async resetPassword(req, res) {
    const b = req.body || {};
    const login = str(b.login || b.email || b.phone); const code = str(b.otp || b.code || b.token); const password = String(b.password || '');
    const proof = b.phone_proof_token;
    validate({ login: !login ? 'The login field is required.' : null, otp: !code && !proof ? 'The otp field is required.' : null, password: password.length < 8 ? 'The password must be at least 8 characters.' : null });
    const user = await findByLogin(login);
    if (!user) throw new ApiError(422, 'The code is invalid or has expired.', { otp: ['The code is invalid or has expired.'] });
    if (proof) { if (otpKey(require('../../services/FirebasePhone').checkProof(proof)) !== otpKey(user.phone || '')) throw new ApiError(422, 'The phone verification does not match this account.', { phone_proof_token: ['The phone verification does not match this account.'] }); }
    else await checkOtp(otpKey(login), 'reset', code);
    if (proof) await require('../../services/FirebasePhone').useProof(proof);
    await user.update({ password });
    await sequelize.query('UPDATE api_refresh_tokens SET revoked_at=:n WHERE user_id=:u AND revoked_at IS NULL', { replacements: { n: now(), u: user.id } });
    return ok(res, {}, 'Password reset successful.');
  },

  /** Signed-in user moves the account to a new number: { phone_proof_token (of the NEW number), new_phone? }. */
  async changePhone(req, res) {
    validate({ phone_proof_token: !(req.body || {}).phone_proof_token ? 'The phone_proof_token field is required.' : null });
    return ok(res, await require('../../services/PhoneChange').change(req.apiUser, req.body), 'Phone number updated.');
  },

  async appConfig(req, res) {
    return ok(res, {
      app_name: config.app.name, api_version: 'v1', min_app_version: '1.0.0', force_update: false, maintenance: false,
      default_locale: 'en', supported_locales: require('../../support/Locales').SUPPORTED, default_currency: 'XAF', currencies: ['XAF', 'XOF', 'NGN', 'INR', 'USD', 'EUR', 'CNY'],
      account_types: ACCOUNT_TYPES, otp_length: 6, otp_expires_in: 600, access_token_ttl: T.ACCESS_TTL,
    }, 'OK');
  },
  async countries(req, res) {
    await require('../../services/OperatingCountries').refresh(true);
    const qy = req.query || {}; const fe = {};
    const opRaw = qy.operating === undefined || qy.operating === '' ? null : String(qy.operating).toLowerCase();
    if (opRaw !== null && !['1', '0', 'true', 'false'].includes(opRaw)) fe.operating = ['operating must be 1 or 0.'];
    const intOf = (k) => { if (qy[k] === undefined || qy[k] === '') return null; const n = Number(qy[k]); if (!Number.isInteger(n) || n < 1) { fe[k] = [k + ' must be a positive integer.']; return null; } return n; };
    const page = intOf('page'); const perPage = intOf('per_page');
    if (Object.keys(fe).length) throw new ApiError(422, 'The given data was invalid.', fe);
    const needle = String(qy.q || '').trim().toLowerCase(); const digits = needle.replace(/\D/g, '');
    let list = require('../../support/Locales').orderCountries(COUNTRY_REFERENCE.COUNTRIES)
      .filter((c) => c.dial_code && c.currency && c.flag_url)
      .map((c, i) => ({ ...c, sort_order: i + 1 }));
    if (opRaw === '1' || opRaw === 'true') list = list.filter((c) => c.operating);
    else if (opRaw === '0' || opRaw === 'false') list = list.filter((c) => !c.operating);
    if (needle) list = list.filter((c) => c.name.toLowerCase().includes(needle) || c.code.toLowerCase() === needle || c.currency.toLowerCase() === needle || (digits && c.dial_code.replace(/\D/g, '').startsWith(digits)));
    const total = list.length;
    if (page || perPage) { const pp = Math.min(perPage || 50, 300); const p = page || 1; list = list.slice((p - 1) * pp, p * pp); }
    const data = list.map(({ code, name, dial_code, currency, flag, flag_url, flag_svg_url, flag_emoji, operating, sort_order }) => ({
      code, name, dial_code, currency, flag_url, flag_emoji, operating: !!operating, sort_order,
      // aliases kept for existing apps
      country_code: code, countryCode: code, iso2: code, dialCode: dial_code, flag, flagUrl: flag_url, flag_svg_url, flagEmoji: flag_emoji,
    }));
    res.set('X-Total-Count', String(total));
    return ok(res, data, 'OK');
  },
};
const otpAvailable = () => !!process.env.SMS_GATEWAY_URL || smsOptional();
C.helpers = { otpAvailable, assertSms, createOtp, checkOtp, issueTokens, devOtp, validate, findByLogin, normPhone, validPhone, otpKey, publicUser, str, isEmail };
module.exports = C;
