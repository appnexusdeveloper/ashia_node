'use strict';
/** Fleet & Vehicles JSON API, mounted at /admin/vehicles-api (session + CSRF + RBAC). Static routes precede /:id routes. */
const express = require('express');
const { auth } = require('../middleware/auth');
const portalAccess = require('../middleware/PortalAccess');
const Access = require('../support/Access');
const V = require('../services/VehicleFleet');

const r = express.Router();
/** Transporter-scoped admin accounts (users.scope_transporter_id) are limited to their transporter's vehicles, like the driver module. */
async function scopeUser(req, res, next) { try { if (req.user && req.user.transporter_id === undefined) { const [row] = await require('../models').sequelize.query('SELECT scope_transporter_id t FROM users WHERE id=:i', { replacements: { i: req.user.id }, type: 'SELECT' }); if (row && row.t) req.user.transporter_id = row.t; } next(); } catch (e) { next(e); } }
const wrap = (fn, status = 200) => async (req, res) => {
  try { const data = await fn(req, res); if (data !== undefined && !res.headersSent) res.status(status).json({ success: true, data }); } catch (e) {
    const s = e.status || 500; if (s >= 500) console.error('[vehicles]', e);
    res.status(s).json({ success: false, message: s >= 500 ? 'Unexpected server error.' : e.message, errors: e.errors || undefined });
  }
};
const deny = (res, m = 'You do not have permission to do this.') => res.status(403).json({ success: false, message: m });
const view = (req, res, next) => (Access.can(req.user, 'fleet') ? next() : deny(res, 'You do not have access to this module.'));
const write = (req, res, next) => (Access.canWrite(req.user) ? next() : deny(res));
const approve = (req, res, next) => (V.APPROVERS.includes(req.user.role) ? next() : deny(res, 'This action requires an approver role.'));
const finance = (req, res, next) => (V.FINANCE.includes(req.user.role) ? next() : deny(res, 'Financial information is restricted.'));
const B = (req) => req.body || {};
const file = (req, name = 'file') => (req.files || []).find((f) => f.fieldname === name) || null;
const imgs = (req) => ({ photo: file(req, 'photo'), reg_cert: file(req, 'reg_cert') });
const send = (res, f, name, mime) => { if (mime) res.type(mime); if (name) res.setHeader('Content-Disposition', `inline; filename="${String(name).replace(/"/g, '')}"`); res.sendFile(f); };
const sendFile = (fn) => async (req, res) => { try { const d = await fn(req); if (typeof d === 'string') send(res, d); else send(res, d.file, d.name, d.mime); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.status ? e.message : 'Unexpected server error.' }); } };
r.use(auth, portalAccess, scopeUser, view);
r.param('id', (req, res, next, id) => (/^\d+$/.test(id) ? next() : res.status(404).json({ success: false, message: 'Vehicle not found.' })));
r.param('aid', (req, res, next, id) => (/^\d+$/.test(id) ? next() : res.status(404).json({ success: false, message: 'Record not found.' })));

// ── static collections (before /:id)
r.get('/reference', wrap((req) => V.reference(req.user)));
r.get('/dashboard', wrap((req) => V.dashboard(req.query, req.user)));
r.get('/alerts', wrap((req) => V.alerts(req.user)));
r.get('/notifications', wrap((req) => V.notifications(req.query, req.user)));
r.post('/notifications/:aid/read', wrap((req) => V.markRead(req.params.aid, req.user)));
r.post('/notifications/read-all', wrap((req) => V.markRead('all', req.user)));
r.get('/eligible', wrap((req) => V.eligibleList(req.query, req.user)));
r.get('/registrations', wrap((req) => V.list(req.query, req.user)));
r.post('/registrations', write, wrap((req) => V.save(B(req), req.user, null, imgs(req)), 201));
r.get('/ownerships', wrap((req) => V.ownershipList(req.query, req.user)));
r.get('/assignments', wrap((req) => V.assignmentList(req.query, req.user)));
r.put('/assignments/:aid', write, wrap((req) => V.updateAssignment(req.params.aid, B(req), req.user)));
r.post('/assignments/:aid/cancel', write, wrap((req) => V.endAssignment(req.params.aid, B(req).reason, req.user)));
r.post('/assignments/:aid/reassign', write, wrap((req) => V.reassign(req.params.aid, B(req), req.user)));
r.get('/documents', wrap((req) => V.documentList(req.query, req.user)));
r.get('/documents/:aid', wrap((req) => V.documentGet(req.params.aid, req.user)));
r.get('/documents/:aid/file', sendFile((req) => V.documentFile(req.params.aid, req.user)));
r.post('/documents/:aid/verify', approve, wrap((req) => V.reviewDocument(req.params.aid, 'verify', null, req.user)));
r.post('/documents/:aid/reject', approve, wrap((req) => V.reviewDocument(req.params.aid, 'reject', B(req).reason, req.user)));
r.get('/maintenance/upcoming', wrap((req) => V.upcoming(req.query, req.user)));
r.get('/maintenance', wrap((req) => V.maintenanceList(req.query, req.user)));
r.get('/maintenance/:aid', wrap((req) => V.maintenanceGet(req.params.aid, req.user)));
r.put('/maintenance/:aid', write, wrap((req) => V.updateMaintenance(req.params.aid, B(req), req.user, file(req, 'invoice'))));
r.post('/maintenance/:aid/complete', write, wrap((req) => V.completeMaintenance(req.params.aid, B(req), req.user, file(req, 'invoice'))));
r.post('/maintenance/:aid/clear', approve, wrap((req) => V.clearMaintenance(req.params.aid, B(req), req.user)));
r.get('/maintenance/:aid/invoice', sendFile((req) => V.invoiceFile(req.params.aid, req.user)));
r.get('/fuel', finance, wrap((req) => V.fuelList(req.query, req.user)));
r.put('/fuel/:aid', write, wrap((req) => V.updateFuel(req.params.aid, B(req), req.user, file(req, 'receipt'))));
r.get('/fuel/:aid/receipt', finance, sendFile((req) => V.receiptFile(req.params.aid, req.user)));
r.get('/expenses', finance, wrap((req) => V.expenseList(req.query, req.user)));
r.get('/compare', wrap((req) => V.compare(req.query.ids, req.user, req.query)));
r.get('/reports/:kind', wrap((req) => V.report(req.params.kind, req.query, req.user)));
r.get('/export/:kind/:fmt', async (req, res) => {
  try {
    const { kind, fmt } = req.params; if (!['csv', 'pdf'].includes(fmt)) return res.status(404).json({ success: false, message: 'Unsupported export format.' });
    if (kind !== 'vehicles' && !V.REPORTS.includes(kind)) return res.status(404).json({ success: false, message: 'Unknown export.' });
    const rows = await V.exportRows(kind, req.query, req.user); const head = rows[0] ? Object.keys(rows[0]) : [];
    if (fmt === 'csv') {
      const qt = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
      res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="fleet-${kind}.csv"`);
      return res.send('﻿' + [head, ...rows.map((x) => head.map((h) => x[h]))].map((l) => l.map(qt).join(',')).join('\r\n'));
    }
    const PDF = require('pdfkit'); const doc = new PDF({ size: 'A4', layout: 'landscape', margin: 30 });
    res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', `attachment; filename="fleet-${kind}.pdf"`); doc.pipe(res);
    doc.fontSize(15).fillColor('#123B78').text(`ASHIA Logistics - Fleet ${kind} report`).fontSize(8).fillColor('#555').text(`Generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} - ${rows.length} record(s)`).moveDown(0.6);
    const w = Math.floor(780 / Math.max(1, head.length));
    const line = (cells, bold) => { let x = 30; const y = doc.y; doc.fontSize(7).fillColor(bold ? '#123B78' : '#202B3C').font(bold ? 'Helvetica-Bold' : 'Helvetica'); cells.forEach((c) => { doc.text(String(c == null ? '' : c), x, y, { width: w - 4, height: 10, ellipsis: true, lineBreak: false }); x += w; }); doc.y = y + 13; if (doc.y > 560) { doc.addPage(); doc.y = 30; } };
    if (head.length) line(head, true); rows.forEach((x) => line(head.map((h) => x[h]))); if (!rows.length) doc.text('No records match the current filters.'); doc.end();
  } catch (e) { if (!res.headersSent) res.status(e.status || 500).json({ success: false, message: e.status ? e.message : 'Unexpected server error.' }); }
});
r.get('/', wrap((req) => V.list(req.query, req.user)));
r.post('/', write, wrap((req) => V.save(B(req), req.user, null, imgs(req)), 201));

// ── per-vehicle
r.get('/:id', wrap((req) => V.get(req.params.id, req.user)));
r.put('/:id', write, wrap((req) => V.save(B(req), req.user, req.params.id, imgs(req))));
r.patch('/:id', write, wrap((req) => V.save(B(req), req.user, req.params.id, imgs(req))));
r.get('/:id/overview', wrap((req) => V.overview(req.params.id, req.user)));
r.get('/:id/history', wrap((req) => V.history(req.params.id, req.user)));
r.get('/:id/audit', approve, wrap((req) => V.audit(req.params.id, req.user)));
r.get('/:id/registration', wrap((req) => V.get(req.params.id, req.user)));
r.put('/:id/registration', write, wrap((req) => V.save(B(req), req.user, req.params.id, imgs(req))));
r.get('/:id/specifications', wrap((req) => V.get(req.params.id, req.user)));
r.put('/:id/specifications', write, wrap((req) => V.save(B(req), req.user, req.params.id, {})));
r.get('/:id/file/:kind', sendFile((req) => { if (!['photo', 'reg_cert'].includes(req.params.kind)) { const e = new Error('Not found.'); e.status = 404; throw e; } return V.fileOf(req.params.id, req.params.kind, req.user); }));
r.post('/:id/submit', write, wrap((req) => V.submitVerification(req.params.id, req.user)));
r.post('/:id/activate', approve, wrap((req) => V.activate(req.params.id, req.user)));
for (const a of ['suspend', 'reactivate', 'deactivate', 'retire']) r.post(`/:id/${a}`, approve, wrap((req) => V.changeStatus(req.params.id, a, B(req).reason, req.user)));
r.get('/:id/eligibility', wrap((req) => V.eligibilityFor(req.params.id, req.query, req.user)));
r.get('/:id/ownership', wrap((req) => V.ownership(req.params.id, req.user)));
r.post('/:id/ownership', approve, wrap((req) => V.changeOwnership(req.params.id, B(req), req.user, file(req, 'document')), 201));
r.post('/:id/transfer', approve, wrap((req) => V.changeOwnership(req.params.id, B(req), req.user, file(req, 'document')), 201));
r.get('/:id/assignments', wrap((req) => V.assignments(req.params.id, req.user)));
r.post('/:id/assignments', write, wrap((req) => V.assign(req.params.id, B(req), req.user), 201));
r.get('/:id/documents', wrap((req) => V.documents(req.params.id, req.user)));
r.post('/:id/documents', write, wrap((req) => V.addDocument(req.params.id, B(req), file(req), req.user), 201));
r.get('/:id/compliance', wrap((req) => V.compliancePanel(req.params.id, req.user)));
r.get('/:id/maintenance', wrap((req) => V.maintenanceList(req.query, req.user, req.params.id)));
r.post('/:id/maintenance', write, wrap((req) => V.createMaintenance(req.params.id, B(req), req.user, file(req, 'invoice')), 201));
r.get('/:id/fuel', finance, wrap((req) => V.fuelList(req.query, req.user, req.params.id)));
r.post('/:id/fuel', write, wrap((req) => V.addFuel(req.params.id, B(req), req.user, file(req, 'receipt')), 201));
r.get('/:id/fuel-summary', finance, wrap((req) => V.fuelSummary(req.params.id, req.user)));
r.get('/:id/expenses', finance, wrap((req) => V.expenseList(req.query, req.user, req.params.id)));
r.post('/:id/expenses', finance, write, wrap((req) => V.addExpense(req.params.id, B(req), req.user), 201));
r.get('/:id/cost-summary', finance, wrap((req) => V.costSummary(req.params.id, req.user, req.query)));
r.get('/:id/performance', wrap((req) => V.performance(req.params.id, req.user, req.query)));
r.get('/:id/utilization', wrap((req) => V.utilization(req.params.id, req.user, req.query)));
r.get('/:id/trips', wrap((req) => V.trips(req.params.id, req.user, req.query)));
r.get('/:id/gps', wrap((req) => V.gps(req.params.id, req.user)));
r.post('/:id/gps', write, wrap((req) => V.attachGps(req.params.id, B(req), req.user), 201));
r.use((req, res) => res.status(404).json({ success: false, message: 'Endpoint not found.' }));

module.exports = r;
