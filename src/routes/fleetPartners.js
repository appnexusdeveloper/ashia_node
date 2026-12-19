'use strict';
/** JSON API for Transporters & Fleet Partners, mounted at /admin/fp-api (session + CSRF + RBAC). */
const express = require('express');
const { auth } = require('../middleware/auth');
const portalAccess = require('../middleware/PortalAccess');
const Gate = require('../policies/gate');
const Access = require('../support/Access');
const F = require('../services/FleetPartners');
const PA = require('../services/PartnerAppAdmin');

const r = express.Router();
const ok = (res, data, status = 200) => res.status(status).json({ success: true, data });
const h = (fn, status) => async (req, res) => {
  try { const out = await fn(req, res); if (out !== undefined && !res.headersSent) ok(res, out, status); } catch (e) {
    const s = e.status || 500; if (s >= 500) console.error('[fleet-partners]', e);
    res.status(s).json({ success: false, message: s >= 500 ? 'Unexpected server error.' : e.message, errors: e.errors || undefined });
  }
};
const can = (ab) => (req, res, next) => (Gate.forUser(req.user).allows('portal.' + ab) ? next() : res.status(403).json({ success: false, message: 'You do not have permission to do this.' }));
const view = (req, res, next) => (['transporters', 'drivers', 'fleet'].some((m) => Access.can(req.user, m)) ? next() : res.status(403).json({ success: false, message: 'You do not have access to this module.' }));
const seesBank = (u) => ['super_admin', 'finance_manager'].includes(u.role);
const W = can('write'); const DEL = can('delete'); const FIN = can('decide-finance');
const id = (req) => Number(req.params.id);
const B = (req) => req.body || {};

r.use(auth, portalAccess, view);
r.get('/reference', h(() => F.reference()));
r.get('/alerts', h(() => F.alerts()));
r.get('/fleet', h((req) => F.fleet(req.query)));

// transporters
r.get('/transporters', h((req) => F.list(req.query)));
r.put('/transporters/:id/lanes', W, h((req) => F.saveLanes(id(req), B(req).lanes)));
r.post('/transporters', W, h((req) => F.save(B(req), req.user), 201));
r.get('/transporters/export/:fmt', async (req, res) => {
  try {
    const fmt = req.params.fmt; if (!['csv', 'pdf'].includes(fmt)) return res.status(404).json({ success: false, message: 'Unsupported export format.' });
    let rows = []; for (let p = 1; p <= 50; p++) { const d = await F.list({ ...req.query, page: p, size: 100 }); rows = rows.concat(d.rows); if (p >= d.pages) break; }
    const head = ['ID', 'Name', 'Company', 'Phone', 'Email', 'City', 'Country', 'Status', 'KYC', 'Rating', 'Registered'];
    const data = rows.map((r) => [r.code, r.name, r.company_name, r.phone, r.email, r.city, r.country, r.status, r.kyc_status, r.rating, r.registered_on ? String(r.registered_on).slice(0, 10) : '']);
    if (fmt === 'csv') {
      const q = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
      res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', 'attachment; filename="transporters.csv"');
      return res.send('\ufeff' + [head, ...data].map((r) => r.map(q).join(',')).join('\r\n'));
    }
    const PDFDocument = require('pdfkit'); const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 30 });
    res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', 'attachment; filename="transporters.pdf"'); doc.pipe(res);
    doc.fontSize(15).fillColor('#123B78').text('ASHIA Logistics - Transporter Directory', { align: 'left' }).fontSize(8).fillColor('#555').text(`Generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} - ${rows.length} record(s)`).moveDown(0.6);
    const w = [55, 120, 110, 80, 130, 60, 55, 50, 70, 30, 55]; const row = (cells, bold) => { let x = 30; const y = doc.y; doc.fontSize(7.5).fillColor(bold ? '#123B78' : '#202B3C').font(bold ? 'Helvetica-Bold' : 'Helvetica'); cells.forEach((c, i) => { doc.text(String(c == null ? '' : c), x, y, { width: w[i] - 4, height: 10, ellipsis: true, lineBreak: false }); x += w[i]; }); doc.y = y + 13; if (doc.y > 560) { doc.addPage(); doc.y = 30; } };
    row(head, true); data.forEach((r) => row(r)); if (!data.length) doc.text('No records match the current filters.');
    doc.end();
  } catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); }
});
r.get('/transporters/:id', h((req) => F.get(id(req), { bank: seesBank(req.user) })));
r.put('/transporters/:id', W, h((req) => F.save(B(req), req.user, id(req))));
r.patch('/transporters/:id', W, h((req) => F.save(B(req), req.user, id(req))));
r.delete('/transporters/:id', DEL, h((req) => F.remove(id(req), req.user)));
r.get('/transporters/:id/profile', h((req) => F.profile(id(req), seesBank(req.user))));
r.post('/transporters/:id/status', W, h((req) => F.setStatus(id(req), B(req).status, B(req).reason, req.user)));
r.post('/transporters/:id/onboarding', W, h((req) => F.decideOnboarding(id(req), B(req).decision, B(req).reason, req.user)));
r.get('/transporters/:id/kyc', h(async (req) => { const k = await F.kyc(id(req)); k.appDocuments = await PA.documents(id(req)); k.requiredChecklist = await PA.checklist(id(req)); k.appManaged = !!(await PA.count(id(req))); return k; }));
r.post('/transporters/:id/kyc', W, h(async (req) => ((await PA.count(id(req))) && !['submit'].includes(B(req).action) ? (await PA.kycAction(id(req), B(req).action, B(req).reason, req.user), (await (async () => { const k = await F.kyc(id(req)); k.appDocuments = await PA.documents(id(req)); k.requiredChecklist = await PA.checklist(id(req)); return k; })())) : F.kycAction(id(req), B(req).action, B(req).reason, req.user))));
r.get('/transporters/:id/app-documents', h((req) => PA.documents(id(req))));
r.patch('/transporters/:id/app-documents/:doc', W, h((req) => PA.decide(id(req), req.params.doc, B(req).status === 'Verified' ? 'approve' : B(req).decision || B(req).status, B(req).reason, req.user)));
r.patch('/transporters/:id/payout-accounts/:acc', W, h((req) => PA.payoutDecide(id(req), req.params.acc, B(req).decision || B(req).status, B(req).reason || B(req).note, req.user)));
r.post('/transporters/:id/payout-accounts/:acc/reveal', W, h((req) => { if (!seesBank(req.user)) { const e = new Error('Only super admin or finance can reveal account numbers.'); e.status = 403; throw e; } return PA.payoutReveal(id(req), req.params.acc, req.user, B(req).purpose); }));
r.delete('/transporters/:id/app-documents/:doc', DEL, h((req) => PA.purge(id(req), req.params.doc, req.user)));
r.get('/app-documents/:doc/file', async (req, res) => { try { const { f, abs } = await PA.file(Number(req.query.transporter_id), req.params.doc); res.setHeader('Content-Type', f.mime || 'application/octet-stream'); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${String(f.name || 'file').replace(/"/g, '')}"`); res.sendFile(abs); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); } });
r.get('/transporters/:id/fleet', h((req) => F.fleet({ transporter_id: id(req) })));
r.get('/transporters/:id/vehicles', h((req) => F.vehicles({ ...req.query, transporter_id: id(req) })));
r.get('/transporters/:id/drivers', h((req) => F.drivers({ ...req.query, transporter_id: id(req) })));
r.get('/transporters/:id/contracts', h((req) => F.contracts({ ...req.query, transporter_id: id(req) })));
r.get('/transporters/:id/commissions', h((req) => F.commissions({ ...req.query, transporter_id: id(req) })));
r.post('/transporters/:id/commissions/calculate', W, h((req) => F.calculateCommissions(id(req), req.user)));
r.get('/transporters/:id/performance', h((req) => F.performance(id(req), req.query)));
r.get('/transporters/:id/ratings', h((req) => F.ratings(id(req))));
r.get('/transporters/:id/shipments', h((req) => F.shipmentsOf(id(req))));
r.post('/transporters/:id/ratings', W, h((req) => F.rate(id(req), B(req), req.user), 201));
r.get('/kyc', h((req) => F.kycList(req.query)));
r.get('/performance', h((req) => F.leaderboard(req.query)));

// documents
r.post('/documents', W, h((req) => F.addDocument((req.files || [])[0], B(req), req.user), 201));
r.get('/documents', h((req) => F.documents(req.query.owner_type, Number(req.query.owner_id))));
r.patch('/documents/:id', W, h((req) => F.decideDocument(id(req), B(req).status, B(req).reason, req.user)));
r.delete('/documents/:id', DEL, h((req) => F.deleteDocument(id(req), req.user)));
r.get('/documents/:id/file', async (req, res) => {
  try {
    const { d, f } = await F.documentFile(id(req));
    res.setHeader('Content-Type', d.mime); res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${d.filename.replace(/"/g, '')}"`); res.sendFile(f);
  } catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); }
});

// vehicles
r.get('/vehicles', h((req) => F.vehicles(req.query)));
r.post('/vehicles', W, h((req) => F.saveVehicle(B(req), req.user), 201));
r.get('/vehicles/:id', h((req) => F.vehicle(id(req))));
r.get('/vehicles/:id/app-documents', h((req) => PA.vehicleDocuments(id(req))));
r.patch('/vehicles/:id/app-documents/:doc', W, h((req) => PA.vehicleDecide(id(req), req.params.doc, B(req).decision || B(req).status, B(req).reason, req.user)));
r.get('/vehicle-app-documents/:doc/file', async (req, res) => { try { const { f, abs } = await PA.vehicleFile(Number(req.query.vehicle_id), req.params.doc); res.setHeader('Content-Type', f.mime || 'application/octet-stream'); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${String(f.name || 'file').replace(/"/g, '')}"`); res.sendFile(abs); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); } });
r.put('/vehicles/:id', W, h((req) => F.saveVehicle(B(req), req.user, id(req))));
r.post('/vehicles/:id/verification', W, h((req) => F.vehicleVerify(id(req), B(req).status, req.user)));
r.delete('/vehicles/:id', DEL, h((req) => F.deleteVehicle(id(req), req.user)));

// drivers
r.get('/drivers', h((req) => F.drivers(req.query)));
r.post('/drivers', W, h((req) => F.saveDriver(B(req), req.user), 201));
r.get('/drivers/:id', h((req) => F.driver(id(req))));
r.put('/drivers/:id', W, h((req) => F.saveDriver(B(req), req.user, id(req))));
r.post('/drivers/:id/assign', W, h((req) => F.assign(id(req), Number(B(req).vehicle_id), req.user)));
r.post('/drivers/:id/release', W, h((req) => F.release(id(req), req.user)));
r.post('/drivers/:id/status', W, h((req) => F.setDriverStatus(id(req), B(req).status, req.user)));
r.post('/drivers/:id/verification', W, h((req) => F.driverVerify(id(req), B(req).status, req.user)));
r.delete('/drivers/:id', DEL, h((req) => F.deleteDriver(id(req), req.user)));

// contracts & commissions
r.get('/contracts', h((req) => F.contracts(req.query)));
r.post('/contracts', W, h((req) => F.saveContract(B(req), req.user), 201));
r.get('/contracts/:id', h((req) => F.contract(id(req))));
r.put('/contracts/:id', W, h((req) => F.saveContract(B(req), req.user, id(req))));
r.post('/contracts/:id/activate', W, h((req) => F.activateContract(id(req), req.user)));
r.post('/contracts/:id/terminate', W, h((req) => F.terminateContract(id(req), B(req).reason, req.user)));
r.post('/contracts/:id/renew', W, h((req) => F.renewContract(id(req), B(req), req.user), 201));
r.delete('/contracts/:id', DEL, h((req) => F.deleteContract(id(req), req.user)));
r.get('/commissions', h((req) => F.commissions(req.query)));
r.post('/commissions/calculate', W, h((req) => F.calculateCommissions(null, req.user)));
r.post('/commissions/:id/status', FIN, h((req) => F.commissionStatus(id(req), B(req).status, req.user)));

r.use((req, res) => res.status(404).json({ success: false, message: 'API endpoint not found.' }));
module.exports = r;
