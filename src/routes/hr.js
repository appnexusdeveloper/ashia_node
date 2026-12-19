'use strict';
/** HR & Employees: the 8 sidebar screens (/admin/hr/{screen}) + JSON API at /admin/hr-api (session + CSRF + RBAC enforced in services/Hr). Mounted before the generic /admin/{module}/{screen}. */
const express = require('express');
const { auth } = require('../middleware/auth');
const Access = require('../support/Access');
const Portal = require('../support/Portal');
const H = require('../services/Hr');

const SCREENS = ['hr-dashboard', 'employee-directory', 'employee-profile', 'departments', 'attendance-leave', 'internal-tasks', 'employee-performance', 'announcements'];
const h = (fn, status) => async (req, res) => {
  try { const out = await fn(req, res); if (out !== undefined && !res.headersSent) res.status(status || 200).json({ success: true, data: out }); } catch (e) {
    const s = e.status && e.status < 600 ? e.status : 500; if (s >= 500) console.error('[hr]', e.message, e.parent && e.parent.message, e.sql || '');
    if (!res.headersSent) res.status(s).json({ success: false, message: s >= 500 ? (process.env.NODE_ENV !== 'production' ? 'Server error: ' + e.message : 'Unexpected server error.') : e.message, errors: e.errors || undefined });
  }
};
const gate = (req, res, next) => (Access.can(req.user, 'hr') ? next() : (req.expectsJson() ? res.status(403).json({ success: false, message: 'You do not have access to HR & Employees.' }) : res.status(403).render('auth/denied', { code: 403 })));
const web = express.Router();
web.get('/admin/hr/:screen/create', auth, gate, (req, res, next) => (SCREENS.includes(req.params.screen) ? res.redirect(`/admin/hr/${req.params.screen}?new=1`) : next()));
web.get('/admin/hr/:screen/:id/edit', auth, gate, (req, res, next) => (SCREENS.includes(req.params.screen) && /^\d+$/.test(req.params.id) ? res.redirect(`/admin/hr/${req.params.screen}?id=${req.params.id}&edit=1`) : next()));
web.get('/admin/hr/:screen/:id', auth, gate, (req, res, next) => (SCREENS.includes(req.params.screen) && /^\d+$/.test(req.params.id) ? res.redirect(`/admin/hr/${req.params.screen}?id=${req.params.id}`) : next()));
web.get('/admin/hr/:screen', auth, gate, async (req, res, next) => {
  if (!SCREENS.includes(req.params.screen)) return next();
  const m = await Portal.module('hr'); const sc = await Portal.screen('hr', req.params.screen); if (!m || !sc) return next();
  res.render('screens/hr', { module: 'hr', mod: m, slug: req.params.screen, screen: sc, dash: null, cfg: { screen: req.params.screen, role: H.roleOf(req.user), query: req.query } });
});

const api = express.Router(); const pre = [auth, gate];
const u = (r) => r.user; const b = (r) => r.body || {}; const f = (r) => r.files || [];
const M = (method, path, fn, status) => api[method](path, ...pre, h(fn, status));
const dl = (path, fn) => api.get(path, ...pre, async (req, res) => { try { const o = await fn(req); res.set({ 'Content-Type': o.type, 'Content-Disposition': `attachment; filename="${o.name}"`, 'X-Content-Type-Options': 'nosniff' }).send(o.body); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.status && e.status < 500 ? e.message : 'Unexpected server error.' }); } });
const csvDl = (path, name, fn) => dl(path, async (r) => ({ type: 'text/csv; charset=utf-8', name, body: await fn(r) }));
api.param('id', (req, res, next, v) => (/^\d+$/.test(v) ? next() : res.status(404).json({ success: false, message: 'Record not found.' })));
M('get', '/reference', (r) => H.reference(u(r)));
M('get', '/me', (r) => H.myProfile(u(r)));
M('get', '/notifications', (r) => H.myNotifs(u(r))); M('post', '/notifications/read', (r) => H.readNotifs(u(r)));
// dashboard
M('get', '/dashboard', (r) => H.dashboard(r.query, u(r)));
for (const p of ['employees', 'attendance', 'leaves', 'tasks', 'performance']) M('get', `/dashboard/${p}`, (r) => H.dashboardPart(p, r.query, u(r)));
csvDl('/dashboard/export', 'hr-dashboard.csv', async (r) => { const d = await H.dashboard(r.query, u(r)); return ['Metric,Value', ...Object.entries(d.kpis).map(([k, v]) => `${k},${v}`)].join('\n'); });
// employees
csvDl('/employees/export', 'employees.csv', (r) => H.empCsv(r.query, u(r)));
M('get', '/employees', (r) => H.empList(r.query, u(r))); M('post', '/employees', (r) => H.empCreate(b(r), u(r), f(r)), 201);
M('get', '/employees/:id', (r) => H.empGet(r.params.id, u(r))); M('put', '/employees/:id', (r) => H.empUpdate(r.params.id, b(r), u(r)));
M('get', '/employees/:id/profile', (r) => H.empProfile(r.params.id, u(r))); M('get', '/employees/:id/history', (r) => H.empHistory(r.params.id, u(r)));
M('post', '/employees/:id/status', (r) => H.empStatus(r.params.id, b(r), u(r)));
M('get', '/employees/:id/documents', (r) => H.docList(r.params.id, u(r))); M('post', '/employees/:id/documents', (r) => H.docUpload(r.params.id, b(r), u(r), f(r)), 201);
M('post', '/employees/:id/photo', (r) => H.empPhoto(r.params.id, u(r), f(r)));
dl('/employees/:id/photo', async (r) => { const d = await H.photoFile(r.params.id, u(r)); return { type: d.mime, name: d.name, body: d.body }; });
dl('/documents/:id/download', async (r) => { const d = await H.docFile(r.params.id, u(r)); return { type: d.mime, name: d.name.replace(/[^\w.\- ]/g, '_'), body: d.body }; });
// departments & designations
M('get', '/departments', (r) => H.deptList(r.query)); M('post', '/departments', (r) => H.deptSave(b(r), u(r)), 201); M('put', '/departments/:id', (r) => H.deptSave(b(r), u(r), r.params.id));
M('get', '/departments/:id/employees', (r) => H.deptEmployees(r.params.id)); M('get', '/hierarchy', () => H.hierarchy()); M('post', '/reassign', (r) => H.reassign(b(r), u(r)));
M('get', '/designations', (r) => H.desigList(r.query)); M('post', '/designations', (r) => H.desigSave(b(r), u(r)), 201); M('put', '/designations/:id', (r) => H.desigSave(b(r), u(r), r.params.id)); M('get', '/designations/:id/employees', (r) => H.desigEmployees(r.params.id));
csvDl('/departments/export', 'departments.csv', async (r) => { const d = await H.deptList(r.query); return ['Code,Name,Head,Branch,Employees,Designations,Status', ...d.map((x) => [x.code, x.name, x.head_name, x.branch, x.employees, x.designations, x.status].map((c) => `"${c == null ? '' : c}"`).join(','))].join('\n'); });
// attendance
csvDl('/attendance/export', 'attendance.csv', (r) => H.attCsv(r.query, u(r)));
M('get', '/attendance', (r) => H.attList(r.query, u(r))); M('post', '/attendance', (r) => H.attMark(b(r), u(r)), 201);
M('post', '/attendance/check-in', (r) => H.checkIn(b(r), u(r)), 201); M('post', '/attendance/check-out', (r) => H.checkOut(b(r), u(r)));
M('get', '/attendance/summary', (r) => H.attSummary(r.query, u(r))); M('get', '/attendance/corrections', (r) => H.corrList(r.query, u(r)));
M('post', '/attendance/corrections/:id/approve', (r) => H.corrDecide(r.params.id, true, b(r), u(r))); M('post', '/attendance/corrections/:id/reject', (r) => H.corrDecide(r.params.id, false, b(r), u(r)));
M('put', '/attendance/:id', (r) => H.corrRequest(r.params.id, b(r), u(r)), 201); M('post', '/attendance/:id/correction', (r) => H.corrRequest(r.params.id, b(r), u(r)), 201);
M('get', '/attendance/employee/:id', (r) => H.attList({ ...r.query, employee_id: r.params.id }, u(r))); M('get', '/attendance/calendar/:id', (r) => H.attCalendar(r.params.id, r.query.month, u(r)));
// leave
csvDl('/leaves/export', 'leaves.csv', (r) => H.leaveCsv(r.query, u(r)));
M('get', '/leave-types', () => H.leaveTypes()); M('post', '/leave-types', (r) => H.leaveTypeSave(b(r), u(r)), 201); M('put', '/leave-types/:id', (r) => H.leaveTypeSave(b(r), u(r), r.params.id));
M('get', '/holidays', () => H.holidays()); M('post', '/holidays', (r) => H.holidaySave(b(r), u(r)), 201); M('get', '/leaves/balances/:id', (r) => H.balanceFor(r.params.id, u(r), r.query.year));
M('get', '/leaves', (r) => H.leaveList(r.query, u(r))); M('post', '/leaves', (r) => H.leaveApply(b(r), u(r), f(r)), 201); M('get', '/leaves/:id', (r) => H.leaveGet(r.params.id, u(r))); M('put', '/leaves/:id', (r) => H.leaveEdit(r.params.id, b(r), u(r)));
for (const [p, a] of [['approve', 'approve'], ['reject', 'reject'], ['cancel', 'cancel'], ['request-info', 'info']]) M('post', `/leaves/:id/${p}`, (r) => H.leaveDecide(r.params.id, a, b(r), u(r)));
// tasks
csvDl('/tasks/export', 'tasks.csv', (r) => H.taskCsv(r.query, u(r)));
M('get', '/tasks', (r) => H.taskList(r.query, u(r))); M('post', '/tasks', (r) => H.taskCreate(b(r), u(r)), 201); M('get', '/tasks/:id', (r) => H.taskGet(r.params.id, u(r))); M('put', '/tasks/:id', (r) => H.taskEdit(r.params.id, b(r), u(r)));
M('post', '/tasks/:id/assign', (r) => H.taskAssign(r.params.id, b(r), u(r)));
for (const a of ['accept', 'progress', 'comment', 'submit', 'approve', 'reject', 'changes', 'cancel', 'complete']) M('post', `/tasks/:id/${a}`, (r) => H.taskAct(r.params.id, a, b(r), u(r), f(r)));
dl('/tasks/:id/files/:lid', async (r) => { const x = await H.taskFile(r.params.id, r.params.lid, u(r)); return { type: x.mime, name: x.name, body: x.body }; });
// performance
csvDl('/performance/export', 'performance.csv', (r) => H.perfCsv(r.query, u(r)));
M('get', '/performance/summary', (r) => H.perfSummary(r.query, u(r)));
M('get', '/performance/targets', (r) => H.targetList(r.query, u(r))); M('post', '/performance/targets', (r) => H.targetSave(b(r), u(r)), 201); M('put', '/performance/targets/:id', (r) => H.targetSave(b(r), u(r), r.params.id)); M('post', '/performance/targets/:id/progress', (r) => H.targetProgress(r.params.id, b(r), u(r)));
M('get', '/performance/reviews', (r) => H.reviewList(r.query, u(r))); M('post', '/performance/reviews', (r) => H.reviewSave(b(r), u(r)), 201); M('put', '/performance/reviews/:id', (r) => H.reviewSave(b(r), u(r), r.params.id));
for (const a of ['submit', 'approve', 'reject']) M('post', `/performance/reviews/:id/${a}`, (r) => H.reviewAct(r.params.id, a, b(r), u(r)));
// announcements
csvDl('/announcements/export', 'announcements.csv', (r) => H.annCsv(u(r)));
M('get', '/announcements', (r) => H.annList(r.query, u(r))); M('post', '/announcements', (r) => H.annSave(b(r), u(r)), 201); M('get', '/announcements/:id', (r) => H.annGet(r.params.id, u(r))); M('put', '/announcements/:id', (r) => H.annSave(b(r), u(r), r.params.id));
M('post', '/announcements/:id/publish', (r) => H.annPublish(r.params.id, b(r), u(r))); M('post', '/announcements/:id/archive', (r) => H.annAct(r.params.id, 'archive', u(r))); M('post', '/announcements/:id/unpublish', (r) => H.annAct(r.params.id, 'unpublish', u(r))); M('post', '/announcements/:id/read', (r) => H.annRead(r.params.id, b(r), u(r)));
api.use((req, res) => res.status(404).json({ success: false, message: 'Endpoint not found.' }));

module.exports = { web, api };
