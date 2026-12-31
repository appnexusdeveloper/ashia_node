'use strict';
/** Air Freight routes for the four actors. Admin: /admin/api/air-freight (session + CSRF). Apps: /api/v1/{customer,partner,driver}/air-freight (bearer token). */
const path = require('node:path');
const express = require('express');
const config = require('../config');
const { ApiError, ok } = require('../utils/apiResponse');
const AF = require('../services/AirFreight');
const Ops = require('../services/AirFreightOps');
const Ctl = require('../services/AirFreightControl');
const C = require('../support/AirConfig');

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const body = (req) => ({ ...(req.body || {}), idempotency_key: (req.body && req.body.idempotency_key) || req.get('Idempotency-Key') || undefined });
const files = (req) => require('../services/CrossBorderApp').saveFiles(req, { scope: 'air' });
const sendDoc = async (req, res, actor) => { const d = await Ctl.documentFile(req.params.id, req.params.doc, actor); res.download(path.join(config.paths.storage, 'app', 'private', ...d.file_ref.split('/')), d.name || 'document'); };

/** action -> [service function, takes files] per actor. POST /shipments/:id/<action>. */
const CUSTOMER = { submit: [AF.submit], 'quote-decision': [AF.decideQuote], documents: [Ops.uploadDoc, true], 'trade-terms': [Ops.tradeTerms], 'change-request': [AF.changeRequest], 'authorised-collector': [AF.authoriseCollector], claims: [Ctl.openClaim, true], 'confirm-delivery': [Ops.confirmDelivery], 'payment-status': [(id) => AF.syncPayment(id)] };
const PARTNER = {
  response: [AF.respond], quote: [AF.providerQuote], confirm: [AF.confirmAssignment], 'airline-booking': [Ops.airlineBooking], waybills: [Ops.waybill], documents: [Ops.uploadDoc, true],
  'driver-assignment': [Ops.assignDriver], 'terminal-receipt': [Ops.terminalReceipt, true], acceptance: [Ops.acceptance, true], tender: [Ops.tender, true], 'flight-events': [Ops.flightEvent, true], reroute: [Ops.reroute],
  customs: [Ops.customs, true], release: [Ops.release, true], collection: [Ops.collection, true], 'agent-updates': [Ops.agentUpdate, true], exceptions: [Ctl.openException], charges: [Ctl.requestCharge, true], invoice: [Ctl.transporterInvoice],
};
/** Admin actions with the roles allowed (undefined = any international role with write access). */
const OPS = ['super_admin', 'operations_manager']; const MONEY = [...OPS, 'finance_manager']; const COMPLIANCE = [...OPS, 'customs_documentation_officer'];
const ADMIN = {
  review: [AF.review], 'specialist-review': [AF.specialistReview, false, COMPLIANCE], invite: [AF.invite], 'approve-quote': [AF.approveQuote, false, MONEY], credit: [AF.approveCredit, false, MONEY], cancel: [AF.cancel, false, OPS], refund: [AF.refund, false, MONEY],
  'document-review': [Ops.reviewDoc, false, COMPLIANCE], 'document-waiver': [Ops.waiveDoc, true, COMPLIANCE], kyc: [Ops.reviewKyc, false, COMPLIANCE], adjustment: [Ops.decideAdjustment, false, MONEY], 'destination-handler': [Ops.setHandler], 'trade-terms': [Ops.tradeTerms],
  customs: [Ops.customs, true, COMPLIANCE], reroute: [Ops.reroute, false, OPS], exceptions: [Ctl.openException], 'exception-update': [Ctl.updateException], 'charge-decision': [Ctl.decideCharge, false, MONEY], 'claim-decision': [Ctl.decideClaim, false, MONEY],
  settle: [Ctl.settle, false, MONEY], close: [Ctl.close, false, MONEY], override: [Ctl.override, false, OPS], split: [Ctl.split, false, OPS],
};

function actions(router, base, table, actorOf, guard = []) {
  for (const [name, [fn, withFiles, roles]] of Object.entries(table)) {
    router.post(`${base}/:id/${name}`, ...guard, wrap(async (req, res) => {
      const actor = await actorOf(req);
      if (roles && !roles.includes(req.user.role)) throw new ApiError(403, 'Your role cannot perform this action.');
      ok(res, await fn(req.params.id, actor, body(req), withFiles ? files(req) : undefined), 'Saved.');
    }));
  }
}

/* ---------------- admin ---------------- */
const admin = express.Router();
const adminActor = (req) => ({ role: 'admin', userId: req.user.id, name: req.user.name, finance: MONEY.includes(req.user.role) });
admin.use((req, res, next) => {
  const Access = require('../support/Access');
  if (!req.user) return res.status(401).json({ success: false, message: 'Sign in first.' });
  if (!Access.can(req.user, 'international') || (req.method !== 'GET' && !Access.canWrite(req.user))) return res.status(403).json({ success: false, message: 'You do not have access to Air Freight.' });
  return next();
});
admin.get('/dashboard', wrap(async (req, res) => { await AF.sweep(); ok(res, await Ctl.dashboard()); }));
admin.get('/shipments', wrap(async (req, res) => ok(res, await Ctl.listFor(adminActor(req), req.query))));
admin.get('/shipments/:id', wrap(async (req, res) => ok(res, await Ctl.detail(req.params.id, adminActor(req)))));
admin.get('/shipments/:id/documents/:doc/file', wrap((req, res) => sendDoc(req, res, adminActor(req))));
admin.get('/providers', wrap(async (req, res) => ok(res, await require('../services/AirFreightCore').q("SELECT id, name FROM transporters WHERE status = 'Active' AND deleted_at IS NULL ORDER BY name"))));
admin.get('/rules', wrap(async (req, res) => ok(res, await require('../services/AirFreightCore').currentRules())));
admin.post('/rules', wrap(async (req, res) => { if (!OPS.includes(req.user.role)) throw new ApiError(403, 'Only operations managers can publish rules.'); ok(res, await Ctl.publishRules(adminActor(req), body(req)), 'New rule version published.'); }));
actions(admin, '/shipments', ADMIN, adminActor);
admin.use((err, req, res, next) => (err && err.status ? require('../utils/apiResponse').fail(req, res, err.status, err.message, err.fieldErrors) : next(err)));

/* ---------------- customer app ---------------- */
function customer(v1, authApi) {
  const actorOf = async (req) => { const c = await require('../controllers/Api/CustomerAppController').customerOf(req.apiUser); return { role: 'customer', customerId: c.id, userId: req.apiUser.id, name: c.name }; };
  const base = '/customer/air-freight';
  v1.get(`${base}/options`, authApi, wrap(async (req, res) => { const r = await require('../services/AirFreightCore').currentRules(); ok(res, { scopes: C.SCOPES, incoterms: C.INCOTERMS, special_cargo: C.SPECIAL, rules_version: r.version, volumetric_divisor: r.data.volumetric_divisor, minimum_chargeable_kg: r.data.minimum_chargeable_kg }); }));
  v1.post(`${base}/shipments`, authApi, wrap(async (req, res) => ok(res, await AF.createBooking(await actorOf(req), body(req)), 'Request saved.', 201)));
  v1.get(`${base}/shipments`, authApi, wrap(async (req, res) => ok(res, await Ctl.listFor(await actorOf(req), req.query))));
  v1.get(`${base}/shipments/:id`, authApi, wrap(async (req, res) => ok(res, await Ctl.detail(req.params.id, await actorOf(req)))));
  v1.get(`${base}/shipments/:id/documents/:doc/file`, authApi, wrap(async (req, res) => sendDoc(req, res, await actorOf(req))));
  // ownership is checked before any customer action runs
  const own = wrap(async (req, res, next) => { const a = await actorOf(req); await Ctl.detail(req.params.id, a); next(); });
  actions(v1, `${base}/shipments`, CUSTOMER, actorOf, [authApi, own]);
}

/* ---------------- transporter app (sec = active, approved partner) ---------------- */
function partner(sec, H) {
  const actorOf = async (req) => { const t = await H.partnerOf(req); return { role: 'transporter', transporterId: t.id, userId: req.apiUser.id, name: t.name }; };
  const base = '/partner/air-freight';
  sec('get', `${base}/shipments`, async (req, res) => ok(res, await Ctl.listFor(await actorOf(req), req.query)));
  sec('get', `${base}/shipments/:id`, async (req, res) => ok(res, await Ctl.detail(req.params.id, await actorOf(req))));
  sec('get', `${base}/shipments/:id/documents/:doc/file`, async (req, res) => sendDoc(req, res, await actorOf(req)));
  for (const [name, [fn, withFiles]] of Object.entries(PARTNER)) {
    sec('post', `${base}/shipments/:id/${name}`, async (req, res) => ok(res, await fn(req.params.id, await actorOf(req), body(req), withFiles ? files(req) : undefined), 'Saved.'));
  }
}

/* ---------------- driver app (road legs only) ---------------- */
function driver(sec) {
  const actorOf = (req) => ({ role: 'driver', driverId: req.driver.id, userId: req.apiUser.id, name: req.driver.name });
  const H = require('../controllers/Api/DriverAppController');
  const me = async (req) => { await H.driverOf(req); return actorOf(req); };
  sec('get', '/air-freight/tasks', async (req, res) => ok(res, await Ctl.driverTasks(await me(req))));
  sec('get', '/air-freight/shipments/:id', async (req, res) => ok(res, await Ctl.detail(req.params.id, await me(req))));
  sec('post', '/air-freight/tasks/:id/events', async (req, res) => ok(res, await Ops.driverEvent(req.params.id, await me(req), body(req), files(req)), 'Saved.'));
}

/* quote / confirmation / payment time-outs */
if (!process.env.DISABLE_HEARTBEAT) setInterval(() => AF.sweep().catch((e) => console.error('[air] sweep:', e.message)), 5 * 60e3).unref();

module.exports = { admin, customer, partner, driver };
