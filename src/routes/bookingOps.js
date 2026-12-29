'use strict';
/** JSON API for Bookings & Requests, mounted at /admin/bookings-api (session + CSRF + RBAC). Static paths are registered before /:id. */
const express = require('express');
const { auth } = require('../middleware/auth');
const portalAccess = require('../middleware/PortalAccess');
const Access = require('../support/Access');
const Bk = require('../services/BookingOps');

const r = express.Router();
const h = (fn, status) => async (req, res) => {
  try { const out = await fn(req, res); if (out !== undefined && !res.headersSent) res.status(status || 200).json({ success: true, data: out }); } catch (e) {
    const s = e.status || 500; if (s >= 500) console.error('[bookings]', e);
    res.status(s).json({ success: false, message: s >= 500 ? 'Unexpected server error.' : e.message, errors: e.errors || undefined });
  }
};
const c = (req) => ({ user: req.user, ip: req.ip });
const B = (req) => req.body || {};
const up = (req, res, next) => { req.file = (req.files || []).find((f) => f.fieldname === 'file') || null; next(); };
const view = (req, res, next) => (Access.can(req.user, 'bookings') ? next() : res.status(403).json({ success: false, message: 'You do not have access to this module.' }));
const typed = (type) => (req) => Bk.list({ ...req.query, booking_type: type });

r.use(auth, portalAccess, view);
r.param('id', (req, res, next, id) => (/^\d+$/.test(id) ? next() : res.status(404).json({ success: false, message: 'Booking not found.' })));

// ── static paths first
r.get('/reference', h(() => Bk.reference()));
r.get('/customers', h((req) => Bk.customers(req.query)));
r.get('/customers/:cid', h((req) => Bk.customerProfile(req.params.cid)));
r.get('/fleet', h((req) => Bk.fleet(req.query)));
r.post('/price', h((req) => Bk.price(B(req))));
r.get('/dashboard/statistics', h((req) => Bk.stats(req.query)));
r.get('/approval-dashboard', h(() => Bk.approvalDashboard()));
r.get('/pending-approval', h((req) => Bk.pendingApproval(req.query)));
r.get('/domestic', h(typed('Domestic Freight')));
r.get('/international', h(typed('International Freight')));
r.get('/special-cargo', h(typed('Special Cargo,Heavy Transport')));
r.get('/modifications', h((req) => Bk.allModifications(req.query)));
r.get('/cancellations', h((req) => Bk.allCancellations(req.query)));
r.post('/manual', h((req) => Bk.create({ ...B(req), source: 'portal' }, c(req)), 201));
r.post('/domestic', h((req) => Bk.create({ ...B(req), booking_type: 'Domestic Freight' }, c(req)), 201));
r.post('/international', h((req) => Bk.create({ ...B(req), booking_type: 'International Freight' }, c(req)), 201));
r.post('/special-cargo', h((req) => Bk.create({ ...B(req), booking_type: ['Special Cargo', 'Heavy Transport'].includes(B(req).booking_type) ? B(req).booking_type : 'Special Cargo' }, c(req)), 201));

// 122 / 123: automatic road bookings
r.get('/needs-attention', h(async () => { const AF = require('../services/AutoFlow'); return { mode: await AF.mode(), customer_selects: (await require('../services/Bidding').cfg()).customer_select, items: await AF.attention() }; }));

// ── collection
r.get('/', h((req) => Bk.list(req.query)));
r.post('/', h((req) => Bk.create(B(req), c(req)), 201));

// ── single booking
r.get('/:id', h((req) => Bk.get(req.params.id, c(req))));
r.put('/:id', h((req) => Bk.update(req.params.id, B(req), c(req))));
r.patch('/:id', h((req) => Bk.update(req.params.id, B(req), c(req))));
r.delete('/:id', h((req) => Bk.remove(req.params.id, c(req))));
r.get('/:id/review', h((req) => Bk.get(req.params.id, c(req))));
const notInAuto = (what) => async (req, res, next) => { try { await require('../services/AutoFlow').refuseInAuto(req.params.id, what); next(); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); } };
for (const [path, what] of [['review', 'Review'], ['send-for-approval', 'Approval'], ['approve', 'Approval'], ['reject', 'Rejection'], ['override-price', 'Admin pricing']]) r.post(`/:id/${path}`, notInAuto(what));
r.get('/:id/monitor', h((req) => require('../services/AutoFlow').monitor(req.params.id)));
r.post('/:id/override', h((req) => require('../services/AutoFlow').override(req.params.id, B(req), c(req))));
r.post('/:id/submit', h((req) => Bk.submit(req.params.id, B(req), c(req))));
r.post('/:id/review', h((req) => Bk.review(req.params.id, B(req), c(req))));
r.post('/:id/request-information', h((req) => Bk.requestInfo(req.params.id, B(req), c(req))));
r.post('/:id/send-for-approval', h((req) => Bk.sendForApproval(req.params.id, B(req), c(req))));
r.post('/:id/declared-value', h((req) => Bk.setDeclaredValue(req.params.id, B(req), c(req))));
r.post('/:id/override-price', h((req) => Bk.overridePrice(req.params.id, B(req), c(req))));
r.post('/:id/approve', h((req) => Bk.approve(req.params.id, B(req), c(req))));
r.post('/:id/reject', h((req) => Bk.reject(req.params.id, B(req), c(req))));
r.get('/:id/approval-history', h((req) => Bk.approvalHistory(req.params.id)));
r.post('/:id/confirm', h((req) => Bk.confirm(req.params.id, B(req), c(req))));
r.post('/:id/reference', h((req) => Bk.generateReference(req.params.id, B(req), c(req))));
r.post('/:id/close', h((req) => Bk.close(req.params.id, B(req), c(req))));
r.post('/:id/shipment', h((req) => Bk.createShipment(req.params.id, B(req), c(req)), 201));
r.get('/:id/shipments', h((req) => Bk.shipments(req.params.id)));
r.get('/:id/history', h((req) => Bk.history(req.params.id)));
r.post('/:id/create-invoice', h((req) => Bk.createInvoice(req.params.id, B(req), c(req)), 201));
r.post('/:id/on-credit', h((req) => Bk.markOnCredit(req.params.id, B(req), c(req))));
r.get('/:id/documents', h((req) => Bk.documents(req.params.id)));
r.post('/:id/documents', up, h((req) => Bk.addDocument(req.params.id, B(req).doc_type, req.file, c(req), B(req).context), 201));
r.post('/:id/documents/:docId/verify', h((req) => Bk.verifyDocument(req.params.id, req.params.docId, B(req), c(req))));
r.get('/:id/documents/:docId/file', async (req, res) => {
  try { const d = await Bk.documentFile(req.params.id, req.params.docId); res.setHeader('Content-Type', d.mime); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Content-Disposition', `${req.query.inline ? 'inline' : 'attachment'}; filename="${d.name.replace(/"/g, '')}"`); res.sendFile(d.file); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); }
});
r.get('/:id/modifications', h((req) => Bk.modifications(req.params.id)));
r.post('/:id/modifications', h((req) => Bk.requestModification(req.params.id, B(req), c(req)), 201));
r.post('/:id/modifications/:rid/approve', h((req) => Bk.decideModification(req.params.id, req.params.rid, 'approve', B(req), c(req))));
r.post('/:id/modifications/:rid/reject', h((req) => Bk.decideModification(req.params.id, req.params.rid, 'reject', B(req), c(req))));
r.get('/:id/cancellation', h((req) => Bk.cancellations(req.params.id)));
r.get('/:id/cancellation/quote', h((req) => Bk.cancellationQuote(req.params.id)));
r.post('/:id/cancellation', h((req) => Bk.requestCancellation(req.params.id, B(req), c(req)), 201));
r.post('/:id/cancellation/approve', h((req) => Bk.decideCancellation(req.params.id, 'approve', B(req), c(req))));
r.post('/:id/cancellation/reject', h((req) => Bk.decideCancellation(req.params.id, 'reject', B(req), c(req))));
r.post('/:id/cancellation/refund', h((req) => Bk.settleRefund(req.params.id, B(req), c(req))));
r.use((req, res) => res.status(404).json({ success: false, message: 'Endpoint not found.' }));
module.exports = r;
