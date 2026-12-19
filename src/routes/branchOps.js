'use strict';
/**
 * Branches & Regions JSON API, mounted at /admin/branches-api (session + CSRF + RBAC + branch/region data scope).
 * Static paths are registered before the /:id routes.
 */
const express = require('express');
const { auth } = require('../middleware/auth');
const portalAccess = require('../middleware/PortalAccess');
const Access = require('../support/Access');
const B = require('../services/BranchOps');
const { State, City } = require('country-state-city');

const r = express.Router();
const wrap = (fn, status = 200) => async (req, res) => {
  try { const data = await fn(req, res); if (data !== undefined && !res.headersSent) res.status(status).json({ success: true, data }); } catch (e) {
    const s = e.status || 500; if (s >= 500) console.error('[branches]', e);
    const dev = process.env.NODE_ENV !== 'production';
    res.status(s).json({ success: false, message: s >= 500 ? (dev && e && e.message ? 'Unexpected server error: ' + e.message : 'Unexpected server error.') : e.message, errors: e.errors || undefined });
  }
};
const body = (req) => req.body || {};
const sendCsv = (res, name, text) => { res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="${name}"`); res.send(text); };
const sendXlsx = (res, name, title, rows) => { res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'); res.setHeader('Content-Disposition', `attachment; filename="${name}"`); res.send(require('../support/Xlsx').build(rows, title)); };
const sendPdf = (res, name, title, rows) => {
  const PDF = require('pdfkit'); const doc = new PDF({ size: 'A4', layout: 'landscape', margin: 36 }); res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', `attachment; filename="${name}"`); doc.pipe(res);
  doc.fontSize(16).fillColor('#123B78').text('ASHIA Logistics - ' + title); doc.fontSize(9).fillColor('#555').text('Generated ' + new Date().toISOString().slice(0, 16).replace('T', ' ')); doc.moveDown(0.6);
  const cols = rows[0] ? rows[0].length : 1; const w = (doc.page.width - 72) / cols; const line = (r, bold) => { const y = doc.y; if (y > doc.page.height - 60) { doc.addPage(); } const yy = doc.y; r.forEach((c, i) => doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8).fillColor('#202B3C').text(String(c == null ? '' : c), 36 + i * w, yy, { width: w - 4, height: 22, ellipsis: true })); doc.y = yy + 20; doc.moveTo(36, doc.y - 3).lineTo(doc.page.width - 36, doc.y - 3).strokeColor('#dde5f0').stroke(); };
  rows.forEach((r, i) => line(r, i === 0)); if (rows.length < 2) doc.fontSize(10).text('No records for the selected filters.'); doc.end();
};
const guard = (fn) => async (req, res) => { try { await fn(req, res); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.status ? e.message : 'Unexpected server error.' }); } };

r.use(auth, portalAccess, (req, res, next) => (Access.can(req.user, 'branches') ? next() : res.status(403).json({ success: false, message: 'You do not have access to Branches & Regions.' })));
for (const p of ['id', 'did', 'aid', 'tid', 'sid', 'zid']) r.param(p, (req, res, next, v) => (/^\d+$/.test(v) ? next() : res.status(404).json({ success: false, message: 'Record not found.' })));

// reference + dashboard
r.get('/reference', wrap((req) => B.reference(req.user)));
r.get('/staff', wrap((req) => B.staff({ search: String(req.query.search || '').trim() || undefined })));
r.get('/dashboard', wrap((req) => B.dashboard(req.query, req.user)));
r.get('/dashboard/statistics', wrap(async (req) => (await B.dashboard(req.query, req.user)).stats));
r.get('/dashboard/performance', wrap(async (req) => { const d = await B.dashboard(req.query, req.user); return { branches: d.operational_branches, charts: d.charts }; }));
r.post('/notifications/read', wrap((req) => B.markNotificationsRead(req.user)));
// countries / regions
r.post('/countries', wrap((req) => B.countryCreate(body(req), req.user), 201));
r.get('/regions', wrap((req) => B.regionList(req.query, req.user)));
r.post('/regions', wrap((req) => B.regionCreate(body(req), req.user), 201));
r.get('/regions/:id', wrap((req) => B.regionGet(req.params.id, req.user)));
r.put('/regions/:id', wrap((req) => B.regionUpdate(req.params.id, body(req), req.user)));
r.delete('/regions/:id', wrap((req) => B.regionDelete(req.params.id, req.user)));
r.get('/regions/:id/branches', wrap(async (req) => (await B.regionGet(req.params.id, req.user)).branches));
r.post('/regions/:id/branches', wrap((req) => B.regionAssignBranch(req.params.id, body(req), req.user)));
r.post('/regions/:id/states', wrap((req) => B.stateSave(req.params.id, body(req), req.user), 201));
r.put('/regions/:id/states/:sid', wrap((req) => B.stateSave(req.params.id, body(req), req.user, req.params.sid)));
r.post('/regions/:id/zones', wrap((req) => B.zoneSave(req.params.id, body(req), req.user), 201));
r.put('/regions/:id/zones/:zid', wrap((req) => B.zoneSave(req.params.id, body(req), req.user, req.params.zid)));
r.get('/regions/:id/performance', wrap((req) => B.regionPerformance(req.params.id, req.query, req.user)));
// registration helpers
r.get('/registration', wrap((req) => B.reference(req.user)));
r.post('/registration', wrap((req) => B.branchCreate(body(req), req.user, req.files || []), 201));
// Complete state / city lists (country-state-city dataset) for the branch form's dependent dropdowns.
const iso2 = (v) => String(v || '').trim().toUpperCase().slice(0, 3);
r.get('/registration/geo-states', wrap((req) => State.getStatesOfCountry(iso2(req.query.country)).map((s) => ({ name: s.name, code: s.isoCode })).sort((a, b) => a.name.localeCompare(b.name))));
r.get('/registration/geo-cities', wrap((req) => { const c = iso2(req.query.country), s = String(req.query.state || '').trim().toUpperCase().slice(0, 10); const list = s ? City.getCitiesOfState(c, s) : City.getCitiesOfCountry(c) || []; return [...new Set(list.map((x) => x.name))].sort((a, b) => a.localeCompare(b)); }));
r.get('/registration/suggest-code', wrap((req) => B.codeSuggest(req.query).then((code) => ({ code }))));
r.post('/registration/check-duplicate', wrap((req) => B.duplicateCheck(body(req), body(req).id)));
// targets (static before /:id)
r.get('/targets', wrap((req) => B.targetList(req.query, req.user)));
r.get('/targets/compare', wrap((req) => B.compare(req.query, req.user)));
r.put('/targets/:tid', wrap((req) => B.targetUpdate(req.params.tid, body(req), req.user)));
r.post('/targets/:tid/approve', wrap((req) => B.targetApprove(req.params.tid, {}, req.user)));
r.post('/targets/:tid/reject', wrap((req) => B.targetApprove(req.params.tid, { ...body(req), reject: true }, req.user)));
r.get('/targets/:tid/history', wrap((req) => B.targetHistory(req.params.tid, req.user)));
r.get('/targets/:tid/track', wrap((req) => B.trackTarget(req.params.tid, req.query, req.user)));
// reports (aggregate)
r.get('/reports/financial', wrap((req) => B.financial(req.query, req.user)));
r.get('/reports/operational', wrap((req) => B.operational(req.query, req.user)));
r.get('/reports/transactions', wrap((req) => B.transactions(req.query, req.user)));
r.get('/reports/export/:kind/:fmt', guard(async (req, res) => {
  const { kind, fmt } = req.params; if (!['financial', 'operational'].includes(kind)) return res.status(404).json({ success: false, message: 'Unknown report.' });
  const rows = await B.exportReport(req.query, req.user, kind); const name = `branch-${kind}-report`;
  if (fmt === 'pdf') return sendPdf(res, name + '.pdf', `Branch ${kind} report`, rows);
  if (fmt === 'excel' || fmt === 'xlsx') return sendXlsx(res, name + '.xlsx', `${kind} report`, rows);
  if (fmt === 'csv') return sendCsv(res, name + '.csv', B.csv(rows));
  return res.status(404).json({ success: false, message: 'Unknown format.' });
}));
r.get('/assignments', wrap((req) => B.assignmentList(req.query, req.user)));
// branch directory
r.get('/', wrap((req) => B.list(req.query, req.user)));
r.post('/', wrap((req) => B.branchCreate(body(req), req.user, req.files || []), 201));
r.get('/export', guard(async (req, res) => { const rows = await B.exportDirectoryRows(req.query, req.user); if (req.query.format === 'csv') return sendCsv(res, 'branch-directory.csv', B.csv(rows)); if (req.query.format === 'pdf') return sendPdf(res, 'branch-directory.pdf', 'Branch directory', rows); return sendXlsx(res, 'branch-directory.xlsx', 'Branch directory', rows); }));
// per-branch
r.get('/:id', wrap((req) => B.detail(req.params.id, req.user)));
r.put('/:id', wrap((req) => B.branchUpdate(req.params.id, body(req), req.user)));
r.put('/:id/registration', wrap((req) => B.branchUpdate(req.params.id, body(req), req.user)));
r.get('/:id/overview', wrap((req) => B.detail(req.params.id, req.user)));
r.get('/:id/history', wrap((req) => B.history(req.params.id, req.user)));
r.post('/:id/submit', wrap((req) => B.submit(req.params.id, req.user)));
r.post('/:id/approve', wrap((req) => B.approve(req.params.id, req.user)));
r.post('/:id/reject', wrap((req) => B.reject(req.params.id, body(req).reason, req.user)));
r.post('/:id/status', wrap((req) => B.changeStatus(req.params.id, body(req).status, body(req).reason, req.user)));
r.post('/:id/suspend', wrap((req) => B.changeStatus(req.params.id, 'Suspended', body(req).reason, req.user)));
r.post('/:id/reactivate', wrap((req) => B.changeStatus(req.params.id, 'Active', body(req).reason || 'Reactivated', req.user)));
r.get('/:id/documents', wrap((req) => B.documents(req.params.id, req.user)));
r.post('/:id/documents', wrap((req) => B.uploadDocument(req.params.id, (req.files || [])[0], req.user), 201));
r.get('/:id/documents/:did/file', guard(async (req, res) => { const d = await B.documentFile(req.params.id, req.params.did, req.user); if (d.mime) res.type(d.mime); res.setHeader('Content-Disposition', `inline; filename="${String(d.name).replace(/"/g, '')}"`); res.sendFile(d.file); }));
r.get('/:id/configuration', wrap((req) => B.config(req.params.id, req.user)));
r.put('/:id/configuration', wrap((req) => B.configUpdate(req.params.id, body(req), req.user)));
r.get('/:id/services', wrap(async (req) => { const c = await B.config(req.params.id, req.user); return { enabled: c.general.services, available: B.SERVICES }; }));
r.put('/:id/services', wrap(async (req) => (await B.configUpdate(req.params.id, { services: body(req).services || [] }, req.user)).services));
r.get('/:id/departments', wrap((req) => B.departments(req.params.id, req.user)));
r.post('/:id/departments', wrap((req) => B.departmentSave(req.params.id, body(req), req.user), 201));
r.put('/:id/departments/:did', wrap((req) => B.departmentSave(req.params.id, body(req), req.user, req.params.did)));
r.get('/:id/departments/:did/employees', wrap((req) => B.deptEmployees(req.params.id, req.params.did, req.user)));
r.get('/:id/employees', wrap((req) => B.employees(req.params.id, req.query, req.user)));
r.post('/:id/employees', wrap((req) => B.assign(req.params.id, body(req), req.user), 201));
r.get('/:id/hierarchy', wrap((req) => B.hierarchy(req.params.id, req.user)));
r.put('/:id/employees/:aid', wrap((req) => B.assignmentUpdate(req.params.id, req.params.aid, body(req), req.user)));
r.get('/:id/employees/:aid/history', wrap((req) => B.employeeHistory(req.params.id, req.params.aid, req.user)));
r.post('/:id/employees/:aid/transfer', wrap((req) => B.transfer(req.params.id, req.params.aid, body(req), req.user)));
r.post('/:id/employees/:aid/remove', wrap((req) => B.removeAssignment(req.params.id, req.params.aid, body(req), req.user)));
r.get('/:id/targets', wrap((req) => B.targetList(req.query, req.user, req.params.id)));
r.post('/:id/targets', wrap((req) => B.targetCreate(req.params.id, body(req), req.user), 201));
r.get('/:id/performance', wrap((req) => B.performance(req.params.id, req.query, req.user)));
r.get('/:id/performance/history', wrap((req) => B.performanceHistory(req.params.id, req.user)));
r.get('/:id/financial-reports', wrap((req) => B.financial({ ...req.query, branch_id: req.params.id }, req.user)));
r.get('/:id/operational-reports', wrap((req) => B.operational({ ...req.query, branch_id: req.params.id }, req.user)));
r.get('/:id/revenue', wrap(async (req) => B.transactions({ ...req.query, type: 'invoice', branch_id: req.params.id }, req.user)));
r.get('/:id/expenses', wrap(async (req) => B.transactions({ ...req.query, type: 'expense', branch_id: req.params.id }, req.user)));
r.get('/:id/bookings', wrap(async (req) => { await B.canSeeBranch(req.user, req.params.id); B.need(req.user, 'view_operational'); return require('../models').sequelize.query('SELECT id, number, service, origin, destination, status, amount, created_at FROM bookings WHERE COALESCE(responsible_branch_id, branch_id) = :b AND deleted_at IS NULL ORDER BY id DESC LIMIT 100', { replacements: { b: Number(req.params.id) }, type: 'SELECT' }); }));
r.get('/:id/shipments', wrap(async (req) => { await B.canSeeBranch(req.user, req.params.id); B.need(req.user, 'view_operational'); return require('../models').sequelize.query('SELECT id, number, service, origin, destination, status, eta, delivered_at, created_at FROM shipments WHERE branch_id = :b AND deleted_at IS NULL ORDER BY id DESC LIMIT 100', { replacements: { b: Number(req.params.id) }, type: 'SELECT' }); }));
r.get('/:id/warehouse', wrap(async (req) => { await B.canSeeBranch(req.user, req.params.id); B.need(req.user, 'view_operational'); const sq = require('../models').sequelize; const rep = { replacements: { b: Number(req.params.id) }, type: 'SELECT' }; return { warehouses: await sq.query('SELECT id, code, name, city, status, capacity FROM warehouses WHERE branch_id = :b AND deleted_at IS NULL', rep), movements: await sq.query('SELECT m.id, m.type, m.quantity, m.ref_no, m.created_at, w.name warehouse FROM wms_movements m JOIN warehouses w ON w.id = m.warehouse_id WHERE w.branch_id = :b AND m.deleted_at IS NULL ORDER BY m.id DESC LIMIT 50', rep) }; }));

// Turn body-parser / upload errors (e.g. file too large) into JSON instead of the HTML error page.
r.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  const s = err && (err.status || err.statusCode || (err.code === 'LIMIT_FILE_SIZE' ? 413 : 500));
  res.status(s || 500).json({ success: false, message: s === 413 ? 'The file is too large.' : (s && s < 500 && err.message) || 'Unexpected server error.' });
});

module.exports = r;
