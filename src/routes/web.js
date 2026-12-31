'use strict';
/**
 * Port of routes/web.php - identical URLs, names, middleware and registration ORDER (Laravel matches first-registered-wins).
 * Every route is also recorded in routes/registry.js (name -> uri) for route().
 *
 * Middleware mapping: 'auth' => middleware/auth.js#auth; PortalAccess => middleware/PortalAccess.js;
 * 'can.do:x' => middleware/EnsureAbility.js; 'throttle:N,M' => middleware/throttle.js.
 * (PortalAccess is applied per route, not per group, because it reads req.params.module - Express params exist only on the matched route.)
 */
const express = require('express');
const registry = require('./registry');
const { auth } = require('../middleware/auth');
const portalAccess = require('../middleware/PortalAccess');
const ensureAbility = require('../middleware/EnsureAbility');
const throttle = require('../middleware/throttle');
const notFound = require('../middleware/notFound');

const AuthController = require('../controllers/AuthController');
const ScreenController = require('../controllers/ScreenController');
const DatasetController = require('../controllers/Api/DatasetController');

/** Controllers owned by another agent: loaded lazily so a missing/broken module only affects its own routes. */
function lazy(modPath) {
  let mod = null;
  const load = () => { if (!mod) mod = require(modPath); return mod; };
  return new Proxy({}, { get: (_, action) => (req, res, next) => { const c = load(); if (typeof c[action] !== 'function') throw new Error(`${modPath}.${action} is not implemented`); return c[action](req, res, next); } });
}
const DataController = lazy('../controllers/DataController');
const WorkflowController = lazy('../controllers/WorkflowController');

const router = express.Router();

const toExpress = (uri) => uri.replace(/\{(\w+)\}/g, ':$1');
const bind = (c, action) => (req, res, next) => c[action](req, res, next);

/**
 * @param methods  'GET' | 'POST' | ...
 * @param uri      Laravel-style URI ({param})
 * @param name     route name (or null)
 * @param handlers middleware... then the final handler
 */
function route(method, uri, name, ...handlers) {
  registry.add({ name, methods: [method], uri, middleware: handlers.length > 1 ? handlers.slice(0, -1).map((h) => h.name || 'mw') : [] });
  const tag = (req, res, next) => { req.route_name = name; next(); };
  router[method.toLowerCase()](toExpress(uri), tag, ...handlers);
}

const view = (name, locals) => (req, res) => res.render(name, typeof locals === 'function' ? locals(req) : (locals || {}));

// ── Step 1: Authentication & secure access
registry.add({ name: null, methods: ['GET'], uri: '/' });
router.get('/', (req, res) => res.redirect(registry.to('/login', req)));                          // Route::redirect('/', '/login')
route('GET', '/login', 'login', view('auth/login'));
route('POST', '/login', 'login.post', bind(AuthController, 'login'));
route('POST', '/logout', 'logout', bind(AuthController, 'logout'));
// Route::middleware('auth')->group(...)
route('GET', '/2fa', '2fa', auth, bind(AuthController, 'twoFactor'));
route('POST', '/2fa', '2fa.verify', auth, throttle(10, 1, '2fa.verify'), bind(AuthController, 'verifyTwoFactor'));
route('POST', '/2fa/resend', '2fa.resend', auth, throttle(3, 1, '2fa.resend'), bind(AuthController, 'resendTwoFactor'));
route('GET', '/forgot-password', 'forgot', view('auth/forgot'));
route('POST', '/forgot-password', 'password.email', throttle(5, 1, 'password.email'), bind(AuthController, 'sendResetLink'));
route('GET', '/reset-password', 'reset', view('auth/reset'));
route('GET', '/reset-password/{token}', 'password.reset', (req, res) => res.render('auth/reset', { token: req.params.token, email: req.query.email === undefined ? null : req.query.email }));
route('POST', '/reset-password', 'password.update', throttle(5, 1, 'password.update'), bind(AuthController, 'resetPassword'));
route('GET', '/session-expired', 'expired', view('auth/expired'));
route('GET', '/access-denied', 'denied', view('auth/denied'));

// Campaign tracking link (public): records the first click, then forwards to the landing page.
router.get('/t/:code', async (req, res, next) => {
  try { const to = await require('../services/Campaigns').click(req.params.code); return to ? res.redirect(to) : next(); } catch (e) { return next(e); }
});

require('../policies/MasterAbilities'); require('../services/MasterItems').sync().catch(() => {}); setInterval(() => require('../services/MasterItems').sync().catch(() => {}), 60000).unref();
// ── Portal screens (data-driven; see src/support/screens)
const A = [auth, portalAccess];                     // Route::prefix('admin')->middleware(['auth', PortalAccess::class])
route('POST', '/admin/data/{ds}', 'data.store', ...A, ensureAbility('write'), bind(DataController, 'store'));
route('PUT', '/admin/data/{ds}/{id}', 'data.update', ...A, ensureAbility('write'), bind(DataController, 'update'));
route('DELETE', '/admin/data/{ds}/{id}', 'data.destroy', ...A, ensureAbility('delete'), bind(DataController, 'destroy'));
route('POST', '/admin/form/{module}/{screen}', 'form.submit', ...A, ensureAbility('write'), bind(DataController, 'form'));
route('GET', '/admin/export/dataset/{ds}', 'export.dataset', ...A, bind(DataController, 'exportDataset'));
route('GET', '/admin/export/screen/{module}/{screen}', 'export.screen', ...A, bind(DataController, 'exportScreen'));
route('POST', '/admin/block', 'block.save', ...A, ensureAbility('write'), bind(DataController, 'block'));
route('POST', '/admin/action', 'action.log', ...A, bind(DataController, 'action'));
route('POST', '/admin/toggle', 'toggle', ...A, ensureAbility('admin'), bind(DataController, 'toggle'));
// International Agents JSON API: mounted before the generic /admin/api/{ds} dataset route (its root listing would otherwise be shadowed)
require('./parcelAdmin')(router, auth, portalAccess);   // before the generic /admin/{module}/{screen}
router.use('/admin/api/international-agents', require('./intlAgents'));
router.use('/admin/api/vendors', require('./vendors'));
router.use('/admin/api/cross-border', require('./crossBorder'));
router.use('/admin/api/air-freight', require('./airFreight').admin);
route('GET', '/admin/api/{ds}/options', 'api.options', ...A, bind(DatasetController, 'options'));
route('GET', '/admin/api/{ds}', 'api.index', ...A, bind(DatasetController, 'index'));
// Route::prefix('workflow')->name('workflow.')
route('GET', '/admin/driver-reviews/data', 'driver.reviews.data', ...A, bind(require('../controllers/DriverReviewController'), 'index'));
route('POST', '/admin/driver-payouts/{id}', 'driver.payout', ...A, ensureAbility('write'), bind(require('../controllers/DriverReviewController'), 'payout'));
route('GET', '/admin/kyc-documents/{id}/file', 'kyc.file', ...A, bind(require('../controllers/KycReviewController'), 'file'));
route('POST', '/admin/kyc-documents/{id}/decision', 'kyc.decide', ...A, ensureAbility('write'), bind(require('../controllers/KycReviewController'), 'decide'));
route('POST', '/admin/partner-reviews/{id}/decision', 'partner.reviews.decide', ...A, ensureAbility('write'), bind(require('../controllers/DriverReviewController'), 'partnerDecide'));
route('POST', '/admin/driver-reviews/{id}/decision', 'driver.reviews.decide', ...A, ensureAbility('write'), bind(require('../controllers/DriverReviewController'), 'decide'));
route('GET', '/admin/master/currencies/data', 'currency.data', ...A, bind(require('../controllers/CurrencyAdminController'), 'list'));
route('GET', '/admin/master/currencies/{code}/history', 'currency.history', ...A, bind(require('../controllers/CurrencyAdminController'), 'history'));
route('POST', '/admin/master/currencies/save', 'currency.save', ...A, ensureAbility('master_finance'), bind(require('../controllers/CurrencyAdminController'), 'save'));
route('POST', '/admin/master/currencies/base', 'currency.base', ...A, ensureAbility('master_finance'), bind(require('../controllers/CurrencyAdminController'), 'base'));
route('GET', '/admin/master/geography/{kind}/data', 'geo.data', ...A, bind(require('../controllers/GeoAdminController'), 'data'));
route('POST', '/admin/master/geography/countries/{code}/toggle', 'geo.country.toggle', ...A, ensureAbility('write'), bind(require('../controllers/GeoAdminController'), 'toggleCountry'));
route('GET', '/admin/master/geography/{kind}/export', 'geo.export', ...A, bind(require('../controllers/GeoAdminController'), 'exportCsv'));
route('POST', '/admin/master/geography/{kind}/import', 'geo.import', ...A, ensureAbility('write'), bind(require('../controllers/GeoAdminController'), 'importCsv'));
require('../services/MasterSync').sync().catch(() => {}); setInterval(() => require('../services/MasterSync').sync().catch(() => {}), 60000).unref();
route('POST', '/admin/master/geography/states/save', 'geo.state.save', ...A, ensureAbility('write'), bind(require('../controllers/GeoAdminController'), 'saveState'));
route('POST', '/admin/master/geography/cities/save', 'geo.city.save', ...A, ensureAbility('write'), bind(require('../controllers/GeoAdminController'), 'saveCity'));
route('POST', '/admin/master/geography/{kind}/{id}/toggle', 'geo.toggle', ...A, ensureAbility('write'), bind(require('../controllers/GeoAdminController'), 'toggle'));
route('GET', '/admin/master/lookup/{what}', 'mi.lookup', ...A, bind(require('../controllers/MasterItemsController'), 'lookup'));
route('GET', '/admin/master/items/{slug}/data', 'mi.data', ...A, bind(require('../controllers/MasterItemsController'), 'data'));
route('GET', '/admin/master/items/{slug}/{id}', 'mi.show', ...A, bind(require('../controllers/MasterItemsController'), 'show'));
route('POST', '/admin/master/items/{slug}/save', 'mi.save', ...A, ensureAbility('write'), bind(require('../controllers/MasterItemsController'), 'save'));
route('POST', '/admin/master/items/{slug}/{id}/toggle', 'mi.toggle', ...A, ensureAbility('write'), bind(require('../controllers/MasterItemsController'), 'toggle'));
route('DELETE', '/admin/master/items/{slug}/{id}', 'mi.remove', ...A, ensureAbility('delete'), bind(require('../controllers/MasterItemsController'), 'remove'));
route('POST', '/admin/master/notifications/{key}/save', 'mc.ev.save', ...A, ensureAbility('master_system'), bind(require('../controllers/MasterConfigController'), 'saveEvent'));
route('POST', '/admin/master/notifications/{key}/preview', 'mc.ev.preview', ...A, bind(require('../controllers/MasterConfigController'), 'previewEvent'));
route('POST', '/admin/master/notifications/{key}/test', 'mc.ev.test', ...A, ensureAbility('master_system'), bind(require('../controllers/MasterConfigController'), 'testEvent'));
route('POST', '/admin/master/languages/save', 'mc.lang.save', ...A, ensureAbility('write'), bind(require('../controllers/MasterConfigController'), 'saveLanguage'));
route('POST', '/admin/master/translations/save', 'mc.tr.save', ...A, ensureAbility('write'), bind(require('../controllers/MasterConfigController'), 'saveTranslation'));
route('POST', '/admin/master/translations/import', 'mc.tr.import', ...A, ensureAbility('write'), bind(require('../controllers/MasterConfigController'), 'importTranslations'));
route('DELETE', '/admin/master/translations/{lang}/{key}', 'mc.tr.del', ...A, ensureAbility('write'), bind(require('../controllers/MasterConfigController'), 'deleteTranslation'));
route('GET', '/admin/master/translations/{lang}/export', 'mc.tr.export', ...A, bind(require('../controllers/MasterConfigController'), 'exportTranslations'));
route('POST', '/admin/master/settings/save', 'mc.set.save', ...A, ensureAbility('master_system'), bind(require('../controllers/MasterConfigController'), 'saveSettings'));
route('POST', '/admin/master/settings/{key}/reset', 'mc.set.reset', ...A, ensureAbility('master_system'), bind(require('../controllers/MasterConfigController'), 'resetSetting'));
route('POST', '/admin/master/partner-options/save', 'partner.options.save', ...A, ensureAbility('write'), bind(require('../controllers/PartnerOptionsAdminController'), 'save'));
route('POST', '/admin/master/partner-options/{id}/disable', 'partner.options.disable', ...A, ensureAbility('write'), bind(require('../controllers/PartnerOptionsAdminController'), 'remove'));
route('GET', '/admin/push/devices', 'push.devices', ...A, bind(require('../controllers/PushAdminController'), 'devices'));
route('POST', '/admin/push/settings', 'push.settings', ...A, ensureAbility('master_system'), bind(require('../controllers/PushAdminController'), 'saveSettings'));
route('POST', '/admin/push/test-token', 'push.test.token', ...A, ensureAbility('master_system'), bind(require('../controllers/PushAdminController'), 'testToken'));
route('POST', '/admin/push/test-device', 'push.test.device', ...A, ensureAbility('master_system'), bind(require('../controllers/PushAdminController'), 'testDevice'));
route('POST', '/admin/push/test', 'push.test', ...A, ensureAbility('master_system'), bind(require('../controllers/PushAdminController'), 'test'));
route('POST', '/admin/workflow/bookings', 'workflow.booking.store', ...A, bind(WorkflowController, 'storeBooking'));
route('POST', '/admin/workflow/bookings/{booking}/approve', 'workflow.booking.approve', ...A, bind(WorkflowController, 'approveBooking'));
route('GET', '/admin/workflow/dispatch/ready', 'workflow.dispatch.ready', ...A, bind(WorkflowController, 'readyForDispatch'));
route('POST', '/admin/workflow/shipments/{shipment}/dispatch', 'workflow.shipment.dispatch', ...A, bind(WorkflowController, 'dispatch'));
route('POST', '/admin/workflow/shipments/{shipment}/status', 'workflow.shipment.status', ...A, bind(WorkflowController, 'status'));
const SO = require('../controllers/OrdersController').staff;
route('GET', '/admin/orders-api/trade/dashboard', 'ord.trade.dash', ...A, SO.tradeDashboard);
route('GET', '/admin/orders-api/business/dashboard', 'ord.biz.dash', ...A, SO.businessDashboard);
route('GET', '/admin/orders-api/trade', 'ord.trade.list', ...A, SO.listTrade);
route('POST', '/admin/orders-api/trade', 'ord.trade.create', ...A, SO.createTrade);
route('GET', '/admin/orders-api/trade/{id}', 'ord.trade.get', ...A, SO.getTrade);
route('PATCH', '/admin/orders-api/trade/{id}', 'ord.trade.update', ...A, SO.updateTrade);
route('POST', '/admin/orders-api/trade/{id}/stage', 'ord.trade.stage', ...A, SO.stageTrade);
route('POST', '/admin/orders-api/trade/{id}/reject', 'ord.trade.reject', ...A, SO.rejectTrade);
route('POST', '/admin/orders-api/trade/{id}/container', 'ord.trade.container', ...A, SO.containerTrade);
route('POST', '/admin/orders-api/trade/{id}/freight', 'ord.trade.freight', ...A, SO.freightTrade);
route('POST', '/admin/orders-api/trade/{id}/customs', 'ord.trade.customs', ...A, SO.customsTrade);
route('POST', '/admin/orders-api/trade/{id}/documents', 'ord.trade.doc', ...A, SO.uploadTradeDoc);
route('POST', '/admin/orders-api/documents/{id}/verify', 'ord.doc.verify', ...A, SO.verifyDoc);
route('GET', '/admin/orders-api/documents/{id}/file', 'ord.doc.file', ...A, SO.downloadDoc);
route('GET', '/admin/orders-api/business/customers', 'ord.biz.customers', ...A, SO.listProfiles);
route('POST', '/admin/orders-api/business/customers', 'ord.biz.customer.create', ...A, SO.businessCustomer);
route('PUT', '/admin/orders-api/business/customers/{id}', 'ord.biz.customer.update', ...A, SO.updateProfile);
route('GET', '/admin/orders-api/business/customers/{id}', 'ord.biz.customer.get', ...A, SO.profileDetail);
route('POST', '/admin/orders-api/business/customers/{id}/status', 'ord.biz.customer.status', ...A, SO.profileStatus);
route('POST', '/admin/orders-api/business/customers/{id}/credit', 'ord.biz.customer.credit', ...A, SO.profileCredit);
route('GET', '/admin/orders-api/business/categories', 'ord.biz.cat.list', ...A, SO.bizCategories);
route('POST', '/admin/orders-api/business/categories', 'ord.biz.cat.create', ...A, SO.bizCategorySave);
route('POST', '/admin/orders-api/business/categories/{id}', 'ord.biz.cat.update', ...A, SO.bizCategorySave);
route('GET', '/admin/orders-api/business/customers/{id}/contacts', 'ord.biz.contact.list', ...A, SO.bizContacts);
route('POST', '/admin/orders-api/business/customers/{id}/contacts', 'ord.biz.contact.add', ...A, SO.bizContactSave);
route('POST', '/admin/orders-api/business/customers/{id}/contacts/{child}', 'ord.biz.contact.update', ...A, SO.bizContactSave);
route('POST', '/admin/orders-api/business/customers/{id}/contacts/{child}/delete', 'ord.biz.contact.delete', ...A, SO.bizContactDelete);
route('GET', '/admin/orders-api/business/customers/{id}/addresses', 'ord.biz.addr.list', ...A, SO.bizAddresses);
route('POST', '/admin/orders-api/business/customers/{id}/addresses', 'ord.biz.addr.add', ...A, SO.bizAddressSave);
route('POST', '/admin/orders-api/business/customers/{id}/addresses/{child}', 'ord.biz.addr.update', ...A, SO.bizAddressSave);
route('POST', '/admin/orders-api/business/customers/{id}/addresses/{child}/delete', 'ord.biz.addr.delete', ...A, SO.bizAddressDelete);
route('GET', '/admin/orders-api/business/customers/{id}/documents', 'ord.biz.doc.list', ...A, SO.bizDocuments);
route('POST', '/admin/orders-api/business/customers/{id}/documents', 'ord.biz.doc.add', ...A, SO.bizDocumentAdd);
route('POST', '/admin/orders-api/business/documents/{doc}/verify', 'ord.biz.doc.verify', ...A, SO.bizDocumentVerify);
route('GET', '/admin/orders-api/business/documents/{doc}/file', 'ord.biz.doc.file', ...A, SO.bizDocumentFile);
route('GET', '/admin/orders-api/business/reports', 'ord.biz.reports', ...A, SO.bizReport);
route('GET', '/admin/orders-api/business/reminders', 'ord.biz.reminders', ...A, SO.bizReminders);
route('POST', '/admin/orders-api/business/reminders/send', 'ord.biz.reminders.send', ...A, SO.bizRemind);
route('GET', '/admin/orders-api/transport', 'ord.tr.list', ...A, SO.listTransport);
route('POST', '/admin/orders-api/transport', 'ord.tr.create', ...A, SO.createTransport);
route('GET', '/admin/orders-api/transport/{id}', 'ord.tr.get', ...A, SO.getTransport);
route('PATCH', '/admin/orders-api/transport/{id}', 'ord.tr.update', ...A, SO.updateTransport);
route('POST', '/admin/orders-api/transport/{id}/stage', 'ord.tr.stage', ...A, SO.stageTransport);
route('POST', '/admin/orders-api/transport/{id}/reject', 'ord.tr.reject', ...A, SO.rejectTransport);
route('POST', '/admin/orders-api/transport/{id}/charges', 'ord.tr.charges', ...A, SO.chargesTransport);
route('POST', '/admin/orders-api/transport/{id}/payments', 'ord.tr.pay', ...A, SO.payTransport);
route('GET', '/admin/orders-api/transport/{id}/receipts/{no}', 'ord.tr.receipt', ...A, SO.receiptTransport);
route('POST', '/admin/orders-api/transport/{id}/trips', 'ord.tr.trip', ...A, SO.tripCreate);
route('POST', '/admin/orders-api/rules', 'ord.rules.create', ...A, SO.createRule);
route('POST', '/admin/orders-api/rules/{id}/toggle', 'ord.rules.toggle', ...A, SO.toggleRule);
route('POST', '/admin/orders-api/customs/{id}/submit', 'ord.customs.submit', ...A, SO.submitCustoms);
route('POST', '/admin/orders-api/compliance/vehicle/{id}', 'ord.comp.vehicle', ...A, SO.vehicleCompliance);
route('POST', '/admin/orders-api/compliance/driver/{id}', 'ord.comp.driver', ...A, SO.driverCompliance);
route('POST', '/admin/orders-api/transport/{id}/trips/{trip}/status', 'ord.tr.trip.status', ...A, SO.tripStatus);
const SF = lazy('../controllers/StaffFreightController');
route('POST', '/admin/workflow/bookings/{id}/review', 'workflow.booking.review', ...A, bind(SF, 'review'));
route('POST', '/admin/workflow/bookings/{id}/quotation', 'workflow.booking.quotation', ...A, bind(SF, 'quotation'));
route('POST', '/admin/quotes/{id}/price', 'admin.quote.price', ...A, async (req, res, next) => {
  try {
    const Access = require('../support/Access'); if (!(await Access.can(req.user, 'pricing'))) return res.status(403).json({ message: 'Forbidden.' });
    res.json(await require('../services/QuotePricing').price(parseInt(req.params.id, 10) || 0, req.body || {}, req.user));
  } catch (e) { if (e.status) return res.status(e.status).json({ message: e.message, errors: e.errors || {} }); next(e); }
});
route('POST', '/admin/quotes/{id}/offer', 'admin.quote.offer', ...A, async (req, res, next) => {
  try {
    const Access = require('../support/Access'); if (!(await Access.can(req.user, 'pricing'))) return res.status(403).json({ message: 'Forbidden.' });
    res.json(await require('../services/QuotePricing').respondOffer(parseInt(req.params.id, 10) || 0, req.body || {}, req.user));
  } catch (e) { if (e.status) return res.status(e.status).json({ message: e.message, errors: e.errors || {} }); next(e); }
});
route('POST', '/admin/workflow/customs/{id}', 'workflow.customs.update', ...A, bind(SF, 'customs'));
route('POST', '/admin/workflow/shipments/{id}/milestone', 'workflow.shipment.milestone', ...A, bind(SF, 'milestone'));
route('POST', '/admin/workflow/shipments/{id}/location', 'workflow.shipment.location', ...A, bind(SF, 'location'));
route('GET', '/customer', 'customer.app', (req, res) => res.sendFile(require('path').join(__dirname, '../../public/customer-app/index.html')));
route('POST', '/admin/workflow/shipments/{shipment}/deliver', 'workflow.shipment.deliver', ...A, bind(WorkflowController, 'deliver'));
route('GET', '/admin/workflow/shipments/{shipment}/pod', 'workflow.shipment.pod', ...A, bind(WorkflowController, 'pod'));
route('GET', '/admin/workflow/shipments/{shipment}/tracking', 'workflow.shipment.tracking', ...A, bind(WorkflowController, 'tracking'));
route('POST', '/admin/workflow/devices', 'workflow.device.register', ...A, bind(WorkflowController, 'registerDevice'));
route('POST', '/admin/workflow/loads', 'workflow.load.store', ...A, bind(WorkflowController, 'postLoad'));
route('POST', '/admin/workflow/loads/{load}/bids', 'workflow.load.bid', ...A, bind(WorkflowController, 'placeBid'));
route('POST', '/admin/workflow/loads/{load}/award/{bid}', 'workflow.load.award', ...A, bind(WorkflowController, 'awardLoad'));
route('POST', '/admin/workflow/loads/{load}/cancel', 'workflow.load.cancel', ...A, bind(WorkflowController, 'cancelLoad'));
route('POST', '/admin/workflow/bids/{bid}/counter', 'workflow.bid.counter', ...A, bind(WorkflowController, 'counterBid'));
route('POST', '/admin/workflow/bids/{bid}/reject', 'workflow.bid.reject', ...A, bind(WorkflowController, 'rejectBid'));
// Shipments Management: JSON API + create / edit / detail pages (registered before the generic /admin/{module}/{screen})
router.use('/admin/shipments-api', require('./shipmentOps'));
const SP = (mode) => (req, res, next) => ScreenController.shipmentPage(req, res, next, mode);
route('GET', '/admin/shipments/all-shipments/new', 'shipments.create', ...A, ensureAbility('write'), SP('create'));
route('GET', '/admin/shipments/all-shipments/{id}/edit', 'shipments.edit', ...A, ensureAbility('write'), SP('edit'));
route('GET', '/admin/shipments/shipment-details/{id}', 'shipments.show', ...A, SP('detail'));
// Bookings & Requests: JSON API + detail / edit pages (registered before the generic /admin/{module}/{screen})
router.use('/admin/bookings-api', require('./bookingOps'));
router.use('/admin/smart-alert-api', require('./smartAlert'));
const BP = (mode) => (req, res, next) => ScreenController.bookingPage(req, res, next, mode);
route('GET', '/admin/bookings/booking-details/{id}', 'bookings.show', ...A, BP('detail'));
route('GET', '/admin/bookings/create-booking/{id}/edit', 'bookings.edit', ...A, ensureAbility('write'), BP('edit'));
// Customers & Corporate: JSON API + list / new / detail / edit pages (registered before the generic /admin/{module}/{screen})
router.use('/admin/customers-api', require('./customerMgmt'));
const CP = (mode) => (req, res, next) => ScreenController.customersPage(req, res, next, mode);
route('GET', '/admin/customers/{slug}/new', 'customers.create', ...A, ensureAbility('write'), CP('new'));
route('GET', '/admin/customers/{slug}/{id}/edit', 'customers.edit', ...A, ensureAbility('write'), CP('edit'));
route('GET', '/admin/customers/{slug}/{id}', 'customers.show', ...A, CP('detail'));
// Import & Export Management JSON API
router.use('/admin/ie-api', require('./ieOps'));
// Transporters & Fleet Partners JSON API (registered before the generic /admin/{module} routes)
router.use('/admin/fp-api', require('./fleetPartners'));
// Fleet & Vehicles JSON API + vehicle detail page (registered before the generic /admin/{module}/{screen})
router.use('/admin/vehicles-api', require('./vehicleOps'));
route('GET', '/admin/fleet/all-vehicles/{id}', 'fleet.show', ...A, (req, res, next) => ScreenController.fleetPage(req, res, next));
// Driver Administration JSON API (registered before the generic /admin/{module}/{screen} routes)
router.use('/admin/driver-api', require('./driverAdmin'));
// Dispatch & Allocation JSON API (mounted before the generic /admin/{module}/{screen} routes).
router.use('/admin/dispatch-api', require('./dispatchOps'));
// Smart Warehouse Management JSON API used by the portal screens (session + CSRF; permissions enforced in the services)
router.use('/admin/wms/api', require('./wms').build((req, res, next) => {
  if (!req.user || !req.user.is_active) return res.status(401).json({ success: false, error: { code: 'UNAUTHENTICATED', message: 'Sign in again.' } });
  req.expectsJson = () => true; req.wmsUser = req.user; return next();
}));
// Load Marketplace: JSON API + detail / edit pages (registered before the generic /admin/{module}/{screen})
router.use('/admin/marketplace-api', require('./marketplaceOps'));
const MP = (mode) => (req, res, next) => ScreenController.marketplacePage(req, res, next, mode);
route('GET', '/admin/marketplace/available-loads/{id}', 'marketplace.load', ...A, MP('load'));
route('GET', '/admin/marketplace/create-load/{id}/edit', 'marketplace.edit', ...A, MP('edit'));
route('GET', '/admin/marketplace/load-awards/{id}', 'marketplace.award', ...A, MP('award'));
// International Freight: JSON API + list / new / detail / edit pages (registered before the generic /admin/{module}/{screen})
router.use('/admin/api/international-freight', require('./intlFreight'));
const IP = (mode) => (req, res, next) => ScreenController.intlPage(req, res, next, mode);
route('GET', '/admin/international/new-booking', 'intl.newbooking', ...A, (req, res, next) => ScreenController.intlNewBooking(req, res, next));
route('GET', '/admin/international/cross-border-road', 'intl.crossborder', ...A, async (req, res, next) => {
  try { const Portal = require('../support/Portal'); const m = await Portal.module('international'); const sc = await Portal.screen('international', 'cross-border-road');
    if (!require('../support/Access').can(req.user, 'international')) return res.status(403).render('auth/denied', { code: 403 });
    return res.render('screens/cross_border', { module: 'international', mod: m, slug: 'cross-border-road', screen: sc, dash: null, mode: 'list', sid: null, auth_user: req.user }); } catch (e) { return next(e); }
});
route('GET', '/admin/international/{slug}', 'intl.list', ...A, IP('list'));
route('GET', '/admin/international/{slug}/new', 'intl.create', ...A, ensureAbility('write'), IP('create'));
route('GET', '/admin/international/{slug}/{id}', 'intl.show', ...A, IP('detail'));
route('GET', '/admin/international/{slug}/{id}/edit', 'intl.edit', ...A, ensureAbility('write'), IP('edit'));
const IE = (mode) => (req, res, next) => ScreenController.iePage(req, res, next, mode);
route('GET', '/admin/trade/order/{id}', 'trade.order', ...A, IE('order'));
route('GET', '/admin/trade/shipment/{id}', 'trade.shipment', ...A, IE('shipment'));
// Branches & Regions: JSON API + detail page (registered before the generic /admin/{module}/{screen})
router.use('/admin/branches-api', require('./branchOps'));
// International Agents: JSON API + detail/new pages (before the generic /admin/{module}/{screen})
route('GET', '/admin/agents/agent-onboarding/new', 'agents.new', ...A, (req, res, next) => ScreenController.agentsPage(req, res, next, 'new'));
route('GET', '/admin/agents/{slug}/{id}', 'agents.show', ...A, (req, res, next) => ScreenController.agentsPage(req, res, next, 'detail'));
route('GET', '/admin/vendors/vendor-directory/{id}', 'vendors.show', ...A, (req, res, next) => ScreenController.vendorsPage(req, res, next));
route('GET', '/admin/branches/branch-directory/{id}', 'branches.show', ...A, (req, res, next) => ScreenController.branchPage(req, res, next));
route('GET', '/admin/search', 'search', ...A, bind(ScreenController, 'search'));
route('GET', '/admin/notifications/read', 'notifications.read', ...A, async (req, res) => {
  const q = req.query || {}; const safe = (v) => /^[a-z0-9-]+$/i.test(String(v || ''));
  const sigs = [...(q.sig ? [q.sig] : []), ...(q.all ? [].concat(q.all) : [])].map((g) => String(g).slice(0, 300));
  req.session.read_notes = req.session.read_notes || {};
  const uid = (req.user && req.user.id) || 0; const now = new Date();
  for (const g of sigs) {
    req.session.read_notes[g] = true;
    // Persist per user so read state survives server restarts / new sessions.
    try {
      const key = `notif_read.${uid}.${require('node:crypto').createHash('sha1').update(g).digest('hex')}`;
      await require('../models').sequelize.query('INSERT INTO portal_settings (key, value, created_at, updated_at) VALUES (:k, :v, :t, :t) ON CONFLICT (key) DO UPDATE SET value=:v, updated_at=:t', { replacements: { k: key, v: true, t: now } });
    } catch (e) { /* session copy still applies */ }
  }
  if (/^\/admin\/[a-z0-9\/-]+(\?[a-z0-9_=&-]*)?(#[a-z0-9_-]+)?$/i.test(String(q.u || ''))) return res.redirect(String(q.u));
  if (safe(q.m) && safe(q.s)) return res.redirect(`/admin/${q.m}/${q.s}`);
  return res.redirect('/admin/dashboard/business-alerts');
});
// Live bell: the same partial the top bar renders, re-fetched by public/shared/live-notifications.js so new alerts appear without a page reload.
route('GET', '/admin/notifications/bell', 'notifications.bell', ...A, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  return res.render('partials/bell', { auth_user: req.user });
});
// Newest customer bookings awaiting review (polled by public/shared/new-booking-alert.js to ring the alarm + pop the dialog)
route('GET', '/admin/notifications/new-bookings', 'notifications.newBookings', ...A, async (req, res) => {
  try {
    const rows = await require('../models').sequelize.query(
      `SELECT b.id, b.number, b.service, b.origin, b.destination, b.created_at, c.name AS customer
         FROM bookings b LEFT JOIN customers c ON c.id = b.customer_id
        WHERE b.deleted_at IS NULL AND b.status IN ('Pending', 'Submitted')
        ORDER BY b.id DESC LIMIT 10`, { type: 'SELECT' });
    let quotes = [];
    try { quotes = await require('../models').sequelize.query(
      "SELECT q.id, q.number, q.service, q.route, q.created_at, c.name AS customer FROM quotations q LEFT JOIN customers c ON c.id = q.customer_id WHERE q.deleted_at IS NULL AND q.status IN ('Pending', 'Under Review') ORDER BY q.id DESC LIMIT 10", { type: 'SELECT' }); } catch (e) { /* quotes optional */ }
    // Transporter-side events that need an admin (quotation submitted/revised, pre-trip inspection submitted, booking accepted, extra charge, bidding closed ...): written to action_log by SmartAlert.notifyAdmins; newest first, id is the cursor.
    let tquotes = [];
    try {
      const logs = await require('../models').sequelize.query("SELECT id, label, context, created_at FROM action_log WHERE page = 'smart-alert' AND event = 'admin_attention' AND label NOT IN ('Transporter assigned', 'Provider document expiring') ORDER BY id DESC LIMIT 10", { type: 'SELECT' });
      const ids = [...new Set(logs.map((r) => (/\(booking (\d+)\)\s*$/.exec(r.context || '') || [])[1]).filter(Boolean))];
      const nums = {}; if (ids.length) for (const b of await require('../models').sequelize.query(`SELECT id, number FROM bookings WHERE id IN (${ids.map(Number).join(',')})`, { type: 'SELECT' })) nums[String(b.id)] = b.number;
      const Bd = require('../services/Bidding'); const isQuote = (r) => /quotation/i.test(r.label || ''); const revs = await Promise.all(logs.map((r) => { const m = /\(booking (\d+)\)\s*$/.exec(r.context || ''); return m && /^New transporter quotation/i.test(r.label || '') ? Bd.revisionFor(m[1], r.context, r.created_at) : null; }));
      tquotes = logs.map((r, i) => { const m = /\(booking (\d+)\)\s*$/.exec(r.context || ''); const bid = m ? m[1] : null; const rv = revs[i]; const anchor = /inspection/i.test(r.label || '') ? '#sa-insp' : isQuote(r) ? '#bid-card' : ''; return { id: Number(r.id), kind: r.label || 'Update', number: bid ? (nums[bid] || ('#' + bid)) : '', customer: String(r.context || '').replace(/\s*\(booking \d+\)\s*$/, '').replace(/\s*\[q\d+v\d+\]/, '') || 'A transporter', service: 'Open the booking to review', route: '', created_at: r.created_at, url: bid ? `/admin/bookings/booking-details/${bid}${rv ? `?quotation=${rv.quotation_id}&version=${rv.version}` : ''}${anchor}` : '/admin/bookings/all-bookings' }; });
    } catch (e) { /* optional */ }
    res.set('Cache-Control', 'no-store');
    return res.json({
      tq_max_id: tquotes.length ? Math.max(...tquotes.map((r) => r.id)) : 0,
      tquotes,
      quote_max_id: quotes.length ? Math.max(...quotes.map((r) => Number(r.id))) : 0,
      quotes: quotes.map((r) => ({ id: Number(r.id), kind: 'Quote request', number: r.number, service: r.service, customer: r.customer || 'Customer', route: r.route || '', created_at: r.created_at, url: `/admin/pricing/quotation-approval/${r.id}` })),
      max_id: rows.length ? Math.max(...rows.map((r) => Number(r.id))) : 0,
      items: rows.map((r) => ({ id: Number(r.id), number: r.number, service: r.service, customer: r.customer || 'Customer', route: [r.origin, r.destination].filter(Boolean).join(' → '), created_at: r.created_at, url: `/admin/bookings/booking-details/${r.id}` })),
    });
  } catch (e) { return res.json({ max_id: 0, items: [] }); }
});
route('GET', '/admin', 'admin.root',(req, res) => res.redirect('/admin/dashboard'));
route('GET', '/admin/dashboard', 'dashboard', ...A, bind(ScreenController, 'dashboard'));
route('GET', '/admin/{module}', 'module', ...A, bind(ScreenController, 'module'));
route('GET', '/admin/{module}/{screen}', 'screen', ...A, bind(ScreenController, 'show'));

// Route::fallback(fn () => response()->view('auth.denied', ['code' => 404], 404))
// Warehouse mobile app (installable PWA, public shell; all data calls need the API Bearer token)
router.get('/warehouse-app', (req, res) => res.sendFile(require('node:path').join(require('../config').paths.public, 'wms-app', 'index.html')));
router.get('/wms-app/sw.js', (req, res) => { res.set('Service-Worker-Allowed', '/'); res.type('js').sendFile(require('node:path').join(require('../config').paths.public, 'wms-app', 'sw.js')); });
router.use(notFound);

module.exports = router;
