'use strict';
/**
 * CRM & Marketing core: leads, pipeline, corporate accounts, campaigns, offers, templates, communication.
 * Customers are never duplicated: leads/accounts/opportunities link to customers.id.
 */
const { sequelize } = require('../models');

const q = (sql, r = {}, t) => sequelize.query(sql, { replacements: r, type: 'SELECT', transaction: t || null });
const x = (sql, r = {}, t) => sequelize.query(sql, { replacements: r, transaction: t || null });
const one = async (sql, r, t) => (await q(sql, r, t))[0] || null;
const err = (status, message, errors) => Object.assign(new Error(message), { status, errors });
const num = (p) => `${p}-${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`.toUpperCase();
const s = (v) => (v == null ? null : String(v).trim() || null);
const js = (v) => (v == null ? null : JSON.stringify(v));
const parse = (v) => { if (v == null || typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return null; } };
const today = () => new Date().toISOString().slice(0, 10);
const nowTs = () => new Date();

// ── permissions: backend-enforced. super_admin = all; other CRM roles get day-to-day rights only.
const ALL = ['view', 'lead_edit', 'lead_assign', 'lead_convert', 'opp_edit', 'opp_close', 'stages', 'account_edit', 'campaign_edit', 'campaign_launch', 'offer_edit', 'offer_approve', 'comm_edit', 'comm_send', 'template_edit', 'template_approve', 'history', 'export'];
const ROLE = { super_admin: ALL, support_lead: ['view', 'lead_edit', 'lead_assign', 'lead_convert', 'opp_edit', 'account_edit', 'history'],
  // QA_CRM_20261214: dedicated CRM roles (previously only super_admin/support_lead could reach CRM, so sales/marketing staff had no access at all)
  sales_executive: ['view', 'lead_edit', 'lead_convert', 'opp_edit', 'account_edit', 'history'],          // no approvals, no campaign launch, no export
  marketing_executive: ['view', 'campaign_edit', 'offer_edit', 'comm_edit', 'template_edit', 'history'] }; // creates campaigns/offers/templates; approvals + sending stay with super admin
// Phone comparison that ignores spaces, dashes, dots and brackets on both sides (portable across PostgreSQL/SQLite).
const PHONE_SQL = (col) => `REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(${col},' ',''),'-',''),'(',''),')',''),'.','')`;
const normPhone = (v) => (s(v) || '').replace(/[^\d+]/g, '');
// Default deal currency from the lead/branch country; falls back to the system default (XAF) only when unknown.
const COUNTRY_CUR = { india: 'INR', cameroon: 'XAF', gabon: 'XAF', chad: 'XAF', congo: 'XAF', 'central african republic': 'XAF', 'equatorial guinea': 'XAF', nigeria: 'NGN', france: 'EUR', 'united states': 'USD', 'united kingdom': 'GBP', china: 'CNY' };
const currencyFor = (country) => { const c = String(country || '').trim().toLowerCase(); if (!c) return null; try { const v = require('../support/CountryCurrency').currency(country); if (v) return v; } catch (e) { /* reference list optional */ } return COUNTRY_CUR[c] || null; };
const perms = (u) => ROLE[u && u.role] || (u && u.role === undefined ? ALL : []);
const can = (u, a) => perms(u).includes(a);
const need = (u, a) => { if (!can(u, a)) throw err(403, 'You do not have permission to do this.'); };
async function audit(u, action, entity, id, detail, ip) { await x('INSERT INTO crm_audit (user_id, action, entity, entity_id, detail, ip, created_at, updated_at) VALUES (:u,:a,:e,:i,:d,:p,:t,:t)', { u: u ? u.id : null, a: action, e: entity, i: id || null, d: js(detail), p: ip || null, t: nowTs() }).catch(() => {}); }
/** Non-admin staff only see their own branch or their own records. */
const scope = (u, alias = '') => (u && u.role !== 'super_admin' && u.branch_id ? { sql: ` AND (${alias}branch_id = :scope_b OR ${alias}owner_id = :scope_u)`, r: { scope_b: u.branch_id, scope_u: u.id } } : { sql: '', r: {} });

// ── generic entity config
const ENT = {
  leads: { t: 'crm_leads', p: 'LD', soft: true, search: ['number', 'company', 'contact_name', 'email', 'phone'], filters: ['status', 'source', 'owner_id', 'branch_id', 'priority', 'campaign_id', 'scope', 'customer_id'], perm: 'lead_edit',
    f: ['lead_type', 'company', 'contact_name', 'designation', 'email', 'phone', 'alt_phone', 'country', 'state', 'city', 'address', 'service', 'scope', 'freight_type', 'origin', 'destination', 'cargo_category', 'est_weight', 'est_volume', 'monthly_shipments', 'est_value', 'start_date', 'requirements', 'source', 'campaign_id', 'owner_id', 'branch_id', 'priority', 'status', 'followup_date', 'notes'] },
  opportunities: { t: 'crm_opportunities', p: 'OP', soft: true, search: ['number', 'name', 'company'], filters: ['status', 'stage_id', 'owner_id', 'branch_id', 'customer_id', 'lead_id'], perm: 'opp_edit',
    f: ['name', 'lead_id', 'customer_id', 'company', 'contact_name', 'owner_id', 'branch_id', 'service', 'scope', 'volume', 'monthly_shipments', 'value', 'currency', 'probability', 'close_date', 'start_date', 'competitor', 'quotation_id', 'contract_ref', 'notes'] },
  accounts: { t: 'crm_accounts', p: 'AC', search: ['number', 'industry', 'reg_number', '(SELECT name FROM customers WHERE customers.id = crm_accounts.customer_id)'], filters: ['status', 'manager_id', 'branch_id', 'customer_id'], perm: 'account_edit',
    f: ['customer_id', 'reg_number', 'industry', 'category', 'billing_address', 'manager_id', 'branch_id', 'status', 'customer_since', 'contract_ref', 'renewal_date', 'credit_ref', 'notes'] },
  offers: { t: 'crm_offers', p: 'OF', search: ['number', 'name', 'code'], filters: ['status', 'approval', 'offer_type', 'discount_type'], perm: 'offer_edit',
    f: ['name', 'description', 'code', 'offer_type', 'discount_type', 'discount_value', 'min_amount', 'max_discount', 'services', 'modes', 'scope', 'customer_types', 'customer_ids', 'locations', 'starts_on', 'ends_on', 'usage_limit', 'per_customer_limit', 'min_shipments', 'currency'] },
  campaigns: { t: 'crm_mkt_campaigns', p: 'MK', search: ['number', 'name'], filters: ['status', 'type', 'owner_id', 'branch_id'], perm: 'campaign_edit',
    f: ['name', 'type', 'description', 'segment', 'target_service', 'source', 'objective', 'starts_on', 'ends_on', 'budget', 'cost', 'expected_leads', 'expected_conversions', 'offer_id', 'channels', 'owner_id', 'branch_id'] },
  templates: { t: 'crm_templates', p: 'TP', search: ['number', 'name', 'subject'], filters: ['status', 'channel', 'category', 'approval', 'language'], perm: 'template_edit', f: ['name', 'category', 'channel', 'subject', 'body', 'language'] },
  comms: { t: 'crm_comm_campaigns', p: 'EC', search: ['number', 'name', 'subject'], filters: ['status', 'channel', 'type'], perm: 'comm_edit', f: ['name', 'type', 'channel', 'segment', 'template_id', 'subject', 'body', 'sender', 'mkt_campaign_id', 'timezone', 'owner_id'] },
  history: { t: 'crm_comm_logs', search: ['number', 'subject', 'contact_ref', 'provider_ref'], filters: ['status', 'channel', 'customer_id', 'campaign_id', 'kind'], perm: 'history', readonly: true },
};
const JSONF = ['segment', 'channels', 'services', 'modes', 'customer_types', 'customer_ids', 'locations', 'variables'];
const ent = (n) => { const e = ENT[n]; if (!e) throw err(404, 'Unknown CRM resource.'); return e; };
const present = (row) => { if (!row) return row; const o = { ...row }; for (const k of JSONF) if (k in o) o[k] = parse(o[k]); return o; };
const pick = (e, b) => { const o = {}; for (const k of e.f || []) if (b[k] !== undefined) o[k] = JSONF.includes(k) ? js(b[k]) : (typeof b[k] === 'string' ? (b[k].trim() === '' ? null : b[k].trim()) : b[k]); return o; };

async function list(name, qs = {}, u) {
  need(u, name === 'history' ? 'history' : 'view'); const e = ent(name); const w = ['1=1']; const r = {};
  if (e.soft) w.push('deleted_at IS NULL');
  for (const f of e.filters) if (qs[f] !== undefined && qs[f] !== '') { w.push(`${f} = :f_${f}`); r['f_' + f] = qs[f]; }
  if (qs.search) { w.push('(' + e.search.map((c, i) => `LOWER(${c}) LIKE :s${i}`).join(' OR ') + ')'); e.search.forEach((c, i) => { r['s' + i] = `%${String(qs.search).toLowerCase()}%`; }); }
  if (qs.from) { w.push('created_at >= :from'); r.from = qs.from; } if (qs.to) { w.push('created_at < :to'); r.to = qs.to + ' 23:59:59'; }
  if (['leads', 'opportunities', 'accounts', 'campaigns'].includes(name)) { const sc = scope(u); w.push('1=1' + sc.sql); Object.assign(r, sc.r); }
  // "name" is not a column on every table (leads/accounts/history): map it to that table's display column instead of failing with a 500.
  const NAME_COL = { leads: 'company', accounts: 'number', history: 'subject' };
  const sortable = ['id', 'created_at', 'status', 'name', 'est_value', 'value', 'followup_date', 'starts_on', 'sent_at']; let sort = sortable.includes(qs.sort) ? qs.sort : 'id'; if (sort === 'name' && NAME_COL[name]) sort = NAME_COL[name];
  if (name === 'history' && qs.exclude_tests) w.push("(idem_key IS NULL OR idem_key NOT LIKE 'test-%')"); const dir = String(qs.dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const per = Math.min(100, Math.max(1, parseInt(qs.per_page, 10) || 20)); const pg = Math.max(1, parseInt(qs.page, 10) || 1);
  const total = (await one(`SELECT COUNT(*) n FROM ${e.t} WHERE ${w.join(' AND ')}`, r)).n;
  let rows = await q(`SELECT * FROM ${e.t} WHERE ${w.join(' AND ')} ORDER BY ${sort} ${dir} LIMIT ${per} OFFSET ${(pg - 1) * per}`, r);
  rows = rows.map(present);
  if (name === 'opportunities') { const st = await q('SELECT id, name FROM crm_stages'); rows.forEach((o) => { o.stage = (st.find((z) => z.id === o.stage_id) || {}).name; }); }
  if (name === 'accounts') { const cs = await q('SELECT id, name, email, phone, city, country FROM customers'); rows.forEach((o) => { Object.assign(o, { customer: cs.find((c) => c.id === o.customer_id) || null }); }); }
  return { rows, meta: { total: Number(total), page: pg, per_page: per, pages: Math.max(1, Math.ceil(total / per)) } };
}

async function get(name, id, u) {
  need(u, name === 'history' ? 'history' : 'view'); const e = ent(name);
  const row = await one(`SELECT * FROM ${e.t} WHERE id = :id${e.soft ? ' AND deleted_at IS NULL' : ''}`, { id }); if (!row) throw err(404, 'Record not found.');
  const o = present(row); const ent2 = { leads: 'lead', opportunities: 'opportunity', accounts: 'account' }[name];
  if (ent2) o.activities = await q('SELECT a.*, u.name user_name FROM crm_activities a LEFT JOIN users u ON u.id = a.user_id WHERE entity = :e AND entity_id = :i ORDER BY a.id DESC', { e: ent2, i: id });
  if (name === 'accounts') { o.contacts = await q('SELECT * FROM crm_contacts WHERE account_id = :i ORDER BY is_primary DESC, id', { i: id }); o.customer = await one('SELECT id, code, name, email, phone, city, country, customer_type, status FROM customers WHERE id = :i', { i: o.customer_id }); }
  if (name === 'templates') o.versions = await q('SELECT id, version, subject, body, changed_by, created_at FROM crm_template_versions WHERE template_id = :i ORDER BY version DESC', { i: id });
  if (name === 'offers') o.redemptions = await q('SELECT * FROM crm_redemptions WHERE offer_id = :i ORDER BY id DESC LIMIT 100', { i: id });
  if (name === 'leads' && o.customer_id) o.customer = await one('SELECT id, code, name, email FROM customers WHERE id = :i', { i: o.customer_id });
  return o;
}

async function addActivity(entity, id, kind, subject, body, u, extra = {}, t) {
  await x('INSERT INTO crm_activities (entity, entity_id, kind, subject, body, due_at, meta, user_id, created_at, updated_at) VALUES (:e,:i,:k,:s,:b,:d,:m,:u,:t,:t)', { e: entity, i: id, k: kind, s: s(subject), b: s(body), d: extra.due_at || null, m: js(extra.meta), u: u ? u.id : null, t: nowTs() }, t);
}
const ACT = { leads: 'lead', opportunities: 'opportunity', accounts: 'account' };
const KINDS = ['Note', 'Call', 'Email', 'Meeting', 'Follow-up', 'Review', 'Contract Discussion', 'Complaint', 'Feedback', 'Renewal'];
async function activity(name, id, b, u) {
  const e = ent(name); need(u, e.perm); await get(name, id, u); const kind = KINDS.find((k) => k.toLowerCase() === String(b.kind || 'Note').toLowerCase()); if (!kind) throw err(422, 'Unknown activity type.');
  if (!s(b.subject) && !s(b.body)) throw err(422, 'Enter a subject or details.');
  if (kind === 'Follow-up' && !b.due_at) throw err(422, 'A follow-up needs a due date.');
  await addActivity(ACT[name], id, kind, b.subject, b.body, u, { due_at: b.due_at || null });
  if (name === 'leads' && kind === 'Follow-up') await x('UPDATE crm_leads SET followup_date = :d, status = CASE WHEN status IN (\'New\',\'Unassigned\',\'Assigned\',\'Contacted\') THEN \'Follow-up Required\' ELSE status END, updated_at = :t WHERE id = :i', { d: String(b.due_at).slice(0, 10), i: id, t: nowTs() });
  if (name === 'leads' && ['Call', 'Email', 'Meeting'].includes(kind)) await x("UPDATE crm_leads SET status = 'Contacted', updated_at = :t WHERE id = :i AND status IN ('New','Unassigned','Assigned')", { i: id, t: nowTs() });
  await audit(u, 'activity.' + kind, ACT[name], id, { subject: b.subject });
  return get(name, id, u);
}

// ── leads
const LEAD_STATUS = ['New', 'Unassigned', 'Assigned', 'Contacted', 'Follow-up Required', 'Qualified', 'Unqualified', 'Converted', 'Lost'];
const dedupeKey = (b) => { const k = (s(b.email) || '').toLowerCase() || (s(b.phone) || '').replace(/\D/g, ''); return k || null; };
async function dupes(b) {
  const em = (s(b.email) || '').toLowerCase(); const ph = normPhone(b.phone); if (!em && !ph) return { leads: [], customers: [] };
  // stored phones keep the user's formatting ("+91 00000 00001"), so normalise the column too before comparing
  const leads = await q(`SELECT id, number, company, contact_name, status FROM crm_leads WHERE deleted_at IS NULL AND status NOT IN ('Converted','Lost','Unqualified') AND ((:e <> '' AND LOWER(email) = :e) OR (:p <> '' AND ${PHONE_SQL('phone')} = :p))`, { e: em, p: ph });
  const customers = await q(`SELECT id, code, name FROM customers WHERE deleted_at IS NULL AND ((:e <> '' AND LOWER(email) = :e) OR (:p <> '' AND ${PHONE_SQL('phone')} = :p))`, { e: em, p: ph });
  return { leads, customers };
}
async function createLead(b, u, o = {}) {
  if (!o.system) need(u, 'lead_edit');
  if (!s(b.contact_name)) throw err(422, 'Contact person is required.', { contact_name: ['Required'] });
  if (!s(b.email) && !s(b.phone)) throw err(422, 'Enter an email or a phone number.', { email: ['Email or phone required'] });
  if (s(b.email) && !/^\S+@\S+\.\S+$/.test(b.email)) throw err(422, 'Enter a valid email address.', { email: ['Invalid'] });
  const d = await dupes(b);
  if (d.leads.length && !b.force) { if (o.system) return { lead: await get('leads', d.leads[0].id, { role: 'super_admin' }), duplicate: true }; const e = err(409, `A similar open lead already exists (${d.leads[0].number}).`); e.errors = { duplicates: d.leads }; throw e; }
  const rec = pick(ENT.leads, b); rec.source = rec.source || 'Other'; rec.status = rec.owner_id ? 'Assigned' : 'Unassigned';
  if (b.customer_id || d.customers.length) rec.customer_id = b.customer_id || d.customers[0].id;
  const n = num('LD'); const cols = Object.keys(rec);
  await x(`INSERT INTO crm_leads (number, dedupe_key, created_by, created_at, updated_at, ${cols.join(',')}) VALUES (:number,:dk,:cb,:t,:t,${cols.map((c) => ':' + c).join(',')})`, { ...rec, number: n, dk: dedupeKey(b), cb: u ? u.id : null, t: nowTs() });
  const lead = await one('SELECT * FROM crm_leads WHERE number = :n', { n });
  await addActivity('lead', lead.id, 'Note', 'Lead created', `Source: ${lead.source}`, u);
  await audit(u, 'lead.create', 'lead', lead.id, { source: lead.source });
  if (lead.contact_name && (lead.email || lead.phone)) await ack(lead);
  return o.system ? { lead, duplicate: false } : present(lead);
}
async function ack(lead) { // enquiry acknowledgement is transactional: sent regardless of promotional consent
  try { await Comm.dispatch({ customer_id: lead.customer_id, to: { email: lead.email, phone: lead.phone }, channel: lead.email ? 'Email' : 'SMS', kind: 'Transactional', subject: `We received your enquiry ${lead.number}`, body: `Hello ${lead.contact_name}, thank you for contacting ASHIA Logistics. Your enquiry reference is ${lead.number}. A sales representative will contact you shortly.`, idem: 'ack-' + lead.number }); } catch (e) { /* best effort */ }
}
async function updateLead(id, b, u) {
  need(u, 'lead_edit'); const cur = await get('leads', id, u); if (['Converted'].includes(cur.status) && b.status && b.status !== 'Converted') throw err(409, 'A converted lead cannot change status.');
  const rec = pick(ENT.leads, b); delete rec.owner_id; if (rec.status && !LEAD_STATUS.includes(rec.status)) throw err(422, 'Unknown lead status.');
  if (rec.status === 'Converted') throw err(422, 'Use Convert to convert a lead.');
  if (rec.status === 'Lost' && !s(b.lost_reason)) throw err(422, 'Record why the lead was lost.', { lost_reason: ['Required'] });
  if (b.lost_reason) rec.lost_reason = b.lost_reason; const cols = Object.keys(rec); if (!cols.length) return cur;
  await x(`UPDATE crm_leads SET ${cols.map((c) => `${c} = :${c}`).join(',')}, updated_at = :t WHERE id = :id`, { ...rec, id, t: nowTs() });
  if (rec.status && rec.status !== cur.status) await addActivity('lead', id, 'Note', `Status: ${cur.status} → ${rec.status}`, b.lost_reason, u);
  await audit(u, 'lead.update', 'lead', id, rec); return get('leads', id, u);
}
async function assign(id, b, u) {
  need(u, 'lead_assign'); const cur = await get('leads', id, u); const owner = await one('SELECT id, name FROM users WHERE id = :i AND is_active', { i: b.owner_id }); if (!owner) throw err(422, 'Choose an active sales employee.', { owner_id: ['Invalid'] });
  await x("UPDATE crm_leads SET owner_id = :o, branch_id = COALESCE(:b, branch_id), status = CASE WHEN status IN ('New','Unassigned') THEN 'Assigned' ELSE status END, updated_at = :t WHERE id = :i", { o: owner.id, b: b.branch_id || null, i: id, t: nowTs() });
  await addActivity('lead', id, 'Note', cur.owner_id ? 'Lead reassigned' : 'Lead assigned', `Assigned to ${owner.name}`, u); await audit(u, 'lead.assign', 'lead', id, { owner: owner.id }); return get('leads', id, u);
}
/** Converts to a customer (linking an existing one by id, email or phone - never a duplicate) and/or an opportunity. Idempotent and transactional. */
async function convertLead(id, b, u) {
  need(u, 'lead_convert');
  return sequelize.transaction(async (t) => {
    const lead = await one('SELECT * FROM crm_leads WHERE id = :i AND deleted_at IS NULL', { i: id }, t); if (!lead) throw err(404, 'Record not found.');
    if (lead.status === 'Converted' && !b.opportunity) throw err(409, 'This lead is already converted.');
    let cid = lead.customer_id; let created = false;
    if (b.customer_id) { if (!(await one('SELECT id FROM customers WHERE id = :i AND deleted_at IS NULL', { i: b.customer_id }, t))) throw err(422, 'Customer not found.'); cid = b.customer_id; }
    if (!cid && (b.to_customer || b.to_customer === undefined) && !b.opportunity_only) {
      const d = await one(`SELECT id FROM customers WHERE deleted_at IS NULL AND ((:e <> '' AND LOWER(email) = :e) OR (:p <> '' AND ${PHONE_SQL('phone')} = :p)) LIMIT 1`, { e: (lead.email || '').toLowerCase(), p: normPhone(lead.phone) }, t);
      if (d) cid = d.id; else {
        const code = num('CU'); await x('INSERT INTO customers (code, name, phone, email, city, country, address, customer_type, registration_source, status, kyc_status, created_at, updated_at) VALUES (:c,:n,:p,:e,:ci,:co,:a,:ty,\'CRM\',\'Active\',\'Pending\',:t,:t)', { c: code.slice(0, 20), n: lead.company || lead.contact_name, p: require('./PhoneNumbers').store(lead.phone, lead.country), e: lead.email, ci: lead.city, co: lead.country, a: lead.address, ty: lead.company ? 'Corporate' : 'Individual', t: nowTs() }, t);
        cid = (await one('SELECT id FROM customers WHERE code = :c', { c: code.slice(0, 20) }, t)).id; created = true;
      }
    }
    let opp = null;
    if (b.opportunity) { if (lead.opportunity_id) throw err(409, 'This lead already has an opportunity.'); opp = await createOpp({ name: b.opportunity_name || `${lead.company || lead.contact_name} - ${lead.service || 'Freight'}`, lead_id: id, customer_id: cid, company: lead.company, contact_name: lead.contact_name, owner_id: lead.owner_id, branch_id: lead.branch_id, service: lead.service, scope: lead.scope, monthly_shipments: lead.monthly_shipments, value: lead.est_value || 0, start_date: lead.start_date, currency: b.currency || await leadCurrency(lead, t) }, u, t, true); }
    // the enquiry acknowledgement was logged before the customer existed: attach it to the customer's communication history
    if (cid) await x('UPDATE crm_comm_logs SET customer_id = :c, updated_at = :t WHERE customer_id IS NULL AND idem_key = :k', { c: cid, k: 'ack-' + lead.number, t: nowTs() }, t);
    await x("UPDATE crm_leads SET customer_id = :c, opportunity_id = COALESCE(:o, opportunity_id), status = :s, updated_at = :t WHERE id = :i", { c: cid, o: opp ? opp.id : null, s: opp && !cid ? 'Qualified' : 'Converted', i: id, t: nowTs() }, t);
    await addActivity('lead', id, 'Note', 'Lead converted', `${cid ? (created ? 'New customer created' : 'Linked to existing customer') : ''}${opp ? ' · opportunity ' + opp.number : ''}`, u, {}, t);
    await audit(u, 'lead.convert', 'lead', id, { customer_id: cid, created, opportunity: opp && opp.id });
    return { customer_id: cid, customer_created: created, opportunity_id: opp ? opp.id : null };
  }).then(async (r) => { if (r.customer_id) require('./Notifier').notify(r.customer_id, 'account', 'Welcome to ASHIA Logistics', 'Your account is ready.', {}).catch(() => {}); return { ...r, lead: await get('leads', id, u) }; });
}

/** Deal currency for a lead: its country, else its branch's country, else null (column default applies). */
async function leadCurrency(lead, t) {
  let c = currencyFor(lead.country); if (c) return c;
  if (lead.branch_id) { const br = await one('SELECT country FROM branches WHERE id = :i', { i: lead.branch_id }, t).catch(() => null); c = br && currencyFor(br.country); }
  return c || undefined;
}
/** A linked quotation must exist and belong to the opportunity's customer. */
async function checkQuotation(qid, customerId, t) {
  if (qid === undefined || qid === null || qid === '') return;
  const qt = await one('SELECT id, customer_id FROM quotations WHERE id = :i', { i: qid }, t).catch(() => null);
  if (!qt) throw err(422, 'Quotation not found.', { quotation_id: ['Quotation not found'] });
  if (customerId && qt.customer_id && Number(qt.customer_id) !== Number(customerId)) throw err(422, 'This quotation belongs to a different customer.', { quotation_id: ['Different customer'] });
}

// ── pipeline
async function stages() { return q('SELECT * FROM crm_stages WHERE active ORDER BY position'); }
async function saveStage(id, b, u) { need(u, 'stages'); if (!s(b.name)) throw err(422, 'Stage name is required.'); const t = nowTs(); if (id) await x('UPDATE crm_stages SET name=:n, probability=:p, position=COALESCE(:o,position), active=COALESCE(:a,active), updated_at=:t WHERE id=:i', { n: b.name, p: b.probability || 0, o: b.position || null, a: b.active === undefined ? null : !!b.active, i: id, t }); else await x('INSERT INTO crm_stages (name, position, probability, is_won, is_lost, active, created_at, updated_at) VALUES (:n, (SELECT COALESCE(MAX(position),0)+1 FROM crm_stages), :p, false, false, true, :t, :t)', { n: b.name, p: b.probability || 0, t }); return stages(); }
async function createOpp(b, u, t, system) {
  if (!system) need(u, 'opp_edit'); if (!s(b.name)) throw err(422, 'Opportunity name is required.', { name: ['Required'] });
  if (b.value !== undefined && !(Number(b.value) >= 0)) throw err(422, 'Deal value must be zero or more.', { value: ['Invalid'] });
  if (b.probability !== undefined && !(Number(b.probability) >= 0 && Number(b.probability) <= 100)) throw err(422, 'Probability must be 0-100.', { probability: ['Invalid'] });
  await checkQuotation(b.quotation_id, b.customer_id, t);
  const st = await one('SELECT * FROM crm_stages WHERE active ORDER BY position LIMIT 1', {}, t); const rec = pick(ENT.opportunities, b); const n = num('OP'); const cols = Object.keys(rec);
  if (b.lead_id && !system) { const l = await one('SELECT opportunity_id FROM crm_leads WHERE id = :i', { i: b.lead_id }, t); if (!l) throw err(422, 'Choose a lead from the list.', { lead_id: ['Lead not found'] }); if (l.opportunity_id) throw err(409, 'This lead already has an opportunity.'); }
  await x(`INSERT INTO crm_opportunities (number, stage_id, created_by, created_at, updated_at, ${cols.join(',')}) VALUES (:number,:st,:cb,:t,:t,${cols.map((c) => ':' + c).join(',')})`, { ...rec, number: n, st: st.id, cb: u ? u.id : null, t: nowTs() }, t);
  const o = await one('SELECT * FROM crm_opportunities WHERE number = :n', { n }, t);
  if (b.probability === undefined) await x('UPDATE crm_opportunities SET probability = :p WHERE id = :i', { p: st.probability, i: o.id }, t);
  if (b.lead_id && !system) await x('UPDATE crm_leads SET opportunity_id = :o, updated_at = :t WHERE id = :l', { o: o.id, l: b.lead_id, t: nowTs() }, t);
  await addActivity('opportunity', o.id, 'Note', 'Opportunity created', null, u, {}, t); await audit(u, 'opportunity.create', 'opportunity', o.id, {});
  return o;
}
async function updateOpp(id, b, u) {
  need(u, 'opp_edit'); const cur = await get('opportunities', id, u); if (cur.status !== 'Open') throw err(409, `A ${cur.status} opportunity cannot be edited.`);
  const rec = pick(ENT.opportunities, b); if (rec.quotation_id !== undefined) await checkQuotation(rec.quotation_id, rec.customer_id || cur.customer_id); if (rec.value !== undefined && !(Number(rec.value) >= 0)) throw err(422, 'Deal value must be zero or more.'); if (rec.probability !== undefined && !(Number(rec.probability) >= 0 && Number(rec.probability) <= 100)) throw err(422, 'Probability must be 0-100.');
  const cols = Object.keys(rec); if (cols.length) await x(`UPDATE crm_opportunities SET ${cols.map((c) => `${c} = :${c}`).join(',')}, updated_at = :t WHERE id = :id`, { ...rec, id, t: nowTs() }); await audit(u, 'opportunity.update', 'opportunity', id, rec); return get('opportunities', id, u);
}
async function setStage(id, b, u) {
  need(u, 'opp_edit'); const cur = await get('opportunities', id, u); if (cur.status !== 'Open') throw err(409, `A ${cur.status} opportunity cannot change stage.`);
  const st = await one('SELECT * FROM crm_stages WHERE id = :i AND active', { i: b.stage_id }); if (!st) throw err(422, 'Unknown stage.');
  if (st.is_won) return win(id, b, u); if (st.is_lost) return lose(id, b, u);
  await x('UPDATE crm_opportunities SET stage_id = :s, probability = :p, updated_at = :t WHERE id = :i', { s: st.id, p: st.probability, i: id, t: nowTs() });
  await addActivity('opportunity', id, 'Note', `Stage changed to ${st.name}`, null, u); await audit(u, 'opportunity.stage', 'opportunity', id, { stage: st.name }); return get('opportunities', id, u);
}
/** Won links the customer, accepted quotation and booking; it does NOT recognise revenue (that follows invoices/payments in Finance). */
async function win(id, b, u) {
  need(u, 'opp_close'); const cur = await get('opportunities', id, u); if (cur.status !== 'Open') throw err(409, `This opportunity is already ${cur.status}.`);
  const won = await one('SELECT id FROM crm_stages WHERE is_won LIMIT 1');
  return sequelize.transaction(async (t) => {
    let cid = cur.customer_id; if (!cid && cur.lead_id) { const l = await one('SELECT customer_id FROM crm_leads WHERE id = :i', { i: cur.lead_id }, t); cid = l && l.customer_id; }
    if (!cid) throw err(422, 'Link or convert the lead to a customer before marking the opportunity Won.');
    let bk = b.booking_id || null; if (!bk && cur.quotation_id) { const qt = await one('SELECT booking_id FROM quotations WHERE id = :i', { i: cur.quotation_id }, t); bk = qt && qt.booking_id; }
    await x("UPDATE crm_opportunities SET status='Won', stage_id=:s, probability=100, customer_id=:c, booking_id=:b, closed_at=:t, updated_at=:t WHERE id=:i", { s: won.id, c: cid, b: bk, i: id, t: nowTs() }, t);
    if (cur.lead_id) await x("UPDATE crm_leads SET status='Converted', customer_id=:c, updated_at=:t WHERE id=:l", { c: cid, l: cur.lead_id, t: nowTs() }, t);
    await addActivity('opportunity', id, 'Note', 'Opportunity won', bk ? 'Linked to booking' : null, u, {}, t); await audit(u, 'opportunity.won', 'opportunity', id, { booking: bk });
  }).then(() => get('opportunities', id, u));
}
async function lose(id, b, u) {
  need(u, 'opp_close'); const cur = await get('opportunities', id, u); if (cur.status !== 'Open') throw err(409, `This opportunity is already ${cur.status}.`); if (!s(b.reason)) throw err(422, 'A loss reason is required.', { reason: ['Required'] });
  const lost = await one('SELECT id FROM crm_stages WHERE is_lost LIMIT 1'); await x("UPDATE crm_opportunities SET status='Lost', stage_id=:s, probability=0, lost_reason=:r, closed_at=:t, updated_at=:t WHERE id=:i", { s: lost.id, r: b.reason, i: id, t: nowTs() });
  await addActivity('opportunity', id, 'Note', 'Opportunity lost', b.reason, u); await audit(u, 'opportunity.lost', 'opportunity', id, { reason: b.reason }); return get('opportunities', id, u);
}

// ── corporate accounts (link to existing customers)
async function createAccount(b, u) {
  need(u, 'account_edit'); const c = await one('SELECT id, name, customer_type, created_at FROM customers WHERE id = :i AND deleted_at IS NULL', { i: b.customer_id }); if (!c) throw err(422, 'Choose an existing customer to link.', { customer_id: ['Required'] });
  if (await one('SELECT id FROM crm_accounts WHERE customer_id = :i', { i: c.id })) throw err(409, 'This customer already has a corporate relationship account.');
  const rec = pick(ENT.accounts, b); const n = num('AC'); rec.customer_since = rec.customer_since || (c.created_at ? new Date(c.created_at).toISOString() : today()).slice(0, 10); const cols = Object.keys(rec); // cols after the default so it is saved
  await x(`INSERT INTO crm_accounts (number, created_at, updated_at, ${cols.join(',')}) VALUES (:number,:t,:t,${cols.map((k) => ':' + k).join(',')})`, { ...rec, number: n, t: nowTs() });
  const a = await one('SELECT id FROM crm_accounts WHERE number = :n', { n }); await audit(u, 'account.create', 'account', a.id, { customer_id: c.id }); return get('accounts', a.id, u);
}
async function updateAccount(id, b, u) { need(u, 'account_edit'); await get('accounts', id, u); const rec = pick(ENT.accounts, b); delete rec.customer_id; const cols = Object.keys(rec); if (cols.length) await x(`UPDATE crm_accounts SET ${cols.map((c) => `${c} = :${c}`).join(',')}, updated_at = :t WHERE id = :id`, { ...rec, id, t: nowTs() }); await audit(u, 'account.update', 'account', id, rec); return get('accounts', id, u); }
async function addContact(id, b, u) {
  need(u, 'account_edit'); await get('accounts', id, u); if (!s(b.name)) throw err(422, 'Contact name is required.', { name: ['Required'] }); if (!s(b.email) && !s(b.phone)) throw err(422, 'Enter an email or phone.');
  if (b.email && !/^\S+@\S+\.\S+$/.test(b.email)) throw err(422, 'Enter a valid email address.');
  await sequelize.transaction(async (t) => { if (b.is_primary) await x('UPDATE crm_contacts SET is_primary = false WHERE account_id = :i', { i: id }, t); const first = !(await one('SELECT id FROM crm_contacts WHERE account_id = :i', { i: id }, t));
    await x('INSERT INTO crm_contacts (account_id, name, designation, department, email, phone, type, is_primary, channel, created_at, updated_at) VALUES (:a,:n,:d,:de,:e,:p,:ty,:pr,:ch,:t,:t)', { a: id, n: b.name, d: s(b.designation), de: s(b.department), e: s(b.email), p: s(b.phone), ty: b.type || 'General', pr: !!b.is_primary || first, ch: b.channel || 'Email', t: nowTs() }, t); });
  await audit(u, 'account.contact', 'account', id, { name: b.name }); return get('accounts', id, u);
}
async function accountHistory(id, u) {
  need(u, 'history'); const a = await get('accounts', id, u); const c = a.customer_id; const r = { c };
  const safe = (sql) => q(sql, r).catch(() => []);
  return { account: a, bookings: await safe('SELECT id, number, service, origin, destination, amount, status, created_at FROM bookings WHERE customer_id = :c ORDER BY id DESC LIMIT 50'), shipments: await safe('SELECT id, number, status, origin, destination, created_at FROM shipments WHERE customer_id = :c ORDER BY id DESC LIMIT 50'),
    invoices: (await safe('SELECT * FROM invoices WHERE customer_id = :c ORDER BY id DESC LIMIT 50')).map((i) => ({ id: i.id, number: i.number, booking_id: i.booking_id, total: i.total != null ? i.total : i.amount, paid: i.paid, status: i.status || (Number(i.paid || 0) >= Number(i.total != null ? i.total : i.amount || 0) && Number(i.paid || 0) > 0 ? 'Paid' : 'Unpaid'), due_on: i.due_on, created_at: i.created_at })), // invoices has amount/paid (no total column): the old query failed silently and always showed none complaints: await safe('SELECT * FROM complaints WHERE customer_id = :c ORDER BY id DESC LIMIT 25'),
    payments: can(u, 'export') || u.role === 'finance_manager' ? await safe('SELECT * FROM payments WHERE customer_id = :c ORDER BY id DESC LIMIT 50') : null, communications: await q('SELECT id, number, channel, kind, subject, status, sent_at FROM crm_comm_logs WHERE customer_id = :c ORDER BY id DESC LIMIT 50', r) };
}

// ── offers
const OFFER_STATE = { Draft: ['Draft'] };
async function offerSave(id, b, u) {
  need(u, 'offer_edit'); const rec = pick(ENT.offers, b); const v = {};
  if (id) { const cur = await get('offers', id, u); if (cur.status !== 'Draft') throw err(409, 'Only a draft offer can be edited.');
    // terms that were submitted or approved must not change behind the approver's back: reject (back to editable) first
    if (['Pending', 'Approved'].includes(cur.approval)) throw err(409, cur.approval === 'Pending' ? 'This offer is awaiting approval and cannot be edited. Ask an approver to reject it first.' : 'An approved offer cannot be edited. Create a new offer instead.'); }
  const all = id ? { ...(await get('offers', id, u)), ...b } : b;
  if (!s(all.name)) v.name = ['Required']; if (!s(all.code) && !id) rec.code = null; if (!(Number(all.discount_value) > 0)) v.discount_value = ['Must be greater than 0']; if (all.discount_type === 'Percentage' && Number(all.discount_value) > 100) v.discount_value = ['Percentage cannot exceed 100'];
  if (!all.starts_on || !all.ends_on || all.ends_on < all.starts_on) v.ends_on = ['End date must be on or after start date']; if (Object.keys(v).length) throw err(422, 'Please correct the highlighted fields.', v);
  if (!id && !rec.code) rec.code = ('ASH' + Math.random().toString(36).slice(2, 8)).toUpperCase(); if (rec.code) rec.code = rec.code.toUpperCase().replace(/\s+/g, '');
  if (rec.code && await one('SELECT id FROM crm_offers WHERE code = :c AND id <> :i', { c: rec.code, i: id || 0 })) throw err(409, 'This promotional code is already in use.', { code: ['Already in use'] });
  const cols = Object.keys(rec);
  if (id) await x(`UPDATE crm_offers SET ${cols.map((c) => `${c} = :${c}`).join(',')}, updated_at = :t WHERE id = :id`, { ...rec, id, t: nowTs() });
  else { const n = num('OF'); await x(`INSERT INTO crm_offers (number, created_by, created_at, updated_at, ${cols.join(',')}) VALUES (:number,:cb,:t,:t,${cols.map((c) => ':' + c).join(',')})`, { ...rec, number: n, cb: u.id, t: nowTs() }); id = (await one('SELECT id FROM crm_offers WHERE number = :n', { n })).id; }
  await audit(u, id ? 'offer.save' : 'offer.create', 'offer', id, { code: rec.code }); return get('offers', id, u);
}
async function offerAction(id, act, u) {
  const o = await get('offers', id, u); const t = nowTs();
  if (act === 'submit') { need(u, 'offer_edit'); if (o.approval !== 'Draft' && o.approval !== 'Rejected') throw err(409, 'Already submitted.'); await x("UPDATE crm_offers SET approval='Pending', updated_at=:t WHERE id=:i", { i: id, t }); }
  else if (act === 'approve') { need(u, 'offer_approve'); if (o.approval !== 'Pending') throw err(409, 'Only a submitted offer can be approved.'); if (o.created_by === u.id && u.role !== 'super_admin') throw err(403, 'You cannot approve your own offer.'); await x("UPDATE crm_offers SET approval='Approved', approved_by=:u, updated_at=:t WHERE id=:i", { i: id, u: u.id, t }); }
  else if (act === 'reject') { need(u, 'offer_approve'); await x("UPDATE crm_offers SET approval='Rejected', updated_at=:t WHERE id=:i", { i: id, t }); }
  else if (act === 'activate') { need(u, 'offer_edit'); if (o.approval !== 'Approved') throw err(409, 'The offer must be approved before it can be activated.'); if (o.ends_on < today()) throw err(409, 'The validity period has ended.'); await x("UPDATE crm_offers SET status='Active', updated_at=:t WHERE id=:i", { i: id, t }); }
  else if (act === 'pause') { need(u, 'offer_edit'); if (o.status !== 'Active') throw err(409, 'Only an active offer can be paused.'); await x("UPDATE crm_offers SET status='Paused', updated_at=:t WHERE id=:i", { i: id, t }); }
  else if (act === 'expire') { need(u, 'offer_edit'); await x("UPDATE crm_offers SET status='Expired', updated_at=:t WHERE id=:i", { i: id, t }); } else throw err(404, 'Unknown action.');
  await audit(u, 'offer.' + act, 'offer', id, {}); if (act === 'approve') await audit(u, 'offer.approved.notice', 'offer', id, {}); return get('offers', id, u);
}
/** Server-side discount calculation. `amount` is the base price (from a quotation/booking the caller owns, or a priced quote), never a client-supplied discount. */
async function validateCode(code, ctx, t) {
  const o = await one('SELECT * FROM crm_offers WHERE code = :c', { c: String(code || '').toUpperCase().replace(/\s+/g, '') }, t); const bad = (m) => { throw err(422, m, { code: [m] }); };
  if (!o) bad('This promotional code is not valid.'); if (o.status !== 'Active' || o.approval !== 'Approved') bad('This promotional code is not active.'); if (today() < String(o.starts_on).slice(0, 10) || today() > String(o.ends_on).slice(0, 10)) bad('This promotional code has expired or is not yet valid.');
  const amount = Number(ctx.amount); if (!(amount > 0)) bad('A booking amount is required to apply a code.'); if (amount < Number(o.min_amount || 0)) bad(`Minimum booking amount is ${o.min_amount} ${o.currency}.`);
  if (o.usage_limit != null && o.used >= o.usage_limit) bad('This promotional code has reached its usage limit.');
  const cust = ctx.customer_id ? await one('SELECT * FROM customers WHERE id = :i', { i: ctx.customer_id }, t) : null; if (!cust) bad('Sign in as a customer to use a promotional code.');
  const ids = parse(o.customer_ids) || []; const types = parse(o.customer_types) || []; const svc = parse(o.services) || []; const locs = parse(o.locations) || [];
  if (ids.length && !ids.map(Number).includes(Number(cust.id))) bad('This code is not available for your account.'); if (types.length && !types.includes(cust.customer_type)) bad('This code is not available for your customer type.');
  if (svc.length && ctx.service && !svc.map((v) => v.toLowerCase()).includes(String(ctx.service).toLowerCase())) bad('This code does not apply to the selected service.');
  if (o.scope !== 'Both' && ctx.scope && o.scope.toLowerCase() !== String(ctx.scope).toLowerCase()) bad(`This code applies to ${o.scope} shipments only.`);
  if (locs.length && ctx.origin && !locs.some((l) => `${ctx.origin} ${ctx.destination || ''}`.toLowerCase().includes(String(l).toLowerCase()))) bad('This code does not apply to this route.');
  const mine = (await one('SELECT COUNT(*) n FROM crm_redemptions WHERE offer_id = :o AND customer_id = :c', { o: o.id, c: cust.id }, t)).n; if (o.per_customer_limit != null && mine >= o.per_customer_limit) bad('You have already used this code the maximum number of times.');
  if (o.discount_type === 'First Booking Discount' && (await one('SELECT COUNT(*) n FROM bookings WHERE customer_id = :c', { c: cust.id }, t)).n > 0) bad('This code is for first bookings only.');
  let d = ['Fixed Amount Discount'].includes(o.discount_type) ? Number(o.discount_value) : amount * Number(o.discount_value) / 100; if (o.max_discount != null) d = Math.min(d, Number(o.max_discount)); d = Math.min(Math.round(d * 100) / 100, amount);
  return { offer_id: o.id, code: o.code, name: o.name, base_amount: amount, discount: d, final_amount: Math.round((amount - d) * 100) / 100, currency: o.currency };
}
/** Redeems for a booking/quotation owned by the customer. Amount comes from the database; the usage limit is enforced atomically; one discount per booking. */
async function redeem(code, customerId, ref) {
  return sequelize.transaction(async (t) => {
    // serialise redemptions of the same code: without this lock two simultaneous requests can both pass the per-customer limit check
    if (sequelize.getDialect() === 'postgres') await x('SELECT id FROM crm_offers WHERE code = :c FOR UPDATE', { c: String(code || '').toUpperCase().replace(/\s+/g, '') }, t);
    const tbl = ref.type === 'quotation' ? 'quotations' : 'bookings'; const rec = await one(`SELECT * FROM ${tbl} WHERE id = :i AND customer_id = :c`, { i: ref.id, c: customerId }, t); if (!rec) throw err(404, 'Booking not found.');
    if (await one('SELECT id FROM crm_redemptions WHERE ref_type = :r AND ref_id = :i', { r: ref.type, i: ref.id }, t)) throw err(409, 'A promotional code has already been applied to this booking.');
    if (['Cancelled', 'Delivered', 'Completed'].includes(rec.status)) throw err(409, `A code cannot be applied to a ${rec.status} booking.`);
    const v = await validateCode(code, { customer_id: customerId, amount: rec.amount, service: rec.service }, t);
    const up = await x("UPDATE crm_offers SET used = used + 1, updated_at = :t WHERE id = :o AND status = 'Active' AND (usage_limit IS NULL OR used < usage_limit)", { o: v.offer_id, t: nowTs() }, t);
    const affected = Array.isArray(up) ? (up[1] && (up[1].rowCount !== undefined ? up[1].rowCount : up[1].changes !== undefined ? up[1].changes : up[1])) : 1; if (affected === 0) throw err(422, 'This promotional code has reached its usage limit.');
    await x('INSERT INTO crm_redemptions (offer_id, customer_id, ref_type, ref_id, ref_no, base_amount, discount, final_amount, created_at, updated_at) VALUES (:o,:c,:rt,:ri,:rn,:b,:d,:f,:t,:t)', { o: v.offer_id, c: customerId, rt: ref.type, ri: ref.id, rn: rec.number, b: v.base_amount, d: v.discount, f: v.final_amount, t: nowTs() }, t);
    await x(`UPDATE ${tbl} SET amount = :a, updated_at = :t WHERE id = :i`, { a: v.final_amount, i: ref.id, t: nowTs() }, t); // finance (invoices) bills the discounted amount
    return { ...v, reference: rec.number };
  });
}

// ── templates
const VARS = { customer_name: 'Customer Name', company_name: 'Company Name', lead_number: 'Enquiry / Lead Number', booking_number: 'Booking Number', quotation_number: 'Quotation Number', shipment_number: 'Shipment Number', invoice_number: 'Invoice Number', amount: 'Amount', currency: 'Currency', pickup_location: 'Pickup Location', delivery_location: 'Delivery Location', tracking_reference: 'Tracking Reference', support_contact: 'Support Contact' };
const SAMPLE = { customer_name: 'Jean Mballa', company_name: 'Douala Trading SA', lead_number: 'LD-SAMPLE01', booking_number: 'BK-1042', quotation_number: 'QT-2201', shipment_number: 'SH-8890', invoice_number: 'INV-3301', amount: '250,000', currency: 'XAF', pickup_location: 'Douala', delivery_location: 'Yaoundé', tracking_reference: 'TRK123456', support_contact: process.env.SUPPORT_PHONE || '+237 600 000 000' };
const used = (txt) => [...new Set([...String(txt || '').matchAll(/\{\{\s*([a-z_]+)\s*\}\}/g)].map((m) => m[1]))];
const render = (txt, vars) => String(txt || '').replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (m, k) => (vars[k] === undefined || vars[k] === null || vars[k] === '' ? m : String(vars[k])));
const unresolved = (txt) => used(txt);
function checkTemplate(b) { const v = {}; if (!s(b.name)) v.name = ['Required']; if (!['Email', 'SMS', 'Push'].includes(b.channel)) v.channel = ['Choose Email, SMS or Push']; if (!s(b.body)) v.body = ['Required']; if (b.channel === 'Email' && !s(b.subject)) v.subject = ['Subject required for email']; if (b.channel === 'SMS' && String(b.body || '').length > 480) v.body = ['SMS is limited to 480 characters']; const unk = used(`${b.subject} ${b.body}`).filter((k) => !VARS[k]); if (unk.length) v.body = [`Unknown variables: ${unk.join(', ')}`]; if (Object.keys(v).length) throw err(422, 'Please correct the highlighted fields.', v); }
async function templateSave(id, b, u) {
  need(u, 'template_edit'); const cur = id ? await get('templates', id, u) : null; const all = { ...(cur || {}), ...b }; checkTemplate(all); const rec = pick(ENT.templates, b); rec.variables = js(used(`${all.subject} ${all.body}`));
  if (cur) { const changed = (b.body !== undefined && b.body !== cur.body) || (b.subject !== undefined && b.subject !== cur.subject); const ver = changed ? cur.version + 1 : cur.version; const cols = Object.keys(rec);
    await x('INSERT INTO crm_template_versions (template_id, version, subject, body, changed_by, created_at, updated_at) VALUES (:i,:v,:s,:b,:u,:t,:t)', { i: id, v: cur.version, s: cur.subject, b: cur.body, u: u.id, t: nowTs() }).catch(() => {});
    await x(`UPDATE crm_templates SET ${cols.map((c) => `${c} = :${c}`).join(',')}, version = :ver, updated_by = :u, approval = CASE WHEN :ch THEN 'Pending' ELSE approval END, status = CASE WHEN :ch THEN 'Draft' ELSE status END, updated_at = :t WHERE id = :id`, { ...rec, ver, u: u.id, ch: changed, id, t: nowTs() }); }
  else { const n = num('TP'); const cols = Object.keys(rec); await x(`INSERT INTO crm_templates (number, created_by, updated_by, created_at, updated_at, ${cols.join(',')}) VALUES (:number,:u,:u,:t,:t,${cols.map((c) => ':' + c).join(',')})`, { ...rec, number: n, u: u.id, t: nowTs() }); id = (await one('SELECT id FROM crm_templates WHERE number = :n', { n })).id; }
  await audit(u, 'template.save', 'template', id, {}); return get('templates', id, u);
}
async function templateAction(id, act, u) {
  const tp = await get('templates', id, u); const t = nowTs();
  if (act === 'approve') { need(u, 'template_approve'); await x("UPDATE crm_templates SET approval='Approved', updated_at=:t WHERE id=:i", { i: id, t }); }
  else if (act === 'activate') { need(u, 'template_edit'); if (tp.approval !== 'Approved') throw err(409, 'Approve the template before activating it.'); await x("UPDATE crm_templates SET status='Active', updated_at=:t WHERE id=:i", { i: id, t }); }
  else if (act === 'deactivate') { need(u, 'template_edit'); await x("UPDATE crm_templates SET status='Inactive', updated_at=:t WHERE id=:i", { i: id, t }); }
  else if (act === 'duplicate') { need(u, 'template_edit'); return templateSave(null, { name: `${tp.name} (copy)`, category: tp.category, channel: tp.channel, subject: tp.subject, body: tp.body, language: tp.language }, u); } else throw err(404, 'Unknown action.');
  await audit(u, 'template.' + act, 'template', id, {}); return get('templates', id, u);
}
async function preview(id, b, u) { const tp = id ? await get('templates', id, u) : b; const vars = { ...SAMPLE, ...(b.vars || {}) }; return { subject: render(tp.subject, vars), body: render(tp.body, vars), variables: used(`${tp.subject} ${tp.body}`), unresolved: unresolved(render(`${tp.subject} ${tp.body}`, vars)) }; }

// ── communication: provider abstraction, consent, logging. Nothing is reported Delivered without a provider callback.
const Providers = {
  async Email(to, subject, body) { const m = process.env.MAIL_MAILER || require('../config').mail.default; if (['log', 'array'].includes(m)) throw new Error('Email provider not configured (MAIL_MAILER=smtp required)'); const r = await require('../utils/mailer').send({ to, subject, text: body }); return (r && (r.messageId || r.id)) || null; },
  async SMS(to, subject, body) { const ok = await require('./Sms').send(to, body); if (!ok) throw new Error(process.env.SMS_GATEWAY_URL ? 'SMS gateway rejected the message' : 'SMS provider not configured (SMS_GATEWAY_URL)'); return 'sms-' + Date.now(); },
  async Push(to, subject, body, customerId) { if (!customerId) throw new Error('Push needs a registered customer'); const devs = (await q('SELECT id FROM device_tokens WHERE customer_id = :c', { c: customerId }).catch(() => [])).length; if (!devs) throw new Error('No registered device'); await require('./Push').sendToCustomer(customerId, subject, body, { type: 'promo' }); return 'push-' + Date.now(); },
};
const Comm = {
  /** Eligibility: promotional needs opt-in for that channel and no suppression; transactional is never blocked by promotional opt-out. */
  async eligible(kind, channel, customerId, to) {
    if (kind === 'Transactional') return { ok: true, consent: 'Transactional' };
    const addr = String(channel === 'Email' ? to.email : to.phone || '').toLowerCase(); if (addr && await one('SELECT id FROM crm_suppressions WHERE channel = :c AND address = :a', { c: channel, a: addr })) return { ok: false, why: 'Suppressed' };
    const p = customerId ? await one('SELECT * FROM crm_preferences WHERE customer_id = :c', { c: customerId }) : null; const col = { Email: 'promo_email', SMS: 'promo_sms', Push: 'promo_push' }[channel];
    if (!p || !p[col]) return { ok: false, why: 'No marketing consent' }; return { ok: true, consent: `${channel} opt-in via ${p.consent_source || 'unknown'} at ${p.consent_at ? new Date(p.consent_at).toISOString().slice(0, 10) : '-'}` };
  },
  /** Logs and sends one message. `idem` makes repeated dispatch of the same message a no-op. */
  async dispatch(m) {
    const { channel, kind = 'Promotional' } = m; const to = m.to || {}; const addr = channel === 'Email' ? to.email : to.phone;
    if (m.idem) { const ex = await one('SELECT id, status FROM crm_comm_logs WHERE idem_key = :k', { k: m.idem }); if (ex) return { id: ex.id, status: ex.status, duplicate: true }; }
    const miss = unresolved(`${m.subject} ${m.body}`); const el = await Comm.eligible(kind, channel, m.customer_id, to); const n = num('CM');
    let status = 'Queued'; let failure = null; if (!el.ok) { status = 'Suppressed'; failure = el.why; } else if (miss.length) { status = 'Failed'; failure = `Unresolved variables: ${miss.join(', ')}`; } else if (!addr && channel !== 'Push') { status = 'Failed'; failure = `No ${channel === 'Email' ? 'email address' : 'phone number'}`; }
    await x('INSERT INTO crm_comm_logs (number, customer_id, contact_ref, campaign_id, mkt_campaign_id, template_id, channel, kind, subject, body, status, failure, consent, idem_key, created_at, updated_at) VALUES (:n,:c,:r,:cp,:mk,:tp,:ch,:k,:s,:b,:st,:f,:co,:ik,:t,:t)', { n, c: m.customer_id || null, r: addr || null, cp: m.campaign_id || null, mk: m.mkt_campaign_id || null, tp: m.template_id || null, ch: channel, k: kind, s: m.subject || null, b: m.body, st: status, f: failure, co: el.consent || null, ik: m.idem || null, t: nowTs() });
    const log = await one('SELECT * FROM crm_comm_logs WHERE number = :n', { n }); if (status === 'Queued' && !m.defer) return Comm.deliver(log.id, to);
    return { id: log.id, status };
  },
  async deliver(logId, to) {
    const log = await one('SELECT * FROM crm_comm_logs WHERE id = :i', { i: logId }); if (!log || !['Queued', 'Failed'].includes(log.status)) return { id: logId, status: log && log.status };
    if (!to) { const c = log.customer_id ? await one('SELECT c.phone, c.email FROM customers c WHERE c.id = :i', { i: log.customer_id }) : null; to = { email: log.channel === 'Email' ? log.contact_ref : (c && c.email), phone: log.channel !== 'Email' ? log.contact_ref : (c && c.phone) }; }
    await x("UPDATE crm_comm_logs SET status='Processing', attempts = attempts + 1, updated_at=:t WHERE id=:i", { i: logId, t: nowTs() });
    try { const ref = await Providers[log.channel](log.channel === 'Email' ? to.email : to.phone, log.subject, log.body, log.customer_id); await x("UPDATE crm_comm_logs SET status='Sent', provider_ref=:r, sent_at=:t, failure=NULL, updated_at=:t WHERE id=:i", { r: ref, i: logId, t: nowTs() }); return { id: logId, status: 'Sent' }; }
    catch (e) { await x("UPDATE crm_comm_logs SET status='Failed', failure=:f, updated_at=:t WHERE id=:i", { f: String(e.message).slice(0, 250), i: logId, t: nowTs() }); return { id: logId, status: 'Failed', failure: e.message }; }
  },
  /** Provider callback (webhook). Idempotent: an event never moves a message backwards. */
  async callback(channel, ev) {
    const RANK = { Queued: 0, Processing: 1, Sent: 2, Delivered: 3, Bounced: 3, Failed: 3 }; const map = { delivered: 'Delivered', bounced: 'Bounced', failed: 'Failed', opened: null, clicked: null, sent: 'Sent' }; const k = String(ev.event || '').toLowerCase();
    const log = await one('SELECT * FROM crm_comm_logs WHERE provider_ref = :r AND channel = :c', { r: ev.provider_ref, c: channel }); if (!log) throw err(404, 'Unknown message.');
    if (k === 'opened') await x('UPDATE crm_comm_logs SET opened_at = COALESCE(opened_at,:t), updated_at=:t WHERE id=:i', { i: log.id, t: nowTs() });
    else if (k === 'clicked') await x('UPDATE crm_comm_logs SET clicked_at = COALESCE(clicked_at,:t), updated_at=:t WHERE id=:i', { i: log.id, t: nowTs() });
    else if (map[k] && RANK[map[k]] >= RANK[log.status]) { await x('UPDATE crm_comm_logs SET status=:s, failure=:f, updated_at=:t WHERE id=:i', { s: map[k], f: map[k] === 'Delivered' ? null : s(ev.reason), i: log.id, t: nowTs() }); if (['Bounced', 'Failed'].includes(map[k]) && /bounce|hard|invalid/i.test(String(ev.reason || '') + k) && log.contact_ref) await x("INSERT INTO crm_suppressions (channel, address, reason, customer_id, created_at, updated_at) SELECT :c,:a,'Bounced',:cu,:t,:t WHERE NOT EXISTS (SELECT 1 FROM crm_suppressions WHERE channel=:c AND address=:a)", { c: channel, a: log.contact_ref.toLowerCase(), cu: log.customer_id, t: nowTs() }); }
    return { ok: true };
  },
};

/** Audience for a segment: customers + their contact + consent. */
async function audience(seg = {}, kind = 'Promotional', channel = 'Email') {
  const w = ["c.deleted_at IS NULL", "c.status = 'Active'"]; const r = {};
  if (seg.customer_type) { w.push('c.customer_type = :ct'); r.ct = seg.customer_type; } if (seg.country) { w.push('c.country = :co'); r.co = seg.country; } if (seg.city) { w.push('c.city = :ci'); r.ci = seg.city; }
  if (seg.new_days) { w.push('c.created_at >= :nd'); r.nd = new Date(Date.now() - seg.new_days * 864e5); }
  if (seg.inactive_days) { w.push('NOT EXISTS (SELECT 1 FROM bookings b WHERE b.customer_id = c.id AND b.created_at >= :id)'); r.id = new Date(Date.now() - seg.inactive_days * 864e5); }
  if (seg.service) { w.push('EXISTS (SELECT 1 FROM bookings b WHERE b.customer_id = c.id AND LOWER(b.service) LIKE :sv)'); r.sv = `%${String(seg.service).toLowerCase()}%`; }
  const rows = await q(`SELECT c.id, c.name, c.phone, c.email, c.customer_type FROM customers c WHERE ${w.join(' AND ')} ORDER BY c.id`, r); const out = { total: rows.length, eligible: 0, excluded: 0, recipients: [] };
  for (const c of rows) { const el = await Comm.eligible(kind, channel, c.id, c); if (el.ok && (channel === 'Push' || (channel === 'Email' ? c.email : c.phone))) { out.eligible++; out.recipients.push(c); } else out.excluded++; }
  return out;
}
const bulkSample = async (seg, ch) => { const a = await audience(seg, 'Promotional', ch); return { total: a.total, eligible: a.eligible, excluded: a.excluded }; };

// ── communication campaigns (queue processed in controlled batches; never blocks the request)
const BATCH = Number(process.env.CRM_SEND_BATCH || 25);
// test sends are logged against the campaign for traceability but are not campaign messages: keep them out of totals and delivery reports
const NOT_TEST = "(idem_key IS NULL OR idem_key NOT LIKE 'test-%')";
async function commAction(id, act, b, u) {
  const c = await get('comms', id, u);
  if (act === 'test') { need(u, 'comm_edit'); const to = b.to; if (!to) throw err(422, 'Enter a test recipient.'); const pv = await render2(c, SAMPLE); const r = await Comm.dispatch({ channel: c.channel, kind: 'Transactional', to: { email: to, phone: to }, subject: `[TEST] ${pv.subject}`, body: pv.body, campaign_id: id, idem: `test-${id}-${Date.now()}` }); return r; }
  need(u, 'comm_send');
  if (act === 'schedule') { if (!b.scheduled_at) throw err(422, 'Choose a date and time.'); if (new Date(b.scheduled_at) <= new Date()) throw err(422, 'The schedule must be in the future.'); await ready(c); await x("UPDATE crm_comm_campaigns SET status='Scheduled', scheduled_at=:d, timezone=COALESCE(:z,timezone), updated_at=:t WHERE id=:i AND status IN ('Draft','Paused','Scheduled')", { d: b.scheduled_at, z: b.timezone || null, i: id, t: nowTs() }); }
  else if (act === 'send') { await ready(c); if (!['Draft', 'Scheduled', 'Paused'].includes(c.status)) throw err(409, `A ${c.status} campaign cannot be sent.`); await runCampaign(id, u); }
  else if (act === 'pause') { if (c.status !== 'Sending') throw err(409, 'Only a sending campaign can be paused.'); await x("UPDATE crm_comm_campaigns SET status='Paused', updated_at=:t WHERE id=:i", { i: id, t: nowTs() }); }
  else if (act === 'resume') { if (c.status !== 'Paused') throw err(409, 'Only a paused campaign can be resumed.'); await runCampaign(id, u); }
  else if (act === 'cancel') { if (['Sent', 'Cancelled'].includes(c.status)) throw err(409, `A ${c.status} campaign cannot be cancelled.`); await x("UPDATE crm_comm_campaigns SET status='Cancelled', updated_at=:t WHERE id=:i", { i: id, t: nowTs() }); await x("UPDATE crm_comm_logs SET status='Cancelled', updated_at=:t WHERE campaign_id=:i AND status='Queued'", { i: id, t: nowTs() }); }
  else if (act === 'retry') { const f = await q(`SELECT id FROM crm_comm_logs WHERE campaign_id=:i AND status='Failed' AND attempts < 3 AND failure NOT LIKE 'Unresolved%' AND ${NOT_TEST}`, { i: id }); for (const l of f) await Comm.deliver(l.id); } else throw err(404, 'Unknown action.');
  await audit(u, 'comm.' + act, 'comm', id, {}); return get('comms', id, u);
}
async function render2(c, vars) { let subject = c.subject; let body = c.body; if (c.template_id) { const tp = await one("SELECT * FROM crm_templates WHERE id = :i", { i: c.template_id }); if (tp) { subject = subject || tp.subject; body = body || tp.body; } } return { subject: render(subject, vars), body: render(body, vars) }; }
async function ready(c) { if (!c.body && !c.template_id) throw err(422, 'Add message content or choose a template.'); if (c.template_id) { const tp = await one('SELECT status FROM crm_templates WHERE id = :i', { i: c.template_id }); if (!tp || tp.status !== 'Active') throw err(422, 'The selected template is not active.'); } if (c.channel === 'Email' && !c.subject && !c.template_id) throw err(422, 'An email subject is required.'); }
async function runCampaign(id, u) {
  // atomic claim: only one run may move the campaign to Sending
  const token = num('RUN'); const up = await x("UPDATE crm_comm_campaigns SET status='Sending', run_token=:k, started_at=COALESCE(started_at,:t), updated_at=:t WHERE id=:i AND status IN ('Draft','Scheduled','Paused')", { k: token, i: id, t: nowTs() });
  const n = Array.isArray(up) ? (up[1] && (up[1].rowCount !== undefined ? up[1].rowCount : up[1].changes !== undefined ? up[1].changes : up[1])) : 1; if (n === 0) throw err(409, 'This campaign is already running or finished.');
  const c = await get('comms', id, u || { role: 'super_admin' }); const aud = await audience(c.segment || {}, c.type === 'Transactional' ? 'Transactional' : 'Promotional', c.channel); const kind = c.type === 'Transactional' ? 'Transactional' : 'Promotional';
  const msg = await render2(c, {}); // personalised per recipient below
  // Only real per-recipient values. SAMPLE data (fake booking/invoice numbers, amounts) must never reach a real customer:
  // anything not resolvable here stays as a placeholder and dispatch() marks that message Failed (unresolved variables).
  const latestLead = async (cid) => (await one('SELECT number FROM crm_leads WHERE customer_id = :c AND deleted_at IS NULL ORDER BY id DESC LIMIT 1', { c: cid }).catch(() => null)) || {};
  for (const r of aud.recipients) { const v = { customer_name: r.name, company_name: r.name, support_contact: SAMPLE.support_contact, lead_number: (await latestLead(r.id)).number }; const pm = await render2(c, v); await Comm.dispatch({ customer_id: r.id, to: r, channel: c.channel, kind, subject: pm.subject, body: pm.body, campaign_id: id, mkt_campaign_id: c.mkt_campaign_id, template_id: c.template_id, idem: `c${id}-${r.id}`, defer: true }); }
  const skipped = await x(`UPDATE crm_comm_campaigns SET total = (SELECT COUNT(*) FROM crm_comm_logs WHERE campaign_id=:i AND ${NOT_TEST}), updated_at=:t WHERE id=:i`, { i: id, t: nowTs() }); void skipped; void msg;
  setImmediate(() => pump(id).catch((e) => console.error('[crm] pump', e.message)));
}
async function pump(id) {
  for (;;) {
    const cur = await one('SELECT status FROM crm_comm_campaigns WHERE id = :i', { i: id }); if (!cur || cur.status !== 'Sending') return;
    const batch = await q("SELECT id FROM crm_comm_logs WHERE campaign_id = :i AND status = 'Queued' ORDER BY id LIMIT " + BATCH, { i: id });
    if (!batch.length) { await x("UPDATE crm_comm_campaigns SET status='Sent', finished_at=:t, updated_at=:t WHERE id=:i AND status='Sending'", { i: id, t: nowTs() }); return; }
    for (const l of batch) await Comm.deliver(l.id);
    await new Promise((r) => setTimeout(r, Number(process.env.CRM_BATCH_DELAY_MS || 50)));
  }
}
/** Called on a timer: launches due scheduled campaigns and resumes interrupted ones; also expires finished offers. */
async function tick() {
  const due = await q("SELECT id FROM crm_comm_campaigns WHERE status = 'Scheduled' AND scheduled_at <= :n", { n: nowTs() }); for (const d of due) await runCampaign(d.id, null).catch(() => {});
  await x("UPDATE crm_offers SET status='Expired', updated_at=:t WHERE status IN ('Active','Paused') AND ends_on < :d", { t: nowTs(), d: today() });
  const mk = await q("SELECT id FROM crm_mkt_campaigns WHERE status = 'Scheduled' AND starts_on <= :d", { d: today() }); for (const m of mk) await x("UPDATE crm_mkt_campaigns SET status='Active', updated_at=:t WHERE id=:i", { i: m.id, t: nowTs() });
}
async function commSave(id, b, u) {
  need(u, 'comm_edit'); const cur = id ? await get('comms', id, u) : null; if (cur && !['Draft', 'Scheduled'].includes(cur.status)) throw err(409, 'Only a draft or scheduled campaign can be edited.'); const all = { ...(cur || {}), ...b }; const v = {};
  if (!s(all.name)) v.name = ['Required']; if (!['Email', 'SMS', 'Push'].includes(all.channel)) v.channel = ['Choose Email, SMS or Push']; if (all.channel === 'Email' && !s(all.subject) && !all.template_id) v.subject = ['Subject required']; if (!s(all.body) && !all.template_id) v.body = ['Message or template required'];
  const unk = used(`${all.subject} ${all.body}`).filter((k) => !VARS[k]); if (unk.length) v.body = [`Unknown variables: ${unk.join(', ')}`]; if (Object.keys(v).length) throw err(422, 'Please correct the highlighted fields.', v);
  const rec = pick(ENT.comms, b); const cols = Object.keys(rec);
  if (id) { if (cols.length) await x(`UPDATE crm_comm_campaigns SET ${cols.map((c) => `${c} = :${c}`).join(',')}, updated_at = :t WHERE id = :id`, { ...rec, id, t: nowTs() }); }
  else { const n = num('EC'); await x(`INSERT INTO crm_comm_campaigns (number, created_by, created_at, updated_at, ${cols.join(',')}) VALUES (:number,:cb,:t,:t,${cols.map((c) => ':' + c).join(',')})`, { ...rec, number: n, cb: u.id, t: nowTs() }); id = (await one('SELECT id FROM crm_comm_campaigns WHERE number = :n', { n })).id; }
  await audit(u, 'comm.save', 'comm', id, {}); return get('comms', id, u);
}
async function commAnalytics(id, u) { need(u, 'history'); const c = await get('comms', id, u); const rows = await q(`SELECT status, COUNT(*) n FROM crm_comm_logs WHERE campaign_id = :i AND ${NOT_TEST} GROUP BY status`, { i: id }); const by = Object.fromEntries(rows.map((r) => [r.status, Number(r.n)])); const total = Object.values(by).reduce((a, b) => a + b, 0); const opens = (await one(`SELECT COUNT(*) n FROM crm_comm_logs WHERE campaign_id=:i AND opened_at IS NOT NULL AND ${NOT_TEST}`, { i: id })).n; const clicks = (await one(`SELECT COUNT(*) n FROM crm_comm_logs WHERE campaign_id=:i AND clicked_at IS NOT NULL AND ${NOT_TEST}`, { i: id })).n; return { campaign: c, total, by_status: by, opened: Number(opens), clicked: Number(clicks), failed: await q(`SELECT id, number, contact_ref, failure, attempts FROM crm_comm_logs WHERE campaign_id=:i AND status IN ('Failed','Bounced') AND ${NOT_TEST} LIMIT 200`, { i: id }) }; }

// ── marketing campaigns
async function mktSave(id, b, u) {
  need(u, 'campaign_edit'); const all = id ? { ...(await get('campaigns', id, u)), ...b } : b; const v = {}; if (!s(all.name)) v.name = ['Required']; if (!s(all.type)) v.type = ['Required']; if (all.starts_on && all.ends_on && all.ends_on < all.starts_on) v.ends_on = ['Must be after start date']; if (all.budget != null && Number(all.budget) < 0) v.budget = ['Invalid']; if (Object.keys(v).length) throw err(422, 'Please correct the highlighted fields.', v);
  const rec = pick(ENT.campaigns, b); const cols = Object.keys(rec);
  if (id) { if (cols.length) await x(`UPDATE crm_mkt_campaigns SET ${cols.map((c) => `${c} = :${c}`).join(',')}, updated_at = :t WHERE id = :id`, { ...rec, id, t: nowTs() }); }
  else { const n = num('MK'); await x(`INSERT INTO crm_mkt_campaigns (number, created_by, created_at, updated_at, ${cols.join(',')}) VALUES (:number,:cb,:t,:t,${cols.map((c) => ':' + c).join(',')})`, { ...rec, number: n, cb: u.id, t: nowTs() }); id = (await one('SELECT id FROM crm_mkt_campaigns WHERE number = :n', { n })).id; }
  await audit(u, 'campaign.save', 'campaign', id, {}); return get('campaigns', id, u);
}
async function mktAction(id, act, b, u) {
  const c = await get('campaigns', id, u); const set = async (st) => { await x('UPDATE crm_mkt_campaigns SET status=:s, updated_at=:t WHERE id=:i', { s: st, i: id, t: nowTs() }); await audit(u, 'campaign.' + act, 'campaign', id, {}); return get('campaigns', id, u); };
  if (act === 'audience') { const ch = (c.channels || ['Email'])[0]; return bulkSample(c.segment || {}, ch); }
  if (act === 'schedule') { need(u, 'campaign_launch'); if (!c.starts_on) throw err(422, 'Set a start date first.'); if (c.status !== 'Draft') throw err(409, 'Only a draft can be scheduled.'); return set('Scheduled'); }
  if (act === 'launch') { need(u, 'campaign_launch'); if (!['Draft', 'Scheduled'].includes(c.status)) throw err(409, `A ${c.status} campaign cannot be launched.`); if (c.offer_id) { const o = await one('SELECT status FROM crm_offers WHERE id=:i', { i: c.offer_id }); if (!o || o.status !== 'Active') throw err(422, 'The linked promotional offer is not active.'); } return set('Active'); }
  if (act === 'pause') { need(u, 'campaign_launch'); if (c.status !== 'Active') throw err(409, 'Only an active campaign can be paused.'); return set('Paused'); }
  if (act === 'resume') { need(u, 'campaign_launch'); if (c.status !== 'Paused') throw err(409, 'Only a paused campaign can be resumed.'); return set('Active'); }
  if (act === 'end') { need(u, 'campaign_launch'); if (['Ended'].includes(c.status)) throw err(409, 'Already ended.'); return set('Ended'); }
  throw err(404, 'Unknown action.');
}
/** ROI uses only attributed outcomes: bookings placed by customers converted from this campaign's leads after the lead was created; cost is the recorded campaign cost. */
async function mktAnalytics(id, u) {
  need(u, 'view'); const c = await get('campaigns', id, u); const r = { i: id };
  const leads = Number((await one('SELECT COUNT(*) n FROM crm_leads WHERE campaign_id=:i AND deleted_at IS NULL', r)).n); const conv = Number((await one("SELECT COUNT(*) n FROM crm_leads WHERE campaign_id=:i AND status='Converted' AND deleted_at IS NULL", r)).n);
  const rev = Number((await one("SELECT COALESCE(SUM(b.amount),0) v FROM bookings b JOIN crm_leads l ON l.customer_id = b.customer_id AND l.campaign_id = :i AND l.status='Converted' WHERE b.created_at >= l.created_at AND b.status NOT IN ('Cancelled','Rejected')", r).catch(() => ({ v: 0 }))).v);
  const msgs = await q('SELECT status, COUNT(*) n FROM crm_comm_logs WHERE mkt_campaign_id=:i GROUP BY status', r); const cost = Number(c.cost || 0);
  return { campaign: c, leads, conversions: conv, conversion_rate: leads ? Math.round(conv / leads * 1000) / 10 : 0, attributed_revenue: rev, cost, budget: Number(c.budget || 0), roi_pct: cost > 0 ? Math.round((rev - cost) / cost * 1000) / 10 : null, messages: Object.fromEntries(msgs.map((m) => [m.status, Number(m.n)])), note: 'Delivered messages are not counted as sales; revenue is bookings from converted campaign leads.' };
}

// ── dashboard (all numbers from the database)
async function dashboard(qs, u) {
  need(u, 'view'); const sc = scope(u); const lw = ['deleted_at IS NULL' + sc.sql]; const r = { ...sc.r };
  for (const [k, c] of [['branch_id', 'branch_id'], ['source', 'source'], ['owner_id', 'owner_id'], ['status', 'status'], ['campaign_id', 'campaign_id']]) if (qs[k]) { lw.push(`${c} = :${k}`); r[k] = qs[k]; }
  if (qs.customer_type) { lw.push("(CASE WHEN company IS NULL OR company = '' THEN 'Individual' ELSE 'Corporate' END) = :ct"); r.ct = qs.customer_type; }
  if (qs.region) { lw.push('country = :rg'); r.rg = qs.region; } if (qs.from) { lw.push('created_at >= :from'); r.from = qs.from; } if (qs.to) { lw.push('created_at < :to'); r.to = qs.to + ' 23:59:59'; }
  const L = lw.join(' AND '); const cnt = async (extra = '1=1', tbl = 'crm_leads', w = L) => Number((await one(`SELECT COUNT(*) n FROM ${tbl} WHERE ${w} AND ${extra}`, r)).n);
  const ow = ['deleted_at IS NULL' + sc.sql]; if (qs.owner_id) ow.push('owner_id = :owner_id'); if (qs.branch_id) ow.push('branch_id = :branch_id'); if (qs.from) ow.push('created_at >= :from'); if (qs.to) ow.push('created_at < :to'); const O = ow.join(' AND ');
  const st = await q('SELECT id, name, is_won, is_lost FROM crm_stages ORDER BY position'); const open = await one(`SELECT COUNT(*) n, COALESCE(SUM(value),0) v, COALESCE(SUM(value*probability/100.0),0) e FROM crm_opportunities WHERE ${O} AND status='Open'`, r);
  const total = await cnt('1=1'); const converted = await cnt("status='Converted'");
  const sent = Number((await one("SELECT COUNT(*) n FROM crm_comm_logs WHERE channel=:c AND status IN ('Sent','Delivered')", { c: 'Email' })).n); const del = Number((await one("SELECT COUNT(*) n FROM crm_comm_logs WHERE channel=:c AND status='Delivered'", { c: 'Email' })).n); const ssent = Number((await one("SELECT COUNT(*) n FROM crm_comm_logs WHERE channel=:c AND status IN ('Sent','Delivered')", { c: 'SMS' })).n); const sdel = Number((await one("SELECT COUNT(*) n FROM crm_comm_logs WHERE channel=:c AND status='Delivered'", { c: 'SMS' })).n);
  const accs = Number((await one("SELECT COUNT(*) n FROM crm_accounts WHERE status='Active'")).n); const retained = Number((await one("SELECT COUNT(DISTINCT customer_id) n FROM bookings WHERE customer_id IN (SELECT customer_id FROM crm_accounts WHERE status='Active') AND created_at >= :d", { d: new Date(Date.now() - 180 * 864e5) }).catch(() => ({ n: 0 }))).n);
  const group = (sql, p = r) => q(sql, p);
  const month = (col) => (sequelize.getDialect() === 'postgres' ? `TO_CHAR(${col}, 'YYYY-MM')` : `strftime('%Y-%m', ${col})`);
  const camps = Number((await one("SELECT COUNT(*) n FROM crm_mkt_campaigns WHERE status='Active'")).n);
  const k = { total_leads: total, new_leads: await cnt("status='New'"), qualified_leads: await cnt("status='Qualified'"), unassigned_leads: await cnt("status IN ('New','Unassigned') AND owner_id IS NULL"), converted_leads: converted, lost_leads: await cnt("status='Lost'"),
    total_opportunities: await cnt('1=1', 'crm_opportunities', O), open_opportunities: Number(open.n), won_opportunities: await cnt("status='Won'", 'crm_opportunities', O), lost_opportunities: await cnt("status='Lost'", 'crm_opportunities', O), pipeline_value: Number(open.v), expected_revenue: Math.round(Number(open.e)),
    active_corporate_customers: accs, retention_rate: accs ? Math.round(retained / accs * 1000) / 10 : null, active_campaigns: camps, campaign_conversion_rate: await (async () => { /* converted campaign leads / campaign leads (was: all converted leads / campaign leads, e.g. 100% with zero campaign leads) */ const cl = await cnt('campaign_id IS NOT NULL'); return cl ? Math.round(await cnt("campaign_id IS NOT NULL AND status='Converted'") / cl * 1000) / 10 : null; })(), active_offers: Number((await one("SELECT COUNT(*) n FROM crm_offers WHERE status='Active'")).n),
    email_delivery_rate: sent ? Math.round(del / sent * 1000) / 10 : null, sms_delivery_rate: ssent ? Math.round(sdel / ssent * 1000) / 10 : null };
  const charts = { leads_by_month: await group(`SELECT ${month('created_at')} label, COUNT(*) value FROM crm_leads WHERE ${L} GROUP BY 1 ORDER BY 1`), leads_by_source: await group(`SELECT source label, COUNT(*) value FROM crm_leads WHERE ${L} GROUP BY 1 ORDER BY 2 DESC`),
    funnel: await group(`SELECT s.name label, COUNT(o.id) value FROM crm_stages s LEFT JOIN crm_opportunities o ON o.stage_id = s.id AND o.deleted_at IS NULL${sc.sql.replace(/branch_id|owner_id/g, (m) => 'o.' + m)} WHERE s.active GROUP BY s.id, s.name, s.position ORDER BY s.position`),
    sales_by_employee: await group(`SELECT COALESCE(u.name,'Unassigned') label, COALESCE(SUM(o.value),0) value FROM crm_opportunities o LEFT JOIN users u ON u.id = o.owner_id WHERE o.deleted_at IS NULL AND o.status='Won' GROUP BY 1 ORDER BY 2 DESC LIMIT 10`),
    sales_by_branch: await group(`SELECT COALESCE(b.name,'No branch') label, COALESCE(SUM(o.value),0) value FROM crm_opportunities o LEFT JOIN branches b ON b.id = o.branch_id WHERE o.deleted_at IS NULL AND o.status='Won' GROUP BY 1 ORDER BY 2 DESC LIMIT 10`).catch(() => []),
    won_vs_lost: await group(`SELECT status label, COUNT(*) value FROM crm_opportunities WHERE ${O} AND status IN ('Won','Lost') GROUP BY 1`), corporate_growth: await group(`SELECT ${month('created_at')} label, COUNT(*) value FROM crm_accounts GROUP BY 1 ORDER BY 1`),
    campaign_performance: await group("SELECT c.name label, COUNT(l.id) value FROM crm_mkt_campaigns c LEFT JOIN crm_leads l ON l.campaign_id = c.id AND l.deleted_at IS NULL GROUP BY c.id, c.name ORDER BY 2 DESC LIMIT 10"), acquisition: await group(`SELECT ${month('created_at')} label, COUNT(*) value FROM customers WHERE deleted_at IS NULL GROUP BY 1 ORDER BY 1`),
    promo_usage: await group('SELECT o.code label, COUNT(r.id) value FROM crm_offers o LEFT JOIN crm_redemptions r ON r.offer_id = o.id GROUP BY o.id, o.code ORDER BY 2 DESC LIMIT 10'), retention: await group(`SELECT ${month('created_at')} label, COUNT(DISTINCT customer_id) value FROM bookings GROUP BY 1 ORDER BY 1`).catch(() => []) };
  return { kpis: k, charts, stages: st };
}
async function dashboardCsv(qs, u) { need(u, 'export'); const d = await dashboard(qs, u); return ['KPI,Value', ...Object.entries(d.kpis).map(([a, b]) => `${a},${b == null ? '' : b}`)].join('\n'); }
const csvCell = (v) => { v = v == null ? '' : String(v); return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v; };
async function exportCsv(name, qs, u) { need(u, 'export'); const { rows } = await list(name, { ...qs, per_page: 100, page: 1 }, u); if (!rows.length) return ''; const cols = Object.keys(rows[0]).filter((k) => typeof rows[0][k] !== 'object' || rows[0][k] === null); await audit(u, 'export.' + name, name, null, { rows: rows.length }); return [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\n'); }
async function importLeads(rows, u) { need(u, 'lead_edit'); if (!Array.isArray(rows) || !rows.length) throw err(422, 'No rows to import.'); const out = { created: 0, duplicates: 0, errors: [] }; let i = 0; for (const b of rows.slice(0, 500)) { i++; try { const r = await createLead({ ...b, source: b.source || 'Other' }, u, { system: true }); r.duplicate ? out.duplicates++ : out.created++; } catch (e) { out.errors.push({ row: i, message: e.message }); } } await audit(u, 'lead.import', 'lead', null, out); return out; }
async function reference() { return { users: (await q('SELECT id, name, role FROM users WHERE is_active ORDER BY name')).filter((x) => require('../support/Access').can({ role: x.role, is_active: true }, 'crm')),
    leads: (await q('SELECT id, number, company, contact_name FROM crm_leads WHERE deleted_at IS NULL AND opportunity_id IS NULL ORDER BY id DESC LIMIT 300')).map((l) => ({ id: l.id, name: `${l.number} - ${l.company || l.contact_name}` })), branches: await q('SELECT id, name FROM branches ORDER BY name').catch(() => []), customers: await q("SELECT id, code, name, customer_type FROM customers WHERE deleted_at IS NULL ORDER BY name LIMIT 500"), stages: await stages(), sources: ['Website Enquiry', 'Customer App', 'Phone Call', 'Email', 'Social Media', 'Marketing Campaign', 'Referral', 'Sales Team', 'Corporate Outreach', 'Walk-in Enquiry', 'Other'], lead_statuses: LEAD_STATUS, variables: VARS, campaign_types: ['New Customer Acquisition', 'Corporate Customer Acquisition', 'Domestic Freight Promotion', 'International Freight Promotion', 'Air Freight Promotion', 'Sea Freight Promotion', 'Warehouse Service Promotion', 'Seasonal Campaign', 'Customer Retention Campaign', 'Reactivation Campaign', 'Referral Campaign'], activity_kinds: KINDS, offers: (await q("SELECT id, name, code, status FROM crm_offers ORDER BY id DESC LIMIT 200")).map((o) => ({ id: o.id, name: `${o.name} (${o.code}) - ${o.status}` })), templates: await q("SELECT id, name, channel, status FROM crm_templates ORDER BY id DESC LIMIT 200"), campaigns: await q('SELECT id, name FROM crm_mkt_campaigns ORDER BY id DESC LIMIT 200'), mail_configured: !['log', 'array'].includes(process.env.MAIL_MAILER || require('../config').mail.default), sms_configured: !!process.env.SMS_GATEWAY_URL, currencies: await q("SELECT code FROM currencies WHERE status IS NULL OR status <> 'Disabled' ORDER BY code").then((r) => r.map((c) => c.code)).catch(() => ['XAF', 'USD', 'EUR']), perms: undefined }; }

// ── customer-facing (scoped to the caller's customer record)
async function prefsGet(cid) { const p = await one('SELECT promo_email, promo_sms, promo_push, consent_source, consent_at, unsubscribed_at FROM crm_preferences WHERE customer_id = :c', { c: cid }); return { promo_email: !!(p && p.promo_email), promo_sms: !!(p && p.promo_sms), promo_push: !!(p && p.promo_push), consent_at: p && p.consent_at, transactional: 'Essential booking, shipment and payment notifications are always sent.' }; }
async function prefsSet(cid, b, source = 'Customer App') {
  const cur = await prefsGet(cid); const n = { promo_email: b.promo_email === undefined ? cur.promo_email : !!b.promo_email, promo_sms: b.promo_sms === undefined ? cur.promo_sms : !!b.promo_sms, promo_push: b.promo_push === undefined ? cur.promo_push : !!b.promo_push }; const t = nowTs(); const all = !n.promo_email && !n.promo_sms && !n.promo_push;
  if (await one('SELECT id FROM crm_preferences WHERE customer_id = :c', { c: cid })) await x('UPDATE crm_preferences SET promo_email=:e, promo_sms=:s, promo_push=:p, consent_source=:src, consent_at=:t, unsubscribed_at=:u, updated_at=:t WHERE customer_id=:c', { e: n.promo_email, s: n.promo_sms, p: n.promo_push, src: source, t, u: all ? t : null, c: cid });
  else await x('INSERT INTO crm_preferences (customer_id, promo_email, promo_sms, promo_push, consent_source, consent_at, unsubscribed_at, created_at, updated_at) VALUES (:c,:e,:s,:p,:src,:t,:u,:t,:t)', { e: n.promo_email, s: n.promo_sms, p: n.promo_push, src: source, t, u: all ? t : null, c: cid });
  const cu = await one('SELECT c.phone, c.email FROM customers c WHERE c.id = :i', { i: cid }); for (const [ch, on, a] of [['Email', n.promo_email, cu && cu.email], ['SMS', n.promo_sms, cu && cu.phone]]) if (a) { if (!on) await x("INSERT INTO crm_suppressions (channel, address, reason, customer_id, created_at, updated_at) SELECT :c,:a,'Opt-out',:u,:t,:t WHERE NOT EXISTS (SELECT 1 FROM crm_suppressions WHERE channel=:c AND address=:a)", { c: ch, a: a.toLowerCase(), u: cid, t }); else await x('DELETE FROM crm_suppressions WHERE channel=:c AND address=:a AND reason = \'Opt-out\'', { c: ch, a: a.toLowerCase() }); }
  return prefsGet(cid);
}
async function customerOffers(cid) { const o = await q("SELECT id, name, description, code, discount_type, discount_value, min_amount, max_discount, services, scope, customer_types, customer_ids, ends_on, currency, usage_limit, used, per_customer_limit FROM crm_offers WHERE status='Active' AND approval='Approved' AND starts_on <= :d AND ends_on >= :d", { d: today() }); const cu = await one('SELECT customer_type FROM customers WHERE id = :i', { i: cid }); const out = []; for (const r of o) { const ids = parse(r.customer_ids) || []; const types = parse(r.customer_types) || []; if (ids.length && !ids.map(Number).includes(cid)) continue; if (types.length && !types.includes(cu && cu.customer_type)) continue; if (r.usage_limit != null && r.used >= r.usage_limit) continue; const mine = (await one('SELECT COUNT(*) n FROM crm_redemptions WHERE offer_id=:o AND customer_id=:c', { o: r.id, c: cid })).n; if (mine >= r.per_customer_limit) continue; out.push({ id: r.id, name: r.name, description: r.description, code: r.code, discount_type: r.discount_type, discount_value: Number(r.discount_value), min_amount: Number(r.min_amount), valid_until: r.ends_on, currency: r.currency }); } return out; }
async function customerHistory(cid) { return q("SELECT id, number, channel, kind, subject, status, sent_at, created_at FROM crm_comm_logs WHERE customer_id = :c AND status <> 'Suppressed' ORDER BY id DESC LIMIT 50", { c: cid }); }
async function customerEnquiries(cid) { return q('SELECT number, service, origin, destination, status, created_at FROM crm_leads WHERE customer_id = :c AND deleted_at IS NULL ORDER BY id DESC LIMIT 50', { c: cid }); }
/** Customer-app enquiry: becomes a lead (source Customer App) linked to the caller's customer record; a repeated submission returns the existing open lead. */
async function enquiry(cust, user, b) {
  const lead = await createLead({ lead_type: cust.customer_type === 'Corporate' ? 'Company' : 'Individual', company: cust.customer_type === 'Corporate' ? cust.name : null, contact_name: cust.name || user.name, email: cust.email || user.email, phone: cust.phone, service: b.service, scope: b.scope, origin: b.origin, destination: b.destination, cargo_category: b.cargo_category, est_weight: b.weight, requirements: b.message, source: b.campaign_code ? 'Marketing Campaign' : 'Customer App', campaign_id: b.campaign_id || null, customer_id: cust.id, city: cust.city, country: cust.country }, null, { system: true });
  const l = lead.lead; return { reference: l.number, status: l.status, duplicate: lead.duplicate, message: lead.duplicate ? 'You already have an open enquiry; we will contact you shortly.' : 'Enquiry received. We will contact you shortly.' };
}
const pubUnsub = async (channel, address) => { await x("INSERT INTO crm_suppressions (channel, address, reason, created_at, updated_at) SELECT :c,:a,'Opt-out',:t,:t WHERE NOT EXISTS (SELECT 1 FROM crm_suppressions WHERE channel=:c AND address=:a)", { c: channel, a: String(address).toLowerCase(), t: nowTs() }); };

module.exports = { list, get, createLead, updateLead, assign, convertLead, activity, dupes, stages, saveStage, createOpp: (b, u) => sequelize.transaction((t) => createOpp(b, u, t)), updateOpp, setStage, win, lose, createAccount, updateAccount, addContact, accountHistory, offerSave, offerAction, validateCode, redeem, templateSave, templateAction, preview, Comm, audience, commAction, commAnalytics, mktSave, mktAction, mktAnalytics, dashboard, dashboardCsv, exportCsv, importLeads, reference, prefsGet, prefsSet, customerOffers, customerHistory, customerEnquiries, enquiry, tick, pubUnsub, perms, can, ent: ENT, saveEntity: async (name, id, b, u) => { const fn = { offers: offerSave, campaigns: mktSave, templates: templateSave, comms: commSave }[name]; if (fn) return fn(id, b, u); throw err(404, 'Unsupported.'); }, q, x, one, err, audit };
