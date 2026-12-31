'use strict';
/** Load Marketplace JSON API (session + CSRF). Mounted at /admin/marketplace-api before the generic /admin/{module}/{screen} routes. Static routes precede /:id routes. */
const express = require('express');
const { auth } = require('../middleware/auth');
const portalAccess = require('../middleware/PortalAccess');
const Access = require('../support/Access');
const H = require('../services/MarketplaceHub');
const r = express.Router();
const body = (req) => req.body || {};
const wrap = (fn, status = 200) => async (req, res) => {
  try { const data = await fn(req, res); if (!res.headersSent) res.status(status).json({ success: true, data }); } catch (e) {
    const s = e.status || e.statusCode || 500;
    let rid = null; if (s >= 500) { rid = 'mk_' + require('crypto').randomBytes(4).toString('hex'); console.error('[marketplace-api]', rid, req.method, req.originalUrl, e); try { const fs = require('fs'); const p = require('path').join(__dirname, '..', '..', 'storage', 'logs', 'marketplace-api.log'); fs.appendFileSync(p, `${new Date().toISOString()} ${rid} ${req.method} ${req.originalUrl} body=${JSON.stringify(req.body || {})}${'\n'}${e && e.stack}${e && e.sql ? '\nSQL: ' + e.sql : ''}${e && e.parent && e.parent.message ? '\nDB: ' + e.parent.message : ''}${'\n\n'}`); } catch (_) { /* logging must never mask the response */ } }
    if (!res.headersSent) res.status(s).json({ success: false, message: s >= 500 ? 'Something went wrong. Please try again.' : (e.message || 'Request failed.'), request_id: rid || undefined, errors: e.errors || undefined });
  }
};
r.use(auth, portalAccess, (req, res, next) => (Access.can(req.user, 'marketplace') ? next() : res.status(403).json({ success: false, message: 'You do not have access to the Load Marketplace.' })));
r.param('id', (req, res, next, id) => (/^\d+$/.test(id) ? next() : res.status(404).json({ success: false, message: 'Record not found.' })));
const U = (req) => req.user;

r.get('/reference', wrap(() => H.reference()));
r.get('/geo', wrap((req) => H.geo(req.query.country, req.query.state)));
r.get('/reference-rate', wrap((req) => H.referenceRate(req.query.origin, req.query.destination)));
r.get('/dashboard/statistics', wrap((req) => H.dashboard(U(req), req.query)));
r.get('/dashboard/activities', wrap((req) => H.activities(U(req), req.query)));
r.get('/documents/:id', async (req, res) => { try { const d = await H.document(U(req), req.params.id); res.download(d.path, d.name); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); } });
r.post('/uploads', wrap((req) => H.uploadSupport(U(req), (req.files || []).find((f) => f.fieldname === 'file') || (req.files || [])[0]), 201));
r.get('/uploads/:file', async (req, res) => { try { const d = await H.supportFile(U(req), req.params.file); res.download(d.path, d.name); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); } });
r.delete('/documents/:id', wrap((req) => H.deleteDocument(U(req), req.params.id)));

r.get('/loads', wrap((req) => H.listLoads(U(req), req.query)));
r.post('/loads', wrap((req) => H.createLoad(U(req), body(req)), 201));
r.get('/available-loads', wrap((req) => H.listLoads(U(req), req.query, { available: true })));
r.get('/available-loads/:id', wrap(async (req) => { const a = await H.actor(U(req)); const d = await H.loadDetail(req.params.id, a); await H.refresh(); return d; }));
r.get('/loads/:id', wrap(async (req) => H.loadDetail(req.params.id, await H.actor(U(req)))));
r.put('/loads/:id', wrap((req) => H.updateLoad(U(req), req.params.id, body(req))));
r.patch('/loads/:id/publish', wrap((req) => H.publish(U(req), req.params.id)));
r.patch('/loads/:id/unpublish', wrap((req) => H.unpublish(U(req), req.params.id, body(req).reason)));
r.post('/loads/:id/submit-review', wrap((req) => H.submitReview(U(req), req.params.id)));
r.post('/loads/:id/cancel', wrap((req) => H.cancel(U(req), req.params.id, body(req).reason)));
r.post('/loads/:id/duplicate', wrap((req) => H.duplicate(U(req), req.params.id), 201));
r.get('/loads/:id/history', wrap((req) => H.publicationHistory(U(req), req.params.id)));
r.post('/loads/:id/documents', wrap((req) => H.uploadDocument(U(req), req.params.id, body(req).doc_type, (req.files || []).find((f) => f.fieldname === 'file') || (req.files || [])[0]), 201));
r.post('/loads/:id/favourite', wrap((req) => H.favourite(U(req), req.params.id, true)));
r.delete('/loads/:id/favourite', wrap((req) => H.favourite(U(req), req.params.id, false)));
r.get('/loads/:id/eligibility', wrap((req) => H.checkEligibility(U(req), req.params.id, req.query.transporter_id, req.query.vehicle_capacity ? { vehicle_capacity: req.query.vehicle_capacity, vehicle_type: req.query.vehicle_type } : null)));

r.get('/loads/:id/bids', wrap((req) => H.listBids(U(req), { ...req.query, load_id: req.params.id })));
r.post('/loads/:id/bids', wrap((req) => H.submitBid(U(req), req.params.id, body(req)), 201));
r.get('/loads/:id/compare-bids', wrap((req) => H.compare(U(req), req.params.id, req.query)));
r.post('/loads/:id/shortlist-bids', wrap((req) => H.shortlist(U(req), req.params.id, body(req).bid_ids, body(req).remove ? false : true)));
r.post('/loads/:id/preferred-bid', wrap((req) => H.selectPreferred(U(req), req.params.id, body(req).bid_id)));
r.post('/loads/:id/start-evaluation', wrap((req) => H.markReviewed(U(req), req.params.id)));
r.post('/loads/:id/award', wrap((req) => H.award(U(req), req.params.id, body(req)), 201));
r.get('/loads/:id/awards', wrap((req) => H.loadAwards(U(req), req.params.id)));
r.get('/loads/:id/assignment-history', wrap((req) => H.assignmentHistory(U(req), req.params.id)));
r.get('/loads/:id/bookings', wrap((req) => H.bookingsOf(U(req), req.params.id)));
r.get('/loads/:id/shipments', wrap((req) => H.shipmentsOf(U(req), req.params.id)));
r.get('/transporters/:id/profile', wrap((req) => H.transporterProfile(U(req), req.params.id)));

// quotations on road bookings (bidding flow): listed beside marketplace bids; a transporter sees only their own
r.get('/road-quotations', wrap(async (req) => { const a = await H.actor(U(req)); if (a.kind === 'shipper') return []; const rows = await require('../services/SmartAlert').allQuotations(); return a.kind === 'transporter' ? rows.filter((x) => String(x.transporter_id) === String(a.transporter_id)) : rows; }));
r.get('/bids', wrap((req) => H.listBids(U(req), req.query)));
r.get('/bids/:id', wrap((req) => H.bidDetail(U(req), req.params.id)));
r.put('/bids/:id', wrap((req) => H.editBid(U(req), req.params.id, body(req))));
r.post('/bids/:id/withdraw', wrap((req) => H.withdrawBid(U(req), req.params.id, body(req).reason)));
r.post('/bids/:id/reject', wrap((req) => H.rejectBid(U(req), req.params.id, body(req).reason)));
r.get('/bids/:id/negotiations', wrap(async (req) => { const b = await H.bidDetail(U(req), req.params.id); return b.negotiation; }));
r.post('/bids/:id/counteroffers', wrap((req) => H.counteroffer(U(req), req.params.id, body(req)), 201));

r.get('/negotiations', wrap((req) => H.listNegotiations(U(req), req.query)));
r.post('/counteroffers/:id/accept', wrap((req) => H.acceptOffer(U(req), req.params.id, body(req))));
r.post('/counteroffers/:id/reject', wrap((req) => H.rejectOffer(U(req), req.params.id, body(req))));
r.post('/counteroffers/:id/withdraw', wrap((req) => H.withdrawOffer(U(req), req.params.id, body(req))));
r.post('/counteroffers/:id/respond', wrap((req) => H.respondOffer(U(req), req.params.id, body(req))));

r.get('/awards', wrap((req) => H.listAwards(U(req), req.query)));
r.get('/awards/:id', wrap((req) => H.awardDetail(U(req), req.params.id)));
r.post('/awards/:id/approve', wrap((req) => H.approveAward(U(req), req.params.id, body(req))));
r.post('/awards/:id/link', wrap((req) => H.relink(U(req), req.params.id)));
r.post('/awards/:id/reject', wrap((req) => H.rejectAward(U(req), req.params.id, body(req).reason)));
r.post('/awards/:id/cancel', wrap((req) => H.cancelAward(U(req), req.params.id, body(req).reason)));
r.post('/awards/:id/reassign', wrap((req) => H.reassign(U(req), req.params.id, body(req)), 201));
r.get('/awards/:id/history', wrap((req) => H.awardHistory(U(req), req.params.id)));
r.get('/awards/:id/confirmation', async (req, res) => { try { const c = await H.confirmationText(U(req), req.params.id); res.set('Content-Disposition', `attachment; filename="${c.filename}"`).type('text/plain').send(c.text); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); } });

// unknown API paths are real 404s (JSON), never redirected
r.use((req, res) => res.status(404).json({ success: false, message: 'Endpoint not found.' }));
module.exports = r;
