'use strict';
/** Driver app routes: mounted at /api/v1/driver. 247 endpoints from docs/DRIVER_APP_API_ENDPOINTS.md. Handlers live in DriverAppController. */
const express = require('express');
const H = require('../controllers/Api/DriverAppController');
const C = require('../controllers/Api/MobileAuthController');
const AC = require('../controllers/Api/CustomerAccountController');
const { ApiError, ok } = require('../utils/apiResponse');
const { Op } = require('sequelize');
const { DriverRecord: R } = require('../models');

const M = H.M;
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const J = (v) => { if (v == null) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return {}; } };
const E = (f, m) => new ApiError(422, 'The given data was invalid.', { [f]: [m] });
const cr = H.create;
/** Arrival must be near the pickup point: refused beyond the 'arrival_radius_km' setting (default 1 km, 0 = off). Skipped when the booking has no pickup coordinates. */
async function nearPickup(b, a) {
  const SA = require('../services/SmartAlert'); const rad = (await SA.settings()).arrival_radius_km; if (!(rad > 0)) return;
  const m = require('../models'); const sh = await m.Shipment.findByPk(a.shipment_id); if (!sh || !sh.booking_id) return;
  const [p] = await m.sequelize.query("SELECT latitude, longitude FROM booking_addresses WHERE booking_id = :b AND type = 'Pickup'", { replacements: { b: sh.booking_id }, type: 'SELECT' }); if (!p || p.latitude == null || p.longitude == null) return;
  const km = SA.distanceKm(Number(b.lat), Number(b.lng), Number(p.latitude), Number(p.longitude)); if (Number.isFinite(km) && km > rad) throw new ApiError(409, `You are ${km.toFixed(1)} km from the pickup point. Move within ${rad} km to confirm arrival.`, { distance_km: Math.round(km * 10) / 10, radius_km: rad }, 'TOO_FAR_FROM_PICKUP');
}

module.exports = (authApi, limit) => {
  const r = express.Router();
  const pub = (m, p, ...h) => r[m](p, ...h.map(wrap));
  const sec = (m, p, ...h) => r[m](p, authApi, ...h.map(wrap));
  const lim = (m, p, h) => r[m](p, limit, wrap(h));

  // Whatever the driver saves in the app (profile, photo, licence, documents) is copied into the admin driver record once the request succeeds.
  r.use((q, s, next) => {
    if (['PUT', 'POST'].includes(q.method) && /^\/(profile|licence|documents|verification|auth\/activate\/confirm)/.test(q.path)) {
      s.on('finish', () => { if (s.statusCode < 300 && q.driver && q.driver.id) require('../services/driver/AppSync').syncDriver(q.driver.id).catch(() => {}); });
    }
    next();
  });
  // "How do you drive with ASHIA?" step: stored on the profile and shown to admin with the employment type it maps to.
  sec('put', '/profile/driver-type', async (q, s) => {
    await H.driverOf(q); const A = require('../services/driver/AppSync'); const code = String((q.body || {}).driver_type || (q.body || {}).type || '').toLowerCase().replace(/[\s-]+/g, '_');
    if (!A.DRIVER_TYPES[code]) throw E('driver_type', `The driver type must be one of: ${Object.keys(A.DRIVER_TYPES).join(', ')}.`);
    const me = await H.driverOf(q);
    if (me.driver_type_locked && me.driver_type && me.driver_type !== code) throw new ApiError(409, `Your transporter set your driver type to ${me.driver_type}; it cannot be changed here.`, {}, 'DRIVER_TYPE_LOCKED');
    if (!me.driver_type_locked) await me.update({ driver_type: code });
    await H.kv(q, 'profile', { driver_type: code }); ok(s, { driver_type: code, locked: !!me.driver_type_locked, ...A.DRIVER_TYPES[code], note: 'Admin confirms the employment record; Partner and Co-driver need a transporter.' }, 'Saved.');
  });
  sec('get', '/profile/driver-type', async (q, s) => { await H.driverOf(q); const A = require('../services/driver/AppSync'); const me = await H.driverOf(q); ok(s, { driver_type: (me.driver_type_locked && me.driver_type) || (await H.kv(q, 'profile')).driver_type || null, locked: !!me.driver_type_locked, options: Object.entries(A.DRIVER_TYPES).map(([code, v]) => ({ code, label: v.label })) }); });
  // Base path: /api/v1/driver/ (no 404 when hit directly)
  r.all('/', (q, s) => ok(s, { name: 'ASHIA Driver App API', version: 'v1', endpoints: 247, acknowledge: 'POST /api/v1/driver/app/legal/acknowledge' }));
  // 1 Splash & onboarding
  pub('get', '/app/config', H.appConfig);
  pub('get', '/app/onboarding-slides', async (q, s) => ok(s, M.onboardingSlides));
  pub('get', '/app/legal/:type', H.legal);
  // Onboarding runs before login, so no token is required; with a valid driver token the acknowledgement is also stored.
  pub('post', '/app/legal/acknowledge', H.acknowledgePolicies);
  pub('get', '/app/version', H.appVersion);
  // 2 Language & country (public masters + preferences)
  pub('get', '/master/languages', H.master('languages'));
  pub('get', '/master/countries', C.countries);
  sec('put', '/driver/preferences/language', async (q, s) => { await H.driverOf(q); const l = (q.body || {}).language; if (!M.languages.some((x) => x.code === l)) throw E('language', `The language must be one of: ${M.languages.map((x) => x.code).join(', ')}.`); ok(s, await H.kv(q, 'settings', { language: l }), 'Language updated.'); });
  sec('put', '/driver/preferences/country', async (q, s) => { await H.driverOf(q); const c = String((q.body || {}).country || '').toUpperCase(); if (!/^[A-Z]{2}$/.test(c)) throw E('country', 'Provide a 2-letter country code.'); ok(s, await H.kv(q, 'settings', { country: c }), 'Country updated.'); });
  // 3 Auth
  lim('post', '/auth/login', H.login);
  lim('post', '/auth/firebase/login', require('../controllers/Api/FirebaseAuthController').driver);
  lim('post', '/auth/2fa/verify', AC.verify2fa);
  lim('post', '/auth/activate/verify-details', H.activateVerify);
  lim('post', '/auth/otp/send', C.otpSend); lim('post', '/auth/otp/resend', C.otpResend); lim('post', '/auth/otp/verify', C.otpVerify);
  r.post('/auth/activate/set-credentials', authApi, wrap(H.setCredentials)); r.post('/auth/activate/confirm', authApi, wrap(H.activateConfirm));
  r.post('/auth/phone/change', limit, authApi, wrap(H.phoneChange));   // signed in for both ways (Firebase proof or SMS code)
  lim('post', '/auth/password/forgot', C.forgotPassword); lim('post', '/auth/pin/forgot', H.pinForgot); lim('post', '/auth/password/reset', H.passwordReset); lim('post', '/auth/pin/reset', H.passwordReset);
  lim('post', '/auth/pin/login', H.pinLogin); sec('post', '/auth/biometric/enable', H.biometricEnable); lim('post', '/auth/biometric/login', H.biometricLogin);
  r.post('/auth/refresh', wrap(C.refresh)); sec('post', '/auth/logout', C.logout); sec('get', '/auth/session-status', H.sessionStatus);
  sec('post', '/devices/register', H.deviceRegister); sec('get', '/devices', H.devices); sec('put', '/devices/fcm-token', H.fcmToken); sec('delete', '/devices/:deviceId', H.deviceRevoke);
  // 4 Identity verification
  sec('get', '/verification/status', async (q, s) => { await H.driverOf(q); const g = async (k) => (await R.findAll({ where: { driver_id: q.driver.id, kind: k } })); const docs = (await g('verification_document')); const self = (await g('verification_selfie')); const sub = (await g('verification_submission')).pop(); ok(s, { status: sub ? sub.status : 'not_submitted', documents: docs.length, selfie: self.length > 0, rejection_reason: sub ? J(sub.data).rejection_reason || null : null }); });
  sec('post', '/verification/documents', async (q, s) => { await H.driverOf(q); const b = q.body || {}; if (!['national_id', 'passport'].includes(b.type)) throw E('type', 'The type must be national_id or passport.'); const f = H.files(q); const x = await H.add(q, 'verification_document', { type: b.type, number: b.number || null, files: f }, { status: 'pending_review' }); ok(s, H.out(x), 'Uploaded.', 201); });
  sec('post', '/verification/selfie', async (q, s) => { await H.driverOf(q); const f = H.files(q, { allowed: ['png', 'jpg', 'webp'], field: 'selfie' }); const x = await H.add(q, 'verification_selfie', { files: f }, { status: 'pending_review' }); ok(s, H.out(x), 'Selfie uploaded.', 201); });
  sec('post', '/verification/submit', async (q, s) => { await H.driverOf(q); const d = await R.count({ where: { driver_id: q.driver.id, kind: 'verification_document' } }); const f = await R.count({ where: { driver_id: q.driver.id, kind: 'verification_selfie' } }); if (!d || !f) throw new ApiError(422, 'The given data was invalid.', { documents: d ? undefined : ['Upload an identity document first.'], selfie: f ? undefined : ['Upload a selfie first.'] }); const x = await H.add(q, 'verification_submission', {}, { status: 'pending_review' }); ok(s, H.out(x), 'Submitted for verification.', 201); });
  // 5 Profile
  sec('get', '/profile', H.profile);
  sec('put', '/profile/personal', H.profilePart('personal', ['name', 'date_of_birth', 'gender', 'blood_group', 'national_id'], []));
  sec('put', '/profile/contact', H.profilePart('contact', [], []));
  sec('put', '/profile/emergency-contact', H.profilePart('emergency_contact', ['name', 'phone', 'relationship'], ['name', 'phone', 'relationship']));
  sec('put', '/profile/address', H.profilePart('address', ['street', 'city', 'region', 'country', 'nationality'], ['city']));
  sec('post', '/profile/photo', H.photo); sec('get', '/profile/photo', H.photoGet); sec('post', '/profile/change-requests', H.changeRequestCreate); sec('get', '/profile/change-requests', H.lister('change_request', 'd'));
  pub('get', '/master/blood-groups', H.master('bloodGroups')); pub('get', '/master/nationalities', H.master('nationalities')); pub('get', '/master/relationships', H.master('relationships'));
  // 6 Licence & compliance
  sec('get', '/licence', async (q, s) => { await H.driverOf(q); ok(s, await H.licenceKv(q)); }); sec('put', '/licence', H.licenceSave);
  pub('get', '/master/licence-categories', H.master('licenceCategories')); pub('get', '/master/vehicle-types', H.master('vehicleTypes'));
  sec('put', '/licence/categories', H.licenceCategories); sec('post', '/licence/documents', H.licenceDocs);
  sec('post', '/documents', H.docUpload); sec('get', '/documents', H.documentsAll); sec('get', '/documents/:id', H.docShow); sec('delete', '/documents/:id', H.docDelete); sec('post', '/documents/:id/renew', H.docRenew);
  sec('get', '/medical-certificates', H.certificates); sec('post', '/medical-certificates', H.certUpload);
  sec('get', '/training-records', async (q, s) => { await H.driverOf(q); ok(s, (await R.findAll({ where: { driver_id: q.driver.id, kind: 'document' }, order: [['id', 'DESC']] })).filter((x) => ['training', 'defensive_driving'].includes(J(x.data).type)).map(H.out)); });
  sec('get', '/permits', H.permits); sec('get', '/compliance/status', H.compliance); sec('get', '/compliance/expiry-alerts', H.expiryAlerts); sec('put', '/compliance/reminder-preferences', H.reminderPrefs);
  // 7 Vehicle
  sec('get', '/vehicle', H.vehicle); sec('get', '/vehicles/:id', H.vehicleShow); sec('get', '/vehicles/:id/documents', H.vehicleDocs); sec('get', '/vehicles/:id/insurance', H.vehicleInsurance); sec('post', '/vehicles/:id/documents', H.vehicleDocUpload);
  sec('get', '/vehicle/assignment-confirmation', H.vehicleConfirmation); sec('post', '/assignments/:id/vehicle/confirm', H.vehicleConfirm); sec('post', '/assignments/:id/vehicle/mismatch', H.vehicleMismatch);
  // 8 Dashboard, availability, notifications
  sec('get', '/dashboard', H.dashboard); sec('get', '/dashboard/briefing', H.briefing);
  sec('get', '/availability', async (q, s) => { await H.driverOf(q); ok(s, { online: false, auto_accept: false, ...(await H.kv(q, 'availability')) }); });
  sec('put', '/availability/status', H.availabilitySet); sec('put', '/availability/auto-accept', H.autoAccept);
  sec('post', '/availability/requests', cr({ kind: 'availability_request', scope: 'd', need: ['type', 'start_date', 'end_date'], status: 'pending', check: (b) => { if (!['leave', 'rest', 'unavailable'].includes(b.type)) throw E('type', 'The type must be leave, rest or unavailable.'); if (Number.isNaN(Date.parse(b.start_date)) || Number.isNaN(Date.parse(b.end_date))) throw E('start_date', 'Provide valid dates.'); if (Date.parse(b.end_date) < Date.parse(b.start_date)) throw E('end_date', 'The end date must be on or after the start date.'); } }));
  sec('get', '/availability/requests', H.lister('availability_request', 'd')); sec('get', '/schedule', H.schedule); sec('get', '/duty-summary', H.duty);
  sec('get', '/notifications', H.notifications); sec('get', '/notifications/unread-count', H.unread); sec('post', '/notifications/read-all', H.readAll); sec('get', '/notifications/preferences', H.notifPrefs.get); sec('put', '/notifications/preferences', H.notifPrefs.put); sec('post', '/notifications/:id/read', H.markRead);
  // 9 Assignments
  sec('get', '/assignments', H.assignments); sec('get', '/assignments/new', H.assignmentNew); sec('get', '/assignments/:id', H.assignment);
  sec('get', '/assignments/:id/cargo', H.cargo); sec('get', '/assignments/:id/locations', H.locations); sec('get', '/assignments/:id/route', H.route); sec('get', '/assignments/:id/instructions', H.instructions);
  sec('get', '/assignments/:id/documents', H.jobDocs); sec('get', '/assignments/:id/documents/:docId/download', H.jobDocDownload);
  // Trips arrive already assigned: milestones drive the booking status (PICKED_UP, IN_TRANSIT, DELIVERED); no customer price/quotation/payout is ever returned.
  sec('post', '/assignments/:id/milestones', async (q, s2) => { const a = await H.asg(q); const sh = await require('../models').Shipment.findByPk(a.shipment_id); ok(s2, { assignment_id: a.id, ...(await require('../services/SmartAlert').driverMilestone(q.driver.id, sh && sh.booking_id, q.body || {})) }); });
  // 163: extra costs raised on a trip (toll, waiting, parking, other) with an optional photo and note. They change nothing until Admin approves them. The driver never sees the customer price.
  sec('post', '/assignments/:id/extra-charges', async (q, s2) => {
    const a = await H.asg(q); const b = q.body || {}; const type = String(b.type || '').toLowerCase().replace(/[\s-]+/g, '_');
    if (!['toll', 'waiting_time', 'parking', 'other'].includes(type)) throw E('type', 'The type must be one of: toll, waiting_time, parking, other.');
    const amount = Math.round(Number(b.amount) * 100) / 100; if (!(amount > 0)) throw E('amount', 'The amount must be greater than zero.');
    if (type === 'other' && !String(b.note || '').trim()) throw E('note', 'Add a note that explains the charge.');
    const fl = H.files(q, { optional: true, allowed: ['png', 'jpg', 'webp', 'pdf'], field: 'photo' });
    const sh = await require('../models').Shipment.findByPk(a.shipment_id);
    const x = await H.add(q, 'extra_charge', { type, amount, note: b.note ? String(b.note).slice(0, 500) : null, waiting_minutes: b.waiting_minutes == null ? null : Number(b.waiting_minutes), booking_id: sh ? sh.booking_id : null, currency: b.currency || null, files: fl }, { a, status: 'pending' });
    try { await require('../services/SmartAlert').notifyAdminsExtraCharge(sh && sh.booking_id, type, amount); } catch (e) { /* best effort */ }
    ok(s2, H.out(x), 'Extra charge sent for approval.', 201);
  });
  sec('get', '/assignments/:id/extra-charges', async (q, s2) => { const a = await H.asg(q); const rows = await R.findAll({ where: { dispatch_id: a.id, kind: 'extra_charge' }, order: [['id', 'DESC']] }); ok(s2, rows.map(H.out)); });
  sec('post', '/assignments/:id/accept', H.accept); sec('post', '/assignments/:id/reject', H.reject); pub('get', '/master/rejection-reasons', H.master('rejectionReasons'));
  sec('post', '/assignments/:id/acknowledge', cr({ kind: 'assignment_ack', scope: 'a', once: true, idempotent: true, status: 'acknowledged' }));
  sec('post', '/assignments/:id/acknowledge-instructions', cr({ kind: 'instructions_ack', scope: 'a', once: true, idempotent: true, status: 'acknowledged' }));
  sec('get', '/assignments/:id/readiness', H.readiness);
  sec('post', '/assignments/:id/readiness-acknowledgement', cr({ kind: 'readiness_ack', scope: 'a', once: true, idempotent: true, status: 'acknowledged', from: ['accepted', 'inspected'], to: undefined, fn: async (q, a) => { await H.submitRelease(a); return {}; }, onRepeat: async (q, a) => { await H.submitRelease(a); }, check: async (b, q, a) => { if (!(await H.inspectionDone(a, !!(await R.findOne({ where: { dispatch_id: a.id, kind: 'inspection', status: { [Op.in]: ['submitted', 'approved'] } } }))))) throw new ApiError(409, 'Complete and submit the pre-trip inspection before requesting dispatch release.', { blockers: ['inspection_submitted'] }, 'READINESS_BLOCKED'); } }));
  sec('get', '/assignments/:id/dispatch-status', H.dispatchStatus); sec('get', '/assignments/:id/crew', H.crew);
  sec('post', '/assignments/:id/crew/confirm', cr({ kind: 'crew', scope: 'a', status: 'confirmed', check: (b) => { if (b.co_driver !== undefined && b.co_driver !== null && typeof b.co_driver !== 'object') throw E('co_driver', 'The co-driver must be an object with name and phone.'); } }));
  sec('post', '/assignments/:id/issues', cr({ kind: 'assignment_issue', scope: 'a', need: ['type', 'description'], status: 'open', notify: 'Issue reported' }));
  sec('get', '/assignments/:id/timeline', H.timeline);
  // 10 Pre-trip inspection
  const insp = async (q) => { await H.driverOf(q); const x = await R.findOne({ where: { id: parseInt(q.params.inspId, 10) || 0, driver_id: q.driver.id, kind: 'inspection' } }); if (!x) throw new ApiError(404, 'Inspection not found.'); return x; };
  const draft = async (q) => { const x = await insp(q); if (x.status !== 'draft') throw new ApiError(409, 'The inspection has already been submitted.'); return x; };
  const patch = (x, d) => x.update({ data: { ...J(x.data), ...d } });
  sec('get', '/assignments/:id/inspection-template', async (q, s) => { await H.asg(q); ok(s, M.inspectionTemplate); });
  sec('post', '/assignments/:id/inspections', async (q, s) => { const a = await H.asg(q); const st = await H.stateOf(a); if (!['accepted', 'inspected'].includes(st)) throw new ApiError(409, `Inspection is not allowed while the trip is "${st}".`, {}, 'INVALID_TRIP_STATE'); const ex = await R.findOne({ where: { dispatch_id: a.id, kind: 'inspection', status: 'draft' } }); if (ex) return ok(s, H.out(ex), 'Draft resumed.'); const done = await R.findOne({ where: { dispatch_id: a.id, kind: 'inspection', status: { [Op.in]: ['submitted', 'approved'] } }, order: [['id', 'DESC']] }); if (done) return ok(s, { ...H.out(done), trip_state: st }, 'Inspection already submitted.'); ok(s, H.out(await H.add(q, 'inspection', { checklist: [], defects: [], photos: [] }, { a, status: 'draft' })), 'Inspection started.', 201); });
  sec('put', '/inspections/:inspId/checklist', async (q, s) => { const x = await draft(q); const it = (q.body || {}).items; if (!Array.isArray(it) || !it.length) throw E('items', 'Provide the checklist items.'); for (const i of it) { if (!i.item) throw E('items', 'Every item needs a name.'); if (!M.inspectionTemplate.results.includes(i.result)) throw E('items', 'Each result must be pass, fail or na.'); if (i.result === 'fail' && !i.comment) throw E('items', `A comment is required for failed item "${i.item}".`); } await patch(x, { checklist: it }); ok(s, H.out(x), 'Checklist saved.'); });
  sec('put', '/inspections/:inspId/fuel-odometer', async (q, s) => { const x = await draft(q); const b = q.body || {}; for (const f of ['odometer', 'fuel_level']) { if (b[f] === undefined) throw E(f, `The ${f.replace('_', ' ')} field is required.`); if (!Number.isFinite(Number(b[f])) || Number(b[f]) < 0) throw E(f, `The ${f.replace('_', ' ')} must be a positive number.`); } if (Number(b.fuel_level) > 100) throw E('fuel_level', 'The fuel level is a percentage (0-100).'); await patch(x, { odometer: Number(b.odometer), fuel_level: Number(b.fuel_level), fuel_added: Number(b.fuel_added || 0) }); ok(s, H.out(x), 'Saved.'); });
  sec('post', '/inspections/:inspId/fuel-receipt', async (q, s) => { const x = await draft(q); const f = H.files(q, { field: 'receipt' }); await patch(x, { fuel_receipt: f }); ok(s, H.out(x), 'Receipt uploaded.'); });
  sec('post', '/inspections/:inspId/photos', async (q, s) => { const x = await draft(q); const f = H.files(q, { allowed: ['png', 'jpg', 'webp'] }); await patch(x, { photos: [...(J(x.data).photos || []), ...f] }); ok(s, H.out(x), 'Photos uploaded.'); });
  sec('post', '/inspections/:inspId/defects', async (q, s) => { const x = await draft(q); const b = q.body || {}; if (!b.description) throw E('description', 'The description field is required.'); if (!['minor', 'major', 'critical'].includes(b.severity)) throw E('severity', 'The severity must be minor, major or critical.'); await patch(x, { defects: [...(J(x.data).defects || []), { description: b.description, severity: b.severity, comment: b.comment || null }] }); ok(s, H.out(x), 'Defect reported.', 201); });
  sec('post', '/inspections/:inspId/submit', async (q, s) => { const x0 = await insp(q); if (x0.status !== 'draft') return ok(s, H.out(x0), 'Inspection already submitted.'); const x = await draft(q); const d = J(x.data); if ((q.body || {}).declaration !== true) throw E('declaration', 'You must accept the declaration.'); if (!(d.checklist || []).length) throw E('checklist', 'Complete the checklist first.'); if (d.odometer === undefined) throw E('odometer', 'Record the fuel level and odometer first.'); const a = await R.sequelize.models.Dispatch.findByPk(x.dispatch_id); const crit = (d.defects || []).some((y) => y.severity === 'critical') || (d.checklist || []).some((y) => y.result === 'fail' && /brake/i.test(y.item)); await x.update({ status: crit ? 'under_review' : 'submitted' }); if (!crit && (await H.stateOf(a)) === 'accepted') await H.add(q, 'state', {}, { a, status: 'inspected' }); ok(s, { ...H.out(x), trip_state: crit ? 'accepted' : 'inspected', blocked: crit }, crit ? 'Inspection submitted for review. A critical defect blocks departure.' : 'Inspection submitted.'); });
  sec('get', '/inspections', H.lister('inspection', 'd')); sec('get', '/inspections/:inspId', async (q, s) => ok(s, H.out(await insp(q))));
  // 11 Pickup & loading
  sec('get', '/assignments/:id/pickup', async (q, s) => { const a = await H.asg(q); const sh = await require('../models').Shipment.findByPk(a.shipment_id); { const st = await H.stateOf(a); ok(s, { trip_reference: sh && sh.number, shipment_number: sh && sh.number, address: sh && sh.origin, pickup_location: (await H.places(a, sh)).pickup, instructions: M.defaultInstructions, trip_state: st, trip_state_label: H.stateLabel(st) }); } });
  sec('post', '/assignments/:id/navigation/start', cr({ kind: 'navigation_log', scope: 'a', status: 'started', geo: true, from: ['accepted', 'inspected'], to: undefined }));
  sec('post', '/assignments/:id/arrival', cr({ kind: 'arrival', scope: 'a', status: 'confirmed', geo: true, from: ['accepted', 'inspected'], to: 'at_pickup', repeat: false, repeatSafe: true, check: async (b, q, a) => { await nearPickup(b, a); const rel = await H.releaseOf(a); if (['pending', 'changes_requested'].includes(rel.release_status)) throw new ApiError(409, 'Dispatch is not released yet. Operations has to approve the release before you start the trip.', { release_status: rel.release_status }, 'DISPATCH_NOT_RELEASED'); } }));
  sec('post', '/assignments/:id/arrival/photos', cr({ kind: 'arrival_photo', scope: 'a', files: true, status: 'uploaded' }));
  sec('get', '/assignments/:id/loading-summary', async (q, s2) => {   // everything captured during loading, in one call
    const a = await H.asg(q); const sh = await require('../models').Shipment.findByPk(a.shipment_id); const last = async (kind) => R.findOne({ where: { dispatch_id: a.id, kind }, order: [['id', 'DESC']] }); const cnt = (kind) => R.count({ where: { dispatch_id: a.id, kind } });
    const cv = await last('cargo_verification'); const seal = await last('seal'); const st = await H.stateOf(a);
    const veh = a.vehicle_id ? await require('../models').Vehicle.findByPk(a.vehicle_id) : null; ok(s2, { vehicle_id: a.vehicle_id || null, vehicle: veh ? veh.plate : null, vehicle_plate: veh ? veh.plate : null, vehicle_type: veh ? veh.type : null, trip_reference: sh && sh.number, shipment_number: sh && sh.number, trip_state: st, trip_state_label: H.stateLabel(st), package_count: cv ? (J(cv.data).package_count ?? null) : null, cargo_verified: !!cv, seal_number: seal ? J(seal.data).seal_number || null : null, photos: await cnt('loading_photo'), documents: await cnt('loading_document'), open_discrepancies: await R.count({ where: { dispatch_id: a.id, kind: 'cargo_discrepancy', status: 'open' } }), photos_status: (await cnt('loading_photo')) ? 'uploaded' : 'not_uploaded', documents_status: (await cnt('loading_document')) ? 'uploaded' : 'not_uploaded', loading_started: !!(await last('loading_start')), loading_complete: !!(await last('loading_complete')) });
  });
  sec('post', '/assignments/:id/loading/start', cr({ kind: 'loading_start', scope: 'a', status: 'started', from: ['at_pickup'], to: 'loading', repeatSafe: true }));
  sec('get', '/assignments/:id/loading/checklist', async (q, s) => { const a = await H.asg(q); const d = await R.findOne({ where: { dispatch_id: a.id, kind: 'cargo_verification' } }); ok(s, { items: M.loadingChecklist.map((i) => ({ item: i, done: !!d && (J(d.data).checklist || []).includes(i) })) }); });
  sec('post', '/assignments/:id/loading/cargo-verification', cr({ kind: 'cargo_verification', scope: 'a', need: ['package_count'], num: ['package_count'], status: 'submitted', check: (b) => { if (!Number.isInteger(Number(b.package_count)) || Number(b.package_count) < 1) throw E('package_count', 'The package count must be a whole number of at least 1.'); } }));
  sec('post', '/assignments/:id/loading/barcode-scan', cr({ kind: 'barcode_scan', scope: 'a', need: ['barcode'], status: 'scanned', check: undefined }));
  sec('post', '/assignments/:id/loading/seal', cr({ kind: 'seal', scope: 'a', need: ['seal_number'], status: 'recorded' }));
  sec('post', '/assignments/:id/loading/photos', cr({ kind: 'loading_photo', scope: 'a', files: true, status: 'uploaded' }));
  sec('post', '/assignments/:id/loading/documents', cr({ kind: 'loading_document', scope: 'a', files: true, need: ['type'], status: 'uploaded' }));
  sec('post', '/assignments/:id/loading/discrepancy', cr({ kind: 'cargo_discrepancy', scope: 'a', need: ['type', 'description'], status: 'open', files: 'optional', notify: 'Cargo discrepancy reported' }));
  sec('post', '/assignments/:id/loading/complete', cr({ kind: 'loading_complete', scope: 'a', status: 'done', from: ['loading'], to: 'loaded', repeatSafe: true, fn: async (q, a) => { if (!(await R.findOne({ where: { dispatch_id: a.id, kind: 'cargo_verification' } }))) throw E('cargo_verification', 'Submit the cargo verification first.'); return {}; } }));
  sec('post', '/assignments/:id/departure-request', cr({ kind: 'departure_request', scope: 'a', status: 'pending', check: undefined, fn: async (q, a) => { const st = await H.stateOf(a); if (st !== 'loaded') throw new ApiError(409, `Complete loading before requesting departure (trip is "${st}").`, {}, 'INVALID_TRIP_STATE'); return {}; } }));
  sec('get', '/assignments/:id/departure-request', H.single('departure_request', 'a', { status: 'not_requested' }));
  // 12 Navigation & tracking
  const ACTIVE = ['in_transit', 'at_delivery'];
  sec('get', '/assignments/:id/active-trip', H.activeTrip);
  sec('post', '/assignments/:id/start-journey', cr({ kind: 'journey_start', scope: 'a', status: 'started', geo: true, from: ['loaded'], to: 'in_transit' }));
  const EV = ['departed_pickup', 'checkpoint', 'break_start', 'break_end', 'delay', 'fuel', 'arrived', 'other'];
  sec('post', '/assignments/:id/events', cr({ kind: 'event', scope: 'a', need: ['event_type', 'occurred_at'], status: 'synced', geo: true, check: (b) => { if (!EV.includes(b.event_type)) throw E('event_type', `The event type must be one of: ${EV.join(', ')}.`); if (Number.isNaN(Date.parse(b.occurred_at))) throw E('occurred_at', 'Invalid date.'); }, after: async (q, a, b) => { if (b.event_type === 'delay') await require('../services/TripControl').noteDelay(a, { at: b.occurred_at, reason: b.note || b.description }); } }));
  sec('post', '/assignments/:id/events/batch', H.batch);
  const ping = cr({ kind: 'location', scope: 'a', need: ['lat', 'lng'], status: 'ping', geo: true, num: ['accuracy', 'speed'], fn: async (q, a) => { const st = await H.stateOf(a); if (!['loaded', 'in_transit', 'at_delivery', 'at_pickup', 'loading'].includes(st)) throw new ApiError(409, 'Location pings are only accepted during an active trip.', {}, 'INVALID_TRIP_STATE'); return {}; } });
  sec('post', '/assignments/:id/locations', ping); sec('post', '/assignments/:id/locations/batch', H.batch);
  sec('get', '/assignments/:id/progress', H.progress);
  sec('post', '/assignments/:id/eta-update', cr({ kind: 'eta_update', scope: 'a', need: ['eta', 'reason'], status: 'submitted', check: (b) => { if (Number.isNaN(Date.parse(b.eta))) throw E('eta', 'The ETA is not a valid date.'); }, after: async (q, a, b) => { await require('../services/TripControl').noteDelay(a, { eta: b.eta, reason: b.reason }); } }));
  sec('post', '/assignments/:id/route-deviation', cr({ kind: 'route_deviation', scope: 'a', need: ['reason'], status: 'pending', from: ['in_transit'], to: 'in_transit', notify: 'Route deviation requested' }));
  sec('get', '/assignments/:id/route-deviation/:reqId', H.deviationGet);
  sec('get', '/assignments/:id/stops', H.lister('stop', 'a'));
  sec('post', '/assignments/:id/stops', cr({ kind: 'stop', scope: 'a', need: ['type'], status: 'active', check: (b) => { if (!['rest', 'fuel', 'break', 'planned'].includes(b.type)) throw E('type', 'The type must be rest, fuel, break or planned.'); }, fn: async () => ({ started_at: new Date().toISOString() }) }));
  sec('put', '/assignments/:id/stops/:stopId/end', H.stopEnd);
  sec('post', '/assignments/:id/location-sharing', H.sharing); sec('get', '/assignments/:id/location-sharing', H.sharingGet); sec('post', '/tracking/consent', H.consent);
  sec('post', '/assignments/:id/navigation/open', cr({ kind: 'navigation_log', scope: 'a', status: 'map_opened', need: ['app'] }));
  // 13 Checkpoints & border
  sec('get', '/assignments/:id/checkpoints', H.checkpoints); sec('post', '/assignments/:id/checkpoints/:cpId/arrival', H.checkpointStep('arrival')); sec('post', '/assignments/:id/checkpoints/:cpId/departure', H.checkpointStep('departure'));
  sec('get', '/assignments/:id/border', H.border);
  sec('post', '/assignments/:id/border/arrival', cr({ kind: 'border_arrival', scope: 'a', status: 'arrived', geo: true, from: ['in_transit'], to: 'in_transit', repeat: false, once: true, idempotent: true, check: async (b, q, a) => { if (!(await H.isCrossBorder(a))) throw new ApiError(409, 'This trip has no border crossing (pickup and delivery are in the same country).', { cross_border: false }, 'NOT_CROSS_BORDER'); } }));
  sec('post', '/assignments/:id/border/documents', cr({ kind: 'border_document', scope: 'a', files: true, need: ['type'], status: 'uploaded' })); sec('get', '/assignments/:id/border/documents', H.lister('border_document', 'a'));
  sec('get', '/assignments/:id/border/clearance-status', H.borderClearance);
  sec('post', '/assignments/:id/border/exception', cr({ kind: 'border_exception', scope: 'a', need: ['type', 'description'], status: 'open', files: 'optional', notify: 'Border exception reported', check: (b) => { if (!['missing_papers', 'hold', 'inspection', 'closure', 'other'].includes(b.type)) throw E('type', 'Unknown exception type.'); } }));
  sec('post', '/assignments/:id/border/exit', H.borderExit);
  // 14 Expenses & incidents
  sec('get', '/assignments/:id/expenses', H.expenses);
  sec('post', '/assignments/:id/expenses', cr({ kind: 'expense', scope: 'a', need: ['type', 'amount'], num: ['amount'], status: 'submitted', files: 'optional', check: async (b, req) => { if (!M.expenseTypes.some((t) => t.code === b.type)) throw E('type', 'Unknown expense type.'); if (Number(b.amount) <= 0) throw E('amount', 'The amount must be greater than zero.'); await H.expenseCurrency(b, req); } }));
  sec('put', '/expenses/:expenseId', H.expenseUpdate); sec('delete', '/expenses/:expenseId', H.expenseDelete); sec('post', '/expenses/:expenseId/receipts', H.expenseReceipt);
  pub('get', '/master/expense-types', async (q, s) => ok(s, { expense_types: M.expenseTypes, fuel_types: M.fuelTypes }));
  sec('get', '/safety/centre', async (q, s) => { await H.driverOf(q); ok(s, { ...M.safetyCentre, contacts: await require('../services/EmergencyContacts').emergency(q.driver && q.driver.country) }); });
  sec('post', '/assignments/:id/incidents', cr({ kind: 'incident', scope: 'a', need: ['category', 'description'], status: 'reported', files: 'optional', notify: 'Incident reported', type: 'system', check: (b) => { if (!M.incidentCategories.some((c) => c.code === b.category)) throw E('category', 'Unknown incident category.'); if (b.severity && !M.incidentSeverities.includes(b.severity)) throw E('severity', 'Unknown severity.'); }, geo: true }));
  sec('post', '/incidents/drafts/sync', H.incidentDraftSync);
  sec('post', '/incidents/:incId/evidence', H.incidentEvidence); sec('post', '/incidents/:incId/support-request', H.incidentSupport);
  sec('get', '/incidents', H.lister('incident', 'd', { statusQ: true })); sec('get', '/incidents/:incId', H.incident);
  sec('post', '/emergency/sos', H.sos); sec('get', '/emergency/contacts', async (q, s) => { await H.driverOf(q); ok(s, await require('../services/EmergencyContacts').emergency(q.driver && q.driver.country)); });
  pub('get', '/master/incident-categories', async (q, s) => ok(s, { categories: M.incidentCategories, severities: M.incidentSeverities }));
  // 15 Delivery & POD
  sec('get', '/assignments/:id/delivery', H.delivery);
  sec('post', '/assignments/:id/delivery/arrival', cr({ kind: 'delivery_arrival', scope: 'a', status: 'confirmed', geo: true, from: ['loaded', 'in_transit'], to: 'at_delivery', idempotent: true, repeatMsg: 'Already arrived.', check: async (b, q, a) => { await H.deliveryProximity(b, a); }, after: H.arrivedAtDelivery }));
  const atDel = async (q, a) => { if ((await H.stateOf(a)) !== 'at_delivery') throw new ApiError(409, 'Confirm delivery arrival first.', {}, 'INVALID_TRIP_STATE'); return {}; };
  sec('post', '/assignments/:id/delivery/arrival-photos', cr({ kind: 'delivery_arrival_photo', scope: 'a', files: true, status: 'uploaded', fn: atDel }));
  sec('post', '/assignments/:id/delivery/receiver', cr({ kind: 'receiver', scope: 'a', need: ['name'], status: 'recorded', fn: atDel }));
  sec('post', '/assignments/:id/delivery/otp/send', H.otpSend); sec('post', '/assignments/:id/delivery/otp/verify', H.otpVerify);
  sec('post', '/assignments/:id/delivery/unloading', cr({ kind: 'unloading', scope: 'a', need: ['delivered_quantity'], num: ['delivered_quantity'], status: 'submitted', fn: atDel, after: H.unloadingRecorded, check: (b) => { if (Number(b.delivered_quantity) < 0) throw E('delivered_quantity', 'The quantity cannot be negative.'); } }));
  sec('post', '/assignments/:id/delivery/returnables', cr({ kind: 'returnables', scope: 'a', need: ['items'], status: 'recorded', fn: atDel, check: (b) => { if (!Array.isArray(b.items)) throw E('items', 'The items must be an array.'); } }));
  sec('post', '/assignments/:id/delivery/signature', cr({ kind: 'signature', scope: 'a', files: true, status: 'captured', fn: atDel }));
  sec('post', '/assignments/:id/delivery/photos', cr({ kind: 'delivery_photo', scope: 'a', files: true, status: 'uploaded', fn: atDel }));
  const OUT = ['full', 'partial', 'refused', 'damaged', 'failed'];
  sec('post', '/assignments/:id/delivery/outcome', cr({ kind: 'delivery_outcome', scope: 'a', need: ['outcome'], status: 'submitted', fn: atDel, check: (b) => { if (!OUT.includes(b.outcome)) throw E('outcome', `The outcome must be one of: ${OUT.join(', ')}.`); if (b.outcome !== 'full' && !b.reason) throw E('reason', 'A reason is required for a non-full delivery.'); } }));
  sec('post', '/assignments/:id/pod', async (q, s2, next) => { const gate = await require('./crossBorderApp').podGate(H, q); if (gate) throw gate; next(); }); sec('post', '/assignments/:id/pod', H.pod); sec('get', '/assignments/:id/pod', H.podGet); sec('get', '/assignments/:id/pod/pdf', H.podPdf);
  sec('post', '/assignments/:id/pod/additional-evidence', cr({ kind: 'pod_evidence', scope: 'a', files: true, status: 'uploaded', fn: async (q, a) => { if (!(await R.findOne({ where: { dispatch_id: a.id, kind: 'pod' } }))) throw new ApiError(409, 'No proof of delivery has been submitted yet.'); return {}; } }));
  // 16 Completion
  sec('post', '/assignments/:id/post-trip-inspection', cr({ kind: 'post_trip_inspection', scope: 'a', need: ['odometer'], num: ['odometer'], status: 'submitted', once: true, idempotent: true, files: 'optional' }));
  sec('post', '/assignments/:id/return-condition', cr({ kind: 'return_condition', scope: 'a', need: ['odometer', 'fuel_level'], num: ['odometer', 'fuel_level'], status: 'submitted', once: true, idempotent: true }));
  sec('post', '/assignments/:id/maintenance-report', cr({ kind: 'maintenance_report', scope: 'a', need: ['description'], status: 'open', files: 'optional' }));
  sec('get', '/assignments/:id/completion-summary', H.completion); sec('post', '/assignments/:id/close-out', H.closeOut); sec('get', '/assignments/:id/close-out-status', H.closeOutStatus);
  sec('get', '/assignments/:id/delivered-cargo', H.deliveredCargo); sec('get', '/assignments/:id/rating', H.rating);
  sec('get', '/performance', H.performance); sec('get', '/performance/details', async (q, s) => { await H.driverOf(q); ok(s, { metrics: [{ key: 'on_time', label: 'On-time delivery' }, { key: 'incidents', label: 'Incidents reported' }, { key: 'rating', label: 'Customer rating' }] }); });
  sec('get', '/trips/history', H.history);
  // Cross-border (SRS 6.2): driver border events, offline-safe (idempotency key per event; batch sync keeps the original device time). The server decides order/gates; prices are never exposed.
  const xbShipment = async (q) => { const a = await H.asg(q); if (!a.shipment_id) throw new ApiError(422, 'This trip has no shipment.'); return a.shipment_id; };
  const xbRecord = async (shipmentId, b, d) => { try { return { ...(await require('../services/CrossBorderOps').recordEvent(shipmentId, { ...b, admin_override: false }, 'driver')), ok: true }; } catch (e) { if (e.status && e.status < 500) return { ok: false, key: b.idempotency_key, message: e.message }; throw e; } };
  { const E = () => require('../services/CrossBorderExtra');
    sec('get', '/trips/:id/checklist', async (q, s) => ok(s, await E().checklist(await xbShipment(q))));
    sec('post', '/trips/:id/checklist', async (q, s) => ok(s, await E().saveChecklist(await xbShipment(q), (q.body || {}).items), 'Checklist saved.'));
    const IM = require('../services/CrossBorderImmigration');
    sec('get', '/trips/:id/immigration', async (q, s) => ok(s, await IM.list(await xbShipment(q))));
    sec('post', '/trips/:id/immigration', async (q, s) => ok(s, await IM.record(await xbShipment(q), q.body || {}, 'driver'), 'Immigration step reported.', 201));
    sec('get', '/trips/:id/signing-key', async (q, s) => ok(s, { key: E().tripKey(await xbShipment(q)), algorithm: 'HMAC-SHA256', message: 'idempotency_key|TYPE|event_time' }));
    sec('post', '/trips/:id/positions', async (q, s) => ok(s, await E().recordPosition(await xbShipment(q), q.body || {})));
    sec('post', '/trips/:id/incidents', async (q, s) => ok(s, await E().incident(await xbShipment(q), q.body || {}), 'Incident reported.', 201)); }
  sec('get', '/trips/:id/handover', async (q, s) => { const h = await require('../services/CrossBorderOps').handoverOf(await xbShipment(q)); ok(s, h ? { ...h, handover_code: undefined } : null); });  // the code is only returned to the giving driver by POST /handover/giver
  sec('post', '/trips/:id/handover/giver', async (q, s) => ok(s, await require('../services/CrossBorderOps').confirmHandover(await xbShipment(q), 'giver', q.body || {}), 'Handover recorded; waiting for the receiving driver.'));
  sec('post', '/trips/:id/handover/receiver', async (q, s) => ok(s, await require('../services/CrossBorderOps').confirmHandover(await xbShipment(q), 'receiver', q.body || {}), 'Handover confirmed.'));
  sec('post', '/trips/:id/extra-charges', async (q, s) => ok(s, await require('../services/CrossBorderCharges').request(await xbShipment(q), { ...(q.body || {}), idempotency_key: (q.body || {}).idempotency_key || q.get('Idempotency-Key') }, 'driver'), 'Extra charge submitted for Admin approval.', 201));
  sec('get', '/trips/:id/extra-charges', async (q, s) => ok(s, (await require('../services/CrossBorderCharges').list(await xbShipment(q))).map(({ id, type, amount, currency, status, reason }) => ({ id, type, amount, currency, status, reason }))));
  sec('post', '/trips/:id/delivery-lines', async (q, s) => ok(s, await require('../services/CrossBorderExceptions').recordDelivery(await xbShipment(q), (q.body || {}).lines, null), 'Delivery recorded.', 201));
  sec('get', '/trips/:id/border-languages', async (q, s) => { const sid = await xbShipment(q); const [c] = await require('../models').sequelize.query('SELECT co.languages FROM shipments sh JOIN bookings b ON b.id = sh.booking_id JOIN xb_corridors c ON c.id = b.corridor_id JOIN xb_countries co ON co.code = c.destination_country WHERE sh.id = :s', { replacements: { s: sid }, type: 'SELECT' }); ok(s, { languages: c ? String(c.languages).split(',') : [] }); });
  require('./crossBorderApp').driver(sec, H);
  require('./airFreight').driver(sec);
  require('./sharedTrips').driver(sec, H);   // shared truck loading: stop list
  sec('post', '/trips/:id/border-events/sync', async (q, s) => { const a = await H.asg(q); if (!a.shipment_id) throw new ApiError(422, 'This trip has no shipment.'); const XA = require('../services/CrossBorderApp'); const list = Array.isArray((q.body || {}).events) ? q.body.events.slice(0, 100) : []; const out = []; for (const b of list) { try { const r = await XA.recordBorderEvent(a.shipment_id, b, await H.stateOf(a)); out.push({ idempotency_key: b.idempotency_key, status: r.duplicate ? 'duplicate' : 'accepted', event: r.event }); } catch (e) { if (e.status && e.status < 500) out.push({ idempotency_key: b.idempotency_key, status: 'rejected', message: e.message }); else throw e; } } ok(s, { results: out }); });
  // 17 Earnings
  sec('get', '/earnings/summary', H.earningsSummary); sec('get', '/earnings/trips', H.earningsTrips); sec('get', '/earnings/trips/:id', H.earningsTrip); sec('get', '/allowances', H.allowances);
  sec('get', '/payments/pending', H.paymentsPending); sec('get', '/payments/history', H.paymentsHistory); sec('get', '/payments/:id', H.paymentShow);
  { const WC = require('../controllers/Api/WalletController').driver; sec('get', '/wallet', WC.show); sec('get', '/wallet/transactions', WC.transactions); }
  sec('post', '/advances', H.moneyRequest('advance', ['reason'])); sec('get', '/advances', H.lister('advance', 'd'));
  sec('post', '/reimbursements', H.moneyRequest('reimbursement', ['assignment_id'])); sec('get', '/reimbursements', H.lister('reimbursement', 'd'));
  sec('post', '/settlements/request', H.moneyRequest('settlement')); sec('get', '/settlements', H.lister('settlement', 'd'));
  // 18 Messages
  sec('get', '/conversations', H.conversations); sec('get', '/conversations/:id/messages', H.messages); sec('post', '/conversations/:id/messages', H.send); sec('post', '/conversations/:id/attachments', H.attach); sec('post', '/conversations/:id/read', H.convRead);
  sec('get', '/announcements', H.announcements); sec('get', '/announcements/:id', H.announcement);
  // 19 Support
  sec('get', '/support/contacts', async (q, s) => { await H.driverOf(q); const c = await require('../services/CrossBorderApp').supportContact(); const EC = require('../services/EmergencyContacts'); ok(s, { ...c, contacts: await EC.support(), emergency: await EC.emergency(q.driver && q.driver.country) }); });
  sec('get', '/support/tickets', H.tickets); sec('post', '/support/tickets', H.ticketCreate); sec('get', '/support/tickets/:id', H.ticketShow); sec('post', '/support/tickets/:id/replies', H.ticketReply); sec('post', '/support/tickets/:id/attachments', H.ticketAttach); sec('get', '/support/files/:id', H.ticketFile);
  pub('get', '/master/ticket-categories', H.master('ticketCategories'));
  sec('get', '/help/articles', H.helpArticles); sec('get', '/help/faqs', async (q, s) => { await H.driverOf(q); ok(s, require('../services/CrossBorderApp').faqShape(M.faqs)); }); sec('get', '/help/videos', async (q, s) => { await H.driverOf(q); ok(s, M.videos); }); sec('get', '/help/about', async (q, s) => { await H.driverOf(q); ok(s, M.about); });
  // 20 Settings & security
  sec('get', '/settings', H.settings.get); sec('put', '/settings', H.settings.put); sec('get', '/settings/permissions', H.permissionsGet); sec('post', '/settings/permissions', H.permissionsPost); sec('get', '/settings/privacy', H.privacy);
  sec('put', '/security/password', H.changePassword); sec('put', '/security/pin', H.changePin); sec('put', '/security/biometric', H.securityToggle); sec('put', '/security/2fa', H.securityToggle);
  sec('get', '/sessions', async (q, s) => { await H.driverOf(q); return AC.sessions(q, s); }); sec('delete', '/sessions/:id', async (q, s) => { await H.driverOf(q); return AC.terminateSession(q, s); });
  sec('get', '/sync/status', H.syncStatus); sec('post', '/sync/retry', H.syncRetry); sec('post', '/diagnostics/logs', H.diagnostics); sec('post', '/account/deactivation-request', H.deactivation);
  r.get('/files/:token', wrap(H.download));
  return r;
};
