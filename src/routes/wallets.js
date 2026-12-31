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
r.get('/admin/wallets-api/transactions', auth, view, h((req) => W.testTransactions({ page: req.query.page, per: req.query.per_page })));
r.get('/admin/wallets-api/list', auth, view, h((req) => W.list(req.query)));
r.get('/admin/wallets-api/:type/:id', auth, view, typeOk, h(async (req) => { const o = await W.ownerRow(req.params.type, req.params.id); return { owner: o, wallet: W.view(await W.get(req.params.type, req.params.id)) }; }));
r.get('/admin/wallets-api/:type/:id/transactions', auth, view, typeOk, h((req) => W.transactions(req.params.type, req.params.id, { page: req.query.page, per: req.query.per_page })));
r.post('/admin/wallets/:type/:id/credit', auth, view, typeOk, h((req) => W.adminMove(req.params.type, req.params.id, 'credit', req.body || {}, req.user), 201));
r.post('/admin/wallets/:type/:id/debit', auth, view, typeOk, h((req) => W.adminMove(req.params.type, req.params.id, 'debit', req.body || {}, req.user), 201));
// Marketplace finance: commission, earnings ledger, refunds and withdrawals (changes: super admin / finance only, checked in the service).
const E = require('../services/Earnings');
const num = (req, res, next) => (/^\d+$/.test(req.params.id) ? next() : res.status(404).json({ success: false, message: 'Not found.' }));
r.get('/admin/payments/marketplace-finance', auth, view, async (req, res) => {
  const m = await Portal.module('payments'); const s = await Portal.screen('payments', 'marketplace-finance');
  res.render('screens/marketplace-finance', { module: 'payments', mod: m, slug: 'marketplace-finance', screen: s, dash: null });
});
r.get('/admin/earnings-api/summary', auth, view, h((req) => E.summary(req.query)));
r.get('/admin/earnings-api/commissions', auth, view, h(() => E.commissions()));
r.post('/admin/earnings-api/commissions', auth, view, h((req) => E.setCommission(req.body || {}, req.user), 201));
r.get('/admin/earnings-api/bookings', auth, view, h(() => E.bookingEarnings()));
r.post('/admin/earnings-api/bookings/:id/refund', auth, view, num, h((req) => E.refund(req.params.id, req.body || {}, req.user), 201));
r.get('/admin/earnings-api/transporters/:id', auth, view, num, h(async (req) => ({ ...(await E.wallet(req.params.id)), bookings: await E.bookingEarnings(req.params.id), withdrawals: await E.withdrawals(req.params.id) })));
r.get('/admin/earnings-api/withdrawals', auth, view, h(() => E.withdrawals()));
r.post('/admin/earnings-api/withdrawals/:id/:action', auth, view, num, h((req) => E.decideWithdrawal(req.params.id, req.params.action, req.body || {}, req.user)));
r.get('/admin/earnings-api/report.csv', auth, view, async (req, res) => {
  const cols = ['booking_number', 'customer_fare', 'commission_percent', 'commission', 'net_earnings', 'currency', 'payment_status', 'settlement_status'];
  const cell = (v) => { let s = String(v == null ? '' : v); if (/^[=+\-@]/.test(s)) s = `'${s}`; return `"${s.replace(/"/g, '""')}"`; };
  try { const rows = await E.bookingEarnings(); res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="commission-report.csv"' }); res.send([cols.join(','), ...rows.map((x) => cols.map((c) => cell(x[c])).join(','))].join('\n')); } catch (e) { console.error('[earnings] report', e); res.status(500).send('Could not build the report.'); }
});
module.exports = r;
