'use strict';
/** JSON API for Driver Administration, mounted at /admin/driver-api (session + CSRF + RBAC enforced here and in the services). */
const express = require('express');
const { auth } = require('../middleware/auth');
const portalAccess = require('../middleware/PortalAccess');
const Access = require('../support/Access');
const K = require('../services/driver/kit');
const C = require('../services/driver/core');
const O = require('../services/driver/ops');
const Scope = require('../services/driver/scope');

const r = express.Router();
const h = (fn, status) => async (req, res) => {
  try { req.user.ip = req.ip; const out = await fn(req, res); if (out !== undefined && !res.headersSent) res.status(status || 200).json({ success: true, data: out }); } catch (e) {
    const s = e.status || 500; if (s >= 500) console.error('[driver-admin]', e);
    res.status(s).json({ success: false, message: s >= 500 ? 'Unexpected server error.' : e.message, errors: e.errors || undefined });
  }
};
const P = (perm) => (req, res, next) => (K.can(req.user, perm) ? next() : res.status(403).json({ success: false, message: 'You do not have permission to do this.' }));
const view = (req, res, next) => (Access.can(req.user, 'drivers') && K.can(req.user, 'directory.view') ? next() : res.status(403).json({ success: false, message: 'You do not have access to Driver Administration.' }));
const id = (req) => { const n = Number(req.params.id); if (!Number.isInteger(n) || n < 1) { const e = new Error('Driver not found.'); e.status = 404; throw e; } return n; }; const B = (req) => req.body || {}; const F = (req) => req.files || [];
const send = (res, file, name, mime, download) => { res.setHeader('X-Content-Type-Options', 'nosniff'); if (mime) res.setHeader('Content-Type', mime); res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${String(name || 'file').replace(/"/g, '')}"`); res.setHeader('Cache-Control', 'private, no-store'); res.sendFile(file); };
const csv = (res, name, columns, rows) => { const qt = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"'; res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="${name}.csv"`); res.send('﻿' + [columns.map((c) => qt(c[1])), ...rows.map((x) => columns.map((c) => qt(x[c[0]])))].map((l) => l.join(',')).join('\r\n')); };
const fileRoute = (fn) => async (req, res) => { try { req.user.ip = req.ip; await fn(req, res); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.status ? e.message : 'Unexpected server error.' }); } };

r.use(auth, portalAccess, view, Scope.guard);
/** On duty / off duty exactly as the Driver app keeps it (driver_records 'availability'), attached to a list ({rows|items|data: []}), a single driver ({id}) or a plain array. Best effort: never blocks the answer. */
const withDuty = async (out) => {
  try {
    const SA = require('../services/SmartAlert'); const list = Array.isArray(out) ? out : (out && (Array.isArray(out.rows) ? out.rows : Array.isArray(out.items) ? out.items : Array.isArray(out.data) ? out.data : null));
    const one = !list && out && out.id ? [out] : null; const rows = list || one || []; const ids = rows.map((x) => x && x.id).filter(Boolean); if (!ids.length) return out;
    const m = await SA.dutyMap(ids); for (const x of rows) if (x && m[x.id]) { x.on_duty = m[x.id].on_duty; x.duty_changed_at = m[x.id].duty_changed_at; }
  } catch (e) { /* duty is informational here */ }
  return out;
};
r.use((req, res, next) => { if (req.method !== 'GET') return next(); require('../services/SmartAlert').healDriverStatuses().then(() => next(), () => next()); });   // a driver on a smart-alert trip never reads Available
r.get('/reference', h(async (req) => Scope.trimReference(await C.reference(req.user), req.user.transporter_scope)));
r.get('/summary', h(() => O.summary()));
r.get('/settings', h(() => K.settings()));
r.put('/settings', P('settings.manage'), h((req) => K.saveSettings(B(req), req.user)));
r.get('/gps-devices', P('availability.manage'), h((req) => O.devices(req.query)));
r.post('/gps-devices', P('availability.manage'), h((req) => O.saveDevice(B(req), req.user), 201));
r.put('/gps-devices/:id', P('availability.manage'), h((req) => O.saveDevice(B(req), req.user, id(req))));
r.post('/sweep', P('documents.approve'), h((req) => C.sweep(req.user)));
r.get('/audit-logs', P('audit.view'), h((req) => C.auditLogs(null, req.query)));

// directory
r.get('/drivers', h(async (req) => withDuty(await C.list(req.query, req.user))));
r.post('/drivers', P('driver.create'), h((req) => C.save(B(req), req.user, null, F(req)), 201));
r.get('/drivers/export', fileRoute(async (req, res) => { const d = await C.list({ ...req.query, size: 5000, page: 1 }, req.user); csv(res, 'drivers', [['code', 'Driver ID'], ['name', 'Name'], ['phone', 'Phone'], ['email', 'Email'], ['country', 'Country'], ['transporter_name', 'Transporter'], ['employment_type', 'Employment type'], ['employment_status', 'Employment status'], ['licence_status', 'Licence status'], ['document_status', 'Document status'], ['availability', 'Availability'], ['status', 'Driver status']], d.rows); }));
r.get('/drivers/:id', h(async (req) => withDuty(await C.get(id(req), req.user))));
r.get('/drivers/:id/profile', h((req) => C.get(id(req), req.user)));
r.put('/drivers/:id', P('driver.edit'), h((req) => C.save(B(req), req.user, id(req), F(req))));
r.put('/drivers/:id/profile', P('driver.edit'), h((req) => C.save(B(req), req.user, id(req), F(req))));
r.get('/drivers/:id/photo', fileRoute(async (req, res) => res.sendFile(await C.photo(id(req)))));
r.post('/drivers/:id/activate', P('driver.edit'), h((req) => C.activate(id(req), req.user)));
r.post('/drivers/:id/deactivate', P('driver.edit'), h((req) => C.deactivate(id(req), B(req), req.user)));
r.get('/drivers/:id/history', h((req) => C.history(id(req), req.query)));
r.get('/drivers/:id/audit-logs', P('audit.view'), h((req) => C.auditLogs(id(req), req.query)));
r.get('/drivers/:id/trips', P('performance.view'), h((req) => O.tripHistory(id(req), req.query)));
r.get('/drivers/:id/performance', P('performance.view'), h((req) => O.performance(id(req), req.query)));
r.get('/drivers/:id/safety-records', P('performance.view'), h((req) => O.safetyRecords(id(req))));
r.post('/drivers/:id/safety-incidents', P('safety.manage'), h((req) => O.addIncident(id(req), B(req), req.user), 201));
r.post('/drivers/:id/training', P('safety.manage'), h((req) => O.addTraining(id(req), B(req), req.user), 201));
r.post('/drivers/:id/improvement-plans', P('safety.manage'), h((req) => O.addPlan(id(req), B(req), req.user), 201));
r.post('/drivers/:id/improvement-plans/:pid/close', P('safety.manage'), h((req) => O.closePlan(id(req), Number(req.params.pid), req.user)));
r.post('/drivers/:id/sync-app', P('driver.edit'), h(async (req) => { const AS = require('../services/driver/AppSync'); await AS.syncDriver(id(req)); return C.get(id(req), req.user); }));   // pull the driver's app uploads/profile into this record
r.get('/drivers/:id/employment', h((req) => C.employment(id(req), req.user)));
r.post('/drivers/:id/employment', P('employment.manage'), h((req) => C.addEmployment(id(req), B(req), req.user, F(req)), 201));
r.put('/drivers/:id/employment/:eid', P('employment.manage'), h((req) => C.updateEmployment(id(req), Number(req.params.eid), B(req), req.user, F(req))));
r.get('/drivers/:id/employment/:eid/contract', fileRoute(async (req, res) => res.sendFile(await C.contractFile(id(req), Number(req.params.eid), req.user))));
r.get('/drivers/:id/licences', h((req) => C.licences(id(req), req.user)));
r.post('/drivers/:id/licences', P('driver.edit'), h((req) => C.addLicence(id(req), B(req), F(req), req.user), 201));
r.get('/drivers/:id/documents', h((req) => C.documents(id(req), req.user)));
r.post('/drivers/:id/documents', P('driver.edit'), h((req) => C.addDocument(id(req), B(req), F(req), req.user), 201));
r.post('/drivers/:id/documents/request', P('documents.approve'), h((req) => C.requestDocument(id(req), B(req), req.user)));
r.post('/drivers/:id/documents/not-applicable', P('documents.approve'), h((req) => C.markNotApplicable(id(req), B(req), req.user), 201));
r.get('/drivers/:id/assignments', h((req) => O.assignments({ ...req.query, driver_id: id(req) })));
r.put('/drivers/:id/duty', P('availability.manage'), h((req) => require('../services/SmartAlert').setDutyByStaff(id(req), B(req).on_duty === true || B(req).on_duty === 'true', 'ASHIA Admin', null, req.user && req.user.id)));   // On / off duty switch: logged, driver told by push
r.put('/drivers/:id/availability', P('availability.manage'), h((req) => O.setAvailability(id(req), B(req), req.user)));
r.get('/drivers/:id/availability-history', h((req) => O.availabilityHistory(id(req))));
r.get('/drivers/:id/suspensions', h((req) => O.suspensions({ ...req.query, driver_id: id(req) })));
r.get('/drivers/:id/disciplinary-history', h((req) => O.disciplinary(id(req))));
r.post('/drivers/:id/suspend', P('suspend'), h((req) => O.suspend(id(req), B(req), F(req), req.user, false), 201));
r.post('/drivers/:id/restrict', P('suspend'), h((req) => O.suspend(id(req), B(req), F(req), req.user, true), 201));
r.post('/drivers/:id/reactivate', P('reactivate'), h((req) => O.reactivateDriver(id(req), B(req), req.user)));

// applications
const PQ = require('../services/driver/PartnerQueue');   // verification queue for drivers created by transporters
r.get('/partner-queue', h((req) => PQ.list(req.query)));
r.post('/partner-queue/:id/approve', P('driver.edit'), h((req) => PQ.decide(id(req), 'approve', B(req), req.user)));
r.post('/partner-queue/:id/reject', P('driver.edit'), h((req) => PQ.decide(id(req), 'reject', B(req), req.user)));
r.get('/applications', h((req) => C.appList(req.query)));
r.post('/applications', P('driver.create'), h((req) => C.appCreate(B(req), F(req), req.user, 'Web Portal'), 201));
r.get('/applications/:id', h((req) => C.appGet(id(req), req.user)));
r.get('/applications/:id/photo', fileRoute(async (req, res) => res.sendFile(await C.appPhoto(id(req)))));
r.post('/applications/:id/documents', P('applications.review'), h((req) => C.appDocument(id(req), B(req), F(req), req.user), 201));
for (const [path, action] of [['approve', 'approve'], ['reject', 'reject'], ['request-information', 'request-info'], ['review', 'review'], ['withdraw', 'withdraw'], ['remarks', 'remark']]) r.post(`/applications/:id/${path}`, h((req) => C.appAction(id(req), action, B(req), req.user, F(req))));

// licences
r.get('/licences', h((req) => C.licenceList(req.query)));
r.put('/licences/:id', P('driver.edit'), h((req) => C.updateLicence(id(req), B(req), F(req), req.user)));
for (const a of ['verify', 'reject', 'request-correction', 'review']) r.post(`/licences/:id/${a}`, P('licence.verify'), h((req) => C.licenceAction(id(req), a, B(req), req.user)));
r.get('/licences/:id/history', h((req) => C.licenceHistory(id(req))));
r.get('/licences/:id/file/:side', fileRoute(async (req, res) => res.sendFile(await C.licenceFile(id(req), req.params.side, req.user))));

// documents
r.get('/documents', h((req) => C.docList(req.query, req.user)));
r.get('/documents/:id', h((req) => C.getDocument(id(req), req.user)));
r.put('/documents/:id', P('driver.edit'), h((req) => C.updateDocument(id(req), B(req), F(req), req.user)));
for (const a of ['verify', 'reject', 'request-correction', 'review']) r.post(`/documents/:id/${a}`, P('documents.approve'), h((req) => C.documentAction(id(req), a, B(req), req.user)));
r.get('/documents/:id/file', fileRoute(async (req, res) => { const { x, file } = await C.documentFile(id(req), req.user); send(res, file, x.filename, x.mime, !!req.query.download); }));

// availability, shifts, leave
r.get('/availability', h(async (req) => withDuty(await O.availability(req.query))));
r.get('/calendar', h((req) => O.calendar(req.query)));
r.get('/shifts', h((req) => O.shifts(req.query)));
r.post('/shifts', P('availability.manage'), h((req) => O.saveShift(B(req), req.user), 201));
r.put('/shifts/:id', P('availability.manage'), h((req) => O.saveShift(B(req), req.user, id(req))));
r.delete('/shifts/:id', P('availability.manage'), h((req) => O.cancelShift(id(req), req.user)));
r.get('/leaves', h((req) => O.leaves(req.query)));
r.post('/leaves', P('availability.manage'), h((req) => O.addLeave(B(req), req.user), 201));
r.delete('/leaves/:id', P('availability.manage'), h((req) => O.cancelLeave(id(req), req.user)));

// assignments (Dispatch & Allocation is the source of truth)
r.get('/assignments', h((req) => O.assignments(req.query)));
r.post('/assignments', P('assign'), h((req) => O.assign(B(req), req.user), 201));
r.get('/dispatch-requests', h((req) => O.dispatchRequests(req.query)));
r.get('/eligible-drivers', h((req) => O.eligibleDrivers(req.query.job_id, req.query)));
r.get('/eligible-vehicles', h((req) => O.eligibleVehicles(req.query.job_id, req.query)));
r.get('/assignments/:id', h((req) => O.assignment(id(req))));
r.put('/assignments/:id', P('assign'), h((req) => O.notify(id(req), B(req), req.user)));
r.post('/assignments/:id/confirm', P('assign'), h((req) => O.respond(id(req), B(req), req.user)));
r.post('/assignments/:id/cancel', P('assign'), h((req) => O.cancel(id(req), B(req), req.user)));
r.post('/assignments/:id/reassign', P('reassign'), h((req) => O.reassign(id(req), B(req), req.user)));
r.post('/assignments/:id/approve', P('assign'), h((req) => O.approve(id(req), B(req), req.user)));
r.post('/assignments/:id/notify', P('assign'), h((req) => O.notify(id(req), B(req), req.user)));

// performance & safety
r.get('/performance', P('performance.view'), h((req) => O.leaderboard(req.query)));
r.get('/analytics', P('performance.view'), h((req) => O.analytics(req.query)));
r.get('/incidents', P('performance.view'), h((req) => O.incidents(req.query)));
r.get('/incidents/:id', P('performance.view'), h((req) => O.incident(id(req))));
r.put('/incidents/:id', P('safety.manage'), h((req) => O.updateIncident(id(req), B(req), req.user)));
r.post('/incidents/:id/void', P('safety.manage'), h((req) => O.voidIncident(id(req), B(req), req.user)));
r.get('/reports/:name', P('performance.view'), fileRoute(async (req, res) => { const out = await O.report(req.params.name, req.query); if (req.query.format === 'csv') return csv(res, req.params.name, out.columns, out.rows); return res.json({ success: true, data: { ...out, columns: out.columns.map((c) => ({ key: c[0], label: c[1] })) } }); }));

// suspensions & discipline
r.get('/suspensions', h((req) => O.suspensions(req.query)));
r.get('/suspensions/:id', h((req) => O.suspension(id(req))));
r.post('/suspensions/:id/investigation', P('suspend'), h((req) => O.investigate(id(req), B(req), req.user)));
r.post('/suspensions/:id/remarks', P('suspend'), h((req) => O.remark(id(req), B(req), req.user), 201));
r.post('/suspensions/:id/evidence', P('suspend'), h((req) => O.addEvidence(id(req), F(req), req.user), 201));
r.get('/suspensions/:id/evidence', P('suspend'), fileRoute(async (req, res) => { const e = await O.evidenceFile(id(req), req.user); send(res, e.file, e.name, null, !!req.query.download); }));
r.post('/suspensions/:id/request-reinstatement', P('suspend'), h((req) => O.requestReinstatement(id(req), B(req), req.user)));
r.post('/suspensions/:id/reinstate', P('reactivate'), h((req) => O.decideReinstatement(id(req), true, B(req), req.user)));
r.post('/suspensions/:id/decline-reinstatement', P('reactivate'), h((req) => O.decideReinstatement(id(req), false, B(req), req.user)));

r.use((req, res) => res.status(404).json({ success: false, message: 'API endpoint not found.' }));
module.exports = r;
