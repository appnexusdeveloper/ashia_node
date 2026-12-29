'use strict';
/**
 * Sign in with Firebase phone OTP (driver / partner / customer apps). The app sends the SMS and the code through Firebase and posts the
 * resulting ID token here; the phone number is read from the verified token, never from the body. Password login stays as the second option.
 *   POST /api/v1/{driver|partner|customer}/auth/firebase/login   { id_token, device_id, platform }
 *   Customer only: no account + { name, accept_terms: true, locale?, country_code? } creates an individual account (no email or password).
 *   POST /api/v1/auth/firebase/verify-phone                      { id_token } -> { phone, verified, phone_proof_token }  (register / reset-password send the proof)
 */
const models = require('../../models');
const FP = require('../../services/FirebasePhone');
const { ApiError, ok } = require('../../utils/apiResponse');

const A = require('./MobileAuthController');
const { issueTokens, findByLogin, publicUser } = A.helpers;
const { sequelize } = models;
const Driver = models.Driver;
const KINDS = {
  driver: (u) => u.account_type === 'driver' || u.role === 'driver',
  partner: (u) => ['transporter', 'fleet_owner'].includes(u.role) || ['transporter', 'fleet_owner'].includes(u.account_type),
  customer: (u) => ['individual', 'company'].includes(u.role) && !['transporter', 'fleet_owner', 'driver'].includes(u.account_type),
};
const notFound = () => new ApiError(404, 'No account found for this phone number.', { phone: ['No account found for this phone number.'] }, 'ACCOUNT_NOT_FOUND');
const phoneInUse = () => new ApiError(409, 'This phone number is already used by another account.', { phone: ['This phone number is already used by another account.'] }, 'PHONE_IN_USE');
const needsReview = () => new ApiError(409, 'This phone number matches an existing customer record. Please contact support to link it.', { phone: ['This phone number matches an existing record.'] }, 'PHONE_NEEDS_REVIEW');
const PN = require('../../services/PhoneNumbers');
const tokenOf = (req) => (req.body || {}).id_token;

async function stampVerified(user) {
  const n = new Date(); const patch = { firebase_verified_at: n }; if (!user.phone_verified_at) patch.phone_verified_at = n; await user.update(patch);
}

/** First Firebase login of a driver a transporter added: create the login, mark the invite active, link it and set the starting status. */
async function activateDriverByPhone(phone) {
  const hit = (await PN.match('drivers', phone, 'user_id IS NULL')).sure[0];   // also numbers saved in an older format
  const d = hit && await Driver.findByPk(hit.id); if (!d) return null;
  const user = await models.AppUser.create({ name: d.name, phone, email: `${phone.replace('+', '')}@phone.ashia.local`, password: require('node:crypto').randomBytes(12).toString('hex'), role: 'driver', is_active: true, partner_status: 'pending', account_type: 'driver' });
  await d.update({ user_id: user.id });
  await sequelize.query("UPDATE partner_records SET status = 'active', updated_at = :n WHERE kind = 'driver_invite' AND scope = 'driver' AND ref_id = :i", { replacements: { n: new Date(), i: d.id } }).catch(() => {});
  return { user, driver: d, fresh: true };
}

/** Quick sign-up: the phone comes from the verified Firebase token only; email and password are added later from the profile. */
async function signUpCustomer(phone, b, req) {
  const name = String(b.name).trim(); const country = String(b.country_code || '').trim().toUpperCase(); const errs = {};
  if (name.length < 2 || name.length > 190) errs.name = ['The name must be between 2 and 190 characters.'];
  if (country && !/^[A-Z]{2}$/.test(country)) errs.country_code = ['The country code must be a 2-letter ISO code (e.g. CM).'];
  if (Object.keys(errs).length) throw new ApiError(422, 'The given data was invalid.', errs);
  const lang = String(b.locale || req.get('Accept-Language') || '').slice(0, 2).toLowerCase();
  let user;
  try {   // the placeholder e-mail is unique per phone, so two simultaneous requests cannot create two accounts
    user = await models.AppUser.create({ name, phone, email: `${phone.replace('+', '')}@phone.ashia.local`, password: null, phone_verified_at: new Date(), role: 'individual', account_type: 'individual', is_active: true, partner_status: 'pending', country: country || null, locale: lang === 'fr' ? 'fr' : 'en' });
  } catch (e) {
    if (e.name !== 'SequelizeUniqueConstraintError') throw e;
    const other = await findByLogin(phone); if (other && KINDS.customer(other)) return other;
    throw phoneInUse();
  }
  // Same back-office registration request as password sign-up; neither step may fail the sign-up itself.
  try { await require('../../services/CustomerMgmt').createRequest({ customer_type: 'Individual', name, email: null, phone, country: country || null, user_id: user.id, source: 'Customer App' }); } catch (e) { console.warn('[signup] registration request not logged:', e.message); }
  try {
    const c = await require('./CustomerAppController').customerOf(user); const t = new Date();
    for (const type of ['terms', 'privacy']) await sequelize.query('INSERT INTO customer_consents (customer_id, type, version, accepted, created_at, updated_at) VALUES (:c,:ty,NULL,:a,:t,:t)', { replacements: { c: c.id, ty: type, a: true, t } });
  } catch (e) { console.warn('[signup] consent not recorded:', e.message); }
  return user;
}

const login = (kind) => async (req, res) => {
  const b = req.body || {};
  if (!b.id_token) throw new ApiError(422, 'The given data was invalid.', { id_token: ['The id_token field is required.'] });
  const { phone } = await FP.verifyIdToken(b.id_token);
  FP.rateLimitPhone(phone);
  let user = null; let fresh = false; let driver = null; let unsure = false;
  if (kind === 'customer') {   // also finds accounts whose number was saved in an older format
    const m = await PN.match('app_accounts', phone);
    const hit = m.sure.find(KINDS.customer); if (hit) user = await models.AppUser.findByPk(hit.id);
    unsure = m.unsure.some(KINDS.customer);
    if (!user && m.sure.length) user = await models.AppUser.findByPk(m.sure[0].id);
  }
  if (kind === 'driver') { const hit = (await PN.match('app_accounts', phone)).sure.find(KINDS.driver); if (hit) user = await models.AppUser.findByPk(hit.id); }
  if (!user && !unsure) user = await findByLogin(phone);
  const taken = !!user;
  if (user && !KINDS[kind](user)) user = null;   // a phone that belongs to another app's account is "not found" here
  if (!user && kind === 'driver') { const a = await activateDriverByPhone(phone); if (a) { user = a.user; driver = a.driver; fresh = true; } }
  if (!user && kind === 'customer' && String(b.name || '').trim() && b.accept_terms === true) {
    if (taken) throw phoneInUse();
    if (unsure) throw needsReview();
    // A customer record the back office already holds is linked to the new login, never copied.
    const existing = await PN.match('customers', phone, 'deleted_at IS NULL');
    const free = existing.sure.filter((c) => !c.user_id);
    if (existing.unsure.length || (existing.sure.length && (existing.sure.length > 1 || !free.length || free[0].customer_type === 'Corporate'))) throw needsReview();
    user = await signUpCustomer(phone, b, req);
  }
  if (!user) throw notFound();
  await stampVerified(user);
  const tokens = await issueTokens(user, req);
  const extra = {};
  if (kind === 'driver') {
    driver = driver || await Driver.findOne({ where: { user_id: user.id } });
    if (!driver) { const ph = [phone, phone.replace(/^\+/, '')]; driver = await Driver.findOne({ where: { phone: { [require('sequelize').Op.in]: ph }, user_id: null } }); if (driver) await driver.update({ user_id: user.id }); }   // link the driver row to this login (the app otherwise does it lazily)
    if (driver && fresh) {   // same eligibility rules as password activation, without needing a password or PIN
      try {
        await require('../../services/driver/AppSync').syncDriver(driver.id);
        const a = (await require('../../services/driver/core').assess([driver.id]))[driver.id];
        if (a && a.eligible) await driver.update({ status: 'Available' }); else if (!['Under Review', 'Suspended', 'Inactive'].includes(driver.status)) await driver.update({ status: 'Under Review' });
      } catch (e) { /* activation state is re-evaluated on the next sync */ }
    }
    extra.driver = driver ? { id: driver.id, code: driver.code, name: driver.name } : null;
    extra.status = driver ? driver.status : user.partner_status;
    extra.must_set_password = false;
    extra.activated = !!fresh;
  } else if (kind === 'partner') { extra.partner = publicUser(user); extra.status = user.partner_status || null; }
  else { extra.customer = publicUser(user); extra.status = user.partner_status || (user.is_active ? 'active' : 'suspended'); }
  if (!user.is_active) extra.status = extra.status && /suspend/i.test(extra.status) ? extra.status : 'suspended';
  return ok(res, { ...tokens, ...extra, phone_verified: true, phone_verified_via: 'firebase' }, 'Login successful.');
};

async function verifyPhone(req, res) {
  const { phone } = await FP.verifyIdToken(tokenOf(req)); FP.rateLimitPhone(phone);
  return ok(res, { phone, verified: true, phone_proof_token: FP.issueProof(phone), expires_in: 600 }, 'Phone verified.');
}

module.exports = { driver: login('driver'), partner: login('partner'), customer: login('customer'), verifyPhone };
