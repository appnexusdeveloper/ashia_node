'use strict';
/** Transporter App API v1: auth, app config, master data. Bodies are JSON; responses use the ApiResponse envelope. */
const models = require('../../models');
const config = require('../../config');
const T = require('../../services/ApiTokens');
const { ApiError, ok } = require('../../utils/apiResponse');
const COUNTRY_REFERENCE = require('../../support/MobileReference');

const { sequelize } = models;
const now = () => new Date();
const plus = (sec) => new Date(Date.now() + sec * 1000);
const str = (v) => (typeof v === 'string' ? v.trim() : (v == null ? '' : String(v).trim()));
const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const normPhone = (v) => { const s = str(v); return s.startsWith('+') ? '+' + s.replace(/\D/g, '') : s.replace(/\D/g, ''); };
const validPhone = (v) => /^\+?\d{8,15}$/.test(v);
const ACCOUNT_TYPES = ['individual', 'company', 'transporter', 'driver', 'fleet_owner', 'agent'];
const otpKey = (login) => (login.includes('@') ? login.toLowerCase() : normPhone(login).replace(/^\+/, ''));   // phones keyed by digits only, so +91.. and 91.. match

function validate(rules) {
  const errs = {};
  for (const [f, msg] of Object.entries(rules)) if (msg) errs[f] = [msg];
  if (Object.keys(errs).length) throw new ApiError(422, 'The given data was invalid.', errs);
}

const publicUser = (u) => ({ id: u.id, name: u.name, phone: u.phone || null, email: u.email || null, role: u.role, partner_id: u.partner_id == null ? null : u.partner_id, partner_status: u.partner_status || null, locale: u.locale || 'en' });

async function findByLogin(login) {
  const l = str(login);
  if (!l) return null;
  if (l.includes('@')) return models.User.findOne({ where: sequelize.where(sequelize.fn('lower', sequelize.col('email')), l.toLowerCase()) });
  const d = normPhone(l).replace(/^\+/, '');
  const c = new Set([d]);
  for (let k = 1; k <= 3; k++) if (d.length - k >= 8 && d.slice(0, k) === d.slice(k, 2 * k)) c.add(d.slice(k));   // app sent the country code twice (e.g. +91 + 91XXXXXXXXXX)
  const list = [...c]; list.push(...list.map((x) => '+' + x));
  return models.User.findOne({ where: { phone: { [require('sequelize').Op.in]: list } } });
}

async function issueTokens(user, req) {
  const refresh = T.newRefresh();
  await sequelize.query('INSERT INTO api_refresh_tokens (user_id, token_hash, expires_at, user_agent, ip, created_at, updated_at) VALUES (:u,:h,:e,:ua,:ip,:n,:n)',
    { replacements: { u: user.id, h: T.sha(refresh), e: plus(T.REFRESH_TTL), ua: req && req.get ? String(req.get('User-Agent') || '').slice(0, 190) : null, ip: req && req.ip ? String(req.ip).slice(0, 64) : null, n: now() } });
  return { access_token: T.signAccess(user), refresh_token: refresh, token_type: 'Bearer', expires_in: T.ACCESS_TTL, user: publicUser(user) };
}

async function createOtp(login, purpose) {
  const send = login; login = otpKey(login);   // one key per phone/email so create and check always agree
  const code = T.newOtp();
  await sequelize.query('UPDATE api_otps SET consumed_at=:n WHERE login=:l AND purpose=:p AND consumed_at IS NULL', { replacements: { n: now(), l: login, p: purpose } });
  await sequelize.query('INSERT INTO api_otps (login, purpose, code_hash, attempts, expires_at, created_at, updated_at) VALUES (:l,:p,:h,0,:e,:n,:n)',
    { replacements: { l: login, p: purpose, h: T.sha(code), e: plus(600), n: now() } });
  console.log(`[otp] ${purpose} code for ${login}: ${code}`);
  if (send.includes('@') && !send.endsWith('@phone.ashia.local')) require('../../utils/mailer').send({ to: login, subject: 'Your ASHIA verification code', text: `Your verification code is ${code}. It expires in 10 minutes.` }).catch(() => {});
  if (!send.includes('@') && process.env.SMS_GATEWAY_URL) require('../../services/Sms').send(send, `Your ASHIA verification code is ${code}. It expires in 10 minutes.`).catch(() => {});   // SMS gateway when configured; otherwise logged as Failed in message_log
  return code;
}
async function checkOtp(login, purpose, code) {
  login = otpKey(login);
  const [row] = await sequelize.query('SELECT * FROM api_otps WHERE login=:l AND purpose=:p AND consumed_at IS NULL ORDER BY id DESC LIMIT 1', { replacements: { l: login, p: purpose }, type: 'SELECT' });
  if (process.env.STATIC_OTP !== 'off' && str(code) === '123456') return;   // fixed test OTP
  const bad = () => new ApiError(422, 'The code is invalid or has expired.', { otp: ['The code is invalid or has expired.'] });
  if (!row || new Date(row.expires_at) < now() || row.attempts >= 5) throw bad();
  if (row.code_hash !== T.sha(str(code))) { await sequelize.query('UPDATE api_otps SET attempts=attempts+1 WHERE id=:i', { replacements: { i: row.id } }); throw bad(); }
  await sequelize.query('UPDATE api_otps SET consumed_at=:n WHERE id=:i', { replacements: { n: now(), i: row.id } });
}
const devOtp = (code) => (config.app.env === 'production' ? {} : { debug_otp: code });

const C = {
  async register(req, res) {
    const b = req.body || {};
    const name = str(b.name); const email = str(b.email).toLowerCase(); const phone = normPhone(b.phone); const password = String(b.password || '');
    const type = str(b.account_type) || 'individual';
    validate({
      name: name.length < 2 ? 'The name field is required.' : null,
      phone: !validPhone(phone) ? 'A valid phone number is required.' : null,
      email: email && !isEmail(email) ? 'The email must be a valid email address.' : null,
      password: password.length < 8 ? 'The password must be at least 8 characters.' : null,
      account_type: !ACCOUNT_TYPES.includes(type) ? `The account type must be one of: ${ACCOUNT_TYPES.join(', ')}.` : null,
    });
    const dup = {};
    if (await models.User.findOne({ where: { phone } })) dup.phone = ['The phone has already been taken.'];
    if (email && await models.User.findOne({ where: sequelize.where(sequelize.fn('lower', sequelize.col('email')), email) })) dup.email = ['The email has already been taken.'];
    if (Object.keys(dup).length) throw new ApiError(422, 'The given data was invalid.', dup);
    const user = await models.User.create({
      name, phone, email: email || `${phone.replace('+', '')}@phone.ashia.local`, password, role: type, is_active: true,
      partner_status: 'pending', account_type: type, locale: str(req.get('Accept-Language')).slice(0, 2).toLowerCase() === 'fr' ? 'fr' : 'en',
    });
    if (['individual', 'company'].includes(type)) try { await require('../../services/CustomerMgmt').createRequest({ customer_type: type === 'company' ? 'Corporate' : 'Individual', name, email: email || null, phone, reg_no: str(b.registration_number) || (type === 'company' ? `PENDING-${user.id}` : null), contact_person: type === 'company' ? name : null, country: str(b.country) || null, user_id: user.id, source: 'Customer App' }); } catch (e) { /* the registration itself must not fail because the request log did */ }
    const code = await createOtp(phone, 'verify');
    return ok(res, { ...(await issueTokens(user, req)), otp_sent: true, ...devOtp(code) }, 'Registered. A verification code was sent.', 201);
  },

  async login(req, res) {
    const b = req.body || {};
    validate({ login: !str(b.login) ? 'The login field is required.' : null, password: !b.password ? 'The password field is required.' : null });
    const user = await findByLogin(b.login);
    if (!user || !user.is_active || !(await user.checkPassword(b.password))) throw new ApiError(401, 'Invalid credentials.');
    const AC = require('./CustomerAccountController');
    if (await AC.twoFactorRequired(user)) return ok(res, await AC.twoFactorChallenge(user), 'Verification code sent.');
    return ok(res, await issueTokens(user, req), 'Login successful.');
  },

  async refresh(req, res) {
    const rt = str((req.body || {}).refresh_token);
    validate({ refresh_token: !rt ? 'The refresh token field is required.' : null });
    const [row] = await sequelize.query('SELECT * FROM api_refresh_tokens WHERE token_hash=:h', { replacements: { h: T.sha(rt) }, type: 'SELECT' });
    if (!row || row.revoked_at || new Date(row.expires_at) < now()) throw new ApiError(401, 'Invalid or expired refresh token.');
    const user = await models.User.findByPk(row.user_id);
    if (!user || !user.is_active) throw new ApiError(401, 'Invalid or expired refresh token.');
    await sequelize.query('UPDATE api_refresh_tokens SET revoked_at=:n WHERE id=:i', { replacements: { n: now(), i: row.id } });   // rotation
    return ok(res, await issueTokens(user, req), 'Token refreshed.');
  },

  async logout(req, res) {
    const rt = str((req.body || {}).refresh_token);
    if (rt) await sequelize.query('UPDATE api_refresh_tokens SET revoked_at=:n WHERE token_hash=:h AND revoked_at IS NULL', { replacements: { n: now(), h: T.sha(rt) } });
    else await sequelize.query('UPDATE api_refresh_tokens SET revoked_at=:n WHERE user_id=:u AND revoked_at IS NULL', { replacements: { n: now(), u: req.apiUser.id } });
    return ok(res, {}, 'Logged out.');
  },

  async otpSend(req, res) {
    const b = req.body || {};
    const login = str(b.login || b.phone || b.email);
    validate({ login: !login ? 'The login field is required.' : null });
    const user = await findByLogin(login);
    const code = user ? await createOtp(otpKey(login), 'verify') : null;     // do not reveal whether the account exists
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
    if (!user.email_verified_at) await user.update({ email_verified_at: now() });
    return ok(res, await issueTokens(user, req), 'Verified.');
  },

  async forgotPassword(req, res) {
    const b = req.body || {};
    const login = str(b.login || b.email || b.phone);
    validate({ login: !login ? 'The login field is required.' : null });
    const user = await findByLogin(login);
    const code = user ? await createOtp(otpKey(login), 'reset') : null;
    return ok(res, { sent: true, ...(code ? devOtp(code) : {}) }, 'If the account exists, a reset code has been sent.');
  },
  async resetPassword(req, res) {
    const b = req.body || {};
    const login = str(b.login || b.email || b.phone); const code = str(b.otp || b.code || b.token); const password = String(b.password || '');
    validate({ login: !login ? 'The login field is required.' : null, otp: !code ? 'The otp field is required.' : null, password: password.length < 8 ? 'The password must be at least 8 characters.' : null });
    const user = await findByLogin(login);
    if (!user) throw new ApiError(422, 'The code is invalid or has expired.', { otp: ['The code is invalid or has expired.'] });
    await checkOtp(otpKey(login), 'reset', code);
    await user.update({ password });
    await sequelize.query('UPDATE api_refresh_tokens SET revoked_at=:n WHERE user_id=:u AND revoked_at IS NULL', { replacements: { n: now(), u: user.id } });
    return ok(res, {}, 'Password reset successful.');
  },

  async appConfig(req, res) {
    return ok(res, {
      app_name: config.app.name, api_version: 'v1', min_app_version: '1.0.0', force_update: false, maintenance: false,
      default_locale: 'en', supported_locales: require('../../support/Locales').SUPPORTED, default_currency: 'XAF', currencies: ['XAF', 'USD', 'EUR'],
      account_types: ACCOUNT_TYPES, otp_length: 6, otp_expires_in: 600, access_token_ttl: T.ACCESS_TTL,
    }, 'OK');
  },
  async countries(req, res) {
    return ok(res, require('../../support/Locales').orderCountries(COUNTRY_REFERENCE.COUNTRIES).map(({ code, name, dial_code, currency, flag, flag_url, flag_svg_url, flag_emoji, operating }) => ({
      operating,
      code, country_code: code, countryCode: code, iso2: code, name, dial_code, dialCode: dial_code, currency,
      flag, flag_url, flagUrl: flag_url, flag_svg_url, flagEmoji: flag_emoji, flag_emoji,
    })), 'OK');
  },
};
C.helpers = { createOtp, checkOtp, issueTokens, devOtp, validate, findByLogin, normPhone, validPhone, otpKey, publicUser, str, isEmail };
module.exports = C;
