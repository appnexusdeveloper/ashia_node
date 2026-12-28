'use strict';
/**
 * Customers & Corporate: one central `customers` master (Customer ID = customers.code) with Individual / Corporate profiles,
 * app requests, KYC, documents, credit and account-status control. All history goes to customer_audit_logs.
 * Reuses: customers, customer_documents, credit_accounts, customer_addresses, invoices, payments, Notifier.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { sequelize: sq } = require('../models');
const Access = require('../support/Access');

const rows = (sql, r, t) => sq.query(sql, { replacements: r || {}, type: 'SELECT', transaction: t });
const one = async (sql, r, t) => (await rows(sql, r, t))[0] || null;
const run = (sql, r, t) => sq.query(sql, { replacements: r || {}, transaction: t });
const err = (status, message, errors) => Object.assign(new Error(message), { status, errors });
const now = () => new Date();
const str = (v, n = 255) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim().slice(0, n));
const num = (v, d = 0) => (v === '' || v === null || v === undefined || Number.isNaN(Number(v)) ? d : Number(v));
const r2 = (v) => Math.round((Number(v) + Number.EPSILON) * 100) / 100;
const ymd = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const today = () => ymd(now());
const isDate = (v) => !v || (/^\d{4}-\d{2}-\d{2}/.test(String(v)) && !Number.isNaN(Date.parse(String(v).slice(0, 10))));
const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(v));
const js = (v) => { if (!v) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return null; } };
const jstr = (v) => (v === undefined || v === null ? null : JSON.stringify(v));
const like = (v) => `%${String(v).toLowerCase().replace(/[%_\\]/g, '')}%`;
const lc = (v) => (str(v) ? String(v).trim().toLowerCase() : null);

// ── configuration (jurisdiction aware) ─────────────────────────────────────
const TYPES = ['Individual', 'Corporate'];
const STATUSES = ['Pending', 'Active', 'Under Review', 'Restricted', 'Suspended', 'Inactive', 'Closed'];
const KYC_STATUSES = ['Not Submitted', 'Pending', 'Under Review', 'Additional Information Required', 'Verified', 'Rejected', 'Expired'];
const KYC_NEXT = {
  'Not Submitted': ['Pending'], Pending: ['Under Review', 'Additional Information Required', 'Rejected'], 'Under Review': ['Verified', 'Rejected', 'Additional Information Required'],
  'Additional Information Required': ['Pending', 'Under Review'], Rejected: ['Pending'], Verified: ['Expired', 'Under Review'], Expired: ['Pending', 'Under Review'],
};
const TERMS = { 'Advance Payment': 0, 'Net 7': 7, 'Net 15': 15, 'Net 30': 30, 'Net 45': 45, 'Net 60': 60, Custom: null };
const CYCLES = ['Per Shipment', 'Weekly', 'Fortnightly', 'Monthly'];
const ACCOUNT_TYPES = ['Primary', 'Subsidiary', 'Department', 'Billing'];
const AUTH_LEVELS = ['Admin', 'Approver', 'Booker', 'Viewer'];
const PERMS = ['book', 'track', 'view_invoices', 'pay', 'manage_users'];
const DOC_LABELS = {
  national_id: 'Identity Proof (National ID / Passport)', proof_of_address: 'Address Proof', tax_document: 'Tax Document', other: 'Other Document',
  company_statutes: 'Certificate of Incorporation', rccm_certificate: 'Business Registration Certificate', nif_certificate: 'Tax Registration Certificate',
  business_address_proof: 'Business Address Proof', representative_id: 'Authorized Representative Document', beneficial_ownership: 'Beneficial Ownership Declaration',
  business_licence: 'Business Licence', insurance_certificate: 'Insurance Certificate',
};
/** required / optional document types per customer type; COUNTRY_RULES add or relax requirements per jurisdiction. */
const REQUIREMENTS = {
  Individual: { required: ['national_id', 'proof_of_address'], optional: ['tax_document', 'other'] },
  Corporate: { required: ['company_statutes', 'rccm_certificate', 'nif_certificate', 'business_address_proof', 'representative_id'], optional: ['business_licence', 'insurance_certificate', 'beneficial_ownership', 'other'] },
};
const COUNTRY_RULES = { Nigeria: { Corporate: { require: ['beneficial_ownership'] } }, Gabon: { Individual: { relax: ['proof_of_address'] } } };
function requirements(type, country) {
  const base = REQUIREMENTS[type] || REQUIREMENTS.Individual; const rule = ((COUNTRY_RULES[country] || {})[type]) || {};
  let req = [...base.required, ...(rule.require || [])]; let opt = base.optional.filter((x) => !(rule.require || []).includes(x));
  for (const x of rule.relax || []) { req = req.filter((y) => y !== x); opt.push(x); }
  return { required: [...new Set(req)], optional: [...new Set(opt)] };
}
const ROLE_SETS = {
  approve: ['super_admin', 'operations_manager'], kyc: ['super_admin', 'operations_manager', 'support_lead'], creditApprove: ['super_admin', 'finance_manager'],
  credit: ['super_admin', 'operations_manager', 'finance_manager'], suspend: ['super_admin', 'operations_manager'], reactivate: ['super_admin', 'operations_manager'],
  financial: ['super_admin', 'operations_manager', 'finance_manager'], sensitive: ['super_admin', 'operations_manager', 'support_lead'],
};
const role = (u) => (u && u.role !== undefined && u.role !== null ? u.role : 'super_admin');
const can = (u, set) => !!u && !!u.is_active && ROLE_SETS[set].includes(role(u));
function need(c, set, what) { if (!c || !can(c.user, set)) throw err(403, `You do not have permission to ${what}.`); return c.user; }
function needWrite(c) { if (!c || !Access.canWrite(c.user) || !Access.can(c.user, 'customers')) throw err(403, 'You do not have permission to change customer records.'); return c.user; }
const actor = (c) => ({ id: c && c.user ? c.user.id : null, name: c && c.user ? (c.user.name || c.user.email) : 'System' });

async function audit(t, a, c) {
  const u = actor(c);
  await run('INSERT INTO customer_audit_logs (customer_id, entity, entity_id, action, from_status, to_status, remarks, actor_id, actor_name, meta, created_at) VALUES (:cid,:e,:eid,:a,:f,:to,:r,:ai,:an,:m,:t)',
    { cid: a.customer_id || null, e: a.entity, eid: a.entity_id || null, a: a.action, f: a.from || null, to: a.to || null, r: str(a.remarks, 500), ai: u.id, an: u.name, m: jstr(a.meta), t: now() }, t);
}
async function notify(cid, type, title, body, data) { try { await require('./Notifier').notify(cid, type, title, body, data); } catch (e) { /* best effort */ } }
async function mailTo(email, subject, text) { if (!email) return; try { await require('../utils/mailer').send({ to: email, subject: `ASHIA Logistics: ${subject}`, text: `${text}\n\n- ASHIA Logistics` }); } catch (e) { /* best effort */ } }
function paging(qs, sorts, def) {
  const per = Math.min(100, Math.max(1, Math.round(num(qs.per_page, 15)))); const page = Math.max(1, Math.round(num(qs.page, 1)));
  const [sf, sd] = String(qs.sort || def).split(':'); const col = sorts[sf] || sorts[def.split(':')[0]]; const dir = String(sd || def.split(':')[1]).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  return { per, page, off: (page - 1) * per, order: `${col} ${dir}, 1 DESC` };
}
const meta = (total, p) => ({ total: Number(total), page: p.page, per_page: p.per, pages: Math.max(1, Math.ceil(Number(total) / p.per)) });

async function nextCode(t) {
  const m = await one('SELECT COALESCE(MAX(id), 0) m FROM customers', {}, t); let code;
  for (let i = 1; i < 60; i++) { code = `CUS-${10000 + Number(m.m) + i}`; if (!(await one('SELECT id FROM customers WHERE code = :c', { c: code }, t))) return code; }
  throw err(500, 'Could not generate a Customer ID.');
}
async function nextRef(table, prefix, t) {
  const m = await one(`SELECT COALESCE(MAX(id), 0) m FROM ${table}`, {}, t);
  for (let i = 1; i < 60; i++) { const ref = `${prefix}-${String(Number(m.m) + i).padStart(5, '0')}`; if (!(await one(`SELECT id FROM ${table} WHERE ref = :c`, { c: ref }, t))) return ref; }
  throw err(500, 'Could not generate a reference.');
}
const loadCustomer = async (id, t) => { const c = /^\d+$/.test(String(id)) ? await one('SELECT * FROM customers WHERE id = :i AND deleted_at IS NULL', { i: id }, t) : null; if (!c) throw err(404, 'Customer not found.'); return c; };
const loadCustomerOfType = async (id, type, t) => { const c = await loadCustomer(id, t); if (c.customer_type !== type) throw err(404, `${type} customer not found.`); return c; };
const assertLen = (e, k, v, n) => { if (v && String(v).length > n) e[k] = `Maximum ${n} characters.`; };
const fin = (e) => { if (Object.keys(e).length) throw err(422, 'The given data was invalid.', e); };

// ── duplicate detection ─────────────────────────────────────────────────────
async function findDuplicates({ email, phone, reg_no, tax_id, id_doc_number, user_id, exclude_customer }, t) {
  const found = new Map(); const add = (r, why) => { if (r && r.id !== exclude_customer) { const f = found.get(r.id) || { ...r, reasons: [] }; f.reasons.push(why); found.set(r.id, f); } };
  const cols = 'SELECT c.id, c.code, c.name, c.customer_type, c.email, c.phone, c.status FROM customers c';
  if (lc(email)) for (const r of await rows(`${cols} WHERE c.deleted_at IS NULL AND LOWER(c.email) = :v`, { v: lc(email) }, t)) add(r, 'Same email');
  const ph = str(phone) ? require('./PhoneNumbers').clean(require('./PhoneNumbers').store(phone)) : null;
  if (ph) for (const r of await rows(`${cols} WHERE c.deleted_at IS NULL AND REPLACE(REPLACE(c.phone, ' ', ''), '-', '') = :v`, { v: ph }, t)) add(r, 'Same phone');
  if (str(reg_no)) for (const r of await rows(`${cols} JOIN corporate_customers k ON k.customer_id = c.id WHERE c.deleted_at IS NULL AND k.deleted_at IS NULL AND LOWER(k.reg_no) = :v`, { v: lc(reg_no) }, t)) add(r, 'Same registration number');
  if (str(tax_id)) {
    for (const r of await rows(`${cols} JOIN corporate_customers k ON k.customer_id = c.id WHERE c.deleted_at IS NULL AND k.deleted_at IS NULL AND LOWER(k.tax_id) = :v`, { v: lc(tax_id) }, t)) add(r, 'Same tax ID');
    for (const r of await rows(`${cols} JOIN individual_customers k ON k.customer_id = c.id WHERE c.deleted_at IS NULL AND k.deleted_at IS NULL AND LOWER(k.tax_id) = :v`, { v: lc(tax_id) }, t)) add(r, 'Same tax ID');
  }
  if (str(id_doc_number)) for (const r of await rows(`${cols} JOIN individual_customers k ON k.customer_id = c.id WHERE c.deleted_at IS NULL AND k.deleted_at IS NULL AND LOWER(k.id_doc_number) = :v`, { v: lc(id_doc_number) }, t)) add(r, 'Same identity document number');
  if (user_id) for (const r of await rows(`${cols} WHERE c.deleted_at IS NULL AND c.user_id = :v`, { v: user_id }, t)) add(r, 'Linked app account');
  return [...found.values()];
}

// ── requests ────────────────────────────────────────────────────────────────
function validateRequest(b) {
  const e = {}; const type = b.customer_type;
  if (!TYPES.includes(type)) e.customer_type = 'Customer type must be Individual or Corporate.';
  if (!str(b.name)) e.name = type === 'Corporate' ? 'Company name is required.' : 'Full name is required.';
  if (!str(b.email) && !str(b.phone)) e.email = 'An email or phone number is required.';
  if (str(b.email) && !isEmail(b.email)) e.email = 'Enter a valid email address.';
  if (str(b.phone) && !/^[+\d][\d\s-]{6,20}$/.test(String(b.phone).trim())) e.phone = 'Enter a valid phone number.';
  if (type === 'Corporate') { if (!str(b.reg_no)) e.reg_no = 'Registration number is required for corporate customers.'; if (!str(b.contact_person)) e.contact_person = 'Contact person is required for corporate customers.'; }
  assertLen(e, 'name', b.name, 190); fin(e);
}
async function createRequest(b, c) {
  b = b || {}; validateRequest(b);
  const email = lc(b.email); const open = ['Pending', 'Under Review', 'Info Required'];
  const dup = await one(`SELECT ref FROM customer_requests WHERE deleted_at IS NULL AND status IN ('Pending','Under Review','Info Required') AND ((:e IS NOT NULL AND LOWER(email) = :e) OR (:p IS NOT NULL AND phone = :p) OR (:r IS NOT NULL AND LOWER(reg_no) = :r))`, { e: email, p: require('./PhoneNumbers').store(str(b.phone), b.country), r: lc(b.reg_no) });
  if (dup) throw err(409, `An open registration request (${dup.ref}) already exists for these details.`, { email: 'Duplicate open request.' });
  const id = await sq.transaction(async (t) => {
    const ref = await nextRef('customer_requests', 'REQ', t);
    await run(`INSERT INTO customer_requests (ref, customer_type, name, email, phone, country, address, reg_no, tax_id, contact_person, business_category, website, services, documents, original_data, source, user_id, kyc_status, status, created_at, updated_at)
      VALUES (:ref,:ty,:n,:e,:p,:co,:ad,:rn,:tx,:cp,:bc,:w,:sv,:dc,:od,:src,:u,'Not Submitted','Pending',:t,:t)`,
    { ref, ty: b.customer_type, n: str(b.name, 190), e: email, p: require('./PhoneNumbers').store(str(b.phone, 40), b.country), co: str(b.country, 60), ad: str(b.address), rn: str(b.reg_no, 60), tx: str(b.tax_id, 60), cp: str(b.contact_person, 120), bc: str(b.business_category, 80), w: str(b.website, 190),
      sv: jstr([].concat(b.services || []).map(String)), dc: jstr(b.documents || []), od: jstr(b), src: str(b.source, 30) || (c && c.user ? 'Portal' : 'Customer App'), u: b.user_id || null, t: now() }, t);
    const r = await one('SELECT id FROM customer_requests WHERE ref = :r', { r: ref }, t);
    await audit(t, { entity: 'request', entity_id: r.id, action: 'Request received', to: 'Pending' }, c || {});
    return r.id;
  });
  await mailTo(email, 'Registration received', 'We received your registration request and will review it shortly.');
  return getRequest(id);
}
const reqDto = (r) => ({ ...r, services: js(r.services) || [], documents: js(r.documents) || [], original_data: js(r.original_data) });
async function listRequests(qs) {
  const w = ['r.deleted_at IS NULL']; const p = {};
  if (qs.customer_type && TYPES.includes(qs.customer_type)) { w.push('r.customer_type = :ty'); p.ty = qs.customer_type; }
  if (qs.status) { w.push('r.status = :st'); p.st = qs.status; } if (qs.kyc_status) { w.push('r.kyc_status = :ks'); p.ks = qs.kyc_status; } if (qs.source) { w.push('r.source = :so'); p.so = qs.source; }
  if (str(qs.search)) { w.push('(LOWER(r.name) LIKE :s OR LOWER(r.email) LIKE :s OR LOWER(r.ref) LIKE :s OR r.phone LIKE :s OR LOWER(r.reg_no) LIKE :s)'); p.s = like(qs.search); }
  const pg = paging(qs, { created: 'r.created_at', name: 'r.name', status: 'r.status', ref: 'r.ref', type: 'r.customer_type' }, 'created:desc');
  const [{ n }] = await rows(`SELECT COUNT(*) n FROM customer_requests r WHERE ${w.join(' AND ')}`, p);
  const data = await rows(`SELECT r.id, r.ref, r.name, r.customer_type, r.email, r.phone, r.country, r.source, r.kyc_status, r.status, r.customer_id, r.created_at, c.code customer_code FROM customer_requests r LEFT JOIN customers c ON c.id = r.customer_id WHERE ${w.join(' AND ')} ORDER BY ${pg.order} LIMIT ${pg.per} OFFSET ${pg.off}`, p);
  const [k] = await rows("SELECT COUNT(*) total, SUM(CASE WHEN status='Pending' THEN 1 ELSE 0 END) pending, SUM(CASE WHEN status='Under Review' THEN 1 ELSE 0 END) review, SUM(CASE WHEN status='Approved' THEN 1 ELSE 0 END) approved, SUM(CASE WHEN status='Rejected' THEN 1 ELSE 0 END) rejected FROM customer_requests WHERE deleted_at IS NULL");
  return { rows: data, meta: meta(n, pg), stats: { total: Number(k.total), pending: Number(k.pending || 0), under_review: Number(k.review || 0), approved: Number(k.approved || 0), rejected: Number(k.rejected || 0) } };
}
async function loadRequest(id, t) { const r = /^\d+$/.test(String(id)) ? await one('SELECT * FROM customer_requests WHERE id = :i AND deleted_at IS NULL', { i: id }, t) : null; if (!r) throw err(404, 'Request not found.'); return r; }
async function getRequest(id) {
  const r = await loadRequest(id);
  const history = await rows("SELECT action, from_status, to_status, remarks, actor_name, created_at FROM customer_audit_logs WHERE entity = 'request' AND entity_id = :i ORDER BY id DESC", { i: r.id });
  const duplicates = r.customer_id ? [] : await findDuplicates({ email: r.email, phone: r.phone, reg_no: r.reg_no, tax_id: r.tax_id, user_id: r.user_id });
  return { ...reqDto(r), history, duplicates };
}
async function checkDuplicates(id) { const r = await loadRequest(id); return findDuplicates({ email: r.email, phone: r.phone, reg_no: r.reg_no, tax_id: r.tax_id, user_id: r.user_id }); }
async function moveRequest(id, to, allowedFrom, c, o = {}) {
  const user = need(c, 'approve', 'process customer requests'); const r = await loadRequest(id);
  if (!allowedFrom.includes(r.status)) throw err(409, `A request that is ${r.status} cannot be moved to ${to}.`);
  await sq.transaction(async (t) => {
    await run('UPDATE customer_requests SET status=:s, decided_by=:d, decided_at=:a, updated_at=:a WHERE id=:i', { s: to, d: user.name || user.email, a: now(), i: r.id }, t);
    await audit(t, { entity: 'request', entity_id: r.id, customer_id: r.customer_id, action: o.action, from: r.status, to, remarks: o.remarks }, c);
  });
  return r;
}
const markReview = async (id, c) => { await moveRequest(id, 'Under Review', ['Pending', 'Info Required'], c, { action: 'Review started' }); return getRequest(id); };
async function requestInfo(id, b, c) {
  if (!str(b.message)) throw err(422, 'Describe the additional information required.', { message: 'Required.' });
  const r = await moveRequest(id, 'Info Required', ['Pending', 'Under Review'], c, { action: 'Additional information requested', remarks: b.message });
  await mailTo(r.email, 'Additional information required', String(b.message)); if (r.customer_id) await notify(r.customer_id, 'account', 'Additional information required', String(b.message).slice(0, 200)); return getRequest(id);
}
async function rejectRequest(id, b, c) {
  if (!str(b.reason)) throw err(422, 'A rejection reason is required.', { reason: 'Required.' });
  const r = await moveRequest(id, 'Rejected', ['Pending', 'Under Review', 'Info Required'], c, { action: 'Request rejected', remarks: b.reason });
  await mailTo(r.email, 'Registration rejected', `Your registration was not approved: ${b.reason}`); return getRequest(id);
}
async function approveRequest(id, b, c) {
  b = b || {}; const user = need(c, 'approve', 'approve customer requests'); let created = false; let customerId;
  await sq.transaction(async (t) => {
    const r = await loadRequest(id, t);
    if (r.status === 'Approved' && r.customer_id) { customerId = r.customer_id; return; }          // repeated approval: never create a second record
    if (!['Pending', 'Under Review', 'Info Required'].includes(r.status)) throw err(409, `A ${r.status} request cannot be approved.`);
    const dups = await findDuplicates({ email: r.email, phone: r.phone, reg_no: r.reg_no, tax_id: r.tax_id, user_id: r.user_id }, t);
    let link = null;
    if (dups.length) {
      if (!b.link_customer_id) throw err(409, `Possible duplicate customer: ${dups.map((d) => `${d.code} ${d.name}`).join(', ')}. Link the request to the existing customer or reject it.`, { duplicates: dups });
      link = dups.find((d) => String(d.id) === String(b.link_customer_id)); if (!link) throw err(422, 'link_customer_id must be one of the detected duplicates.', { link_customer_id: 'Not a detected duplicate.' });
      if (link.customer_type !== r.customer_type) throw err(422, `The existing customer is ${link.customer_type}; the request is ${r.customer_type}.`);
    }
    if (link) customerId = link.id;
    else {
      const code = await nextCode(t);
      await run("INSERT INTO customers (code, name, phone, email, country, address, customer_type, registration_source, kyc_status, status, created_at, updated_at) VALUES (:c,:n,:p,:e,:co,:a,:ty,:s,'Pending','Pending',:t,:t)",
        { c: code, n: r.name, p: r.phone, e: lc(r.email), co: r.country, a: r.address, ty: r.customer_type, s: r.source, t: now() }, t);
      customerId = (await one('SELECT id FROM customers WHERE code = :c', { c: code }, t)).id; created = true;
    }
    if (r.user_id) await run('UPDATE customers SET user_id = COALESCE(user_id, :u) WHERE id = :i AND NOT EXISTS (SELECT 1 FROM customers x WHERE x.user_id = :u AND x.id <> :i)', { u: r.user_id, i: customerId }, t);
    if (!(await one('SELECT id FROM individual_customers WHERE customer_id = :i', { i: customerId }, t)) && r.customer_type === 'Individual') {
      const parts = String(r.name).trim().split(/\s+/); await run('INSERT INTO individual_customers (customer_id, first_name, last_name, tax_id, created_at, updated_at) VALUES (:i,:f,:l,:tx,:t,:t)', { i: customerId, f: parts[0], l: parts.slice(1).join(' ') || parts[0], tx: r.tax_id, t: now() }, t);
    }
    if (!(await one('SELECT id FROM corporate_customers WHERE customer_id = :i', { i: customerId }, t)) && r.customer_type === 'Corporate') {
      await run('INSERT INTO corporate_customers (customer_id, legal_name, reg_no, tax_id, website, registered_address, contact_person, business_category, services, incorporation_country, created_at, updated_at) VALUES (:i,:n,:rn,:tx,:w,:a,:cp,:bc,:sv,:co,:t,:t)',
        { i: customerId, n: r.name, rn: r.reg_no, tx: r.tax_id, w: r.website, a: r.address, cp: r.contact_person, bc: r.business_category, sv: typeof r.services === 'string' ? r.services : jstr(r.services), co: r.country, t: now() }, t);
    }
    await run("INSERT INTO customer_kyc_records (customer_id, status, jurisdiction, created_at, updated_at) SELECT :i, 'Not Submitted', :j, :t, :t WHERE NOT EXISTS (SELECT 1 FROM customer_kyc_records WHERE customer_id = :i)", { i: customerId, j: r.country, t: now() }, t);
    await run('UPDATE customer_requests SET status=\'Approved\', customer_id=:c, decided_by=:d, decided_at=:a, updated_at=:a WHERE id=:i', { c: customerId, d: user.name || user.email, a: now(), i: r.id }, t);
    await audit(t, { entity: 'request', entity_id: r.id, customer_id: customerId, action: link ? 'Approved and linked to existing customer' : 'Approved - customer created', from: r.status, to: 'Approved', remarks: b.remarks }, c);
    await audit(t, { entity: 'account', customer_id: customerId, action: link ? 'Linked to registration request ' + r.ref : 'Customer created from request ' + r.ref, to: link ? undefined : 'Pending' }, c);
    const em = r.email; setImmediate(() => mailTo(em, 'Registration approved', 'Your registration was approved. Our team will contact you to complete verification.'));
  });
  if (created) await notify(customerId, 'account', 'Registration approved', 'Your registration was approved. Complete KYC to activate your account.');
  return { request: await getRequest(id), customer: await getCustomer(customerId, c), created };
}

// ── customers ───────────────────────────────────────────────────────────────
const COUNTRY_CODE_LEN = 2;
function validateCustomer(type, b, partial) {
  const e = {}; const req = (k, m) => { if (!partial || b[k] !== undefined) { if (!str(b[k])) e[k] = m; } };
  if (type === 'Individual') { req('first_name', 'First name is required.'); req('last_name', 'Last name is required.'); } else { req('name', 'Company name is required.'); req('reg_no', 'Registration number is required.'); req('contact_person', 'Primary contact person is required.'); }
  if (!partial && !str(b.email) && !str(b.phone)) e.email = 'An email or phone number is required.';
  if (str(b.email) && !isEmail(b.email)) e.email = 'Enter a valid email address.';
  if (str(b.phone) && !/^[+\d][\d\s-]{6,20}$/.test(String(b.phone).trim())) e.phone = 'Enter a valid phone number.';
  if (!isDate(b.dob)) e.dob = 'Invalid date.'; if (!isDate(b.reg_date)) e.reg_date = 'Invalid date.';
  if (b.dob && Date.parse(b.dob) > Date.now()) e.dob = 'Date of birth cannot be in the future.';
  if (str(b.website) && !/^(https?:\/\/)?[\w.-]+\.[a-z]{2,}(\/.*)?$/i.test(String(b.website).trim())) e.website = 'Enter a valid website.';
  if (b.status && !STATUSES.includes(b.status)) e.status = 'Invalid status.';
  if (b.annual_volume !== undefined && b.annual_volume !== '' && (Number.isNaN(Number(b.annual_volume)) || Number(b.annual_volume) < 0)) e.annual_volume = 'Must be a positive number.';
  fin(e);
}
const IND = ['first_name', 'middle_name', 'last_name', 'dob', 'alt_phone', 'nationality', 'id_doc_type', 'id_doc_number', 'tax_id', 'postal_code'];
const CORP = ['legal_name', 'company_type', 'industry', 'incorporation_country', 'reg_no', 'reg_date', 'tax_id', 'website', 'registered_address', 'operational_address', 'postal_code', 'contact_person', 'designation', 'alt_contact', 'business_category', 'expected_volume', 'preferred_terms', 'annual_volume'];
async function createCustomer(b, c, forcedType) {
  b = b || {}; needWrite(c); const type = forcedType || b.customer_type;
  if (!TYPES.includes(type)) throw err(422, 'Customer type must be Individual or Corporate.', { customer_type: 'Invalid customer type.' });
  validateCustomer(type, b);
  const name = type === 'Individual' ? [b.first_name, b.middle_name, b.last_name].filter((x) => str(x)).map((x) => String(x).trim()).join(' ') : String(b.name).trim();
  const id = await sq.transaction(async (t) => {
    const dups = await findDuplicates({ email: b.email, phone: b.phone, reg_no: type === 'Corporate' ? b.reg_no : null, tax_id: b.tax_id, id_doc_number: b.id_doc_number }, t);
    if (dups.length) throw err(409, `A customer already exists: ${dups[0].code} ${dups[0].name} (${dups[0].reasons.join(', ')}). Open the existing customer instead of creating a duplicate.`, { duplicates: dups });
    const code = await nextCode(t); const status = b.status || 'Active';
    await run(`INSERT INTO customers (code, name, phone, email, city, country, state, address, customer_type, registration_source, category, account_manager, kyc_status, status, created_at, updated_at)
      VALUES (:c,:n,:p,:e,:ci,:co,:st,:ad,:ty,:src,:cat,:am,'Not Submitted',:s,:t,:t)`,
    { c: code, n: name.slice(0, 255), p: require('./PhoneNumbers').store(str(b.phone, 40), b.country), e: lc(b.email), ci: str(b.city, 80), co: str(b.country, 60), st: str(b.state, 80), ad: str(b.address), ty: type, src: str(b.registration_source, 30) || 'Portal', cat: str(b.category, 40), am: str(b.account_manager, 120), s: status, t: now() }, t);
    const cid = (await one('SELECT id FROM customers WHERE code = :c', { c: code }, t)).id;
    if (type === 'Individual') {
      await run(`INSERT INTO individual_customers (customer_id, first_name, middle_name, last_name, dob, alt_phone, nationality, id_doc_type, id_doc_number, tax_id, postal_code, created_at, updated_at) VALUES (:i,:f,:m,:l,:d,:a,:na,:dt,:dn,:tx,:pc,:t,:t)`,
        { i: cid, f: str(b.first_name, 80), m: str(b.middle_name, 80), l: str(b.last_name, 80), d: ymd(b.dob), a: str(b.alt_phone, 40), na: str(b.nationality, 60), dt: str(b.id_doc_type, 40), dn: str(b.id_doc_number, 60), tx: str(b.tax_id, 60), pc: str(b.postal_code, 20), t: now() }, t);
    } else {
      await run(`INSERT INTO corporate_customers (customer_id, legal_name, company_type, industry, incorporation_country, reg_no, reg_date, tax_id, website, registered_address, operational_address, postal_code, contact_person, designation, alt_contact, business_category, services, expected_volume, preferred_terms, annual_volume, created_at, updated_at)
        VALUES (:i,:ln,:ct,:in,:ic,:rn,:rd,:tx,:w,:ra,:oa,:pc,:cp,:ds,:ac,:bc,:sv,:ev,:pt,:av,:t,:t)`,
      { i: cid, ln: str(b.legal_name, 190) || name, ct: str(b.company_type, 60), in: str(b.industry, 80), ic: str(b.incorporation_country, 60) || str(b.country, 60), rn: str(b.reg_no, 60), rd: ymd(b.reg_date), tx: str(b.tax_id, 60), w: str(b.website, 190), ra: str(b.registered_address) || str(b.address), oa: str(b.operational_address), pc: str(b.postal_code, 20),
        cp: str(b.contact_person, 120), ds: str(b.designation, 80), ac: str(b.alt_contact, 120), bc: str(b.business_category, 80), sv: jstr([].concat(b.services || []).map(String)), ev: str(b.expected_volume, 60), pt: str(b.preferred_terms, 30), av: b.annual_volume === '' || b.annual_volume === undefined ? null : num(b.annual_volume), t: now() }, t);
    }
    await run("INSERT INTO customer_kyc_records (customer_id, status, jurisdiction, created_at, updated_at) VALUES (:i,'Not Submitted',:j,:t,:t)", { i: cid, j: str(b.country, 60), t: now() }, t);
    await audit(t, { entity: 'account', customer_id: cid, action: `${type} customer created`, to: status }, c);
    return cid;
  });
  return getCustomer(id, c);
}
async function updateCustomer(id, b, c, forcedType) {
  b = b || {}; needWrite(c); const cu = await loadCustomer(id); if (forcedType && cu.customer_type !== forcedType) throw err(404, `${forcedType} customer not found.`);
  validateCustomer(cu.customer_type, b, true);
  if (b.status !== undefined && b.status !== cu.status) throw err(422, 'Change the account status through the suspend, restrict, reactivate or deactivate actions.', { status: 'Use the account actions.' });
  await sq.transaction(async (t) => {
    const dups = await findDuplicates({ email: b.email, phone: b.phone, reg_no: cu.customer_type === 'Corporate' ? b.reg_no : null, tax_id: b.tax_id, id_doc_number: b.id_doc_number, exclude_customer: cu.id }, t);
    if (dups.length) throw err(409, `Another customer already uses these details: ${dups[0].code} ${dups[0].name} (${dups[0].reasons.join(', ')}).`, { duplicates: dups });
    const set = {}; const m = { phone: 40, email: 190, city: 80, country: 60, state: 80, address: 255, category: 40, account_manager: 120 };
    for (const [k, n] of Object.entries(m)) if (b[k] !== undefined) set[k] = k === 'email' ? lc(b[k]) : k === 'phone' ? require('./PhoneNumbers').store(str(b[k], n), b.country || cu.country) : str(b[k], n);
    const prof = cu.customer_type === 'Individual' ? await one('SELECT * FROM individual_customers WHERE customer_id = :i', { i: cu.id }, t) : await one('SELECT * FROM corporate_customers WHERE customer_id = :i', { i: cu.id }, t);
    const keys = cu.customer_type === 'Individual' ? IND : CORP; const ps = {};
    for (const k of keys) if (b[k] !== undefined) ps[k] = k === 'dob' || k === 'reg_date' ? ymd(b[k]) : (k === 'annual_volume' ? (b[k] === '' ? null : num(b[k])) : str(b[k], 190));
    if (cu.customer_type === 'Corporate' && b.services !== undefined) ps.services = jstr([].concat(b.services || []).map(String));
    if (cu.customer_type === 'Individual' && (ps.first_name || ps.last_name || ps.middle_name !== undefined)) { const p = { ...prof, ...ps }; set.name = [p.first_name, p.middle_name, p.last_name].filter(Boolean).join(' '); }
    if (cu.customer_type === 'Corporate' && b.name) { set.name = str(b.name); if (!ps.legal_name && !prof.legal_name) ps.legal_name = set.name; }
    const upd = async (table, key, obj) => { const ks = Object.keys(obj); if (!ks.length) return; await run(`UPDATE ${table} SET ${ks.map((k) => `${k} = :${k}`).join(', ')}, updated_at = :_t WHERE ${key} = :_i`, { ...obj, _t: now(), _i: cu.id }, t); };
    await upd('customers', 'id', set); await upd(cu.customer_type === 'Individual' ? 'individual_customers' : 'corporate_customers', 'customer_id', ps);
    await audit(t, { entity: 'account', customer_id: cu.id, action: 'Profile updated', remarks: Object.keys({ ...set, ...ps }).join(', ').slice(0, 480) }, c);
  });
  return getCustomer(id, c);
}
const maskDoc = (v) => require('../support/Mask').id(v);
async function getCustomer(id, c) {
  const cu = await loadCustomer(id); const sens = !c || can(c.user, 'sensitive');
  const profile = cu.customer_type === 'Individual' ? await one('SELECT * FROM individual_customers WHERE customer_id = :i AND deleted_at IS NULL', { i: cu.id }) : await one('SELECT * FROM corporate_customers WHERE customer_id = :i AND deleted_at IS NULL', { i: cu.id });
  if (profile && profile.id_doc_number && !sens) profile.id_doc_number = maskDoc(profile.id_doc_number);
  if (profile && profile.services) profile.services = js(profile.services) || [];
  const kyc = await one('SELECT * FROM customer_kyc_records WHERE customer_id = :i', { i: cu.id });
  const cr = await one('SELECT status, credit_limit FROM credit_accounts WHERE customer_id = :i AND deleted_at IS NULL', { i: cu.id });
  const addresses = await rows('SELECT * FROM customer_addresses WHERE customer_id = :i AND deleted_at IS NULL ORDER BY is_default DESC, id', { i: cu.id });
  const cnt = async (tbl) => Number((await one(`SELECT COUNT(*) n FROM ${tbl} WHERE customer_id = :i AND deleted_at IS NULL`, { i: cu.id })).n);
  // Details the customer saved in the Customer app (personal details, emergency contact, email, country, alternate phone) + Firebase phone verification.
  // The app writes to the customer row found by its login (customers.user_id); an admin-approved customer can be a different row with the same login or phone, so read every linked row.
  const usr = cu.user_id ? await one('SELECT id, email, locale, phone_verified_at, firebase_verified_at FROM app_accounts WHERE id = :i', { i: cu.user_id }).catch(() => null) : (cu.phone ? await one('SELECT id, email, locale, phone_verified_at, firebase_verified_at FROM app_accounts WHERE phone = :p', { p: cu.phone }).catch(() => null) : null);
  const uid = usr ? Number(usr.id) : (cu.user_id ? Number(cu.user_id) : null); const lw = ['id = :i']; const lr = { i: cu.id }; if (uid) { lw.push('user_id = :u'); lr.u = uid; } if (cu.phone) { lw.push('phone = :p'); lr.p = cu.phone; }
  const linked = (await rows(`SELECT id FROM customers WHERE deleted_at IS NULL AND (${lw.join(' OR ')})`, lr).catch(() => [{ id: cu.id }])).map((x) => Number(x.id));
  const ids = linked.length ? linked : [Number(cu.id)]; const idList = ids.join(',');
  const rec = async (k) => { const r = await one(`SELECT data FROM customer_records WHERE customer_id IN (${idList}) AND kind = :k AND deleted_at IS NULL ORDER BY updated_at DESC, id DESC LIMIT 1`, { k }).catch(() => null); return (r && js(r.data)) || null; };
  const cp = await one(`SELECT country, alt_phone, alt_phone_verified FROM customer_profiles WHERE customer_id IN (${idList}) ORDER BY updated_at DESC LIMIT 1`).catch(() => null);
  const reg = await one(`SELECT email, country FROM customer_requests WHERE deleted_at IS NULL AND (customer_id IN (${idList})${uid ? ' OR user_id = ' + uid : ''}) ORDER BY id DESC LIMIT 1`).catch(() => null);
  const real = (e) => (e && !/@phone\.ashia\.local$/i.test(e) ? e : null);
  const email = real(usr && usr.email) || cu.email || (reg && reg.email) || null; const country = (cp && cp.country) || cu.country || (reg && reg.country) || require('../support/Phones').countryOf(cu.phone) || null;
  const app_profile = { personal: await rec('profile_personal'), emergency_contact: await rec('emergency_contact'), email, country, alt_phone: (cp && cp.alt_phone) || null, alt_phone_verified: !!(cp && cp.alt_phone_verified), language: usr ? usr.locale : null, phone_verified_at: usr ? usr.phone_verified_at : null, firebase_verified_at: usr ? usr.firebase_verified_at : null };
  if (app_profile.personal && app_profile.personal.id_number && !sens) app_profile.personal = { ...app_profile.personal, id_number: maskDoc(app_profile.personal.id_number), id_number_masked: true };   // full number only for roles that may see sensitive customer data
  return { ...cu, email: cu.email || email, country: cu.country || country, app_profile, profile, kyc: kyc ? { ...kyc, data: sens ? js(kyc.data) : null } : null, credit_status: creditStatus(cr), addresses,
    counts: { bookings: await cnt('bookings'), shipments: await cnt('shipments'), invoices: await cnt('invoices'), documents: await cnt('customer_documents') } };
}
const creditStatus = (cr) => (!cr ? 'None' : (cr.status === 'Active' ? 'Approved' : cr.status));
const ST_SQL = "CASE WHEN a.id IS NULL THEN 'None' WHEN a.status = 'Active' THEN 'Approved' ELSE a.status END";
async function listCustomers(qs, forcedType, c) {
  const w = ['c.deleted_at IS NULL']; const p = {}; const type = forcedType || qs.customer_type;
  if (type && TYPES.includes(type)) { w.push('c.customer_type = :ty'); p.ty = type; }
  for (const [k, col] of [['country', 'c.country'], ['status', 'c.status'], ['kyc_status', 'c.kyc_status']]) if (str(qs[k])) { w.push(`${col} = :${k}`); p[k] = qs[k]; }
  if (str(qs.credit_status)) { w.push(`${ST_SQL} = :cs`); p.cs = qs.credit_status; }
  if (str(qs.search)) { w.push('(LOWER(c.name) LIKE :s OR LOWER(c.code) LIKE :s OR LOWER(c.email) LIKE :s OR c.phone LIKE :s OR LOWER(k.reg_no) LIKE :s)'); p.s = like(qs.search); }
  const pg = paging(qs, { created: 'c.created_at', name: 'c.name', code: 'c.code', status: 'c.status', kyc: 'c.kyc_status', country: 'c.country' }, 'created:desc');
  const from = 'FROM customers c LEFT JOIN credit_accounts a ON a.customer_id = c.id AND a.deleted_at IS NULL LEFT JOIN corporate_customers k ON k.customer_id = c.id AND k.deleted_at IS NULL LEFT JOIN individual_customers i ON i.customer_id = c.id AND i.deleted_at IS NULL';
  const [{ n }] = await rows(`SELECT COUNT(*) n ${from} WHERE ${w.join(' AND ')}`, p);
  const data = await rows(`SELECT c.id, c.code, c.name, c.customer_type, c.email, c.phone, c.country, c.city, c.status, c.kyc_status, ${ST_SQL} credit_status, c.created_at, c.account_manager, k.reg_no, k.industry, k.contact_person, i.first_name, i.last_name ${from} WHERE ${w.join(' AND ')} ORDER BY ${pg.order} LIMIT ${pg.per} OFFSET ${pg.off}`, p);
  const [k2] = await rows("SELECT COUNT(*) total, SUM(CASE WHEN status='Active' THEN 1 ELSE 0 END) active, SUM(CASE WHEN customer_type='Corporate' THEN 1 ELSE 0 END) corporate, SUM(CASE WHEN kyc_status NOT IN ('Verified') THEN 1 ELSE 0 END) kyc_open, SUM(CASE WHEN status IN ('Suspended','Restricted') THEN 1 ELSE 0 END) held FROM customers WHERE deleted_at IS NULL" + (type && TYPES.includes(type) ? ` AND customer_type = '${type}'` : ''));
  return { rows: data, meta: meta(n, pg), stats: { total: Number(k2.total), active: Number(k2.active || 0), corporate: Number(k2.corporate || 0), kyc_open: Number(k2.kyc_open || 0), held: Number(k2.held || 0) },
    filters: { countries: (await rows("SELECT DISTINCT country FROM customers WHERE deleted_at IS NULL AND country IS NOT NULL ORDER BY country")).map((r) => r.country), statuses: STATUSES, kyc_statuses: KYC_STATUSES, credit_statuses: ['None', 'Pending Approval', 'Approved', 'Rejected', 'Restricted', 'Expired'] } };
}
async function exportCsv(qs, c) {
  need(c, 'financial', 'export customer records'); const out = await listCustomers({ ...qs, page: 1, per_page: 100 });
  const all = out.rows; for (let p = 2; p <= out.meta.pages && p <= 50; p++) all.push(...(await listCustomers({ ...qs, page: p, per_page: 100 })).rows);
  const esc = (v) => { let s = v === null || v === undefined ? '' : String(v); if (/^[=+\-@]/.test(s)) s = `'${s}`; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const head = ['Customer ID', 'Name', 'Type', 'Email', 'Phone', 'Country', 'Status', 'KYC Status', 'Credit Status', 'Registered'];
  return [head.join(','), ...all.map((r) => [r.code, r.name, r.customer_type, r.email, r.phone, r.country, r.status, r.kyc_status, r.credit_status, ymd(r.created_at)].map(esc).join(','))].join('\n');
}
async function related(id, kind, qs) {
  const cu = await loadCustomer(id); const pg = paging(qs || {}, { id: 'id' }, 'id:desc'); const p = { i: cu.id };
  const Q = {
    bookings: ['bookings', 'id, number, service, origin, destination, pickup_date, amount, status, created_at'], shipments: ['shipments', 'id, number, service, origin, destination, eta, status, delivered_at, created_at'],
    invoices: ['invoices', 'id, number, issued_on, due_on, amount, paid, (amount - paid) balance'], payments: ['payments', 'id, number, invoice_id, method, amount, paid_on, status'], 'trade-orders': ['trade_orders', 'id, ref, direction, category, stage, origin_country, destination_country, cargo_value, currency'],
    inventory: ['inventory_items', 'id, sku, name, warehouse_id'], loads: ['marketplace_loads', 'id, number, status'],
  }[kind];
  if (!Q) throw err(404, 'Unknown section.');
  const soft = (await sq.getQueryInterface().describeTable(Q[0])).deleted_at ? ' AND deleted_at IS NULL' : '';
  const [{ n }] = await rows(`SELECT COUNT(*) n FROM ${Q[0]} WHERE customer_id = :i${soft}`, p);
  return { rows: await rows(`SELECT ${Q[1]} FROM ${Q[0]} WHERE customer_id = :i${soft} ORDER BY id DESC LIMIT ${pg.per} OFFSET ${pg.off}`, p), meta: meta(n, pg) };
}

// ── addresses ───────────────────────────────────────────────────────────────
async function addresses(id) { await loadCustomer(id); return rows('SELECT * FROM customer_addresses WHERE customer_id = :i AND deleted_at IS NULL ORDER BY is_default DESC, id', { i: id }); }
const KINDS = ['billing', 'delivery', 'both'];
async function saveAddress(id, aid, b, c) {
  b = b || {}; needWrite(c); const cu = await loadCustomer(id); const e = {}; const cur = aid ? await one('SELECT * FROM customer_addresses WHERE id = :a AND customer_id = :i AND deleted_at IS NULL', { a: aid, i: cu.id }) : null;
  if (aid && !cur) throw err(404, 'Address not found.');
  if (!cur && !str(b.line1)) e.line1 = 'Address line 1 is required.'; if (!cur && !str(b.city)) e.city = 'City is required.';
  if (b.kind !== undefined && !KINDS.includes(b.kind)) e.kind = 'Kind must be billing, delivery or both.';
  if (b.country && !/^[A-Za-z]{2}$/.test(String(b.country))) e.country = 'Use a 2-letter country code.'; fin(e);
  await sq.transaction(async (t) => {
    const v = { label: str(b.label, 60) || (cur && cur.label) || 'Address', kind: b.kind || (cur && cur.kind) || 'both', line1: str(b.line1, 190) || (cur && cur.line1), line2: b.line2 !== undefined ? str(b.line2, 190) : cur && cur.line2, city: str(b.city, 80) || (cur && cur.city),
      state: b.state !== undefined ? str(b.state, 80) : cur && cur.state, postal: b.postal_code !== undefined ? str(b.postal_code, 20) : cur && cur.postal_code, country: b.country ? String(b.country).toUpperCase() : (cur && cur.country) || 'CM' };
    const primary = b.is_default === true || b.is_default === 1 || b.is_default === 'true' || (!cur && !(await one('SELECT id FROM customer_addresses WHERE customer_id = :i AND deleted_at IS NULL', { i: cu.id }, t)));
    if (primary) await run('UPDATE customer_addresses SET is_default = :f WHERE customer_id = :i', { f: false, i: cu.id }, t);
    if (cur) await run('UPDATE customer_addresses SET label=:label, kind=:kind, line1=:line1, line2=:line2, city=:city, state=:state, postal_code=:postal, country=:country, is_default=:d, updated_at=:t WHERE id=:a', { ...v, d: primary || !!cur.is_default, t: now(), a: cur.id }, t);
    else await run('INSERT INTO customer_addresses (customer_id, label, kind, line1, line2, city, state, postal_code, country, is_default, created_at, updated_at) VALUES (:i,:label,:kind,:line1,:line2,:city,:state,:postal,:country,:d,:t,:t)', { ...v, i: cu.id, d: primary, t: now() }, t);
    await audit(t, { entity: 'account', customer_id: cu.id, action: cur ? 'Address updated' : 'Address added', remarks: `${v.label}: ${v.line1}, ${v.city}${primary ? ' (primary)' : ''}` }, c);
  });
  return addresses(id);
}

// ── corporate ───────────────────────────────────────────────────────────────
const corp = async (id) => { const cu = await loadCustomerOfType(id, 'Corporate'); const k = await one('SELECT * FROM corporate_customers WHERE customer_id = :i AND deleted_at IS NULL', { i: cu.id }); if (!k) throw err(404, 'Corporate profile not found.'); return { cu, k }; };
async function corporateOverview(id, c) {
  const { cu, k } = await corp(id); const g = await getCustomer(cu.id, c);
  return { ...g, accounts: await listAccounts(id), branches: await listBranches(id), contacts: await listContacts(id), activity: (await auditLogs(cu.id, { per_page: 15 })).rows, fin: can(c && c.user, 'financial') ? await financialSummary(cu.id) : null, corporate_id: k.id };
}
async function listAccounts(id) { const { k } = await corp(id); return (await rows('SELECT * FROM corporate_accounts WHERE corporate_id = :i AND deleted_at IS NULL ORDER BY id', { i: k.id })).map((a) => ({ ...a, permissions: js(a.permissions) || [] })); }
function accountVals(b, cur) {
  const e = {}; const g = (k, d) => (b[k] !== undefined ? b[k] : (cur ? cur[k] : d));
  const v = { name: str(g('name'), 190), type: g('type', 'Primary'), parent: str(g('parent_company'), 190), mgr: str(g('account_manager'), 120), status: g('status', 'Active'), ba: str(g('billing_address')), bc: str(g('billing_contact'), 120), be: str(g('billing_email'), 190), terms: g('payment_terms', 'Net 30'), limit: num(g('credit_limit', 0)), cur: String(g('currency', 'XAF') || 'XAF').toUpperCase() };
  if (!v.name) e.name = 'Account name is required.'; if (!ACCOUNT_TYPES.includes(v.type)) e.type = `Account type must be one of: ${ACCOUNT_TYPES.join(', ')}.`;
  if (!['Active', 'Inactive', 'Suspended'].includes(v.status)) e.status = 'Invalid status.'; if (!Object.keys(TERMS).includes(v.terms)) e.payment_terms = `Payment terms must be one of: ${Object.keys(TERMS).join(', ')}.`;
  if (v.limit < 0) e.credit_limit = 'Credit limit cannot be negative.'; if (!/^[A-Z]{3}$/.test(v.cur)) e.currency = 'Use a 3-letter currency code.'; if (v.be && !isEmail(v.be)) e.billing_email = 'Enter a valid email.';
  const perms = b.permissions !== undefined ? [].concat(b.permissions || []).map(String) : (cur ? js(cur.permissions) || [] : []); if (perms.some((p) => !PERMS.includes(p))) e.permissions = `Permissions must be from: ${PERMS.join(', ')}.`;
  fin(e); return { ...v, perms: jstr(perms) };
}
async function saveAccount(id, aid, b, c) {
  b = b || {}; needWrite(c); const { cu, k } = await corp(id); const cur = aid ? await one('SELECT * FROM corporate_accounts WHERE id = :a AND corporate_id = :k AND deleted_at IS NULL', { a: aid, k: k.id }) : null;
  if (aid && !cur) throw err(404, 'Corporate account not found for this customer.');
  const v = accountVals(b, cur);
  if (v.type === 'Primary' && (await one("SELECT id FROM corporate_accounts WHERE corporate_id = :k AND type = 'Primary' AND deleted_at IS NULL AND id <> :a", { k: k.id, a: aid || 0 }))) throw err(409, 'This corporate customer already has a primary account.', { type: 'Only one primary account is allowed.' });
  if (await one('SELECT id FROM corporate_accounts WHERE corporate_id = :k AND LOWER(name) = :n AND deleted_at IS NULL AND id <> :a', { k: k.id, n: v.name.toLowerCase(), a: aid || 0 })) throw err(409, 'An account with this name already exists.', { name: 'Duplicate account name.' });
  let ref;
  await sq.transaction(async (t) => {
    if (cur) { ref = cur.ref; await run('UPDATE corporate_accounts SET name=:name,type=:type,parent_company=:parent,account_manager=:mgr,status=:status,billing_address=:ba,billing_contact=:bc,billing_email=:be,payment_terms=:terms,credit_limit=:limit,currency=:cur,permissions=:perms,updated_at=:t WHERE id=:a', { ...v, t: now(), a: cur.id }, t); }
    else { ref = await nextRef('corporate_accounts', 'CA', t); await run('INSERT INTO corporate_accounts (ref,corporate_id,name,type,parent_company,account_manager,status,billing_address,billing_contact,billing_email,payment_terms,credit_limit,currency,permissions,created_at,updated_at) VALUES (:ref,:k,:name,:type,:parent,:mgr,:status,:ba,:bc,:be,:terms,:limit,:cur,:perms,:t,:t)', { ...v, ref, k: k.id, t: now() }, t); }
    if (v.mgr && b.account_manager !== undefined) await run('UPDATE customers SET account_manager = :m, updated_at = :t WHERE id = :i', { m: v.mgr, t: now(), i: cu.id }, t);
    await audit(t, { entity: 'account', customer_id: cu.id, action: cur ? `Corporate account ${ref} updated` : `Corporate account ${ref} created`, remarks: v.name }, c);
  });
  return getAccount(null, ref);
}
async function getAccount(aid, ref) {
  const a = await one(`SELECT a.*, c.id customer_id, c.code customer_code, c.name customer_name FROM corporate_accounts a JOIN corporate_customers k ON k.id = a.corporate_id JOIN customers c ON c.id = k.customer_id WHERE a.deleted_at IS NULL AND ${ref ? 'a.ref = :v' : 'a.id = :v'}`, { v: ref || (/^\d+$/.test(String(aid)) ? aid : 0) });
  if (!a) throw err(404, 'Corporate account not found.');
  const hist = await rows("SELECT action, remarks, actor_name, created_at FROM customer_audit_logs WHERE customer_id = :i AND entity = 'account' AND action LIKE :l ORDER BY id DESC LIMIT 30", { i: a.customer_id, l: `%${a.ref}%` });
  return { ...a, permissions: js(a.permissions) || [], history: hist };
}
async function listBranches(id) { const { k } = await corp(id); return rows('SELECT * FROM corporate_branches WHERE corporate_id = :i AND deleted_at IS NULL ORDER BY id', { i: k.id }); }
async function saveBranch(id, bid, b, c) {
  b = b || {}; needWrite(c); let k; let cur = null;
  if (bid) { cur = await one('SELECT * FROM corporate_branches WHERE id = :b AND deleted_at IS NULL', { b: /^\d+$/.test(String(bid)) ? bid : 0 }); if (!cur) throw err(404, 'Branch not found.'); k = await one('SELECT * FROM corporate_customers WHERE id = :i', { i: cur.corporate_id }); } else k = (await corp(id)).k;
  const g = (x) => (b[x] !== undefined ? b[x] : cur ? cur[x] : null); const e = {};
  if (!str(g('name'))) e.name = 'Branch name is required.'; if (str(g('email')) && !isEmail(g('email'))) e.email = 'Enter a valid email.'; if (g('status') && !['Active', 'Inactive'].includes(g('status'))) e.status = 'Status must be Active or Inactive.'; fin(e);
  let code = str(g('code'), 20); const nm = (await one('SELECT COUNT(*) n FROM corporate_branches WHERE corporate_id = :k', { k: k.id })).n;
  if (!code) code = `BR-${String(Number(nm) + 1).padStart(3, '0')}`;
  if (await one('SELECT id FROM corporate_branches WHERE corporate_id = :k AND LOWER(code) = :c AND id <> :b AND deleted_at IS NULL', { k: k.id, c: code.toLowerCase(), b: cur ? cur.id : 0 })) throw err(409, 'A branch with this code already exists.', { code: 'Duplicate branch code.' });
  const v = { code, name: str(g('name'), 190), address: str(g('address')), country: str(g('country'), 60), state: str(g('state'), 80), city: str(g('city'), 80), manager: str(g('manager'), 120), email: lc(g('email')), phone: str(g('phone'), 40), status: g('status') || 'Active' };
  const cu = await one('SELECT customer_id FROM corporate_customers WHERE id = :k', { k: k.id });
  await sq.transaction(async (t) => {
    if (cur) await run('UPDATE corporate_branches SET code=:code,name=:name,address=:address,country=:country,state=:state,city=:city,manager=:manager,email=:email,phone=:phone,status=:status,updated_at=:t WHERE id=:b', { ...v, t: now(), b: cur.id }, t);
    else await run('INSERT INTO corporate_branches (corporate_id,code,name,address,country,state,city,manager,email,phone,status,created_at,updated_at) VALUES (:k,:code,:name,:address,:country,:state,:city,:manager,:email,:phone,:status,:t,:t)', { ...v, k: k.id, t: now() }, t);
    await audit(t, { entity: 'account', customer_id: cu.customer_id, action: cur ? `Branch ${code} updated${cur.status !== v.status ? ' (' + v.status + ')' : ''}` : `Branch ${code} added`, remarks: v.name }, c);
  });
  return one('SELECT * FROM corporate_branches WHERE corporate_id = :k AND code = :c AND deleted_at IS NULL', { k: k.id, c: code });
}
async function listContacts(id) { const { k } = await corp(id); return (await rows('SELECT ct.*, b.name branch_name FROM corporate_contacts ct LEFT JOIN corporate_branches b ON b.id = ct.branch_id WHERE ct.corporate_id = :i AND ct.deleted_at IS NULL ORDER BY ct.id', { i: k.id })).map((x) => ({ ...x, permissions: js(x.permissions) || [] })); }
async function saveContact(id, cid, b, c) {
  b = b || {}; needWrite(c); let k; let cur = null;
  if (cid) { cur = await one('SELECT * FROM corporate_contacts WHERE id = :b AND deleted_at IS NULL', { b: /^\d+$/.test(String(cid)) ? cid : 0 }); if (!cur) throw err(404, 'Contact not found.'); k = await one('SELECT * FROM corporate_customers WHERE id = :i', { i: cur.corporate_id }); } else k = (await corp(id)).k;
  const g = (x) => (b[x] !== undefined ? b[x] : cur ? cur[x] : null); const e = {};
  if (!str(g('name'))) e.name = 'Contact name is required.'; if (!str(g('email')) || !isEmail(g('email'))) e.email = 'A valid email is required.'; const lvl = g('auth_level') || 'Viewer'; if (!AUTH_LEVELS.includes(lvl)) e.auth_level = `Authorization level must be one of: ${AUTH_LEVELS.join(', ')}.`;
  const perms = b.permissions !== undefined ? [].concat(b.permissions || []).map(String) : (cur ? js(cur.permissions) || [] : []); if (perms.some((p) => !PERMS.includes(p))) e.permissions = `Permissions must be from: ${PERMS.join(', ')}.`;
  if (g('branch_id') && !(await one('SELECT id FROM corporate_branches WHERE id = :b AND corporate_id = :k AND deleted_at IS NULL', { b: g('branch_id'), k: k.id }))) e.branch_id = 'Branch does not belong to this corporate customer.'; fin(e);
  if (await one('SELECT id FROM corporate_contacts WHERE corporate_id = :k AND LOWER(email) = :e AND id <> :b AND deleted_at IS NULL', { k: k.id, e: lc(g('email')), b: cur ? cur.id : 0 })) throw err(409, 'A contact with this email already exists.', { email: 'Duplicate contact email.' });
  const v = { name: str(g('name'), 120), des: str(g('designation'), 80), email: lc(g('email')), phone: str(g('phone'), 40), dep: str(g('department'), 80), lvl, perms: jstr(perms), br: g('branch_id') || null, st: g('status') || 'Active' };
  const cu = await one('SELECT customer_id FROM corporate_customers WHERE id = :k', { k: k.id });
  await sq.transaction(async (t) => {
    if (cur) await run('UPDATE corporate_contacts SET name=:name,designation=:des,email=:email,phone=:phone,department=:dep,auth_level=:lvl,permissions=:perms,branch_id=:br,status=:st,updated_at=:t WHERE id=:b', { ...v, t: now(), b: cur.id }, t);
    else await run('INSERT INTO corporate_contacts (corporate_id,branch_id,name,designation,email,phone,department,auth_level,permissions,status,created_at,updated_at) VALUES (:k,:br,:name,:des,:email,:phone,:dep,:lvl,:perms,:st,:t,:t)', { ...v, k: k.id, t: now() }, t);
    await audit(t, { entity: 'account', customer_id: cu.customer_id, action: cur ? 'Authorized contact updated' : 'Authorized contact added', remarks: `${v.name} (${lvl})` }, c);
  });
  return (await listContacts(cu.customer_id)).find((x) => x.email === v.email);
}
async function assignManager(id, b, c) {
  needWrite(c); const cu = await loadCustomer(id); if (!str(b.account_manager)) throw err(422, 'Account manager is required.', { account_manager: 'Required.' });
  await sq.transaction(async (t) => { await run('UPDATE customers SET account_manager=:m, updated_at=:t WHERE id=:i', { m: str(b.account_manager, 120), t: now(), i: cu.id }, t); await audit(t, { entity: 'account', customer_id: cu.id, action: 'Account manager assigned', remarks: str(b.account_manager, 120) }, c); });
  return getCustomer(id, c);
}

// ── KYC ─────────────────────────────────────────────────────────────────────
async function kycRecord(cu, t) {
  let k = await one('SELECT * FROM customer_kyc_records WHERE customer_id = :i', { i: cu.id }, t);
  if (!k) { await run("INSERT INTO customer_kyc_records (customer_id, status, jurisdiction, created_at, updated_at) VALUES (:i, 'Not Submitted', :j, :t, :t)", { i: cu.id, j: cu.country, t: now() }, t); k = await one('SELECT * FROM customer_kyc_records WHERE customer_id = :i', { i: cu.id }, t); }
  return k;
}
const docState = (d) => (!d ? null : d.status === 'Verified' && d.expires_on && String(d.expires_on).slice(0, 10) < today() ? 'Expired' : (d.status === 'Pending' ? 'Uploaded' : d.status));
async function checklist(cu) {
  const rq = requirements(cu.customer_type, cu.country); const docs = await rows('SELECT * FROM customer_documents WHERE customer_id = :i AND deleted_at IS NULL AND file_path IS NOT NULL ORDER BY id DESC', { i: cu.id });
  const items = [...rq.required.map((k) => [k, true]), ...rq.optional.map((k) => [k, false])].map(([k, required]) => {
    const d = docs.find((x) => x.doc_type === k); const st = docState(d);
    return { doc_type: k, label: DOC_LABELS[k] || k, required, document_id: d ? d.id : null, status: st || (required ? 'Pending Upload' : 'Not Applicable'), expires_on: d ? ymd(d.expires_on) : null };
  });
  const req = items.filter((i) => i.required); const ok = req.filter((i) => i.status === 'Verified').length;
  return { items, required_total: req.length, required_verified: ok, compliant: ok === req.length, issues: items.filter((i) => ['Expired', 'Rejected'].includes(i.status)).length };
}
async function getKyc(id, c) {
  const cu = await loadCustomer(id); const k = await kycRecord(cu); const sens = !c || can(c.user, 'sensitive');
  return { customer: { id: cu.id, code: cu.code, name: cu.name, customer_type: cu.customer_type, country: cu.country }, record: { ...k, data: sens ? js(k.data) : null }, next: KYC_NEXT[k.status] || [], compliance: await checklist(cu),
    history: await rows("SELECT action, from_status, to_status, remarks, actor_name, created_at FROM customer_audit_logs WHERE customer_id = :i AND entity = 'kyc' ORDER BY id DESC", { i: cu.id }) };
}
async function kycMove(id, to, c, o = {}) {
  const cu = await loadCustomer(id); let from;
  await sq.transaction(async (t) => {
    const k = await kycRecord(cu, t); from = k.status; if (!(KYC_NEXT[from] || []).includes(to)) throw err(409, `KYC cannot move from "${from}" to "${to}".`);
    if (o.before) await o.before(k, t);
    const set = { status: to, remarks: o.remarks === undefined ? k.remarks : str(o.remarks, 500), t: now(), i: cu.id, sub: to === 'Pending' ? now() : k.submitted_at, vb: k.verified_by, va: k.verified_at, ex: k.expires_on };
    if (to === 'Verified') { const u = actor(c); set.vb = u.name; set.va = now(); set.ex = o.expires_on; } else if (['Rejected', 'Expired'].includes(to)) { set.vb = actor(c).name; set.va = now(); }
    await run('UPDATE customer_kyc_records SET status=:status, remarks=:remarks, submitted_at=:sub, verified_by=:vb, verified_at=:va, expires_on=:ex, updated_at=:t WHERE customer_id=:i', set, t);
    await run('UPDATE customers SET kyc_status=:s, updated_at=:t WHERE id=:i', { s: to, t: now(), i: cu.id }, t);
    await audit(t, { entity: 'kyc', customer_id: cu.id, action: o.action || `KYC ${to}`, from, to, remarks: o.remarks }, c);
  });
  return getKyc(id, c);
}
async function submitKyc(id, b, c) {
  b = b || {}; needWrite(c); const cu = await loadCustomer(id); const e = {}; const d = b.data || b;
  if (cu.customer_type === 'Individual') { if (!str(d.id_doc_type)) e.id_doc_type = 'Identity document type is required.'; if (!str(d.id_doc_number)) e.id_doc_number = 'Identity document number is required.'; }
  else { if (!str(d.representative_name)) e.representative_name = 'Authorized representative name is required.'; if (!str(d.representative_id_number)) e.representative_id_number = 'Authorized representative ID number is required.'; if (requirements('Corporate', cu.country).required.includes('beneficial_ownership') && !str(d.beneficial_owners)) e.beneficial_owners = 'Beneficial ownership information is required in this jurisdiction.'; }
  fin(e);
  const allow = ['id_doc_type', 'id_doc_number', 'address_proof', 'tax_id', 'representative_name', 'representative_id_number', 'representative_designation', 'beneficial_owners', 'licences'];
  const data = {}; for (const k of allow) if (d[k] !== undefined) data[k] = str(d[k], 500);
  const k0 = await kycRecord(cu);
  if (k0.status === 'Pending' || k0.status === 'Under Review') { await run('UPDATE customer_kyc_records SET data=:d, updated_at=:t WHERE customer_id=:i', { d: jstr({ ...(js(k0.data) || {}), ...data }), t: now(), i: cu.id }); await audit(null, { entity: 'kyc', customer_id: cu.id, action: 'KYC details updated', from: k0.status, to: k0.status }, c); return getKyc(id, c); }
  const r = await kycMove(id, 'Pending', c, { action: k0.status === 'Rejected' || k0.status === 'Expired' || k0.status === 'Additional Information Required' ? 'KYC re-submitted' : 'KYC submitted', before: async (k, t) => { await run('UPDATE customer_kyc_records SET data=:d WHERE customer_id=:i', { d: jstr({ ...(js(k.data) || {}), ...data }), i: cu.id }, t); } });
  await notify(cu.id, 'kyc', 'KYC pending', 'Your KYC submission was received and is pending review.'); return r;
}
const startKyc = (id, c) => { need(c, 'kyc', 'review KYC'); return kycMove(id, 'Under Review', c, { action: 'KYC review started' }); };
async function verifyKyc(id, b, c) {
  need(c, 'kyc', 'verify KYC'); b = b || {}; if (b.expires_on && !isDate(b.expires_on)) throw err(422, 'Invalid expiry date.', { expires_on: 'Invalid date.' });
  const cu = await loadCustomer(id); const cl = await checklist(cu); const exp = b.expires_on ? ymd(b.expires_on) : ymd(new Date(Date.now() + 730 * 86400000));
  if (exp <= today()) throw err(422, 'The KYC expiry date must be in the future.', { expires_on: 'Must be in the future.' });
  const r = await kycMove(id, 'Verified', c, { action: 'KYC verified', remarks: b.remarks, expires_on: exp, before: async () => { const miss = cl.items.filter((i) => i.required && i.status !== 'Verified'); if (miss.length) throw err(422, `Required documents are not verified: ${miss.map((m) => m.label).join(', ')}.`, { documents: miss.map((m) => `${m.label}: ${m.status}`) }); } });
  await notify(cu.id, 'kyc', 'KYC verified', 'Your identity verification is complete.'); return r;
}
async function rejectKyc(id, b, c) { need(c, 'kyc', 'reject KYC'); if (!str((b || {}).remarks)) throw err(422, 'Rejection remarks are required.', { remarks: 'Required.' }); const r = await kycMove(id, 'Rejected', c, { action: 'KYC rejected', remarks: b.remarks }); await notify(Number(id), 'kyc', 'KYC rejected', String(b.remarks).slice(0, 200)); return r; }
async function kycInfo(id, b, c) { need(c, 'kyc', 'request KYC information'); if (!str((b || {}).message)) throw err(422, 'Describe the information required.', { message: 'Required.' }); const r = await kycMove(id, 'Additional Information Required', c, { action: 'Additional information requested', remarks: b.message }); await notify(Number(id), 'kyc', 'Additional information required', String(b.message).slice(0, 200)); return r; }
async function kycQueue(qs) {
  const w = ['c.deleted_at IS NULL']; const p = {}; if (str(qs.status)) { w.push('k.status = :s'); p.s = qs.status; } if (str(qs.customer_type)) { w.push('c.customer_type = :ty'); p.ty = qs.customer_type; }
  if (str(qs.search)) { w.push('(LOWER(c.name) LIKE :q OR LOWER(c.code) LIKE :q)'); p.q = like(qs.search); }
  const pg = paging(qs, { updated: 'k.updated_at', name: 'c.name', status: 'k.status' }, 'updated:desc');
  const from = 'FROM customer_kyc_records k JOIN customers c ON c.id = k.customer_id';
  const [{ n }] = await rows(`SELECT COUNT(*) n ${from} WHERE ${w.join(' AND ')}`, p);
  const sc = await rows(`SELECT k.status, COUNT(*) n FROM customer_kyc_records k JOIN customers c ON c.id = k.customer_id WHERE c.deleted_at IS NULL GROUP BY k.status`);
  return { rows: await rows(`SELECT c.id, c.code, c.name, c.customer_type, c.country, k.status, k.remarks, k.verified_by, k.verified_at, k.expires_on, k.submitted_at ${from} WHERE ${w.join(' AND ')} ORDER BY ${pg.order} LIMIT ${pg.per} OFFSET ${pg.off}`, p), meta: meta(n, pg), counts: Object.fromEntries(sc.map((r) => [r.status, Number(r.n)])) };
}

// ── documents ───────────────────────────────────────────────────────────────
const root = () => require('../controllers/Api/CustomerDocumentController').ROOT();
const MIMES = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png' };
const dDto = (d) => ({ id: d.id, customer_id: d.customer_id, customer_code: d.customer_code, customer_name: d.customer_name, corporate_account_id: d.corporate_account_id, doc_type: d.doc_type, label: DOC_LABELS[d.doc_type] || d.doc_type, doc_number: d.doc_number, issuing_authority: d.issuing_authority, issue_date: ymd(d.issue_date), expires_on: ymd(d.expires_on),
  status: docState(d), raw_status: d.status, has_file: !!d.file_path, original_name: d.original_name, mime: d.mime, size: d.size, verified_by: d.verified_by_name, verified_at: d.verified_at, remarks: d.remarks || d.reject_reason, reject_reason: d.reject_reason, uploaded_on: ymd(d.uploaded_on) });
const DCOLS = 'd.*, c.code customer_code, c.name customer_name';
async function listDocuments(qs, customerId) {
  if (customerId) await loadCustomer(customerId);
  const w = ['d.deleted_at IS NULL']; const p = {}; const cid = customerId || qs.customer_id; if (cid) { w.push('d.customer_id = :c'); p.c = /^\d+$/.test(String(cid)) ? cid : 0; }
  if (str(qs.doc_type)) { w.push('d.doc_type = :dt'); p.dt = qs.doc_type; } if (str(qs.search)) { w.push('(LOWER(c.name) LIKE :s OR LOWER(c.code) LIKE :s OR LOWER(d.doc_number) LIKE :s)'); p.s = like(qs.search); }
  if (str(qs.status)) { if (qs.status === 'Expired') w.push("(d.status = 'Expired' OR (d.status = 'Verified' AND d.expires_on < :today))"); else if (qs.status === 'Uploaded') w.push("d.status IN ('Pending','Uploaded')"); else { w.push('d.status = :st'); p.st = qs.status; } p.today = today(); }
  if (qs.expiring) { w.push('d.expires_on IS NOT NULL AND d.expires_on >= :today AND d.expires_on <= :lim'); p.today = today(); p.lim = ymd(new Date(Date.now() + num(qs.expiring, 30) * 86400000)); }
  const pg = paging(qs, { uploaded: 'd.id', expiry: 'd.expires_on', type: 'd.doc_type', status: 'd.status' }, 'uploaded:desc'); const from = 'FROM customer_documents d JOIN customers c ON c.id = d.customer_id';
  const [{ n }] = await rows(`SELECT COUNT(*) n ${from} WHERE ${w.join(' AND ')}`, p);
  const [k] = await rows("SELECT COUNT(*) total, SUM(CASE WHEN status IN ('Pending','Uploaded') THEN 1 ELSE 0 END) uploaded, SUM(CASE WHEN status='Verified' THEN 1 ELSE 0 END) verified, SUM(CASE WHEN status='Rejected' THEN 1 ELSE 0 END) rejected, SUM(CASE WHEN expires_on IS NOT NULL AND expires_on < :t THEN 1 ELSE 0 END) expired, SUM(CASE WHEN expires_on >= :t AND expires_on <= :l THEN 1 ELSE 0 END) expiring FROM customer_documents WHERE deleted_at IS NULL AND file_path IS NOT NULL", { t: today(), l: ymd(new Date(Date.now() + 30 * 86400000)) });
  return { rows: (await rows(`SELECT ${DCOLS} ${from} WHERE ${w.join(' AND ')} ORDER BY ${pg.order} LIMIT ${pg.per} OFFSET ${pg.off}`, p)).map(dDto), meta: meta(n, pg), stats: { total: Number(k.total), uploaded: Number(k.uploaded || 0), verified: Number(k.verified || 0), rejected: Number(k.rejected || 0), expired: Number(k.expired || 0), expiring: Number(k.expiring || 0) }, doc_types: DOC_LABELS };
}
async function loadDoc(id, t) { const d = /^\d+$/.test(String(id)) ? await one(`SELECT ${DCOLS} FROM customer_documents d JOIN customers c ON c.id = d.customer_id WHERE d.id = :i AND d.deleted_at IS NULL`, { i: id }, t) : null; if (!d) throw err(404, 'Document not found.'); return d; }
const getDocument = async (id, c) => { const d = await loadDoc(id); const history = await rows("SELECT action, from_status, to_status, remarks, actor_name, created_at FROM customer_audit_logs WHERE entity = 'document' AND entity_id = :i ORDER BY id DESC", { i: d.id }); return { ...dDto(d), history, can_download: can(c && c.user, 'sensitive') }; };
function checkFile(file) {
  if (!file || !file.buffer || !file.size) throw err(422, 'A file is required.', { file: 'Choose a file to upload.' });
  if (!MIMES[file.mimetype]) throw err(422, 'Only PDF, JPG and PNG files are accepted.', { file: 'Unsupported file type.' }); if (file.size > 10 * 1024 * 1024) throw err(422, 'The file must be 10 MB or smaller.', { file: 'File too large.' });
  const h = file.buffer.subarray(0, 4); const ok = (file.mimetype === 'application/pdf' && h.toString('latin1') === '%PDF') || (file.mimetype === 'image/png' && h[0] === 0x89 && h[1] === 0x50) || (file.mimetype === 'image/jpeg' && h[0] === 0xff && h[1] === 0xd8);
  if (!ok) throw err(422, 'The file content does not match its type.', { file: 'Corrupt or mislabelled file.' });
}
const saveFile = (cid, file) => { const rel = path.join('customers', String(cid), `${crypto.randomBytes(12).toString('hex')}.${MIMES[file.mimetype]}`); const abs = path.join(root(), rel); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, file.buffer); return rel; };
function docFields(b, cur) {
  const e = {}; const g = (k) => (b[k] !== undefined ? b[k] : cur ? cur[k] : null);
  if (!isDate(g('issue_date'))) e.issue_date = 'Invalid date.'; if (!isDate(g('expires_on'))) e.expires_on = 'Invalid date.';
  if (g('issue_date') && g('expires_on') && ymd(g('expires_on')) < ymd(g('issue_date'))) e.expires_on = 'Expiry date cannot be before the issue date.'; fin(e);
  return { dn: str(g('doc_number'), 60), ia: str(g('issuing_authority'), 120), idt: ymd(g('issue_date')), ex: ymd(g('expires_on')), rm: str(g('remarks'), 500), ca: g('corporate_account_id') || null };
}
async function uploadDocument(id, b, file, c) {
  b = b || {}; needWrite(c); const cu = await loadCustomer(id); const e = {};
  if (!DOC_LABELS[b.doc_type]) e.doc_type = 'Choose a valid document type.'; else if (cu.customer_type === 'Individual' && REQUIREMENTS.Corporate.required.concat(REQUIREMENTS.Corporate.optional).includes(b.doc_type) && !['other', 'tax_document'].includes(b.doc_type)) e.doc_type = 'This document type applies to corporate customers only.';
  fin(e); const f = docFields(b, null); checkFile(file);
  if (b.corporate_account_id && !(await one('SELECT a.id FROM corporate_accounts a JOIN corporate_customers k ON k.id = a.corporate_id WHERE a.id = :a AND k.customer_id = :c', { a: b.corporate_account_id, c: cu.id }))) throw err(422, 'The corporate account does not belong to this customer.', { corporate_account_id: 'Invalid account.' });
  const existing = await one("SELECT id FROM customer_documents WHERE customer_id = :c AND doc_type = :t AND deleted_at IS NULL AND file_path IS NOT NULL AND status <> 'Rejected' AND status <> 'Expired' AND (doc_type <> 'other')", { c: cu.id, t: b.doc_type });
  if (existing) throw err(409, 'This document type is already uploaded. Use Replace to upload a new version.', { doc_type: 'Already uploaded.', document_id: existing.id });
  const rel = saveFile(cu.id, file); let docId;
  await sq.transaction(async (t) => {
    await run('INSERT INTO customer_documents (doc_type, customer_id, uploaded_on, expires_on, file_path, original_name, mime, size, status, doc_number, issuing_authority, issue_date, remarks, corporate_account_id, created_at, updated_at) VALUES (:dt,:c,:up,:ex,:fp,:on,:mi,:sz,\'Pending\',:dn,:ia,:idt,:rm,:ca,:t,:t)',
      { dt: b.doc_type, c: cu.id, up: today(), ex: f.ex, fp: rel, on: String(file.originalname || 'document').replace(/[^\w. -]/g, '_').slice(0, 190), mi: file.mimetype, sz: file.size, dn: f.dn, ia: f.ia, idt: f.idt, rm: f.rm, ca: f.ca, t: now() }, t);
    docId = (await one('SELECT id FROM customer_documents WHERE file_path = :p', { p: rel }, t)).id;
    await audit(t, { entity: 'document', entity_id: docId, customer_id: cu.id, action: 'Document uploaded', to: 'Uploaded', remarks: DOC_LABELS[b.doc_type] }, c);
  });
  return getDocument(docId, c);
}
async function replaceDocument(docId, b, file, c) {
  b = b || {}; needWrite(c); const d = await loadDoc(docId); const f = docFields(b, d); checkFile(file); if (d.status === 'Verified' && !can(c.user, 'kyc')) throw err(403, 'Only reviewers can replace a verified document.');
  const rel = saveFile(d.customer_id, file);
  await sq.transaction(async (t) => {
    await run('UPDATE customer_documents SET file_path=:fp, original_name=:on, mime=:mi, size=:sz, status=\'Pending\', reject_reason=NULL, verified_by=NULL, verified_by_name=NULL, verified_at=NULL, doc_number=:dn, issuing_authority=:ia, issue_date=:idt, expires_on=:ex, remarks=:rm, uploaded_on=:up, updated_at=:t WHERE id=:i',
      { fp: rel, on: String(file.originalname || 'document').replace(/[^\w. -]/g, '_').slice(0, 190), mi: file.mimetype, sz: file.size, dn: f.dn, ia: f.ia, idt: f.idt, ex: f.ex, rm: f.rm, up: today(), t: now(), i: d.id }, t);
    await audit(t, { entity: 'document', entity_id: d.id, customer_id: d.customer_id, action: 'Document replaced', from: docState(d), to: 'Uploaded', remarks: b.reason }, c);
  });
  try { fs.unlinkSync(path.join(root(), d.file_path)); } catch (e) { /* old file may be gone */ }
  return getDocument(docId, c);
}
async function docMove(docId, to, from, c, o) {
  need(c, 'kyc', 'review documents'); const d = await loadDoc(docId); const cur = docState(d); if (!d.file_path) throw err(409, 'No file has been uploaded for this document.');
  if (!from.includes(cur)) throw err(409, `A document that is ${cur} cannot be set to ${to}.`);
  if (to === 'Verified' && d.expires_on && ymd(d.expires_on) <= today()) throw err(422, 'An expired document cannot be verified. Ask the customer for a current document.', { expires_on: 'Document is expired.' });
  const u = actor(c);
  await sq.transaction(async (t) => {
    await run('UPDATE customer_documents SET status=:s, reject_reason=:r, verified_by=:vb, verified_by_name=:vn, verified_at=:va, updated_at=:t WHERE id=:i', { s: to, r: to === 'Rejected' ? str(o.remarks, 255) : null, vb: to === 'Verified' ? u.id : null, vn: to === 'Verified' || to === 'Rejected' ? u.name : null, va: to === 'Verified' || to === 'Rejected' ? now() : null, t: now(), i: d.id }, t);
    await audit(t, { entity: 'document', entity_id: d.id, customer_id: d.customer_id, action: o.action, from: cur, to, remarks: o.remarks }, c);
  });
  if (to === 'Rejected') await notify(d.customer_id, 'document', 'Document rejected', `${DOC_LABELS[d.doc_type] || d.doc_type}: ${String(o.remarks).slice(0, 180)}`);
  return getDocument(docId, c);
}
const reviewDoc = (id, c) => docMove(id, 'Under Review', ['Uploaded', 'Rejected'], c, { action: 'Document review started' });
const verifyDoc = (id, b, c) => docMove(id, 'Verified', ['Uploaded', 'Under Review'], c, { action: 'Document verified', remarks: (b || {}).remarks });
function rejectDoc(id, b, c) { if (!str((b || {}).reason)) throw err(422, 'A rejection reason is required.', { reason: 'Required.' }); return docMove(id, 'Rejected', ['Uploaded', 'Under Review', 'Verified'], c, { action: 'Document rejected', remarks: b.reason }); }
function correctionDoc(id, b, c) { if (!str((b || {}).message)) throw err(422, 'Describe the correction required.', { message: 'Required.' }); return docMove(id, 'Rejected', ['Uploaded', 'Under Review', 'Verified'], c, { action: 'Correction requested', remarks: `Correction requested: ${b.message}` }); }
async function downloadDocument(docId, c) {
  if (!c || !can(c.user, 'sensitive')) throw err(403, 'You do not have permission to access customer identity documents.');
  const d = await loadDoc(docId); const abs = d.file_path ? path.join(root(), d.file_path) : null; if (!abs || !fs.existsSync(abs)) throw err(404, 'The file is no longer available.');
  await audit(null, { entity: 'document', entity_id: d.id, customer_id: d.customer_id, action: 'Document downloaded' }, c);
  return { abs, name: d.original_name || 'document', mime: d.mime || 'application/octet-stream' };
}
async function compliance(id) { const cu = await loadCustomer(id); const cl = await checklist(cu); return { customer: { id: cu.id, code: cu.code, name: cu.name, customer_type: cu.customer_type, country: cu.country }, ...cl, kyc_status: cu.kyc_status }; }

/** Marks documents/KYC past expiry as Expired and sends expiry / payment-due notices (each at most once per day). Safe to call repeatedly. */
async function sweep(c) {
  let docs = 0; let kyc = 0; let alerts = 0; const t0 = today();
  for (const d of await rows("SELECT d.id, d.customer_id, d.doc_type FROM customer_documents d WHERE d.deleted_at IS NULL AND d.status IN ('Verified','Pending','Uploaded','Under Review') AND d.expires_on IS NOT NULL AND d.expires_on < :t", { t: t0 })) {
    await run("UPDATE customer_documents SET status='Expired', updated_at=:n WHERE id=:i", { n: now(), i: d.id }); await audit(null, { entity: 'document', entity_id: d.id, customer_id: d.customer_id, action: 'Document expired', to: 'Expired' }, c || {}); await notify(d.customer_id, 'document', 'Document expired', `${DOC_LABELS[d.doc_type] || d.doc_type} has expired. Please upload a current document.`); docs++;
  }
  for (const k of await rows("SELECT customer_id FROM customer_kyc_records WHERE status = 'Verified' AND expires_on IS NOT NULL AND expires_on < :t", { t: t0 })) {
    await run("UPDATE customer_kyc_records SET status='Expired', updated_at=:n WHERE customer_id=:i", { n: now(), i: k.customer_id }); await run("UPDATE customers SET kyc_status='Expired', updated_at=:n WHERE id=:i", { n: now(), i: k.customer_id });
    await audit(null, { entity: 'kyc', customer_id: k.customer_id, action: 'KYC expired - re-verification required', from: 'Verified', to: 'Expired' }, c || {}); await notify(k.customer_id, 'kyc', 'KYC expired', 'Your verification has expired. Please re-submit your documents.'); kyc++;
  }
  for (const d of await rows("SELECT d.id, d.customer_id, d.doc_type, d.expires_on FROM customer_documents d WHERE d.deleted_at IS NULL AND d.status = 'Verified' AND d.expires_on >= :t AND d.expires_on <= :l", { t: t0, l: ymd(new Date(Date.now() + 30 * 86400000)) })) {
    if (await sentToday('doc_alert', d.id)) continue; await audit(null, { entity: 'alert', entity_id: d.id, customer_id: d.customer_id, action: 'doc_alert' }, c || {}); await notify(d.customer_id, 'document', 'Document expiring', `${DOC_LABELS[d.doc_type] || d.doc_type} expires on ${ymd(d.expires_on)}.`); alerts++;
  }
  for (const i of await rows('SELECT id, number, customer_id, due_on, amount, paid FROM invoices WHERE deleted_at IS NULL AND amount > paid AND due_on <= :l', { l: ymd(new Date(Date.now() + 3 * 86400000)) })) {
    if (await sentToday('pay_alert', i.id)) continue; const over = ymd(i.due_on) < t0; await audit(null, { entity: 'alert', entity_id: i.id, customer_id: i.customer_id, action: 'pay_alert' }, c || {});
    await notify(i.customer_id, 'payment', over ? 'Overdue payment' : 'Payment due', `Invoice ${i.number}: ${r2(i.amount - i.paid)} ${over ? 'was due' : 'is due'} on ${ymd(i.due_on)}.`); alerts++;
  }
  return { documents_expired: docs, kyc_expired: kyc, alerts_sent: alerts };
}
async function sentToday(action, id) { return !!(await one("SELECT id FROM customer_audit_logs WHERE entity = 'alert' AND action = :a AND entity_id = :i AND created_at >= :d", { a: action, i: id, d: new Date(new Date().setHours(0, 0, 0, 0)) })); }

// ── credit & payment terms ──────────────────────────────────────────────────
async function financialSummary(id) {
  const cu = await loadCustomer(id); const a = await one('SELECT * FROM credit_accounts WHERE customer_id = :i AND deleted_at IS NULL', { i: cu.id });
  const [inv] = await rows('SELECT COUNT(*) n, COALESCE(SUM(amount),0) billed, COALESCE(SUM(paid),0) paid, COALESCE(SUM(amount - paid),0) outstanding, COALESCE(SUM(CASE WHEN due_on < :t AND amount > paid THEN amount - paid ELSE 0 END),0) overdue FROM invoices WHERE customer_id = :i AND deleted_at IS NULL', { i: cu.id, t: today() });
  const limit = a && creditStatus(a) === 'Approved' ? Number(a.credit_limit) : 0; const utilized = r2(inv.outstanding);
  return { customer_id: cu.id, currency: a ? a.currency || 'XAF' : 'XAF', invoices: Number(inv.n), total_billed: r2(inv.billed), total_paid: r2(inv.paid), outstanding_balance: utilized, overdue_amount: r2(inv.overdue), credit_limit: limit, utilized_credit: utilized, available_credit: r2(Math.max(0, limit - utilized)), utilization_pct: limit ? r2((utilized / limit) * 100) : null };
}
async function getCredit(id, c) {
  const cu = await loadCustomer(id); if (!can(c && c.user, 'financial') && c) throw err(403, 'You do not have permission to view customer financial information.');
  const a = await one('SELECT * FROM credit_accounts WHERE customer_id = :i AND deleted_at IS NULL', { i: cu.id }); const f = await financialSummary(cu.id);
  return { customer: { id: cu.id, code: cu.code, name: cu.name, customer_type: cu.customer_type, status: cu.status }, account: a ? { ...a, credit_status: creditStatus(a), expires_on: ymd(a.expires_on), restrict_bookings: !!a.restrict_bookings } : null, credit_status: creditStatus(a), summary: f,
    terms: a ? { terms_type: a.terms_type || a.payment_terms, payment_terms: a.payment_terms, due_days: a.due_days, billing_cycle: a.billing_cycle, payment_method: a.payment_method, late_rules: a.late_rules, discount_pct: Number(a.discount_pct || 0) } : null,
    payments: await rows('SELECT p.number, p.method, p.amount, p.paid_on, p.status, i.number invoice FROM payments p LEFT JOIN invoices i ON i.id = p.invoice_id WHERE p.customer_id = :i AND p.deleted_at IS NULL ORDER BY p.id DESC LIMIT 20', { i: cu.id }),
    open_invoices: await rows('SELECT number, issued_on, due_on, amount, paid, (amount - paid) balance FROM invoices WHERE customer_id = :i AND deleted_at IS NULL AND amount > paid ORDER BY due_on LIMIT 20', { i: cu.id }),
    history: await rows("SELECT action, from_status, to_status, remarks, actor_name, created_at FROM customer_audit_logs WHERE customer_id = :i AND entity = 'credit' ORDER BY id DESC", { i: cu.id }), terms_options: Object.keys(TERMS), cycles: CYCLES };
}
async function creditRow(cu, t) { let a = await one('SELECT * FROM credit_accounts WHERE customer_id = :i AND deleted_at IS NULL', { i: cu.id }, t); if (!a) { await run("INSERT INTO credit_accounts (customer_id, credit_limit, payment_terms, status, created_at, updated_at) VALUES (:i, 0, 'Net 30', 'None', :t, :t)", { i: cu.id, t: now() }, t); a = await one('SELECT * FROM credit_accounts WHERE customer_id = :i', { i: cu.id }, t); } return a; }
async function requestCredit(id, b, c) {
  b = b || {}; needWrite(c); const cu = await loadCustomer(id); const amt = num(b.amount, NaN); const e = {};
  if (!(amt > 0)) e.amount = 'Enter a requested credit limit greater than zero.'; if (amt > 1e12) e.amount = 'Amount is too large.'; if (b.currency && !/^[A-Za-z]{3}$/.test(String(b.currency))) e.currency = 'Use a 3-letter currency code.'; fin(e);
  if (['Suspended', 'Closed', 'Inactive'].includes(cu.status)) throw err(409, `Credit cannot be requested for a ${cu.status} customer.`);
  await sq.transaction(async (t) => {
    const a = await creditRow(cu, t); if (a.status === 'Pending Approval') throw err(409, 'A credit request is already pending approval.');
    await run('UPDATE credit_accounts SET requested_limit=:r, requested_by=:u, status=:s, currency=:cur, updated_at=:t WHERE id=:i', { r: amt, u: actor(c).name, s: 'Pending Approval', cur: String(b.currency || a.currency || 'XAF').toUpperCase(), t: now(), i: a.id }, t);
    await audit(t, { entity: 'credit', customer_id: cu.id, action: 'Credit approval requested', from: creditStatus(a), to: 'Pending Approval', remarks: `${amt}${b.reason ? ' - ' + b.reason : ''}` }, c);
  });
  return getCredit(id, c);
}
async function approveCredit(id, b, c) {
  b = b || {}; need(c, 'creditApprove', 'approve credit'); const cu = await loadCustomer(id);
  if (b.expires_on && (!isDate(b.expires_on) || ymd(b.expires_on) <= today())) throw err(422, 'The credit expiry date must be a future date.', { expires_on: 'Must be in the future.' });
  await sq.transaction(async (t) => {
    const a = await creditRow(cu, t); if (a.status !== 'Pending Approval') throw err(409, 'There is no credit request pending approval.'); const lim = b.limit !== undefined && b.limit !== '' ? num(b.limit, NaN) : Number(a.requested_limit);
    if (!(lim > 0)) throw err(422, 'Enter a valid credit limit.', { limit: 'Must be greater than zero.' });
    await run('UPDATE credit_accounts SET credit_limit=:l, status=:s, approved_by=:u, approved_at=:t, expires_on=:ex, last_review=:d, updated_at=:t WHERE id=:i', { l: lim, s: 'Approved', u: actor(c).name, t: now(), ex: ymd(b.expires_on), d: today(), i: a.id }, t);
    await audit(t, { entity: 'credit', customer_id: cu.id, action: 'Credit approved', from: 'Pending Approval', to: 'Approved', remarks: `Limit ${lim}${b.remarks ? ' - ' + b.remarks : ''}` }, c);
  });
  await notify(cu.id, 'credit', 'Credit approved', 'Your credit facility has been approved.'); return getCredit(id, c);
}
async function rejectCredit(id, b, c) {
  need(c, 'creditApprove', 'reject credit'); if (!str((b || {}).reason)) throw err(422, 'A rejection reason is required.', { reason: 'Required.' }); const cu = await loadCustomer(id);
  await sq.transaction(async (t) => { const a = await creditRow(cu, t); if (a.status !== 'Pending Approval') throw err(409, 'There is no credit request pending approval.'); await run("UPDATE credit_accounts SET status = 'Rejected', updated_at = :t WHERE id = :i", { t: now(), i: a.id }, t); await audit(t, { entity: 'credit', customer_id: cu.id, action: 'Credit rejected', from: 'Pending Approval', to: 'Rejected', remarks: b.reason }, c); });
  await notify(cu.id, 'credit', 'Credit request rejected', String(b.reason).slice(0, 180)); return getCredit(id, c);
}
async function setLimit(id, b, c) {
  need(c, 'creditApprove', 'set credit limits'); const cu = await loadCustomer(id); const lim = num((b || {}).limit, NaN); if (!(lim >= 0)) throw err(422, 'Enter a valid credit limit.', { limit: 'Must be zero or more.' });
  if (b.expires_on && (!isDate(b.expires_on) || ymd(b.expires_on) <= today())) throw err(422, 'The credit expiry date must be a future date.', { expires_on: 'Must be in the future.' });
  if (['Suspended', 'Closed'].includes(cu.status)) throw err(409, `Credit cannot be changed for a ${cu.status} customer.`);
  await sq.transaction(async (t) => {
    const a = await creditRow(cu, t); const st = lim === 0 ? 'None' : 'Approved';
    await run('UPDATE credit_accounts SET credit_limit=:l, status=:s, approved_by=:u, approved_at=:t, expires_on=:ex, last_review=:d, currency=:cur, updated_at=:t WHERE id=:i', { l: lim, s: st, u: actor(c).name, t: now(), ex: ymd(b.expires_on), d: today(), cur: String(b.currency || a.currency || 'XAF').toUpperCase(), i: a.id }, t);
    await audit(t, { entity: 'credit', customer_id: cu.id, action: 'Credit limit set', from: creditStatus(a), to: st, remarks: `${Number(a.credit_limit)} -> ${lim}${b.remarks ? ' - ' + b.remarks : ''}` }, c);
  });
  return getCredit(id, c);
}
async function paymentTerms(id, b, c) {
  b = b || {}; need(c, 'credit', 'update payment terms'); const cu = await loadCustomer(id); const type = b.terms_type; const e = {};
  if (!Object.keys(TERMS).includes(type)) e.terms_type = `Payment terms must be one of: ${Object.keys(TERMS).join(', ')}.`;
  let days = type && TERMS[type] !== null && TERMS[type] !== undefined ? TERMS[type] : num(b.due_days, NaN); if (type === 'Custom' && !(Number.isInteger(days) && days >= 1 && days <= 365)) e.due_days = 'Custom terms need 1-365 due days.';
  if (b.billing_cycle && !CYCLES.includes(b.billing_cycle)) e.billing_cycle = `Billing cycle must be one of: ${CYCLES.join(', ')}.`; const disc = num(b.discount_pct, 0); if (disc < 0 || disc > 100) e.discount_pct = 'Discount must be between 0 and 100.'; fin(e);
  await sq.transaction(async (t) => {
    const a = await creditRow(cu, t); const label = type === 'Custom' ? `Custom ${days}d` : type;
    const newCycle = b.billing_cycle || a.billing_cycle || 'Monthly'; const newMethod = str(b.payment_method, 30); const newLate = str(b.late_rules); const newDisc = disc;
    await run('UPDATE credit_accounts SET payment_terms=:p, terms_type=:ty, due_days=:d, billing_cycle=:bc, payment_method=:pm, late_rules=:lr, discount_pct=:ds, updated_at=:t WHERE id=:i', { p: label.slice(0, 20), ty: type, d: days, bc: newCycle, pm: newMethod, lr: newLate, ds: newDisc, t: now(), i: a.id }, t);
    const changes = [];
    if (a.payment_terms !== label) changes.push(`Terms ${a.payment_terms} -> ${label}`);
    if ((a.billing_cycle || null) !== (newCycle || null)) changes.push(`Billing cycle ${a.billing_cycle || '—'} -> ${newCycle || '—'}`);
    if ((a.payment_method || null) !== (newMethod || null)) changes.push(`Payment method ${a.payment_method || '—'} -> ${newMethod || '—'}`);
    if ((a.late_rules || null) !== (newLate || null)) changes.push(`Late rules ${a.late_rules || '—'} -> ${newLate || '—'}`);
    if (Number(a.discount_pct || 0) !== Number(newDisc || 0)) changes.push(`Discount ${Number(a.discount_pct || 0)}% -> ${Number(newDisc || 0)}%`);
    await audit(t, { entity: 'credit', customer_id: cu.id, action: 'Payment terms updated', remarks: changes.length ? changes.join('; ') : `${a.payment_terms} -> ${label}` }, c);
  });
  return getCredit(id, c);
}
async function creditAlerts(id, b, c) {
  b = b || {}; need(c, 'credit', 'configure credit alerts'); const cu = await loadCustomer(id); const pct = num(b.alert_pct, 80); if (!(pct >= 1 && pct <= 100)) throw err(422, 'Alert threshold must be between 1 and 100.', { alert_pct: 'Use 1-100.' });
  await sq.transaction(async (t) => { const a = await creditRow(cu, t); await run('UPDATE credit_accounts SET alert_pct=:p, restrict_bookings=:r, updated_at=:t WHERE id=:i', { p: Math.round(pct), r: b.restrict_bookings === undefined ? !!a.restrict_bookings : (b.restrict_bookings === true || b.restrict_bookings === 'true' || b.restrict_bookings === 1 || b.restrict_bookings === '1'), t: now(), i: a.id }, t); await audit(t, { entity: 'credit', customer_id: cu.id, action: 'Credit alerts configured', remarks: `Alert at ${Math.round(pct)}%, restrict bookings: ${b.restrict_bookings}` }, c); });
  return getCredit(id, c);
}
/** Called by Bookings (portal + mobile): blocks suspended/restricted/inactive customers and bookings that exceed an approved, restricting credit limit. */
async function assertCanBook(customerId, amount, t) {
  const cu = await one('SELECT id, name, status FROM customers WHERE id = :i AND deleted_at IS NULL', { i: customerId }, t); if (!cu) return;
  if (cu.status !== 'Active') throw err(422, `Customer ${cu.name} is ${cu.status}; new bookings are not allowed.`, { customer_id: `Account is ${cu.status}.` });
  const a = await one('SELECT * FROM credit_accounts WHERE customer_id = :i AND deleted_at IS NULL', { i: customerId }, t); if (!a || creditStatus(a) !== 'Approved') return;
  if (a.expires_on && ymd(a.expires_on) < today()) throw err(422, 'The approved credit facility has expired; renew it before booking on credit.', { customer_id: 'Credit expired.' });
  if (!a.restrict_bookings || !(Number(a.credit_limit) > 0)) return;
  const [o] = await rows('SELECT COALESCE(SUM(amount - paid),0) o FROM invoices WHERE customer_id = :i AND deleted_at IS NULL', { i: customerId }, t); const after = Number(o.o) + num(amount);
  if (after > Number(a.credit_limit)) { await notify(customerId, 'credit', 'Credit limit reached', `A booking was blocked: it would take your balance to ${r2(after)} against a limit of ${Number(a.credit_limit)}.`); throw err(422, `This booking would exceed the approved credit limit (${r2(after)} > ${Number(a.credit_limit)}).`, { customer_id: 'Credit limit exceeded.' }); }
  if (after >= (Number(a.credit_limit) * (a.alert_pct || 80)) / 100 && !(await sentToday('credit_alert', customerId))) { await audit(null, { entity: 'alert', entity_id: customerId, customer_id: customerId, action: 'credit_alert' }, {}); await notify(customerId, 'credit', 'Credit limit nearly reached', `Your balance is ${r2(after)} of ${Number(a.credit_limit)}.`); }
}

// ── account status ──────────────────────────────────────────────────────────
const ACTIONS = {
  suspend: { to: 'Suspended', from: ['Active', 'Restricted', 'Under Review', 'Pending'], set: 'suspend', reason: true, label: 'Customer suspended' },
  restrict: { to: 'Restricted', from: ['Active', 'Under Review'], set: 'suspend', reason: true, label: 'Customer restricted' },
  deactivate: { to: 'Inactive', from: ['Active', 'Pending', 'Restricted', 'Under Review'], set: 'suspend', reason: true, label: 'Account deactivated' },
  close: { to: 'Closed', from: ['Active', 'Inactive', 'Suspended', 'Restricted', 'Pending', 'Under Review'], set: 'suspend', reason: true, label: 'Account closed' },
  review: { to: 'Under Review', from: ['Active', 'Pending'], set: 'suspend', reason: true, label: 'Account placed under review' },
  reactivate: { to: 'Active', from: ['Suspended', 'Restricted', 'Inactive', 'Under Review'], set: 'reactivate', reason: true, label: 'Customer reactivated' },
  activate: { to: 'Active', from: ['Pending'], set: 'reactivate', reason: false, label: 'Account activated' },
};
async function changeStatus(id, action, b, c) {
  b = b || {}; const A = ACTIONS[action]; if (!A) throw err(404, 'Unknown account action.'); need(c, A.set, `${action} customers`); const cu = await loadCustomer(id);
  const reason = str(b.reason) || str(b.remarks); if (A.reason && !reason) throw err(422, `A reason is required to ${action} a customer.`, { reason: 'Required.' });
  if (!A.from.includes(cu.status)) throw err(409, `A customer that is ${cu.status} cannot be ${A.to === 'Active' ? 'activated' : 'set to ' + A.to}.`);
  if (A.to === 'Active' && action === 'reactivate' && cu.status === 'Suspended' && role(c.user) !== 'super_admin') {
    const last = await one("SELECT actor_id FROM customer_audit_logs WHERE customer_id = :i AND entity = 'account' AND to_status = 'Suspended' ORDER BY id DESC LIMIT 1", { i: cu.id });
    if (last && last.actor_id && String(last.actor_id) === String(c.user.id)) throw err(403, 'Reactivation must be approved by a different authorized user than the one who suspended the account (or a super admin).');
  }
  if (action === 'activate' && cu.customer_type === 'Corporate' && cu.kyc_status !== 'Verified') throw err(422, 'A corporate customer must have verified KYC before activation.', { kyc_status: 'KYC is not verified.' });
  await sq.transaction(async (t) => {
    await run('UPDATE customers SET status=:s, status_reason=:r, updated_at=:t WHERE id=:i', { s: A.to, r: A.to === 'Active' ? null : reason ? reason.slice(0, 255) : null, t: now(), i: cu.id }, t);
    await audit(t, { entity: 'account', customer_id: cu.id, action: A.label, from: cu.status, to: A.to, remarks: reason, meta: { action } }, c);
  });
  if (A.to === 'Suspended') await notify(cu.id, 'account', 'Account suspended', reason || 'Your account was suspended.');
  if (action === 'reactivate' || action === 'activate') await notify(cu.id, 'account', action === 'reactivate' ? 'Account reactivated' : 'Account activated', 'Your account is active.');
  return getCustomer(id, c);
}
async function accountHistory(id, qs) {
  const cu = await loadCustomer(id); const pg = paging(qs || {}, { id: 'id' }, 'id:desc'); const [{ n }] = await rows("SELECT COUNT(*) n FROM customer_audit_logs WHERE customer_id = :i AND entity = 'account'", { i: cu.id });
  const [last] = await rows("SELECT actor_name, created_at, remarks FROM customer_audit_logs WHERE customer_id = :i AND entity = 'account' AND to_status IN ('Suspended','Restricted') ORDER BY id DESC LIMIT 1", { i: cu.id });
  const [re] = await rows("SELECT actor_name, created_at FROM customer_audit_logs WHERE customer_id = :i AND entity = 'account' AND action = 'Customer reactivated' ORDER BY id DESC LIMIT 1", { i: cu.id });
  return { customer: { id: cu.id, code: cu.code, name: cu.name, customer_type: cu.customer_type, status: cu.status, status_reason: cu.status_reason }, suspension: last ? { reason: last.remarks, suspended_by: last.actor_name, suspended_at: last.created_at, reactivated_by: re ? re.actor_name : null, reactivated_at: re ? re.created_at : null } : null,
    rows: await rows(`SELECT action, from_status, to_status, remarks, actor_name, created_at FROM customer_audit_logs WHERE customer_id = :i AND entity = 'account' ORDER BY id DESC LIMIT ${pg.per} OFFSET ${pg.off}`, { i: cu.id }), meta: meta(n, pg) };
}
async function auditLogs(id, qs) {
  const cu = await loadCustomer(id); const pg = paging(qs || {}, { id: 'id' }, 'id:desc'); const w = "customer_id = :i AND entity <> 'alert'" + (qs && qs.entity ? ' AND entity = :e' : ''); const p = { i: cu.id, e: qs && qs.entity };
  const [{ n }] = await rows(`SELECT COUNT(*) n FROM customer_audit_logs WHERE ${w}`, p);
  return { rows: await rows(`SELECT entity, action, from_status, to_status, remarks, actor_name, created_at FROM customer_audit_logs WHERE ${w} ORDER BY id DESC LIMIT ${pg.per} OFFSET ${pg.off}`, p), meta: meta(n, pg) };
}
async function suspensionList(qs) {
  const pg = paging(qs, { updated: 'c.updated_at', name: 'c.name' }, 'updated:desc'); const w = ["c.deleted_at IS NULL", "c.status IN ('Suspended','Restricted','Inactive','Closed','Under Review')"]; const p = {};
  if (str(qs.status)) { w.push('c.status = :s'); p.s = qs.status; } if (str(qs.search)) { w.push('(LOWER(c.name) LIKE :q OR LOWER(c.code) LIKE :q)'); p.q = like(qs.search); }
  const [{ n }] = await rows(`SELECT COUNT(*) n FROM customers c WHERE ${w.join(' AND ')}`, p); const sc = await rows('SELECT status, COUNT(*) n FROM customers WHERE deleted_at IS NULL GROUP BY status');
  return { rows: await rows(`SELECT c.id, c.code, c.name, c.customer_type, c.status, c.status_reason, c.updated_at FROM customers c WHERE ${w.join(' AND ')} ORDER BY ${pg.order} LIMIT ${pg.per} OFFSET ${pg.off}`, p), meta: meta(n, pg), counts: Object.fromEntries(sc.map((r) => [r.status, Number(r.n)])) };
}
let COUNTRY_LIST = null;
const countries = () => { if (!COUNTRY_LIST) { try { const k = require('country-list-with-dial-code-and-flag').default; COUNTRY_LIST = k.getAll().map((x) => ({ code: x.data.code, name: x.data.name, dial: x.data.dial_code, currency: x.data.currency_code })).sort((a, b) => a.name.localeCompare(b.name)); } catch (e) { COUNTRY_LIST = []; } } return COUNTRY_LIST; };
const reference = () => ({ countries: countries(), customer_types: TYPES, statuses: STATUSES, kyc_statuses: KYC_STATUSES, payment_terms: Object.keys(TERMS), billing_cycles: CYCLES, account_types: ACCOUNT_TYPES, auth_levels: AUTH_LEVELS, permissions: PERMS, doc_types: DOC_LABELS, id_doc_types: ['National ID', 'Passport', 'Driving Licence', 'Residence Permit'], company_types: ['Limited Company (SARL)', 'Public Limited (SA)', 'Sole Proprietorship', 'Partnership', 'NGO / Association', 'Government'], request_statuses: ['Pending', 'Under Review', 'Info Required', 'Approved', 'Rejected'], service_options: ['Road Freight', 'International Freight', 'Import / Export', 'Warehousing', 'Last-mile Delivery', 'Special Cargo'], roles: Object.fromEntries(Object.entries(ROLE_SETS).map(([k, v]) => [k, v])) });
const perms = (u) => Object.fromEntries(Object.keys(ROLE_SETS).map((k) => [k, can(u, k)]).concat([['write', Access.canWrite(u)]]));
const cities = async (country) => { const w = country ? ' AND country = :c' : ''; const p = { c: country }; return { cities: (await rows('SELECT DISTINCT city v FROM customers WHERE deleted_at IS NULL AND city IS NOT NULL' + w + ' ORDER BY city LIMIT 100', p)).map((r) => r.v), states: (await rows('SELECT DISTINCT state v FROM customers WHERE deleted_at IS NULL AND state IS NOT NULL' + w + ' ORDER BY state LIMIT 100', p)).map((r) => r.v) }; };
const exists = async (id) => { await loadCustomer(id); return true; };

module.exports = {
  TYPES, STATUSES, KYC_STATUSES, requirements, createRequest, listRequests, getRequest, checkDuplicates, markReview, requestInfo, rejectRequest, approveRequest,
  createCustomer, updateCustomer, getCustomer, listCustomers, exportCsv, related, addresses, saveAddress, corporateOverview, listAccounts, saveAccount, getAccount, listBranches, saveBranch, listContacts, saveContact, assignManager,
  getKyc, submitKyc, startKyc, verifyKyc, rejectKyc, kycInfo, kycQueue, listDocuments, getDocument, uploadDocument, replaceDocument, reviewDoc, verifyDoc, rejectDoc, correctionDoc, downloadDocument, compliance, sweep,
  financialSummary, getCredit, requestCredit, approveCredit, rejectCredit, setLimit, paymentTerms, creditAlerts, assertCanBook, changeStatus, accountHistory, auditLogs, suspensionList, reference, perms, cities, exists, can,
};
