'use strict';
/** Transporter app routes (docs/Transporter_App_API_Endpoints.md). Mounted on /api/v1; the auth/app/master/legal routes that already exist are not repeated. */
const express = require('express');
const H = require('../controllers/Api/PartnerAppController');
const AC = require('../controllers/Api/CustomerAccountController');
const { ApiError, ok } = require('../utils/apiResponse');

const M = H.M;
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const E = (f, m) => new ApiError(422, 'The given data was invalid.', { [f]: [m] });
const cr = H.create; const ls = H.lister; const one = H.single;
const inList = (b, f, l) => { if (!l.includes(b[f])) throw E(f, `The ${f.replace(/_/g, ' ')} must be one of: ${l.join(', ')}.`); };

module.exports = (authApi, limit) => {
  const r = express.Router();
  r.use(require('../services/CrossBorderView').partnerFields);   // corridor and transit declaration state on opportunities, legs, jobs and bookings
  const pub = (m, p, h) => r[m](p, wrap(h));
  // Phone OTP gate: onboarding writes, document/media uploads and KYC actions need a verified phone (POST /auth/otp/verify). Reads stay open so the app can show the verify screen.
  const GATED = /^\/(partner\/(onboarding\/|documents|kyc\/)|media\/uploads)/;
  const verified = (req, res, next) => {
    const u = req.apiUser; if (u && u.phone_verified_at) return next();
    next(new ApiError(403, 'Verify your phone number with the code we sent before continuing.', {}, 'PHONE_NOT_VERIFIED'));
  };
  // Server-side lock (item 72): until onboarding + KYC are approved and partner_status is Active, every /partner endpoint except these answers 403 PARTNER_NOT_ACTIVE.
  const OPEN = /^\/partner\/(register|onboarding|kyc|documents|compliance|payout-accounts|payment-preferences|support|support-tickets|review-status|review-notes|notifications|devices|events|profile|coverage)(\/|$)/;
  const active = async (req, res, next) => {
    try {
      const t = await H.partnerOf(req);
      if (t.status === 'Active' && t.kyc_status === 'Approved' && t.onboarding_status === 'Approved') return next();
      next(new ApiError(403, 'Your account is not active yet. KYC approval and account activation are required.', { partner_status: t.status, kyc: t.kyc_status, onboarding_status: t.onboarding_status }, 'PARTNER_NOT_ACTIVE'));
    } catch (e) { next(e); }
  };
  const sec = (m, p, h) => { const mw = []; if (p.startsWith('/partner/') && !OPEN.test(p)) mw.push(wrap(active)); if (m !== 'get' && GATED.test(p)) mw.push(verified); return r[m](p, authApi, ...mw, wrap(h)); };
  // Cross-border (SRS 5): corridor/permit onboarding, opportunities, quotation, per-leg assignment, payouts. Scoped to the signed-in transporter.
  { const P = require('../services/CrossBorderProvider'); const T = async (q) => (await H.partnerOf(q)).id; const body = (q) => q.body || {};
    sec('post', '/partner/cross-border/legs/:id/closure', async (q, s) => ok(s, await require('../services/CrossBorderExtra').submitLegClosure(q.params.id, body(q).note, await T(q)), 'Closure submitted for review.'));
    sec('get', '/partner/cross-border/compliance', async (q, s) => ok(s, await P.myCompliance(await T(q))));
    sec('get', '/partner/cross-border/permit-types', async (q, s) => ok(s, await require('../services/CrossBorder').permitTypes()));
    sec('post', '/partner/cross-border/corridors', async (q, s) => ok(s, await P.declareCorridor(await T(q), body(q).corridor_id), 'Corridor submitted for Admin approval.', 201));
    sec('post', '/partner/cross-border/permits', async (q, s) => ok(s, await P.addProviderPermit(await T(q), body(q)), 'Permit saved.', 201));
    sec('post', '/partner/cross-border/vehicles/:id/permits', async (q, s) => ok(s, await P.addVehiclePermit(await T(q), q.params.id, body(q)), 'Vehicle permit saved.', 201));
    sec('post', '/partner/cross-border/drivers/:id/travel-documents', async (q, s) => ok(s, await P.addDriverDoc(await T(q), q.params.id, body(q)), 'Travel document saved.', 201));
    sec('post', '/partner/cross-border/partners', async (q, s) => ok(s, await P.addPartner(await T(q), body(q)), 'Partner saved.', 201));
    sec('get', '/partner/cross-border/opportunities', async (q, s) => ok(s, await P.opportunities(await T(q), q.query.corridor)));
    sec('post', '/partner/cross-border/opportunities/:id/quotation', async (q, s) => ok(s, await P.submitQuote(await T(q), q.params.id, body(q)), 'Quotation submitted.', 201));
    sec('get', '/partner/cross-border/legs', async (q, s) => ok(s, await P.myLegs(await T(q))));
    sec('post', '/partner/cross-border/legs/:id/respond', async (q, s) => ok(s, await P.respondLeg(await T(q), q.params.id, body(q).decision, body(q).reason), 'Response recorded.'));
    sec('post', '/partner/cross-border/legs/:id/resources', async (q, s) => ok(s, await P.assignResources(await T(q), q.params.id, body(q)), 'Resources assigned.'));
    { const A = require('../services/CrossBorderApp');
      sec('get', '/partner/cross-border/permits', async (q, s) => ok(s, await A.providerPermits(await T(q))));
      sec('get', '/partner/cross-border/vehicles/:id/permits', async (q, s) => ok(s, await A.vehiclePermits(await T(q), q.params.id)));
      sec('get', '/partner/cross-border/drivers/:id/travel-documents', async (q, s) => ok(s, await A.driverDocs(await T(q), q.params.id))); }
    sec('get', '/partner/cross-border/payouts', async (q, s) => ok(s, await P.myPayouts(await T(q)))); }
  // Cross-border app endpoints (field names as the apps send them): corridors, permits, travel documents, legs, handover, extra charges, quote extras.
  require('./crossBorderApp').partner(sec, r, authApi, wrap, H);
  require('./airFreight').partner(sec, H);
  const lim = (m, p, ...h) => r[m](p, limit, ...h.map(wrap));

  // Smart alerts: operating location, radius alerts, quotations (partner must be Active; /partner/smart/* is not in OPEN)
  const SA = require('../services/SmartAlert'); const tid = async (req) => (await H.partnerOf(req)).id; const sm = (fn) => async (req, res) => ok(res, await fn(req, await tid(req)));
  require('./sharedTrips').partner(sec, tid);   // shared truck loading
  sec('put', '/partner/smart/location', sm((q, t) => SA.updateLocation(t, q.body || {}))); sec('put', '/partner/smart/base-location', sm((q, t) => SA.setBaseLocation(t, q.body || {})));
  sec('put', '/partner/smart/opt-out', sm((q, t) => SA.setOptOut(t, (q.body || {}).opt_out)));
  sec('get', '/partner/smart/location', sm((q, t) => SA.locationState(t)));
  sec('get', '/partner/smart/alerts', async (req, res) => { const t = await tid(req); const wantAwarded = String(req.query.status || '').toUpperCase() === 'AWARDED' || ['1', 'true'].includes(String(req.query.include_awarded || '')); const rows = (await SA.availableFor(t, req.query)).filter((x) => wantAwarded || !x.awarded); res.json({ success: true, data: rows, message: 'OK', meta: { unread: SA.unreadOf((await SA.availableFor(t)).filter((x) => !x.awarded)), total: rows.length, paged: false } }); });
  sec('get', '/partner/smart/bookings/:id', sm((q, t) => SA.bookingForTransporter(t, q.params.id)));
  sec('get', '/partner/bookings/:id/extra-charges', sm((q, t) => SA.extraChargesForTransporter(t, q.params.id)));
  sec('put', '/partner/drivers/:id/duty', sm(async (q, t) => { const tn = (await require('../models').sequelize.query('SELECT name FROM transporters WHERE id = :i', { replacements: { i: t }, type: 'SELECT' }))[0]; return SA.setDutyByStaff(q.params.id, (q.body || {}).on_duty === true || (q.body || {}).on_duty === 'true', (tn && tn.name) || 'Transporter', t); }));
  sec('get', '/partner/smart/summary', sm((q, t) => SA.partnerSummary(t)));
  sec('get', '/partner/smart/extra-charges', sm((q, t) => SA.extraChargesForTransporter(t, q.query.booking_id)));
  sec('get', '/partner/bookings/:id/payout', sm((q, t) => SA.payoutOf(t, q.params.id))); sec('put', '/partner/smart/alerts/:id/viewed', sm((q, t) => SA.markViewed(t, q.params.id)));
  sec('post', '/partner/smart/bookings/:id/quotation', sm((q, t) => SA.submitQuotation(t, q.params.id, q.body || {}))); sec('delete', '/partner/smart/bookings/:id/quotation', sm((q, t) => SA.withdrawQuotation(t, q.params.id)));
  sec('get', '/partner/geofence/settings', sm((q, t) => require('../services/TripGeo').settingsOf(t)));
  sec('put', '/partner/geofence/settings', sm((q, t) => require('../services/TripGeo').saveSettings(t, q.body || {}).catch((e) => { if (e.status === 422) throw new ApiError(422, 'The given data was invalid.', Object.fromEntries(Object.entries(e.errors || {}).map(([k, v]) => [k, [v]]))); throw e; })));
  sec('get', '/partner/smart/bookings/:id/bid', sm((q, t) => require('../services/Bidding').bidInfoFor(t, q.params.id)));   // bid terms + my own quotation only (never competitors' or the customer's price)
  sec('post', '/partner/smart/bookings/:id/accept', sm((q, t) => SA.acceptBooking(t, q.params.id, q.body || {})));
  // only the accepted transporter may touch a booking beyond its alert/quotation: 404 for everyone else (inspection, route-plan, assignment, trip, POD, documents, live location)
  r.use(/^\/partner\/smart\/bookings\/(\d+)\/(inspection|route-plan|assignment|trip|pod|documents|live-location)(\/|$)/, authApi, wrap(async (req, res, next) => { await SA.requireAccepted(await tid(req), req.params[0]); next(); }));
  sec('get', '/partner/smart/bookings/:id/live-location', sm(async (q, t) => { const o = (await require('../models').sequelize.query('SELECT transporter_id FROM booking_offers WHERE booking_id = :b', { replacements: { b: q.params.id }, type: 'SELECT' }))[0]; if (!o || String(o.transporter_id) !== String(t)) throw new ApiError(404, 'Booking not found.'); return require('../services/FleetGeo').liveForBooking(q.params.id); }));
  sec('get', '/partner/smart/bookings/:id/inspection', sm((q, t) => require('../services/TripInspection').forPartner(t, q.params.id)));
  sec('post', '/partner/smart/bookings/:id/inspection', async (req, res) => { const r = await require('../services/TripInspection').submit(await tid(req), req.params.id, req); ok(res, r, r.already ? 'Inspection already submitted.' : 'Inspection submitted.', r.already ? 200 : 201); });
  sec('get', '/partner/smart/bookings/:id/route-plan', sm((q, t) => SA.routePlan(t, q.params.id)));
  sec('put', '/partner/smart/bookings/:id/assignment', sm((q, t) => SA.changeAssignment(t, q.params.id, q.body || {})));
  sec('post', '/partner/smart/bookings/:id/trip', sm((q, t) => SA.advanceTrip(q.params.id, (q.body || {}).status, t, q.body || {})));
  // Customer-selected assignments, earnings and withdrawals (balances come from the marketplace ledger).
  const money = (fn) => async (req, res) => { try { ok(res, await fn(req, await tid(req))); } catch (e) { if (e.status && !(e instanceof ApiError)) throw new ApiError(e.status, e.message, e.errors || {}); throw e; } };
  const bookingNo = (q) => { if (!/^\d+$/.test(q.params.id)) throw new ApiError(404, 'Booking not found.'); return q.params.id; };
  const ER = () => require('../services/Earnings');
  sec('post', '/partner/smart/bookings/:id/confirm', money((q, t) => require('../services/Bidding').confirmAssignment(t, bookingNo(q))));
  sec('post', '/partner/smart/bookings/:id/reject', money((q, t) => require('../services/Bidding').rejectAssignment(t, bookingNo(q), (q.body || {}).reason)));
  sec('get', '/partner/earnings', money(async (q, t) => ({ ...(await ER().wallet(t)), bookings: await ER().bookingEarnings(t) })));
  sec('get', '/partner/earnings/transactions', money((q, t) => ER().transactions(t)));
  sec('get', '/partner/withdrawals', money((q, t) => ER().withdrawals(t)));
  sec('post', '/partner/withdrawals', money((q, t) => ER().requestWithdrawal(t, q.body || {}, q.get('Idempotency-Key'))));
  const WC = require('../controllers/Api/WalletController');
  sec('get', '/partner/wallet', WC.partner.show); sec('get', '/partner/wallet/transactions', WC.partner.transactions); sec('post', '/partner/wallet/test-topup', WC.partner.topup);
  // 1-2 app content
  pub('get', '/app/onboarding-slides', async (q, s2) => ok(s2, [{ id: 1, title: 'Regular Business', body: 'Access verified and high-quality transport orders.' }, { id: 2, title: 'Better Earnings', body: 'Competitive rates and timely, secure payments.' }, { id: 3, title: 'Manage Your Fleet', body: 'Add vehicles, drivers and track your operations in one app.' }, { id: 4, title: 'Wide Coverage', body: 'Domestic and international transport opportunities.' }]));
  pub('post', '/partner/register', require('../controllers/Api/MobileAuthController').register);
  pub('get', '/app/languages', async (q, s2) => ok(s2, require('../support/Locales').LOCALES.map((l) => ({ code: l.code, name: l.native_name, english_name: l.name }))));
  pub('get', '/app/translations/:locale', async (q, s2) => { const all = require('../../resources/partner/translations.json'); if (!require('../support/Locales').SUPPORTED.includes(q.params.locale) || !all[q.params.locale]) throw new ApiError(404, 'Unsupported locale.'); ok(s2, { locale: q.params.locale, strings: { ...all.en, ...all[q.params.locale] } }); });
  // 2-3 auth extras (register/login/refresh/logout/otp/forgot/reset/countries/legal already exist on /api/v1)
  pub('get', '/master/countries/:id/regions', H.regions); pub('get', '/master/countries/:id/cities', H.cities);
  lim('post', '/auth/social/google', AC.google);
  lim('post', '/auth/social/apple', AC.apple);
  sec('post', '/auth/accept-terms', H.acceptTerms); sec('put', '/auth/mobile', H.mobileChange);
  r.post('/auth/email/send-verification', limit, authApi, wrap(AC.emailSend)); r.post('/auth/email/resend', limit, authApi, wrap(AC.emailSend)); lim('post', '/auth/email/verify', H.emailVerify);
  sec('put', '/auth/password', AC.changePassword); sec('put', '/auth/2fa', H.twoFactor); sec('put', '/auth/pin', H.pin);
  sec('get', '/auth/sessions', H.sessions); sec('delete', '/auth/sessions/:id', H.sessionEnd); sec('post', '/auth/logout-all', H.logoutAll);
  // 4 onboarding & profile
  pub('get', '/master/partner-types', H.master('partnerTypes')); pub('get', '/master/business-types', H.master((q) => require('../services/PartnerMaster').types('business_type', q.query.country))); pub('get', '/master/service-types', H.master('serviceTypes'));
  sec('put', '/partner/onboarding/type', H.section('type', ['partner_type'], ['partner_type'], (b) => inList(b, 'partner_type', M.partnerTypes.map((x) => x.code))));
  sec('put', '/partner/onboarding/company', H.section('company', ['name', 'trading_name', 'business_type', 'registration_number', 'tax_id', 'year_established', 'website', 'description', 'gst_number', 'pan_number', 'alternate_phone', 'years_of_experience'], ['name', 'business_type', 'registration_number'], async (b) => { inList(b, 'business_type', [...(await require('../services/PartnerMaster').allCodes('business_type'))]); H.companyExtras(b); }));
  sec('put', '/partner/onboarding/address', H.section('address', ['street', 'address_line', 'building', 'landmark', 'postal_code', 'country_code', 'lat', 'lng', 'city', 'state', 'region', 'country', 'phone', 'email'], ['city', 'country', 'phone'], async (b) => { { const n = require('../support/AddressRule').normalize(b); Object.assign(b, n); if (n.address_line) b.street = n.address_line; if (n.state && !b.state) b.state = n.state; } if (!String(b.state || b.region || '').trim()) throw E('state', 'The state / region is required.'); if (b.state && !b.region) b.region = b.state; if (b.region && !b.state) b.state = b.region; await require('../services/OperatingCountries').refresh(true); if (!require('../support/Phones').valid(String(b.phone || '').trim())) throw E('phone', require('../support/Phones').message()); const ops = require('../support/Locales').OPERATING; const R = require('../support/MobileReference'); const c = String(b.country || '').trim().toLowerCase(); const hit = R.COUNTRIES.find((x) => x.code.toLowerCase() === c || x.name.toLowerCase() === c); if (!hit || !ops.includes(hit.code)) throw E('country', `We operate in: ${R.COUNTRIES.filter((x) => ops.includes(x.code)).map((x) => x.name).join(', ')}. Choose one of these countries.`); b.country = hit.name; }));
  sec('put', '/partner/onboarding/services', H.section('services', ['services', 'coverage', 'regions', 'fleet_size', 'preferred_lanes', 'service_areas', 'operating_locations', 'vehicle_types', 'capacity_tonnes'], ['services'], (b) => { H.servicesExtras(b); if (b.preferred_lanes !== undefined) b.preferred_lanes = H.lanesClean(b.preferred_lanes); if (b.coverage !== undefined) inList(b, 'coverage', M.operatingCoverage.map((x) => x.code)); if (!Array.isArray(b.services) || !b.services.length) throw E('services', 'Select at least one service.'); const bad = b.services.find((s) => !M.serviceTypes.some((x) => x.code === s)); if (bad) throw E('services', `Unknown service: ${bad}.`); }));
  sec('get', '/partner/onboarding/progress', H.onboardingProgress); sec('get', '/partner/onboarding', H.onboardingProgress); sec('post', '/partner/onboarding/submit', H.onboardingSubmit);
  sec('get', '/partner/profile', H.profile); sec('put', '/partner/profile', H.profileUpdate);
  sec('get', '/partner/branches', H.branches); sec('post', '/partner/branches', cr({ kind: 'branch', need: ['name', 'city'], status: 'active' })); sec('put', '/partner/branches/:id', H.branchUpdate); sec('delete', '/partner/branches/:id', H.branchDelete);
  sec('put', '/partner/coverage/routes', H.coverageSave); sec('get', '/partner/coverage/routes', H.coverageGet); sec('post', '/partner/profile/logo', H.logo);
  // 5 KYC
  pub('get', '/master/id-types', H.master((q) => require('../support/IdTypes').forCountry(q.query.country))); sec('get', '/partner/kyc/id-types', async (req, res) => { const t = await H.partnerOf(req); ok(res, require('../support/IdTypes').forCountry(t.country)); });
  sec('get', '/partner/compliance', H.compliance); pub('get', '/master/document-types', H.master((q) => require('../services/PartnerMaster').types('document_type', q.query.country)));
  sec('post', '/media/uploads', H.mediaCreate); sec('post', '/media/uploads/:id/content', H.mediaContent); sec('post', '/media/uploads/:id/complete', H.mediaComplete);
  sec('post', '/partner/documents', H.docUpload); sec('get', '/partner/documents', ls('document', null, true)); sec('get', '/partner/documents/:id', H.docShow); sec('put', '/partner/documents/:id', H.docReplace); sec('delete', '/partner/documents/:id', H.docDelete);
  sec('put', '/partner/kyc/representative', H.kycRep); sec('post', '/partner/kyc/submit', H.kycSubmit); sec('get', '/partner/review-status', H.reviewStatus); sec('get', '/partner/review-notes', H.reviewNotes); sec('post', '/partner/kyc/resubmit', H.kycResubmit);
  // 6 payouts
  pub('get', '/master/banks', H.master((q) => H.M.banksFor(q.query.country))); pub('get', '/master/mobile-money-providers', H.master((q) => { const l = require('../support/PaymentMode').providersFor(q.query.country); return l ? H.M.mobileMoney.filter((x) => l.includes(x.code)).map((x) => ({ ...x, country: String(q.query.country).toUpperCase() })) : H.M.mobileMoney; })); pub('get', '/master/currencies', H.master(async () => { try { const r = await require('../models').sequelize.query("SELECT code, name FROM currencies WHERE status='Active' ORDER BY is_base DESC, code", { type: 'SELECT' }); return r.length ? r : H.M.currencies; } catch (_) { return H.M.currencies; } }));
  sec('post', '/partner/payout-accounts/bank', H.payoutAdd); sec('post', '/partner/payout-accounts/mobile-money', H.payoutAdd); sec('get', '/partner/payout-accounts', H.payoutList);
  sec('put', '/partner/payout-accounts/:id', H.payoutUpdate); sec('delete', '/partner/payout-accounts/:id', H.payoutDelete); sec('get', '/partner/payout-accounts/:id/verification', H.payoutVerification);
  sec('get', '/partner/payment-preferences', H.payPrefs.get); sec('put', '/partner/payment-preferences', H.payPrefs.put);
  // 7 dashboard
  sec('get', '/partner/dashboard', H.dashboard); sec('get', '/partner/dashboard/readiness', H.readiness); sec('get', '/partner/dashboard/opportunities', H.dOpportunities); sec('get', '/partner/dashboard/active-jobs', H.dActive); sec('get', '/partner/dashboard/fleet', H.dFleet); sec('get', '/partner/dashboard/drivers', H.dDrivers);
  sec('get', '/partner/earnings/summary', H.earningsSummary); sec('get', '/partner/earnings/trend', H.earningsTrend); sec('get', '/partner/performance', H.performance); sec('get', '/partner/jobs', H.jobs); sec('get', '/partner/alerts', H.alerts);
  sec('get', '/partner/events', (req, res) => { // SSE: pushes {type,entity,id,status} the moment Admin acts on this partner
    const bus = require('../services/PartnerAppAdmin').bus; return H.partnerOf(req).then((t) => {
      res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' }); res.flushHeaders && res.flushHeaders(); res.write(': connected\n\n');
      const on = (e) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`); const ch = 'partner:' + t.id; bus.on(ch, on); const hb = setInterval(() => res.write(': ping\n\n'), 25000);
      req.on('close', () => { clearInterval(hb); bus.off(ch, on); });
    });
  });
  sec('get', '/partner/notifications', H.notifications); sec('put', '/partner/notifications/read-all', H.notifReadAll); sec('put', '/partner/notifications/:id/read', H.notifRead);
  sec('post', '/partner/devices', H.deviceAdd); sec('delete', '/partner/devices', H.deviceRemoveByToken); sec('delete', '/partner/devices/:id', H.deviceDelete);
  // 8 fleet
  sec('get', '/partner/fleet/summary', H.fleetSummary); sec('get', '/partner/vehicles', H.vehicles); sec('post', '/partner/vehicles', H.vehicleCreate); sec('get', '/partner/vehicles/:id', H.vehicleShow); sec('put', '/partner/vehicles/:id', H.vehicleUpdate); sec('delete', '/partner/vehicles/:id', H.vehicleDelete);
  pub('get', '/master/vehicle-types', H.master('vehicleTypes'));
  sec('get', '/partner/vehicles/:id/photos', ls('vehicle_photo', 'vehicle'));
  sec('post', '/partner/vehicles/:id/photos', cr({ scope: 'vehicle', kind: 'vehicle_photo', files: true, status: 'uploaded' }));
  sec('post', '/partner/vehicles/:id/documents', cr({ scope: 'vehicle', kind: 'vehicle_document', files: true, need: ['type'], status: 'pending_review', check: (b) => { inList(b, 'type', M.vehicleDocTypes); H.docAlias(b); H.future(b, 'expiry_date'); }, fn: async (req, v, b) => { const approved = await H.supersedePending(req, v.id, b.type, 0); return approved ? { replaces: approved } : {}; } }));
  sec('get', '/partner/vehicles/:id/documents', ls('vehicle_document', 'vehicle')); sec('delete', '/partner/vehicles/:id/documents/:docId', H.vehicleDocDelete); sec('put', '/partner/vehicles/:id/documents/:docId', H.vehicleDocReplace);
  sec('put', '/partner/vehicles/:id/status', H.vehicleStatus);
  sec('post', '/partner/vehicles/:id/availability', cr({ scope: 'vehicle', kind: 'vehicle_availability', need: ['from', 'to', 'available'], status: 'set', check: (b) => { if (Number.isNaN(Date.parse(b.from)) || Number.isNaN(Date.parse(b.to))) throw E('from', 'Provide valid dates.'); if (Date.parse(b.to) < Date.parse(b.from)) throw E('to', 'The end date must be on or after the start date.'); if (typeof b.available !== 'boolean') throw E('available', 'The available field must be true or false.'); } }));
  sec('get', '/partner/vehicles/:id/availability', ls('vehicle_availability', 'vehicle'));
  sec('get', '/partner/vehicles/:id/maintenance', ls('maintenance', 'vehicle')); sec('post', '/partner/vehicles/:id/maintenance', cr({ scope: 'vehicle', kind: 'maintenance', need: ['type', 'date'], num: ['cost', 'odometer'], status: 'recorded', check: (b) => { if (Number.isNaN(Date.parse(b.date))) throw E('date', 'The date is not a valid date.'); } }));
  sec('get', '/partner/vehicles/:id/history', H.vehicleHistory);
  sec('get', '/partner/trailers', H.trailers); sec('post', '/partner/trailers', cr({ kind: 'trailer', need: ['plate', 'type'], status: 'active' })); sec('put', '/partner/trailers/:id', H.trailerUpdate);
  // 9 drivers
  r.use(['/partner/drivers', '/partner/vehicles'], (req, res, next) => { if (req.method !== 'GET') return next(); SA.healDriverStatuses().then(() => next(), () => next()); });
  sec('get', '/partner/drivers/summary', H.driverSummary); sec('get', '/partner/drivers', H.drivers); sec('post', '/partner/drivers', H.driverCreate); sec('get', '/partner/drivers/:id', H.driverShow); sec('get', '/partner/drivers/:id/photo', H.driverPhoto); sec('put', '/partner/drivers/:id', H.driverUpdate); sec('delete', '/partner/drivers/:id', H.driverDelete);
  sec('post', '/partner/drivers/:id/documents', cr({ scope: 'driver', kind: 'driver_document', files: true, need: ['type'], status: 'pending_review', check: (b) => { inList(b, 'type', ['licence', 'id', 'passport', 'medical', 'photo', 'other']); H.docAlias(b); H.future(b, 'expiry_date'); } }));
  sec('get', '/partner/drivers/:id/documents', H.driverDocs); sec('delete', '/partner/drivers/:id/documents/:docId', H.driverDocDelete); sec('put', '/partner/drivers/:id/documents/:docId', H.driverDocReplace);
  sec('put', '/partner/drivers/:id/vehicle', H.driverVehicle); sec('put', '/partner/drivers/:id/status', H.driverStatus);
  sec('put', '/partner/drivers/:id/availability', cr({ scope: 'driver', kind: 'driver_availability', need: ['from', 'to', 'type'], status: 'set', http: 200, check: (b) => { inList(b, 'type', ['available', 'leave', 'rest', 'unavailable']); if (Number.isNaN(Date.parse(b.from)) || Number.isNaN(Date.parse(b.to))) throw E('from', 'Provide valid dates.'); if (Date.parse(b.to) < Date.parse(b.from)) throw E('to', 'The end date must be on or after the start date.'); } }));
  sec('get', '/partner/drivers/:id/availability', ls('driver_availability', 'driver')); sec('get', '/partner/drivers/:id/performance', H.driverPerformance); sec('get', '/partner/drivers/:id/jobs', H.driverJobs);
  // driver applications (Driver Administration intake) - always scoped to the caller's transporter
  const DA = () => require('../services/driver/core');
  sec('post', '/partner/driver-applications', async (req, res) => { const t = await H.partnerOf(req); const b = { ...(req.body || {}), transporter_id: t.id }; try { const a = await DA().appCreate(b, req.files || [], { id: null, name: t.name, role: 'transporter' }, 'Transporter App'); ok(res, { id: a.id, application_no: a.application_no, status: a.status }, 'Driver application submitted for review.', 201); } catch (e) { if (e && e.status) throw new ApiError(e.status === 409 ? 409 : 422, e.message, e.errors ? Object.fromEntries(Object.entries(e.errors).map(([k, v]) => [k, [].concat(v)])) : undefined); throw e; } });
  sec('get', '/partner/driver-applications', async (req, res) => { const t = await H.partnerOf(req); const r = await DA().appList({ ...req.query, transporter_id: t.id }); ok(res, r); });
  sec('get', '/partner/driver-applications/:id', async (req, res) => { const t = await H.partnerOf(req); const a = await DA().appGet(Number(req.params.id), null).catch(() => null); const row = a; if (!row || Number(row.transporter_id) !== Number(t.id)) throw new ApiError(404, 'Application not found.'); ok(res, { id: row.id, application_no: row.application_no, status: row.status, driver_id: row.driver_id || null, review_note: row.review_note || null }); });
  sec('post', '/partner/drivers/:id/invite', H.driverInvite); sec('delete', '/partner/drivers/:id/access', H.driverRevoke);
  // 10 marketplace
  sec('get', '/partner/opportunities/summary', H.oppSummary); sec('get', '/partner/opportunities/recommended', H.recommended); sec('get', '/partner/opportunities/map', H.oppMap); sec('get', '/partner/opportunities', H.opportunities);
  sec('post', '/partner/saved-searches', H.savedSearchCreate); sec('get', '/partner/saved-searches', H.savedSearches); sec('delete', '/partner/saved-searches/:id', H.savedSearchDelete);
  sec('get', '/partner/load-preferences', H.loadPrefs.get); sec('put', '/partner/load-preferences', H.loadPrefs.put); pub('get', '/master/cargo-types', H.master('cargoTypes'));
  // 11 load details & bidding
  sec('get', '/partner/watchlist', H.watchlist);
  sec('get', '/partner/opportunities/:id', H.oppShow); sec('get', '/partner/opportunities/:id/requirements', H.oppRequirements); sec('get', '/partner/opportunities/:id/route', H.oppRoute); sec('get', '/partner/opportunities/:id/documents', H.oppDocuments);
  sec('post', '/partner/opportunities/:id/watch', H.watch); sec('delete', '/partner/opportunities/:id/watch', H.unwatch); sec('get', '/partner/opportunities/:id/eligible-vehicles', H.eligibleVehicles);
  sec('post', '/partner/opportunities/:id/quotes', H.quoteCreate); sec('post', '/partner/opportunities/:id/accept', H.accept); sec('post', '/partner/opportunities/:id/decline', H.decline); sec('post', '/partner/opportunities/:id/clarifications', H.clarification);
  sec('get', '/partner/quotes', H.quotes); sec('get', '/partner/quotes/:id', H.quoteShow); sec('put', '/partner/quotes/:id/revision', H.quoteRevise); sec('post', '/partner/quotes/:id/withdraw', H.quoteWithdraw);
  sec('get', '/partner/quotes/:id/messages', H.quoteMessages); sec('post', '/partner/quotes/:id/messages', H.quoteMessage); sec('post', '/partner/quotes/:id/accept-offer', H.acceptOffer); sec('get', '/partner/quotes/:id/result', H.quoteResult);
  // 12 awarded jobs & dispatch
  sec('get', '/partner/awards', H.awards); sec('get', '/partner/jobs/:id', H.jobShow); sec('post', '/partner/jobs/:id/accept', H.jobAccept); sec('post', '/partner/jobs/:id/reject', H.jobReject);
  sec('get', '/partner/jobs/:id/available-resources', H.availableResources); sec('post', '/partner/jobs/:id/resources', H.resources); sec('put', '/partner/jobs/:id/resources', H.resources);
  sec('get', '/partner/jobs/:id/readiness', H.jobReadiness); sec('get', '/partner/jobs/:id/pre-trip-checklist', H.preTripGet); sec('post', '/partner/jobs/:id/pre-trip-checklist', H.preTripPost);
  sec('post', '/partner/jobs/:id/acknowledge-instructions', cr({ scope: 'job', kind: 'instructions_ack', status: 'acknowledged', from: ['accepted', 'assigned', 'ready'], fn: async (q, job) => { if (await H.P.findOne({ where: H.mine(q, 'instructions_ack', { scope: 'job', ref_id: job.load.id }) })) throw new ApiError(409, 'Already acknowledged.'); return {}; } }));
  sec('get', '/partner/jobs/:id/dispatch', H.dispatchInfo); sec('post', '/partner/jobs/:id/dispatch/request-release', H.requestRelease); sec('get', '/partner/jobs/:id/documents', H.jobDocs);
  // 13 trips
  const GEO = require('../controllers/Api/PartnerGeoController');
  sec('get', '/partner/fleet/positions', GEO.positions); sec('get', '/partner/depots', GEO.depotList); sec('post', '/partner/depots', GEO.depotCreate); sec('get', '/partner/depots/:id', GEO.depotShow); sec('put', '/partner/depots/:id', GEO.depotUpdate); sec('delete', '/partner/depots/:id', GEO.depotDelete); sec('get', '/partner/geofence-events', GEO.events);
  sec('get', '/partner/trips', H.trips); sec('get', '/partner/trips/:id', H.tripShow); sec('post', '/partner/jobs/:id/start-trip', H.startTrip); sec('get', '/partner/trips/:id/live-location', H.liveLocation);
  sec('post', '/partner/jobs/:id/locations', H.ping); sec('post', '/partner/jobs/:id/locations/batch', H.batch); sec('get', '/partner/jobs/:id/checkpoints', H.checkpoints); sec('post', '/partner/jobs/:id/checkpoints', H.checkpointPost);
  const EV = ['departed', 'in_transit', 'out_for_delivery', 'checkpoint', 'rest_stop', 'break_start', 'break_end', 'fuel', 'delay', 'arrived', 'other'];
  sec('post', '/partner/jobs/:id/events', cr({ scope: 'job', kind: 'event', need: ['event_type', 'occurred_at'], status: 'synced', geo: true, check: (b) => { inList(b, 'event_type', EV); if (Number.isNaN(Date.parse(b.occurred_at))) throw E('occurred_at', 'The occurred at is not a valid date.'); }, fn: async (q, job) => { const st = await H.stateOf(q, job.load); if (['awarded', 'rejected', 'delivered'].includes(st)) throw new ApiError(409, `Events are not accepted while the job is "${st}".`, {}, 'INVALID_JOB_STATE');
    /* a 'departed' event at pickup is the same as POST /jobs/:id/depart: it needs the loading details and evidence and moves the job to in_transit */
    if (q.body.event_type === 'departed' && st === 'at_pickup') { if (!(await H.P.findOne({ where: H.mine(q, 'loading_details', { scope: 'job', ref_id: job.load.id }) }))) throw E('loading_details', 'Capture the loading details (quantity and seal) first.'); if (!(await H.P.findOne({ where: H.mine(q, 'loading_evidence', { scope: 'job', ref_id: job.load.id }) }))) throw E('loading_evidence', 'Upload loading evidence first.'); await H.step(q, job, ['at_pickup'], 'in_transit', { via: 'departed_event' }); }
    return {}; } }));
  sec('get', '/partner/jobs/:id/timeline', H.timeline); sec('get', '/partner/trips/:id/eta', H.eta);
  sec('post', '/partner/jobs/:id/delays', cr({ scope: 'job', kind: 'delay', need: ['reason', 'minutes'], num: ['minutes'], status: 'reported', notify: 'Delay reported', check: (b) => { if (!M.delayReasons.some((x) => x.code === b.reason)) throw E('reason', 'Unknown delay reason.'); if (Number(b.minutes) < 1) throw E('minutes', 'The minutes must be at least 1.'); } }));
  pub('get', '/master/delay-reasons', H.master('delayReasons')); sec('post', '/partner/trips/:id/share-location', H.shareLocation); sec('get', '/partner/trips/:id/driver-contact', H.driverContact); sec('get', '/partner/jobs/:id/requests', ls('ops_request', 'job'));
  // 14 delivery, POD, incidents
  sec('get', '/partner/jobs/:id/pickup', H.pickupInfo);
  sec('post', '/partner/jobs/:id/arrive-pickup', cr({ scope: 'job', kind: 'arrive_pickup', status: 'arrived', geo: true, from: ['trip_started'], to: 'at_pickup' }));
  sec('post', '/partner/jobs/:id/pickup', cr({ scope: 'job', kind: 'pickup', status: 'confirmed', from: ['at_pickup'], to: undefined, files: 'optional' }));
  sec('put', '/partner/jobs/:id/pickup-time', H.pickupTime);
  sec('post', '/partner/jobs/:id/loading-evidence', cr({ scope: 'job', kind: 'loading_evidence', files: true, status: 'uploaded', fn: async (q, job) => { if (!['at_pickup', 'loaded'].includes(await H.stateOf(q, job.load))) throw new ApiError(409, 'Loading evidence can only be uploaded at pickup.', {}, 'INVALID_JOB_STATE'); return {}; } }));
  sec('post', '/partner/jobs/:id/loading-details', cr({ scope: 'job', kind: 'loading_details', need: ['package_count', 'seal_number'], num: ['package_count'], status: 'recorded', check: (b) => { if (!Number.isInteger(Number(b.package_count)) || Number(b.package_count) < 1) throw E('package_count', 'The package count must be a whole number of at least 1.'); }, fn: async (q, job) => { if (!(await H.P.findOne({ where: H.mine(q, 'pickup', { scope: 'job', ref_id: job.load.id }) }))) throw new ApiError(409, 'Confirm the pickup first.'); return {}; } }));
  sec('post', '/partner/jobs/:id/depart', cr({ scope: 'job', kind: 'depart', status: 'departed', geo: true, from: ['at_pickup'], to: 'in_transit', fn: async (q, job) => { if (!(await H.P.findOne({ where: H.mine(q, 'loading_details', { scope: 'job', ref_id: job.load.id }) }))) throw E('loading_details', 'Capture the loading details (quantity and seal) first.'); if (!(await H.P.findOne({ where: H.mine(q, 'loading_evidence', { scope: 'job', ref_id: job.load.id }) }))) throw E('loading_evidence', 'Upload loading evidence first.'); return {}; } }));
  sec('get', '/partner/jobs/:id/delivery', H.deliveryInfo);
  sec('post', '/partner/jobs/:id/arrive-delivery', cr({ scope: 'job', kind: 'arrive_delivery', status: 'arrived', geo: true, from: ['in_transit'], to: 'at_delivery', fn: async (q, job) => { await H.atDeliveryGate(job); return {}; } }));
  sec('post', '/partner/jobs/:id/delivery-evidence', cr({ scope: 'job', kind: 'delivery_evidence', files: true, status: 'uploaded', fn: async (q, job) => { if ((await H.stateOf(q, job.load)) !== 'at_delivery') throw new ApiError(409, 'Confirm delivery arrival first.', {}, 'INVALID_JOB_STATE'); return {}; } }));
  sec('post', '/partner/jobs/:id/pod', H.podPost); sec('get', '/partner/jobs/:id/pod', H.podGet);
  sec('post', '/partner/jobs/:id/delivery-exception', cr({ scope: 'job', kind: 'delivery_exception', need: ['type', 'description'], status: 'reported', files: 'optional', notify: 'Delivery exception', check: (b) => inList(b, 'type', ['partial', 'refused', 'damaged', 'receiver_absent']), fn: async (q, job) => { if ((await H.stateOf(q, job.load)) !== 'at_delivery') throw new ApiError(409, 'Confirm delivery arrival first.', {}, 'INVALID_JOB_STATE'); return {}; } }));
  sec('post', '/partner/jobs/:id/deliver', H.deliver); sec('get', '/partner/jobs/:id/completion', H.completion); sec('get', '/partner/jobs/:id/report', H.jobReport);
  sec('post', '/partner/jobs/:id/exceptions', cr({ scope: 'job', kind: 'exception', need: ['category', 'description'], status: 'reported', files: 'optional', notify: 'Incident reported', geo: true, check: (b) => { if (!M.incidentCategories.some((c) => c.code === b.category)) throw E('category', 'Unknown incident category.'); if (b.severity) inList(b, 'severity', M.incidentSeverities); } }));
  pub('get', '/master/incident-categories', async (q, s) => ok(s, { categories: M.incidentCategories, severities: M.incidentSeverities }));
  sec('post', '/partner/exceptions/:id/evidence', H.exceptionEvidence); sec('post', '/partner/jobs/:id/breakdown', H.breakdown); sec('get', '/partner/exceptions', H.exceptions); sec('get', '/partner/exceptions/:id', H.exceptionShow);
  sec('get', '/partner/emergency-contacts', async (q, s) => { await H.partnerOf(q); ok(s, await require('../services/EmergencyContacts').emergency(q.partner && q.partner.country)); });
  // 15 earnings & settlements
  sec('get', '/partner/earnings', H.earningsSummary); sec('get', '/partner/earnings/jobs', H.earningsJobs); sec('get', '/partner/earnings/report', H.earningsReport);
  sec('get', '/partner/earnings/jobs/:id', H.earningsJob); sec('get', '/partner/earnings/jobs/:id/deductions', H.deductions);
  sec('get', '/partner/commission-policy', async (q, s) => { await H.partnerOf(q); ok(s, M.commissionPolicy); });
  sec('get', '/partner/settlements/balance', H.balanceGet); sec('post', '/partner/settlements/requests', H.settlementRequest); sec('get', '/partner/settlements', H.settlements);
  sec('get', '/partner/settlements/:id', H.settlementShow); sec('post', '/partner/settlements/:id/disputes', H.dispute); sec('get', '/partner/settlements/:id/remittance', H.remittance);
  sec('get', '/partner/transactions/export', H.transactionsExport); sec('get', '/partner/transactions', H.transactions);
  sec('post', '/partner/invoices', H.invoiceCreate); sec('get', '/partner/invoices', H.invoices); sec('get', '/partner/invoices/:id', H.invoiceShow);
  // 16 reports, support, settings
  sec('get', '/partner/reports/summary', H.reportSummary); sec('get', '/partner/reports/trips', H.report('rTrips')); sec('get', '/partner/reports/vehicle-utilisation', H.report('rUtil')); sec('get', '/partner/reports/driver-performance', H.report('rDrivers')); sec('get', '/partner/reports/earnings', H.report('rEarn')); sec('get', '/partner/reports/download', H.reportDownload);
  sec('get', '/partner/performance/jobs', H.perfJobs);
  sec('get', '/partner/support-tickets', H.tickets); sec('post', '/partner/support-tickets', H.ticketCreate); sec('get', '/partner/support-tickets/:id', H.ticketShow); sec('post', '/partner/support-tickets/:id/replies', H.ticketReply); sec('post', '/partner/support-tickets/:id/attachments', H.ticketAttach); sec('get', '/partner/support/files/:id', H.ticketFile);
  pub('get', '/master/ticket-categories', H.master('ticketCategories')); sec('get', '/partner/support/contact', async (q, s) => { await H.partnerOf(q); ok(s, await require('../services/CrossBorderApp').supportContact()); });
  sec('get', '/partner/conversations', H.conversations); sec('get', '/partner/conversations/:id/messages', H.messages); sec('post', '/partner/conversations/:id/messages', H.send);
  sec('get', '/partner/announcements', async (q, s) => { await H.partnerOf(q); ok(s, M.announcements); }); sec('get', '/partner/knowledge-base', async (q, s) => { await H.partnerOf(q); const t = String(q.query.q || '').toLowerCase(); ok(s, M.knowledgeBase.filter((k) => !t || `${k.title} ${k.body}`.toLowerCase().includes(t))); });
  sec('get', '/partner/document-centre', H.docCentre);
  sec('get', '/partner/notification-preferences', H.notifPrefs.get); sec('put', '/partner/notification-preferences', H.notifPrefs.put); sec('get', '/partner/preferences', H.prefs.get); sec('put', '/partner/preferences', H.prefs.put);
  sec('get', '/partner/team', H.team); sec('post', '/partner/team/invitations', H.teamInvite); sec('put', '/partner/team/:id/role', H.teamRole); sec('put', '/partner/team/:id', H.teamUpdate); sec('delete', '/partner/team/:id', H.teamRemove);
  sec('get', '/partner/roles', async (q, s) => { await H.partnerOf(q); ok(s, M.roles); });
  sec('put', '/partner/privacy', H.privacy.put); sec('get', '/partner/privacy', H.privacy.get); sec('post', '/partner/account/deactivate', H.deactivate); sec('post', '/partner/sync', H.sync); sec('get', '/partner/audit-logs', H.auditLogs);
  r.get('/partner/files/:token', wrap(H.download));
  return r;
};
