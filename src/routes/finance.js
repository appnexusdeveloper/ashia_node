'use strict';
/**
 * Finance & Accounting: the 10 sidebar pages + detail pages, and the JSON API (/admin/finance-api, session + CSRF + RBAC enforced here, never only in the UI).
 * Mounted before the generic /admin/{module}/{screen} route so these slugs resolve to the real finance pages.
 */
const express = require('express');
const { auth } = require('../middleware/auth');
const Access = require('../support/Access');
const Portal = require('../support/Portal');
const U = require('../finance/util');
const A = require('../finance/Accounting');
const P = require('../finance/Perms');
const I = require('../finance/Invoices');
const Pay = require('../finance/Payables');
const Bank = require('../finance/Bank');
const R = require('../finance/Reports');
const Sync = require('../finance/Sync');
const Pdf = require('../finance/Pdf');
const X = require('../finance/Xlsx');

const r = express.Router();
const need = P.need;
const clean = (o) => { if (Array.isArray(o)) return o.map(clean); if (o && typeof o === 'object' && !Buffer.isBuffer(o)) { const out = {}; for (const [k, v] of Object.entries(o)) if (v !== null && v !== undefined && v !== '') out[k] = clean(v); return out; } return o; };
const B = (req) => clean(req.body || {});
const Q = (req) => clean(req.query || {});
const num = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : 0; };
const h = (fn, status) => async (req, res) => {
  try { const out = await fn(req, res); if (out !== undefined && !res.headersSent) res.status(status || 200).json({ success: true, data: out }); } catch (e) {
    const s = e.status && e.status >= 400 && e.status < 600 ? e.status : 500; if (s >= 500) console.error('[finance]', e);
    if (!res.headersSent) res.status(s).json({ success: false, message: s >= 500 ? 'Unexpected server error.' : e.message, errors: e.errors || undefined });
  }
};
const gate = (req, res, next) => (Access.can(req.user, 'finance') ? next() : (req.path.startsWith('/admin/finance-api') ? res.status(403).json({ success: false, message: 'You do not have access to Finance & Accounting.' }) : res.status(403).render('auth/denied', { code: 403 })));
const idOk = (req, res, next) => (/^\d+$/.test(req.params.id || '1') ? next() : res.status(404).json({ success: false, message: 'Not found.' }));
const file = (req, name = 'file') => (req.files || []).find((f) => f.fieldname === name) || (req.files || [])[0] || null;
const sync = async (req) => { await Sync.run({ force: req.query.sync === '1' }); };

/* ═══════════════ pages ═══════════════ */
const PAGES = { 'finance-dashboard': 'dashboard', 'revenue-management': 'revenue', 'customer-invoices': 'invoices', 'transporter-payments': 'transporter', 'driver-payments': 'driver', 'agent-commission-pay': 'agents', expenses: 'expenses', 'receivables-payables': 'arap', reconciliation: 'recon', profitability: 'statements' };
const ALERT_ICON = { red: 'alert-triangle', amber: 'alert-circle', blue: 'info' };
async function render(req, res, slug, mode, id) {
  const m = await Portal.module('finance'); let s = await Portal.screen('finance', slug);
  if (mode !== 'detail' && mode !== 'edit' && mode !== 'new') {
    const Metrics = require('../support/Metrics'); Metrics.ctx = null; s = await Metrics.apply('finance', slug, s);   // keep the existing real-data KPI blocks
    // Metrics.apply only rewrites 'kpis' and 'chart'/'bars' blocks; 'alerts' blocks (e.g. Finance Dashboard's
    // "Finance Alerts" card) are static demo rows from the screen preset. Replace them with R.alerts(), the
    // same real, database-driven alert list the Finance Executive Dashboard API already serves.
    if (slug === 'finance-dashboard') {
      const real = await R.alerts();
      for (const b of s.blocks || []) if (b.t === 'alerts') b.items = real.length
        ? real.map((a) => [a.title, a.detail || '', '', a.level, ALERT_ICON[a.level] || 'info', a.href])
        : [['No open finance alerts', 'Everything is up to date', '', 'blue', 'check-circle']];
    }
  }
  res.render('screens/finance', { module: 'finance', mod: m, slug, screen: s, dash: null, page: PAGES[slug], mode: mode || 'list', rid: id || '', perms: P.perms(req.user), user_role: P.roleOf(req.user) });
}
for (const slug of Object.keys(PAGES)) r.get(`/admin/finance/${slug}`, auth, gate, (req, res, next) => render(req, res, slug).catch(next));
const exists = async (table, id) => !!(await U.one(`SELECT id FROM ${table} WHERE id = :i`, { i: id }));
const detail = (slug, table, modes = ['view']) => {
  r.get(`/admin/finance/${slug}/:id`, auth, gate, async (req, res, next) => { try { if (!/^\d+$/.test(req.params.id)) return next(); if (!(await exists(table, req.params.id))) return next(); await render(req, res, slug, 'detail', req.params.id); } catch (e) { next(e); } });
  if (modes.includes('edit')) r.get(`/admin/finance/${slug}/:id/edit`, auth, gate, async (req, res, next) => { try { if (!/^\d+$/.test(req.params.id) || !(await exists(table, req.params.id))) return next(); await render(req, res, slug, 'edit', req.params.id); } catch (e) { next(e); } });
};
r.get('/admin/finance/customer-invoices/new', auth, gate, (req, res, next) => render(req, res, 'customer-invoices', 'new').catch(next));
r.get('/admin/finance/expenses/new', auth, gate, (req, res, next) => render(req, res, 'expenses', 'new').catch(next));
detail('customer-invoices', 'invoices', ['view', 'edit']); detail('revenue-management', 'revenue_records'); detail('transporter-payments', 'transporter_payouts'); detail('driver-payments', 'driver_payouts'); detail('agent-commission-pay', 'agent_settlements'); detail('expenses', 'expenses', ['view', 'edit']); detail('reconciliation', 'reconciliation_records');

/* ═══════════════ pdf / downloads ═══════════════ */
const send = (res, buf, name, type = 'application/pdf') => { res.set({ 'Content-Type': type, 'Content-Disposition': `inline; filename="${name}"`, 'Cache-Control': 'no-store' }); res.send(buf); };
r.get('/admin/finance/customer-invoices/:id/pdf', auth, gate, need('view_invoices'), idOk, h(async (req, res) => { const inv = await I.getInvoice(req.params.id); send(res, await Pdf.invoice(inv), `${inv.number}.pdf`); }));
r.get('/admin/finance/payments/:id/receipt', auth, gate, need('view_invoices'), idOk, h(async (req, res) => { const p = await U.one('SELECT * FROM payments WHERE id = :i AND deleted_at IS NULL', { i: req.params.id }); if (!p) U.fail(404, 'Receipt not found.'); const inv = await I.getInvoice(p.invoice_id); send(res, await Pdf.receipt(p, inv, inv.customer), `receipt-${p.number}.pdf`); }));
for (const kind of ['transporter', 'driver']) r.get(`/admin/finance/${kind}-payments/:id/advice`, auth, gate, need(Pay.KIND[kind].viewP), idOk, h(async (req, res) => { const s = await Pay.getSettlement(kind, req.params.id); send(res, await Pdf.advice(kind, s), `advice-${s.number}.pdf`); }));

/* ═══════════════ api ═══════════════ */
const api = express.Router(); r.use('/admin/finance-api', auth, gate, api);
const get = (p, perm, fn) => api.get(p, need(perm), idOk, h(fn));
const post = (p, perm, fn, st) => api.post(p, need(perm), idOk, h(fn, st)); const put = (p, perm, fn) => api.put(p, need(perm), idOk, h(fn));

/* dashboard */
get('/dashboard', 'view_dashboard', async (req) => { await sync(req); return R.dashboard(Q(req), req.user); });
const slice = (k) => async (req) => { await sync(req); const d = await R.dashboard(Q(req), req.user); return k === 'outstanding' ? { kpis: d.kpis.filter((x) => /Receivable|Payable|Unpaid|Overdue/.test(x.label)), ar_aging: d.charts.ar_aging, ap_aging: d.charts.ap_aging } : k === 'revenue' ? { kpis: d.kpis.filter((x) => /Revenue|Profit/.test(x.label)), by_branch: d.charts.revenue_by_branch, by_type: d.charts.revenue_by_transport_type, by_customer: d.charts.revenue_by_customer, monthly: d.charts.monthly_revenue_vs_expenses } : k === 'expenses' ? { by_category: d.charts.expenses_by_category, monthly: d.charts.monthly_revenue_vs_expenses } : { trend: d.charts.cash_flow_trend, balances: d.kpis.filter((x) => /Balance/.test(x.label)) }; };
get('/dashboard/revenue', 'view_dashboard', slice('revenue')); get('/dashboard/expenses', 'view_dashboard', slice('expenses')); get('/dashboard/cash-flow', 'view_dashboard', slice('cash')); get('/dashboard/outstanding', 'view_dashboard', slice('outstanding'));
get('/lookups', 'view_dashboard', async () => {
  const L = (sql) => U.q(sql); const T = (n) => `SELECT id, ${n} FROM `;
  return { customers: await L("SELECT id, name FROM customers WHERE deleted_at IS NULL ORDER BY name LIMIT 500"), branches: await L("SELECT id, name FROM branches WHERE status = 'Active' ORDER BY name"), transporters: await L("SELECT id, name FROM transporters WHERE deleted_at IS NULL ORDER BY name LIMIT 500"), drivers: await L("SELECT id, name FROM drivers WHERE deleted_at IS NULL ORDER BY name LIMIT 500"),
    vendors: await L(`${T('name')}vendors WHERE deleted_at IS NULL ORDER BY name LIMIT 500`).catch(() => []), agents: await L("SELECT id, name FROM agents WHERE deleted_at IS NULL ORDER BY name LIMIT 500").catch(() => []), regions: await L('SELECT id, name FROM regions ORDER BY name').catch(() => []), bank_accounts: await Bank.listAccounts({}),
    revenue_categories: Object.keys(A.REVENUE_CATEGORIES), expense_categories: Object.entries(A.EXPENSE_CATEGORIES).map(([name, v]) => ({ name, group: v[1] })), payment_terms: Object.keys(I.TERMS), payment_methods: Pay.METHODS, payee_types: Pay.PAYEE_TYPES, currencies: (await L('SELECT currency FROM fx_rates ORDER BY currency')).map((x) => x.currency), base_currency: U.BASE(), settings: await I.settings(),
    uninvoiced_shipments: await L("SELECT s.id, s.number, s.customer_id, s.service, s.origin, s.destination, s.value FROM shipments s WHERE s.status = 'Delivered' AND s.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.shipment_id = s.id AND i.workflow_status NOT IN ('Cancelled','Void') AND i.deleted_at IS NULL) ORDER BY s.id DESC LIMIT 200") };
});

/* revenue */
get('/revenue', 'view_revenue', async (req) => { await sync(req); return I.listRevenue(Q(req), req.user); });
get('/revenue/reports', 'view_revenue', async (req) => { await sync(req); const d = await R.dashboard(Q(req), req.user); return { by_branch: d.charts.revenue_by_branch, by_type: d.charts.revenue_by_transport_type, by_customer: d.charts.revenue_by_customer, monthly: d.charts.monthly_revenue_vs_expenses }; });
get('/revenue/:id', 'view_revenue', (req) => I.getRevenue(req.params.id));
post('/revenue', 'manage_revenue', (req) => I.recordRevenue(B(req), req.user), 201); post('/revenue/generate', 'manage_revenue', () => I.generateFromCompleted(null));
post('/revenue/:id/reverse', 'manage_revenue', (req) => I.reverseRevenue(req.params.id, req.user, B(req).reason));

/* customer invoices */
get('/customer-invoices', 'view_invoices', async (req) => { await sync(req); return I.listInvoices(Q(req), req.user); });
post('/customer-invoices', 'create_invoices', (req) => I.createInvoice(B(req), req.user), 201);
get('/customer-invoices/:id', 'view_invoices', (req) => I.getInvoice(req.params.id)); put('/customer-invoices/:id', 'create_invoices', (req) => I.editInvoice(req.params.id, B(req), req.user));
post('/customer-invoices/:id/submit', 'create_invoices', (req) => I.submitInvoice(req.params.id, req.user)); post('/customer-invoices/:id/approve', 'approve_invoices', (req) => I.approveInvoice(req.params.id, req.user, B(req)));
post('/customer-invoices/:id/reject', 'approve_invoices', (req) => I.approveInvoice(req.params.id, req.user, { ...B(req), reject: true })); post('/customer-invoices/:id/issue', 'approve_invoices', (req) => I.issueInvoice(req.params.id, req.user));
post('/customer-invoices/:id/send', 'create_invoices', (req) => I.sendInvoice(req.params.id, req.user)); post('/customer-invoices/:id/cancel', 'approve_invoices', (req) => I.cancelInvoice(req.params.id, req.user, B(req).reason));
post('/customer-invoices/:id/payments', 'record_payments', (req) => I.recordPayment(req.params.id, { ...B(req), idempotency_key: B(req).idempotency_key || req.get('Idempotency-Key') }, req.user), 201);
post('/customer-invoices/:id/credit-notes', 'create_invoices', (req) => I.createNote(req.params.id, { ...B(req), kind: 'credit' }, req.user), 201); post('/customer-invoices/:id/debit-notes', 'create_invoices', (req) => I.createNote(req.params.id, { ...B(req), kind: 'debit' }, req.user), 201);
post('/credit-notes/:id/approve', 'approve_invoices', (req) => I.approveNote(req.params.id, req.user, B(req))); post('/credit-notes/:id/reject', 'approve_invoices', (req) => I.approveNote(req.params.id, req.user, { ...B(req), reject: true }));
post('/payments/:id/reverse', 'approve_invoices', (req) => I.reversePayment(req.params.id, req.user, B(req).reason)); post('/customer-invoices/:id/remind', 'record_payments', (req) => I.remind(req.params.id, req.user, B(req).note));
get('/customer-statements/:id', 'view_ar', (req) => I.customerStatement(req.params.id, Q(req)));

/* transporter + driver settlements */
for (const kind of ['transporter', 'driver']) {
  const K = Pay.KIND[kind]; const base = `/${kind}-payments`; const vp = K.viewP; const ap = kind === 'transporter' ? 'approve_transporter' : 'approve_driver'; const pp = kind === 'transporter' ? 'process_transporter' : 'process_driver';
  get(base, vp, async (req) => { await sync(req); return Pay.listSettlements(kind, Q(req), req.user); });
  get(`${base}/eligible`, vp, (req) => { if (!num(req.query[K.who])) U.fail(422, `${K.who} is required.`); return Pay.eligibleDispatches(kind, num(req.query[K.who])); });
  post(`${base}/calculate`, vp, (req) => (kind === 'transporter' ? Pay.calculateTransporter(B(req), req.user) : Pay.calculateDriver(B(req), req.user)), 201);
  get(`${base}/:id`, vp, (req) => Pay.getSettlement(kind, req.params.id)); post(`${base}/:id/adjust`, ap, (req) => Pay.adjustSettlement(kind, req.params.id, B(req), req.user)); post(`${base}/:id/verify`, vp, (req) => Pay.verifySettlement(kind, req.params.id, req.user));
  post(`${base}/:id/approve`, ap, (req) => Pay.approveSettlement(kind, req.params.id, req.user, B(req))); post(`${base}/:id/reject`, ap, (req) => Pay.approveSettlement(kind, req.params.id, req.user, { ...B(req), reject: true }));
  post(`${base}/:id/schedule`, pp, (req) => Pay.scheduleSettlement(kind, req.params.id, B(req), req.user)); post(`${base}/:id/process`, pp, (req) => Pay.processSettlement(kind, req.params.id, { ...B(req), idempotency_key: B(req).idempotency_key || req.get('Idempotency-Key') }, req.user), 201);
  post(`${base}/:id/hold`, ap, (req) => Pay.holdSettlement(kind, req.params.id, req.user, B(req))); post(`${base}/:id/release`, ap, (req) => Pay.holdSettlement(kind, req.params.id, req.user, { release: true })); post(`${base}/:id/cancel`, ap, (req) => Pay.cancelSettlement(kind, req.params.id, req.user, B(req).reason));
  post(`${base}/:id/proof`, pp, (req) => Pay.attachProof(kind, req.params.id, file(req), req.user), 201);
  get(`/${kind}-statements/:id`, vp, (req) => (kind === 'transporter' ? Pay.transporterStatement(req.params.id, Q(req)) : Pay.driverStatement(req.params.id, Q(req))));
}
get('/driver-advances', 'view_driver', (req) => Pay.listAdvances(Q(req))); post('/driver-advances', 'view_driver', (req) => Pay.createAdvance(B(req), req.user), 201); post('/driver-advances/:id/approve', 'approve_driver', (req) => Pay.approveAdvance(req.params.id, req.user, B(req)));
post('/driver-advances/:id/reject', 'approve_driver', (req) => Pay.approveAdvance(req.params.id, req.user, { ...B(req), reject: true })); post('/driver-advances/:id/disburse', 'process_driver', (req) => Pay.disburseAdvance(req.params.id, B(req), req.user));
api.get('/proofs/:kind/:id', need('view_transporter'), idOk, h(async (req, res) => { const K = Pay.KIND[req.params.kind]; if (!K) U.fail(404, 'Not found.'); const row = await U.one(`SELECT proof_path FROM ${K.table} WHERE id = :i`, { i: req.params.id }); if (!row || !row.proof_path) U.fail(404, 'No payment proof uploaded.'); res.sendFile(Pay.filePath(row.proof_path)); }));

/* agent commissions (rules/agreements, eligibility, settlements live in International Agents; finance verifies, approves, pays and posts) */
get('/agent-commissions', 'view_agent', async (req) => { await sync(req); return Pay.agentCommissions(Q(req)); }); get('/agent-settlements', 'view_agent', async (req) => { await sync(req); return Pay.agentSettlements(Q(req)); });
get('/agent-rules', 'view_agent', (req) => U.q('SELECT g.*, a.name agent_name FROM agent_agreements g JOIN agents a ON a.id = g.agent_id ORDER BY g.id DESC'));
post('/agent-commissions/calculate', 'approve_agent', (req) => Pay.agentCalculate(B(req), req.user), 201); get('/agent-settlements/:id', 'view_agent', (req) => require('../services/IntlAgents').settlementGet(req.params.id, req.user));
post('/agent-settlements', 'approve_agent', (req) => require('../services/IntlAgents').settlementCreate(B(req), req.user), 201);
post('/agent-settlements/:id/approve', 'approve_agent', (req) => Pay.agentApprove(req.params.id, B(req), req.user)); post('/agent-settlements/:id/reject', 'approve_agent', (req) => Pay.agentApprove(req.params.id, { ...B(req), reject: true }, req.user));
post('/agent-settlements/:id/hold', 'approve_agent', (req) => require('../services/IntlAgents').settlementFlag(req.params.id, 'hold', B(req), req.user)); post('/agent-settlements/:id/resume', 'approve_agent', (req) => require('../services/IntlAgents').settlementFlag(req.params.id, 'resume', B(req), req.user));
post('/agent-settlements/:id/adjust', 'approve_agent', (req) => require('../services/IntlAgents').settlementAdjust(req.params.id, B(req), req.user)); post('/agent-settlements/:id/pay', 'approve_agent', (req) => Pay.agentPay(req.params.id, B(req), req.user), 201);
get('/agent-statements/:id', 'view_agent', (req) => require('../services/IntlAgents').statement(req.params.id, Q(req), req.user));

/* expenses */
get('/expenses', 'manage_expenses', async (req) => { await sync(req); return Pay.listExpenses(Q(req), req.user); }); post('/expenses', 'manage_expenses', (req) => Pay.createExpense(B(req), req.user), 201);
get('/expenses/categories', 'manage_expenses', () => Object.entries(A.EXPENSE_CATEGORIES).map(([name, v]) => ({ name, account: v[0], group: v[1] }))); get('/expenses/:id', 'manage_expenses', (req) => Pay.getExpense(req.params.id)); put('/expenses/:id', 'manage_expenses', (req) => Pay.editExpense(req.params.id, B(req), req.user));
post('/expenses/:id/attachments', 'manage_expenses', (req) => Pay.addAttachment(req.params.id, file(req), req.user), 201); post('/expenses/:id/submit', 'manage_expenses', (req) => Pay.expenseAction(req.params.id, 'submit', req.user, B(req)));
post('/expenses/:id/verify', 'manage_expenses', (req) => Pay.expenseAction(req.params.id, 'verify', req.user, B(req))); post('/expenses/:id/approve', 'approve_expenses', (req) => Pay.expenseAction(req.params.id, 'approve', req.user, B(req)));
post('/expenses/:id/reject', 'approve_expenses', (req) => Pay.expenseAction(req.params.id, 'reject', req.user, B(req))); post('/expenses/:id/pay', 'approve_expenses', (req) => Pay.payExpense(req.params.id, { ...B(req), idempotency_key: B(req).idempotency_key || req.get('Idempotency-Key') }, req.user), 201);
api.get('/expense-attachments/:id/file', need('manage_expenses'), idOk, h(async (req, res) => { const a = await U.one('SELECT * FROM expense_attachments WHERE id = :i', { i: req.params.id }); if (!a) U.fail(404, 'File not found.'); res.sendFile(Pay.filePath(a.path)); }));

/* receivables / payables */
get('/accounts-receivable', 'view_ar', async (req) => { await sync(req); return I.receivables(Q(req), req.user); }); get('/accounts-receivable/aging', 'view_ar', async (req) => { await sync(req); return I.arAging(Q(req), req.user); });
get('/accounts-payable', 'view_ap', async (req) => { await sync(req); return Pay.listAp(Q(req), req.user); }); get('/accounts-payable/aging', 'view_ap', async (req) => { await sync(req); return Pay.apAging(Q(req), req.user); });
post('/accounts-payable', 'manage_ap', (req) => Pay.createManualAp(B(req), req.user), 201); get('/accounts-payable/:id', 'view_ap', (req) => Pay.getAp(req.params.id));
for (const a of ['verify', 'approve', 'schedule', 'cancel']) post(`/accounts-payable/:id/${a}`, a === 'approve' ? 'approve_expenses' : 'manage_ap', (req) => Pay.apAction(req.params.id, a, req.user, B(req)));
post('/accounts-payable/:id/pay', 'manage_ap', (req) => Pay.payAp(req.params.id, { ...B(req), idempotency_key: B(req).idempotency_key || req.get('Idempotency-Key') }, req.user), 201);
get('/payee-statements/:type/:id', 'view_ap', (req) => Pay.payeeStatement(req.params.type, req.params.id, Q(req))); api.get('/payee-statements/:id', need('view_ap'), h((req) => Pay.payeeStatement(Q(req).payee_type || 'vendor', req.params.id, Q(req))));

/* bank & mobile money */
get('/bank-accounts', 'manage_bank', (req) => Bank.listAccounts(Q(req))); post('/bank-accounts', 'manage_bank', (req) => Bank.createAccount(B(req), req.user), 201); put('/bank-accounts/:id/status', 'manage_bank', (req) => Bank.setAccountStatus(req.params.id, B(req).status, req.user));
post('/bank-statements/import', 'manage_bank', (req) => Bank.importStatement(num(B(req).account_id), B(req), file(req), req.user), 201); get('/bank-statements', 'manage_bank', (req) => Bank.listImports(Q(req))); get('/bank-statements/transactions', 'manage_bank', (req) => Bank.listTransactions(Q(req)));
get('/bank-statements/transactions/:id/candidates', 'manage_bank', async (req) => { const t = await U.one('SELECT * FROM bank_statement_transactions WHERE id = :i', { i: req.params.id }); if (!t) U.fail(404, 'Statement transaction not found.'); return (await Bank.candidates(t)).map(({ amount, gross, ...c }) => ({ ...c, amount: c.amount_str })); });
get('/bank-reconciliation/summary', 'manage_bank', () => Bank.dashboard()); get('/bank-reconciliation', 'manage_bank', (req) => Bank.listReconciliations(Q(req))); post('/bank-reconciliation', 'manage_bank', (req) => Bank.startReconciliation(B(req), req.user), 201);
post('/bank-reconciliation/auto-match', 'manage_bank', (req) => Bank.autoMatch(B(req), req.user)); post('/bank-reconciliation/match', 'manage_bank', (req) => Bank.manualMatch(num(B(req).txn_id), B(req), req.user)); post('/bank-reconciliation/unmatch', 'manage_bank', (req) => Bank.unmatch(num(B(req).txn_id), B(req).reason, req.user));
post('/bank-reconciliation/status', 'manage_bank', (req) => Bank.setStatus(num(B(req).txn_id), B(req).status, B(req).notes, req.user)); post('/bank-reconciliation/adjust', 'approve_recon', (req) => Bank.recordAdjustment(num(B(req).txn_id), B(req), req.user));
get('/bank-reconciliation/:id', 'manage_bank', (req) => Bank.getReconciliation(req.params.id)); post('/bank-reconciliation/:id/complete', 'approve_recon', (req) => Bank.completeReconciliation(req.params.id, B(req), req.user));

/* statements & reports */
const rep = (p, fn) => get(p, 'view_statements', async (req) => { await sync(req); return fn(Q(req), req.user); });
rep('/reports/profit-loss', R.profitLoss); rep('/reports/balance-sheet', R.balanceSheet); rep('/reports/cash-flow', R.cashFlow); rep('/reports/trial-balance', R.trialBalance); rep('/profitability', R.profitability);
get('/reports/integrity', 'view_statements', async (req) => { await sync(req); return R.integrity(); });
get('/general-ledger', 'view_gl', async (req) => { await sync(req); const qs = Q(req); if (!qs.account) U.fail(422, 'Select an account.'); return A.ledger({ account: qs.account, from: qs.from, to: qs.to, branch_id: qs.branch_id, page: num(qs.page) || 1, per: Math.min(500, num(qs.per_page) || 100) }); });
get('/journal-entries', 'view_gl', async (req) => { await sync(req); return A.listEntries(Q(req)); }); get('/journal-entries/:id', 'view_gl', (req) => A.entry(req.params.id));

/* accounting engine */
const acc = express.Router(); api.use('/accounting', acc);
const aget = (p, perm, fn) => acc.get(p, need(perm), idOk, h(fn)); const apost = (p, perm, fn, st) => acc.post(p, need(perm), idOk, h(fn, st));
aget('/chart-of-accounts', 'view_gl', () => A.listAccounts()); apost('/chart-of-accounts', 'manage_journals', (req) => A.createAccount(B(req), req.user), 201);
aget('/journal-entries', 'view_gl', (req) => A.listEntries(Q(req))); aget('/journal-entries/:id', 'view_gl', (req) => A.entry(req.params.id));
apost('/journal-entries', 'manage_journals', async (req) => { const e = await A.createDraft(B(req), req.user); await U.audit(req.user, 'journal_entry', e.id, 'draft_created', {}); return e; }, 201);
apost('/journal-entries/:id/post', 'post_journals', async (req) => { const e = await U.one('SELECT * FROM journal_entries WHERE id = :i', { i: req.params.id }); if (!e) U.fail(404, 'Journal entry not found.'); await P.authorize('journal', U.toC(e.total_debit), req.user, e.created_by); return A.postDraft(req.params.id, req.user); });
apost('/journal-entries/:id/reverse', 'reverse_journals', async (req) => { const e = await U.one('SELECT * FROM journal_entries WHERE id = :i', { i: req.params.id }); if (!e) U.fail(404, 'Journal entry not found.'); await P.authorize('journal_reversal', U.toC(e.total_debit), req.user, e.posted_by); return A.reverse(req.params.id, req.user, B(req)); }, 201);
aget('/financial-periods', 'view_gl', () => A.listPeriods());
apost('/financial-periods/:id/close', 'close_periods', async (req) => { await P.authorize('period_close', 0, req.user, null); return A.closePeriod(req.params.id, req.user); }); apost('/financial-periods/:id/reopen', 'close_periods', async (req) => { await P.authorize('period_close', 0, req.user, null); return A.reopenPeriod(req.params.id, req.user); });
aget('/approval-policies', 'view_gl', () => U.q('SELECT * FROM approval_policies ORDER BY entity_type, min_amount'));
acc.put('/approval-policies/:id', need('manage_policies'), idOk, h(async (req) => { const b = B(req); const p = await U.one('SELECT * FROM approval_policies WHERE id = :i', { i: req.params.id }); if (!p) U.fail(404, 'Policy not found.'); const row = {}; if (b.min_amount !== undefined) row.min_amount = U.money(b.min_amount); if (b.max_amount !== undefined) row.max_amount = b.max_amount === null ? null : U.money(b.max_amount); if (b.approver_roles) { const roles = String(b.approver_roles).split(',').map((s) => s.trim()).filter(Boolean); if (!roles.length || roles.some((x) => !Access.ROLES[x])) U.fail(422, 'Unknown role in approver_roles.'); row.approver_roles = roles.join(','); } if (b.require_separation !== undefined) row.require_separation = b.require_separation ? 1 : 0; if (b.is_active !== undefined) row.is_active = b.is_active ? 1 : 0; await U.upd('approval_policies', req.params.id, row); await U.audit(req.user, 'approval_policy', Number(req.params.id), 'updated', { before: p, after: row }); return U.one('SELECT * FROM approval_policies WHERE id = :i', { i: req.params.id }); }));
acc.post('/approval-policies', need('manage_policies'), h(async (req) => { const b = B(req); if (!b.entity_type || !b.approver_roles) U.fail(422, 'entity_type and approver_roles are required.'); const id = await U.ins('approval_policies', { entity_type: b.entity_type, min_amount: U.money(b.min_amount || 0), max_amount: b.max_amount === undefined ? null : U.money(b.max_amount), approver_roles: b.approver_roles, require_separation: b.require_separation === false ? 0 : 1, is_active: 1 }); await U.audit(req.user, 'approval_policy', id, 'created', b); return U.one('SELECT * FROM approval_policies WHERE id = :i', { i: id }); }, 201));
acc.get('/settings', need('view_gl'), h(() => I.settings())); acc.put('/settings', need('manage_policies'), h(async (req) => { const out = []; for (const [k, v] of Object.entries(B(req))) out.push(await I.setSetting(k, v, req.user)); return out; }));
acc.get('/fx-rates', need('view_gl'), h(async () => { await A.init(); return U.q('SELECT currency, rate FROM fx_rates ORDER BY currency'); }));
acc.put('/fx-rates/:currency', need('manage_policies'), h(async (req) => { const c = String(req.params.currency).toUpperCase(); const rate = Number(B(req).rate); if (!/^[A-Z]{3}$/.test(c) || !(rate > 0)) U.fail(422, 'A valid currency code and a rate greater than zero are required.'); await A.init(); if (c === U.BASE()) U.fail(422, 'The base currency rate is always 1.'); const ex = await U.one('SELECT id FROM fx_rates WHERE currency = :c', { c }); if (ex) await U.upd('fx_rates', ex.id, { rate, updated_by: req.user.id }); else await U.ins('fx_rates', { currency: c, rate, updated_by: req.user.id }); await U.audit(req.user, 'fx_rate', null, 'updated', { c, rate }); return { currency: c, rate }; }));
get('/audit-log', 'view_gl', (req) => U.q(`SELECT * FROM financial_audit_logs ORDER BY id DESC LIMIT ${Math.min(500, num(Q(req).limit) || 100)}`));
get('/notifications', 'view_dashboard', () => U.q("SELECT * FROM finance_notifications WHERE audience = 'staff' ORDER BY id DESC LIMIT 100"));
post('/notifications/sweep', 'view_dashboard', async () => I.dueNotices());

/* exports (csv / xlsx / pdf) */
async function dataset(name, qs, u) {
  const all = { ...qs, per_page: 100000, page: 1 }; const M = (rows, cols) => ({ columns: cols.map((c) => c[0]), rows: rows.map((x) => cols.map((c) => (typeof c[1] === 'function' ? c[1](x) : x[c[1]]))), money: cols.map((c, i) => (c[2] ? i : -1)).filter((i) => i >= 0) });
  switch (name) {
    case 'revenue': return { title: 'Revenue Report', ...M((await I.listRevenue(all, u)).rows, [['Ref', 'ref'], ['Date', (x) => String(x.revenue_date).slice(0, 10)], ['Customer', 'customer_name'], ['Order', 'order_ref'], ['Category', 'category'], ['Branch', 'branch_name'], ['Net revenue', 'net_revenue', 1], ['Taxes', 'taxes', 1], ['Currency', 'currency'], ['Status', 'status']]) };
    case 'invoices': return { title: 'Customer Invoices', ...M((await I.listInvoices(all, u)).rows, [['Number', 'number'], ['Customer', 'customer_name'], ['Date', (x) => String(x.issued_on).slice(0, 10)], ['Due', (x) => String(x.due_on).slice(0, 10)], ['Total', 'amount', 1], ['Paid', 'paid', 1], ['Outstanding', 'outstanding', 1], ['Currency', 'currency'], ['Status', 'status']]) };
    case 'transporter-payments': case 'driver-payments': { const k = name.startsWith('transporter') ? 'transporter' : 'driver'; return { title: `${k === 'driver' ? 'Driver Payroll' : 'Transporter Settlement'} Report`, ...M((await Pay.listSettlements(k, all, u)).rows, [['Number', 'number'], ['Payee', 'payee_name'], ['Trips', 'trip_ref'], ['Net payable', 'net_payable', 1], ['Paid', 'paid_amount', 1], ['Outstanding', 'outstanding', 1], ['Currency', 'currency'], ['Status', 'display_status']]) }; }
    case 'agent-commissions': return { title: 'Agent Commission Report', ...M((await Pay.agentCommissions(all)).rows, [['Ref', 'ref'], ['Agent', 'agent_name'], ['Shipment', 'shipment_number'], ['Basis', 'commission_type'], ['Commission', 'commission', 1], ['Withholding', 'withholding', 1], ['Payable', 'payable', 1], ['Currency', 'currency'], ['Status', 'status']]) };
    case 'expenses': return { title: 'Expense Report', ...M((await Pay.listExpenses(all, u)).rows, [['Number', 'number'], ['Date', (x) => String(x.spent_on).slice(0, 10)], ['Category', 'category'], ['Description', 'description'], ['Submitted by', 'submitted_by'], ['Amount', 'amount', 1], ['Tax', 'tax', 1], ['Currency', 'currency'], ['Status', 'display_status']]) };
    case 'receivables': return { title: 'Accounts Receivable', ...M((await I.receivables(all, u)).rows, [['AR', 'ar_id'], ['Customer', 'customer_name'], ['Invoice', 'invoice_number'], ['Due', 'due_date'], ['Amount', 'invoice_amount', 1], ['Paid', 'amount_paid', 1], ['Outstanding', 'outstanding', 1], ['Days overdue', 'days_overdue'], ['Bucket', 'bucket']]) };
    case 'payables': return { title: 'Accounts Payable', ...M((await Pay.listAp(all, u)).rows, [['AP', 'ref'], ['Payee type', 'payee_type'], ['Payee', 'payee_name'], ['Reference', 'source_ref'], ['Due', (x) => String(x.due_date).slice(0, 10)], ['Total', 'total', 1], ['Paid', 'paid_amount', 1], ['Outstanding', 'outstanding', 1], ['Status', 'status']]) };
    case 'trial-balance': { const t = await R.trialBalance(qs, u); return { title: `Trial Balance as of ${t.as_of}`, ...M([...t.rows, { code: '', name: 'TOTAL', debit: t.total_debit, credit: t.total_credit }], [['Code', 'code'], ['Account', 'name'], ['Debit', 'debit', 1], ['Credit', 'credit', 1]]) }; }
    case 'profit-loss': { const p = await R.profitLoss(qs, u); const rows = []; const sec = (s) => { rows.push({ name: s.label.toUpperCase(), amount: s.total }); s.accounts.forEach((a) => rows.push({ name: `   ${a.code} ${a.name}`, amount: a.amount })); }; sec(p.revenue); sec(p.cost_of_services); rows.push({ name: 'GROSS PROFIT', amount: p.gross_profit }); ['employee', 'administrative', 'other'].forEach((k) => sec(p.operating_expenses[k])); sec(p.depreciation); sec(p.finance_costs); sec(p.other_income); rows.push({ name: 'PROFIT BEFORE TAX', amount: p.profit_before_tax }); sec(p.tax_expense); rows.push({ name: 'NET PROFIT / (LOSS)', amount: p.net_profit }); return { title: `Profit & Loss ${p.from} to ${p.to}`, ...M(rows, [['Line', 'name'], ['Amount', 'amount', 1]]) }; }
    case 'balance-sheet': { const b = await R.balanceSheet(qs, u); const rows = []; const sec = (title, o) => { rows.push({ name: title, amount: '' }); Object.values(o).forEach((s) => { rows.push({ name: `  ${s.label}`, amount: s.total }); (s.accounts || []).forEach((a) => rows.push({ name: `     ${a.code} ${a.name}`, amount: a.amount })); }); }; sec('ASSETS', b.assets); rows.push({ name: 'TOTAL ASSETS', amount: b.total_assets }); sec('LIABILITIES', b.liabilities); rows.push({ name: 'TOTAL LIABILITIES', amount: b.total_liabilities }); sec('EQUITY', b.equity); rows.push({ name: 'TOTAL EQUITY', amount: b.total_equity }); return { title: `Balance Sheet as of ${b.as_of}`, ...M(rows, [['Line', 'name'], ['Amount', 'amount', 1]]) }; }
    case 'cash-flow': { const c = await R.cashFlow(qs, u); const rows = [{ name: 'Opening cash', amount: c.opening_cash }]; for (const [t, k] of [['Operating activities', 'operating'], ['Investing activities', 'investing'], ['Financing activities', 'financing']]) { rows.push({ name: t, amount: '' }); (c[k].items || []).forEach((i) => rows.push({ name: `   ${i.label}`, amount: i.amount })); rows.push({ name: `Net ${t.toLowerCase()}`, amount: c[k].net }); } rows.push({ name: 'Net cash flow', amount: c.net_cash_flow }, { name: 'Closing cash', amount: c.closing_cash }); return { title: `Cash Flow ${c.from} to ${c.to}`, ...M(rows, [['Line', 'name'], ['Amount', 'amount', 1]]) }; }
    case 'general-ledger': { if (!qs.account) U.fail(422, 'Select an account.'); const g = await A.ledger({ account: qs.account, from: qs.from, to: qs.to, page: 1, per: 100000 }); return { title: `General Ledger ${g.account.code} ${g.account.name}`, ...M(g.rows, [['Date', (x) => String(x.entry_date).slice(0, 10)], ['Entry', 'number'], ['Memo', 'memo'], ['Debit', 'debit', 1], ['Credit', 'credit', 1], ['Balance', 'running_balance', 1]]) }; }
    case 'journal-entries': return { title: 'Journal Entries', ...M((await A.listEntries(all)).rows, [['Entry', 'number'], ['Date', (x) => String(x.entry_date).slice(0, 10)], ['Memo', 'memo'], ['Source', 'source_type'], ['Debit', 'total_debit', 1], ['Credit', 'total_credit', 1], ['Status', 'status']]) };
    case 'profitability': { const p = await R.profitability(qs, u); return { title: `Profitability by ${p.dimension}`, ...M(p.rows, [['Name', 'label'], ['Revenue', 'revenue', 1], ['Cost', 'cost', 1], ['Profit', 'profit', 1], ['Margin %', 'margin_pct'], ['Shipments', 'shipments']]) }; }
    default: U.fail(404, 'Unknown report.');
  }
}
api.get('/export/:report', need('export'), h(async (req, res) => {
  await Sync.run({ force: false }); const fmt = String(req.query.format || 'csv').toLowerCase(); const d = await dataset(req.params.report, Q(req), req.user); await U.audit(req.user, 'export', null, req.params.report, { format: fmt });
  const name = `${req.params.report}-${U.today()}`; const cells = [d.columns, ...d.rows.map((r_) => r_.map((c) => (c === null || c === undefined ? '' : c)))];
  if (fmt === 'csv') { res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}.csv"` }); return res.send(X.toCsv(cells)); }
  if (fmt === 'xlsx' || fmt === 'excel') { res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="${name}.xlsx"` }); return res.send(X.write(cells, { sheet: d.title, numericCols: d.money })); }
  if (fmt === 'pdf') { const w = d.columns.length; const total = 515; return send(res, await Pdf.report(d.title, `Generated ${U.today()}`, d.columns, d.rows, { widths: d.columns.map((c, i) => (i === 0 || w > 7 ? total / w : total / w)), right: d.money }), `${name}.pdf`); }
  U.fail(422, 'format must be csv, xlsx or pdf.');
}));
api.use((req, res) => res.status(404).json({ success: false, message: 'Finance API route not found.' }));
module.exports = r;
