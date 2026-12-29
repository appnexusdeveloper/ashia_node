'use strict';
/**
 * Pricing, Tariffs & Quotations (admin): the 9 sidebar screens + JSON API under /admin/pricing-api.
 * Mounted BEFORE the generic /admin/{module}/{screen} route. Customer-app endpoints live in controllers/Api/CustomerPricingController.js.
 */
const express = require('express');
const { auth } = require('../middleware/auth');
const Access = require('../support/Access');
const Portal = require('../support/Portal');
const P = require('../services/Pricing');
const E = require('../services/PricingEngine');

const r = express.Router();
const h = (fn, status) => async (req, res) => {
  try { const out = await fn(req, res); if (out !== undefined && !res.headersSent) res.status(status || 200).json({ success: true, data: out }); } catch (e) {
    const s = e.status || 500; if (s >= 500) console.error('[pricing]', e);
    res.status(s).json({ success: false, message: s >= 500 ? 'Unexpected server error.' : e.message, code: e.code || undefined, errors: e.errors || undefined });
  }
};
const gate = (req, res, next) => {
  if (Access.can(req.user, 'pricing')) return next();
  return req.expectsJson() ? res.status(403).json({ success: false, message: 'You do not have access to Pricing, Tariffs & Quotations.' }) : res.status(403).render('auth/denied', { code: 403 });
};
const id = (req, res, next) => (/^\d+$/.test(req.params.id) ? next() : res.status(404).json({ success: false, message: 'Record not found.' }));
const u = (req) => req.user; const b = (req) => req.body || {};
const csvOut = (res, name, text) => { res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"` }); res.send('﻿' + text); };
const SCREENS = { 'pricing-dashboard': { mode: 'dashboard' }, 'domestic-tariffs': { mode: 'tariffs', kinds: ['domestic'] }, 'intl-pricing': { mode: 'tariffs', kinds: ['international'] }, 'ftl-ltl': { mode: 'tariffs', kinds: ['ftl', 'ltl'] }, 'air-pricing': { mode: 'tariffs', kinds: ['air'] }, 'sea-pricing': { mode: 'tariffs', kinds: ['sea'] }, 'heavy-pricing': { mode: 'tariffs', kinds: ['specialized'] }, 'contract-rates': { mode: 'contracts' }, 'quotation-approval': { mode: 'quotes' } };

// ── pages: /admin/pricing/{screen}, /admin/pricing/{screen}/new, /admin/pricing/{screen}/{id}
const page = (create) => async (req, res, next) => {
  const sc = SCREENS[req.params.screen]; if (!sc) return next();
  const m = await Portal.module('pricing'); const s = await Portal.screen('pricing', req.params.screen); if (!m || !s) return next();
  res.render('screens/pricing', { module: 'pricing', mod: m, slug: req.params.screen, screen: s, dash: null, cfg: { ...sc, screen: req.params.screen, id: req.params.id ? Number(req.params.id) : null, create: !!create, can: Object.fromEntries(['view', 'tariff', 'contract', 'discount', 'quote', 'submit', 'approve', 'send', 'accept', 'convert'].map((x) => [x, P.can(req.user, x)])) } });
};
// Price & Send: the dedicated pricing form for one customer booking quote request (draft -> preview -> finalize & send).
r.get('/admin/pricing/quote-request/:id', auth, gate, id, async (req, res, next) => {
  const m = await Portal.module('pricing'); if (!m) return next();
  res.render('screens/quote-pricing-form', { module: 'pricing', mod: m, slug: 'quote-request', screen: { title: 'Price & Send Quotation' }, dash: null, requestId: Number(req.params.id), can: { quote: P.can(req.user, 'quote'), send: P.can(req.user, 'send') } });
});
// Notification / dashboard deep links point at /quotation-approval/{id}: open that request in the Price & Send form.
r.get('/admin/pricing/quotation-approval/:id', auth, gate, (req, res, next) => (/^\d+$/.test(req.params.id) ? res.redirect(`/admin/pricing/quote-request/${req.params.id}`) : next()));
// Household setup: catalogue items with their estimate values, and service zones. Vehicle payload / volume are edited in Road Pricing Setup.
require('./householdAdmin')(r, auth, gate);
r.get('/admin/pricing/:screen', auth, gate, page(false));
r.get('/admin/pricing/:screen/new', auth, gate, page(true));
r.get('/admin/pricing/:screen/:id', auth, gate, (req, res, next) => (/^\d+$/.test(req.params.id) ? page(false)(req, res, next) : next()));

// ── API
const A = '/admin/pricing-api'; const pre = [auth, gate];
// Smart-alert & geofence settings page (items 125, 142): edits /admin/smart-alert-api/settings and /geofence-settings.
r.get('/admin/bookings/alert-settings', auth, async (req, res, next) => {
  if (!(await Access.can(req.user, 'bookings'))) return res.status(403).render('auth/denied', { code: 403 });
  const m = await Portal.module('bookings'); if (!m) return next();
  res.render('screens/alert-settings', { module: 'bookings', mod: m, slug: 'alert-settings', screen: { title: 'Smart Alert & Geofence Settings' }, dash: null, canWrite: Access.can(req.user, 'portal.write') });
});
r.get('/admin/bookings/depots', auth, async (req, res, next) => {
  if (!(await Access.can(req.user, 'bookings'))) return res.status(403).render('auth/denied', { code: 403 });
  const m = await Portal.module('bookings'); if (!m) return next();
  res.render('screens/depots', { module: 'bookings', mod: m, slug: 'depots', screen: { title: 'Depot Directory & Reports' }, dash: null, canWrite: Access.can(req.user, 'portal.write') });
});
// Road Pricing Setup (items 151-159): audited CRUD over the rp_* tables the road-pricing engine reads. Writes need the "tariff" permission.
const RPA = require('../services/RoadPricingAdmin'); const RA = '/admin/road-pricing-api'; const rpw = (req, res, next) => (P.can(req.user, 'tariff') ? next() : res.status(403).json({ success: false, message: 'You need the "tariff" pricing permission to change road pricing.' }));
r.get('/admin/pricing/road-setup', auth, gate, async (req, res, next) => {
  const m = await Portal.module('pricing'); if (!m) return next();
  res.render('screens/road-setup', { module: 'pricing', mod: m, slug: 'road-setup', screen: { title: 'Road Pricing Setup' }, dash: null, canWrite: P.can(req.user, 'tariff') });
});
// Simulator (item 167): prices a what-if booking with the live tables and shows every line with the rule behind it. Nothing is saved.
r.post(`${RA}/simulate`, ...pre, h(async (req) => { const body = { ...b(req) }; const cid = String(body.customer_id || body.customer || '').trim();   // customer id or code (e.g. CA-00023) so contract rates and discounts can be tried
    if (cid) { const { sequelize } = require('../models'); const [row] = await sequelize.query(/^\d+$/.test(cid) ? 'SELECT id, code, name FROM customers WHERE id = :c' : 'SELECT id, code, name FROM customers WHERE UPPER(code) = UPPER(:c)', { replacements: { c: cid }, type: 'SELECT' }); if (!row) { const e = new Error('No customer matches that id or code.'); e.status = 422; throw e; } body.customer_id = row.id; body.__customer = `${row.code} ${row.name}`; }
    const r = await require('../services/RoadPricing').estimate(body, { persist: false }); if (body.__customer) r.customer = body.__customer; delete r.snapshot_id; r.simulation = true; return r; }));   // nothing is stored and no snapshot id is issued
r.get(`${RA}/pending`, ...pre, h(() => RPA.pending()));
r.post(`${RA}/pending/:id/decision`, ...pre, id, h((req) => RPA.decide(req.params.id, b(req).decision === 'approve' ? 'approve' : 'reject', b(req), u(req))));
r.get(`${RA}/margin-report`, ...pre, h((req) => RPA.marginReport(req.query.by, req.query)));
r.get(`${RA}/meta`, ...pre, h(() => RPA.meta()));
r.get(`${RA}/audit`, ...pre, h((req) => RPA.auditLog(RPA.TABLES[req.query.table] ? req.query.table : null, /^\d+$/.test(String(req.query.row_id || '')) ? req.query.row_id : null)));
r.get(`${RA}/:table`, ...pre, h((req) => RPA.list(req.params.table, req.query)));
r.post(`${RA}/:table`, ...pre, rpw, h((req) => RPA.create(req.params.table, b(req), u(req)), 201));
r.put(`${RA}/:table/:id`, ...pre, rpw, id, h((req) => RPA.update(req.params.table, req.params.id, b(req), u(req))));
r.delete(`${RA}/:table/:id`, ...pre, rpw, id, h((req) => RPA.remove(req.params.table, req.params.id, b(req), u(req))));

r.get(`${A}/meta`, ...pre, h((req) => P.meta(req.user)));
r.get(`${A}/ports`, ...pre, h((req) => P.ports(req.query.country, req.query.type)));
r.get(`${A}/customers`, ...pre, h((req) => P.customers(req.query.search)));
r.post(`${A}/exchange-rates`, ...pre, h((req) => P.rates.set(b(req), u(req))));

r.get(`${A}/dashboard`, ...pre, h((req) => P.dashboard(req.query)));
r.get(`${A}/dashboard/export`, ...pre, async (req, res) => { try { csvOut(res, 'pricing-dashboard.csv', await P.dashboardCsv(req.query)); } catch (e) { res.status(500).json({ success: false, message: 'Export failed.' }); } });
r.get(`${A}/dashboard/tariffs`, ...pre, h((req) => P.tariffs.list(String(req.query.kind || Object.keys(P.KIND_META).join(',')).split(','), req.query)));
r.get(`${A}/dashboard/quotations`, ...pre, h((req) => P.quotes.list(req.query)));
r.get(`${A}/dashboard/contracts`, ...pre, h((req) => P.contracts.list(req.query)));

const kinds = (req) => String(req.query.kind || '').split(',').filter((k) => P.KIND_META[k]);
r.get(`${A}/tariffs`, ...pre, h((req) => { const k = kinds(req); if (!k.length) throw Object.assign(new Error('kind is required.'), { status: 422, errors: { kind: ['Provide kind=domestic|international|ftl|ltl|air|sea|specialized.'] } }); return P.tariffs.list(k, req.query); }));
r.get(`${A}/tariffs/export`, ...pre, async (req, res) => { try { csvOut(res, `tariffs-${req.query.kind || 'all'}.csv`, await P.tariffs.exportCsv(kinds(req).length ? kinds(req) : Object.keys(P.KIND_META), req.query)); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); } });
r.post(`${A}/tariffs/import`, ...pre, h((req) => { const f = (req.files || []).find((x) => x.fieldname === 'file'); return P.tariffs.importCsv(b(req).kind, f ? f.buffer.toString('utf8') : b(req).csv, u(req)); }));
r.post(`${A}/tariffs`, ...pre, h((req) => P.tariffs.save(null, b(req), u(req)), 201));
r.get(`${A}/tariffs/:id`, ...pre, id, h((req) => P.tariffs.get(req.params.id)));
r.put(`${A}/tariffs/:id`, ...pre, id, h((req) => P.tariffs.save(req.params.id, b(req), u(req))));
r.delete(`${A}/tariffs/:id`, ...pre, id, h((req) => P.tariffs.remove(req.params.id, u(req))));
r.post(`${A}/tariffs/:id/activate`, ...pre, id, h((req) => P.tariffs.setStatus(req.params.id, 'Active', u(req), b(req).note)));
r.post(`${A}/tariffs/:id/deactivate`, ...pre, id, h((req) => P.tariffs.setStatus(req.params.id, 'Inactive', u(req), b(req).note)));
r.post(`${A}/tariffs/:id/duplicate`, ...pre, id, h((req) => P.tariffs.duplicate(req.params.id, u(req)), 201));
r.get(`${A}/tariffs/:id/history`, ...pre, id, h((req) => P.tariffs.history(req.params.id)));

r.post(`${A}/calculate`, ...pre, h(async (req) => { P.need(u(req), 'view'); return E.calculate(b(req), { user: u(req), source: 'admin' }); }));
r.post(`${A}/compare`, ...pre, h(async (req) => { P.need(u(req), 'view'); return E.compare(b(req), b(req).kinds, { user: u(req), source: 'admin' }); }));
r.get(`${A}/calculations/:id`, ...pre, id, h(async (req) => { P.need(u(req), 'view'); const { sequelize } = require('../models'); const [c] = await sequelize.query('SELECT * FROM pricing_calculations WHERE id=:i', { replacements: { i: req.params.id }, type: 'SELECT' }); if (!c) throw Object.assign(new Error('Calculation not found.'), { status: 404 }); return { ...c, input: E.parse(c.input), breakdown: E.parse(c.breakdown) }; }));

r.get(`${A}/customer-contracts`, ...pre, h((req) => P.contracts.list(req.query)));
r.get(`${A}/customer-contracts/export`, ...pre, async (req, res) => { try { const { items } = await P.contracts.list({ ...req.query, per_page: 100 }); csvOut(res, 'contracts.csv', P.csv(['contract_no', 'customer', 'type', 'status', 'discount_type', 'discount_pct', 'fixed_discount', 'currency', 'start_date', 'end_date', 'version'], items.map((c) => [c.contract_no, c.customer_name, c.contract_type, c.status, c.discount_type, c.discount_pct, c.fixed_discount, c.currency, c.start_date, c.end_date, c.version]))); } catch (e) { res.status(500).json({ success: false, message: 'Export failed.' }); } });
r.post(`${A}/customer-contracts`, ...pre, h((req) => P.contracts.save(null, b(req), u(req)), 201));
r.get(`${A}/customer-contracts/:id`, ...pre, id, h((req) => P.contracts.get(req.params.id)));
r.put(`${A}/customer-contracts/:id`, ...pre, id, h((req) => P.contracts.save(req.params.id, b(req), u(req))));
r.get(`${A}/customer-contracts/:id/rates`, ...pre, id, h((req) => P.contracts.rates(req.params.id)));
r.post(`${A}/customer-contracts/:id/rates`, ...pre, id, h((req) => P.contracts.addRate(req.params.id, b(req), u(req)), 201));
r.delete(`${A}/customer-contracts/:id/rates/:rid`, ...pre, id, h((req) => P.contracts.removeRate(req.params.id, req.params.rid, u(req))));
r.get(`${A}/customer-contracts/:id/history`, ...pre, id, h((req) => P.contracts.history(req.params.id)));
r.post(`${A}/customer-contracts/:id/compare`, ...pre, id, h((req) => P.contracts.compare(req.params.id, b(req), u(req))));
r.post(`${A}/customer-contracts/:id/document`, ...pre, id, h((req) => P.contracts.attach(req.params.id, (req.files || []).find((x) => x.fieldname === 'file'), u(req)), 201));
r.get(`${A}/customer-contracts/:id/document`, ...pre, id, async (req, res) => { try { const d = await P.contracts.document(req.params.id); res.download(d.document_path, d.document_name || 'contract'); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); } });
for (const act of ['submit', 'approve', 'suspend', 'reactivate', 'terminate', 'renew']) r.post(`${A}/customer-contracts/:id/${act}`, ...pre, id, h((req) => P.contracts.action(req.params.id, act, b(req), u(req)), act === 'renew' ? 201 : 200));

r.get(`${A}/quotations`, ...pre, h((req) => P.quotes.list(req.query)));
r.get(`${A}/quotations/export`, ...pre, async (req, res) => { try { const { items } = await P.quotes.list({ ...req.query, per_page: 100 }); csvOut(res, 'quotations.csv', P.csv(['number', 'customer', 'service', 'route', 'workflow', 'amount', 'currency', 'valid_until', 'revision', 'contract_no', 'booking_no'], items.map((x) => [x.number, x.customer_name, x.service, x.route, x.workflow, x.amount, x.currency, x.valid_until, x.revision, x.contract_no, x.booking_no]))); } catch (e) { res.status(500).json({ success: false, message: 'Export failed.' }); } });
r.post(`${A}/quotations`, ...pre, h((req) => P.quotes.generate(b(req), u(req)), 201));
r.get(`${A}/quotations/:id`, ...pre, id, h((req) => { P.need(u(req), 'view'); return P.quotes.get(req.params.id); }));
r.put(`${A}/quotations/:id`, ...pre, id, h((req) => P.quotes.update(req.params.id, b(req), u(req))));
r.get(`${A}/quotations/:id/history`, ...pre, id, h((req) => P.quotes.history(req.params.id)));
r.get(`${A}/quotations/:id/pdf`, ...pre, id, async (req, res) => { try { P.need(u(req), 'view'); const d = await P.quotes.pdf(req.params.id); res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${d.name}"` }); res.send(d.buffer); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.status ? e.message : 'PDF failed.' }); } });
r.post(`${A}/quotations/:id/submit`, ...pre, id, h((req) => P.quotes.submit(req.params.id, u(req))));
r.post(`${A}/quotations/:id/review`, ...pre, id, h((req) => P.quotes.review(req.params.id, u(req))));
r.post(`${A}/quotations/:id/approve`, ...pre, id, h((req) => P.quotes.approve(req.params.id, b(req), u(req))));
r.post(`${A}/quotations/:id/reject`, ...pre, id, h((req) => P.quotes.reject(req.params.id, b(req), u(req))));
r.post(`${A}/quotations/:id/revise`, ...pre, id, h((req) => P.quotes.requestRevision(req.params.id, b(req), u(req))));
r.post(`${A}/quotations/:id/new-revision`, ...pre, id, h((req) => P.quotes.newRevision(req.params.id, u(req)), 201));
r.post(`${A}/quotations/:id/send`, ...pre, id, h((req) => P.quotes.send(req.params.id, u(req))));
r.post(`${A}/quotations/:id/accept`, ...pre, id, h((req) => P.quotes.accept(req.params.id, u(req))));
r.post(`${A}/quotations/:id/decline`, ...pre, id, h((req) => P.quotes.decline(req.params.id, b(req), u(req))));
r.post(`${A}/quotations/:id/convert-to-booking`, ...pre, id, h((req) => P.quotes.convert(req.params.id, u(req)), 201));
// Customer booking quote requests: pricing-first workflow (src/services/QuoteWorkflow.js). Nothing here is visible to the customer until /finalize.
const QW = require('../services/QuoteWorkflow'); const QR = `${A}/quote-requests`;
r.get(QR, ...pre, h(async (req) => { P.need(u(req), 'view'); return (await require('../services/QuotePricing').list(Object.fromEntries(['view', 'quote', 'send'].map((x) => [x, P.can(u(req), x)])))); }));
r.get(`${QR}/:id`, ...pre, id, h((req) => QW.context(Number(req.params.id), u(req))));
r.post(`${QR}/:id/draft`, ...pre, id, h((req) => QW.saveDraft(Number(req.params.id), b(req), u(req))));
r.delete(`${QR}/:id/draft`, ...pre, id, h((req) => QW.discardDraft(Number(req.params.id), u(req))));
r.post(`${QR}/:id/preview`, ...pre, id, h((req) => QW.previewQuote(Number(req.params.id), b(req), u(req))));
r.post(`${QR}/:id/finalize`, ...pre, id, h((req) => QW.finalize(Number(req.params.id), b(req), u(req))));
r.post(`${QR}/:id/revise`, ...pre, id, h((req) => QW.revise(Number(req.params.id), u(req))));
r.all(`${A}/*splat`, ...pre, (req, res) => res.status(404).json({ success: false, message: 'Unknown pricing endpoint.' }));

module.exports = r;
