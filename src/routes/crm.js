'use strict';
/** CRM & Marketing: the 8 sidebar screens (/admin/crm/{screen}) + session-authenticated JSON API at /admin/crm-api. Mounted before the generic /admin/{module}/{screen}. */
const express = require('express');
const { auth } = require('../middleware/auth');
const Access = require('../support/Access');
const Portal = require('../support/Portal');
const C = require('../services/Crm');

const r = express.Router();
const h = (fn, status) => async (req, res) => {
  try { const out = await fn(req, res); if (out !== undefined && !res.headersSent) res.status(status || 200).json({ success: true, data: out }); } catch (e) {
    const s = e.status || 500; if (s >= 500) console.error('[crm]', e);
    res.status(s).json({ success: false, message: s >= 500 ? 'Unexpected server error.' : e.message, errors: e.errors || undefined });
  }
};
const gate = (req, res, next) => (Access.can(req.user, 'crm') ? next() : (req.expectsJson() ? res.status(403).json({ success: false, message: 'You do not have access to CRM & Marketing.' }) : res.status(403).render('auth/denied', { code: 403 })));
const idp = (req, res, next) => (/^\d+$/.test(req.params.id) ? next() : res.status(404).json({ success: false, message: 'Record not found.' }));
const u = (req) => req.user; const b = (req) => req.body || {};
const SCREENS = { 'crm-dashboard': 'dashboard', leads: 'leads', 'sales-pipeline': 'opportunities', 'corporate-relationships': 'accounts', campaigns: 'campaigns', offers: 'offers', channels: 'comms', templates: 'templates' };

r.get('/admin/crm/:screen', auth, gate, async (req, res, next) => {
  const kind = SCREENS[req.params.screen]; if (!kind) return next();
  const m = await Portal.module('crm'); const s = await Portal.screen('crm', req.params.screen); if (!m || !s) return next();
  res.render('screens/crm', { module: 'crm', mod: m, slug: req.params.screen, screen: s, dash: null, cfg: { kind, screen: req.params.screen, perms: C.perms(req.user) } });
});

const A = '/admin/crm-api'; const pre = [auth, gate]; const R = (m, p, fn, st) => r[m](A + p, ...pre, h(fn, st));
R('get', '/reference', () => C.reference());
R('get', '/dashboard', (q) => C.dashboard(q.query, u(q)));
r.get(A + '/dashboard/export', ...pre, async (req, res) => { try { res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="crm-dashboard.csv"' }).send(await C.dashboardCsv(req.query, u(req))); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); } });
for (const n of ['leads', 'opportunities', 'accounts', 'offers', 'campaigns', 'templates', 'comms', 'history']) {
  R('get', '/' + n, (q) => C.list(n, q.query, u(q)));
  r.get(`${A}/${n}/export`, ...pre, async (req, res) => { try { res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="crm-${n}.csv"` }).send('﻿' + await C.exportCsv(n, req.query, u(req))); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); } });
}
r.param('id', (req, res, next, v) => (/^\d+$/.test(v) ? next() : res.status(404).json({ success: false, message: 'Record not found.' })));
// leads
R('post', '/leads', (q) => C.createLead(b(q), u(q)), 201); R('post', '/leads/import', (q) => C.importLeads(b(q).rows, u(q)));
R('get', '/leads/:id', (q) => C.get('leads', q.params.id, u(q))); R('put', '/leads/:id', (q) => C.updateLead(q.params.id, b(q), u(q)));
R('post', '/leads/:id/assign', (q) => C.assign(q.params.id, b(q), u(q))); R('post', '/leads/:id/followups', (q) => C.activity('leads', q.params.id, { ...b(q), kind: 'Follow-up' }, u(q)), 201);
R('post', '/leads/:id/activities', (q) => C.activity('leads', q.params.id, b(q), u(q)), 201); R('post', '/leads/:id/convert', (q) => C.convertLead(q.params.id, b(q), u(q)));
// pipeline
R('get', '/stages', () => C.stages()); R('post', '/stages', (q) => C.saveStage(null, b(q), u(q)), 201); R('put', '/stages/:id', (q) => C.saveStage(q.params.id, b(q), u(q)));
R('post', '/opportunities', (q) => C.createOpp(b(q), u(q)), 201); R('get', '/opportunities/:id', (q) => C.get('opportunities', q.params.id, u(q))); R('put', '/opportunities/:id', (q) => C.updateOpp(q.params.id, b(q), u(q)));
R('post', '/opportunities/:id/stage', (q) => C.setStage(q.params.id, b(q), u(q))); R('post', '/opportunities/:id/activities', (q) => C.activity('opportunities', q.params.id, b(q), u(q)), 201);
R('post', '/opportunities/:id/won', (q) => C.win(q.params.id, b(q), u(q))); R('post', '/opportunities/:id/lost', (q) => C.lose(q.params.id, b(q), u(q)));
// accounts
R('post', '/accounts', (q) => C.createAccount(b(q), u(q)), 201); R('get', '/accounts/:id', (q) => C.get('accounts', q.params.id, u(q))); R('put', '/accounts/:id', (q) => C.updateAccount(q.params.id, b(q), u(q)));
R('post', '/accounts/:id/contacts', (q) => C.addContact(q.params.id, b(q), u(q)), 201); R('post', '/accounts/:id/activities', (q) => C.activity('accounts', q.params.id, b(q), u(q)), 201); R('get', '/accounts/:id/history', (q) => C.accountHistory(q.params.id, u(q)));
// offers
R('post', '/offers', (q) => C.offerSave(null, b(q), u(q)), 201); R('get', '/offers/:id', (q) => C.get('offers', q.params.id, u(q))); R('put', '/offers/:id', (q) => C.offerSave(q.params.id, b(q), u(q)));
for (const a of ['submit', 'approve', 'reject', 'activate', 'pause', 'expire']) R('post', `/offers/:id/${a}`, (q) => C.offerAction(q.params.id, a, u(q)));
R('get', '/offers/:id/redemptions', async (q) => (await C.get('offers', q.params.id, u(q))).redemptions);
// marketing campaigns
R('post', '/campaigns', (q) => C.mktSave(null, b(q), u(q)), 201); R('get', '/campaigns/:id', (q) => C.get('campaigns', q.params.id, u(q))); R('put', '/campaigns/:id', (q) => C.mktSave(q.params.id, b(q), u(q)));
for (const a of ['audience', 'schedule', 'launch', 'pause', 'resume', 'end']) R('post', `/campaigns/:id/${a}`, (q) => C.mktAction(q.params.id, a, b(q), u(q)));
R('get', '/campaigns/:id/analytics', (q) => C.mktAnalytics(q.params.id, u(q)));
// communication campaigns
R('post', '/comms', (q) => C.saveEntity('comms', null, b(q), u(q)), 201); R('get', '/comms/:id', (q) => C.get('comms', q.params.id, u(q))); R('put', '/comms/:id', (q) => C.saveEntity('comms', q.params.id, b(q), u(q)));
R('post', '/comms-audience', (q) => C.audience(b(q).segment || {}, b(q).type === 'Transactional' ? 'Transactional' : 'Promotional', b(q).channel || 'Email').then((a) => ({ total: a.total, eligible: a.eligible, excluded: a.excluded })));
for (const a of ['test', 'schedule', 'send', 'pause', 'resume', 'cancel', 'retry']) R('post', `/comms/:id/${a}`, (q) => C.commAction(q.params.id, a, b(q), u(q)));
R('get', '/comms/:id/analytics', (q) => C.commAnalytics(q.params.id, u(q)));
// templates / history
R('post', '/templates', (q) => C.saveEntity('templates', null, b(q), u(q)), 201); R('get', '/templates/:id', (q) => C.get('templates', q.params.id, u(q))); R('put', '/templates/:id', (q) => C.saveEntity('templates', q.params.id, b(q), u(q)));
R('post', '/templates/preview', (q) => C.preview(null, b(q), u(q))); R('post', '/templates/:id/preview', (q) => C.preview(q.params.id, b(q), u(q)));
for (const a of ['approve', 'activate', 'deactivate', 'duplicate']) R('post', `/templates/:id/${a}`, (q) => C.templateAction(q.params.id, a, u(q)));
R('post', '/templates/:id/test-send', async (q) => { const t = await C.get('templates', q.params.id, u(q)); if (!b(q).to) throw Object.assign(new Error('Enter a test recipient.'), { status: 422 }); const pv = await C.preview(q.params.id, {}, u(q)); if (pv.unresolved.length) throw Object.assign(new Error('Unresolved variables: ' + pv.unresolved.join(', ')), { status: 422 }); return C.Comm.dispatch({ channel: t.channel, kind: 'Transactional', template_id: t.id, to: { email: b(q).to, phone: b(q).to }, subject: '[TEST] ' + pv.subject, body: pv.body, idem: `tt-${t.id}-${Date.now()}` }); });
R('get', '/history/:id', (q) => C.get('history', q.params.id, u(q))); R('post', '/history/:id/retry', async (q) => { C.perms(u(q)).includes('comm_send') || (() => { throw Object.assign(new Error('You do not have permission to do this.'), { status: 403 }); })(); const l = await C.get('history', q.params.id, u(q)); if (l.status !== 'Failed') throw Object.assign(new Error('Only failed messages can be retried.'), { status: 409 }); return C.Comm.deliver(l.id); });
R('get', '/customers/:id/communication-history', (q) => C.list('history', { customer_id: q.params.id, ...q.query }, u(q)));
// unknown CRM API paths answer in JSON (they previously fell through to the HTML 404 page)
r.all(A + '/*splat', ...pre, (req, res) => res.status(404).json({ success: false, message: 'Unknown CRM endpoint.' }));
module.exports = r;
