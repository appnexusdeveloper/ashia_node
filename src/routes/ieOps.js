'use strict';
/** Import & Export Management JSON API (session + CSRF). Mounted at /admin/ie-api before the generic /admin/{module}/{screen} routes. */
const express = require('express');
const { auth } = require('../middleware/auth');
const portalAccess = require('../middleware/PortalAccess');
const Access = require('../support/Access');
const S = require('../services/IeOps');
const S2 = require('../services/IeOps2');
const S3 = require('../services/IeOps3');
const r = express.Router();
const wrap = (fn, status = 200) => async (req, res) => {
  try { const data = await fn(req, res); if (!res.headersSent) res.status(status).json({ success: true, data }); } catch (e) {
    const s = e.status || e.statusCode || (e.name === 'SequelizeUniqueConstraintError' ? 409 : 500); if (s >= 500) console.error('[ie-api]', e);
    if (!res.headersSent) res.status(s).json({ success: false, message: s >= 500 ? 'Something went wrong. Please try again.' : (e.message || 'Request failed.'), errors: e.fieldErrors || e.errors || undefined });
  }
};
const deny = (res, m) => res.status(403).json({ success: false, message: m });
r.use(auth, portalAccess, (req, res, next) => (Access.can(req.user, 'trade') ? next() : deny(res, 'You do not have access to Import & Export Management.')));
r.use((req, res, next) => (req.method === 'GET' || Access.canWrite(req.user) ? next() : deny(res, 'Your role is read-only.')));
r.param('id', (req, res, next, id) => (/^\d+$/.test(id) ? next() : res.status(404).json({ success: false, message: 'Record not found.' })));
const b = (req) => req.body || {}; const U = (req) => req.user; const file = (req) => (req.files || [])[0];
const base = '/';
// International Agents integration: eligible import/export/customs agents by country, mode and service
r.get('/eligible-agents', wrap((req) => require('../services/IntlAgents').eligibleFor(req.query)));
r.get('/dashboard', wrap(() => S.dashboard()));
r.get('/audit-logs', wrap((req) => S.auditLog(req.query)));
r.get('/orders', wrap((req) => S.listOrders(req.query)));
r.get('/orders/:id', wrap((req) => S.orderDetail(req.params.id)));
r.put('/orders/:id/items', wrap((req) => S.saveItems(req.params.id, b(req), U(req))));
r.get('/orders/:id/checklist', wrap(async (req) => (await S.orderDetail(req.params.id)).checklist));
r.get('/documents/:id/file', async (req, res) => { try { const own = ['transit', 'freight'].includes(req.query.owner) ? req.query.owner : req.query.owner === 'trade' ? 'trade' : 'clearance'; const d = own === 'trade' ? await S2.tradeDocFile(req.params.id) : await S.docFile(own, req.params.id); res.download(d.path, d.name); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); } });
// document requirements (static before :id)
r.post('/document-requirements/checklist', wrap((req) => S.checklist(b(req))));
r.get('/document-requirements', wrap((req) => S.listReqs(req.query)));
r.post('/document-requirements', wrap((req) => S.saveReq(null, b(req), U(req)), 201));
r.get('/document-requirements/:id', wrap((req) => S.reqOne(req.params.id)));
r.put('/document-requirements/:id', wrap((req) => S.saveReq(req.params.id, b(req), U(req))));
r.post('/document-requirements/:id/activate', wrap((req) => S.setReqActive(req.params.id, true, U(req))));
r.post('/document-requirements/:id/deactivate', wrap((req) => S.setReqActive(req.params.id, false, U(req))));
// customs clearance
r.get('/customs-clearance', wrap((req) => S.listClearances(req.query)));
r.post('/customs-clearance', wrap((req) => S.createClearance(b(req), U(req)), 201));
r.get('/customs-clearance/:id', wrap((req) => S.clearanceDetail(req.params.id)));
r.patch('/customs-clearance/:id/status', wrap((req) => S.updateClearance(req.params.id, b(req), U(req))));
r.post('/customs-clearance/:id/documents', wrap((req) => S.uploadClearanceDoc(req.params.id, b(req), file(req), U(req)), 201));
r.patch('/customs-clearance-documents/:id/verify', wrap((req) => S.verifyClearanceDoc(req.params.id, b(req), U(req))));
// international transit
r.get('/transit', wrap((req) => S.listTransits(req.query)));
r.post('/transit', wrap((req) => S.createTransit(b(req), U(req)), 201));
r.get('/transit/:id', wrap((req) => S.transitDetail(req.params.id)));
r.post('/transit/:id/events', wrap((req) => S.transitEvent(req.params.id, b(req), U(req)), 201));
r.patch('/transit/:id/status', wrap((req) => S.transitStatus(req.params.id, b(req), U(req))));
r.post('/transit/:id/documents', wrap((req) => S.uploadTransitDoc(req.params.id, b(req), file(req), U(req)), 201));
// shipments
r.get('/shipments', wrap((req) => S.shipments(req.query)));
r.get('/shipments/:id', wrap((req) => S.shipmentDetail(req.params.id)));
r.get('/shipments/:id/timeline', wrap((req) => S.shipmentTimeline(req.params.id)));
r.post('/orders/:id/submit', wrap((req) => S3.orderSubmit(req.params.id, U(req))));
r.post('/orders/:id/approve', wrap((req) => S3.orderApprove(req.params.id, U(req))));
r.post('/orders/:id/reject', wrap((req) => S3.orderReject(req.params.id, b(req), U(req))));
r.post('/customs-clearance/:id/verify-payment', wrap((req) => S3.verifyClearancePayment(req.params.id, b(req), U(req))));
r.post('/shipments/:id/warehouse-handover', wrap((req) => S3.warehouseHandover(req.params.id, b(req), U(req)), 201));
r.post('/shipments/:id/dispatch-link', wrap((req) => S3.dispatchLink(req.params.id, b(req), U(req))));
r.get('/customers', wrap((req) => S2.customerOptions(req.query)));
r.post('/orders', wrap((req) => S2.createOrder(b(req), U(req)), 201));
r.get('/orders/:id/documents', wrap(async (req) => (await S.orderDetail(req.params.id)).documents));
r.post('/orders/:id/documents', wrap((req) => S2.uploadTradeDoc(req.params.id, b(req), file(req), U(req)), 201));
r.post('/orders/:id/generate-document', wrap((req) => S2.generateDoc(req.params.id, b(req), U(req)), 201));
r.get('/documents', wrap((req) => S2.listTradeDocs(req.query.direction === 'export' ? 'export' : 'import', req.query)));
r.get('/trade-documents/:id', wrap((req) => S2.tradeDocView(req.params.id)));
r.put('/trade-documents/:id/metadata', wrap((req) => S2.editDocMeta(req.params.id, b(req), U(req))));
r.post('/trade-documents/:id/replace', wrap((req) => S2.replaceDoc(req.params.id, b(req), file(req), U(req)), 201));
r.patch('/trade-documents/:id/verify', wrap((req) => S2.verifyTradeDoc(req.params.id, b(req), U(req))));
r.get('/freight-bookings', wrap((req) => S2.fbList(req.query)));
r.post('/freight-bookings', wrap((req) => S2.fbCreate(b(req), U(req)), 201));
r.get('/freight-bookings/:id', wrap((req) => S2.fbDetail(req.params.id)));
r.put('/freight-bookings/:id', wrap((req) => S2.fbUpdate(req.params.id, b(req), U(req))));
r.patch('/freight-bookings/:id/status', wrap((req) => S2.fbStatus(req.params.id, b(req), U(req))));
r.post('/freight-bookings/:id/documents', wrap((req) => S2.fbUpload(req.params.id, b(req), file(req), U(req)), 201));
r.get('/customs-declarations/report', wrap(() => S2.declReport()));
r.get('/customs-declarations', wrap((req) => S2.declList(req.query)));
r.post('/customs-declarations', wrap((req) => S2.declCreate(b(req), U(req)), 201));
r.get('/customs-declarations/:id', wrap((req) => S2.declDetail(req.params.id)));
r.put('/customs-declarations/:id', wrap((req) => S2.declUpdate(req.params.id, b(req), U(req))));
r.post('/customs-declarations/:id/submit', wrap((req) => S2.declSubmit(req.params.id, U(req))));
r.post('/customs-declarations/:id/events', wrap((req) => S2.declEvent(req.params.id, b(req), U(req)), 201));
r.use((req, res) => res.status(404).json({ success: false, message: 'Endpoint not found.' }));
module.exports = r;
