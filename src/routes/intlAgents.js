'use strict';
/** International Agents JSON API, mounted at /admin/api/international-agents (session + CSRF + RBAC). Static paths are registered before /:id routes. */
const express = require('express');
const { auth } = require('../middleware/auth');
const portalAccess = require('../middleware/PortalAccess');
const Access = require('../support/Access');
const A = require('../services/IntlAgents');

const r = express.Router();
const wrap = (fn, status = 200) => async (req, res) => {
  try { const data = await fn(req, res); if (data !== undefined && !res.headersSent) res.status(status).json({ success: true, data }); } catch (e) {
    const s = e.status || (/UNIQUE|unique/.test(e.message || '') ? 409 : 500); if (s >= 500) console.error('[intl-agents]', e);
    if (!res.headersSent) res.status(s).json({ success: false, message: s >= 500 ? 'Unexpected server error.' : e.message, errors: e.errors || undefined });
  }
};
const body = (req) => req.body || {};
const file = (req) => (req.files || [])[0];
const U = (req) => req.user;
const csv = (res, name, rows) => { res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="${name}.csv"`); res.send(A.csv(rows)); };
const maybeCsv = (name, fn) => async (req, res) => {
  try { const data = await fn(req); if (req.query.format === 'csv') return csv(res, name, A.toRows(data)); return res.json({ success: true, data }); } catch (e) { const s = e.status || 500; if (s >= 500) console.error('[intl-agents]', e); return res.status(s).json({ success: false, message: s >= 500 ? 'Unexpected server error.' : e.message }); }
};

r.use(auth, portalAccess, (req, res, next) => (Access.can(req.user, 'agents') ? next() : res.status(403).json({ success: false, message: 'You do not have access to International Agents.' })));
for (const p of ['id', 'cid', 'rid', 'gid', 'sid', 'did', 'aid', 'comid']) r.param(p, (req, res, next, v) => (/^\d+$/.test(v) ? next() : res.status(404).json({ success: false, message: 'Record not found.' })));

// reference, notifications, eligibility, export
r.get('/reference', wrap((req) => A.reference(U(req))));
r.get('/locations', wrap((req) => A.locations(req.query, U(req))));
r.get('/notifications', wrap((req) => A.notifications(U(req))));
r.post('/notifications/read', wrap((req) => A.readNotifications(U(req))));
r.get('/eligible', wrap((req) => A.eligible(req.query, U(req))));
r.get('/export', async (req, res) => { try { csv(res, 'international-agents', await A.exportDirectory(req.query, U(req))); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.status ? e.message : 'Unexpected server error.' }); } });
r.get('/shipment-options', wrap((req) => A.shipmentOptions(req.query, U(req))));
r.get('/fx-rates', wrap((req) => A.fxList(U(req))));
r.post('/fx-rates', wrap((req) => A.fxSave(body(req), U(req)), 201));
r.get('/verification-rules', wrap((req) => A.rules(U(req))));
r.put('/verification-rules', wrap((req) => A.rulesSave(body(req), U(req))));
r.get('/coverage-map', wrap((req) => A.coverageMap(null, U(req))));
// applications
r.get('/applications', wrap((req) => A.appList(req.query, U(req))));
r.post('/applications', wrap((req) => A.appCreate(body(req), U(req), body(req).submit === true || body(req).submit === 'true'), 201));
r.get('/applications/:id', wrap((req) => A.appGet(req.params.id, U(req))));
r.put('/applications/:id', wrap((req) => A.appUpdate(req.params.id, body(req), U(req), false)));
r.post('/applications/:id/submit', wrap((req) => A.appSubmit(req.params.id, U(req))));
r.post('/applications/:id/assign-reviewer', wrap((req) => A.appAssign(req.params.id, body(req), U(req))));
r.post('/applications/:id/documents', wrap((req) => A.docUpload(req.params.id, file(req), body(req), U(req)), 201));
r.post('/applications/:id/approve', wrap((req) => A.appApprove(req.params.id, body(req), U(req))));
r.post('/applications/:id/reject', wrap((req) => A.appReject(req.params.id, body(req), U(req))));
r.post('/applications/:id/request-information', wrap((req) => A.appRequestInfo(req.params.id, body(req), U(req))));
// documents
r.put('/documents/:did/verify', wrap((req) => A.docVerify(req.params.did, body(req), U(req))));
r.get('/documents/:did/file', async (req, res) => { try { const d = await A.docFile(req.params.did, U(req)); if (d.mime) res.type(d.mime); res.setHeader('Content-Disposition', `inline; filename="${String(d.name).replace(/"/g, '')}"`); res.sendFile(d.file); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.status ? e.message : 'Unexpected server error.' }); } });
// assignments (booking / shipment / freight / import-export link)
r.get('/assignments', wrap((req) => A.assignments(null, req.query, U(req))));
r.post('/assignments', wrap((req) => A.assign(body(req), U(req)), 201));
r.put('/assignments/:aid', wrap((req) => A.assignmentStatus(req.params.aid, body(req), U(req))));
// agreements, commissions, settlements (global)
r.get('/commission-agreements', wrap((req) => A.agreementsAll(req.query, U(req))));
r.put('/commission-agreements/:gid', wrap((req) => A.agreementUpdate(req.params.gid, body(req), U(req))));
r.post('/commission-agreements/:gid/approve', wrap((req) => A.agreementApprove(req.params.gid, body(req), U(req))));
r.get('/commissions', wrap((req) => A.commissions(null, req.query, U(req))));
r.post('/commissions/calculate', wrap((req) => A.calculate(body(req), U(req)), 201));
r.get('/commissions/:comid', wrap((req) => A.commissionGet(req.params.comid, U(req))));
r.post('/commissions/:comid/adjust', wrap((req) => A.commissionAdjust(req.params.comid, body(req), U(req))));
r.get('/settlements', wrap((req) => A.settlements(null, req.query, U(req))));
r.post('/settlements', wrap((req) => A.settlementCreate(body(req), U(req)), 201));
r.get('/settlements/:sid', wrap((req) => A.settlementGet(req.params.sid, U(req))));
r.post('/settlements/:sid/adjust', wrap((req) => A.settlementAdjust(req.params.sid, body(req), U(req))));
r.post('/settlements/:sid/approve', wrap((req) => A.settlementApprove(req.params.sid, body(req), U(req))));
r.post('/settlements/:sid/reject', wrap((req) => A.settlementApprove(req.params.sid, { ...body(req), reject: true }, U(req))));
r.post('/settlements/:sid/payment', wrap((req) => A.payment(req.params.sid, body(req), U(req)), 201));
r.post('/settlements/:sid/reconcile', wrap((req) => A.reconcile(req.params.sid, U(req))));
r.post('/settlements/:sid/dispute', wrap((req) => A.settlementFlag(req.params.sid, 'dispute', body(req), U(req))));
r.post('/settlements/:sid/hold', wrap((req) => A.settlementFlag(req.params.sid, 'hold', body(req), U(req))));
r.post('/settlements/:sid/resume', wrap((req) => A.settlementFlag(req.params.sid, 'resume', body(req), U(req))));
// reports
r.get('/reports/commissions', maybeCsv('agent-commissions', (req) => A.reportCommissions(req.query, U(req))));
r.get('/reports/settlements', maybeCsv('agent-settlements', (req) => A.reportSettlements(req.query, U(req))));
r.get('/reports/outstanding', maybeCsv('agent-outstanding', (req) => A.reportOutstanding(req.query, U(req))));
r.get('/reports/country-coverage', maybeCsv('agent-country-coverage', (req) => A.reportCountry(req.query, U(req))));
r.get('/reports/route-coverage', maybeCsv('agent-route-coverage', (req) => A.reportRoutes(req.query, U(req))));
r.get('/reports/performance', maybeCsv('agent-performance', (req) => A.reportPerformance(req.query, U(req))));
// directory
r.get('/', wrap((req) => A.list(req.query, U(req))));
r.post('/', wrap((req) => A.appCreate(body(req), U(req), body(req).submit === true || body(req).submit === 'true'), 201));
r.get('/:id', wrap((req) => A.overview(req.params.id, U(req))));
r.get('/:id/overview', wrap((req) => A.overview(req.params.id, U(req))));
r.put('/:id', wrap((req) => A.profileUpdate(req.params.id, body(req), U(req))));
r.post('/:id/status', wrap((req) => A.statusChange(req.params.id, body(req), U(req))));
r.get('/:id/history', wrap((req) => A.history(req.params.id, U(req))));
r.get('/:id/company-profile', wrap((req) => A.profileGet(req.params.id, U(req))));
r.put('/:id/company-profile', wrap((req) => A.profileUpdate(req.params.id, body(req), U(req))));
r.post('/:id/logo', wrap((req) => A.logoUpload(req.params.id, file(req), U(req))));
r.get('/:id/logo', async (req, res) => { try { res.sendFile(await A.logoFile(req.params.id, U(req))); } catch (e) { res.status(e.status || 500).json({ success: false, message: e.status ? e.message : 'Unexpected server error.' }); } });
r.get('/:id/documents', wrap((req) => A.documents(req.params.id, U(req))));
r.post('/:id/documents', wrap((req) => A.agentDocUpload(req.params.id, file(req), body(req), U(req)), 201));
r.get('/:id/contacts', wrap((req) => A.contacts(req.params.id, U(req))));
r.post('/:id/contacts', wrap((req) => A.contactSave(req.params.id, body(req), U(req)), 201));
r.put('/:id/contacts/:cid', wrap((req) => A.contactSave(req.params.id, body(req), U(req), req.params.cid)));
r.delete('/:id/contacts/:cid', wrap((req) => A.contactDelete(req.params.id, req.params.cid, U(req))));
r.get('/:id/bank-details', wrap((req) => A.bankGet(req.params.id, U(req))));
r.put('/:id/bank-details', wrap((req) => A.bankSave(req.params.id, body(req), U(req))));
r.post('/:id/bank-details/authorize', wrap((req) => A.bankAuthorize(req.params.id, body(req), U(req))));
r.get('/:id/agreements', wrap((req) => A.agreements(req.params.id, U(req))));
r.post('/:id/agreements', wrap((req) => A.agreementCreate(req.params.id, body(req), U(req)), 201));
r.get('/:id/commission-agreements', wrap((req) => A.agreements(req.params.id, U(req))));
r.post('/:id/commission-agreements', wrap((req) => A.agreementCreate(req.params.id, body(req), U(req)), 201));
r.get('/:id/countries', wrap((req) => A.countries(req.params.id, U(req))));
r.post('/:id/countries', wrap((req) => A.countrySave(req.params.id, body(req), U(req)), 201));
r.put('/:id/countries/:cid', wrap((req) => A.countrySave(req.params.id, body(req), U(req), req.params.cid)));
r.delete('/:id/countries/:cid', wrap((req) => A.countryDelete(req.params.id, req.params.cid, U(req))));
r.get('/:id/routes', wrap((req) => A.routes(req.params.id, req.query, U(req))));
r.post('/:id/routes', wrap((req) => A.routeSave(req.params.id, body(req), U(req)), 201));
r.put('/:id/routes/:rid', wrap((req) => A.routeSave(req.params.id, body(req), U(req), req.params.rid)));
r.post('/:id/routes/:rid/activate', wrap((req) => A.routeStatus(req.params.id, req.params.rid, 'Active', U(req))));
r.post('/:id/routes/:rid/deactivate', wrap((req) => A.routeStatus(req.params.id, req.params.rid, 'Inactive', U(req))));
r.delete('/:id/routes/:rid', wrap((req) => A.routeDelete(req.params.id, req.params.rid, U(req))));
r.get('/:id/coverage-map', wrap((req) => A.coverageMap(req.params.id, U(req))));
r.get('/:id/coverage-history', wrap((req) => A.coverageHistory(req.params.id, U(req))));
r.get('/:id/services', wrap((req) => A.services(req.params.id, U(req))));
r.put('/:id/services', wrap((req) => A.servicesSave(req.params.id, body(req), U(req))));
r.get('/:id/commissions', wrap((req) => A.commissions(req.params.id, req.query, U(req))));
r.get('/:id/commission-statement', async (req, res) => { try { const s = await A.statement(req.params.id, req.query, U(req)); if (req.query.format === 'csv') return csv(res, `statement-${s.agent.code}`, A.toRows(s.lines)); return res.json({ success: true, data: s }); } catch (e) { return res.status(e.status || 500).json({ success: false, message: e.status ? e.message : 'Unexpected server error.' }); } });
r.get('/:id/settlements', wrap((req) => A.settlements(req.params.id, req.query, U(req))));
r.get('/:id/payment-history', wrap((req) => A.paymentHistory(req.params.id, U(req))));
r.get('/:id/shipments', wrap((req) => A.shipments(req.params.id, U(req))));
r.get('/:id/performance', wrap((req) => A.performance(req.params.id, U(req))));
r.use((req, res) => res.status(404).json({ success: false, message: 'Endpoint not found.' }));

module.exports = r;
