'use strict';
/** JSON API for Customers & Corporate, mounted at /admin/customers-api (session + CSRF + RBAC enforced in services/CustomerMgmt). Static paths come before /:id. */
const express = require('express');
const { auth } = require('../middleware/auth');
const portalAccess = require('../middleware/PortalAccess');
const Access = require('../support/Access');
const M = require('../services/CustomerMgmt');

const r = express.Router();
const h = (fn, status) => async (req, res) => {
  try { const out = await fn(req, res); if (out !== undefined && !res.headersSent) res.status(status || 200).json({ success: true, data: out }); } catch (e) {
    const s = e.status || 500; if (s >= 500) console.error('[customers]', e);
    res.status(s).json({ success: false, message: s >= 500 ? 'Unexpected server error.' : e.message, errors: e.errors || undefined });
  }
};
const c = (req) => ({ user: req.user, ip: req.ip });
const B = (req) => req.body || {};
const file = (req) => (req.files || []).find((f) => f.fieldname === 'file') || null;
r.use(auth, portalAccess, (req, res, next) => (Access.can(req.user, 'customers') ? next() : res.status(403).json({ success: false, message: 'You do not have access to this module.' })));
for (const p of ['id', 'aid', 'accountId', 'branchId', 'contactId', 'documentId']) r.param(p, (req, res, next, v) => (/^\d+$/.test(v) ? next() : res.status(404).json({ success: false, message: 'Record not found.' })));

// ── static
r.get('/reference', h(() => ({ ...M.reference(), permissions_for_user: undefined })));
r.get('/me', h((req) => ({ permissions: M.perms(req.user) })));
r.get('/cities', h((req) => M.cities(req.query.country)));
r.get('/export', h(async (req, res) => { const csv = await M.exportCsv(req.query, c(req)); res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="customers.csv"' }).send(csv); }));
r.post('/compliance/sweep', h((req) => M.sweep(c(req))));
r.get('/kyc-queue', h((req) => M.kycQueue(req.query)));
r.get('/suspensions', h((req) => M.suspensionList(req.query)));

// requests
r.get('/requests', h((req) => M.listRequests(req.query)));
r.post('/requests', h((req) => M.createRequest({ ...B(req), source: 'Portal' }, c(req)), 201));
r.get('/requests/:id', h((req) => M.getRequest(req.params.id)));
r.get('/requests/:id/duplicates', h((req) => M.checkDuplicates(req.params.id)));
r.post('/requests/:id/review', h((req) => M.markReview(req.params.id, c(req))));
r.post('/requests/:id/approve', h((req) => M.approveRequest(req.params.id, B(req), c(req))));
r.post('/requests/:id/reject', h((req) => M.rejectRequest(req.params.id, B(req), c(req))));
r.post('/requests/:id/request-information', h((req) => M.requestInfo(req.params.id, B(req), c(req))));

// individual / corporate collections
r.get('/individual', h((req) => M.listCustomers(req.query, 'Individual', c(req))));
r.post('/individual', h((req) => M.createCustomer(B(req), c(req), 'Individual'), 201));
r.get('/individual/:id', h((req) => M.getCustomer(req.params.id, c(req)).then(async (x) => { if (x.customer_type !== 'Individual') { const e = new Error('Individual customer not found.'); e.status = 404; throw e; } return x; })));
r.put('/individual/:id', h((req) => M.updateCustomer(req.params.id, B(req), c(req), 'Individual')));
r.get('/corporate', h((req) => M.listCustomers(req.query, 'Corporate', c(req))));
r.post('/corporate', h((req) => M.createCustomer(B(req), c(req), 'Corporate'), 201));
r.get('/corporate/accounts/:accountId', h((req) => M.getAccount(req.params.accountId)));
r.put('/corporate/accounts/:accountId', h(async (req) => { const a = await M.getAccount(req.params.accountId); return M.saveAccount(a.customer_id, a.id, B(req), c(req)); }));
r.put('/corporate/branches/:branchId', h((req) => M.saveBranch(null, req.params.branchId, B(req), c(req))));
r.put('/corporate/contacts/:contactId', h((req) => M.saveContact(null, req.params.contactId, B(req), c(req))));
r.get('/corporate/:id', h((req) => M.corporateOverview(req.params.id, c(req))));
r.put('/corporate/:id', h((req) => M.updateCustomer(req.params.id, B(req), c(req), 'Corporate')));
r.get('/corporate/:id/accounts', h((req) => M.listAccounts(req.params.id)));
r.post('/corporate/:id/accounts', h((req) => M.saveAccount(req.params.id, null, B(req), c(req)), 201));
r.get('/corporate/:id/branches', h((req) => M.listBranches(req.params.id)));
r.post('/corporate/:id/branches', h((req) => M.saveBranch(req.params.id, null, B(req), c(req)), 201));
r.get('/corporate/:id/contacts', h((req) => M.listContacts(req.params.id)));
r.post('/corporate/:id/contacts', h((req) => M.saveContact(req.params.id, null, B(req), c(req)), 201));

// documents (static before /:id)
r.get('/documents', h((req) => M.listDocuments(req.query)));
r.get('/documents/:documentId', h((req) => M.getDocument(req.params.documentId, c(req))));
r.get('/documents/:documentId/download', async (req, res) => {
  try { const f = await M.downloadDocument(req.params.documentId, c(req)); res.set({ 'Content-Type': f.mime, 'Content-Disposition': `attachment; filename="${f.name.replace(/[^\w.\- ]/g, '_')}"`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' }); res.sendFile(f.abs); }
  catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); }
});
r.post('/documents/:documentId/replace', h((req) => M.replaceDocument(req.params.documentId, B(req), file(req), c(req))));
r.patch('/documents/:documentId/review', h((req) => M.reviewDoc(req.params.documentId, c(req))));
r.patch('/documents/:documentId/verify', h((req) => M.verifyDoc(req.params.documentId, B(req), c(req))));
r.patch('/documents/:documentId/reject', h((req) => M.rejectDoc(req.params.documentId, B(req), c(req))));
r.patch('/documents/:documentId/request-correction', h((req) => M.correctionDoc(req.params.documentId, B(req), c(req))));

// directory
r.get('/', h((req) => M.listCustomers(req.query, null, c(req))));
r.post('/', h((req) => M.createCustomer(B(req), c(req)), 201));
r.get('/:id', h((req) => M.getCustomer(req.params.id, c(req))));
r.put('/:id', h((req) => M.updateCustomer(req.params.id, B(req), c(req))));
for (const k of ['bookings', 'shipments', 'invoices', 'payments', 'trade-orders', 'inventory', 'loads']) r.get(`/:id/${k}`, h((req) => M.related(req.params.id, k, req.query)));
r.get('/:id/financial-summary', h((req) => { if (!M.can(req.user, 'financial')) { const e = new Error('You do not have permission to view customer financial information.'); e.status = 403; throw e; } return M.financialSummary(req.params.id); }));
r.get('/:id/history', h((req) => M.auditLogs(req.params.id, req.query)));
r.get('/:id/audit-logs', h((req) => M.auditLogs(req.params.id, req.query)));
r.get('/:id/account-history', h((req) => M.accountHistory(req.params.id, req.query)));
r.put('/:id/account-manager', h((req) => M.assignManager(req.params.id, B(req), c(req))));
r.get('/:id/addresses', h((req) => M.addresses(req.params.id)));
r.post('/:id/addresses', h((req) => M.saveAddress(req.params.id, null, B(req), c(req)), 201));
r.put('/:id/addresses/:aid', h((req) => M.saveAddress(req.params.id, req.params.aid, B(req), c(req))));
// kyc
r.get('/:id/kyc', h((req) => M.getKyc(req.params.id, c(req))));
r.post('/:id/kyc', h((req) => M.submitKyc(req.params.id, B(req), c(req))));
r.post('/:id/kyc/start', h((req) => M.startKyc(req.params.id, c(req))));
r.post('/:id/kyc/verify', h((req) => M.verifyKyc(req.params.id, B(req), c(req))));
r.post('/:id/kyc/reject', h((req) => M.rejectKyc(req.params.id, B(req), c(req))));
r.post('/:id/kyc/request-information', h((req) => M.kycInfo(req.params.id, B(req), c(req))));
// documents of a customer
r.get('/:id/documents', h((req) => M.listDocuments(req.query, req.params.id)));
r.post('/:id/documents', h((req) => M.uploadDocument(req.params.id, B(req), file(req), c(req)), 201));
r.get('/:id/compliance', h((req) => M.compliance(req.params.id)));
// credit
r.get('/:id/credit', h((req) => M.getCredit(req.params.id, c(req))));
r.post('/:id/credit/request', h((req) => M.requestCredit(req.params.id, B(req), c(req)), 201));
r.patch('/:id/credit/approve', h((req) => M.approveCredit(req.params.id, B(req), c(req))));
r.patch('/:id/credit/reject', h((req) => M.rejectCredit(req.params.id, B(req), c(req))));
r.post('/:id/credit/limit', h((req) => M.setLimit(req.params.id, B(req), c(req))));
r.put('/:id/credit/alerts', h((req) => M.creditAlerts(req.params.id, B(req), c(req))));
r.put('/:id/payment-terms', h((req) => M.paymentTerms(req.params.id, B(req), c(req))));
// account control
for (const a of ['suspend', 'restrict', 'reactivate', 'deactivate', 'close', 'review', 'activate']) r.post(`/:id/${a}`, h((req) => M.changeStatus(req.params.id, a, B(req), c(req))));

r.use((req, res) => res.status(404).json({ success: false, message: 'API endpoint not found.' }));
module.exports = r;
