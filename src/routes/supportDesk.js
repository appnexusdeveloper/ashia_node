'use strict';
/**
 * Support & Claims: the 8 sidebar screens (/admin/support/{screen}[/{id}]) and the staff JSON API.
 * The same API is served twice: /admin/support-api (portal session + CSRF) and /api/v1/support (staff bearer token), both gated by the support permissions.
 * Mounted before the generic /admin/{module}/{screen}.
 */
const express = require('express');
const { auth } = require('../middleware/auth');
const Access = require('../support/Access');
const Portal = require('../support/Portal');
const K = require('../services/support/kit');
const T = require('../services/support/tickets');
const C = require('../services/support/cases');
const R = require('../services/support/reports');

const SCREENS = { 'support-dashboard': 'dashboard', 'customer-tickets': 'customer', 'transporter-tickets': 'transporter', 'driver-tickets': 'driver', complaints: 'complaints', claims: 'claims', 'refund-compensation': 'refunds', escalations: 'escalations' };
const h = (fn, status) => async (req, res) => {
  try { const out = await fn(req, res); if (out !== undefined && !res.headersSent) res.status(status || 200).json({ success: true, data: out }); } catch (e) {
    const s = e.status && e.status < 600 ? e.status : 500; if (s >= 500) console.error('[support]', e);
    if (!res.headersSent) res.status(s).json({ success: false, message: s >= 500 ? 'Unexpected server error.' : e.message, errors: e.errors || undefined });
  }
};
const u = (req) => req.user; const b = (req) => req.body || {}; const files = (req) => req.files || [];
const actorOf = (req) => ({ ...K.A(req.user), user: req.user });
const gateWeb = (req, res, next) => (Access.can(req.user, 'support') && K.can(req.user, 'view') ? next() : (req.expectsJson() ? res.status(403).json({ success: false, message: 'You do not have access to Support & Claims.' }) : res.status(403).render('auth/denied', { code: 403 })));

const web = express.Router();
// friendly aliases: /create opens the new-record form, /:id/edit opens the record (its Edit action)
web.get('/admin/support/:screen/create', auth, gateWeb, (req, res, next) => (SCREENS[req.params.screen] ? res.redirect(`/admin/support/${req.params.screen}?new=1`) : next()));
web.get('/admin/support/:screen/:id/edit', auth, gateWeb, (req, res, next) => (SCREENS[req.params.screen] && /^\d+$/.test(req.params.id) ? res.redirect(`/admin/support/${req.params.screen}/${req.params.id}`) : next()));
web.get(['/admin/support/:screen', '/admin/support/:screen/:id'], auth, gateWeb, async (req, res, next) => {
  const kind = SCREENS[req.params.screen]; if (!kind) return next(); if (req.params.id && !/^\d+$/.test(req.params.id)) return next();
  const m = await Portal.module('support'); const sc = await Portal.screen('support', req.params.screen); if (!m || !sc) return next();
  res.render('screens/support', { module: 'support', mod: m, slug: req.params.screen, screen: sc, dash: null, cfg: { kind, screen: req.params.screen, open: req.params.id ? Number(req.params.id) : null, perms: K.perms(req.user), role: K.roleOf(req.user) } });
});

/** Routes shared by both mounts. */
function routes(rt, pre) {
  const M = (method, path, fn, status) => rt[method](path, ...pre, h(fn, status));
  rt.param('id', (req, res, next, v) => (/^\d+$/.test(v) ? next() : res.status(404).json({ success: false, message: 'Record not found.' })));
  M('get', '/reference', (q) => R.reference(u(q))); M('get', '/lookup/:type', (q) => R.lookup(q.params.type, q.query, u(q)));
  // dashboard
  M('get', '/dashboard', (q) => R.dashboard(q.query, u(q))); M('get', '/dashboard/tickets', (q) => R.dashTickets(q.query, u(q))); M('get', '/dashboard/complaints', (q) => C.complaints.list({ status_group: 'open', ...q.query }, u(q)));
  M('get', '/dashboard/claims', (q) => C.claims.list({ status_group: 'open', ...q.query }, u(q))); M('get', '/dashboard/sla', (q) => R.slaReport(q.query, u(q)));
  const download = (name, fn) => rt.get(name, ...pre, async (req, res) => { try { const f = await fn(req); res.set({ 'Content-Type': f.type, 'Content-Disposition': `attachment; filename="${f.name}"` }).send(f.body); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.status && e.status < 500 ? e.message : 'Unexpected server error.' }); } });
  download('/dashboard/export', async (q) => { K.need(u(q), 'export'); return { type: 'text/csv; charset=utf-8', name: 'support-dashboard.csv', body: await R.dashboardCsv(q.query, u(q)) }; });
  download('/export/:kind', async (q) => { const f = await R.exportData(q.params.kind, q.query, u(q), q.query.format === 'pdf' ? 'pdf' : 'csv'); return { type: f.type, name: `support-${q.params.kind}.${f.ext}`, body: f.body }; });
  download('/attachments/:id/download', async (q) => { K.need(u(q), 'view'); const f = await K.attachmentFile(parseInt(q.params.id, 10)); return { type: f.row.mime || 'application/octet-stream', name: f.row.filename.replace(/[^\w.\- ]/g, '_'), body: require('node:fs').readFileSync(f.abs) }; });
  // tickets (customer / transporter / driver share one implementation)
  for (const [slug, party] of [['customer-tickets', 'customer'], ['transporter-tickets', 'transporter'], ['driver-tickets', 'driver']]) {
    const P = `/${slug}`; const mine = async (q) => { const t = await T.row(q.params.id, u(q)); if (t.party_type !== party) throw Object.assign(new Error('Ticket not found.'), { status: 404 }); return t; };
    M('get', P, (q) => T.list(party, q.query, u(q))); M('post', P, async (q) => { K.need(u(q), 'ticket_create'); return T.create(party, b(q), actorOf(q), { files: files(q) }); }, 201);
    M('get', `${P}/:id`, (q) => T.get(q.params.id, u(q), { party })); M('put', `${P}/:id`, async (q) => { await mine(q); return T.edit(q.params.id, b(q), u(q)); });
    M('post', `${P}/:id/assign`, async (q) => { await mine(q); return T.assign(q.params.id, b(q), u(q)); }); M('post', `${P}/:id/reply`, async (q) => { await mine(q); return T.reply(q.params.id, { ...b(q), _files: files(q) }, u(q)); });
    M('post', `${P}/:id/notes`, async (q) => { await mine(q); return T.reply(q.params.id, { ...b(q), _files: files(q) }, u(q), { internal: true }); }); for (const sfx of ['attachments', 'evidence']) M('post', `${P}/:id/${sfx}`, async (q) => { await mine(q); return T.evidence(q.params.id, files(q), b(q).kind, u(q)); }, 201);
    M('post', `${P}/:id/priority`, async (q) => { await mine(q); return T.setPriority(q.params.id, b(q), u(q)); }); M('post', `${P}/:id/status`, async (q) => { await mine(q); return T.setStatus(q.params.id, b(q), u(q)); });
    M('post', `${P}/:id/followup`, async (q) => { await mine(q); return T.followup(q.params.id, b(q), u(q)); }); M('post', `${P}/:id/link`, async (q) => { await mine(q); return T.edit(q.params.id, b(q), u(q)); });
    M('post', `${P}/:id/escalate`, async (q) => { await mine(q); return C.escalations.create({ ...b(q), ticket_id: q.params.id }, actorOf(q)); }, 201); M('post', `${P}/:id/resolve`, async (q) => { await mine(q); return T.resolve(q.params.id, b(q), u(q)); });
    M('post', `${P}/:id/reopen`, async (q) => { await mine(q); return T.reopen(q.params.id, b(q), K.A(u(q)), { u: u(q) }); }); M('post', `${P}/:id/close`, async (q) => { await mine(q); return T.close(q.params.id, b(q), u(q)); });
  }
  // complaints
  const CP = '/shipment-complaints'; const cx = C.complaints;
  M('get', CP, (q) => cx.list(q.query, u(q))); M('post', CP, async (q) => { K.need(u(q), 'complaint_manage'); return cx.create(b(q), actorOf(q), { files: files(q) }); }, 201); M('get', `${CP}/:id`, (q) => cx.get(q.params.id, u(q))); M('put', `${CP}/:id`, (q) => cx.edit(q.params.id, b(q), u(q)));
  for (const [p, fn] of [['assign', 'assign'], ['investigate', 'investigate'], ['request-info', 'requestInfo'], ['propose', 'propose'], ['resolve', 'resolve'], ['close', 'close'], ['reopen', 'reopen'], ['link-claim', 'linkClaim']]) M('post', `${CP}/:id/${p}`, (q) => cx[fn](q.params.id, b(q), u(q)));
  M('post', `${CP}/:id/evidence`, (q) => cx.evidence(q.params.id, files(q), u(q)), 201); M('post', `${CP}/:id/escalate`, (q) => C.escalations.create({ ...b(q), complaint_id: q.params.id }, actorOf(q)), 201);
  // claims
  const CL = '/claims'; const cl = C.claims;
  M('get', CL, (q) => cl.list(q.query, u(q))); M('post', CL, async (q) => { K.need(u(q), 'claim_manage'); return cl.create(b(q), actorOf(q), { files: files(q) }); }, 201); M('get', `${CL}/:id`, (q) => cl.get(q.params.id, u(q))); M('put', `${CL}/:id`, (q) => cl.edit(q.params.id, b(q), u(q)));
  for (const [p, fn] of [['assign', 'assign'], ['investigate', 'investigate'], ['request-evidence', 'requestEvidence'], ['verify', 'verify'], ['assess', 'assess'], ['submit-approval', 'submitApproval'], ['approve', 'approve'], ['reject', 'reject'], ['close', 'close']]) M('post', `${CL}/:id/${p}`, (q) => cl[fn](q.params.id, b(q), u(q)));
  M('post', `${CL}/:id/evidence`, (q) => cl.evidence(q.params.id, files(q), b(q).kind, u(q)), 201); M('post', `${CL}/:id/escalate`, (q) => C.escalations.create({ ...b(q), claim_id: q.params.id }, actorOf(q)), 201);
  M('post', `${CL}/:id/refund`, (q) => C.refunds.create({ ...b(q), claim_id: q.params.id }, u(q)), 201);
  // refund & compensation
  const RF = '/refund-compensation'; const rf = C.refunds;
  M('get', RF, (q) => rf.list(q.query, u(q))); M('post', RF, (q) => rf.create(b(q), u(q)), 201); M('get', `${RF}/:id`, (q) => rf.get(q.params.id, u(q))); M('put', `${RF}/:id`, (q) => rf.edit(q.params.id, b(q), u(q))); M('get', `${RF}/:id/history`, async (q) => { K.need(u(q), 'view'); await rf.row(q.params.id); return rf.history(q.params.id); });
  for (const [p, fn] of [['submit', 'submit'], ['verify', 'verify'], ['approve', 'approve'], ['reject', 'reject'], ['process', 'process'], ['confirm-payment', 'confirmPayment'], ['fail-payment', 'failPayment'], ['cancel', 'cancel']]) M('post', `${RF}/:id/${p}`, (q) => rf[fn](q.params.id, b(q), u(q)));
  M('post', `${RF}/:id/evidence`, (q) => rf.evidence(q.params.id, files(q), u(q)), 201);
  // escalations
  const ES = '/escalations'; const es = C.escalations;
  M('get', ES, (q) => es.list(q.query, u(q))); M('post', ES, (q) => es.create(b(q), actorOf(q)), 201); M('get', `${ES}/:id`, (q) => es.get(q.params.id, u(q))); M('put', `${ES}/:id`, (q) => es.update(q.params.id, b(q), u(q))); M('get', `${ES}/:id/history`, async (q) => { K.need(u(q), 'view'); await es.row(q.params.id); return es.history(q.params.id); });
  for (const [p, fn] of [['assign', 'assign'], ['resolve', 'resolve'], ['close', 'close'], ['reopen', 'reopen'], ['request-evidence', 'requestEvidence']]) M('post', `${ES}/:id/${p}`, (q) => es[fn](q.params.id, b(q), u(q)));
  // configuration + SLA monitor
  M('get', '/sla-policies', async (q) => { K.need(u(q), 'view'); return K.q('SELECT * FROM support_sla_policies ORDER BY priority, id'); }); M('post', '/sla-policies', (q) => R.slaPolicySave(null, b(q), u(q)), 201); M('put', '/sla-policies/:id', (q) => R.slaPolicySave(parseInt(q.params.id, 10), b(q), u(q)));
  M('put', '/settings', (q) => R.settingsSave(b(q), u(q))); M('post', '/sla/sweep', async (q) => { K.need(u(q), 'settings'); return C.sweep(); });
}

const sess = express.Router(); routes(sess, [auth, gateWeb]); web.use('/admin/support-api', sess);

/** Bearer-token variant for staff API clients (the token comes from POST /api/v1/auth/login). */
const authStaff = async (req, res, next) => {
  try {
    const m = /^Bearer\s+(.+)$/i.exec(req.get('Authorization') || ''); const claims = m && require('../services/ApiTokens').verifyAccess(m[1]);
    const user = claims && await require('../models').findAccount(claims.sub);
    if (!user || !user.is_active) return res.status(401).json({ success: false, message: 'Unauthenticated.' });
    if (!K.can(user, 'view')) return res.status(403).json({ success: false, message: 'You do not have access to Support & Claims.' });
    req.user = user; return next();
  } catch (e) { return res.status(401).json({ success: false, message: 'Unauthenticated.' }); }
};
const api = express.Router(); routes(api, [authStaff]);

module.exports = { web, api };
