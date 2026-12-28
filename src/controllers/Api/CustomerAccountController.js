'use strict';
const StaticOtp = require('../../support/StaticOtp');
/** Customer app account: auth extras, settings, contact, company, addresses, saved payment methods, sessions, closure, wallet. */
const crypto = require('node:crypto');
const { sequelize, AppUser: User } = require('../../models');
const GP = require('../../services/GeoPoints');
const T = require('../../services/ApiTokens');
const config = require('../../config');
const { ApiError, ok } = require('../../utils/apiResponse');
const Auth = require('./MobileAuthController');
const { customerOf } = require('./CustomerAppController');
const R = require('../../support/MobileReference');
const H = Auth.helpers;

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const one = async (sql, r) => (await q(sql, r))[0];
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const str = (v) => (v == null ? '' : String(v).trim());
const num = (v) => Number(v || 0);
const E = (field, msg) => new ApiError(422, 'The given data was invalid.', { [field]: [msg] });
const multi = (errs) => new ApiError(422, 'The given data was invalid.', errs);
const conflict = (m) => new ApiError(409, m, {}, 'CONFLICT');
const wrap = (fn) => async (req, res) => fn(req, res, await customerOf(req.apiUser));
const parse = (v) => { if (!v) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return {}; } };
const idOf = (req) => { const i = parseInt(req.params.id, 10); if (!i) throw new ApiError(404, 'Record not found.'); return i; };
const LANGS = ['en', 'fr'];
const COUNTRY_CODES = R.COUNTRIES.map((c) => c.code);

async function profileOf(c) {
  let p = await one('SELECT * FROM customer_profiles WHERE customer_id=:c', { c: c.id });
  if (!p) { const t = new Date(); await run('INSERT INTO customer_profiles (customer_id, created_at, updated_at) VALUES (:c,:t,:t)', { c: c.id, t }); p = await one('SELECT * FROM customer_profiles WHERE customer_id=:c', { c: c.id }); }
  return p;
}
const saveProfile = (c, set) => run(`UPDATE customer_profiles SET ${Object.keys(set).map((k) => `${k}=:${k}`).join(', ')}, updated_at=:t WHERE customer_id=:c`, { ...set, t: new Date(), c: c.id });
const json = (v) => JSON.stringify(v);

/** Validates a flat object of booleans against an allow-list; unknown keys are rejected. */
function boolMap(body, allowed, field) {
  const out = {}; const errs = {};
  for (const [k, v] of Object.entries(body || {})) {
    if (!allowed.includes(k)) errs[`${field}.${k}`] = ['Unknown setting.'];
    else if (typeof v !== 'boolean') errs[`${field}.${k}`] = ['Must be true or false.'];
    else out[k] = v;
  }
  if (Object.keys(errs).length) throw multi(errs);
  if (!Object.keys(out).length) throw E(field, 'Nothing to update.');
  return out;
}

// ── optional two-factor login (SMS code to the account's phone) ───────────────────────
const secret = () => String(config.session.secret || config.session.key || config.app.key || 'dev');
const sig = (d) => crypto.createHmac('sha256', secret()).update(d).digest('base64url');
async function twoFactorRequired(user) {
  const row = await one('SELECT p.preferences FROM customers c JOIN customer_profiles p ON p.customer_id=c.id WHERE c.user_id=:u AND c.deleted_at IS NULL', { u: user.id });
  return !!(row && parse(row.preferences).two_factor === true && user.phone);
}
async function twoFactorChallenge(user) {
  const code = await H.createOtp(H.normPhone(user.phone), 'login2fa'); const exp = Math.floor(Date.now() / 1000) + 600;
  const body = Buffer.from(`2fa|${user.id}|${exp}`).toString('base64url');
  return { requires_2fa: true, challenge: `${body}.${sig(body)}`, expires_in: 600, ...H.devOtp(code) };
}

module.exports = {
  twoFactorRequired, twoFactorChallenge,
  // ── auth extras ────────────────────────────────────────────────────────────────────
  me: async (req, res) => { const u = req.apiUser; ok(res, { ...H.publicUser(u), account_type: u.account_type || u.role, email_verified: !!u.email_verified_at, has_password: !!u.password }); },

  async changePassword(req, res) {
    const b = req.body || {}; const u = req.apiUser; const errs = {};
    const first = !u.password;   // phone sign-up: there is no password yet, so none to confirm
    if (!first && !b.current_password) errs.current_password = ['The current password is required.'];
    const minPw = Math.max(8, Number(await require('../../services/SystemSettings').get('validation.min_password_length')) || 8);   // System Settings > Validation Rules (never below 8)
    if (String(b.password || '').length < minPw) errs.password = [`The password must be at least ${minPw} characters.`];
    else if (!first && b.password === b.current_password) errs.password = ['The new password must differ from the current one.'];
    if (b.password_confirmation !== undefined && b.password_confirmation !== b.password) errs.password_confirmation = ['The password confirmation does not match.'];
    if (Object.keys(errs).length) throw multi(errs);
    if (!first && !(await u.checkPassword(b.current_password))) throw E('current_password', 'The current password is incorrect.');
    await u.update({ password: b.password });
    await run('UPDATE api_refresh_tokens SET revoked_at=:n WHERE user_id=:u AND revoked_at IS NULL', { n: new Date(), u: u.id });   // sign out every device
    ok(res, {}, 'Password changed. Please sign in again on your other devices.');
  },

  async forgotWhatsapp(req, res) {
    if (!H.validPhone(H.normPhone((req.body || {}).phone))) throw E('phone', 'A valid phone number is required.');
    return Auth.forgotPassword(req, res);
  },

  async emailSend(req, res) {
    const u = req.apiUser; if (u.email_verified_at) return ok(res, { sent: false, already_verified: true }, 'Your email is already verified.');   // idempotent, not a 409
    if (!u.email || /@phone\.ashia\.local$/.test(u.email)) throw E('email', 'Add an email address to your profile first.');
    // OTP_STATIC (dev/test only): fixed token.
    const token = StaticOtp.enabled() ? StaticOtp.CODE : crypto.randomBytes(24).toString('hex'); const t = new Date();
    await run("UPDATE api_otps SET consumed_at=:n WHERE login=:l AND purpose='email_verify' AND consumed_at IS NULL", { n: t, l: u.email.toLowerCase() });
    await run("INSERT INTO api_otps (login, purpose, code_hash, attempts, expires_at, created_at, updated_at) VALUES (:l,'email_verify',:h,0,:e,:t,:t)", { l: u.email.toLowerCase(), h: T.sha(token), e: new Date(Date.now() + 86400000), t });
    const link = `${config.app.url || ''}/api/v1/auth/email/verify/${token}`;
    if (Object.keys(H.devOtp(token)).length) console.log(`[email] verification link for ${u.email}: ${link}`);   // local development only
    require('../../utils/mailer').send({ to: u.email, subject: 'Verify your email address', text: `Hello ${u.name || ''},

Confirm your email address by opening this link (valid for 24 hours):
${link}

If you did not create an account you can ignore this message.` }).catch(() => {});
    ok(res, { sent: true, ...(config.app.env === 'production' ? {} : { debug_link: link }) }, 'Verification link sent.');
  },

  async emailConfirm(req, res) {
    // OTP_STATIC (dev/test only): the fixed code confirms the email even when no link was issued.
    if (StaticOtp.enabled() && str(req.params.token) === StaticOtp.CODE) {
      const u = req.apiUser; if (u && !u.email_verified_at) await u.update({ email_verified_at: new Date() });
      return ok(res, { verified: true }, 'Email verified.');
    }
    const row = await one("SELECT * FROM api_otps WHERE purpose='email_verify' AND code_hash=:h AND consumed_at IS NULL", { h: T.sha(str(req.params.token)) });
    if (!row || new Date(row.expires_at) < new Date()) throw new ApiError(422, 'The verification link is invalid or has expired.', { token: ['The verification link is invalid or has expired.'] });
    const u = await User.findOne({ where: sequelize.where(sequelize.fn('lower', sequelize.col('email')), row.login) });
    if (!u) throw new ApiError(422, 'The verification link is invalid or has expired.', { token: ['The verification link is invalid or has expired.'] });
    await run('UPDATE api_otps SET consumed_at=:n WHERE id=:i', { n: new Date(), i: row.id });
    await u.update({ email_verified_at: new Date() });
    ok(res, { verified: true }, 'Email verified.');
  },

  /** Google sign-in: verifies the ID token with Google; needs GOOGLE_CLIENT_ID. */
  /** Apple sign-in: verifies the identity token (RS256) against Apple's published keys. Needs APPLE_CLIENT_ID (the app bundle / service id). */
  async apple(req, res) {
    const idToken = str((req.body || {}).id_token); if (!idToken) throw E('id_token', 'The id_token field is required.');
    const aud = process.env.APPLE_CLIENT_ID; if (!aud) throw new ApiError(501, 'Apple sign-in is not configured on this server.', {}, 'NOT_CONFIGURED');
    const bad = () => new ApiError(401, 'Invalid Apple token.');
    const parts = idToken.split('.'); if (parts.length !== 3) throw bad();
    let header; let claims; try { header = JSON.parse(Buffer.from(parts[0], 'base64url').toString()); claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString()); } catch (e) { throw bad(); }
    if (header.alg !== 'RS256') throw bad();
    let keys = null; try { const r = await fetch(process.env.APPLE_KEYS_URL || 'https://appleid.apple.com/auth/keys', { signal: AbortSignal.timeout(6000) }); keys = r.ok ? (await r.json()).keys : null; } catch (e) { keys = null; }
    if (!keys) throw new ApiError(503, 'Apple sign-in is temporarily unavailable.');
    const jwk = keys.find((k) => k.kid === header.kid); if (!jwk) throw bad();
    const okSig = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url'));
    if (!okSig || claims.iss !== 'https://appleid.apple.com' || claims.aud !== aud || !claims.exp || claims.exp * 1000 < Date.now() || !claims.sub) throw bad();
    const email = String(claims.email || '').toLowerCase(); let user = email ? await H.findByLogin(email) : null;
    if (!user) {
      if (!email) throw new ApiError(422, 'Apple did not share an email address. Register with email instead.', { email: ['An email address is required.'] });
      const type = ['individual', 'company', 'transporter'].includes((req.body || {}).account_type) ? req.body.account_type : 'individual';
      user = await User.create({ name: str((req.body || {}).name) || email.split('@')[0], email, phone: null, password: crypto.randomBytes(24).toString('hex'), role: type, is_active: true, partner_status: 'pending', account_type: type, email_verified_at: new Date() });
    } else if (!user.is_active) throw bad(); else if (!user.email_verified_at && String(claims.email_verified) === 'true') await user.update({ email_verified_at: new Date() });
    ok(res, await H.issueTokens(user, req), 'Login successful.');
  },
  async google(req, res) {
    const idToken = str((req.body || {}).id_token); if (!idToken) throw E('id_token', 'The id_token field is required.');
    const aud = process.env.GOOGLE_CLIENT_ID;
    if (!aud) throw new ApiError(501, 'Google sign-in is not configured on this server.', {}, 'NOT_CONFIGURED');
    let info = null;
    try { const r = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`, { signal: AbortSignal.timeout(6000) }); info = r.ok ? await r.json() : null; } catch (e) { info = null; }
    if (!info || info.aud !== aud || String(info.email_verified) !== 'true' || !info.email) throw new ApiError(401, 'Invalid Google token.');
    let user = await H.findByLogin(info.email);
    if (!user) {
      const type = ['individual', 'company'].includes((req.body || {}).account_type) ? req.body.account_type : 'individual';
      user = await User.create({ name: info.name || info.email.split('@')[0], email: info.email.toLowerCase(), phone: null, password: crypto.randomBytes(24).toString('hex'), role: type, is_active: true, account_type: type, locale: 'en', email_verified_at: new Date() });
    } else if (!user.is_active) throw new ApiError(401, 'Invalid Google token.');
    else if (!user.email_verified_at) await user.update({ email_verified_at: new Date() });
    ok(res, await H.issueTokens(user, req), 'Login successful.');
  },

  async verify2fa(req, res) {
    const b = req.body || {}; const [body, sg] = str(b.challenge).split('.'); const otp = str(b.otp);
    const bad = new ApiError(401, 'The verification challenge is invalid or has expired.');
    if (!body || !sg || sg.length !== sig(body).length || !crypto.timingSafeEqual(Buffer.from(sg), Buffer.from(sig(body)))) throw bad;
    const [tag, uid, exp] = Buffer.from(body, 'base64url').toString().split('|'); if (tag !== '2fa' || !(Number(exp) > Date.now() / 1000)) throw bad;
    if (!otp) throw E('otp', 'The otp field is required.');
    const user = await User.findByPk(Number(uid)); if (!user || !user.is_active || !user.phone) throw bad;
    await H.checkOtp(H.normPhone(user.phone), 'login2fa', otp);
    ok(res, await H.issueTokens(user, req), 'Login successful.');
  },
  setTwoFactor: wrap(async (req, res, c) => {
    const b = req.body || {}; if (typeof b.enabled !== 'boolean') throw E('enabled', 'The enabled field must be true or false.');
    if (!b.password || !(await req.apiUser.checkPassword(b.password))) throw E('password', 'Your password is required to confirm.');
    if (b.enabled && !req.apiUser.phone) throw conflict('Add a phone number to your account before enabling two-factor sign-in.');
    const p = await profileOf(c); const prefs = { ...parse(p.preferences), two_factor: b.enabled }; await saveProfile(c, { preferences: json(prefs) });
    ok(res, { two_factor: b.enabled }, b.enabled ? 'Two-factor sign-in enabled.' : 'Two-factor sign-in disabled.');
  }),

  // ── settings ───────────────────────────────────────────────────────────────────────
  saveLanguage: wrap(async (req, res) => {
    const l = str((req.body || {}).language).toLowerCase(); if (!LANGS.includes(l)) throw E('language', `The language must be one of: ${LANGS.join(', ')}.`);
    await req.apiUser.update({ locale: l }); ok(res, { language: l }, 'Language saved.');
  }),
  saveCountry: wrap(async (req, res, c) => {
    const k = str((req.body || {}).country).toUpperCase(); if (!COUNTRY_CODES.includes(k)) throw E('country', 'Unknown country code.');
    await profileOf(c); await saveProfile(c, { country: k }); ok(res, { country: k }, 'Country saved.');
  }),
  saveAccountType: wrap(async (req, res, c) => {
    const t = str((req.body || {}).account_type); if (!['individual', 'company'].includes(t)) throw E('account_type', 'The account type must be individual or company.');
    await req.apiUser.update({ account_type: t, role: t }); ok(res, { account_type: t, customer_id: c.id }, 'Account type saved.');
  }),
  savePreferences: wrap(async (req, res, c) => {
    const b = req.body || {}; const p = await profileOf(c); const cur = parse(p.preferences); const errs = {}; const set = {};
    let notificationsEnabled;
    if (b.currency !== undefined) { if (!['XAF', 'USD', 'EUR'].includes(str(b.currency).toUpperCase())) errs.currency = ['The currency must be XAF, USD or EUR.']; else set.currency = str(b.currency).toUpperCase(); }
    if (b.default_address_id !== undefined) {
      const a = b.default_address_id === null ? true : await one('SELECT id FROM customer_addresses WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: parseInt(b.default_address_id, 10) || 0, c: c.id });
      if (!a) errs.default_address_id = ['Address not found.']; else set.default_address_id = b.default_address_id === null ? null : a.id;
    }
    if (b.business_sector !== undefined) {
      const sectors = R.META.industries.map((x) => x.id);
      if (typeof b.business_sector !== 'string' || !sectors.includes(b.business_sector)) errs.business_sector = ['Unknown business sector.'];
      else set.business_sector = b.business_sector;
    }
    if (b.preferred_services !== undefined) {
      const services = require('./ServiceCatalogueController').CATALOGUE.map((x) => x.code);
      if (!Array.isArray(b.preferred_services) || b.preferred_services.some((x) => typeof x !== 'string' || !services.includes(x))) errs.preferred_services = ['The preferred_services field must contain valid service codes.'];
      else set.preferred_services = b.preferred_services;
    }
    if (b.notifications_enabled !== undefined) {
      if (typeof b.notifications_enabled !== 'boolean') errs.notifications_enabled = ['Must be true or false.'];
      else notificationsEnabled = b.notifications_enabled;
    }
    const allowed = ['currency', 'default_address_id', 'business_sector', 'preferred_services', 'notifications_enabled'];
    for (const k of Object.keys(b)) if (!allowed.includes(k)) errs[k] = ['Unknown preference.'];
    if (Object.keys(errs).length) throw multi(errs);
    if (!Object.keys(set).length && notificationsEnabled === undefined) throw E('preferences', 'Nothing to update.');
    const updates = {};
    const merged = { ...cur, ...set };
    if (Object.keys(set).length) updates.preferences = json(merged);
    if (notificationsEnabled !== undefined) {
      const notificationPrefs = { ...parse(p.notification_prefs), notifications_enabled: notificationsEnabled };
      updates.notification_prefs = json(notificationPrefs);
      merged.notifications_enabled = notificationsEnabled;
    }
    await saveProfile(c, updates);
    ok(res, merged, 'Preferences saved.');
  }),
  saveNotificationPrefs: wrap(async (req, res, c) => {
    const p = await profileOf(c); const set = boolMap(req.body, ['push', 'email', 'sms', 'whatsapp', 'booking_updates', 'shipment_updates', 'payment_alerts', 'promotions'], 'notification_preferences');
    const merged = { push: true, email: true, sms: false, whatsapp: false, booking_updates: true, shipment_updates: true, payment_alerts: true, promotions: false, ...parse(p.notification_prefs), ...set };
    await saveProfile(c, { notification_prefs: json(merged) }); ok(res, merged, 'Notification preferences saved.');
  }),
  recordConsent: wrap(async (req, res, c) => {
    const b = req.body || {}; const type = str(b.type);
    if (!['terms', 'privacy', 'marketing'].includes(type)) throw E('type', 'The type must be terms, privacy or marketing.');
    if (typeof b.accepted !== 'boolean') throw E('accepted', 'The accepted field must be true or false.');
    if (type !== 'marketing' && b.accepted === false) throw E('accepted', 'Terms and privacy must be accepted to use the app.');
    const t = new Date(); await run('INSERT INTO customer_consents (customer_id, type, version, accepted, created_at, updated_at) VALUES (:c,:ty,:v,:a,:t,:t)', { c: c.id, ty: type, v: str(b.version).slice(0, 20) || null, a: b.accepted, t });
    ok(res, { type, version: str(b.version) || null, accepted: b.accepted }, 'Consent recorded.', 201);
  }),

  // ── contact ────────────────────────────────────────────────────────────────────────
  updateContact: wrap(async (req, res, c) => {
    const b = req.body || {}; const u = req.apiUser; const errs = {};
    const email = b.email === undefined ? null : str(b.email).toLowerCase(); const alt = b.alt_phone === undefined ? undefined : H.normPhone(b.alt_phone);
    if (email !== null && !H.isEmail(email)) errs.email = ['The email must be a valid email address.'];
    if (alt !== undefined && alt !== '' && !H.validPhone(alt)) errs.alt_phone = ['A valid phone number is required.'];
    if (Object.keys(errs).length) throw multi(errs);
    if (email === null && alt === undefined) throw E('contact', 'Nothing to update.');
    if (email !== null && email !== String(u.email).toLowerCase()) {
      if (await User.findOne({ where: sequelize.where(sequelize.fn('lower', sequelize.col('email')), email) })) throw E('email', 'The email has already been taken.');
      await u.update({ email, email_verified_at: null });
    }
    const p = await profileOf(c);
    if (alt !== undefined) await saveProfile(c, { alt_phone: alt || null, alt_phone_verified: alt && alt === p.alt_phone ? p.alt_phone_verified : false });
    const np = await profileOf(c); ok(res, { email: u.email, email_verified: !!u.email_verified_at, alt_phone: np.alt_phone, alt_phone_verified: !!np.alt_phone_verified }, 'Contact info updated.');
  }),
  verifyAltPhone: wrap(async (req, res, c) => {
    const p = await profileOf(c); if (!p.alt_phone) throw E('alt_phone', 'Add an alternate phone number first.');
    if (p.alt_phone_verified) throw conflict('This phone number is already verified.');
    const otp = str((req.body || {}).otp);
    if (!otp) { const code = await H.createOtp(p.alt_phone, 'alt_phone'); return ok(res, { sent: true, ...H.devOtp(code) }, 'Verification code sent.'); }
    await H.checkOtp(p.alt_phone, 'alt_phone', otp); await saveProfile(c, { alt_phone_verified: true });
    ok(res, { alt_phone: p.alt_phone, verified: true }, 'Phone number verified.');
  }),

  // ── company ────────────────────────────────────────────────────────────────────────
  getCompany: wrap(async (req, res, c) => { const p = await profileOf(c); ok(res, { account_type: req.apiUser.account_type || req.apiUser.role, company: parse(p.company), registration: parse(p.registration) }); }),
  saveCompany: wrap(async (req, res, c) => {
    if ((req.apiUser.account_type || req.apiUser.role) !== 'company') throw conflict('Company details apply to company accounts only.');
    const b = req.body || {}; const errs = {};
    const legal = str(b.legal_name); if (legal.length < 2) errs.legal_name = ['The legal name is required.'];
    const pick = (k, list) => { if (b[k] !== undefined && b[k] !== null && !list.some((x) => x.id === b[k])) errs[k] = [`Unknown ${k.replace('_', ' ')}.`]; };
    pick('industry', R.META.industries); pick('business_type', R.META['business-types']); pick('legal_entity', R.META['legal-entities']);
    if (b.email && !H.isEmail(str(b.email))) errs.email = ['The email must be a valid email address.'];
    if (b.phone && !H.validPhone(H.normPhone(b.phone))) errs.phone = ['A valid phone number is required.'];
    if (Object.keys(errs).length) throw multi(errs);
    const company = { legal_name: legal.slice(0, 160), trade_name: str(b.trade_name).slice(0, 160) || null, industry: b.industry || null, business_type: b.business_type || null, legal_entity: b.legal_entity || null, email: str(b.email) || null, phone: b.phone ? H.normPhone(b.phone) : null, address: str(b.address).slice(0, 190) || null, city: str(b.city).slice(0, 80) || null };
    await profileOf(c); await saveProfile(c, { company: json(company) }); await run('UPDATE customers SET name=:n, updated_at=:t WHERE id=:i', { n: legal.slice(0, 160), t: new Date(), i: c.id });
    ok(res, company, 'Company info saved.');
  }),
  saveRegistration: wrap(async (req, res, c) => {
    if ((req.apiUser.account_type || req.apiUser.role) !== 'company') throw conflict('Registration details apply to company accounts only.');
    const b = req.body || {}; const errs = {};
    if (!/^[A-Za-z0-9./\- ]{4,40}$/.test(str(b.rccm))) errs.rccm = ['A valid RCCM number is required.'];
    if (!/^[A-Za-z0-9\-]{5,30}$/.test(str(b.nif))) errs.nif = ['A valid NIF (tax ID) is required.'];
    if (b.capital !== undefined && !(Number(b.capital) >= 0)) errs.capital = ['The capital must be zero or more.'];
    if (b.registered_on !== undefined) { const d = str(b.registered_on); if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d))) errs.registered_on = ['A valid date (YYYY-MM-DD) is required.']; else if (d > new Date().toISOString().slice(0, 10)) errs.registered_on = ['The registration date cannot be in the future.']; }
    if (Object.keys(errs).length) throw multi(errs);
    const reg = { rccm: str(b.rccm), nif: str(b.nif), capital: b.capital === undefined ? null : Number(b.capital), registered_on: str(b.registered_on) || null };
    await profileOf(c); await saveProfile(c, { registration: json(reg) }); ok(res, reg, 'Registration saved.');
  }),

  // ── addresses ──────────────────────────────────────────────────────────────────────
  addresses: wrap(async (req, res, c) => ok(res, (await q('SELECT id, label, kind, line1, city, country, contact_name, contact_phone, instructions, lat, lon, is_default FROM customer_addresses WHERE customer_id=:c AND deleted_at IS NULL ORDER BY is_default DESC, id', { c: c.id })).map(addrView))),
  getAddress: wrap(async (req, res, c) => ok(res, addrView(await ownAddress(req, c)))),
  createAddress: wrap(async (req, res, c) => {
    const v = addressFields(req.body || {}, true); const t = new Date();
    const first = !(await one('SELECT id FROM customer_addresses WHERE customer_id=:c AND deleted_at IS NULL', { c: c.id }));
    if (v.is_default || first) await run('UPDATE customer_addresses SET is_default=:f WHERE customer_id=:c', { f: false, c: c.id });
    await run('INSERT INTO customer_addresses (customer_id, label, kind, line1, city, country, contact_name, contact_phone, instructions, lat, lon, geo_source, is_default, created_at, updated_at) VALUES (:c,:label,:kind,:line1,:city,:country,:contact_name,:contact_phone,:instructions,:lat,:lon,:gs,:def,:t,:t)', { c: c.id, ...v, gs: v.lat == null ? null : 'device', def: !!(v.is_default || first), t });
    const created = await one('SELECT id FROM customer_addresses WHERE customer_id=:c ORDER BY id DESC LIMIT 1', { c: c.id });
    await run('UPDATE customer_addresses SET building=:b, landmark=:l, postal_code=:p, state=:s WHERE id=:i', { b: v.building || null, l: v.landmark || null, p: v.postal_code || null, s: v.state || null, i: created.id });
    ok(res, addrView(await one('SELECT * FROM customer_addresses WHERE id=:i', { i: created.id })), 'Address added.', 201);
  }),
  updateAddress: wrap(async (req, res, c) => {
    const a = await ownAddress(req, c); const v = addressFields(req.body || {}, false);
    if (!Object.keys(v).length) throw E('address', 'Nothing to update.');
    if (v.is_default === true) await run('UPDATE customer_addresses SET is_default=:f WHERE customer_id=:c', { f: false, c: c.id });
    const set = { ...v }; if ('is_default' in set) set.is_default = !!set.is_default;
    await run(`UPDATE customer_addresses SET ${Object.keys(set).map((k) => `${k}=:${k}`).join(', ')}, updated_at=:t WHERE id=:i`, { ...set, t: new Date(), i: a.id });
    ok(res, addrView(await ownAddress(req, c)), 'Address updated.');
  }),
  deleteAddress: wrap(async (req, res, c) => {
    const a = await ownAddress(req, c); await run('UPDATE customer_addresses SET deleted_at=:t, is_default=:f WHERE id=:i', { t: new Date(), f: false, i: a.id });
    if (a.is_default) await run('UPDATE customer_addresses SET is_default=:tr WHERE id=(SELECT id FROM customer_addresses WHERE customer_id=:c AND deleted_at IS NULL ORDER BY id DESC LIMIT 1)', { tr: true, c: c.id });
    ok(res, {}, 'Address deleted.');
  }),

  // ── saved payment methods ──────────────────────────────────────────────────────────
  paymentMethods: wrap(async (req, res, c) => ok(res, await q('SELECT id, type, provider, label, last4, phone, exp_month, exp_year, is_default FROM customer_payment_methods WHERE customer_id=:c AND deleted_at IS NULL ORDER BY is_default DESC, id', { c: c.id }))),
  addPaymentMethod: wrap(async (req, res, c) => {
    const b = req.body || {}; const errs = {};
    for (const k of ['card_number', 'number', 'cvv', 'cvc', 'pan']) if (b[k] !== undefined) throw E(k, 'Never send full card details; send the brand and last 4 digits from your payment provider.');
    const type = str(b.type); let row;
    if (type === 'mobile_money') {
      const prov = str(b.provider).toLowerCase(); if (!['mtn', 'orange'].includes(prov)) errs.provider = ['The provider must be mtn or orange.'];
      const phone = H.normPhone(b.phone); if (!H.validPhone(phone)) errs.phone = ['A valid phone number is required.'];
      if (Object.keys(errs).length) throw multi(errs);
      row = { type, provider: prov, label: `${prov === 'mtn' ? 'MTN' : 'Orange'} Money •••${phone.slice(-4)}`, last4: phone.slice(-4), phone, exp_month: null, exp_year: null };
    } else if (type === 'card') {
      const brand = str(b.brand).toLowerCase(); if (!['visa', 'mastercard'].includes(brand)) errs.brand = ['The brand must be visa or mastercard.'];
      if (!/^\d{4}$/.test(str(b.last4))) errs.last4 = ['The last4 must be exactly 4 digits.'];
      const m = Number(b.exp_month); const y = Number(b.exp_year); const now = new Date();
      if (!(m >= 1 && m <= 12)) errs.exp_month = ['The expiry month must be 1-12.'];
      if (!(y >= now.getFullYear())) errs.exp_year = ['The expiry year is invalid.']; else if (y === now.getFullYear() && m < now.getMonth() + 1) errs.exp_month = ['This card has expired.'];
      if (Object.keys(errs).length) throw multi(errs);
      row = { type, provider: brand, label: `${brand === 'visa' ? 'Visa' : 'Mastercard'} •••${str(b.last4)}`, last4: str(b.last4), phone: null, exp_month: m, exp_year: y };
    } else throw E('type', 'The type must be mobile_money or card.');
    if (await one('SELECT id FROM customer_payment_methods WHERE customer_id=:c AND type=:t AND provider=:p AND last4=:l AND deleted_at IS NULL', { c: c.id, t: row.type, p: row.provider, l: row.last4 })) throw conflict('This payment method is already saved.');
    const first = !(await one('SELECT id FROM customer_payment_methods WHERE customer_id=:c AND deleted_at IS NULL', { c: c.id })); const makeDefault = b.is_default === true || first;
    if (makeDefault) await run('UPDATE customer_payment_methods SET is_default=:f WHERE customer_id=:c', { f: false, c: c.id });
    const t = new Date(); await run('INSERT INTO customer_payment_methods (customer_id, type, provider, label, last4, phone, exp_month, exp_year, is_default, created_at, updated_at) VALUES (:c,:type,:provider,:label,:last4,:phone,:exp_month,:exp_year,:d,:t,:t)', { c: c.id, ...row, d: makeDefault, t });
    ok(res, await one('SELECT id, type, provider, label, last4, phone, exp_month, exp_year, is_default FROM customer_payment_methods WHERE customer_id=:c ORDER BY id DESC LIMIT 1', { c: c.id }), 'Payment method saved.', 201);
  }),
  removePaymentMethod: wrap(async (req, res, c) => {
    const m = await one('SELECT * FROM customer_payment_methods WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idOf(req), c: c.id }); if (!m) throw new ApiError(404, 'Payment method not found.');
    await run('UPDATE customer_payment_methods SET deleted_at=:t, is_default=:f WHERE id=:i', { t: new Date(), f: false, i: m.id });
    if (m.is_default) await run('UPDATE customer_payment_methods SET is_default=:tr WHERE id=(SELECT id FROM customer_payment_methods WHERE customer_id=:c AND deleted_at IS NULL ORDER BY id DESC LIMIT 1)', { tr: true, c: c.id });
    ok(res, {}, 'Payment method removed.');
  }),

  // ── sessions / closure / wallet ────────────────────────────────────────────────────
  sessions: async (req, res) => ok(res, (await q('SELECT id, user_agent, ip, created_at, expires_at FROM api_refresh_tokens WHERE user_id=:u AND revoked_at IS NULL AND expires_at > :n ORDER BY id DESC', { u: req.apiUser.id, n: new Date() })).map((s) => ({ ...s, device: s.user_agent || 'Unknown device' }))),
  async terminateSession(req, res) {
    const s = await one('SELECT id FROM api_refresh_tokens WHERE id=:i AND user_id=:u AND revoked_at IS NULL', { i: idOf(req), u: req.apiUser.id }); if (!s) throw new ApiError(404, 'Session not found.');
    await run('UPDATE api_refresh_tokens SET revoked_at=:n WHERE id=:i', { n: new Date(), i: s.id }); ok(res, {}, 'Session terminated.');
  },
  requestClosure: wrap(async (req, res, c) => {
    const b = req.body || {}; if (!b.password || !(await req.apiUser.checkPassword(b.password))) throw E('password', 'Your password is required to confirm.');
    const p = await profileOf(c); if (p.closure_requested_at) throw conflict('An account closure request is already pending.');
    const [{ owed }] = await q('SELECT COALESCE(SUM(amount-paid),0) owed FROM invoices WHERE customer_id=:c AND deleted_at IS NULL', { c: c.id });
    if (num(owed) > 0) throw conflict(`Settle your outstanding balance (${num(owed)}) before closing the account.`);
    const [{ open }] = await q("SELECT COUNT(*) open FROM shipments WHERE customer_id=:c AND status IN ('Pending','In Transit','Delayed') AND deleted_at IS NULL", { c: c.id });
    if (num(open) > 0) throw conflict('Wait for your active shipments to finish before closing the account.');
    await saveProfile(c, { closure_requested_at: new Date(), closure_reason: str(b.reason).slice(0, 255) || null });
    ok(res, { requested: true }, 'Closure request received. Our team will confirm it shortly.', 201);
  }),
  wallet: wrap(async (req, res, c) => {
    const a = await one('SELECT credit_limit, payment_terms, status FROM credit_accounts WHERE customer_id=:c AND deleted_at IS NULL', { c: c.id });
    const [{ owed }] = await q('SELECT COALESCE(SUM(amount-paid),0) owed FROM invoices WHERE customer_id=:c AND deleted_at IS NULL', { c: c.id });
    const Wl = require('../../services/Wallets'); const wv = Wl.view(await Wl.get('customer', c.id));   // stored-value wallet (balance / ledger) alongside the credit account
    if (!a) return ok(res, { ...wv, has_credit_account: false, currency: 'XAF', credit_limit: 0, used: num(owed), available: 0 });
    ok(res, { ...wv, has_credit_account: true, currency: 'XAF', credit_limit: num(a.credit_limit), used: num(owed), available: Math.max(0, num(a.credit_limit) - num(owed)), payment_terms: a.payment_terms, status: a.status });
  }),
};

async function ownAddress(req, c) {
  const a = await one('SELECT id, label, kind, line1, city, country, contact_name, contact_phone, instructions, lat, lon, is_default FROM customer_addresses WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idOf(req), c: c.id });
  if (!a) throw new ApiError(404, 'Address not found.'); return a;
}
/** API shape: street as address_lines (also line1/address), E.164 contact_phone, geo_point. */
function addrView(a) {
  const ph = a.contact_phone ? String(a.contact_phone).replace(/[^\d+]/g, '') : '';
  const lat = a.lat == null ? null : Number(a.lat); const lon = a.lon == null ? null : Number(a.lon);
  return { id: a.id, label: a.label, type: a.kind, kind: a.kind, country_code: a.country, country: a.country, city: a.city, address_lines: a.line1, line1: a.line1, address: a.line1, instructions: a.instructions || null, address_line: a.line1, building: a.building || null, landmark: a.landmark || null, state: a.state || null, postal_code: a.postal_code || null, contact_name: a.contact_name, contact_phone: ph ? (ph.startsWith('+') ? ph : `+${ph}`) : null, is_default: !!a.is_default, lat, lon, geo_point: lat == null || lon == null ? null : { lat, lng: lon }, geo_source: a.geo_source || null, in_service_area: lat == null || lon == null ? null : GP.inServiceArea(lat, lon) };
}
function addressFields(b0, full) {
  const b = { ...b0 }; const gp = b.geo_point || {};
  if (b.line1 === undefined) { const al = b.address_lines !== undefined ? b.address_lines : b.address; if (al !== undefined) b.line1 = Array.isArray(al) ? al.join(', ') : al; }
  if (b.country === undefined && b.country_code !== undefined) b.country = b.country_code;
  if (b.kind === undefined && b.type !== undefined) b.kind = b.type;
  if (b.lon === undefined) { const l = b.lng !== undefined ? b.lng : (b.longitude !== undefined ? b.longitude : gp.lng !== undefined ? gp.lng : gp.lon); if (l !== undefined) b.lon = l; }
  if (b.lat === undefined && gp.lat !== undefined) b.lat = gp.lat;
  const errs = {}; const v = {};
  const has = (k) => b[k] !== undefined;
  if (full || has('label')) { const x = str(b.label); if (!x) errs.label = ['The label field is required.']; v.label = x.slice(0, 60); }
  if (full || has('line1')) { const x = str(b.line1); if (x.length < 3) errs.address_lines = ['The address line is required.']; v.line1 = x.slice(0, 190); }
  if (full || has('city')) { const x = str(b.city); if (!x) errs.city = ['The city field is required.']; v.city = x.slice(0, 80); }
  if (full || has('kind')) { const x = str(b.kind) || 'both'; if (!['pickup', 'delivery', 'both'].includes(x)) errs.kind = ['The kind must be pickup, delivery or both.']; v.kind = x; }
  if (full || has('country')) { const x = str(b.country).toUpperCase() || 'CM'; if (!COUNTRY_CODES.includes(x)) errs.country = ['Unknown country code.']; v.country = x; }
  if (has('contact_name')) v.contact_name = str(b.contact_name).slice(0, 120) || null;
  if (has('contact_phone')) { const x = b.contact_phone ? H.normPhone(b.contact_phone) : ''; if (x && !H.validPhone(x)) errs.contact_phone = ['A valid phone number is required.']; v.contact_phone = x || null; }
  if (has('lat') || has('lon')) {
    const la = Number(b.lat); const lo = Number(b.lon);
    if (b.lat == null || b.lon == null) { v.lat = null; v.lon = null; } else if (!(la >= -90 && la <= 90)) errs.lat = ['The latitude must be between -90 and 90.']; else if (!(lo >= -180 && lo <= 180)) errs.lon = ['The longitude must be between -180 and 180.']; else { v.lat = la; v.lon = lo; v.geo_source = 'device'; }
  }
  if (has('instructions')) v.instructions = str(b.instructions).slice(0, 500) || null;
  if (has('building')) v.building = str(b.building).slice(0, 160) || null;
  if (has('landmark')) v.landmark = str(b.landmark).slice(0, 160) || null;
  if (has('state') || has('region')) v.state = str(b.state || b.region).slice(0, 80) || null;
  if (has('postal_code') || has('pincode')) { const x = str(b.postal_code || b.pincode); if (x && String(v.country || b.country || '').toUpperCase() === 'IN' && !/^\d{6}$/.test(x)) errs.postal_code = ['An Indian PIN code has 6 digits.']; v.postal_code = x.slice(0, 20) || null; }
  if (has('is_default')) v.is_default = b.is_default === true;
  if (Object.keys(errs).length) throw multi(errs);
  if (full) { v.contact_name = v.contact_name || null; v.contact_phone = v.contact_phone || null; v.instructions = v.instructions || null; v.lat = v.lat ?? null; v.lon = v.lon ?? null; v.is_default = v.is_default === true; }
  return v;
}
