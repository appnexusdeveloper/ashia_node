'use strict';
/** International Agents: onboarding, master record/profile, coverage, eligibility + assignment, commission, settlement. `agents` is the only agent master. */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { sequelize: db } = require('../models');
const Access = require('../support/Access');
const { HttpError } = require('../utils/HttpError');

const S = {};
const fail = (status, message, errors) => { const e = new HttpError(status, message); e.errors = errors; return e; };
const q = (sql, rep = {}, t) => db.query(sql, { replacements: rep, type: 'SELECT', transaction: t });
const ex = (sql, rep = {}, t) => db.query(sql, { replacements: rep, transaction: t });
const one = async (sql, rep, t) => (await q(sql, rep, t))[0] || null;
const num = (v) => (v === null || v === undefined || v === '' ? 0 : Number(v));
const r2 = (v) => Math.round((Number(v) + Number.EPSILON) * 100) / 100;
const str = (v, n = 255) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim().slice(0, n));
const js = (v, d = null) => { if (v === null || v === undefined || v === '') return d; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch (e) { return d; } };
const today = () => new Date().toISOString().slice(0, 10);
const ymd = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !Number.isNaN(Date.parse(v));
const tx = (fn) => db.transaction(fn);
const ins = async (table, row, t) => {
  row = { created_at: new Date(), updated_at: new Date(), ...row }; const k = Object.keys(row);
  const sql = `INSERT INTO ${table} (${k.join(',')}) VALUES (${k.map((x) => ':' + x).join(',')})`;
  if (db.getDialect() === 'sqlite') { const r = await db.query(sql, { replacements: row, type: 'INSERT', transaction: t }); return Array.isArray(r) ? r[0] : r; }
  const r = await q(sql + ' RETURNING id', row, t); return r[0].id;
};
const upd = (table, id, set, t) => { set = { updated_at: new Date(), ...set }; const k = Object.keys(set); return ex(`UPDATE ${table} SET ${k.map((x) => `${x} = :${x}`).join(', ')} WHERE id = :__id`, { ...set, __id: id }, t); };
const nextRef = async (prefix, table, col, t) => { const n = num((await one(`SELECT COUNT(*) c FROM ${table}`, {}, t)).c) + 1; for (let i = n; ; i++) { const ref = `${prefix}-${String(i).padStart(5, '0')}`; if (!(await one(`SELECT id FROM ${table} WHERE ${col} = :r`, { r: ref }, t))) return ref; } };

S.AGENT_TYPES = ['Freight Forwarder', 'Customs Broker', 'Port Agent', 'Airport Handling Agent', 'Warehousing Partner', 'Last-Mile Delivery Partner', 'General Agent'];
S.COMPANY_TYPES = ['Limited Company', 'Corporation', 'Partnership', 'Sole Proprietorship', 'LLC', 'Branch Office'];
S.SERVICES = ['Freight Forwarding Services', 'Customs Clearance Services', 'Warehousing Services', 'International Transportation', 'Air Freight Services', 'Sea Freight Services', 'Road Freight Services', 'Import / Export Handling', 'Last-Mile Delivery'];
S.MODES = ['Air Freight', 'Sea Freight', 'Road Freight', 'Rail Freight', 'Multimodal Transport'];
S.ROUTE_SERVICES = ['Import Handling', 'Export Handling', 'Customs Clearance', 'Port Handling', 'Airport Handling', 'Warehousing', 'Local Transportation', 'Last-Mile Delivery', 'Documentation Support', 'Cargo Consolidation'];
S.MODE_CAPABILITY = { 'Air Freight': ['Air Freight Services'], 'Sea Freight': ['Sea Freight Services'], 'Road Freight': ['Road Freight Services'], 'Rail Freight': ['International Transportation', 'Freight Forwarding Services'], 'Multimodal Transport': ['International Transportation', 'Freight Forwarding Services'] };
S.COMMISSION_TYPES = { percentage: 'Percentage-Based Commission', fixed: 'Fixed Amount Per Shipment', per_booking: 'Per-Booking Commission', per_container: 'Per-Container Commission', per_kg: 'Per-Kilogram Commission', service: 'Service-Based Commission', negotiated: 'Negotiated Commission' };
S.CURRENCIES = ['XAF', 'USD', 'EUR', 'GBP', 'AED', 'INR', 'NGN', 'CNY', 'ZAR'];
S.AGENT_STATUSES = ['Draft', 'Pending Verification', 'Under Review', 'Additional Information Required', 'Approved', 'Active', 'Temporarily Inactive', 'Suspended', 'Rejected', 'Terminated'];
S.APP_STATUSES = ['Draft', 'Submitted', 'Pending Verification', 'Under Review', 'Additional Information Required', 'Approved', 'Rejected'];
S.SETTLEMENT_STATUSES = ['Pending Calculation', 'Calculated', 'Pending Approval', 'Approved', 'Payment Processing', 'Partially Paid', 'Paid', 'On Hold', 'Disputed', 'Rejected'];
S.HANDLING = ['Assigned', 'Documents Received', 'Customs Clearance', 'In Handling', 'Completed'];
S.PAY_METHODS = ['Bank Transfer', 'Wire Transfer', 'Cheque', 'Mobile Money', 'Cash'];
S.DEFAULT_DOCS = ['Company Registration Certificate', 'Business Licence', 'Tax Registration Certificate', 'Insurance Certificate', 'Bank Account Proof', 'Authorized Signatory Proof'];
S.ALL_DOCS = [...S.DEFAULT_DOCS, 'Freight Forwarding Licence', 'Customs Broker Licence', 'Other Country-Specific Document'];
const STATUS_FLOW = { Approved: ['Active', 'Suspended', 'Terminated'], Active: ['Temporarily Inactive', 'Suspended', 'Terminated'], 'Temporarily Inactive': ['Active', 'Suspended', 'Terminated'], Suspended: ['Active', 'Terminated'], Terminated: [] };

/* ── permissions ─────────────────────────────────────────────── */
const ALL = '*';
const ROLE_PERMS = {
  super_admin: ALL,
  operations_manager: ['view', 'create', 'edit', 'review', 'approve', 'reject', 'profile', 'docs', 'verify_docs', 'coverage', 'agreements', 'assign', 'audit', 'reports'],
  finance_manager: ['view', 'agreements', 'commission_agreements', 'commission_approve', 'calculate', 'settle_create', 'settle_approve', 'payment', 'reconcile', 'financial_reports', 'bank_view', 'bank_edit', 'bank_authorize', 'audit', 'reports'],
  auditor: ['view', 'audit', 'financial_reports', 'reports'], viewer: ['view'],
};
S.perms = (u) => { if (!u || !u.is_active || !Access.can(u, 'agents')) return []; const p = ROLE_PERMS[u.role === undefined || u.role === null ? 'super_admin' : u.role]; return p === ALL ? [ALL] : (p || ['view']); };
S.can = (u, p) => { const l = S.perms(u); return l.includes(ALL) || l.includes(p); };
const need = (u, p) => { if (!S.can(u, p)) throw fail(403, 'You do not have permission to do this.'); };
const writer = (u, p) => { need(u, p); if (!Access.canWrite(u)) throw fail(403, 'Read-only role.'); };

/* ── audit + notifications ───────────────────────────────────── */
const audit = (u, agentId, entity, entityId, action, details, t) => ins('agent_audit_logs', { agent_id: agentId || null, entity, entity_id: entityId || null, action, details: details ? JSON.stringify(details) : null, user_id: u ? u.id : null, user_name: u ? u.name : null }, t);
const notify = async (type, title, body, agentId, dedupe, t) => {
  try { if (dedupe && (await one('SELECT id FROM agent_notifications WHERE dedupe_key = :k', { k: dedupe }, t))) return; await ins('agent_notifications', { type, title: title.slice(0, 160), body: body ? String(body).slice(0, 500) : null, agent_id: agentId || null, dedupe_key: dedupe || null }, t); } catch (e) { /* best effort */ }
};
S.notifications = async (u) => { need(u, 'view'); await S.expiryChecks(); return q('SELECT * FROM agent_notifications ORDER BY id DESC LIMIT 50'); };
/** Header-bell tuples [title, body, when, color, icon, link] for unread agent notifications (only for users who can see International Agents). */
S.bellItems = async (u) => { if (!S.can(u, 'view')) return []; const rows = await q('SELECT * FROM agent_notifications WHERE read_at IS NULL ORDER BY id DESC LIMIT 8'); return rows.map((n) => [n.title, n.body || 'International Agents', ymd(n.created_at) || '', /reject|disput|deactiv/.test(n.type) ? 'red' : /expir|info|bank|approval|pending/.test(n.type) ? 'yellow' : 'blue', 'handshake', '/admin/agents/' + (/settle|commission|payment/.test(n.type) ? 'agent-commissions' : /application|verification|info_required|agent_/.test(n.type) ? 'agent-onboarding' : 'agent-coverage')]); };
S.readNotifications = async (u) => { need(u, 'view'); await ex('UPDATE agent_notifications SET read_at = :t WHERE read_at IS NULL', { t: new Date() }); return { ok: true }; };
S.expiryChecks = async () => {
  const lim = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
  for (const a of await q("SELECT id, agent_id, ref, end_date FROM agent_agreements WHERE approval_status = 'Approved' AND end_date IS NOT NULL AND end_date >= :t AND end_date <= :l", { t: today(), l: lim })) await notify('agreement_expiring', `Agent agreement ${a.ref} expiring`, `Ends ${ymd(a.end_date)}`, a.agent_id, `agr-exp-${a.id}`);
  for (const c of await q("SELECT id, agent_id, country, end_date FROM agent_country_coverage WHERE status = 'Active' AND end_date IS NOT NULL AND end_date >= :t AND end_date <= :l", { t: today(), l: lim })) await notify('coverage_expiring', `Country coverage expiring: ${c.country}`, `Ends ${ymd(c.end_date)}`, c.agent_id, `cov-exp-${c.id}`);
};

/* ── reference data ──────────────────────────────────────────── */
S.reference = async (u) => {
  need(u, 'view');
  let countries = await q('SELECT id, name, iso2, trade_region FROM countries ORDER BY name');
  if (!countries.length) {
    await require('./IntlFreight').ensureReference();
    countries = await q('SELECT id, name, iso2, trade_region FROM countries ORDER BY name');
  }
  return {
    countries,
    airports: await q('SELECT id, name, iata_code code, city, country_id FROM airports ORDER BY name'),
    ports: await q('SELECT id, name, port_code code, city, country_id FROM sea_ports ORDER BY name'),
    branches: await q('SELECT id, name, code FROM branches WHERE deleted_at IS NULL ORDER BY name').catch(() => []),
    users: await q('SELECT id, name, role FROM users WHERE is_active = :a ORDER BY name', { a: true }).catch(() => []),
    agent_types: S.AGENT_TYPES, company_types: S.COMPANY_TYPES, services: S.SERVICES, modes: S.MODES, route_services: S.ROUTE_SERVICES, commission_types: S.COMMISSION_TYPES, currencies: S.CURRENCIES,
    agent_statuses: S.AGENT_STATUSES, app_statuses: S.APP_STATUSES, settlement_statuses: S.SETTLEMENT_STATUSES, handling: S.HANDLING, pay_methods: S.PAY_METHODS, doc_types: await docTypes(), perms: S.perms(u),
  };
};
S.locations = async (qs, u) => {
  need(u, 'view');
  const name = str(qs.country, 100);
  if (!name) throw fail(422, 'Select a country.');
  const country = await one('SELECT iso2 FROM countries WHERE LOWER(name) = LOWER(:name)', { name });
  if (!country) throw fail(404, 'Country not found.');
  const { State, City } = require('country-state-city');
  const states = State.getStatesOfCountry(country.iso2).map((state) => ({ name: state.name, code: state.isoCode }));
  const stateCode = str(qs.state_code, 20);
  let cities = [];
  if (stateCode) {
    if (!states.some((state) => state.code === stateCode)) throw fail(422, 'Select a valid state / province.');
    cities = City.getCitiesOfState(country.iso2, stateCode).map((city) => ({ name: city.name }));
  }
  return { states, cities };
};

/* ── verification rules (configurable by country / service) ──── */
S.rulesFor = async (country, services = []) => {
  const set = new Set(S.DEFAULT_DOCS);
  if (services.some((s) => /Freight/.test(s))) set.add('Freight Forwarding Licence');
  if (services.includes('Customs Clearance Services')) set.add('Customs Broker Licence');
  for (const r of await q('SELECT * FROM agent_verification_rules')) {
    if ((r.country === '*' || String(r.country).toLowerCase() === String(country || '').toLowerCase()) && (r.service === '*' || services.includes(r.service))) { if (r.required) set.add(r.doc_type); else set.delete(r.doc_type); }
  }
  return [...set];
};
S.rules = async (u) => { need(u, 'view'); return q('SELECT * FROM agent_verification_rules ORDER BY country, service, doc_type'); };
S.rulesSave = async (b, u) => {
  writer(u, 'approve'); const rows = Array.isArray(b.rules) ? b.rules : [];
  for (const r of rows) if (!str(r.doc_type)) throw fail(422, 'Each rule needs a document type.');
  await tx(async (t) => { await ex('DELETE FROM agent_verification_rules', {}, t); for (const r of rows) await ins('agent_verification_rules', { country: str(r.country, 80) || '*', service: str(r.service, 40) || '*', doc_type: str(r.doc_type, 60), required: !(r.required === false || r.required === 'false' || r.required === 0) }, t); await audit(u, null, 'rules', null, 'verification_rules_saved', { count: rows.length }, t); });
  return S.rules(u);
};

/* ── applications (onboarding) ───────────────────────────────── */
const APP_REQUIRED = { company_name: 'Agent company name', legal_name: 'Legal company name', country: 'Country of registration', reg_no: 'Company registration number', company_type: 'Company type', agent_type: 'Agent type', address: 'Business address', city: 'City', contact_name: 'Primary contact name', contact_email: 'Email', contact_phone: 'Phone number' };
const emailOk = (e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);
const validateApp = (p, strict) => {
  const errors = {}; const need_ = strict ? Object.keys(APP_REQUIRED) : ['company_name', 'reg_no', 'country'];
  for (const k of need_) if (!str(p[k])) errors[k] = `${APP_REQUIRED[k] || k} is required.`;
  if (p.contact_email && !emailOk(p.contact_email)) errors.contact_email = 'Enter a valid email.';
  if (p.business_email && !emailOk(p.business_email)) errors.business_email = 'Enter a valid email.';
  if (p.year_established && (!/^\d{4}$/.test(String(p.year_established)) || Number(p.year_established) > new Date().getFullYear() || Number(p.year_established) < 1800)) errors.year_established = 'Enter a valid year.';
  if (p.website && !/^(https?:\/\/)?[\w.-]+\.[a-z]{2,}(\/.*)?$/i.test(p.website)) errors.website = 'Enter a valid website.';
  if (p.services && p.services.some((s) => !S.SERVICES.includes(s))) errors.services = 'Invalid service selection.';
  if (p.agent_type && !S.AGENT_TYPES.includes(p.agent_type)) errors.agent_type = 'Invalid agent type.';
  if (p.company_type && !S.COMPANY_TYPES.includes(p.company_type)) errors.company_type = 'Invalid company type.';
  if (strict && (!Array.isArray(p.services) || !p.services.length)) errors.services = 'Select at least one service.';
  if (Object.keys(errors).length) throw fail(422, 'Please correct the highlighted fields.', errors);
};
const cleanPayload = (b) => {
  const o = {}; for (const k of ['company_name', 'legal_name', 'trade_name', 'country', 'reg_no', 'company_type', 'website', 'address', 'city', 'state', 'postal_code', 'agent_type', 'contact_name', 'contact_designation', 'contact_email', 'contact_phone', 'alt_phone', 'business_email', 'emergency_contact', 'tax_id']) o[k] = str(b[k]);
  o.year_established = b.year_established ? Number(b.year_established) : null; o.services = Array.isArray(b.services) ? b.services : (typeof b.services === 'string' && b.services ? b.services.split(',').map((s) => s.trim()) : []); return o;
};
const normReg = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const dupCheck = async (p, exceptAppId, t) => {
  const regN = normReg(p.reg_no); if (!regN) return;
  for (const a of await q("SELECT id, application_id, reg_no, country FROM agent_applications WHERE status NOT IN ('Rejected') AND LOWER(country) = :c", { c: String(p.country || '').toLowerCase() }, t)) if (a.id !== exceptAppId && normReg(a.reg_no) === regN) throw fail(409, `A duplicate application already exists (${a.application_id}).`, { reg_no: 'Registration number already applied.' });
  for (const a of await q('SELECT id, code, reg_no, country FROM agents WHERE deleted_at IS NULL AND reg_no IS NOT NULL AND LOWER(country) = :c', { c: String(p.country || '').toLowerCase() }, t)) if (normReg(a.reg_no) === regN) throw fail(409, `This company is already registered as agent ${a.code}.`, { reg_no: 'Registered agent already exists.' });
};
const appRow = async (id, t) => { const a = await one('SELECT * FROM agent_applications WHERE id = :i', { i: id }, t); if (!a) throw fail(404, 'Application not found.'); return a; };
const appOut = (a) => ({ ...a, payload: js(a.payload, {}) });
S.appCreate = async (b, u, submit) => {
  writer(u, 'create'); const p = cleanPayload(b); validateApp(p, !!submit);
  return tx(async (t) => {
    await dupCheck(p, null, t); const ref = 'APP-' + new Date().getFullYear() + '-' + String(num((await one('SELECT COUNT(*) c FROM agent_applications', {}, t)).c) + 1).padStart(5, '0');
    const id = await ins('agent_applications', { application_id: ref, company_name: p.company_name, reg_no: p.reg_no, country: p.country, status: submit ? 'Pending Verification' : 'Draft', payload: JSON.stringify(p), submitted_by: u.id }, t);
    await audit(u, null, 'application', id, submit ? 'submitted' : 'draft_saved', { application_id: ref }, t);
    if (submit) { await notify('application_submitted', `Agent application ${ref} submitted`, p.company_name, null, null, t); await notify('verification_pending', `Verification pending: ${ref}`, p.company_name, null, null, t); }
    return appOut(await appRow(id, t));
  });
};
S.appList = async (qs, u) => {
  need(u, 'view'); const page = Math.max(1, parseInt(qs.page, 10) || 1); const per = Math.min(100, parseInt(qs.per, 10) || 10); const w = ['1=1']; const rep = {};
  if (qs.search) { w.push('(LOWER(a.company_name) LIKE :s OR LOWER(a.application_id) LIKE :s OR LOWER(a.reg_no) LIKE :s)'); rep.s = `%${String(qs.search).toLowerCase()}%`; }
  if (qs.status) { w.push('a.status = :st'); rep.st = qs.status; } if (qs.country) { w.push('a.country = :c'); rep.c = qs.country; }
  const total = num((await one(`SELECT COUNT(*) c FROM agent_applications a WHERE ${w.join(' AND ')}`, rep)).c);
  const rows = await q(`SELECT a.*, (SELECT name FROM users WHERE id = a.reviewer_id) reviewer_name, (SELECT code FROM agents WHERE id = a.agent_id) agent_code FROM agent_applications a WHERE ${w.join(' AND ')} ORDER BY a.id DESC LIMIT ${per} OFFSET ${(page - 1) * per}`, rep);
  return { rows: rows.map(appOut), total, page, per, pages: Math.max(1, Math.ceil(total / per)) };
};
S.appGet = async (id, u) => {
  need(u, 'view'); const a = appOut(await appRow(id)); const p = a.payload; const rules = await S.rulesFor(a.country, p.services || []);
  const docs = await q('SELECT id, doc_type, name, mime, size, status, note, verified_at, created_at FROM agent_documents WHERE application_id = :i ORDER BY id', { i: id });
  const missing = rules.filter((r) => !docs.some((d) => d.doc_type === r && d.status === 'Verified'));
  return { ...a, documents: docs, required_documents: rules, unverified_required: missing, history: await q("SELECT * FROM agent_audit_logs WHERE entity = 'application' AND entity_id = :i ORDER BY id DESC", { i: id }), reviewer_name: (await one('SELECT name FROM users WHERE id = :i', { i: a.reviewer_id || 0 }) || {}).name || null };
};
const editable = ['Draft', 'Additional Information Required'];
S.appUpdate = async (id, b, u, submit) => {
  writer(u, 'edit'); const a = await appRow(id); if (!editable.includes(a.status) && !(S.can(u, 'review') && ['Pending Verification', 'Under Review'].includes(a.status))) throw fail(409, `Applications in "${a.status}" cannot be edited.`);
  const old = js(a.payload, {}); const p = cleanPayload({ ...old, ...b }); validateApp(p, !!submit);
  return tx(async (t) => {
    await dupCheck(p, a.id, t); const set = { company_name: p.company_name, reg_no: p.reg_no, country: p.country, payload: JSON.stringify(p) }; if (submit) set.status = 'Pending Verification';
    await upd('agent_applications', id, set, t); await audit(u, null, 'application', id, submit ? 'submitted' : 'edited', null, t);
    if (submit) { await notify('application_submitted', `Agent application ${a.application_id} submitted`, p.company_name, null, null, t); await notify('verification_pending', `Verification pending: ${a.application_id}`, p.company_name, null, null, t); }
    return appOut(await appRow(id, t));
  });
};
S.appSubmit = async (id, u) => { const a = await appRow(id); if (!editable.includes(a.status)) throw fail(409, `Application is already ${a.status}.`); return S.appUpdate(id, {}, u, true); };
S.appAssign = async (id, b, u) => {
  writer(u, 'review'); const a = await appRow(id); if (['Approved', 'Rejected', 'Draft'].includes(a.status)) throw fail(409, `Cannot assign a reviewer to a ${a.status} application.`);
  const rv = await one('SELECT id, name FROM users WHERE id = :i AND is_active = :a', { i: Number(b.reviewer_id) || 0, a: true }); if (!rv) throw fail(422, 'Select a valid reviewer.', { reviewer_id: 'Invalid reviewer.' });
  await tx(async (t) => { await upd('agent_applications', id, { reviewer_id: rv.id, status: 'Under Review', reviewed_at: new Date() }, t); await audit(u, null, 'application', id, 'reviewer_assigned', { reviewer: rv.name }, t); }); return S.appGet(id, u);
};
const saveFile = (f) => { const dir = path.join(__dirname, '../../storage/agent-docs'); fs.mkdirSync(dir, { recursive: true }); const name = crypto.randomBytes(12).toString('hex') + path.extname(f.originalname || '').toLowerCase().replace(/[^.\w]/g, ''); fs.writeFileSync(path.join(dir, name), f.buffer); return name; };
const docTypes = async () => [...new Set([...S.ALL_DOCS, ...(await q('SELECT DISTINCT doc_type FROM agent_verification_rules')).map((r) => r.doc_type)])];
const docCheck = async (f, b) => {
  if (!f) throw fail(422, 'Choose a file to upload.'); if (!(await docTypes()).includes(b.doc_type)) throw fail(422, 'Select a valid document type.', { doc_type: 'Required.' });
  if (!/^(application\/pdf|image\/(png|jpe?g))$/.test(f.mimetype || '') || !/\.(pdf|png|jpe?g)$/i.test(f.originalname || '') || f.size > 10 * 1024 * 1024) throw fail(422, 'Only PDF/PNG/JPG files up to 10 MB are allowed.');
  if (!f.size) throw fail(422, 'The uploaded file is empty.');
};
S.docUpload = async (id, f, b, u) => {
  writer(u, 'docs'); const a = await appRow(id); if (['Approved', 'Rejected'].includes(a.status)) throw fail(409, `Documents cannot be added to a ${a.status} application.`); await docCheck(f, b);
  const did = await ins('agent_documents', { application_id: id, agent_id: a.agent_id || null, doc_type: b.doc_type, name: String(f.originalname).slice(0, 255), path: saveFile(f), mime: f.mimetype, size: f.size, uploaded_by: u.id });
  await audit(u, a.agent_id, 'application', id, 'document_uploaded', { doc_type: b.doc_type, id: did }); return S.appGet(id, u);
};
S.docFile = async (docId, u) => { need(u, 'view'); const d = await one('SELECT * FROM agent_documents WHERE id = :i', { i: docId }); if (!d) throw fail(404, 'Document not found.'); return { file: path.join(__dirname, '../../storage/agent-docs', d.path), name: d.name, mime: d.mime }; };
S.docVerify = async (docId, b, u) => {
  writer(u, 'verify_docs'); const d = await one('SELECT * FROM agent_documents WHERE id = :i', { i: docId }); if (!d) throw fail(404, 'Document not found.');
  if (!['Verified', 'Rejected', 'Pending'].includes(b.status)) throw fail(422, 'Status must be Verified, Rejected or Pending.'); if (b.status === 'Rejected' && !str(b.note)) throw fail(422, 'A reason is required to reject a document.', { note: 'Required.' });
  await tx(async (t) => { await upd('agent_documents', docId, { status: b.status, note: str(b.note, 300), verified_by: b.status === 'Pending' ? null : u.id, verified_at: b.status === 'Pending' ? null : new Date() }, t); await audit(u, d.agent_id, 'application', d.application_id, 'document_' + b.status.toLowerCase(), { doc: d.doc_type }, t); });
  return one('SELECT id, doc_type, name, status, note FROM agent_documents WHERE id = :i', { i: docId });
};
S.appRequestInfo = async (id, b, u) => {
  writer(u, 'review'); const a = await appRow(id); if (!['Pending Verification', 'Under Review'].includes(a.status)) throw fail(409, `Cannot request information on a ${a.status} application.`); if (!str(b.remarks)) throw fail(422, 'Describe the information required.', { remarks: 'Required.' });
  await tx(async (t) => { await upd('agent_applications', id, { status: 'Additional Information Required', remarks: str(b.remarks, 1000), reviewed_at: new Date() }, t); await audit(u, null, 'application', id, 'info_requested', { remarks: b.remarks }, t); await notify('info_required', `Additional information required: ${a.application_id}`, b.remarks, null, null, t); });
  return S.appGet(id, u);
};
S.appReject = async (id, b, u) => {
  writer(u, 'reject'); const a = await appRow(id); if (['Approved', 'Rejected', 'Draft'].includes(a.status)) throw fail(409, `Cannot reject a ${a.status} application.`); if (!str(b.reason)) throw fail(422, 'A rejection reason is required.', { reason: 'Required.' });
  await tx(async (t) => { await upd('agent_applications', id, { status: 'Rejected', rejection_reason: str(b.reason, 500), remarks: str(b.remarks, 1000), reviewed_at: new Date() }, t); await audit(u, null, 'application', id, 'rejected', { reason: b.reason }, t); await notify('agent_rejected', `Agent application rejected: ${a.application_id}`, b.reason, null, null, t); });
  return S.appGet(id, u);
};
S.appApprove = async (id, b, u) => {
  writer(u, 'approve');
  const done = await tx(async (t) => {
    const a = await appRow(id, t); if (a.status === 'Approved' && a.agent_id) return { already: true };
    if (!['Pending Verification', 'Under Review'].includes(a.status)) throw fail(409, `Only applications under verification can be approved (current: ${a.status}).`);
    const p = js(a.payload, {}); validateApp(p, true); const rules = await S.rulesFor(a.country, p.services || []);
    const docs = await q('SELECT doc_type, status FROM agent_documents WHERE application_id = :i', { i: id }, t); const missing = rules.filter((r) => !docs.some((d) => d.doc_type === r && d.status === 'Verified'));
    if (missing.length) throw fail(422, 'Required documents are not verified: ' + missing.join(', '), { documents: missing });
    await dupCheck(p, a.id, t);
    let agent = await one('SELECT id, code FROM agents WHERE application_id = :a AND deleted_at IS NULL', { a: a.application_id }, t);
    if (!agent) {
      if (await one('SELECT id FROM agents WHERE LOWER(name) = :n', { n: String(p.company_name).toLowerCase() }, t)) throw fail(409, 'An agent with this company name already exists.');
      const cc = await one('SELECT iso2 FROM countries WHERE LOWER(name) = :n', { n: String(p.country).toLowerCase() }, t); const code = await nextRef('AGT', 'agents', 'code', t);
      const aid = await ins('agents', { code, name: p.company_name, country: p.country, status: 'Approved', verification_status: 'Approved', application_id: a.application_id, legal_name: p.legal_name, trade_name: p.trade_name, reg_no: p.reg_no, company_type: p.company_type, year_established: p.year_established, website: p.website, address: p.address, city: p.city, state: p.state, postal_code: p.postal_code, country_code: cc ? cc.iso2 : null, tax_id: p.tax_id, agent_type: p.agent_type, services: JSON.stringify(p.services || []), routes: 0, commission_pct: 0, rating: 0 }, t);
      await ins('agent_contacts', { agent_id: aid, name: p.contact_name, designation: p.contact_designation, department: 'Management', email: p.contact_email, phone: p.contact_phone, alt_phone: p.alt_phone, is_primary: true, is_emergency: false, status: 'Active' }, t);
      if (p.emergency_contact) await ins('agent_contacts', { agent_id: aid, name: 'Emergency contact', phone: p.emergency_contact, is_primary: false, is_emergency: true, status: 'Active', department: 'Emergency' }, t);
      await ex('UPDATE agent_documents SET agent_id = :a WHERE application_id = :i', { a: aid, i: id }, t); agent = { id: aid, code };
      await audit(u, aid, 'agent', aid, 'created_from_application', { application_id: a.application_id }, t);
    }
    await upd('agent_applications', id, { status: 'Approved', agent_id: agent.id, approved_at: new Date(), reviewed_at: new Date(), remarks: str(b.remarks, 1000) }, t);
    await audit(u, agent.id, 'application', id, 'approved', { agent_code: agent.code }, t); await notify('agent_approved', `Agent approved: ${p.company_name}`, `Agent ID ${agent.code}`, agent.id, null, t);
    return { already: false };
  });
  const full = await S.appGet(id, u); const ag = await one('SELECT code FROM agents WHERE id = :i', { i: full.agent_id }); return { ...full, agent_code: ag ? ag.code : null, already_approved: done.already };
};

/* ── directory + master record ───────────────────────────────── */
const agentRow = async (id, t) => { const a = await one('SELECT * FROM agents WHERE id = :i AND deleted_at IS NULL', { i: id }, t); if (!a) throw fail(404, 'Agent not found.'); return a; };
const normAgent = (a) => ({ ...a, services: js(a.services, []), branch_locations: js(a.branch_locations, []) });
const PC = (col) => `(SELECT ${col} FROM agent_contacts c WHERE c.agent_id = a.id AND c.is_primary = :t AND c.status = 'Active' LIMIT 1)`;
S.list = async (qs, u) => {
  need(u, 'view'); await S.expiryChecks(); const page = Math.max(1, parseInt(qs.page, 10) || 1); const per = Math.min(200, parseInt(qs.per, 10) || 10); const w = ['a.deleted_at IS NULL']; const rep = { t: true };
  if (qs.search) { w.push('(LOWER(a.name) LIKE :s OR LOWER(a.code) LIKE :s OR LOWER(a.city) LIKE :s OR LOWER(a.reg_no) LIKE :s)'); rep.s = `%${String(qs.search).toLowerCase()}%`; }
  for (const [k, c] of [['country', 'a.country'], ['city', 'a.city'], ['agent_type', 'a.agent_type'], ['verification_status', 'a.verification_status'], ['status', 'a.status']]) if (qs[k]) { w.push(`${c} = :${k}`); rep[k] = qs[k]; }
  if (qs.service) { w.push('a.services LIKE :svc'); rep.svc = `%${qs.service}%`; }
  const sorts = { name: 'a.name', code: 'a.code', country: 'a.country', status: 'a.status', id: 'a.id' }; const order = `${sorts[qs.sort] || 'a.id'} ${qs.dir === 'asc' ? 'ASC' : 'DESC'}`;
  const total = num((await one(`SELECT COUNT(*) c FROM agents a WHERE ${w.join(' AND ')}`, rep)).c);
  const rows = await q(`SELECT a.*, ${PC('name')} primary_contact, ${PC('email')} primary_email, ${PC('phone')} primary_phone,
    (SELECT COUNT(*) FROM agent_country_coverage x WHERE x.agent_id = a.id AND x.status = 'Active') countries_n, (SELECT COUNT(*) FROM agent_route_coverage x WHERE x.agent_id = a.id AND x.status = 'Active') routes_n,
    (SELECT COUNT(*) FROM agent_agreements x WHERE x.agent_id = a.id AND x.approval_status = 'Approved' AND x.start_date <= '${today()}' AND (x.end_date IS NULL OR x.end_date >= '${today()}')) agreements_active, (SELECT COUNT(*) FROM agent_agreements x WHERE x.agent_id = a.id) agreements_n
    FROM agents a WHERE ${w.join(' AND ')} ORDER BY ${order} LIMIT ${per} OFFSET ${(page - 1) * per}`, rep);
  const kpi = await one("SELECT COUNT(*) total, SUM(CASE WHEN status = 'Active' THEN 1 ELSE 0 END) active, COUNT(DISTINCT country) countries FROM agents WHERE deleted_at IS NULL");
  return { rows: rows.map((r) => ({ ...normAgent(r), agreement_status: r.agreements_active ? 'Active' : (r.agreements_n ? 'Expired / Draft' : 'None') })), total, page, per, pages: Math.max(1, Math.ceil(total / per)), kpis: { total: num(kpi.total), active: num(kpi.active), countries: num(kpi.countries), pending_applications: num((await one("SELECT COUNT(*) c FROM agent_applications WHERE status IN ('Pending Verification','Under Review','Additional Information Required')")).c) } };
};
S.csv = (rows) => rows.map((r) => r.map((c) => { c = c === null || c === undefined ? '' : String(c); if (/^[=+\-@]/.test(c)) c = "'" + c; return /[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c; }).join(',')).join('\n');
S.exportDirectory = async (qs, u) => { need(u, 'view'); const d = await S.list({ ...qs, per: 200, page: 1 }, u); return [['Agent ID', 'Company', 'Country', 'City', 'Type', 'Primary Contact', 'Email', 'Phone', 'Services', 'Countries', 'Routes', 'Verification', 'Status', 'Agreement'], ...d.rows.map((r) => [r.code, r.name, r.country, r.city, r.agent_type, r.primary_contact, r.primary_email, r.primary_phone, (r.services || []).join('; '), r.countries_n, r.routes_n, r.verification_status, r.status, r.agreement_status])]; };
S.overview = async (id, u) => {
  need(u, 'view'); const a = normAgent(await agentRow(id)); const n = async (sql) => num((await one(sql, { i: id })).c);
  return { agent: a, counts: { contacts: await n("SELECT COUNT(*) c FROM agent_contacts WHERE agent_id = :i AND status = 'Active'"), documents: await n('SELECT COUNT(*) c FROM agent_documents WHERE agent_id = :i'), countries: await n("SELECT COUNT(*) c FROM agent_country_coverage WHERE agent_id = :i AND status = 'Active'"), routes: await n("SELECT COUNT(*) c FROM agent_route_coverage WHERE agent_id = :i AND status = 'Active'"), agreements: await n('SELECT COUNT(*) c FROM agent_agreements WHERE agent_id = :i'), assignments: await n('SELECT COUNT(*) c FROM agent_assignments WHERE agent_id = :i'), commissions: await n('SELECT COUNT(*) c FROM agent_commissions WHERE agent_id = :i'), settlements: await n('SELECT COUNT(*) c FROM agent_settlements WHERE agent_id = :i') } };
};
S.statusChange = async (id, b, u) => {
  writer(u, 'edit'); const a = await agentRow(id); const to = b.status;
  if (!(STATUS_FLOW[a.status] || []).includes(to)) throw fail(409, `Cannot change status from ${a.status} to ${to || '(none)'}.`);
  if (['Suspended', 'Terminated', 'Temporarily Inactive'].includes(to) && !str(b.reason)) throw fail(422, 'A reason is required.', { reason: 'Required.' });
  if (to === 'Active' && a.verification_status !== 'Approved') throw fail(409, 'Only verified agents can be activated.');
  await tx(async (t) => { await upd('agents', id, { status: to, status_reason: str(b.reason, 300) }, t); await audit(u, id, 'agent', id, 'status_' + to.toLowerCase().replace(/ /g, '_'), { from: a.status, reason: b.reason }, t); }); return normAgent(await agentRow(id));
};
S.history = async (id, u) => { need(u, 'audit'); await agentRow(id); return q('SELECT * FROM agent_audit_logs WHERE agent_id = :i ORDER BY id DESC LIMIT 300', { i: id }); };

/* ── company profile, contacts, banking ──────────────────────── */
S.profileGet = async (id, u) => { need(u, 'view'); return normAgent(await agentRow(id)); };
const PROFILE_FIELDS = ['name', 'legal_name', 'trade_name', 'reg_no', 'company_type', 'year_established', 'website', 'address', 'city', 'state', 'postal_code', 'tax_id', 'description', 'agent_type', 'employees', 'operating_hours', 'languages', 'payment_terms', 'branch_id'];
S.profileUpdate = async (id, b, u) => {
  writer(u, 'profile'); const a = await agentRow(id); const set = {}; const errors = {};
  for (const k of PROFILE_FIELDS) if (b[k] !== undefined) set[k] = ['year_established', 'employees', 'branch_id'].includes(k) ? (b[k] === '' || b[k] === null ? null : Number(b[k])) : str(b[k], k === 'description' ? 2000 : 255);
  if (set.name === null) errors.name = 'Company name is required.'; if (set.agent_type && !S.AGENT_TYPES.includes(set.agent_type)) errors.agent_type = 'Invalid agent type.';
  if (set.website && !/^(https?:\/\/)?[\w.-]+\.[a-z]{2,}(\/.*)?$/i.test(set.website)) errors.website = 'Enter a valid website.';
  if (set.branch_id && !(await one('SELECT id FROM branches WHERE id = :i', { i: set.branch_id }).catch(() => null))) errors.branch_id = 'Invalid branch.';
  if (b.branch_locations !== undefined) set.branch_locations = JSON.stringify((Array.isArray(b.branch_locations) ? b.branch_locations : String(b.branch_locations || '').split('\n')).map((x) => String(x).trim()).filter(Boolean));
  if (Object.keys(errors).length) throw fail(422, 'Please correct the highlighted fields.', errors);
  if (set.name && set.name !== a.name && (await one('SELECT id FROM agents WHERE LOWER(name) = :n AND id <> :i', { n: set.name.toLowerCase(), i: id }))) throw fail(409, 'Another agent already uses this company name.', { name: 'Duplicate.' });
  const diff = {}; for (const k of Object.keys(set)) if (String(a[k] ?? '') !== String(set[k] ?? '')) diff[k] = { from: a[k] ?? null, to: set[k] ?? null };
  if (!Object.keys(diff).length) return normAgent(a);
  await tx(async (t) => { await upd('agents', id, set, t); await audit(u, id, 'profile', id, 'profile_updated', diff, t); }); return normAgent(await agentRow(id));
};
S.logoUpload = async (id, f, u) => {
  writer(u, 'profile'); await agentRow(id); if (!f || !/^image\/(png|jpe?g)$/.test(f.mimetype || '') || f.size > 2 * 1024 * 1024) throw fail(422, 'Logo must be a PNG/JPG up to 2 MB.');
  await upd('agents', id, { logo_path: saveFile(f) }); await audit(u, id, 'profile', id, 'logo_uploaded'); return normAgent(await agentRow(id));
};
S.logoFile = async (id, u) => { need(u, 'view'); const a = await agentRow(id); if (!a.logo_path) throw fail(404, 'No logo.'); return path.join(__dirname, '../../storage/agent-docs', a.logo_path); };
S.services = async (id, u) => { need(u, 'view'); return js((await agentRow(id)).services, []); };
S.servicesSave = async (id, b, u) => {
  writer(u, 'profile'); await agentRow(id); const list = Array.isArray(b.services) ? b.services : []; if (list.some((s) => !S.SERVICES.includes(s))) throw fail(422, 'Invalid service selection.', { services: 'Invalid service.' });
  await upd('agents', id, { services: JSON.stringify([...new Set(list)]) }); await audit(u, id, 'services', id, 'services_updated', { services: list }); return list;
};
const contactVal = (b) => {
  const errors = {}; if (!str(b.name)) errors.name = 'Name is required.'; if (b.email && !emailOk(b.email)) errors.email = 'Enter a valid email.'; if (!str(b.email) && !str(b.phone)) errors.phone = 'Provide an email or phone.';
  if (Object.keys(errors).length) throw fail(422, 'Please correct the highlighted fields.', errors);
};
S.contacts = async (id, u) => { need(u, 'view'); await agentRow(id); return q("SELECT * FROM agent_contacts WHERE agent_id = :i AND status = 'Active' ORDER BY is_primary DESC, id", { i: id }); };
S.contactSave = async (id, b, u, cid) => {
  writer(u, 'profile'); await agentRow(id); contactVal(b); const bool = (v) => v === true || v === 'true' || v === 1 || v === '1' || v === 'on';
  const row = { name: str(b.name, 120), designation: str(b.designation, 80), department: str(b.department, 80), email: str(b.email, 160), phone: str(b.phone, 40), alt_phone: str(b.alt_phone, 40), is_primary: bool(b.is_primary), is_emergency: bool(b.is_emergency) };
  return tx(async (t) => {
    if (cid && !(await one("SELECT id FROM agent_contacts WHERE id = :c AND agent_id = :a AND status = 'Active'", { c: cid, a: id }, t))) throw fail(404, 'Contact not found.');
    if (row.is_primary) await ex('UPDATE agent_contacts SET is_primary = :f WHERE agent_id = :a', { f: false, a: id }, t);
    let nid = cid; if (cid) await upd('agent_contacts', cid, row, t); else nid = await ins('agent_contacts', { agent_id: id, ...row, status: 'Active' }, t);
    if (!(await one("SELECT id FROM agent_contacts WHERE agent_id = :a AND is_primary = :p AND status = 'Active'", { a: id, p: true }, t))) await upd('agent_contacts', nid, { is_primary: true }, t);
    await audit(u, id, 'contact', nid, cid ? 'contact_updated' : 'contact_added', { name: row.name }, t); return one('SELECT * FROM agent_contacts WHERE id = :i', { i: nid }, t);
  });
};
S.contactDelete = async (id, cid, u) => {
  writer(u, 'profile'); const c = await one("SELECT * FROM agent_contacts WHERE id = :c AND agent_id = :a AND status = 'Active'", { c: cid, a: id }); if (!c) throw fail(404, 'Contact not found.');
  const left = num((await one("SELECT COUNT(*) c FROM agent_contacts WHERE agent_id = :a AND status = 'Active'", { a: id })).c); if (left <= 1) throw fail(409, 'An agent must keep at least one contact person.');
  await tx(async (t) => { await upd('agent_contacts', cid, { status: 'Removed', is_primary: false }, t); if (c.is_primary) { const n = await one("SELECT id FROM agent_contacts WHERE agent_id = :a AND status = 'Active' ORDER BY id LIMIT 1", { a: id }, t); if (n) await upd('agent_contacts', n.id, { is_primary: true }, t); } await audit(u, id, 'contact', cid, 'contact_removed', { name: c.name }, t); });
  return { removed: true };
};
/* banking: encrypted at rest, masked without bank_view, changes need a second authorised user */
const key = () => crypto.createHash('sha256').update(String(process.env.BANK_KEY || process.env.APP_KEY || process.env.SESSION_SECRET || 'ashia-dev-bank-key')).digest();
const enc = (v) => { const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', key(), iv); const e = Buffer.concat([c.update(String(v), 'utf8'), c.final()]); return [iv, c.getAuthTag(), e].map((x) => x.toString('base64')).join('.'); };
const dec = (s) => { try { const [iv, tag, e] = s.split('.').map((x) => Buffer.from(x, 'base64')); const d = crypto.createDecipheriv('aes-256-gcm', key(), iv); d.setAuthTag(tag); return Buffer.concat([d.update(e), d.final()]).toString('utf8'); } catch (e) { return ''; } };
const mask = (n) => '•••• ' + String(n).slice(-4);
const bankOut = (b, u) => {
  if (!b) return null; const full = S.can(u, 'bank_view'); const acct = dec(b.account_enc); const iban = b.iban_enc ? dec(b.iban_enc) : null; const pend = js(b.pending_change);
  return { id: b.id, bank_name: b.bank_name, holder: b.holder, account_number: full ? acct : mask(acct), iban: iban ? (full ? iban : mask(iban)) : null, country: b.country, currency: b.currency, swift: full ? b.swift : (b.swift ? b.swift.slice(0, 4) + '••••' : null), address: b.address, status: b.status, pending: pend ? { bank_name: pend.bank_name, requested_by: b.requested_by, currency: pend.currency } : null, masked: !full, updated_at: b.updated_at };
};
S.bankGet = async (id, u) => { need(u, 'view'); await agentRow(id); return bankOut(await one('SELECT * FROM agent_bank_accounts WHERE agent_id = :i ORDER BY id DESC LIMIT 1', { i: id }), u); };
S.bankSave = async (id, b, u) => {
  writer(u, 'bank_edit'); await agentRow(id); const errors = {};
  for (const k of ['bank_name', 'holder', 'account_number', 'currency']) if (!str(b[k])) errors[k] = 'Required.';
  if (b.currency && !S.CURRENCIES.includes(b.currency)) errors.currency = 'Unsupported currency.'; if (b.account_number && !/^[A-Za-z0-9\- ]{5,40}$/.test(b.account_number)) errors.account_number = 'Invalid account number.'; if (b.swift && !/^[A-Za-z]{6}[A-Za-z0-9]{2}([A-Za-z0-9]{3})?$/.test(b.swift)) errors.swift = 'Invalid SWIFT/BIC.';
  if (Object.keys(errors).length) throw fail(422, 'Please correct the highlighted fields.', errors);
  const data = { bank_name: str(b.bank_name, 160), holder: str(b.holder, 160), account_enc: enc(String(b.account_number).trim()), account_last4: String(b.account_number).trim().slice(-4), country: str(b.country, 80), currency: b.currency, swift: str(b.swift, 20) && b.swift.toUpperCase(), iban_enc: b.iban ? enc(b.iban) : null, address: str(b.address) };
  return tx(async (t) => {
    const cur = await one("SELECT * FROM agent_bank_accounts WHERE agent_id = :i AND status IN ('Active','Pending Authorization') ORDER BY id DESC LIMIT 1", { i: id }, t);
    if (!cur) { const bid = await ins('agent_bank_accounts', { agent_id: id, ...data, status: 'Active', requested_by: u.id, authorized_by: u.id }, t); await audit(u, id, 'bank', bid, 'bank_created', { bank: data.bank_name }, t); return bankOut(await one('SELECT * FROM agent_bank_accounts WHERE id = :i', { i: bid }, t), u); }
    await upd('agent_bank_accounts', cur.id, { pending_change: JSON.stringify(data), requested_by: u.id, status: 'Pending Authorization' }, t); await audit(u, id, 'bank', cur.id, 'bank_change_requested', { bank: data.bank_name }, t);
    await notify('bank_change', 'Bank change awaiting authorisation', `Agent ${id}`, id, null, t); return bankOut(await one('SELECT * FROM agent_bank_accounts WHERE id = :i', { i: cur.id }, t), u);
  });
};
S.bankAuthorize = async (id, b, u) => {
  writer(u, 'bank_authorize'); const cur = await one("SELECT * FROM agent_bank_accounts WHERE agent_id = :i AND status = 'Pending Authorization'", { i: id }); if (!cur) throw fail(404, 'No pending bank change.');
  if (Number(cur.requested_by) === Number(u.id)) throw fail(403, 'A different authorised user must approve this change.');
  await tx(async (t) => {
    if (b.reject) await upd('agent_bank_accounts', cur.id, { pending_change: null, status: 'Active' }, t);
    else await upd('agent_bank_accounts', cur.id, { ...js(cur.pending_change, {}), pending_change: null, status: 'Active', authorized_by: u.id }, t);
    await audit(u, id, 'bank', cur.id, b.reject ? 'bank_change_rejected' : 'bank_change_authorized', null, t);
  }); return bankOut(await one('SELECT * FROM agent_bank_accounts WHERE id = :i', { i: cur.id }), u);
};
S.documents = async (id, u) => { need(u, 'view'); await agentRow(id); return q('SELECT id, application_id, doc_type, name, mime, size, status, note, verified_at, created_at FROM agent_documents WHERE agent_id = :i ORDER BY id DESC', { i: id }); };
S.agentDocUpload = async (id, f, b, u) => {
  writer(u, 'docs'); const a = await agentRow(id); const app = await one('SELECT id FROM agent_applications WHERE agent_id = :i ORDER BY id LIMIT 1', { i: id }); await docCheck(f, b);
  await ins('agent_documents', { application_id: app ? app.id : null, agent_id: a.id, doc_type: b.doc_type, name: String(f.originalname).slice(0, 255), path: saveFile(f), mime: f.mimetype, size: f.size, uploaded_by: u.id }); await audit(u, id, 'document', null, 'document_uploaded', { doc_type: b.doc_type }); return S.documents(id, u);
};

/* ── country / route coverage ────────────────────────────────── */
const activeCov = (alias = 'c') => `${alias}.status = 'Active' AND ${alias}.start_date <= '${today()}' AND (${alias}.end_date IS NULL OR ${alias}.end_date >= '${today()}')`;
S.countries = async (id, u) => { need(u, 'view'); await agentRow(id); return q(`SELECT c.*, CASE WHEN ${activeCov('c')} THEN 1 ELSE 0 END effective FROM agent_country_coverage c WHERE agent_id = :i AND status <> 'Removed' ORDER BY id DESC`, { i: id }); };
const covVal = async (b, t) => {
  const errors = {}; const c = b.country_id ? await one('SELECT id, name, iso2, trade_region FROM countries WHERE id = :i', { i: Number(b.country_id) || 0 }, t) : null; if (!c) errors.country_id = 'Select a valid country.';
  if (!isDate(b.start_date)) errors.start_date = 'Valid start date required.'; if (b.end_date && !isDate(b.end_date)) errors.end_date = 'Invalid end date.'; if (isDate(b.start_date) && isDate(b.end_date) && b.end_date < b.start_date) errors.end_date = 'End date must be after the start date.';
  if (b.status && !['Active', 'Inactive'].includes(b.status)) errors.status = 'Invalid status.'; if (Object.keys(errors).length) throw fail(422, 'Please correct the highlighted fields.', errors); return c;
};
S.countrySave = async (id, b, u, cid) => {
  writer(u, 'coverage'); await agentRow(id);
  return tx(async (t) => {
    const c = await covVal(b, t); const dup = await one("SELECT id FROM agent_country_coverage WHERE agent_id = :a AND country_id = :c AND status = 'Active' AND id <> :x", { a: id, c: c.id, x: cid || 0 }, t);
    if (dup && (b.status || 'Active') === 'Active') throw fail(409, `${c.name} is already covered by this agent.`, { country_id: 'Already covered.' });
    const row = { country_id: c.id, country: c.name, country_code: c.iso2, region: c.trade_region, cities: str(b.cities, 500), start_date: b.start_date, end_date: b.end_date || null, status: b.status || 'Active' };
    let rid = cid; if (cid) { if (!(await one("SELECT id FROM agent_country_coverage WHERE id = :c AND agent_id = :a AND status <> 'Removed'", { c: cid, a: id }, t))) throw fail(404, 'Coverage not found.'); await upd('agent_country_coverage', cid, row, t); } else rid = await ins('agent_country_coverage', { agent_id: id, ...row }, t);
    await audit(u, id, 'country_coverage', rid, cid ? 'country_updated' : 'country_added', row, t); return one('SELECT * FROM agent_country_coverage WHERE id = :i', { i: rid }, t);
  });
};
S.countryDelete = async (id, cid, u) => { writer(u, 'coverage'); const c = await one("SELECT * FROM agent_country_coverage WHERE id = :c AND agent_id = :a AND status <> 'Removed'", { c: cid, a: id }); if (!c) throw fail(404, 'Coverage not found.'); await tx(async (t) => { await upd('agent_country_coverage', cid, { status: 'Removed' }, t); await audit(u, id, 'country_coverage', cid, 'country_removed', { country: c.country }, t); }); return { removed: true }; };
const routeSel = 'SELECT r.*, oc.name origin_country, dc.name destination_country FROM agent_route_coverage r JOIN countries oc ON oc.id = r.origin_country_id JOIN countries dc ON dc.id = r.destination_country_id';
const routeOut = (r) => ({ ...r, services: String(r.services || '').split('|').filter(Boolean) });
const syncRoutes = (id, t) => ex("UPDATE agents SET routes = (SELECT COUNT(*) FROM agent_route_coverage WHERE agent_id = :a AND status = 'Active') WHERE id = :a", { a: id }, t);
S.routes = async (id, qs, u) => {
  need(u, 'view'); await agentRow(id); const w = ['r.agent_id = :i', "r.status <> 'Removed'"]; const rep = { i: id };
  if (qs.country) { w.push('(oc.name = :c OR dc.name = :c)'); rep.c = qs.country; } if (qs.mode) { w.push('r.mode = :m'); rep.m = qs.mode; } if (qs.status) { w.push('r.status = :s'); rep.s = qs.status; }
  if (qs.search) { w.push('(LOWER(r.origin_city) LIKE :q OR LOWER(r.destination_city) LIKE :q OR LOWER(oc.name) LIKE :q OR LOWER(dc.name) LIKE :q OR LOWER(r.origin_location) LIKE :q OR LOWER(r.destination_location) LIKE :q)'); rep.q = `%${String(qs.search).toLowerCase()}%`; }
  return (await q(`${routeSel} WHERE ${w.join(' AND ')} ORDER BY r.id DESC`, rep)).map(routeOut);
};
const locOk = async (country, mode, loc, t) => {
  if (!loc) return true; const l = String(loc).toLowerCase();
  if (mode === 'Air Freight') return !!(await one('SELECT id FROM airports WHERE country_id = :c AND (LOWER(name) = :l OR LOWER(iata_code) = :l)', { c: country, l }, t));
  if (mode === 'Sea Freight') return !!(await one('SELECT id FROM sea_ports WHERE country_id = :c AND (LOWER(name) = :l OR LOWER(port_code) = :l)', { c: country, l }, t));
  return true;
};
S.routeSave = async (id, b, u, rid) => {
  writer(u, 'coverage'); const a = await agentRow(id); const errors = {};
  return tx(async (t) => {
    const oc = await one('SELECT id, name FROM countries WHERE id = :i', { i: Number(b.origin_country_id) || 0 }, t); const dc = await one('SELECT id, name FROM countries WHERE id = :i', { i: Number(b.destination_country_id) || 0 }, t);
    if (!oc) errors.origin_country_id = 'Select a valid origin country.'; if (!dc) errors.destination_country_id = 'Select a valid destination country.'; if (oc && dc && oc.id === dc.id) errors.destination_country_id = 'Origin and destination must differ.';
    if (!S.MODES.includes(b.mode)) errors.mode = 'Select a transport mode.'; const sv = Array.isArray(b.services) ? b.services : String(b.services || '').split('|').filter(Boolean);
    if (!sv.length || sv.some((s) => !S.ROUTE_SERVICES.includes(s))) errors.services = 'Select at least one valid service.';
    if (b.transit_days !== undefined && b.transit_days !== null && String(b.transit_days).trim() !== '' && (!Number.isInteger(Number(b.transit_days)) || Number(b.transit_days) < 1)) errors.transit_days = 'Must be a positive whole number.'; if (b.status && !['Active', 'Inactive'].includes(b.status)) errors.status = 'Invalid status.';
    if (!Object.keys(errors).length) {
      const caps = js(a.services, []); if (!S.MODE_CAPABILITY[b.mode].some((c) => caps.includes(c))) errors.mode = `This agent does not offer a service that supports ${b.mode}. Enable it under Supported Services first.`;
      if (!(await locOk(oc.id, b.mode, str(b.origin_location), t))) errors.origin_location = 'Unknown port/airport for the origin country.'; if (!(await locOk(dc.id, b.mode, str(b.destination_location), t))) errors.destination_location = 'Unknown port/airport for the destination country.';
    }
    if (Object.keys(errors).length) throw fail(422, 'Please correct the highlighted fields.', errors);
    const row = { origin_country_id: oc.id, origin_city: str(b.origin_city, 100), origin_location: str(b.origin_location, 120), destination_country_id: dc.id, destination_city: str(b.destination_city, 100), destination_location: str(b.destination_location, 120), mode: b.mode, services: sv.join('|'), transit_days: b.transit_days ? Number(b.transit_days) : null, status: b.status || 'Active' };
    const dup = await one("SELECT id FROM agent_route_coverage WHERE agent_id = :a AND origin_country_id = :o AND destination_country_id = :d AND mode = :m AND COALESCE(origin_location,'') = :ol AND COALESCE(destination_location,'') = :dl AND status <> 'Removed' AND id <> :x", { a: id, o: oc.id, d: dc.id, m: b.mode, ol: row.origin_location || '', dl: row.destination_location || '', x: rid || 0 }, t);
    if (dup) throw fail(409, 'This route already exists for the agent.');
    let nid = rid; if (rid) { if (!(await one("SELECT id FROM agent_route_coverage WHERE id = :r AND agent_id = :a AND status <> 'Removed'", { r: rid, a: id }, t))) throw fail(404, 'Route not found.'); await upd('agent_route_coverage', rid, row, t); } else nid = await ins('agent_route_coverage', { agent_id: id, ...row }, t);
    await syncRoutes(id, t); await audit(u, id, 'route_coverage', nid, rid ? 'route_updated' : 'route_added', row, t); return routeOut(await one(`${routeSel} WHERE r.id = :i`, { i: nid }, t));
  });
};
S.routeStatus = async (id, rid, status, u) => {
  writer(u, 'coverage'); const r = await one("SELECT * FROM agent_route_coverage WHERE id = :r AND agent_id = :a AND status <> 'Removed'", { r: rid, a: id }); if (!r) throw fail(404, 'Route not found.');
  await tx(async (t) => { await upd('agent_route_coverage', rid, { status }, t); await syncRoutes(id, t); await audit(u, id, 'route_coverage', rid, status === 'Active' ? 'route_activated' : 'route_deactivated', null, t); if (status === 'Inactive') await notify('route_deactivated', `Route #${rid} deactivated`, `Agent ${id}`, id, null, t); });
  return routeOut(await one(`${routeSel} WHERE r.id = :i`, { i: rid }));
};
S.routeDelete = async (id, rid, u) => { writer(u, 'coverage'); const r = await one("SELECT id FROM agent_route_coverage WHERE id = :r AND agent_id = :a AND status <> 'Removed'", { r: rid, a: id }); if (!r) throw fail(404, 'Route not found.'); await tx(async (t) => { await upd('agent_route_coverage', rid, { status: 'Removed' }, t); await syncRoutes(id, t); await audit(u, id, 'route_coverage', rid, 'route_removed', null, t); }); return { removed: true }; };
S.coverageHistory = async (id, u) => { need(u, 'view'); await agentRow(id); return q("SELECT * FROM agent_audit_logs WHERE agent_id = :i AND entity IN ('country_coverage','route_coverage','services') ORDER BY id DESC LIMIT 200", { i: id }); };
S.coverageMap = async (id, u) => {
  need(u, 'view'); const rep = id ? { i: id } : {}; const w = id ? 'AND c.agent_id = :i' : '';
  const routes = await q(`SELECT r.*, oc.name origin_country, dc.name destination_country, a.code agent_code, a.name agent_name
    FROM agent_route_coverage r JOIN countries oc ON oc.id = r.origin_country_id JOIN countries dc ON dc.id = r.destination_country_id JOIN agents a ON a.id = r.agent_id
    WHERE r.status = 'Active' AND a.deleted_at IS NULL ${id ? 'AND r.agent_id = :i' : ''} ORDER BY oc.name`, rep);
  return { countries: await q(`SELECT c.country, c.country_code, COUNT(DISTINCT c.agent_id) agents FROM agent_country_coverage c WHERE ${activeCov('c')} ${w} GROUP BY c.country, c.country_code ORDER BY c.country`, rep), routes: routes.map(routeOut) };
};

/* ── agreements (commercial + commission; versioned, approved ones immutable) ── */
const agrOut = (a) => ({ ...a, type_label: S.COMMISSION_TYPES[a.commission_type] || a.commission_type, effective: a.approval_status === 'Approved' && ymd(a.start_date) <= today() && (!a.end_date || ymd(a.end_date) >= today()) });
S.agreements = async (id, u) => { need(u, 'view'); await agentRow(id); return (await q('SELECT * FROM agent_agreements WHERE agent_id = :i ORDER BY id DESC', { i: id })).map(agrOut); };
S.agreementsAll = async (qs, u) => { need(u, 'view'); const w = ['1=1']; const rep = {}; if (qs.agent_id) { w.push('g.agent_id = :a'); rep.a = Number(qs.agent_id); } if (qs.status) { w.push('g.approval_status = :s'); rep.s = qs.status; } return (await q(`SELECT g.*, a.code agent_code, a.name agent_name FROM agent_agreements g JOIN agents a ON a.id = g.agent_id WHERE ${w.join(' AND ')} ORDER BY g.id DESC LIMIT 200`, rep)).map(agrOut); };
const agrVal = async (id, b) => {
  const errors = {}; if (!S.COMMISSION_TYPES[b.commission_type]) errors.commission_type = 'Select a commission type.'; if (!S.CURRENCIES.includes(b.currency)) errors.currency = 'Select a currency.';
  const rate = num(b.rate); const fixed = num(b.fixed_amount); const t = b.commission_type;
  if (rate < 0 || fixed < 0) errors.rate = 'Amounts cannot be negative.'; if (t === 'percentage' && (rate <= 0 || rate > 100)) errors.rate = 'Rate must be between 0 and 100.';
  if (['per_container', 'per_kg'].includes(t) && rate <= 0) errors.rate = 'Rate per unit is required.'; if (['fixed', 'per_booking', 'service'].includes(t) && fixed <= 0) errors.fixed_amount = 'Fixed amount is required.'; if (t === 'service' && !str(b.service)) errors.service = 'Applicable service is required.';
  if (t === 'negotiated' && fixed <= 0) errors.fixed_amount = 'Provide a ceiling amount for negotiated commission.';
  if (!isDate(b.start_date)) errors.start_date = 'Valid start date required.'; if (b.end_date && (!isDate(b.end_date) || b.end_date < b.start_date)) errors.end_date = 'End date must be after the start date.';
  if (num(b.withholding_pct) < 0 || num(b.withholding_pct) > 100) errors.withholding_pct = 'Must be 0-100.';
  if (b.service && !S.ROUTE_SERVICES.includes(b.service)) errors.service = 'Unknown service.';
  if (b.route_id && !(await one("SELECT id FROM agent_route_coverage WHERE id = :r AND agent_id = :a AND status <> 'Removed'", { r: Number(b.route_id) || 0, a: id }))) errors.route_id = 'Route does not belong to this agent.';
  if (Object.keys(errors).length) throw fail(422, 'Please correct the highlighted fields.', errors);
  return { commission_type: t, rate, fixed_amount: fixed, withholding_pct: num(b.withholding_pct), currency: b.currency, service: str(b.service, 40), route_id: b.route_id ? Number(b.route_id) : null, start_date: b.start_date, end_date: b.end_date || null, payment_terms: str(b.payment_terms, 120) };
};
S.agreementCreate = async (id, b, u) => {
  writer(u, 'commission_agreements'); await agentRow(id); const row = await agrVal(id, b);
  return tx(async (t) => { const ref = await nextRef('AGR', 'agent_agreements', 'ref', t); const gid = await ins('agent_agreements', { ref, agent_id: id, ...row, approval_status: 'Draft', supersedes_id: b.supersedes_id ? Number(b.supersedes_id) : null, created_by: u.id }, t); await audit(u, id, 'agreement', gid, 'agreement_created', { ref }, t); return agrOut(await one('SELECT * FROM agent_agreements WHERE id = :i', { i: gid }, t)); });
};
S.agreementUpdate = async (gid, b, u) => {
  writer(u, 'commission_agreements'); const g = await one('SELECT * FROM agent_agreements WHERE id = :i', { i: gid }); if (!g) throw fail(404, 'Agreement not found.');
  if (g.approval_status !== 'Draft') throw fail(409, 'Approved agreements are preserved and cannot be edited. Create a new version instead.'); const row = await agrVal(g.agent_id, b);
  await tx(async (t) => { await upd('agent_agreements', gid, row, t); await audit(u, g.agent_id, 'agreement', gid, 'agreement_updated', row, t); }); return agrOut(await one('SELECT * FROM agent_agreements WHERE id = :i', { i: gid }));
};
S.agreementApprove = async (gid, b, u) => {
  writer(u, 'commission_approve'); const g = await one('SELECT * FROM agent_agreements WHERE id = :i', { i: gid }); if (!g) throw fail(404, 'Agreement not found.'); if (g.approval_status === 'Approved') return agrOut(g);
  if (g.approval_status !== 'Draft') throw fail(409, `Agreement is ${g.approval_status}.`);
  if (b.reject) { await tx(async (t) => { await upd('agent_agreements', gid, { approval_status: 'Rejected' }, t); await audit(u, g.agent_id, 'agreement', gid, 'agreement_rejected', null, t); }); return agrOut(await one('SELECT * FROM agent_agreements WHERE id = :i', { i: gid })); }
  await tx(async (t) => { await upd('agent_agreements', gid, { approval_status: 'Approved', approved_by: u.id }, t); await ex('UPDATE agents SET commission_pct = :p, contract_ends = :e WHERE id = :a', { p: g.commission_type === 'percentage' ? Math.min(99.9, num(g.rate)) : 0, e: g.end_date || null, a: g.agent_id }, t); await audit(u, g.agent_id, 'agreement', gid, 'agreement_approved', { ref: g.ref }, t); });
  return agrOut(await one('SELECT * FROM agent_agreements WHERE id = :i', { i: gid }));
};
const findAgreement = (agentId, date, service, routeId, t) => one(`SELECT * FROM agent_agreements WHERE agent_id = :a AND approval_status = 'Approved' AND start_date <= :d AND (end_date IS NULL OR end_date >= :d)
  AND (route_id IS NULL OR route_id = :r) AND (service IS NULL OR service = :s) ORDER BY (CASE WHEN route_id IS NOT NULL THEN 2 ELSE 0 END) + (CASE WHEN service IS NOT NULL THEN 1 ELSE 0 END) DESC, start_date DESC, id DESC LIMIT 1`, { a: agentId, d: date, r: routeId || 0, s: service || '' }, t);

/* ── eligibility + assignment ────────────────────────────────── */
S.eligible = (qs, u) => { need(u, 'view'); return S.eligibleFor(qs); };
/** Permission-free core, used by International Freight / Import & Export, which enforce their own access rules. */
S.eligibleFor = async (qs) => {
  const oc = Number(qs.origin_country_id) || 0; const dc = Number(qs.destination_country_id) || 0; if (!oc || !dc) throw fail(422, 'origin_country_id and destination_country_id are required.');
  if (qs.mode && !S.MODES.includes(qs.mode)) throw fail(422, 'Invalid transport mode.'); if (qs.service && !S.ROUTE_SERVICES.includes(qs.service)) throw fail(422, 'Invalid service.');
  const w = ['a.deleted_at IS NULL', "a.status = 'Active'", "a.verification_status = 'Approved'", "r.status = 'Active'", 'r.origin_country_id = :oc', 'r.destination_country_id = :dc',
    `EXISTS (SELECT 1 FROM agent_country_coverage c WHERE c.agent_id = a.id AND c.country_id IN (${oc}, ${dc}) AND ${activeCov('c')})`]; const rep = { oc, dc };
  if (qs.mode) { w.push('r.mode = :m'); rep.m = qs.mode; } if (qs.service) { w.push('r.services LIKE :sv'); rep.sv = `%${qs.service}%`; }
  if (qs.origin_location) { w.push('(r.origin_location IS NULL OR LOWER(r.origin_location) = :ol)'); rep.ol = String(qs.origin_location).toLowerCase(); } if (qs.destination_location) { w.push('(r.destination_location IS NULL OR LOWER(r.destination_location) = :dl)'); rep.dl = String(qs.destination_location).toLowerCase(); }
  const rows = await q(`SELECT a.id agent_id, a.code, a.name, a.country, a.rating, r.id route_id, r.mode, r.services, r.origin_location, r.destination_location, r.transit_days FROM agents a JOIN agent_route_coverage r ON r.agent_id = a.id WHERE ${w.join(' AND ')} ORDER BY a.name`, rep);
  const out = []; for (const r of rows) { const g = await findAgreement(r.agent_id, today(), qs.service, r.route_id); out.push({ ...routeOut(r), agreement_id: g ? g.id : null, agreement_ref: g ? g.ref : null }); } return out;
};
S.assign = async (b, u) => {
  writer(u, 'assign'); const errors = {}; const sid = Number(b.shipment_id) || 0; const aid = Number(b.agent_id) || 0;
  return tx(async (t) => {
    const sh = sid ? await one('SELECT id, number, status, booking_id FROM shipments WHERE id = :i AND deleted_at IS NULL', { i: sid }, t) : null; if (!sh) errors.shipment_id = 'Invalid shipment.';
    const ag = aid ? await one('SELECT * FROM agents WHERE id = :i AND deleted_at IS NULL', { i: aid }, t) : null; if (!ag) errors.agent_id = 'Invalid agent.';
    if (Object.keys(errors).length) throw fail(422, 'Invalid assignment.', errors);
    if (['Cancelled', 'Delivered'].includes(sh.status)) throw fail(409, `Shipment is ${sh.status}; new agent assignments are not allowed.`);
    if (ag.status !== 'Active' || ag.verification_status !== 'Approved') throw fail(409, `Agent ${ag.code} is ${ag.status} and cannot receive new assignments.`);
    const elig = await S.eligible({ origin_country_id: b.origin_country_id, destination_country_id: b.destination_country_id, mode: b.mode, service: b.service }, u);
    const m = elig.find((e) => e.agent_id === ag.id && (!b.route_id || e.route_id === Number(b.route_id))); if (!m) throw fail(409, 'Agent has no active route/coverage/service matching this operation (inactive or expired coverage is rejected).');
    if (await one("SELECT id FROM agent_assignments WHERE shipment_id = :s AND agent_id = :a AND service = :v AND status = 'Active'", { s: sid, a: aid, v: b.service }, t)) throw fail(409, 'This agent is already assigned to the shipment for this service.');
    const g = await findAgreement(aid, today(), b.service, m.route_id, t);
    const id = await ins('agent_assignments', { agent_id: aid, shipment_id: sid, booking_id: sh.booking_id || null, freight_ref: str(b.freight_ref, 40), mode: b.mode, service: b.service, origin_country_id: Number(b.origin_country_id), destination_country_id: Number(b.destination_country_id), route_id: m.route_id, agreement_id: g ? g.id : null, assigned_by: u.id }, t);
    await ex('UPDATE shipments SET agent_id = :a, updated_at = :n WHERE id = :s', { a: aid, n: new Date(), s: sid }, t);
    if (sh.booking_id) await ex('UPDATE bookings SET agent_id = :a, agent_agreement_id = :g, updated_at = :n WHERE id = :b', { a: aid, g: g ? g.id : null, n: new Date(), b: sh.booking_id }, t);
    await audit(u, aid, 'assignment', id, 'shipment_assigned', { shipment: sh.number, service: b.service, agreement: g ? g.ref : null }, t); await notify('shipment_assigned', `Shipment ${sh.number} assigned to ${ag.name}`, b.service, aid, null, t);
    return { ...(await one('SELECT * FROM agent_assignments WHERE id = :i', { i: id }, t)), agreement_ref: g ? g.ref : null, warning: g ? undefined : 'No approved commission agreement applies; commission cannot be calculated until one exists.' };
  });
};
S.assignmentStatus = async (aid, b, u) => {
  writer(u, 'assign'); const a = await one('SELECT * FROM agent_assignments WHERE id = :i', { i: aid }); if (!a) throw fail(404, 'Assignment not found.');
  if (b.cancel) await tx(async (t) => { await upd('agent_assignments', aid, { status: 'Cancelled' }, t); await audit(u, a.agent_id, 'assignment', aid, 'assignment_cancelled', null, t); });
  else { if (!S.HANDLING.includes(b.handling_status)) throw fail(422, 'Invalid handling status.'); await tx(async (t) => { await upd('agent_assignments', aid, { handling_status: b.handling_status }, t); await audit(u, a.agent_id, 'assignment', aid, 'handling_' + b.handling_status.toLowerCase().replace(/ /g, '_'), null, t); }); }
  return one('SELECT * FROM agent_assignments WHERE id = :i', { i: aid });
};
S.assignments = async (id, qs, u) => {
  need(u, 'view'); if (id) await agentRow(id); const w = [id ? 'x.agent_id = :a' : '1=1']; const rep = { a: id }; if (qs && qs.shipment_id) { w.push('x.shipment_id = :s'); rep.s = Number(qs.shipment_id); }
  return q(`SELECT x.*, s.number shipment_number, s.status shipment_status, s.origin, s.destination, g.ref agreement_ref, a.code agent_code, a.name agent_name FROM agent_assignments x JOIN shipments s ON s.id = x.shipment_id JOIN agents a ON a.id = x.agent_id LEFT JOIN agent_agreements g ON g.id = x.agreement_id WHERE ${w.join(' AND ')} ORDER BY x.id DESC LIMIT 200`, rep);
};

/* ── FX rates (maintained by finance; commission calculation never guesses a rate) ── */
S.fxList = async (u) => { need(u, 'view'); return q('SELECT * FROM agent_fx_rates ORDER BY effective_date DESC, id DESC LIMIT 200'); };
S.fxSave = async (b, u) => {
  writer(u, 'commission_approve'); const errors = {}; if (!S.CURRENCIES.includes(b.from_currency)) errors.from_currency = 'Select a currency.'; if (!S.CURRENCIES.includes(b.to_currency) || b.to_currency === b.from_currency) errors.to_currency = 'Select a different currency.';
  if (!(Number(b.rate) > 0)) errors.rate = 'Rate must be greater than zero.'; if (!str(b.source)) errors.source = 'Rate source is required.'; if (!isDate(b.effective_date)) errors.effective_date = 'Valid date required.';
  if (Object.keys(errors).length) throw fail(422, 'Please correct the highlighted fields.', errors);
  return tx(async (t) => { const id = await ins('agent_fx_rates', { from_currency: b.from_currency, to_currency: b.to_currency, rate: Number(b.rate), source: str(b.source, 80), effective_date: b.effective_date, created_by: u.id }, t); await audit(u, null, 'fx', id, 'fx_rate_added', b, t); return one('SELECT * FROM agent_fx_rates WHERE id = :i', { i: id }, t); });
};
const fxLookup = (from, to, date, t) => one('SELECT * FROM agent_fx_rates WHERE from_currency = :f AND to_currency = :o AND effective_date <= :d ORDER BY effective_date DESC, id DESC LIMIT 1', { f: from, o: to, d: date }, t);

/* ── commissions ─────────────────────────────────────────────── */
S.calculate = async (b, u) => {
  writer(u, 'calculate'); const sid = Number(b.shipment_id) || 0; if (!sid) throw fail(422, 'shipment_id is required.', { shipment_id: 'Required.' });
  return tx(async (t) => {
    const sh = await one('SELECT * FROM shipments WHERE id = :i AND deleted_at IS NULL', { i: sid }, t); if (!sh) throw fail(404, 'Shipment not found.');
    if (sh.status === 'Cancelled') throw fail(409, 'No commission is generated for cancelled shipments.'); if (sh.status !== 'Delivered') throw fail(409, `Shipment must be Delivered to be commission-eligible (current: ${sh.status}).`);
    const asg = await one("SELECT * FROM agent_assignments WHERE shipment_id = :s AND status = 'Active' AND (:a = 0 OR agent_id = :a) ORDER BY id DESC LIMIT 1", { s: sid, a: Number(b.agent_id) || 0 }, t); if (!asg) throw fail(409, 'No active agent assignment exists for this shipment.');
    const dup = await one('SELECT * FROM agent_commissions WHERE agent_id = :a AND shipment_id = :s', { a: asg.agent_id, s: sid }, t); if (dup) return { ...dup, duplicate: true };
    const date = ymd(sh.delivered_at) || today(); const g = await findAgreement(asg.agent_id, date, asg.service, asg.route_id, t); if (!g) throw fail(409, `No approved commission agreement was effective on ${date}.`);
    const errors = {}; const amount = b.amount !== undefined && b.amount !== '' ? num(b.amount) : num(sh.value); if (amount < 0) errors.amount = 'Invalid amount.';
    const txnCur = b.currency || g.currency; let fx = 1; let fxSource = null;
    if (!S.CURRENCIES.includes(txnCur)) errors.currency = 'Unsupported currency.';
    else if (txnCur !== g.currency) { fx = num(b.fx_rate); fxSource = str(b.fx_source, 80); if (fx <= 0) { const rt = await fxLookup(txnCur, g.currency, date, t); if (rt) { fx = num(rt.rate); fxSource = rt.source + ' (' + ymd(rt.effective_date) + ')'; } else errors.fx_rate = `No FX rate ${txnCur}->${g.currency} on or before ${date}. Add one under FX Rates or provide fx_rate and fx_source.`; } else if (!fxSource) errors.fx_source = 'Rate source is required.'; }
    let com = 0; const type = g.commission_type;
    if (type === 'percentage') com = amount * fx * num(g.rate) / 100; else if (type === 'fixed' || type === 'per_booking' || type === 'service') com = num(g.fixed_amount);
    else if (type === 'per_container') { const n = Number(b.containers); if (!(n > 0)) errors.containers = 'Number of containers is required.'; com = n * num(g.rate); }
    else if (type === 'per_kg') { const kg = Number(b.weight_kg); if (!(kg > 0)) errors.weight_kg = 'Weight in kg is required.'; com = kg * num(g.rate); }
    else { const n = Number(b.negotiated_amount); if (!(n > 0)) errors.negotiated_amount = 'Negotiated amount is required.'; else if (num(g.fixed_amount) > 0 && n > num(g.fixed_amount)) errors.negotiated_amount = `Exceeds the agreed ceiling of ${g.fixed_amount}.`; com = n; }
    if (Object.keys(errors).length) throw fail(422, 'Cannot calculate commission.', errors);
    com = r2(com); const wh = r2(com * num(g.withholding_pct) / 100); const payable = r2(com - wh); const ref = await nextRef('COM', 'agent_commissions', 'ref', t);
    const id = await ins('agent_commissions', { ref, agent_id: asg.agent_id, shipment_id: sid, assignment_id: asg.id, agreement_id: g.id, freight_ref: asg.freight_ref, txn_amount: r2(amount), txn_currency: txnCur, fx_rate: fx, fx_source: fxSource, rate: ['percentage', 'per_container', 'per_kg'].includes(type) ? g.rate : g.fixed_amount, commission: com, currency: g.currency, withholding: wh, adjustment: 0, payable, status: 'Calculated', txn_date: date, created_by: u.id }, t);
    await audit(u, asg.agent_id, 'commission', id, 'commission_calculated', { ref, shipment: sh.number, agreement: g.ref, commission: com, currency: g.currency }, t); await notify('commission_calculated', `Commission ${ref} calculated`, `${payable} ${g.currency}`, asg.agent_id, null, t);
    return { ...(await one('SELECT * FROM agent_commissions WHERE id = :i', { i: id }, t)), agreement_ref: g.ref, duplicate: false };
  });
};
const comSel = 'SELECT c.*, s.number shipment_number, g.ref agreement_ref, a.code agent_code, a.name agent_name FROM agent_commissions c JOIN shipments s ON s.id = c.shipment_id JOIN agent_agreements g ON g.id = c.agreement_id JOIN agents a ON a.id = c.agent_id';
S.commissions = async (id, qs, u) => {
  need(u, 'view'); if (id) await agentRow(id); const w = [id ? 'c.agent_id = :a' : '1=1']; const rep = { a: id };
  if (qs.status) { w.push('c.status = :s'); rep.s = qs.status; } if (isDate(qs.from)) { w.push('c.txn_date >= :f'); rep.f = qs.from; } if (isDate(qs.to)) { w.push('c.txn_date <= :to'); rep.to = qs.to; } if (!id && qs.agent_id) { w.push('c.agent_id = :ag'); rep.ag = Number(qs.agent_id); }
  return q(`${comSel} WHERE ${w.join(' AND ')} ORDER BY c.id DESC LIMIT 500`, rep);
};
S.commissionGet = async (cid, u) => { need(u, 'view'); const c = await one(`${comSel} WHERE c.id = :i`, { i: cid }); if (!c) throw fail(404, 'Commission not found.'); return c; };
S.commissionAdjust = async (cid, b, u) => {
  writer(u, 'calculate'); const c = await one('SELECT * FROM agent_commissions WHERE id = :i', { i: cid }); if (!c) throw fail(404, 'Commission not found.'); if (c.settlement_id || c.status !== 'Calculated') throw fail(409, 'Only unsettled commissions can be adjusted; use settlement adjustments otherwise.');
  const amt = Number(b.amount); if (!Number.isFinite(amt) || amt === 0) throw fail(422, 'A non-zero adjustment amount is required.', { amount: 'Required.' }); if (!str(b.reason)) throw fail(422, 'A reason is required.', { reason: 'Required.' });
  const adj = r2(num(c.adjustment) + amt); const payable = r2(num(c.commission) - num(c.withholding) + adj); if (payable < 0) throw fail(422, 'Adjustment would make the payable amount negative.');
  await tx(async (t) => { await upd('agent_commissions', cid, { adjustment: adj, payable }, t); await audit(u, c.agent_id, 'commission', cid, 'commission_adjusted', { amount: amt, reason: b.reason }, t); }); return one(`${comSel} WHERE c.id = :i`, { i: cid });
};
S.statement = async (id, qs, u) => {
  need(u, 'view'); const a = await agentRow(id); const rows = await S.commissions(id, qs, u); const sum = (k) => r2(rows.reduce((s, r) => s + num(r[k]), 0));
  return { agent: { id: a.id, code: a.code, name: a.name }, generated_at: new Date().toISOString(), period: { from: qs.from || null, to: qs.to || null }, lines: rows, totals: { count: rows.length, commission: sum('commission'), withholding: sum('withholding'), adjustment: sum('adjustment'), payable: sum('payable') } };
};

/* ── settlements ─────────────────────────────────────────────── */
const setSel = 'SELECT s.*, a.code agent_code, a.name agent_name FROM agent_settlements s JOIN agents a ON a.id = s.agent_id';
const stOut = (s) => (s ? { ...s, balance: r2(num(s.net_payable) - num(s.paid)) } : s);
S.settlements = async (id, qs, u) => {
  need(u, 'view'); if (id) await agentRow(id); const w = [id ? 's.agent_id = :a' : '1=1']; const rep = { a: id }; if (qs.status) { w.push('s.status = :st'); rep.st = qs.status; } if (!id && qs.agent_id) { w.push('s.agent_id = :ag'); rep.ag = Number(qs.agent_id); }
  return (await q(`${setSel} WHERE ${w.join(' AND ')} ORDER BY s.id DESC LIMIT 300`, rep)).map(stOut);
};
S.settlementGet = async (sid, u) => {
  need(u, 'view'); const s = await one(`${setSel} WHERE s.id = :i`, { i: sid }); if (!s) throw fail(404, 'Settlement not found.');
  return { ...stOut(s), commissions: await q(`${comSel} WHERE c.settlement_id = :i ORDER BY c.id`, { i: sid }), payments: await q('SELECT * FROM agent_payments WHERE settlement_id = :i ORDER BY id', { i: sid }), history: await q("SELECT * FROM agent_audit_logs WHERE entity = 'settlement' AND entity_id = :i ORDER BY id DESC", { i: sid }) };
};
const recalcSettlement = async (sid, t) => {
  const s = await one('SELECT * FROM agent_settlements WHERE id = :i', { i: sid }, t); const x = await one('SELECT COUNT(*) n, COALESCE(SUM(payable),0) p, COALESCE(SUM(withholding),0) w FROM agent_commissions WHERE settlement_id = :i', { i: sid }, t);
  const net = r2(num(x.p) + num(s.adjustments) - num(s.deductions)); await upd('agent_settlements', sid, { txn_count: num(x.n), total_commission: r2(num(x.p)), withholding: r2(num(x.w)), net_payable: net }, t); return net;
};
S.settlementCreate = async (b, u) => {
  writer(u, 'settle_create'); const aid = Number(b.agent_id) || 0; const errors = {}; if (!isDate(b.period_start)) errors.period_start = 'Required.'; if (!isDate(b.period_end) || b.period_end < b.period_start) errors.period_end = 'End must be on/after start.';
  const ded = num(b.deductions); const adj = num(b.adjustments); if (ded < 0) errors.deductions = 'Cannot be negative.'; if (Object.keys(errors).length) throw fail(422, 'Please correct the highlighted fields.', errors); await agentRow(aid);
  return tx(async (t) => {
    const cands = await q("SELECT * FROM agent_commissions WHERE agent_id = :a AND status = 'Calculated' AND settlement_id IS NULL AND txn_date >= :f AND txn_date <= :e ORDER BY id", { a: aid, f: b.period_start, e: b.period_end }, t);
    if (!cands.length) throw fail(422, 'No unsettled calculated commissions exist for this agent and period.'); const cur = b.currency || cands[0].currency; if (!S.CURRENCIES.includes(cur)) throw fail(422, 'Invalid settlement currency.', { currency: 'Invalid.' });
    const use = cands.filter((c) => c.currency === cur); if (!use.length) throw fail(422, `No commissions in ${cur} for this period.`);
    const ref = await nextRef('SET', 'agent_settlements', 'ref', t); const sid = await ins('agent_settlements', { ref, agent_id: aid, period_start: b.period_start, period_end: b.period_end, currency: cur, adjustments: r2(adj), deductions: r2(ded), status: 'Pending Approval', created_by: u.id }, t);
    for (const c of use) await ex("UPDATE agent_commissions SET settlement_id = :s, status = 'In Settlement', updated_at = :n WHERE id = :i AND settlement_id IS NULL AND status = 'Calculated'", { s: sid, i: c.id, n: new Date() }, t);
    if (num((await one('SELECT COUNT(*) c FROM agent_commissions WHERE settlement_id = :s', { s: sid }, t)).c) !== use.length) throw fail(409, 'A commission was settled concurrently. Retry.');
    const net = await recalcSettlement(sid, t); if (net <= 0) throw fail(422, 'Net payable must be greater than zero.');
    await audit(u, aid, 'settlement', sid, 'settlement_created', { ref, count: use.length, net }, t); await notify('settlement_approval', `Settlement ${ref} needs approval`, `${net} ${cur}`, aid, null, t);
    return { ...(await S.settlementGet(sid, u)), skipped_other_currency: cands.length - use.length };
  });
};
S.settlementAdjust = async (sid, b, u) => {
  writer(u, 'settle_create'); const s = await one('SELECT * FROM agent_settlements WHERE id = :i', { i: sid }); if (!s) throw fail(404, 'Settlement not found.'); if (s.status !== 'Pending Approval' || num(s.paid) > 0) throw fail(409, 'Adjustments can only be made before approval.'); if (!str(b.reason)) throw fail(422, 'A reason is required.', { reason: 'Required.' });
  await tx(async (t) => { await upd('agent_settlements', sid, { adjustments: r2(num(b.adjustments)), deductions: r2(Math.max(0, num(b.deductions))) }, t); const net = await recalcSettlement(sid, t); if (net <= 0) throw fail(422, 'Net payable must be greater than zero.'); await audit(u, s.agent_id, 'settlement', sid, 'settlement_adjusted', b, t); }); return S.settlementGet(sid, u);
};
S.settlementApprove = async (sid, b, u) => {
  writer(u, 'settle_approve'); await tx(async (t) => {
    const s = await one('SELECT * FROM agent_settlements WHERE id = :i', { i: sid }, t); if (!s) throw fail(404, 'Settlement not found.'); if (s.status !== 'Pending Approval') throw fail(409, `Settlement is ${s.status}; only Pending Approval settlements can be approved or rejected.`);
    if (num(s.created_by) === Number(u.id) && u.role && u.role !== 'super_admin') throw fail(403, 'A different user must approve this settlement.');
    if (b.reject) { if (!str(b.reason)) throw fail(422, 'A rejection reason is required.', { reason: 'Required.' }); await upd('agent_settlements', sid, { status: 'Rejected', dispute_reason: str(b.reason, 500) }, t); await ex("UPDATE agent_commissions SET settlement_id = NULL, status = 'Calculated' WHERE settlement_id = :i", { i: sid }, t); await audit(u, s.agent_id, 'settlement', sid, 'settlement_rejected', { reason: b.reason }, t); }
    else { await upd('agent_settlements', sid, { status: 'Approved', approved_by: u.id }, t); await audit(u, s.agent_id, 'settlement', sid, 'settlement_approved', { ref: s.ref }, t); await notify('settlement_approved', `Settlement ${s.ref} approved`, null, s.agent_id, null, t); }
  }); return S.settlementGet(sid, u);
};
S.settlementFlag = async (sid, kind, b, u) => {
  writer(u, kind === 'resume' ? 'settle_approve' : 'settle_create'); await tx(async (t) => {
    const s = await one('SELECT * FROM agent_settlements WHERE id = :i', { i: sid }, t); if (!s) throw fail(404, 'Settlement not found.');
    if (kind === 'resume') { if (!['On Hold', 'Disputed'].includes(s.status)) throw fail(409, 'Settlement is not on hold or disputed.'); const lastFlag = await one("SELECT details FROM agent_audit_logs WHERE entity = 'settlement' AND entity_id = :i AND action IN ('settlement_hold','settlement_dispute') ORDER BY id DESC LIMIT 1", { i: sid }, t); let prev = 'Approved'; try { const d = js(lastFlag && lastFlag.details, null); if (d && ['Pending Approval', 'Approved', 'Payment Processing', 'Partially Paid'].includes(d.from)) prev = d.from; } catch (e) { /* default */ }
      const back = prev === 'Pending Approval' ? 'Pending Approval' : (num(s.paid) > 0 ? 'Partially Paid' : prev); await upd('agent_settlements', sid, { status: back, dispute_reason: null }, t); await audit(u, s.agent_id, 'settlement', sid, 'settlement_resumed', { note: b.reason }, t); return; }
    if (!['Pending Approval', 'Approved', 'Payment Processing', 'Partially Paid'].includes(s.status)) throw fail(409, `Cannot mark a ${s.status} settlement as ${kind}.`); if (!str(b.reason)) throw fail(422, 'A reason is required.', { reason: 'Required.' });
    await upd('agent_settlements', sid, { status: kind === 'dispute' ? 'Disputed' : 'On Hold', dispute_reason: str(b.reason, 500) }, t); await audit(u, s.agent_id, 'settlement', sid, 'settlement_' + kind, { reason: b.reason, from: s.status }, t); if (kind === 'dispute') await notify('settlement_disputed', `Settlement ${s.ref} disputed`, b.reason, s.agent_id, null, t);
  }); return S.settlementGet(sid, u);
};
S.payment = async (sid, b, u) => {
  writer(u, 'payment'); const amount = r2(Number(b.amount)); const errors = {}; if (!(amount > 0)) errors.amount = 'Enter an amount greater than zero.'; if (!str(b.reference)) errors.reference = 'Payment reference is required.'; if (!S.PAY_METHODS.includes(b.method)) errors.method = 'Select a payment method.'; if (!isDate(b.paid_on)) errors.paid_on = 'Valid payment date required.'; else if (b.paid_on > today()) errors.paid_on = 'Payment date cannot be in the future.';
  if (Object.keys(errors).length) throw fail(422, 'Please correct the highlighted fields.', errors);
  const dupe = await tx(async (t) => {
    const s = await one('SELECT * FROM agent_settlements WHERE id = :i', { i: sid }, t); if (!s) throw fail(404, 'Settlement not found.');
    const ref = String(b.reference).trim(); const dup = await one('SELECT * FROM agent_payments WHERE reference = :r', { r: ref }, t); if (dup) { if (dup.settlement_id === Number(sid) && r2(num(dup.amount)) === amount) return true; throw fail(409, 'This payment reference has already been used.', { reference: 'Duplicate reference.' }); }
    if (!['Approved', 'Payment Processing', 'Partially Paid'].includes(s.status)) throw fail(409, `Payments cannot be recorded against a ${s.status} settlement.`);
    if (b.currency && b.currency !== s.currency) throw fail(422, `Payment currency must be the settlement currency (${s.currency}).`, { currency: 'Mismatch.' });
    const bal = r2(num(s.net_payable) - num(s.paid)); if (amount > bal + 0.001) throw fail(422, `Payment exceeds the outstanding balance of ${bal} ${s.currency}.`, { amount: 'Exceeds balance.' });
    const pid = await ins('agent_payments', { settlement_id: sid, agent_id: s.agent_id, amount, currency: s.currency, method: b.method, reference: ref, paid_on: b.paid_on, recorded_by: u.id }, t); const paid = r2(num(s.paid) + amount); const full = Math.abs(num(s.net_payable) - paid) < 0.005;
    await upd('agent_settlements', sid, { paid, status: full ? 'Paid' : 'Partially Paid' }, t); if (full) await ex("UPDATE agent_commissions SET status = 'Paid', updated_at = :n WHERE settlement_id = :i", { i: sid, n: new Date() }, t);
    await audit(u, s.agent_id, 'settlement', sid, full ? 'payment_completed' : 'partial_payment', { payment: pid, amount, reference: ref }, t); if (full) await notify('payment_completed', `Settlement ${s.ref} fully paid`, `${s.net_payable} ${s.currency}`, s.agent_id, null, t);
    return false;
  });
  return { ...(await S.settlementGet(sid, u)), duplicate: dupe };
};
S.reconcile = async (sid, u) => {
  writer(u, 'reconcile'); let already = false; await tx(async (t) => {
    const s = await one('SELECT * FROM agent_settlements WHERE id = :i', { i: sid }, t); if (!s) throw fail(404, 'Settlement not found.'); if (s.reconciled_at) { already = true; return; } if (s.status !== 'Paid') throw fail(409, 'Only fully paid settlements can be reconciled.');
    const p = r2(num((await one('SELECT COALESCE(SUM(amount),0) s FROM agent_payments WHERE settlement_id = :i', { i: sid }, t)).s)); if (Math.abs(p - num(s.net_payable)) > 0.005) throw fail(409, `Payment records (${p}) do not match the net payable (${s.net_payable}).`);
    await upd('agent_settlements', sid, { reconciled_at: new Date() }, t); await audit(u, s.agent_id, 'settlement', sid, 'settlement_reconciled', { total: p }, t);
  }); return { ...(await S.settlementGet(sid, u)), already_reconciled: already };
};
S.paymentHistory = async (id, u) => { need(u, 'view'); await agentRow(id); return q('SELECT p.*, s.ref settlement_ref FROM agent_payments p JOIN agent_settlements s ON s.id = p.settlement_id WHERE p.agent_id = :i ORDER BY p.id DESC', { i: id }); };

S.shipmentOptions = async (qs, u) => { need(u, 'view'); const w = ["deleted_at IS NULL", "status NOT IN ('Cancelled','Delivered')"]; const rep = {}; if (qs.search) { w.push('LOWER(number) LIKE :s'); rep.s = `%${String(qs.search).toLowerCase()}%`; } return q(`SELECT id, number, status, origin, destination, service FROM shipments WHERE ${w.join(' AND ')} ORDER BY id DESC LIMIT 30`, rep); };

/* ── reports ─────────────────────────────────────────────────── */
S.shipments = (id, u) => S.assignments(id, {}, u);
S.performance = async (id, u) => {
  need(u, 'view'); const a = await agentRow(id); const n = async (sql) => num((await one(sql, { i: id })).c);
  const total = await n('SELECT COUNT(*) c FROM agent_assignments WHERE agent_id = :i'); const done = await n("SELECT COUNT(*) c FROM agent_assignments WHERE agent_id = :i AND handling_status = 'Completed'"); const del = await n("SELECT COUNT(*) c FROM agent_assignments x JOIN shipments s ON s.id = x.shipment_id WHERE x.agent_id = :i AND s.status = 'Delivered'");
  return { agent_id: id, rating: num(a.rating), assignments: total, completed: done, delivered_shipments: del, completion_rate: total ? r2(done * 100 / total) : null, disputes: await n("SELECT COUNT(*) c FROM agent_settlements WHERE agent_id = :i AND status = 'Disputed'"), by_service: await q("SELECT service, COUNT(*) assignments, SUM(CASE WHEN handling_status = 'Completed' THEN 1 ELSE 0 END) completed FROM agent_assignments WHERE agent_id = :i GROUP BY service", { i: id }), by_mode: await q('SELECT mode, COUNT(*) assignments FROM agent_assignments WHERE agent_id = :i GROUP BY mode', { i: id }) };
};
S.reportCommissions = (qs, u) => { need(u, 'financial_reports'); return S.commissions(null, qs, u); };
S.reportSettlements = (qs, u) => { need(u, 'financial_reports'); return S.settlements(null, qs, u); };
S.reportOutstanding = (qs, u) => { need(u, 'financial_reports'); return q("SELECT s.ref, a.code agent_code, a.name agent_name, s.currency, s.net_payable, s.paid, (s.net_payable - s.paid) balance, s.status FROM agent_settlements s JOIN agents a ON a.id = s.agent_id WHERE s.status NOT IN ('Paid','Rejected') ORDER BY s.id DESC"); };
S.reportCountry = (qs, u) => { need(u, 'reports'); return q(`SELECT c.country, COUNT(DISTINCT c.agent_id) agents FROM agent_country_coverage c WHERE ${activeCov('c')} GROUP BY c.country ORDER BY c.country`); };
S.reportPerformance = (qs, u) => { need(u, 'reports'); return q("SELECT a.code, a.name, a.country, a.rating, COUNT(x.id) assignments, SUM(CASE WHEN x.handling_status = 'Completed' THEN 1 ELSE 0 END) completed FROM agents a LEFT JOIN agent_assignments x ON x.agent_id = a.id WHERE a.deleted_at IS NULL GROUP BY a.id, a.code, a.name, a.country, a.rating ORDER BY assignments DESC"); };
S.reportRoutes = (qs, u) => { need(u, 'reports'); return q("SELECT oc.name origin_country, dc.name destination_country, r.mode, COUNT(DISTINCT r.agent_id) agents FROM agent_route_coverage r JOIN countries oc ON oc.id = r.origin_country_id JOIN countries dc ON dc.id = r.destination_country_id WHERE r.status = 'Active' GROUP BY oc.name, dc.name, r.mode ORDER BY oc.name"); };
S.toRows = (rows) => (rows.length ? [Object.keys(rows[0]), ...rows.map((r) => Object.values(r).map((v) => (v instanceof Date ? v.toISOString() : v)))] : [['No records']]);

module.exports = S;
