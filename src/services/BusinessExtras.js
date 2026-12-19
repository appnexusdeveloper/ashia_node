'use strict';
/** Business customers: editable categories, contacts, billing/delivery addresses, documents (upload + verification), credit reminders. */
const fs = require('node:fs/promises'); const path = require('node:path'); const crypto = require('node:crypto');
const X = require('./OrderEngine'); const C = require('../support/OrderConfig'); const BA = require('./BusinessAccounts');
const { one, run, q, str, num, E, conflict } = X;
const now = () => new Date();
const flag = (v) => (v === true || v === 1 || v === '1' || v === 'true' || v === 'on' ? 1 : 0);

// ── categories (seeded from OrderConfig on first use, then editable)
async function ensureCategories() {
  const n = await one('SELECT COUNT(*) n FROM business_categories'); if (num(n && n.n) > 0) return;
  for (const [code, label] of Object.entries(C.BUSINESS_TYPES)) {
    const tc = (C.ALLOWED[code] || [])[0] || null;
    await run('INSERT INTO business_categories (code,label,transport_category,required_docs,active,default_credit_limit,default_credit_days,created_at,updated_at) VALUES (:c,:l,:t,:d,true,0,0,:n,:n)',
      { c: code, l: label, t: tc, d: 'Trade licence, Tax ID certificate', n: now() });
  }
}
/** Overlay the editable table on the static config so labels, new categories and transport mapping take effect everywhere. */
async function syncConfig() {
  await ensureCategories();
  for (const r of await q('SELECT code,label,transport_category FROM business_categories')) {
    C.BUSINESS_TYPES[r.code] = r.label;
    if (!C.ALLOWED[r.code] && r.transport_category) C.ALLOWED[r.code] = [r.transport_category];
  }
}
async function listCategories() { await syncConfig(); return q('SELECT * FROM business_categories ORDER BY label'); }
async function assertActive(code, currentCode) {
  await ensureCategories(); const r = await one('SELECT active FROM business_categories WHERE code=:c', { c: code });
  if (r && !r.active && code !== currentCode) throw E({ category: ['This business category is inactive.'] });
}
async function saveCategory(id, b) {
  await ensureCategories();
  const label = str(b.label); if (label.length < 2) throw E({ label: ['The category name is required.'] });
  const code = id ? null : str(b.code || label).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);
  const parent = str(b.parent_code) || null;
  if (parent && !(await one('SELECT id FROM business_categories WHERE code=:p', { p: parent }))) throw E({ parent_code: ['Parent category not found.'] });
  const tc = str(b.transport_category) || null; if (tc && !C.TRANSPORT_CATEGORIES[tc]) throw E({ transport_category: [`Must be one of: ${Object.keys(C.TRANSPORT_CATEGORIES).join(', ')}`] });
  const lim = num(b.default_credit_limit); const days = parseInt(b.default_credit_days || 0, 10) || 0;
  if (lim < 0 || days < 0 || days > 365) throw E({ default_credit_limit: ['Credit values must be zero or more (period at most 365 days).'] });
  const of = b.order_fields === undefined ? undefined : JSON.stringify(parseOrderFields(b.order_fields));
  const v = { l: label, p: parent, t: tc, d: str(b.required_docs) || null, pr: str(b.pricing_rule) || null, tx: str(b.tax_rule) || null, cp: str(b.credit_policy) || null, lim, days, a: b.active === undefined ? true : flag(b.active) === 1, n: now() };
  if (id) {
    const cur = await one('SELECT * FROM business_categories WHERE id=:i', { i: id }); if (!cur) throw E({ id: ['Category not found.'] });
    if (parent && parent === cur.code) throw E({ parent_code: ['A category cannot be its own parent.'] });
    await run('UPDATE business_categories SET label=:l,parent_code=:p,transport_category=:t,required_docs=:d,pricing_rule=:pr,tax_rule=:tx,credit_policy=:cp,default_credit_limit=:lim,default_credit_days=:days,active=:a,order_fields=COALESCE(:of,order_fields),updated_at=:n WHERE id=:i', { ...v, of: of === undefined ? null : of, i: id });
    await syncConfig(); return one('SELECT * FROM business_categories WHERE id=:i', { i: id });
  }
  if (await one('SELECT id FROM business_categories WHERE code=:c', { c: code })) throw conflict('A category with this name already exists.');
  await run('INSERT INTO business_categories (code,label,parent_code,transport_category,required_docs,pricing_rule,tax_rule,credit_policy,default_credit_limit,default_credit_days,active,order_fields,created_at,updated_at) VALUES (:code,:l,:p,:t,:d,:pr,:tx,:cp,:lim,:days,:a,:of,:n,:n)', { ...v, code, of: of || null });
  await syncConfig(); return one('SELECT * FROM business_categories WHERE code=:c', { c: code });
}
/** Extra order-form fields per business category. Stored as JSON; edited as lines: label | text/number/date/select | required(1) | option1,option2 */
const FTYPES = ['text', 'number', 'date', 'select'];
function parseOrderFields(text) {
  const out = []; const seen = new Set();
  for (const line of String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    const [label, type = 'text', req = '', opts = ''] = line.split('|').map((x) => x.trim());
    if (!label) continue; if (!FTYPES.includes(type)) throw E({ order_fields: [`Field type must be one of: ${FTYPES.join(', ')} (line: ${line}).`] });
    const n = 'x_' + label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 30); if (seen.has(n)) throw E({ order_fields: [`Duplicate field: ${label}`] }); seen.add(n);
    const o = opts ? opts.split(',').map((x) => x.trim()).filter(Boolean) : null; if (type === 'select' && !(o && o.length)) throw E({ order_fields: [`Field "${label}" needs options.`] });
    out.push({ n, l: label, t: type, req: req === '1' || /^(y|yes|req)/i.test(req) ? 1 : 0, ...(type === 'select' ? { opts: o } : {}) });
  }
  if (out.length > 20) throw E({ order_fields: ['At most 20 extra fields per category.'] });
  return out;
}
const fieldsText = (json) => { try { return (JSON.parse(json || '[]')).map((f) => [f.l, f.t, f.req ? '1' : '', (f.opts || []).join(',')].join(' | ')).join('\n'); } catch (_) { return ''; } };
async function orderFields(code) { const r = await one('SELECT order_fields FROM business_categories WHERE code=:c AND active IS TRUE', { c: code }); try { return JSON.parse((r && r.order_fields) || '[]'); } catch (_) { return []; } }
async function orderFieldMap() { const m = {}; for (const r of await q("SELECT code, order_fields FROM business_categories WHERE active IS TRUE AND order_fields IS NOT NULL AND order_fields<>''")) { try { m[r.code] = JSON.parse(r.order_fields); } catch (_) { /* skip */ } } return m; }

/** Categories a customer type may use on the order form (inactive ones are hidden). */
async function activeCodes() { await ensureCategories(); return (await q('SELECT code FROM business_categories WHERE active IS TRUE')).map((r) => r.code); }

// ── contacts
async function contacts(customerId) { return q('SELECT * FROM business_contacts WHERE customer_id=:c AND deleted_at IS NULL ORDER BY is_primary DESC, id', { c: customerId }); }
async function saveContact(customerId, id, b, user) {
  await BA.detail(customerId);
  const name = str(b.name); if (name.length < 2) throw E({ name: ['The contact name is required.'] });
  const email = str(b.email); if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw E({ email: ['A valid email is required.'] });
  const phone = str(b.phone); if (phone && !require('../support/Phones').valid(phone)) throw E({ phone: [require('../support/Phones').message()] });
  const prim = flag(b.is_primary) === 1; if (prim) await run('UPDATE business_contacts SET is_primary=:f WHERE customer_id=:c', { f: false, c: customerId });
  if (id) {
    if (!(await one('SELECT id FROM business_contacts WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: id, c: customerId }))) throw E({ id: ['Contact not found.'] });
    await run('UPDATE business_contacts SET name=:n,role=:r,phone=:p,email=:e,is_primary=:pr,updated_at=:t WHERE id=:i', { n: name, r: str(b.role) || null, p: phone || null, e: email || null, pr: prim, t: now(), i: id });
  } else await run('INSERT INTO business_contacts (customer_id,name,role,phone,email,is_primary,created_at,updated_at) VALUES (:c,:n,:r,:p,:e,:pr,:t,:t)', { c: customerId, n: name, r: str(b.role) || null, p: phone || null, e: email || null, pr: prim, t: now() });
  await BA.audit(customerId, user.id, id ? 'contact_update' : 'contact_add', { name });
  return contacts(customerId);
}
async function deleteContact(customerId, id, user) {
  await run('UPDATE business_contacts SET deleted_at=:t WHERE id=:i AND customer_id=:c', { t: now(), i: id, c: customerId }); await BA.audit(customerId, user.id, 'contact_delete', { id }); return contacts(customerId);
}

// ── addresses (billing / delivery)
const KINDS = ['billing', 'delivery'];
async function addresses(customerId) { return q('SELECT * FROM business_addresses WHERE customer_id=:c AND deleted_at IS NULL ORDER BY kind, is_default DESC, id', { c: customerId }); }
async function saveAddress(customerId, id, b, user) {
  await BA.detail(customerId);
  const kind = str(b.kind || 'delivery').toLowerCase(); if (!KINDS.includes(kind)) throw E({ kind: ['kind must be billing or delivery.'] });
  const line1 = str(b.line1 || b.address); if (line1.length < 3) throw E({ line1: ['The address is required.'] });
  const def = flag(b.is_default) === 1; if (def) await run('UPDATE business_addresses SET is_default=:f WHERE customer_id=:c AND kind=:k', { f: false, c: customerId, k: kind });
  const v = { c: customerId, k: kind, l: str(b.label) || null, a: line1, ci: str(b.city) || null, co: str(b.country) || null, d: def, t: now() };
  if (id) {
    if (!(await one('SELECT id FROM business_addresses WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: id, c: customerId }))) throw E({ id: ['Address not found.'] });
    await run('UPDATE business_addresses SET kind=:k,label=:l,line1=:a,city=:ci,country=:co,is_default=:d,updated_at=:t WHERE id=:i', { ...v, i: id });
  } else await run('INSERT INTO business_addresses (customer_id,kind,label,line1,city,country,is_default,created_at,updated_at) VALUES (:c,:k,:l,:a,:ci,:co,:d,:t,:t)', v);
  await BA.audit(customerId, user.id, id ? 'address_update' : 'address_add', { kind });
  return addresses(customerId);
}
async function deleteAddress(customerId, id, user) {
  await run('UPDATE business_addresses SET deleted_at=:t WHERE id=:i AND customer_id=:c', { t: now(), i: id, c: customerId }); await BA.audit(customerId, user.id, 'address_delete', { id }); return addresses(customerId);
}

// ── documents: upload + verification
const DOC_TYPES = ['Trade licence', 'Tax ID certificate', 'Company registration', 'Fuel distribution permit', 'Insurance', 'ID document', 'Other'];
const ALLOWED_EXT = ['.pdf', '.png', '.jpg', '.jpeg'];
async function documents(customerId) { return (await q('SELECT id, customer_id, doc_type, number, expires_on, file_name, status, reject_reason, verified_at, created_at FROM business_documents WHERE customer_id=:c AND deleted_at IS NULL ORDER BY id DESC', { c: customerId })); }
async function addDocument(customerId, b, file, user) {
  await BA.detail(customerId);
  const type = str(b.doc_type); if (!DOC_TYPES.includes(type)) throw E({ doc_type: [`doc_type must be one of: ${DOC_TYPES.join(', ')}`] });
  const exp = str(b.expires_on) || null; if (exp && Number.isNaN(Date.parse(exp))) throw E({ expires_on: ['A valid expiry date is required.'] });
  let full = null; let name = null;
  if (file) {
    const ext = path.extname(file.originalname || '').toLowerCase(); if (!ALLOWED_EXT.includes(ext)) throw E({ file: ['Only PDF, PNG or JPG files are accepted.'] });
    const dir = path.resolve(process.cwd(), 'storage', 'business-docs'); await fs.mkdir(dir, { recursive: true });
    full = path.join(dir, `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${ext}`); await fs.writeFile(full, file.buffer, { flag: 'wx' }); name = String(file.originalname).slice(0, 200);
  } else if (!str(b.number)) throw E({ file: ['Upload a file or enter the document number.'] });
  await run('INSERT INTO business_documents (customer_id,doc_type,number,expires_on,file_path,file_name,status,created_at,updated_at) VALUES (:c,:t,:n,:e,:p,:f,\'Pending\',:d,:d)', { c: customerId, t: type, n: str(b.number) || null, e: exp, p: full, f: name, d: now() });
  await BA.audit(customerId, user.id, 'document_add', { type }); return documents(customerId);
}
async function verifyDocument(docId, b, user) {
  const d = await one('SELECT * FROM business_documents WHERE id=:i AND deleted_at IS NULL', { i: docId }); if (!d) throw E({ id: ['Document not found.'] });
  const status = str(b.status) === 'Rejected' ? 'Rejected' : 'Verified';
  if (status === 'Rejected' && !str(b.reason)) throw E({ reason: ['A reason is required to reject a document.'] });
  await run('UPDATE business_documents SET status=:s,reject_reason=:r,verified_by=:u,verified_at=:t,updated_at=:t WHERE id=:i', { s: status, r: status === 'Rejected' ? str(b.reason) : null, u: user.id, t: now(), i: docId });
  await BA.audit(d.customer_id, user.id, `document_${status.toLowerCase()}`, { type: d.doc_type }); return documents(d.customer_id);
}
async function documentFile(docId) { const d = await one('SELECT file_path, file_name FROM business_documents WHERE id=:i AND deleted_at IS NULL', { i: docId }); if (!d || !d.file_path) throw E({ id: ['No file for this document.'] }); return d; }

// ── reminders: credit period and document expiry
async function reminders(days = 14) {
  const lim = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10); const td = new Date().toISOString().slice(0, 10);
  const docs = await q("SELECT d.id, d.customer_id, p.business_name, d.doc_type, d.expires_on FROM business_documents d JOIN business_profiles p ON p.customer_id=d.customer_id WHERE d.deleted_at IS NULL AND d.expires_on IS NOT NULL AND d.expires_on<=:l ORDER BY d.expires_on", { l: lim });
  const credit = await q("SELECT p.customer_id, p.business_name, p.credit_period_days, MIN(t.created_at) oldest FROM business_profiles p JOIN transport_orders t ON t.customer_id=p.customer_id WHERE p.deleted_at IS NULL AND p.credit_period_days>0 AND t.deleted_at IS NULL AND t.stage<>'Rejected' AND t.amount>t.paid_amount GROUP BY p.customer_id, p.business_name, p.credit_period_days");
  const due = credit.map((r) => { const dueOn = new Date(new Date(r.oldest).getTime() + r.credit_period_days * 86400000).toISOString().slice(0, 10); return { customer_id: r.customer_id, business_name: r.business_name, due_on: dueOn, overdue: dueOn < td }; }).filter((r) => r.due_on <= lim);
  return { documents: docs.map((d) => ({ ...d, expired: String(d.expires_on).slice(0, 10) < td })), credit_due: due };
}
async function sendReminders() {
  const r = await reminders(); const N = require('./Notifier');
  for (const d of r.documents) await N.notify(d.customer_id, 'account', `${d.doc_type} ${d.expired ? 'expired' : 'expires soon'}`, `${d.business_name}: ${String(d.expires_on).slice(0, 10)}`, {}).catch(() => {});
  for (const c of r.credit_due) await N.notify(c.customer_id, 'account', c.overdue ? 'Credit period overdue' : 'Credit period ending', `${c.business_name}: due ${c.due_on}`, {}).catch(() => {});
  return { documents: r.documents.length, credit_due: r.credit_due.length };
}
/** Module report: orders and revenue by category, receivables by customer, delivery completion, shipment/dispatch linkage. */
async function report(f = {}) {
  const w = ['t.deleted_at IS NULL', "t.stage<>'Rejected'"]; const r = {};
  if (str(f.from)) { w.push('t.created_at>=:from'); r.from = new Date(str(f.from)); } if (str(f.to)) { w.push('t.created_at<=:to'); r.to = new Date(str(f.to) + 'T23:59:59Z'); }
  const W = w.join(' AND ');
  const by_category = await q(`SELECT t.category, COUNT(*) orders, COALESCE(SUM(t.amount),0) billed, COALESCE(SUM(t.paid_amount),0) paid FROM transport_orders t WHERE ${W} GROUP BY t.category ORDER BY orders DESC`, r);
  const receivables = await q(`SELECT t.customer_id, p.business_name, COUNT(*) orders, COALESCE(SUM(t.amount-t.paid_amount),0) outstanding, p.credit_limit FROM transport_orders t LEFT JOIN business_profiles p ON p.customer_id=t.customer_id WHERE ${W} AND t.amount>t.paid_amount GROUP BY t.customer_id, p.business_name, p.credit_limit ORDER BY outstanding DESC LIMIT 50`, r);
  const trips = await one(`SELECT COUNT(*) total, SUM(CASE WHEN tr.status='Delivered' THEN 1 ELSE 0 END) delivered, SUM(CASE WHEN tr.shipment_id IS NOT NULL THEN 1 ELSE 0 END) linked FROM transport_trips tr JOIN transport_orders t ON t.id=tr.order_id WHERE ${W} AND tr.status<>'Cancelled'`, r);
  const label = (c) => (C.TRANSPORT_CATEGORIES[c] || {}).label || c;
  return { by_category: by_category.map((x) => ({ category: x.category, label: label(x.category), orders: Number(x.orders), billed: num(x.billed), paid: num(x.paid), outstanding: num(x.billed) - num(x.paid) })),
    receivables: receivables.map((x) => ({ customer_id: x.customer_id, business_name: x.business_name, orders: Number(x.orders), outstanding: num(x.outstanding), credit_limit: num(x.credit_limit), over_limit: num(x.credit_limit) > 0 && num(x.outstanding) > num(x.credit_limit) })),
    trips: { total: Number(trips.total), delivered: Number(trips.delivered || 0), linked_to_shipments: Number(trips.linked || 0) } };
}

/** Hourly tick: sends the reminder batch at most once per calendar day (tracked in business_audit_logs; works across restarts). */
async function dailyReminders() {
  const day = new Date().toISOString().slice(0, 10);
  const done = await one("SELECT id FROM business_audit_logs WHERE action='reminders_sent' AND created_at>=:d", { d: new Date(day + 'T00:00:00Z') }); if (done) return null;
  const first = await one('SELECT id FROM customers ORDER BY id LIMIT 1'); const r = await sendReminders();
  if (first) await BA.audit(first.id, null, 'reminders_sent', r); return r;
}

module.exports = { report, dailyReminders, orderFields, orderFieldMap, fieldsText, parseOrderFields, syncConfig, assertActive, listCategories, saveCategory, activeCodes, contacts, saveContact, deleteContact, addresses, saveAddress, deleteAddress, documents, addDocument, verifyDocument, documentFile, reminders, sendReminders, DOC_TYPES };
