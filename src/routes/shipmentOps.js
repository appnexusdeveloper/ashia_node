'use strict';
/** JSON API for Shipments Management, mounted at /admin/shipments-api (session + CSRF + RBAC). Static paths are registered before /:id. */
const express = require('express');
const { auth } = require('../middleware/auth');
const portalAccess = require('../middleware/PortalAccess');
const Access = require('../support/Access');
const Ship = require('../services/ShipmentOps');

const r = express.Router();
const ok = (res, data, status = 200) => res.status(status).json({ success: true, data });
const h = (fn, status) => async (req, res) => {
  try { const out = await fn(req, res); if (out !== undefined && !res.headersSent) ok(res, out, status); } catch (e) {
    const s = e.status || 500; if (s >= 500) console.error('[shipments]', e);
    res.status(s).json({ success: false, message: s >= 500 ? 'Unexpected server error.' : e.message, errors: e.errors || undefined });
  }
};
const c = (req) => ({ user: req.user, ip: req.ip });
const B = (req) => req.body || {};
// multipart bodies are parsed globally (middleware/bodyParsers.js, memory storage); expose the single `file` field as req.file
const up = (req, res, next) => { req.file = (req.files || []).find((f) => f.fieldname === 'file') || null; next(); };
const view = (req, res, next) => (Access.can(req.user, 'shipments') ? next() : res.status(403).json({ success: false, message: 'You do not have access to this module.' }));
const approver = (req, res, next) => (Ship.APPROVERS.includes(req.user.role) ? next() : res.status(403).json({ success: false, message: 'Only a super admin or operations manager can do this.' }));
const withDoc = (req) => { const f = req.file; if (f && B(req).doc_type) f.doc_type = B(req).doc_type; return f; };

r.use(auth, portalAccess, view);
r.param('id', (req, res, next, id) => (/^\d+$/.test(id) ? next() : res.status(404).json({ success: false, message: 'Shipment not found.' })));

// ── static paths first
r.get('/dashboard/statistics', h(() => Ship.stats()));
r.get('/reference', h(() => Ship.reference()));
r.get('/booking-prefill/:bid', h((req) => Ship.bookingPrefill(req.params.bid)));
r.get('/tracking-settings', h(() => Ship.trackingSettings()));
r.put('/tracking-settings', approver, h((req) => Ship.setLiveSeconds(B(req).live_seconds)));
r.get('/cancelled', h((req) => Ship.cfList(req.query, 'cancelled')));
r.get('/failed', h((req) => Ship.cfList(req.query, 'failed')));
r.get('/cancelled-failed', h(async (req) => ({ stats: await Ship.cfStats(), ...(await Ship.cfList(req.query)) })));
r.get('/activity', h(async (req) => ({ stats: await Ship.activityStats(), ...(await Ship.activity(req.query)) })));
r.get('/export', async (req, res) => {
  try { const csv = await Ship.listCsv(req.query); res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', 'attachment; filename="shipments.csv"'); res.send(csv); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); }
});
r.get('/activity/export', async (req, res) => {
  try { const csv = await Ship.activityCsv(req.query); res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', 'attachment; filename="shipment-activity.csv"'); res.send(csv); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); }
});
r.get('/documents/:docId/file', async (req, res) => {
  try { const d = await Ship.documentFile(req.params.docId); res.setHeader('Content-Type', d.mime); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Content-Disposition', `${req.query.inline ? 'inline' : 'attachment'}; filename="${d.name.replace(/"/g, '')}"`); res.sendFile(d.file); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); }
});
r.post('/cancellations/:cid/decision', h((req) => Ship.decideCancel(req.params.cid, B(req), c(req))));

r.post('/cancellations/:cid/refund', approver, h((req) => Ship.settleRefund(req.params.cid, B(req), c(req))));

// ── collection
r.get('/', h((req) => Ship.list(req.query)));
r.post('/', h((req) => Ship.create(B(req), c(req)), 201));

// ── single shipment
r.get('/:id', h((req) => Ship.get(req.params.id, c(req))));
r.put('/:id', h((req) => Ship.update(req.params.id, B(req), c(req))));
r.patch('/:id', h((req) => Ship.update(req.params.id, B(req), c(req))));
r.delete('/:id', h((req) => Ship.remove(req.params.id, c(req))));
r.get('/:id/lifecycle', h((req) => Ship.lifecycle(req.params.id)));
r.patch('/:id/status', up, h((req) => Ship.changeStatus(req.params.id, B(req), c(req), withDoc(req))));
r.post('/:id/status', up, h((req) => Ship.changeStatus(req.params.id, B(req), c(req), withDoc(req))));
// One assignment, not three: assigning a transporter on the shipment also offers the shipment's open dispatch job to that transporter (it then appears in their Jobs to accept), so Admin does not repeat it under Dispatch > Allocate.
r.post('/:id/assign-transporter', h(async (req) => {
  const out = await Ship.assign(req.params.id, 'Transporter', B(req).transporter_id, c(req));
  try { const [j] = await require('../models').sequelize.query("SELECT id FROM dispatch_jobs WHERE shipment_id = :s AND transporter_id IS NULL AND status NOT IN ('Cancelled','Completed') ORDER BY id DESC LIMIT 1", { replacements: { s: req.params.id }, type: 'SELECT' });
    if (j) { await require('../services/Dispatch').assign(j.id, 'Transporter', { transporter_id: B(req).transporter_id, remarks: 'Assigned from the shipment page' }, c(req)); out.dispatch_job_id = j.id; out.offered_to_transporter = true; } } catch (e) { console.error('[shipment] dispatch offer skipped:', e && e.message); }
  return out;
}));
r.post('/:id/assign-vehicle', h((req) => Ship.assign(req.params.id, 'Vehicle', B(req).vehicle_id, c(req))));
r.post('/:id/assign-driver', h((req) => Ship.assign(req.params.id, 'Driver', B(req).driver_id, c(req))));
r.post('/:id/simulate-position', approver, h((req) => Ship.simulatePosition(req.params.id, B(req), c(req)), 201));
r.get('/:id/tracking', h((req) => Ship.tracking(req.params.id)));
r.post('/:id/tracking', h((req) => Ship.addTracking(req.params.id, B(req), c(req)), 201));
r.get('/:id/documents', h((req) => Ship.documents(req.params.id)));
r.post('/:id/documents', up, h((req) => Ship.addDocument(req.params.id, B(req).doc_type, req.file, c(req)), 201));
r.get('/:id/timeline', h((req) => Ship.timeline(req.params.id)));
r.get('/:id/activity', h((req) => Ship.activity(req.query, req.params.id)));
r.get('/:id/audit', h((req) => Ship.activity({ ...req.query, size: req.query.size || 200 }, req.params.id)));
r.post('/:id/cancel', up, h((req) => Ship.cancel(req.params.id, B(req), c(req), req.file)));
r.post('/:id/failure', up, h((req) => Ship.reportFailure(req.params.id, B(req), c(req), req.file), 201));
r.post('/:id/delivery-attempt', up, h((req) => Ship.deliveryAttempt(req.params.id, B(req), c(req), req.file), 201));
r.post('/:id/reschedule', h((req) => Ship.reschedule(req.params.id, B(req), c(req))));
r.post('/:id/deliver', up, h((req) => Ship.deliver(req.params.id, B(req), c(req), req.file)));
r.post('/:id/return', h((req) => Ship.initiateReturn(req.params.id, B(req), c(req)), 201));
r.post('/:id/return/complete', h((req) => Ship.completeReturn(req.params.id, B(req), c(req))));
r.post('/:id/resolution', h((req) => Ship.setResolution(req.params.id, B(req), c(req))));
r.post('/:id/reopen', approver, h((req) => Ship.reopen(req.params.id, B(req), c(req))));

// Audit records are immutable: no write verbs exist for them.
r.all('/:id/audit', (req, res) => res.status(405).json({ success: false, message: 'Audit history is read-only.' }));
r.use((req, res) => res.status(404).json({ success: false, message: 'Endpoint not found.' }));

module.exports = r;
