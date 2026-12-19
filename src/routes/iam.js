'use strict';
/** Users, Roles & Permissions: 8 screens (/admin/users/{screen}) + JSON API (/admin/iam-api and /api/v1/access). Session + CSRF + IAM permission checks live in services/Iam. */
const express = require('express');
const { auth } = require('../middleware/auth');
const Access = require('../support/Access');
const Portal = require('../support/Portal');
const I = require('../services/Iam');

const SCREENS = ['system-users', 'create-user', 'role-management', 'permission-matrix', 'access-control', 'login-sessions', 'security-audit', 'security-policies'];
const deny = (req, res, msg, code = 403) => (req.expectsJson() ? res.status(code).json({ success: false, message: msg }) : res.status(code).render('auth/denied', { code }));
const gate = (req, res, next) => {
  if (req.session && req.session['2fa_ok'] !== true) return deny(req, res, 'Two-factor verification required.', 401);
  if (Access.can(req.user, 'users') || I.can(req.user, 'users', 'view')) return next();
  I.audit(req.user, req, { action: 'unauthorized_access', module: 'users', result: 'denied', severity: 'warning', desc: `${req.method} ${req.originalUrl}` });
  return deny(req, res, 'You do not have access to Users, Roles & Permissions.');
};
const h = (fn, status) => async (req, res) => {
  try {
    const out = await fn(req, res); if (out !== undefined && !res.headersSent) res.status(status || 200).json({ success: true, data: out });
  } catch (e) {
    const s = e.status && e.status < 600 ? e.status : 500;
    if (s === 403 && req.user) I.audit(req.user, req, { action: 'unauthorized_access', module: 'users', result: 'denied', severity: 'warning', desc: `${req.method} ${req.originalUrl}: ${e.message}` });
    if (s >= 500) console.error('[iam]', e.message, e.parent && e.parent.message);
    if (!res.headersSent) res.status(s).json({ success: false, message: s >= 500 ? 'Unexpected server error.' : e.message, errors: e.errors || undefined });
  }
};
const web = express.Router();
web.get('/admin/users/:screen', auth, gate, async (req, res, next) => {
  if (!SCREENS.includes(req.params.screen)) return next();
  const m = await Portal.module('users'); const sc = await Portal.screen('users', req.params.screen); if (!m || !sc) return next();
  res.render('screens/iam', { module: 'users', mod: m, slug: req.params.screen, screen: sc, dash: null, cfg: { screen: req.params.screen, query: req.query } });
});
// detail routes deep-link into the same screens (no 404, refresh/back safe)
web.get('/admin/users/system-users/:id', auth, gate, (req, res) => res.redirect(`/admin/users/system-users?id=${encodeURIComponent(req.params.id)}`));
web.get('/admin/users/create-user/:id/edit', auth, gate, (req, res) => res.redirect(`/admin/users/create-user?id=${encodeURIComponent(req.params.id)}`));
web.get('/admin/users/role-management/:id', auth, gate, (req, res) => res.redirect(`/admin/users/role-management?id=${encodeURIComponent(req.params.id)}`));
web.get('/admin/users/security-audit/:id', auth, gate, (req, res) => res.redirect(`/admin/users/security-audit?id=${encodeURIComponent(req.params.id)}`));

// public: invitation / password-set page (token is single-use, hashed at rest)
const pub = express.Router();
pub.get('/setup-account', (req, res) => res.render('auth/setup-account', { token: req.query.token || '', email: req.query.email || '' }));
pub.post('/setup-account', async (req, res) => {
  const b = req.body || {};
  try {
    if (b.password !== b.password_confirmation) throw I.err(422, 'Passwords do not match.');
    await I.completeSetup(b.email, b.token, b.password, req);
    req.flash('status', 'Password saved. Please sign in.'); return res.redirect('/login');
  } catch (e) { return res.status(e.status || 500).render('auth/setup-account', { token: b.token || '', email: b.email || '', error: e.status && e.status < 500 ? e.message : 'Unexpected error.' }); }
});

const api = express.Router(); const pre = [auth, (req, res, next) => (req.session && req.session['2fa_ok'] !== true ? res.status(401).json({ success: false, message: 'Two-factor verification required.' }) : next())]; const pg = [...pre, gate];
const u = (r) => r.user; const b = (r) => r.body || {};
const M = (method, path, fn, status, own) => api[method](path, ...(own ? pre : pg), h(fn, status));
const dl = (path, name, fn) => api.get(path, ...pg, async (req, res) => { try { const body = await fn(req); res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"`, 'X-Content-Type-Options': 'nosniff' }).send(body); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.status && e.status < 500 ? e.message : 'Unexpected server error.' }); } });
api.param('id', (req, res, next, v) => (/^(\d+|[UA]-\d+)$/.test(v) ? next() : res.status(404).json({ success: false, message: 'Record not found.' })));
api.param('roleId', (req, res, next, v) => (/^\d+$/.test(v) ? next() : res.status(404).json({ success: false, message: 'Record not found.' })));
api.param('branchId', (req, res, next, v) => (/^\d+$/.test(v) ? next() : res.status(404).json({ success: false, message: 'Record not found.' })));
const num = (v) => Number(String(v).replace(/^U-/, ''));

M('get', '/reference', (r) => I.reference(u(r)));
M('get', '/summary', (r) => I.summary(u(r)));
// users (+ admin-users aliases)
dl('/users/export', 'user-directory.csv', (r) => I.usersCsv(r.query, u(r)));
M('get', '/users', (r) => I.listUsers(r.query, u(r))); M('post', '/users', (r) => I.createUser(b(r), u(r), r), 201);
M('get', '/users/:id', (r) => I.getUser(r.params.id, u(r))); M('put', '/users/:id', (r) => I.updateUser(r.params.id, b(r), u(r), r));
for (const a of ['activate', 'deactivate', 'suspend', 'unlock']) M('post', `/users/:id/${a}`, (r) => I.setStatus(r.params.id, a, b(r), u(r), r));
M('get', '/users/:id/permissions', (r) => I.userPerms(r.params.id, u(r)));
M('post', '/users/:id/revoke-sessions', (r) => I.revokeUserSessions(num(r.params.id), u(r), r, b(r).keep_current ? r.sessionID : null));
M('post', '/users/:id/force-logout', (r) => I.revokeUserSessions(num(r.params.id), u(r), r));
M('post', '/users/:id/password-reset', (r) => I.passwordReset(r.params.id, u(r), r, false)); M('post', '/users/:id/force-password-reset', (r) => I.passwordReset(r.params.id, u(r), r, true));
M('post', '/users/:id/2fa/reset', (r) => I.tfaAdminReset(num(r.params.id), u(r), r));
M('get', '/admin-users', (r) => I.listUsers({ ...r.query, source: 'staff' }, u(r))); M('post', '/admin-users', (r) => I.createUser(b(r), u(r), r), 201);
M('get', '/admin-users/:id', (r) => I.getUser(r.params.id, u(r))); M('put', '/admin-users/:id', (r) => I.updateUser(r.params.id, b(r), u(r), r)); M('post', '/admin-users/:id/password-reset', (r) => I.passwordReset(r.params.id, u(r), r, false));
// roles
M('get', '/roles', (r) => I.listRoles(r.query, u(r))); M('post', '/roles', (r) => I.saveRole(b(r), null, u(r), r), 201);
M('get', '/roles/compare', (r) => I.compareRoles(r.query.a, r.query.b, u(r)));
M('get', '/roles/:roleId', (r) => I.getRole(r.params.roleId, u(r))); M('put', '/roles/:roleId', (r) => I.saveRole(b(r), r.params.roleId, u(r), r));
M('post', '/roles/:roleId/duplicate', (r) => I.duplicateRole(r.params.roleId, b(r), u(r), r), 201);
M('post', '/roles/:roleId/permissions', (r) => I.saveMatrix(r.params.roleId, b(r), u(r), r));
M('get', '/roles/:roleId/users', (r) => I.roleMembers(r.params.roleId, u(r)));
M('post', '/roles/:roleId/users', (r) => I.assignRole(r.params.roleId, b(r).user_id, u(r), r)); M('delete', '/roles/:roleId/users/:userId', (r) => I.assignRole(r.params.roleId, r.params.userId, u(r), r, true));
M('post', '/roles/:roleId/activate', (r) => I.saveRole({ status: 'Active' }, r.params.roleId, u(r), r)); M('post', '/roles/:roleId/deactivate', (r) => I.saveRole({ status: 'Inactive' }, r.params.roleId, u(r), r));
// permissions
M('get', '/permissions', async (r) => { I.need(u(r), 'view'); return I.q('SELECT id, module, action, label FROM iam_permissions ORDER BY module, action'); });
M('get', '/permission-matrix/:roleId', (r) => I.matrix(r.params.roleId, u(r))); M('put', '/permission-matrix/:roleId', (r) => I.saveMatrix(r.params.roleId, b(r), u(r), r));
M('get', '/permission-matrix/:roleId/history', (r) => I.matrixHistory(r.params.roleId, u(r)));
M('get', '/permission-matrix', async (r) => ({ roles: (await I.listRoles({ per_page: 100 }, u(r))).rows, actions: I.ACTIONS }));
// access scope
M('get', '/access', (r) => I.accessList(r.query, u(r)));
M('get', '/users/:id/access-scope', (r) => I.getScope(num(r.params.id), u(r))); M('put', '/users/:id/access-scope', (r) => I.putScope(num(r.params.id), b(r), u(r), r));
M('post', '/users/:id/branches', (r) => I.addBranch(num(r.params.id), b(r), u(r), r), 201); M('delete', '/users/:id/branches/:branchId', (r) => I.removeBranch(num(r.params.id), r.params.branchId, u(r), r));
M('post', '/users/:id/access/revoke', (r) => I.revokeAccess(num(r.params.id), u(r), r));
// sessions / logins
dl('/login-history/export', 'login-history.csv', (r) => I.loginsCsv(r.query, u(r)));
M('get', '/login-history', (r) => I.listLogins(r.query, u(r)));
M('get', '/sessions', (r) => I.listSessions(r.query, u(r))); M('get', '/sessions/:id', (r) => I.getSession(r.params.id, u(r))); M('post', '/sessions/:id/revoke', (r) => I.revokeSession(r.params.id, u(r), r));
M('post', '/sessions/revoke-others', async (r) => I.revokeUserSessions(u(r).id, u(r), r, r.sessionID, 'revoked other sessions'));
// audit
dl('/audit-logs/export', 'audit-log.csv', (r) => I.auditCsv(r.query, u(r), false)); dl('/security-events/export', 'security-events.csv', (r) => I.auditCsv(r.query, u(r), true));
M('get', '/audit-logs', (r) => I.listAudit(r.query, u(r), false)); M('get', '/audit-logs/:id', (r) => I.auditGet(r.params.id, u(r)));
M('get', '/security-events', (r) => I.listAudit(r.query, u(r), true));
// policies
M('get', '/security-policies', async (r) => { I.need(u(r), 'view'); return I.policies(); }); M('put', '/security-policies', (r) => I.setPolicies(b(r), u(r), r));
// 2FA: own account (any signed-in user)
M('get', '/2fa/status', (r) => I.tfaStatus(u(r).id), 200, true); M('post', '/2fa/enroll', (r) => I.tfaEnroll(u(r), r), 200, true); M('post', '/2fa/verify', (r) => I.tfaVerifyEnroll(u(r), b(r).code, r), 200, true);
M('post', '/2fa/disable', (r) => I.tfaDisable(u(r), b(r), r), 200, true); M('post', '/2fa/recovery-codes/regenerate', (r) => I.tfaRegen(u(r), b(r), r), 200, true);

module.exports = { web, pub, api, SCREENS };
