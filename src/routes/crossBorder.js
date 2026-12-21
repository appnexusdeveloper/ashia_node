'use strict';
/** Cross-border admin JSON API, mounted at /admin/api/cross-border (session + CSRF + RBAC). */
const express = require('express');
const { auth } = require('../middleware/auth');
const portalAccess = require('../middleware/PortalAccess');
const Access = require('../support/Access');
const X = require('../services/CrossBorder');
const O = require('../services/CrossBorderOps');
const Q = require('../services/CrossBorderQuotes');
const CH = require('../services/CrossBorderCharges');
const ST = require('../services/CrossBorderSettlement');
const CT = require('../services/CrossBorderControl');
const PR = require('../services/CrossBorderProvider');
const DC = require('../services/CrossBorderDocs');
const EX = require('../services/CrossBorderExceptions');
const MS = require('../services/CrossBorderMaster');
const FL = require('../services/CrossBorderFlow');
const P = (perm) => FL.needPerm(perm);

const r = express.Router();
const wrap = (fn, status = 200) => async (req, res) => {
  try { res.status(status).json({ success: true, data: await fn(req) }); } catch (e) {
    const s = e.status || 500; if (s >= 500) console.error('[cross-border]', e);
    res.status(s).json({ success: false, message: s >= 500 ? 'Unexpected server error.' : e.message });
  }
};
r.use(auth, portalAccess, (req, res, next) => (Access.can(req.user, 'international') ? next() : res.status(403).json({ success: false, message: 'You do not have access to cross-border freight.' })));

// audit every state-changing action (pricing, customs, overrides, approvals) with before/after payload (secrets scrubbed by the IAM audit writer)
r.use((req, res, next) => { if (req.method === 'GET') return next(); const body = req.body; res.on('finish', () => { if (res.statusCode < 400) FL.audit(req.user, req, { action: `${req.method} ${req.baseUrl.replace('/admin/api/', '')}${req.path}`.slice(0, 120), type: 'cross_border', id: req.params.id || req.path, next: body, desc: `Cross-border ${req.method} ${req.path}` }); }); next(); });
r.get('/corridors', wrap((req) => X.corridors(req.query)));
r.get('/border-posts', wrap((req) => X.borderPosts(req.query)));
r.get('/permit-types', wrap(() => X.permitTypes()));
r.get('/countries', wrap(() => X.countries()));
r.get('/incoterms', wrap(() => X.incoterms()));
r.get('/charge-types', wrap(() => X.chargeTypes()));
r.get('/transfer-yards', wrap(() => X.transferYards()));
r.get('/document-requirements', wrap((req) => X.documentRequirements({ corridor: req.query.corridor, cargo: req.query.cargo })));
r.get('/status-log', wrap(() => X.statusLog()));
r.get('/corridors/:id/eligible-providers', wrap((req) => X.eligibleProviders(Number(req.params.id))));
r.post('/validate', wrap((req) => X.validateBooking(req.body || {})));
r.post('/corridors/:id/status', P('admin'), wrap((req) => X.setStatus('corridor', req.params.id, req.body.status, req.body.reason, req.user)));
r.post('/border-posts/:id/status', P('admin'), wrap((req) => X.setStatus('border_post', req.params.id, req.body.status, req.body.reason, req.user)));

r.get('/border-board', wrap(() => O.borderBoard()));
r.get('/shipments/:id/legs', wrap((req) => O.legs(req.params.id)));
r.post('/shipments/:id/legs', wrap((req) => O.addLeg(req.params.id, req.body || {}, req.user)));
r.get('/shipments/:id/customs-filings', wrap((req) => O.filings(req.params.id)));
r.post('/shipments/:id/customs-filings', P('customs'), wrap((req) => O.saveFiling(req.params.id, req.body || {}, req.user), 201));
r.patch('/shipments/:id/customs-filings/:fid', P('customs'), wrap((req) => O.saveFiling(req.params.id, req.body || {}, req.user, req.params.fid)));
r.get('/shipments/:id/events', wrap((req) => O.events(req.params.id)));
r.get('/shipments/:id/rejected-events', wrap((req) => O.rejected(req.params.id)));
r.post('/shipments/:id/events', (req, res, next) => FL.needPerm(['EXPORT_CLEARED', 'TRANSIT_CLEARED', 'IMPORT_CLEARED', 'POD_APPROVED'].includes(String((req.body || {}).type || '').toUpperCase()) ? 'customs' : 'border')(req, res, next), wrap(async (req) => (await O.recordEvent(req.params.id, req.body || {}, 'admin')).event, 201));
r.get('/shipments/:id/handover', wrap((req) => O.handoverOf(req.params.id)));
r.post('/shipments/:id/handover', P('border'), wrap((req) => O.planHandover(req.params.id, req.body || {}), 201));
r.get('/bookings/:id/quotes', wrap((req) => Q.versions(req.params.id)));
r.get('/bookings/:id/quote', wrap((req) => Q.adminView(req.params.id, req.query.version)));
r.post('/bookings/:id/quote', P('pricing'), wrap((req) => Q.create(req.params.id, req.body || {}, req.user), 201));
r.get('/bookings/:id/quote-questions', wrap((req) => Q.questions(req.params.id)));
r.post('/quote-questions/:qid/answer', P('pricing'), wrap((req) => Q.answer(req.params.qid, (req.body || {}).answer, req.user && (req.user.name || req.user.email))));
r.post('/bookings/:id/quote/:version/send', P('pricing'), wrap((req) => Q.send(req.params.id, req.params.version)));
r.get('/extra-charges/queue', wrap(() => CH.queue()));
r.get('/shipments/:id/extra-charges', wrap((req) => CH.list(req.params.id)));
r.post('/shipments/:id/extra-charges', wrap((req) => CH.request(req.params.id, req.body || {}, 'admin'), 201));
r.post('/extra-charges/:id/decision', P('admin'), wrap((req) => CH.decide(req.params.id, req.body || {}, req.user)));
r.get('/shipments/:id/pass-through', wrap((req) => CH.passThrough(req.params.id)));
r.post('/shipments/:id/pass-through', P('finance'), wrap((req) => CH.recordPassThrough(req.params.id, req.body || {}, req.user), 201));
r.post('/pass-through/:id/settle', P('finance'), wrap((req) => CH.settlePassThrough(req.params.id)));
r.get('/shipments/:id/payables', wrap((req) => ST.forShipment(req.params.id)));
r.post('/legs/:id/payable', P('finance'), wrap((req) => ST.createPayable(req.params.id), 201));
r.post('/legs/:id/provider-invoice', P('finance'), wrap((req) => ST.setInvoice(req.params.id, (req.body || {}).reference)));
r.get('/legs/:id/payout-blockers', wrap((req) => ST.blockers(req.params.id)));
r.post('/legs/:id/release-payout', P('finance'), wrap((req) => ST.release(req.params.id, req.user)));
r.get('/bookings/:id/fx-entries', wrap((req) => ST.fxEntries(req.params.id)));
r.post('/fx-entries/:id/reverse', P('finance'), wrap((req) => ST.reverseFx(req.params.id, (req.body || {}).reason, req.user)));
const EXT = require('../services/CrossBorderExtra');
r.get('/review-queue', wrap(() => EXT.reviewQueue()));
r.get('/extra-alerts', wrap(() => EXT.alerts()));
r.get('/shipments/:id/alternative-border-posts', wrap((req) => EXT.alternativePosts(req.params.id)));
r.get('/shipments/:id/checklist', wrap((req) => EXT.checklist(req.params.id)));
r.post('/shipments/:id/hold-reason', P('border'), wrap((req) => EXT.setHold(req.params.id, (req.body || {}).reason, (req.body || {}).share)));
r.post('/documents/:id/owner', P('customs'), wrap((req) => EXT.assignDocOwner(req.params.id, (req.body || {}).owner_id)));
r.post('/legs/:id/closure-review', P('finance'), wrap((req) => EXT.reviewLegClosure(req.params.id, (req.body || {}).approve !== false, (req.body || {}).reason)));
r.post('/exceptions/:id/resolve', P('border'), wrap((req) => EXT.resolveException(req.params.id, (req.body || {}).note, req.user && req.user.email)));
r.get('/fx-settings', wrap(() => EXT.fxSettings()));
r.post('/fx-settings', P('finance'), wrap((req) => EXT.saveFxSetting(req.body || {})));
r.get('/shipments/:id/signing-key', P('admin'), wrap((req) => ({ key: EXT.tripKey(req.params.id) })));
r.get('/shipments/:id/trip', wrap((req) => EXT.tripView(req.params.id)));
r.get('/alerts', wrap(() => CT.alerts()));
r.get('/bookings/:id/closure-blockers', wrap((req) => CT.closureBlockers(req.params.id)));
r.post('/bookings/:id/close', P('admin'), wrap((req) => CT.closeBooking(req.params.id, req.user)));
// provider compliance review, sourcing, assignment
r.get('/travel-documents', wrap((req) => PR.travelDocuments(req.query.status)));
r.get('/review/pending', wrap(() => PR.pendingReview()));
r.post('/review/:kind/:id', P('admin'), wrap((req) => PR.review(req.params.kind, req.params.id, (req.body || {}).decision, (req.body || {}).reason)));
r.get('/providers/:id/compliance', wrap((req) => PR.myCompliance(req.params.id)));
r.get('/bookings/:id/recommended-providers', wrap((req) => PR.recommend(req.params.id)));
r.post('/bookings/:id/invite', P('pricing'), wrap((req) => PR.invite(req.params.id, req.body || {}, req.user), 201));
r.get('/bookings/:id/provider-quotes', wrap((req) => PR.compare(req.params.id)));
r.post('/legs/:id/offer', P('pricing'), wrap((req) => PR.offerLeg(req.params.id, req.body || {})));
// documents + screening
r.get('/document-queue', wrap(() => DC.queue()));
r.get('/bookings/:id/documents', wrap((req) => DC.checklist(req.params.id, { cargo: req.query.cargo })));
r.post('/bookings/:id/documents', P('customs'), wrap((req) => DC.upload(req.params.id, req.body || {}, 'admin'), 201));
r.post('/documents/:id/review', P('customs'), wrap((req) => DC.reviewDoc(req.params.id, req.body || {}, req.user)));
r.get('/compliance-list', wrap(() => DC.list()));
r.post('/compliance-list', P('customs'), wrap((req) => DC.addListEntry(req.body || {}), 201));
r.get('/bookings/:id/compliance', wrap((req) => DC.checks(req.params.id)));
r.post('/bookings/:id/compliance/cargo', P('customs'), wrap((req) => DC.cargoCheck(req.params.id, req.user, (req.body || {}).stage === 'assignment' ? 'assignment' : 'request')));
r.post('/bookings/:id/compliance/parties', P('customs'), wrap((req) => DC.screenParties(req.params.id, req.body || {}, req.user)));
// exceptions, ETA, cancellation, delivery, FX
r.get('/shipments/:id/waiting-due', wrap((req) => EX.waitingDue(req.params.id)));
r.get('/shipments/:id/eta', wrap((req) => EX.eta(req.params.id)));
r.post('/shipments/:id/eta/recompute', P('border'), wrap((req) => EX.recomputeEta(req.params.id)));
r.get('/shipments/:id/exceptions', wrap((req) => EX.exceptions(req.params.id)));
r.post('/shipments/:id/exceptions', P('border'), wrap((req) => EX.adminAction(req.params.id, req.body || {}, req.user), 201));
r.post('/shipments/:id/delivery', wrap((req) => EX.recordDelivery(req.params.id, (req.body || {}).lines, req.user), 201));
r.post('/bookings/:id/cancel', P('admin'), wrap((req) => EX.cancel(req.params.id, req.body || {}, req.user)));
r.post('/bookings/:id/payment-fx', P('finance'), wrap((req) => EX.recordPaymentFx(req.params.id, req.body || {}), 201));
r.post('/tick', P('admin'), wrap(() => EX.tick()));
// master data CRUD (writes need the 'write' ability)
const canWrite = (req, res, next) => (Access.canWrite(req.user) ? next() : res.status(403).json({ success: false, message: 'Read-only access.' }));
r.get('/master/meta', wrap(() => MS.meta()));
r.get('/master/:entity', wrap((req) => MS.list(req.params.entity)));
r.post('/master/:entity', canWrite, wrap((req) => MS.save(req.params.entity, null, req.body), 201));
r.put('/master/:entity/:id', canWrite, wrap((req) => MS.save(req.params.entity, req.params.id, req.body)));
r.delete('/master/:entity/:id', canWrite, wrap((req) => MS.remove(req.params.entity, req.params.id)));
r.get('/handover-signatures/:id', wrap(async (req) => (await require('../models').sequelize.query('SELECT giver_signature, receiver_signature FROM xb_leg_handovers WHERE shipment_id = :s ORDER BY id DESC LIMIT 1', { replacements: { s: req.params.id }, type: 'SELECT' }))[0] || null));
r.get('/shipments/:id/consignment-note', async (req, res) => { try { const n = await FL.consignmentNote(req.params.id); res.type('html').send(n.html); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.status ? e.message : 'Unexpected server error.' }); } });
r.get('/documents/:id/url', wrap(async (req) => { await FL.logAccess(req.user, req, 'document', req.params.id, 'url'); return { url: FL.signUrl(req.params.id), expires_in: 300 }; }));
r.get('/driver-docs/:id/reveal', P('customs'), wrap((req) => PR.revealDriverDoc(req.params.id, req.user, req)));
r.get('/bookings/:id/invoices', wrap((req) => require('../models').sequelize.query('SELECT l.kind, l.ref_id, i.id, i.number, i.amount, i.paid, i.currency, i.due_on FROM xb_invoice_links l JOIN invoices i ON i.id = l.invoice_id WHERE l.booking_id = :b ORDER BY l.id', { replacements: { b: req.params.id }, type: 'SELECT' })));
r.post('/purge-expired', P('admin'), wrap(() => EX.retentionSweep()));
r.get('/data-access-log', P('admin'), wrap(() => require('../models').sequelize.query('SELECT * FROM xb_data_access_log ORDER BY id DESC LIMIT 200', { type: 'SELECT' })));
r.get('/hs-codes', wrap((req) => require('../models').sequelize.query('SELECT code, description FROM xb_hs_codes WHERE code LIKE :q OR LOWER(description) LIKE :d ORDER BY code LIMIT 20', { replacements: { q: String(req.query.q || '') + '%', d: '%' + String(req.query.q || '').toLowerCase() + '%' }, type: 'SELECT' })));

module.exports = r;
