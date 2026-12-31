'use strict';
/**
 * routes/api.php equivalent: mounted at /api in app.js BEFORE cookies/session/CSRF, so none of the web middleware applies.
 * Full paths: /api/v1/... ; unknown /api paths answer JSON 404.
 */
const express = require('express');
const models = require('../models');
const T = require('../services/ApiTokens');
const throttle = require('../middleware/throttle');
const { ApiError, fail, ok, requestId } = require('../utils/apiResponse');
const C = require('../controllers/Api/MobileAuthController');
const SC = require('../controllers/Api/ServiceCatalogueController');
const CA = require('../controllers/Api/CustomerAppController');
const BF = require('../controllers/Api/BookingFlowController');
const QP = require('../controllers/Api/QuotePaymentController');
const CS = require('../controllers/Api/CustomerSupportController');
const IN = require('../controllers/Api/InternationalController');
const AC = require('../controllers/Api/CustomerAccountController');
const DC = require('../controllers/Api/CustomerDocumentController');
const EX = require('../controllers/Api/CustomerExtrasController');
const D = require('../controllers/Api/MobileDeviceController');
const FR = require('../controllers/Api/CustomerFreightController');
const OR = require('../controllers/OrdersController').customer;
const CP = require('../controllers/Api/CustomerPricingController');

const router = express.Router();
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

router.use((req, res, next) => {            // CORS + headers the mobile/web clients send
  res.set({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Accept, Accept-Language, Content-Type, Idempotency-Key, X-Requested-With',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Max-Age': '86400',
    'Cache-Control': 'no-store',
  });
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  req.expectsJson = () => true;
  next();
});
router.use(express.json({ limit: '1mb', verify: (req, res, buf) => { req.rawBody = buf; } }));   // raw bytes are kept for webhook signature checks
router.use(express.urlencoded({ extended: true, limit: '1mb' }));   // form-urlencoded
router.use(require('../middleware/bodyParsers').multipart());        // form-data (Postman default)
router.use((req, res, next) => { if (!req.body || typeof req.body !== 'object') req.body = {}; next(); });
// Text must be UTF-8: a client that sends Latin-1 produces the replacement character (U+FFFD) in names such as "Yaounde". Refuse it instead of saving corrupted text.
const BAD = String.fromCharCode(0xFFFD);
const hasBadText = (v, d = 0) => (typeof v === 'string' ? v.includes(BAD) : d < 6 && v && typeof v === 'object' ? Object.values(v).some((x) => hasBadText(x, d + 1)) : false);
router.use((req, res, next) => (['POST', 'PUT', 'PATCH'].includes(req.method) && hasBadText(req.body)
  ? require('../utils/apiResponse').fail(req, res, 422, 'The text contains invalid characters. Send the request as UTF-8.')
  : next()));

// Item 102: every API request gets an id (the client's X-Request-Id, else generated) echoed in the X-Request-Id header, and every 401 is logged with the exact check that failed.
router.use((req, res, next) => { req.requestId = String(req.get('X-Request-Id') || '').slice(0, 64) || undefined; req.id = require('../utils/apiResponse').requestId(req); res.set('X-Request-Id', req.id); next(); });   // same id as error.request_id in the response body
const logAuthFail = (req, code, extra) => {
  const line = `${new Date().toISOString()} ${req.id} ${req.method} ${req.originalUrl} 401 ${code}${extra ? ' ' + extra : ''}`; console.warn('[auth401]', line);
  try { const fs = require('node:fs'); const d = require('node:path').resolve(__dirname, '../../storage/logs'); fs.mkdirSync(d, { recursive: true }); fs.appendFileSync(d + '/auth-401.log', line + '\n'); } catch (_) { /* logging is best effort */ }
};
const authApi = wrap(async (req, res, next) => {
  const m = /^Bearer\s+(.+)$/i.exec(req.get('Authorization') || '');
  const claims = m && T.verifyAccess(m[1]);
  let code = null; let user = null; let extra = '';
  if (!m) code = 'NO_TOKEN';
  else if (!claims) { let exp = null; try { exp = JSON.parse(Buffer.from(m[1].split('.')[1] || '', 'base64url').toString()).exp; } catch (_) { /* malformed */ } code = exp && exp < Date.now() / 1000 ? 'ACCESS_TOKEN_EXPIRED' : 'ACCESS_TOKEN_INVALID'; }
  else { user = await models.findAccount(claims.sub); extra = `sub=${claims.sub}`; if (!user) code = 'ACCOUNT_NOT_FOUND'; else if (!user.is_active) code = 'ACCOUNT_INACTIVE'; }
  if (code) { logAuthFail(req, code, extra); throw new ApiError(401, 'Unauthenticated.', {}, code); }
  req.apiUser = user; next();
});

const optionalAuth = wrap(async (req, res, next) => {   // sets req.apiUser when a valid token is sent; anonymous calls continue
  const m = /^Bearer\s+(.+)$/i.exec(req.get('Authorization') || ''); const claims = m && T.verifyAccess(m[1]);
  const user = claims && await models.findAccount(claims.sub); if (user && user.is_active) req.apiUser = user; next();
});

const v1 = express.Router();
// Smart Warehouse Management (mobile + device ingest). Device webhooks first: they authenticate with X-Device-Token, not a user.
const WMS = require('./wms');
v1.use('/warehouse', WMS.ingestRouter());
v1.use('/warehouse', WMS.build((req, res, next) => authApi(req, res, (err) => { if (err) return next(err); req.wmsUser = req.apiUser; return next(); })));
const limit = throttle(Number(process.env.API_AUTH_THROTTLE) || 20, 1, 'api-auth');
v1.post('/auth/register', limit, wrap(C.register));
v1.post('/auth/login', limit, wrap(C.login));
v1.post('/auth/refresh', wrap(C.refresh));   // not rate-limited like login: repeated app starts are normal
v1.post('/auth/logout', authApi, wrap(C.logout));
const FA = require('../controllers/Api/FirebaseAuthController');
v1.post('/auth/firebase/verify-phone', limit, wrap(FA.verifyPhone));
v1.post('/auth/firebase/login', limit, wrap(FA.partner));
v1.post('/partner/auth/firebase/login', limit, wrap(FA.partner));
v1.post('/customer/auth/firebase/login', limit, wrap(FA.customer));
v1.post('/auth/otp/send', limit, wrap(C.otpSend));
v1.post('/auth/otp/verify', limit, wrap(C.otpVerify));
v1.post('/auth/otp/resend', limit, wrap(C.otpResend));
v1.post('/auth/forgot-password', limit, wrap(C.forgotPassword));
v1.post('/auth/reset-password', limit, wrap(C.resetPassword));
v1.post('/auth/phone/change', limit, authApi, wrap(C.changePhone));
v1.post('/partner/auth/phone/change', limit, authApi, wrap(C.changePhone));
v1.get('/app/config', wrap(C.appConfig));
v1.get('/master/countries', wrap(C.countries));
v1.get('/mobile/device/preferences', wrap(D.get));
v1.put('/mobile/device/preferences', wrap(D.save));
v1.patch('/mobile/device/preferences', wrap(D.save));
// Customer freight application (air/sea/import/export bookings, customs, delivery) - registered before the generic /customer/bookings/:id patterns.
v1.get('/freight/config', wrap(FR.config));
v1.get('/seaports', wrap(FR.seaports));
v1.get('/freight/seaports', wrap(FR.seaports));
v1.get('/freight/required-fields', wrap(FR.requiredFields));
v1.get('/airports/by-country', wrap(FR.airportsByCountry));
v1.get('/freight/airports', wrap(FR.airports));
v1.get('/cargo-categories', wrap(FR.cargoCategories));
v1.get('/customer/portal-dashboard', authApi, wrap(FR.portalDashboard));
v1.get('/customer/freight/bookings', authApi, wrap(FR.listBookings));
v1.post('/customer/freight/bookings', authApi, wrap(FR.createBooking));
v1.get('/customer/freight/bookings/:id', authApi, wrap(FR.getBooking));
v1.put('/customer/freight/bookings/:id', authApi, wrap(FR.updateBooking));
v1.post('/customer/freight/bookings/:id/documents', authApi, wrap(FR.uploadBookingDoc));
v1.get('/customer/freight/files/:id', authApi, wrap(FR.downloadDoc));
v1.get('/customer/customs', authApi, wrap(FR.listCustoms));
v1.post('/customer/customs', authApi, wrap(FR.requestCustoms));
v1.get('/customer/customs/:id', authApi, wrap(FR.getCustoms));
v1.post('/customer/customs/:id/documents', authApi, wrap(FR.uploadCustomsDoc));
v1.post('/customer/customs/:id/info-response', authApi, wrap(FR.customsInfoResponse));
v1.get('/customer/deliveries', authApi, wrap(FR.listDeliveries));
v1.get('/customer/deliveries/:id', authApi, wrap(FR.getDelivery));
// The customer app can pass the BOOKING id where a shipment id is expected (e.g. from a booking notification / booking screen): /customer/shipments/86 for booking 86 answered 404.
// If the customer has no shipment with that id, resolve it to the customer's shipment of the booking with that id (an own shipment with that id always wins). Applies to every /customer/shipments/:id/... route.
v1.use('/customer/shipments', authApi, async (req, res, next) => {
  try {
    const m = /^\/(\d+)(?=\/|\?|$)/.exec(req.url); if (!m) return next();
    const cu = await CA.customerOf(req.apiUser);
    const own = await models.sequelize.query('SELECT id FROM shipments WHERE id = :i AND customer_id = :c AND deleted_at IS NULL', { replacements: { i: m[1], c: cu.id }, type: 'SELECT' });
    if (!own.length) {
      const bk = await models.sequelize.query('SELECT id FROM shipments WHERE booking_id = :i AND customer_id = :c AND deleted_at IS NULL ORDER BY id DESC LIMIT 1', { replacements: { i: m[1], c: cu.id }, type: 'SELECT' });
      if (bk.length) req.url = req.url.replace(/^\/\d+/, '/' + bk[0].id);
    }
  } catch (e) { /* the route handler answers (403 / 404) as before */ }
  next();
});
v1.post('/customer/shipments/:id/delivery-schedule', authApi, wrap(FR.scheduleDelivery));
v1.post('/customer/shipments/:id/pickup-schedule', authApi, wrap(FR.schedulePickup));
v1.get('/customer/payments/outstanding', authApi, wrap(FR.outstanding));
v1.post('/webhooks/customs', wrap(require('../controllers/OrdersController').customsWebhook));
// Import/Export orders and business transport orders (customer-scoped).
v1.get('/trade/config', wrap(OR.tradeConfig));
v1.get('/trade/freight-options', wrap(OR.freightOptions));
v1.get('/business/config', wrap(OR.businessConfig));
v1.get('/customer/trade/orders', authApi, wrap(OR.listTrade));
v1.post('/customer/trade/orders', authApi, wrap(OR.createTrade));
v1.get('/customer/trade/orders/:id', authApi, wrap(OR.getTrade));
v1.patch('/customer/trade/orders/:id', authApi, wrap(OR.updateTrade));
v1.put('/customer/trade/orders/:id', authApi, wrap(OR.updateTrade));
v1.post('/customer/trade/orders/:id/documents', authApi, wrap(OR.uploadTradeDoc));
const IEC = require('../services/IeOps3'); const { customerOf: ieCustomerOf } = require('../controllers/Api/CustomerAppController'); const { ok: ieOk } = require('../utils/apiResponse');
const ieC = (fn) => authApi && wrap(async (req, res) => { const c = await ieCustomerOf(req.apiUser); return ieOk(res, await fn(c, req)); });
v1.get('/customer/trade/shipments', authApi, ieC((c, req) => IEC.customerShipments(c.id, req.query)));
v1.get('/customer/trade/shipments/:id', authApi, ieC((c, req) => IEC.customerShipment(c.id, req.params.id)));
v1.get('/customer/trade/orders/:id/checklist', authApi, ieC(async (c, req) => (await IEC.customerOrder(c.id, req.params.id)).checklist));
v1.get('/customer/trade/orders/:id/overview', authApi, ieC((c, req) => IEC.customerOrder(c.id, req.params.id)));
v1.get('/customer/trade/orders/:id/timeline', authApi, wrap(OR.tradeTimeline));
v1.get('/customer/trade/orders/:id/tracking', authApi, wrap(OR.tradeTracking));
v1.get('/customer/business/profile', authApi, wrap(OR.getProfile));
v1.put('/customer/business/profile', authApi, wrap(OR.saveProfile));
v1.get('/customer/transport/orders', authApi, wrap(OR.listTransport));
v1.post('/customer/transport/orders', authApi, wrap(OR.createTransport));
v1.get('/customer/transport/orders/:id', authApi, wrap(OR.getTransport));
v1.patch('/customer/transport/orders/:id', authApi, wrap(OR.updateTransport));
v1.post('/customer/transport/orders/:id/repeat', authApi, wrap(OR.repeatTransport));
v1.get('/customer/transport/orders/:id/timeline', authApi, wrap(OR.transportTimeline));
v1.get('/customer/transport/orders/:id/receipts/:no', authApi, wrap(OR.receipt));
// ── previously-404 customer-app endpoints (registered early so they win over /:id patterns)
const GAP = require('../controllers/Api/CustomerGapController');
for (const [p, key] of Object.entries(GAP.LOOKUPS)) v1.get(p, wrap(GAP.lookup(key)));
v1.get('/cargo/options', wrap(GAP.cargoOptions));
v1.get('/schedule/available-dates', wrap(GAP.availableDates));
v1.get('/international/required-documents', wrap(GAP.intlDocuments));
// Cross-border master data (read-only, public like the other lookups)
{ const XB = require('../services/CrossBorder'); const pub = (fn) => wrap(async (req, res) => ok(res, await fn(req)));
  const xbOwn = async (req, id) => { const c = await require('../controllers/Api/CustomerAppController').customerOf(req.apiUser); const [b] = await models.sequelize.query('SELECT id FROM bookings WHERE id = :i AND customer_id = :c', { replacements: { i: id, c: c.id }, type: 'SELECT' }); if (!b) throw new ApiError(404, 'Booking not found.'); };
  v1.get('/customer/bookings/:id/extra-charges', authApi, wrap(async (req, res) => { await xbOwn(req, req.params.id); ok(res, await require('../services/CrossBorderCharges').customerList(req.params.id)); }));
  v1.post('/customer/bookings/:id/extra-charges/:cid/decision', authApi, wrap(async (req, res) => { await xbOwn(req, req.params.id); const c = await require('../services/CrossBorderCharges').customerDecide(req.params.cid, req.params.id, { ...(req.body || {}), idempotency_key: (req.body || {}).idempotency_key || req.get('Idempotency-Key') }); ok(res, { id: c.id, status: c.status, customer_status: c.customer_status }, 'Decision recorded.'); }));
  v1.get('/customer/bookings/:id/cross-border-documents', authApi, wrap(async (req, res) => { await xbOwn(req, req.params.id); ok(res, await require('../services/CrossBorderDocs').checklist(req.params.id, { customer: true, cargo: req.query.cargo })); }));
  v1.post('/customer/bookings/:id/cross-border-documents', authApi, wrap(async (req, res) => { await xbOwn(req, req.params.id); ok(res, await require('../services/CrossBorderDocs').upload(req.params.id, req.body || {}, 'customer'), 'Document uploaded; it is now under review.', 201); }));
  v1.get('/customer/bookings/:id/cross-border-tracking', authApi, wrap(async (req, res) => { await xbOwn(req, req.params.id); const [sh] = await models.sequelize.query('SELECT id FROM shipments WHERE booking_id = :b LIMIT 1', { replacements: { b: req.params.id }, type: 'SELECT' }); if (!sh) return ok(res, { milestones: [], eta: null, border: null });
    const Ops = require('../services/CrossBorderOps'); const ev = await Ops.events(sh.id); const shown = new Set(['PICKED_UP', 'BORDER_ARRIVED_EXPORT', 'EXPORT_CLEARED', 'BORDER_ARRIVED_IMPORT', 'IMPORT_CLEARED', 'RELAY_HANDOVER_DONE', 'ARRIVED_DELIVERY', 'DELIVERED']);
    const at = (await Ops.borderBoard()).find((r) => String(r.shipment_id) === String(sh.id)); const cust = (e) => ({ type: e.type, at: e.event_time });
    ok(res, { milestones: ev.filter((e) => shown.has(e.type) || e.type === 'CUSTOMS_HOLD').map(cust), eta: await require('../services/CrossBorderExceptions').eta(sh.id), border: at ? { border_post: at.border_post, arrived_at: at.arrival_at, step: at.current_step === 'CUSTOMS_HOLD' ? 'Customs inspection' : 'At border' } : null }); }));
  v1.get('/cross-border/countries', wrap(async (req, res) => ok(res, (await require('../services/CrossBorder').countries()).map((c) => ({ code: c.code, name: c.name, currency: c.currency, languages: String(c.languages).split(',') })))));
  v1.get('/customer/bookings/:id/cross-border-documents/:doc/url', authApi, wrap(async (req, res) => { await xbOwn(req, req.params.id); const [d] = await models.sequelize.query('SELECT id FROM xb_booking_documents WHERE id = :d AND booking_id = :b AND customer_visible = :t', { replacements: { d: req.params.doc, b: req.params.id, t: true }, type: 'SELECT' }); if (!d) throw new ApiError(404, 'Document not found.'); ok(res, { url: require('../services/CrossBorderFlow').signUrl(d.id), expires_in: 300 }); }));
  v1.get('/customer/bookings/:id/consignment-note', authApi, wrap(async (req, res) => { await xbOwn(req, req.params.id); const [sh] = await models.sequelize.query('SELECT id FROM shipments WHERE booking_id = :b LIMIT 1', { replacements: { b: req.params.id }, type: 'SELECT' }); if (!sh) throw new ApiError(404, 'No shipment yet.'); const n = await require('../services/CrossBorderFlow').consignmentNote(sh.id); ok(res, { number: n.number, html: n.html }); }));
  v1.get('/xb-files/:id', (req, res, next) => Promise.resolve(require('../services/CrossBorderFlow').serveSigned(req.params.id, req.query.exp, req.query.sig, res)).catch(next));
  v1.get('/hs-codes', wrap(async (req, res) => ok(res, await models.sequelize.query('SELECT code, description FROM xb_hs_codes WHERE code LIKE :q OR LOWER(description) LIKE :d ORDER BY code LIMIT 20', { replacements: { q: String(req.query.q || '') + '%', d: '%' + String(req.query.q || '').toLowerCase() + '%' }, type: 'SELECT' }))));
  v1.get('/customer/bookings/:id/cross-border-quote', authApi, wrap(async (req, res) => { await xbOwn(req, req.params.id); ok(res, await require('../services/CrossBorderQuotes').customerView(req.params.id)); }));
  v1.get('/customer/bookings/:id/cross-border-downloads', authApi, wrap(async (req, res) => { await xbOwn(req, req.params.id); ok(res, await require('../services/CrossBorderExtra').customerDownloads(req.params.id)); }));
  v1.get('/customer/cross-border-statement', authApi, wrap(async (req, res) => { const c = await require('../controllers/Api/CustomerAppController').customerOf(req.apiUser); ok(res, await require('../services/CrossBorderExtra').customerStatement(c.id, req.query.currency)); }));
  v1.post('/customer/bookings/:id/cross-border-quote/reject', authApi, wrap(async (req, res) => { await xbOwn(req, req.params.id); ok(res, await require('../services/CrossBorderQuotes').reject(req.params.id, (req.body || {}).reason), 'Quote rejected.'); }));
  v1.get('/customer/bookings/:id/cross-border-quote/questions', authApi, wrap(async (req, res) => { await xbOwn(req, req.params.id); ok(res, await require('../services/CrossBorderQuotes').questions(req.params.id)); }));
  v1.post('/customer/bookings/:id/cross-border-quote/questions', authApi, wrap(async (req, res) => { await xbOwn(req, req.params.id); ok(res, await require('../services/CrossBorderQuotes').ask(req.params.id, (req.body || {}).body), 'Question sent.', 201); }));
  v1.post('/customer/bookings/:id/cross-border-quote/accept', authApi, wrap(async (req, res) => { await xbOwn(req, req.params.id); ok(res, await require('../services/CrossBorderQuotes').accept(req.params.id, (req.body || {}).idempotency_key || req.get('Idempotency-Key')), 'Quote accepted.'); }));
  require('./crossBorderApp').lookups(v1, wrap);
  v1.get('/border-posts', pub((req) => XB.borderPosts(req.query)));
  v1.get('/incoterms', pub(() => XB.incoterms()));
  require('./crossBorderApp').customer(v1, authApi, wrap, FR); }
v1.get('/services/more', wrap(GAP.servicesMore));
v1.get('/services/international', wrap(GAP.withParams(SC.show, { id: 'international_freight' })));
v1.get('/services/:id/notices', wrap(GAP.serviceNotices));
v1.get('/search', authApi, wrap(GAP.search));
v1.get('/search/suggestions', wrap(GAP.suggestions));
// Smart-alert offer (customer sees the final payable price only - never quotation, payout or margin).
v1.get('/customer/bookings/:id/offer', authApi, wrap(async (req, res) => { const c = await require('../controllers/Api/CustomerAppController').customerOf(req.apiUser); ok(res, await require('../services/SmartAlert').customerOffer(req.params.id, c.id)); }));
v1.post('/customer/bookings/:id/offer/accept', authApi, wrap(async (req, res) => { const c = await require('../controllers/Api/CustomerAppController').customerOf(req.apiUser); ok(res, await require('../services/SmartAlert').customerRespond(req.params.id, c.id, true)); }));
v1.post('/customer/bookings/:id/offer/reject', authApi, wrap(async (req, res) => { const c = await require('../controllers/Api/CustomerAppController').customerOf(req.apiUser); ok(res, await require('../services/SmartAlert').customerRespond(req.params.id, c.id, false)); }));
// Customer compares transporter quotations and selects one.
const custId = async (req) => (await require('../controllers/Api/CustomerAppController').customerOf(req.apiUser)).id;
const bidCall = (fn) => wrap(async (req, res) => { if (!/^\d+$/.test(req.params.id)) throw new ApiError(404, 'Booking not found.'); try { ok(res, await fn(req, await custId(req), require('../services/Bidding'))); } catch (e) { if (e.status && !(e instanceof ApiError)) throw new ApiError(e.status, e.message, e.errors || {}); throw e; } });
v1.get('/customer/bookings/:id/transporter-quotes', authApi, bidCall((req, c, B) => B.customerQuotes(req.params.id, c, req.query.sort)));
v1.post('/customer/bookings/:id/transporter-quotes/:qid/select', authApi, bidCall((req, c, B) => B.customerSelect(req.params.id, c, Number(req.params.qid), { user: { id: null, name: req.apiUser.name || 'Customer', role: 'customer' }, ip: req.ip })));
v1.get('/customer/bookings/:id/payment-status', authApi, wrap(async (req, res) => { const c = await require('../controllers/Api/CustomerAppController').customerOf(req.apiUser); ok(res, await require('../services/SmartAlert').paymentStatus(req.params.id, c.id)); }));
v1.get('/customer/bookings/recent', authApi, wrap(GAP.recentBookings));
v1.get('/customer/booking-drafts', authApi, wrap(GAP.draftList));
v1.get('/customer/routes/recent', authApi, wrap(GAP.recentRoutes));
v1.get('/customer/statement', authApi, wrap(CA.statement));
v1.get('/customer/quick-booking', authApi, wrap(GAP.draftList));
v1.get('/customer/shipments/:id/milestones', authApi, wrap(CA.tracking));
v1.get('/customer/shipments/:id/live-location', authApi, wrap(CA.liveLocation));
v1.get('/customer/shipments/:id/eta', authApi, wrap(GAP.shipmentEta));
v1.post('/customer/shipments/:id/share', authApi, wrap(GAP.shipmentShare));
v1.get('/customer/shipments/:id/exception', authApi, wrap(GAP.shipmentException));
v1.get('/quotes/:id/submitted', authApi, wrap(QP.getQuote));
v1.get('/quotes/:id/negotiation', authApi, wrap(QP.getQuote));
v1.get('/quotes/:id/terms', authApi, wrap(GAP.quoteTerms));
v1.post('/quotes/:id/select-option', authApi, wrap(QP.acceptQuote));
v1.get('/payments/:id/receipt', authApi, wrap(QP.receipt));
v1.post('/auth/password/validate', wrap(GAP.passwordValidate));
v1.post('/addresses/validate', wrap(GAP.addressValidate));
v1.post('/auth/2fa/enable', authApi, wrap(GAP.twoFactor(true)));
v1.post('/auth/2fa/disable', authApi, wrap(GAP.twoFactor(false)));
v1.get('/customer/verification/submit', authApi, wrap(CA.getVerification));
for (const m of ['put', 'post', 'patch']) v1[m]('/customer/verification/submit', authApi, wrap(CA.submitVerification));
v1.get('/customer/profile/contact', authApi, wrap(CA.contact));
v1.get('/avatars/:file', wrap(DC.avatar));
v1.post('/customer/profile/photo/upload', authApi, wrap(DC.uploadPhoto));
v1.post('/customer/profile/photo', authApi, (req, res, next) => (req.is('multipart/form-data') ? wrap(DC.uploadPhoto)(req, res, next) : next()));
const rec = (kind, opt) => GAP.records(kind, opt);
const crud = (path, kind, opt) => { const r = rec(kind, opt); v1.get(path, authApi, wrap(r.list)); v1.post(path, authApi, wrap(r.create)); v1.get(`${path}/:id`, authApi, wrap(r.get)); v1.patch(`${path}/:id`, authApi, wrap(r.update)); v1.put(`${path}/:id`, authApi, wrap(r.update)); v1.delete(`${path}/:id`, authApi, wrap(r.remove)); };
const single = (path, kind, opt) => { const r = rec(kind, opt); v1.get(path, authApi, wrap(r.getOne)); for (const m of ['put', 'patch', 'post']) v1[m](path, authApi, wrap(r.putOne)); };
crud('/customer/contacts', 'contact', { fields: ['name', 'phone', 'email', 'role', 'company', 'address', 'city', 'notes'], required: ['name'] });
crud('/customer/data-requests', 'data_request', { fields: ['type', 'reason'], required: ['type'], status: 'Pending' });
crud('/service-requests', 'service_request', { fields: ['service', 'subject', 'description', 'origin', 'destination', 'phone'], required: ['description'], status: 'Pending' });
crud('/corporate/users', 'corporate_user', { fields: ['name', 'email', 'phone', 'role'], required: ['name', 'email'] });
crud('/corporate/branches', 'corporate_branch', { fields: ['name', 'city', 'country', 'address', 'contact_name', 'contact_phone'], required: ['name'] });
single('/customer/profile/emergency-contact', 'emergency_contact', { fields: ['name', 'phone', 'relationship'], required: ['name', 'phone'] });
single('/customer/profile/personal', 'profile_personal', { fields: ['first_name', 'last_name', 'date_of_birth', 'gender', 'nationality', 'id_number', 'job_title'] });
single('/customer/profile/photo', 'profile_photo', { fields: ['photo', 'url', 'photo_url'] });
single('/customer/verification/submit', 'verification_submission', { fields: ['document_ids', 'note'] });
v1.post('/routes/unsupported/request', authApi, wrap(rec('route_request', { fields: ['origin', 'destination', 'service', 'notes'], required: ['origin', 'destination'], status: 'Pending' }).create));
v1.post('/customer/shipments/:id/exception/respond', authApi, wrap(rec('shipment_exception', { fields: ['action', 'note'], required: ['action'], status: 'Responded' }).create));
v1.post('/customer/shipments/:id/delivery-failure', authApi, wrap(rec('delivery_failure', { fields: ['reason', 'note', 'reschedule_date'], required: ['reason'], status: 'Reported' }).create));
v1.patch('/customer/addresses/:id/default', authApi, wrap(GAP.setDefaultAddress));
v1.put('/customer/addresses/:id/default', authApi, wrap(GAP.setDefaultAddress));
v1.patch('/customer/addresses/:id/geo-point', authApi, wrap(GAP.setAddressGeo));
v1.put('/customer/addresses/:id/geo-point', authApi, wrap(GAP.setAddressGeo));
v1.post('/customer/addresses/:id/geo-point', authApi, wrap(GAP.setAddressGeo));
v1.get('/payments/credit', authApi, wrap(GAP.credit));
v1.get('/customer/documents', authApi, wrap(DC.documents));
v1.get('/quotes/:id/download-url', authApi, wrap(GAP.downloadQuote));
v1.get('/customer/invoices/:id/download-url', authApi, wrap(GAP.downloadInvoice));
v1.delete('/customer/notifications/:id', authApi, wrap(GAP.deleteNotification));
v1.post('/auth/register/corporate', limit, wrap(GAP.registerCorporate));
v1.get('/services', wrap(SC.list));
v1.get('/services/domestic_road_freight', wrap((req, res) => { req.params.id = 'domestic_road_freight'; return SC.show(req, res); }));
v1.get('/services/road', wrap((req, res) => { req.params.id = 'domestic_road_freight'; return SC.show(req, res); }));
v1.get('/services/:id', wrap(SC.show));
v1.get('/services/:id/sub-services', wrap(SC.subServices));
// Customer app: all scoped to the caller's own customer record (see CustomerAppController).
v1.get('/customer/profile', authApi, wrap(CA.profile));
v1.patch('/customer/profile', authApi, wrap(CA.updateProfile));
v1.get('/customer/dashboard', authApi, wrap(CA.dashboard));
v1.get('/customer/bookings/history', authApi, wrap(CA.bookings));   // full booking history; filter with ?status=
v1.post('/customer/quick-booking', authApi, wrap(CA.createBooking));
v1.get('/mobile/app-info', wrap(async (req, res) => { const sc = await require('../services/CrossBorderApp').supportContact(); ok(res, { name: 'ASHIA Logistics', api_version: 'v1', min_app_version: '1.0.0', maintenance: false, supported_languages: ['en', 'fr'], currency: 'XAF', support_email: sc.email || 'support@ashialogistics.com', support_phone: sc.phone }); }));
v1.get('/customer/bookings', authApi, wrap(CA.bookings));
v1.post('/customer/bookings', authApi, wrap(CA.createBooking));
v1.get('/customer/bookings/drafts', authApi, wrap(BF.listDrafts)); // must precede /:id
v1.get('/customer/bookings/:id', authApi, wrap(CA.booking));
require('./sharedTrips').customer(v1, authApi, wrap, async (req, id) => {
  const c = await CA.customerOf(req.apiUser); const [b] = /^\d+$/.test(id) ? await require('../models').sequelize.query('SELECT id FROM bookings WHERE id = :i AND customer_id = :c AND deleted_at IS NULL', { replacements: { i: id, c: c.id }, type: 'SELECT' }) : [];
  if (!b) throw new ApiError(404, 'Booking not found.'); return b;
});
v1.get('/customer/bookings/:id/shipment', authApi, wrap(CA.bookingShipment));
v1.get('/customer/shipments', authApi, wrap(CA.shipments));
v1.get('/customer/shipments/:id', authApi, wrap(CA.shipment));
v1.get('/customer/shipments/:id/pod', authApi, wrap(CA.pod));
v1.get('/shipments/track/:trackingNo', wrap(CA.trackByNumber));
v1.get('/shipments/:id/tracking', authApi, wrap(CA.tracking));
v1.get('/customer/invoices', authApi, wrap(CA.invoices));
v1.get('/customer/invoices/:id', authApi, wrap(CA.invoice));
v1.get('/customer/payments', authApi, wrap(CA.payments));
v1.get('/customer/account-statement', authApi, wrap(CA.statement));
// Booking flow (lookups + calculators public; drafts are customer-scoped).
v1.get('/meta/:key', wrap(BF.meta));
v1.get('/booking-meta/:key', wrap(BF.meta));
v1.get('/customer/booking-meta/:key', wrap(BF.meta));   // same lookups under the paths the app calls
// quote-only service catalogues ({code, name, label, description}); the same lists validate heavy.cargo_type, specialized.nature and bulk.bulk_type
for (const [path, key] of [['bulk-types', 'bulk-cargo-types'], ['heavy-cargo-types', 'heavy-cargo-types'], ['specialized-natures', 'cargo-options'], ['cargo-options', 'cargo-options'], ['handling-options', 'handling-options'], ['compliance-documents', 'compliance-documents']]) v1.get(`/booking/${path}`, wrap((req, res) => { req.params.key = key; return BF.meta(req, res); }));
v1.get('/service-availability', wrap(BF.availability));
v1.get('/partner-options', wrap(BF.partnerOptions));
v1.get('/customer/partner-options', authApi, wrap(BF.partnerOptions));
v1.put('/customer/bookings/drafts/:id/partner', authApi, wrap(BF.savePartner));
v1.post('/routes/calculate', wrap(BF.routeCalc));
v1.post('/parcel/quote', wrap(BF.parcelQuote));
v1.get('/routes/popular', wrap(BF.popularRoutes));
v1.post('/cargo/calculate', wrap(BF.cargoCalc));
v1.get('/vehicles/availability', wrap(BF.vehicleAvailability));
v1.get('/schedule/slots', wrap(BF.slots));
v1.post('/quotes/calculate', wrap(BF.quoteCalc));
v1.post('/customer/bookings/drafts', authApi, wrap(BF.createDraft));
v1.get('/customer/bookings/drafts/:id', authApi, wrap(BF.getDraft));
v1.patch('/customer/bookings/drafts/:id', authApi, wrap(BF.updateDraft));
v1.put('/customer/bookings/drafts/:id/cargo', authApi, wrap(BF.saveCargo));
v1.put('/customer/bookings/drafts/:id/parcel', authApi, wrap(BF.saveParcel));
v1.put('/customer/bookings/drafts/:id/warehouse', authApi, wrap(BF.saveWarehouse));
v1.put('/customer/bookings/drafts/:id/storage', authApi, wrap(BF.saveStorage));
v1.put('/customer/bookings/drafts/:id/vehicle', authApi, wrap(BF.saveVehicle));
v1.put('/customer/bookings/drafts/:id/schedule', authApi, wrap(BF.saveSchedule));
v1.put('/customer/bookings/drafts/:id/handling', authApi, wrap(BF.saveHandling));
v1.put('/customer/bookings/drafts/:id/additional-services', authApi, wrap(BF.saveAddons));
v1.get('/customer/household/catalogue', wrap(BF.householdCatalogue));
v1.put('/customer/bookings/drafts/:id/items', authApi, wrap(BF.saveItems));
v1.put('/customer/bookings/drafts/:id/access', authApi, wrap(BF.saveAccess));
v1.get('/customer/bookings/drafts/:id/estimate', authApi, wrap(BF.householdEstimate));
v1.get('/customer/bookings/drafts/:id/review', authApi, wrap(BF.review));
v1.post('/customer/bookings/drafts/:id/submit', authApi, wrap(BF.submit));
// Quotes, booking change requests, payments.
// Pricing engine (customer): estimate, compare, formal quotations (own only), PDF, accept / decline, convert to booking
v1.get('/pricing/meta', authApi, wrap(CP.meta)); v1.post('/pricing/estimate', authApi, wrap(CP.estimate)); v1.post('/pricing/compare', authApi, wrap(CP.compare));
v1.post('/pricing/quotations', authApi, wrap(CP.requestQuote)); v1.get('/pricing/quotations', authApi, wrap(CP.list)); v1.get('/pricing/quotations/:id', authApi, wrap(CP.get)); v1.get('/pricing/quotations/:id/pdf', authApi, wrap(CP.pdf));
v1.post('/pricing/quotations/:id/accept', authApi, wrap(CP.accept)); v1.post('/pricing/quotations/:id/decline', authApi, wrap(CP.decline)); v1.post('/pricing/quotations/:id/convert-to-booking', authApi, wrap(CP.convert));
v1.post('/quotes', authApi, wrap(QP.requestQuote));
v1.get('/quotes', authApi, wrap(QP.listQuotes)); v1.get('/customer/quotes', authApi, wrap(QP.listQuotes));
v1.get('/quotes/:id', authApi, wrap(QP.getQuote));
v1.get('/quotes/:id/options', authApi, wrap(QP.quoteOptions));
v1.post('/quotes/:id/negotiate', authApi, wrap(QP.negotiateQuote));
v1.post('/quotes/:id/accept', authApi, wrap(QP.acceptQuote));
v1.post('/quotes/:id/decline', authApi, wrap(QP.declineQuote));
v1.post('/quotes/:id/revision', authApi, wrap(QP.revisionQuote));
v1.post('/bookings/:id/cancel', authApi, wrap(QP.cancelBooking));
v1.post('/bookings/:id/modify', authApi, wrap(QP.modifyBooking));
v1.post('/bookings/:id/reschedule', authApi, wrap(QP.rescheduleBooking));
v1.get('/bookings/:id/change-requests', authApi, QP.changeRequests);
v1.patch('/bookings/:id/change-requests/:rid', authApi, QP.withdrawChange);
v1.delete('/bookings/:id/change-requests/:rid', authApi, QP.withdrawChange);
v1.get('/payments/methods', optionalAuth, wrap(QP.methods));
const WC = require('../controllers/Api/WalletController');
v1.get('/customer/wallet/transactions', authApi, wrap(WC.customer.transactions)); v1.post('/customer/wallet/test-topup', authApi, wrap(WC.customer.topup));
v1.get('/payments/mode', wrap(QP.mode));
v1.post('/payments/intents', authApi, wrap(QP.createIntent));
v1.post('/customer/bookings/:id/declarations', authApi, wrap(QP.declarations));
v1.post('/customer/bookings/:id/info-response', authApi, wrap(QP.infoResponse));
v1.get('/customer/bookings/:id/confirmation', authApi, wrap(QP.confirmation));
v1.get('/payments/:id', authApi, wrap(QP.getPayment));
v1.post('/payments/:id/retry', authApi, wrap(QP.retryPayment));
v1.get('/customer/payments/:id/receipt', authApi, wrap(QP.receipt));
// Notifications, support, international lookups.
v1.get('/customer/notifications', authApi, wrap(CS.notifications));
v1.get('/customer/notifications/unread-count', authApi, wrap(CS.unreadCount));
v1.patch('/customer/notifications/read-all', authApi, wrap(CS.markAllRead));
v1.patch('/notifications/:id/read', authApi, wrap(CS.markRead));
v1.post('/customer/devices', authApi, wrap(CS.registerDevice));
v1.delete('/customer/devices', authApi, wrap(CS.unregisterDevice));   // device from X-Device-Id / body / ?token=
v1.delete('/customer/devices/:deviceId', authApi, wrap((req, res) => { req.body = { ...(req.body || {}), device_id: req.params.deviceId }; return CS.unregisterDevice(req, res); }));
v1.get('/customer/tickets', authApi, wrap(CS.tickets));
v1.post('/customer/tickets', authApi, wrap(CS.createTicket));
v1.get('/customer/tickets/:id', authApi, wrap(CS.getTicket));
v1.post('/customer/tickets/:id/messages', authApi, wrap(CS.replyTicket));
v1.post('/customer/claims', authApi, wrap(CS.submitClaim));
v1.get('/customer/claims/:id', authApi, wrap(CS.getClaim));
v1.get('/customer/claims', authApi, wrap(CS.claims)); v1.post('/customer/claims/:id/evidence', authApi, wrap(CS.claimEvidence));
v1.post('/customer/tickets/:id/attachments', authApi, wrap(CS.attachTicket)); v1.post('/customer/tickets/:id/reopen', authApi, wrap(CS.reopenTicket)); v1.post('/customer/tickets/:id/feedback', authApi, wrap(CS.feedbackTicket));
v1.get('/customer/support/categories', authApi, CS.ticketCategories); v1.get('/customer/support/files/:id', authApi, wrap(CS.supportFile));
v1.get('/customer/complaints', authApi, wrap(CS.complaints)); v1.post('/customer/complaints', authApi, wrap(CS.createComplaint)); v1.get('/customer/complaints/:id', authApi, wrap(CS.getComplaint)); v1.post('/customer/complaints/:id/respond', authApi, wrap(CS.respondComplaint));
v1.get('/customer/refunds', authApi, wrap(CS.refunds)); v1.get('/customer/refunds/:id', authApi, wrap(CS.getRefund));
v1.get('/support/faq', wrap(CS.faq));
v1.get('/support/contact', wrap(CS.contact));
v1.use('/support', require('./supportDesk').api);   // staff Support & Claims API (bearer token, support permissions)
v1.get('/countries', wrap(IN.countries));
v1.get('/countries/transit-options', wrap(IN.transit));
v1.get('/countries/:code/cities', wrap(IN.cities));
v1.get('/service-requirements/documents', wrap(IN.documents));
v1.put('/customer/bookings/drafts/:id/customs', authApi, wrap(IN.saveCustoms));
v1.get('/warehouses', wrap(IN.warehouses));
// Account, documents/KYC, extras (completes the customer app).
v1.get('/auth/me', authApi, wrap(AC.me));
v1.post('/auth/otp/request', limit, wrap(C.otpSend));
v1.post('/auth/password/forgot', limit, wrap(C.forgotPassword));
v1.post('/auth/password/forgot/whatsapp', limit, wrap(AC.forgotWhatsapp));
v1.post('/auth/password/reset', limit, wrap(C.resetPassword));
v1.post('/auth/password/change', authApi, wrap(AC.changePassword));
v1.post('/auth/email/verification/send', limit, authApi, wrap(AC.emailSend));
v1.post('/auth/email/verification/resend', limit, authApi, wrap(AC.emailSend));
v1.get('/auth/email/verify/:token', limit, wrap(AC.emailConfirm));
v1.post('/auth/2fa/verify', limit, wrap(AC.verify2fa));
v1.patch('/customer/two-factor', authApi, wrap(AC.setTwoFactor));
v1.post('/auth/google', limit, wrap(AC.google));
v1.patch('/customer/settings/language', authApi, wrap(AC.saveLanguage));
v1.patch('/customer/settings/country', authApi, wrap(AC.saveCountry));
v1.patch('/customer/account-type', authApi, wrap(AC.saveAccountType));
v1.patch('/customer/profile/contact', authApi, wrap(AC.updateContact));
v1.post('/customer/profile/phone/verify', limit, authApi, wrap(AC.verifyAltPhone));
v1.patch('/customer/preferences', authApi, wrap(AC.savePreferences));
v1.patch('/customer/profile/preferences', authApi, wrap(AC.savePreferences));
v1.patch('/customer/notification-preferences', authApi, wrap(AC.saveNotificationPrefs));
v1.post('/customer/consents', authApi, wrap(AC.recordConsent));
v1.get('/customer/company', authApi, wrap(AC.getCompany));
v1.put('/customer/company', authApi, wrap(AC.saveCompany));
v1.put('/customer/company/registration', authApi, wrap(AC.saveRegistration));
v1.get('/customer/addresses', authApi, wrap(AC.addresses));
v1.post('/customer/addresses', authApi, wrap(AC.createAddress));
v1.get('/customer/addresses/:id', authApi, wrap(AC.getAddress));
v1.patch('/customer/addresses/:id', authApi, wrap(AC.updateAddress)); v1.put('/customer/addresses/:id', authApi, wrap(AC.updateAddress));
v1.delete('/customer/addresses/:id', authApi, wrap(AC.deleteAddress));
v1.get('/customer/payment-methods', authApi, wrap(AC.paymentMethods));
v1.post('/customer/payment-methods', authApi, wrap(AC.addPaymentMethod));
v1.delete('/customer/payment-methods/:id', authApi, wrap(AC.removePaymentMethod));
v1.get('/customer/sessions', authApi, wrap(AC.sessions));
v1.delete('/customer/sessions/:id', authApi, wrap(AC.terminateSession));
v1.post('/customer/account-closure', limit, authApi, wrap(AC.requestClosure));
v1.get('/customer/wallet', authApi, wrap(AC.wallet));
v1.get('/customer/kyc-requirements', authApi, wrap(DC.kycRequirements));
v1.get('/customer/kyc-documents', authApi, wrap(DC.kycDocuments));
v1.post('/customer/kyc-documents', authApi, wrap(DC.uploadKyc));
v1.post('/customer/kyc-documents/:id/replace', authApi, wrap(DC.replaceKyc));
v1.delete('/customer/kyc-documents/:id', authApi, wrap(DC.deleteKyc));
v1.get('/customer/verification', authApi, wrap(DC.verification));
v1.post('/customer/verification/resubmit', authApi, wrap(DC.resubmit));
v1.post('/customer/bookings/drafts/:id/photos', authApi, wrap(DC.draftPhotos));
v1.post('/customer/bookings/drafts/:id/documents', authApi, wrap(DC.draftDocuments));
v1.post('/customer/bookings/drafts/:id/compliance-documents', authApi, wrap(DC.draftComplianceDocuments));
v1.get('/customer/shipments/:id/documents', authApi, wrap(DC.shipmentDocuments));
v1.get('/customer/bookings/:id/download-url', authApi, wrap(DC.bookingDownloadUrl));
v1.get('/documents/:id/download-url', authApi, wrap(DC.documentDownloadUrl));
v1.post('/documents/share', authApi, wrap(DC.shareDocuments));
v1.get('/files/:token', wrap(DC.download));
v1.get('/mobile/config', wrap(C.appConfig));
v1.get('/mobile/onboarding', wrap(EX.onboarding));
v1.get('/languages', wrap(EX.languages));
for (const t of ['terms', 'privacy']) v1.get('/legal/' + t, wrap((req, res) => { req.params.type = t; return EX.legal(req, res); }));
v1.get('/legal/:type', wrap(EX.legal));
v1.get('/customer/dashboard/statistics', authApi, wrap(EX.stats));
v1.get('/customer/dashboard/statistics/trend', authApi, wrap(EX.trend));
v1.get('/customer/dashboard/statistics/service-breakdown', authApi, wrap(EX.serviceBreakdown));
v1.get('/customer/announcements', authApi, wrap(EX.announcements));
v1.get('/customer/refunds', authApi, wrap(EX.refunds));
v1.post('/customer/payments/:id/dispute', authApi, wrap(EX.dispute));
v1.post('/bookings/:id/confirm', authApi, wrap(EX.confirmBooking));
v1.get('/bookings/:id/cancellation-policy', authApi, wrap(EX.cancellationPolicy));
v1.get('/customer/bookings/:id/approval', authApi, wrap(EX.approval));
v1.patch('/customer/shipments/:id/delivery-instructions', authApi, wrap(EX.deliveryInstructions));
v1.get('/locations/search', wrap(EX.locationSearch));
v1.get('/locations/reverse-geocode', wrap(EX.reverseGeocode));
v1.post('/routes/international', wrap(EX.international));
v1.post('/service-availability', wrap(BF.availability));
// Finance & Accounting: own-records endpoints for the three apps + payment webhook (same database as the admin portal)
const FM = require('./financeMobile');
require('./airFreight').customer(v1, authApi);
v1.use('/customer/finance', FM.customer(authApi)); v1.use('/driver/finance', FM.driver(authApi)); v1.use('/partner/finance', FM.partner(authApi)); v1.use('/finance/webhooks', FM.webhook());
v1.use('/driver', require('./driver')(authApi, limit));
v1.use(require('./partner')(authApi, limit));
require('./parcel')(v1, authApi, limit);
// Bare base paths return an API index instead of 404.
const apiIndex = (req, res) => res.json({ success: true, data: { name: 'ASHIA Logistics API', version: 'v1', apps: { driver: '/api/v1/driver', customer: '/api/v1/customer', partner: '/api/v1/partner' } }, message: 'OK' });
router.all(['/', '/v1', '/v1/', '/v1/customer', '/v1/transporter', '/v1/partner'], apiIndex);
// ── CRM & Marketing (customer app + provider webhooks). Customers only ever see their own records; internal pipeline/audience data is never exposed.
const CRM = require('../services/Crm');
const { customerOf } = require('../controllers/Api/CustomerAppController');
const crmC = (fn) => wrap(async (req, res) => { const c = await customerOf(req.apiUser); try { return ok(res, await fn(req, c)); } catch (e) { if (e.status) throw new ApiError(e.status, e.message, e.errors || {}); throw e; } });
v1.post('/crm/enquiries', authApi, crmC((req, c) => CRM.enquiry(c, req.apiUser, req.body || {})));
v1.get('/crm/customer/enquiries', authApi, crmC((req, c) => CRM.customerEnquiries(c.id)));
v1.get('/crm/customer/promotional-offers', authApi, crmC((req, c) => CRM.customerOffers(c.id)));
v1.post('/crm/customer/promo/validate', authApi, crmC((req, c) => CRM.validateCode(req.body.code, { customer_id: c.id, amount: req.body.amount, service: req.body.service, scope: req.body.scope, origin: req.body.origin, destination: req.body.destination }))); // amount is the price being quoted; the discount is always computed on the server
v1.post('/crm/customer/promo/apply', authApi, crmC((req, c) => CRM.redeem(req.body.code, c.id, { type: req.body.type === 'quotation' ? 'quotation' : 'booking', id: Number(req.body.id) })));
v1.get('/crm/customer/communication-preferences', authApi, crmC((req, c) => CRM.prefsGet(c.id)));
v1.put('/crm/customer/communication-preferences', authApi, crmC((req, c) => CRM.prefsSet(c.id, req.body || {})));
v1.get('/crm/customer/communication-history', authApi, crmC((req, c) => CRM.customerHistory(c.id)));
// Gateway callback for smart-alert offers: the only place a payment becomes VERIFIED (shared secret, idempotent on gateway_ref). Body: { booking_id, gateway_ref, amount, status: 'success'|'failed' }
v1.post('/webhooks/offer-payment', wrap(async (req, res) => {
  const secret = process.env.OFFER_PAYMENT_WEBHOOK_SECRET; const got = String(req.get('X-Webhook-Secret') || '');
  const okSecret = secret && got.length === secret.length && require('node:crypto').timingSafeEqual(Buffer.from(got), Buffer.from(secret)); if (!okSecret) throw new ApiError(401, 'Invalid webhook signature.');
  const b = req.body || {}; const SA = require('../services/SmartAlert');
  try {
    if (String(b.status || 'success').toLowerCase() === 'success') await require('../services/FreightAdminSync').assertTransporterConfirmed(b.booking_id);
    return ok(res, String(b.status || 'success').toLowerCase() === 'success' ? await SA.recordVerifiedPayment(b.booking_id, b.gateway_ref, b.amount) : await SA.recordFailedPayment(b.booking_id, b.gateway_ref, b.amount)); } catch (e) { if (e.status) throw new ApiError(e.status, e.message); throw e; }
}));
v1.post('/crm/webhooks/:channel', wrap(async (req, res) => { // provider delivery callbacks; shared secret required
  const secret = process.env.CRM_WEBHOOK_SECRET; if (!secret || req.get('X-Webhook-Secret') !== secret) throw new ApiError(401, 'Invalid webhook signature.');
  const ch = { email: 'Email', sms: 'SMS', push: 'Push' }[req.params.channel]; if (!ch) throw new ApiError(404, 'Unknown channel.');
  try { return ok(res, await CRM.Comm.callback(ch, req.body || {})); } catch (e) { if (e.status) throw new ApiError(e.status, e.message); throw e; }
}));
router.use('/v1', v1);

router.use((req, res) => fail(req, res, 404, 'Route not found.', {}, 'NOT_FOUND'));
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof ApiError) return fail(req, res, err.status, err.message, err.fieldErrors, err.code);
  if (err.code === 'LIMIT_FILE_SIZE') return fail(req, res, 413, 'The file is too large (max 10 MB).', {}, 'PAYLOAD_TOO_LARGE');
  if (err.type === 'entity.parse.failed') return fail(req, res, 400, 'Malformed JSON body.', {}, 'BAD_REQUEST');
  if (err && /^Sequelize(UniqueConstraint|Validation)Error$/.test(err.name)) { const fe = {}; for (const x of err.errors || []) (fe[x.path || 'base'] = fe[x.path || 'base'] || []).push(err.name === 'SequelizeUniqueConstraintError' ? 'This value is already in use.' : x.message); console.error('[api error] ' + requestId(req) + ' ' + req.method + ' ' + req.originalUrl + ' :: ' + err.name + ' ' + Object.keys(fe).join(',')); return fail(req, res, 422, 'The given data was invalid.', fe, 'VALIDATION_ERROR'); }
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error(`[api error] ${requestId(req)} ${req.method} ${req.originalUrl} :: ${err && err.message}`, err);
  return fail(req, res, status, status >= 500 ? 'Server Error' : err.message, {});
});

module.exports = router;
