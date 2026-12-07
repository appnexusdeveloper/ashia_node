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

const r = express.Router();
const wrap = (fn, status = 200) => async (req, res) => {
  try { const data = await fn(req, res); if (data !== undefined && !res.headersSent) res.status(status).json({ success: true, data }); } catch (e) {
    const s = e.status || 500; if (s >= 500) console.error('[branches]', e);
    res.status(s).json({ success: false, message: s >= 500 ? 'Unexpected server error.' : e.message, errors: e.errors || undefined });
  }
};
const body = (req) => req.body || {};
const sendCsv = (res, name, text) => { res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="${name}"`); res.send(text); };
const sendPdf = (res, name, title, rows) => { res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', `attachment; filename="${name}"`); res.send(require('../support/SimplePdf').render(title, rows.map((x) => x.join('   |   ').slice(0, 110)))); };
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
  if (fmt === 'pdf') return sendPdf(res, name + '.pdf', `Branch ${kind} report`, rows); if (fmt !== 'excel' && fmt !== 'csv') return res.status(404).json({ success: false, message: 'Unknown format.' });
  return sendCsv(res, name + '.csv', B.csv(rows));
}));
r.get('/assignments', wrap((req) => B.assignmentList(req.query, req.user)));
// branch directory
r.get('/', wrap((req) => B.list(req.query, req.user)));
r.post('/', wrap((req) => B.branchCreate(body(req), req.user, req.files || []), 201));
r.get('/export', guard(async (req, res) => sendCsv(res, 'branch-directory.csv', await B.exportDirectory(req.query, req.user))));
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

module.exports = r;
