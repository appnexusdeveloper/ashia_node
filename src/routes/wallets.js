'use strict';
/** Admin wallets: Payments -> Wallets page + JSON API (customer and partner wallets). Mounted before the generic /admin/{module}/{screen} route. */
const express = require('express');
const { auth } = require('../middleware/auth');
const Access = require('../support/Access');
const Portal = require('../support/Portal');
const W = require('../services/Wallets');

const r = express.Router();
const h = (fn, status) => async (req, res) => {
  try { const out = await fn(req, res); if (out !== undefined && !res.headersSent) res.status(status || 200).json({ success: true, data: out }); } catch (e) {
    const s = e.status || 500; if (s >= 500) console.error('[wallets]', e);
    res.status(s).json({ success: false, message: s >= 500 ? 'Unexpected server error.' : e.message, errors: e.errors || undefined });
  }
};
const view = (req, res, next) => {
  if (Access.can(req.user, 'payments')) return next();
  return req.expectsJson() ? res.status(403).json({ success: false, message: 'You do not have access to Payments & Wallets.' }) : res.status(403).render('auth/denied', { code: 403 });
};
const typeOk = (req, res, next) => (W.TYPES.includes(req.params.type) && /^\d+$/.test(req.params.id) ? next() : res.status(404).json({ success: false, message: 'Wallet not found.' }));

r.get('/admin/payments/wallets', auth, view, async (req, res) => {
  const m = await Portal.module('payments'); const s = await Portal.screen('payments', 'wallets');
  res.render('screens/wallets', { module: 'payments', mod: m, slug: 'wallets', screen: s, dash: null, payment_mode: require('../support/PaymentMode').mode() });
});
r.get('/admin/wallets-api/list', auth, view, h((req) => W.list(req.query)));
r.get('/admin/wallets-api/:type/:id', auth, view, typeOk, h(async (req) => { const o = await W.ownerRow(req.params.type, req.params.id); return { owner: o, wallet: W.view(await W.get(req.params.type, req.params.id)) }; }));
r.get('/admin/wallets-api/:type/:id/transactions', auth, view, typeOk, h((req) => W.transactions(req.params.type, req.params.id, { page: req.query.page, per: req.query.per_page })));
r.post('/admin/wallets/:type/:id/credit', auth, view, typeOk, h((req) => W.adminMove(req.params.type, req.params.id, 'credit', req.body || {}, req.user), 201));
r.post('/admin/wallets/:type/:id/debit', auth, view, typeOk, h((req) => W.adminMove(req.params.type, req.params.id, 'debit', req.body || {}, req.user), 201));
module.exports = r;
