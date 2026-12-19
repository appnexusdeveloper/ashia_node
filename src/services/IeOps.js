'use strict';
/** Import & Export Management: line items + landed cost, HS-aware jurisdiction checklist, evidence-gated customs clearance, international transit,
 *  shipment overview. Builds on OrderEngine (trade_orders, stages, documents) - no duplicate bookings/shipments/customers. */
const crypto = require('node:crypto');
const { sequelize } = require('../models');
const X = require('./OrderEngine');
const DC = require('../controllers/Api/CustomerDocumentController');

const { C, q, one, run, str, num, E, conflict, parse } = X;
const now = () => new Date();
const tx = (fn) => sequelize.transaction(fn);
const NF = (m) => X.E({}, m, 404);
const id0 = (v) => parseInt(v, 10) || 0;
const uid = (u) => (u && u.id) || null;
const newRef = (p) => `${p}-${Date.now().toString().slice(-7)}${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
const stageIdx = (o) => X.stagesOf(o.direction).indexOf(o.stage);
const isApproved = (o) => stageIdx(o) >= X.stagesOf(o.direction).findIndex((s) => /Order Approved$/.test(s));
const dateOk = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d));
const hsDigits = (h) => String(h || '').replace(/\D/g, '');
const hsOk = (h) => /^[\d.\s]+$/.test(String(h || '')) && hsDigits(h).length >= 6 && hsDigits(h).length <= 10;
const page = (f) => { const p = Math.max(1, parseInt(f.page, 10) || 1); const per = Math.min(100, Math.max(1, parseInt(f.per_page, 10) || 20)); return { p, per, off: (p - 1) * per }; };

async function audit(entity, id, action, detail, user, t) {
  await run('INSERT INTO ie_audit_logs (entity, entity_id, action, detail, user_id, created_at, updated_at) VALUES (:e,:i,:a,:d,:u,:t,:t)', { e: entity, i: id, a: action, d: JSON.stringify(detail || {}), u: uid(user), t: now() }, t);
}
const getOrder = async (id) => { const o = await one('SELECT * FROM trade_orders WHERE id=:i AND deleted_at IS NULL', { i: id0(id) }); if (!o) throw NF('Order not found.'); return o; };

// ───────── items + landed cost
function checkItems(items) {
  if (!Array.isArray(items) || !items.length) throw E({ items: ['At least one goods item is required.'] });
  const errs = {};
  const out = items.map((it, i) => {
    const e = []; const qty = num(it.quantity); const price = num(it.unit_price);
    if (!str(it.name)) e.push('Product name is required.');
    if (!(qty > 0)) e.push('Quantity must be greater than 0.');
    if (it.unit_price === '' || it.unit_price == null || !(price >= 0)) e.push('Unit price is required (0 or more).');
    if (!hsOk(it.hs_code)) e.push('HS code must be 6-10 digits (e.g. 8471.30).');
    if (!str(it.origin_country)) e.push('Country of origin is required.');
    if (num(it.gross_weight) > 0 && num(it.net_weight) > num(it.gross_weight)) e.push('Net weight cannot exceed gross weight.');
    if (e.length) errs[`items.${i}`] = e;
    return { ...it, quantity: qty, unit_price: price, total_value: Math.round(qty * price * 100) / 100 };
  });
  if (Object.keys(errs).length) throw E(errs);
  return out;
}
function landed(goods, f = {}) {
  const n = (k) => Math.max(0, num(f[k]));
  const total = goods + n('freight') + n('insurance') + n('duty') + n('tax') + n('additional') + n('export_charges');
  return { goods_value: goods, freight: n('freight'), insurance: n('insurance'), duty: n('duty'), tax: n('tax'), export_charges: n('export_charges'), additional: n('additional'), total: Math.round(total * 100) / 100 };
}
async function saveItems(id, b, user) {
  const o = await getOrder(id); if (isApproved(o)) throw conflict('Approved orders cannot be modified. Goods are locked.');
  const items = checkItems(b.items); const goods = items.reduce((s, i) => s + i.total_value, 0); const fin = landed(goods, b.finance || {});
  if (str(b.order_ref)) await dupRef(o, b.order_ref);
  await tx(async (t) => {
    const old = await q('SELECT id FROM ie_order_items WHERE order_id=:o', { o: o.id }, t);
    await run('DELETE FROM ie_order_items WHERE order_id=:o', { o: o.id }, t);
    for (const i of items) {
      await run('INSERT INTO ie_order_items (order_id, product_id, name, sku, hs_code, description, origin_country, quantity, unit, unit_price, total_value, packages, gross_weight, net_weight, dimensions, created_at, updated_at) VALUES (:o,:pid,:n,:sku,:hs,:d,:oc,:q,:u,:p,:tv,:pk,:gw,:nw,:dim,:t,:t)',
        { o: o.id, pid: str(i.product_id) || null, n: str(i.name), sku: str(i.sku) || null, hs: hsDigits(i.hs_code), d: str(i.description) || null, oc: str(i.origin_country), q: i.quantity, u: str(i.unit) || null, p: i.unit_price, tv: i.total_value, pk: i.packages == null || i.packages === '' ? null : num(i.packages), gw: i.gross_weight ? num(i.gross_weight) : null, nw: i.net_weight ? num(i.net_weight) : null, dim: str(i.dimensions) || null, t: now() }, t);
    }
    await run('UPDATE trade_orders SET finance=:f, party=:p, cargo_value=:v, hs_code=:h, order_ref=COALESCE(:r, order_ref), updated_at=:t WHERE id=:i',
      { f: JSON.stringify(fin), p: JSON.stringify({ ...parse(o.party), ...(b.party || {}) }), v: goods, h: hsDigits(items[0].hs_code).slice(0, 10), r: str(b.order_ref) || null, t: now(), i: o.id }, t);
    await X.history('TradeOrder', o.id, o.stage, o.stage, `Goods updated (${items.length} items, total ${fin.total})`, uid(user), t);
    await audit('order', o.id, 'items.updated', { before: old.length, after: items.length, finance: fin }, user, t);
  });
  return orderDetail(o.id);
}
async function dupRef(o, ref) {
  const d = await one('SELECT id FROM trade_orders WHERE direction=:d AND order_ref=:r AND id<>:i AND deleted_at IS NULL', { d: o.direction, r: str(ref), i: o.id });
  if (d) throw conflict(`Reference "${ref}" is already used by another ${o.direction} order.`);
}
async function orderDetail(id) {
  const o = await getOrder(id); const v = await X.tradeView(o); const items = await q('SELECT * FROM ie_order_items WHERE order_id=:o ORDER BY id', { o: o.id });
  return { ...v, order_id: o.id, order_ref: o.order_ref, party: parse(o.party), finance: parse(o.finance), items, locked: isApproved(o),
    customs: await q('SELECT id, number, kind, status FROM customs_declarations WHERE booking_id=:b AND deleted_at IS NULL', { b: o.booking_id }),
    clearances: await q('SELECT id, ref, status FROM ie_clearances WHERE order_id=:o ORDER BY id DESC', { o: o.id }),
    transits: await q('SELECT id, ref, status FROM ie_transits WHERE order_id=:o ORDER BY id DESC', { o: o.id }),
    checklist: await checklist({ direction: o.direction, origin_country: o.origin_country, destination_country: o.destination_country, category: o.category, method: o.transport_method, hs_codes: items.map((i) => i.hs_code), order_id: o.id }),
    audit: await q("SELECT a.action, a.detail, a.created_at, u.name by_user FROM ie_audit_logs a LEFT JOIN users u ON u.id=a.user_id WHERE a.entity='order' AND a.entity_id=:i ORDER BY a.id DESC", { i: o.id }) };
}
async function listOrders(f) {
  const w = ['o.deleted_at IS NULL']; const r = {}; const pg = page(f);
  if (str(f.direction)) { w.push('o.direction=:d'); r.d = str(f.direction); } if (str(f.stage)) { w.push('o.stage=:s'); r.s = str(f.stage); } if (str(f.q)) { w.push('(o.ref LIKE :q OR o.order_ref LIKE :q)'); r.q = `%${str(f.q)}%`; }
  const [{ n }] = await q(`SELECT COUNT(*) n FROM trade_orders o WHERE ${w.join(' AND ')}`, r);
  return { rows: await q(`SELECT o.id, o.ref, o.order_ref, o.direction, o.stage, o.origin_country, o.destination_country, o.transport_method, o.cargo_value, o.currency, c.name customer, (SELECT COUNT(*) FROM ie_order_items i WHERE i.order_id=o.id) item_count FROM trade_orders o JOIN customers c ON c.id=o.customer_id WHERE ${w.join(' AND ')} ORDER BY o.id DESC LIMIT ${pg.per} OFFSET ${pg.off}`, r), meta: { page: pg.p, per_page: pg.per, total: num(n) } };
}

// ───────── jurisdiction requirements + dynamic checklist
const REQ_LEVELS = ['mandatory', 'conditional', 'optional'];
function validateReq(b) {
  const e = {};
  if (!C.DOCS[str(b.doc_type)]) e.doc_type = [`doc_type must be one of: ${Object.keys(C.DOCS).join(', ')}.`];
  if (!str(b.origin_country) && !str(b.destination_country)) e.destination_country = ['Provide an origin and/or destination country (or * for all).'];
  if (str(b.direction) && !['import', 'export'].includes(b.direction)) e.direction = ['direction must be import or export.'];
  if (!REQ_LEVELS.includes(str(b.level) || 'mandatory')) e.level = [`level must be ${REQ_LEVELS.join(', ')}.`];
  if (str(b.hs_prefix) && !/^\d{2,10}$/.test(str(b.hs_prefix).replace(/\./g, ''))) e.hs_prefix = ['HS prefix must be 2-10 digits.'];
  for (const k of ['effective_from', 'effective_until']) if (str(b[k]) && !dateOk(str(b[k]))) e[k] = ['Use YYYY-MM-DD.'];
  if (str(b.effective_from) && str(b.effective_until) && b.effective_until < b.effective_from) e.effective_until = ['Effective until must be after effective from.'];
  if (str(b.action) && !['waive', 'require'].includes(b.action)) e.action = ['action must be require or waive.'];
  if (Object.keys(e).length) throw E(e);
}
const reqVals = (b) => ({ j: str(b.destination_country) || str(b.origin_country) || '*', oc: str(b.origin_country) || null, dc: str(b.destination_country) || null, d: str(b.direction) || null, cat: str(b.category) || null, m: str(b.method) || null,
  ty: str(b.doc_type), a: str(b.action) || 'require', n: str(b.note) || null, hs: str(b.hs_prefix).replace(/\./g, '') || null, pc: str(b.product_category) || null, lv: str(b.level) || 'mandatory', ia: str(b.issuing_authority) || null,
  ef: str(b.effective_from) || null, eu: str(b.effective_until) || null, vd: b.validity_days ? num(b.validity_days) : null, vr: str(b.verification_rules) || null, ins: str(b.instructions) || null, src: str(b.source_ref) || null });
const reqOne = async (id) => { const r = await one('SELECT * FROM document_rules WHERE id=:i', { i: id0(id) }); if (!r) throw NF('Requirement not found.'); return r; };
async function saveReq(id, b, user) {
  validateReq(b); const v = reqVals(b); const t = now();
  if (id) {
    const cur = await reqOne(id);
    await run("UPDATE document_rules SET jurisdiction=:j, origin_country=:oc, destination_country=:dc, direction=:d, category=:cat, method=:m, doc_type=:ty, action=:a, note=:n, hs_prefix=:hs, product_category=:pc, level=:lv, issuing_authority=:ia, effective_from=:ef, effective_until=:eu, validity_days=:vd, verification_rules=:vr, instructions=:ins, source_ref=:src, req_status='Draft', active=:off, updated_at=:t WHERE id=:i", { ...v, off: false, t, i: cur.id });
    await audit('requirement', cur.id, 'updated (returned to Draft for review)', { before: cur, after: v }, user); return reqOne(cur.id);
  }
  await run("INSERT INTO document_rules (jurisdiction, origin_country, destination_country, direction, category, method, doc_type, action, note, hs_prefix, product_category, level, issuing_authority, effective_from, effective_until, validity_days, verification_rules, instructions, source_ref, req_status, active, created_by, created_at, updated_at) VALUES (:j,:oc,:dc,:d,:cat,:m,:ty,:a,:n,:hs,:pc,:lv,:ia,:ef,:eu,:vd,:vr,:ins,:src,'Draft',:active,:u,:t,:t)", { ...v, active: false, u: uid(user), t });
  const r = await one('SELECT id FROM document_rules ORDER BY id DESC LIMIT 1'); await audit('requirement', r.id, 'created', v, user); return reqOne(r.id);
}
/** A rule is only used in checklists once an administrator activates it, and activation requires a cited regulatory source. */
async function setReqActive(id, active, user) {
  const r = await reqOne(id); if (active && !str(r.source_ref)) throw conflict('A regulatory source / reference is required before a requirement can be activated.');
  // Postgres parameter binding won't implicitly cast an integer (1/0) to this column's native boolean type
  // the way it accepts a real JS boolean (which the create-rule INSERT above already passes) — sending 1/0
  // here made every activate/deactivate call fail with a DB type error, masked as a generic 500.
  await run('UPDATE document_rules SET active=:a, req_status=:s, reviewed_by=:u, updated_at=:t WHERE id=:i', { a: active, s: active ? 'Active' : 'Inactive', u: uid(user), t: now(), i: r.id });
  await audit('requirement', r.id, active ? 'activated' : 'deactivated', {}, user); return reqOne(r.id);
}
async function listReqs(f) {
  const w = ['1=1']; const r = {}; const pg = page(f);
  if (str(f.country)) { w.push('(origin_country=:c OR destination_country=:c OR jurisdiction=:c)'); r.c = str(f.country); } if (str(f.direction)) { w.push('direction=:d'); r.d = str(f.direction); }
  if (str(f.status)) { w.push('req_status=:s'); r.s = str(f.status); } if (str(f.q)) { w.push('(doc_type LIKE :q OR hs_prefix LIKE :q OR source_ref LIKE :q)'); r.q = `%${str(f.q)}%`; }
  const [{ n }] = await q(`SELECT COUNT(*) n FROM document_rules WHERE ${w.join(' AND ')}`, r);
  return { rows: (await q(`SELECT * FROM document_rules WHERE ${w.join(' AND ')} ORDER BY id DESC LIMIT ${pg.per} OFFSET ${pg.off}`, r)).map((x) => ({ ...x, req_status: x.active ? 'Active' : (x.req_status === 'Active' ? 'Inactive' : x.req_status) })), meta: { page: pg.p, per_page: pg.per, total: num(n) } };
}
/** Checklist = platform defaults + ACTIVE, source-referenced, in-date configured rules matching origin/destination/direction/HS/category. */
async function checklist(p) {
  const dir = str(p.direction); if (!['import', 'export'].includes(dir)) throw E({ direction: ['direction must be import or export.'] });
  if (!str(p.origin_country) || !str(p.destination_country)) throw E({ destination_country: ['Origin and destination country are required.'] });
  const oc = str(p.origin_country).toLowerCase(); const dc = str(p.destination_country).toLowerCase(); const hs = (p.hs_codes || []).map(hsDigits).filter(Boolean); const today = new Date().toISOString().slice(0, 10);
  const map = new Map(); const base = await X.docsFor(dir, str(p.category) || 'general_cargo', str(p.method) || 'sea', [p.origin_country, p.destination_country]).catch(() => []);
  for (const d of base) map.set(d, { doc_type: d, level: 'mandatory', source: 'Platform default - confirm with customs advisers' });
  const rules = await q("SELECT * FROM document_rules WHERE active IS TRUE");
  const eq = (a, b) => !a || a === '*' || str(a).toLowerCase() === b;
  for (const r of rules) {
    if (!eq(r.origin_country, oc) || !eq(r.destination_country, dc)) continue; if (r.direction && r.direction !== dir) continue;
    if (r.category && p.category && r.category !== p.category) continue; if (r.method && p.method && r.method !== p.method) continue;
    if (r.effective_from && String(r.effective_from).slice(0, 10) > today) continue; if (r.effective_until && String(r.effective_until).slice(0, 10) < today) continue;
    if (r.hs_prefix && !hs.some((h) => h.startsWith(r.hs_prefix))) continue;
    if (r.action === 'waive') { map.delete(r.doc_type); continue; }
    map.set(r.doc_type, { doc_type: r.doc_type, level: r.level, source: r.source_ref, issuing_authority: r.issuing_authority, instructions: r.instructions, validity_days: r.validity_days, rule_id: r.id });
  }
  const docs = p.order_id ? await q("SELECT doc_type, status FROM freight_documents WHERE owner_type='trade' AND owner_id=:o AND status<>'Superseded' AND deleted_at IS NULL", { o: p.order_id }) : [];
  const items = [...map.values()].map((i) => {
    const mine = docs.filter((d) => d.doc_type === i.doc_type);
    const st = mine.some((d) => d.status === 'Approved') ? 'Verified' : mine.length && mine.every((d) => d.status === 'Rejected') ? 'Rejected' : mine.length ? 'Under Review' : 'Pending Upload';
    return { ...i, label: C.DOCS[i.doc_type] || i.doc_type, status: st };
  });
  const miss = items.filter((i) => i.level === 'mandatory' && i.status !== 'Verified').map((i) => i.doc_type);
  return { direction: dir, origin_country: p.origin_country, destination_country: p.destination_country, items, missing_mandatory: miss, complete: miss.length === 0, note: 'Built from platform defaults and administrator-activated, source-referenced rules. Confirm with the destination authority.' };
}

// ───────── customs clearance (evidence-gated)
const CL_STATUS = ['Not Started', 'Documents Pending', 'Submitted', 'Under Review', 'Inspection Pending', 'Inspection Completed', 'Duty/Tax Pending', 'Additional Information Required', 'Cleared', 'Rejected', 'On Hold'];
const CL_NEXT = { 'Not Started': ['Documents Pending', 'Submitted', 'On Hold'], 'Documents Pending': ['Submitted', 'On Hold'], Submitted: ['Under Review', 'Additional Information Required', 'Rejected', 'On Hold'],
  'Under Review': ['Inspection Pending', 'Duty/Tax Pending', 'Additional Information Required', 'Cleared', 'Rejected', 'On Hold'], 'Inspection Pending': ['Inspection Completed', 'On Hold'], 'Inspection Completed': ['Duty/Tax Pending', 'Additional Information Required', 'Cleared', 'Rejected'],
  'Duty/Tax Pending': ['Cleared', 'Additional Information Required', 'Rejected', 'On Hold'], 'Additional Information Required': ['Submitted', 'Under Review', 'Rejected', 'On Hold'], 'On Hold': ['Documents Pending', 'Submitted', 'Under Review'], Cleared: [], Rejected: [] };
const clEvent = (id, event, from, to, note, user, t) => run('INSERT INTO ie_clearance_events (clearance_id, event, from_status, to_status, note, user_id, created_at, updated_at) VALUES (:c,:e,:f,:to,:n,:u,:t,:t)', { c: id, e: event, f: from, to, n: note || null, u: uid(user), t: now() }, t);
async function bkCurrency(bookingId) {
  if (!bookingId) return null;
  const qt = await one('SELECT currency FROM quotations WHERE booking_id=:b AND amount > 0 AND currency IS NOT NULL ORDER BY id DESC', { b: bookingId });
  if (qt && qt.currency) return String(qt.currency).toUpperCase();
  const b = await one('SELECT currency FROM bookings WHERE id=:b', { b: bookingId }); return b && b.currency ? String(b.currency).toUpperCase() : null;
}
async function createClearance(b, user) {
  const d = await one('SELECT * FROM customs_declarations WHERE id=:i AND deleted_at IS NULL', { i: id0(b.declaration_id) }); if (!d) throw E({ declaration_id: ['Declaration not found.'] });
  if (await one('SELECT id FROM ie_clearances WHERE declaration_id=:d', { d: d.id })) throw conflict('A clearance already exists for this declaration.');
  const o = d.booking_id ? await one('SELECT id FROM trade_orders WHERE booking_id=:b AND deleted_at IS NULL', { b: d.booking_id }) : null;
  const sh = d.booking_id ? await one('SELECT id FROM shipments WHERE booking_id=:b', { b: d.booking_id }) : null; const r = newRef('CLR');
  await run('INSERT INTO ie_clearances (ref, declaration_id, order_id, shipment_id, authority, submitted_on, currency, status, created_by, created_at, updated_at) VALUES (:r,:d,:o,:s,:a,:so,:c,:st,:u,:t,:t)',
    { r, d: d.id, o: o ? o.id : null, s: sh ? sh.id : (d.shipment_id || null), a: str(b.authority) || d.border || null, so: d.submitted_on || null, c: d.currency || await bkCurrency(d.booking_id), st: d.status && !['Requested', 'Draft'].includes(d.status) ? 'Submitted' : 'Not Started', u: uid(user), t: now() });
  const c = await one('SELECT * FROM ie_clearances WHERE ref=:r', { r }); await clEvent(c.id, 'created', null, c.status, 'Clearance record opened', user); await audit('clearance', c.id, 'created', { declaration: d.number }, user); return clearanceDetail(c.id);
}
async function clearanceDetail(id) {
  const c = await one('SELECT c.*, d.number declaration_no, d.kind, o.ref order_ref, s.number shipment_no FROM ie_clearances c JOIN customs_declarations d ON d.id=c.declaration_id LEFT JOIN trade_orders o ON o.id=c.order_id LEFT JOIN shipments s ON s.id=c.shipment_id WHERE c.id=:i', { i: id0(id) });
  if (!c) throw NF('Clearance not found.');
  return { ...c, duty: num(c.duty), tax: num(c.tax), allowed_next: CL_NEXT[c.status] || [],
    documents: await q("SELECT id, doc_type, original_name, status, reviewer_note, created_at FROM freight_documents WHERE owner_type='clearance' AND owner_id=:i AND deleted_at IS NULL ORDER BY id DESC", { i: c.id }),
    events: await q('SELECT e.*, u.name by_user FROM ie_clearance_events e LEFT JOIN users u ON u.id=e.user_id WHERE clearance_id=:i ORDER BY e.id', { i: c.id }),
    delayed_days: c.submitted_on && !['Cleared', 'Rejected'].includes(c.status) ? Math.max(0, Math.floor((Date.now() - Date.parse(c.submitted_on)) / 86400000)) : 0 };
}
async function listClearances(f) {
  const w = ['1=1']; const r = {}; const pg = page(f); if (str(f.status)) { w.push('c.status=:s'); r.s = str(f.status); } if (str(f.q)) { w.push('(c.ref LIKE :q OR d.number LIKE :q OR c.customs_ref LIKE :q)'); r.q = `%${str(f.q)}%`; }
  const from = 'FROM ie_clearances c JOIN customs_declarations d ON d.id=c.declaration_id LEFT JOIN trade_orders o ON o.id=c.order_id LEFT JOIN shipments s ON s.id=c.shipment_id'; const [{ n }] = await q(`SELECT COUNT(*) n ${from} WHERE ${w.join(' AND ')}`, r);
  return { rows: await q(`SELECT c.*, d.number declaration_no, o.ref order_ref, s.number shipment_no ${from} WHERE ${w.join(' AND ')} ORDER BY c.id DESC LIMIT ${pg.per} OFFSET ${pg.off}`, r), meta: { page: pg.p, per_page: pg.per, total: num(n) }, statuses: CL_STATUS };
}
const CL_DOCS = ['clearance_certificate', 'customs_receipt', 'inspection_report', 'supporting_document', 'payment_proof'];
async function uploadFor(owner, o, ownerId, customerId, b, file, allowedTypes, deflt) {
  const type = str(b.doc_type) || deflt; if (!allowedTypes.includes(type)) throw E({ doc_type: [`doc_type must be one of: ${allowedTypes.join(', ')}.`] });
  const f = DC.takeFiles({ files: file ? [file] : [] }, ['pdf', 'jpg', 'png'])[0]; if (f.size > 10 * 1024 * 1024) throw E({ file: ['Max file size is 10 MB.'] });
  const rel = DC.store(`${owner}/${ownerId}`, f);
  await run("INSERT INTO freight_documents (customer_id, owner_type, owner_id, doc_type, file_path, original_name, mime, size, status, created_at, updated_at) VALUES (:cu,:ow,:o,:ty,:p,:n,:m,:s,'Submitted',:t,:t)", { cu: customerId, ow: owner, o: ownerId, ty: type, p: rel, n: f.name, m: f.mime, s: f.size, t: now() }); return type;
}
async function uploadClearanceDoc(id, b, file, user) {
  const c = await one('SELECT * FROM ie_clearances WHERE id=:i', { i: id0(id) }); if (!c) throw NF('Clearance not found.');
  // freight_documents.customer_id is NOT NULL: resolve the owner from the order, else the declaration (or its booking / the shipment)
  const dec = await one('SELECT customer_id, booking_id FROM customs_declarations WHERE id=:i', { i: c.declaration_id });
  const ord = c.order_id ? await one('SELECT customer_id FROM trade_orders WHERE id=:i', { i: c.order_id }) : null;
  const bk = dec && dec.booking_id ? await one('SELECT customer_id FROM bookings WHERE id=:i', { i: dec.booking_id }) : null;
  const sh = c.shipment_id ? await one('SELECT customer_id FROM shipments WHERE id=:i', { i: c.shipment_id }) : null;
  const cust = (ord && ord.customer_id) || (dec && dec.customer_id) || (bk && bk.customer_id) || (sh && sh.customer_id) || null;
  if (!cust) throw E({ clearance: ['This clearance is not linked to a customer (via order, declaration, booking or shipment), so documents cannot be attached. Link the declaration to a customer first.'] });
  const type = await uploadFor('clearance', null, c.id, cust, b, file, CL_DOCS, 'clearance_certificate'); await clEvent(c.id, 'document.uploaded', c.status, c.status, type, user); await audit('clearance', c.id, 'document.uploaded', { type }, user); return clearanceDetail(c.id);
}
async function docFile(owner, docId) {
  const d = await one('SELECT * FROM freight_documents WHERE id=:i AND owner_type=:o AND deleted_at IS NULL', { i: id0(docId), o: owner }); if (!d) throw NF('Document not found.'); return { path: DC.resolveFile(d.file_path), name: d.original_name };
}
async function verifyClearanceDoc(docId, b, user) {
  const d = await one("SELECT * FROM freight_documents WHERE id=:i AND owner_type='clearance' AND deleted_at IS NULL", { i: id0(docId) }); if (!d) throw NF('Document not found.');
  const st = str(b.status); if (!['Approved', 'Rejected', 'Additional Information Required'].includes(st)) throw E({ status: ['status must be Approved, Rejected or Additional Information Required.'] });
  if (st !== 'Approved' && !str(b.note)) throw E({ note: ['A note is required when rejecting or requesting correction.'] });
  await run('UPDATE freight_documents SET status=:s, reviewer_note=:n, reviewed_by=:u, reviewed_at=:t WHERE id=:i', { s: st, n: str(b.note) || null, u: uid(user), t: now(), i: d.id });
  await clEvent(d.owner_id, `document.${st}`, null, null, d.doc_type, user); if (st === 'Approved') await run("UPDATE ie_clearances SET doc_status='Verified' WHERE id=:i", { i: d.owner_id }); return clearanceDetail(d.owner_id);
}
async function updateClearance(id, b, user) {
  const c = await one('SELECT * FROM ie_clearances WHERE id=:i', { i: id0(id) }); if (!c) throw NF('Clearance not found.');
  if (['Cleared', 'Rejected'].includes(c.status)) throw conflict(`Clearance is ${c.status} and is final.`);
  const to = str(b.status);
  if (to) { if (!CL_STATUS.includes(to)) throw E({ status: [`status must be one of: ${CL_STATUS.join(', ')}.`] }); if (to !== c.status && !(CL_NEXT[c.status] || []).includes(to)) throw conflict(`Cannot move from "${c.status}" to "${to}".`); }
  const set = {};
  if (str(b.customs_ref)) set.customs_ref = str(b.customs_ref);
  for (const k of ['duty', 'tax']) if (b[k] != null && b[k] !== '') { if (!(num(b[k]) >= 0)) throw E({ [k]: [`${k} must be 0 or more.`] }); set[k] = num(b[k]); }
  if (str(b.inspection_status)) { if (!['Not Required', 'Pending', 'Completed', 'Failed'].includes(b.inspection_status)) throw E({ inspection_status: ['Invalid inspection status.'] }); set.inspection_status = b.inspection_status; }
  if (str(b.payment_status)) { if (!['Unpaid', 'Paid', 'Waived'].includes(b.payment_status)) throw E({ payment_status: ['Invalid payment status.'] }); if (b.payment_status === 'Paid') {
      const pref = str(b.payment_ref) || c.payment_ref; if (!pref) throw E({ payment_ref: ['A payment reference is required to record payment.'] });
      const pay = c.shipment_id ? await one("SELECT p.id FROM payments p JOIN invoices i ON i.id=p.invoice_id WHERE p.number=:n AND p.status='Success' AND i.shipment_id=:s", { n: pref, s: c.shipment_id }) : null;
      const rc = await one("SELECT id FROM freight_documents WHERE owner_type='clearance' AND owner_id=:i AND doc_type IN ('customs_receipt','payment_proof') AND status='Approved' AND deleted_at IS NULL", { i: c.id });
      if (!pay && !rc) throw conflict('Payment cannot be marked Paid without evidence: a successful payment on this shipment invoice, or an approved customs receipt / payment proof document.');
    }
    if (b.payment_status === 'Waived' && !str(b.remarks)) throw E({ remarks: ['Remarks are required to waive duty/tax.'] });
    set.payment_status = b.payment_status; }
  if (str(b.payment_ref)) set.payment_ref = str(b.payment_ref); if (str(b.remarks)) set.remarks = str(b.remarks).slice(0, 500); if (str(b.authority)) set.authority = str(b.authority);
  if (to === 'Submitted' && !c.submitted_on) set.submitted_on = new Date().toISOString().slice(0, 10);
  if (to === 'Inspection Pending') set.inspection_status = 'Pending'; if (to === 'Inspection Completed') set.inspection_status = 'Completed';
  if (['Rejected', 'On Hold', 'Additional Information Required'].includes(to) && !str(b.remarks)) throw E({ remarks: [`Enter the "remarks" field: it is required when setting the status to "${to}" (say what is wrong or what information is needed).`] });
  const m = { ...c, ...set };
  if (to === 'Cleared') { // never cleared by status change alone: official reference + verified certificate + settled duty/tax + finished inspection
    const miss = []; if (!str(m.customs_ref)) miss.push('official customs reference');
    const cert = await one("SELECT id FROM freight_documents WHERE owner_type='clearance' AND owner_id=:i AND doc_type='clearance_certificate' AND status='Approved' AND deleted_at IS NULL ORDER BY id DESC", { i: c.id }); if (!cert) miss.push('a verified (approved) clearance certificate');
    if ((num(m.duty) + num(m.tax)) > 0 && !['Paid', 'Waived'].includes(m.payment_status)) miss.push('recorded duty/tax payment'); if (['Pending', 'Failed'].includes(m.inspection_status)) miss.push('completed inspection');
    if (miss.length) throw conflict(`Cannot mark as Cleared without: ${miss.join(', ')}.`, { status: miss });
    set.certificate_doc_id = cert.id; set.cleared_on = new Date().toISOString().slice(0, 10);
  }
  if (to) set.status = to; if (!Object.keys(set).length) throw E({ status: ['Nothing to update.'] });
  await tx(async (t) => {
    await run(`UPDATE ie_clearances SET ${Object.keys(set).map((k) => `${k}=:${k}`).join(', ')}, updated_at=:ut WHERE id=:id`, { ...set, ut: now(), id: c.id }, t);
    await clEvent(c.id, to ? 'status' : 'updated', c.status, to || c.status, str(b.remarks) || Object.keys(set).join(', '), user, t);
    if (to === 'Cleared') await run("UPDATE customs_declarations SET status='Cleared', completed_at=:t WHERE id=:d", { t: now(), d: c.declaration_id }, t);
    if (to === 'Rejected') await run("UPDATE customs_declarations SET status='Rejected' WHERE id=:d", { d: c.declaration_id }, t);
  });
  await audit('clearance', c.id, 'updated', { set }, user);
  const T = { Submitted: 'Customs declaration submitted', 'Inspection Pending': 'Customs inspection', 'Duty/Tax Pending': 'Duty/tax pending', Cleared: 'Customs clearance' };
  if (to && to !== c.status) {
    try {   // customer: trade order, else the declaration (customer_id / booking), else its shipment
      const o = c.order_id ? await one('SELECT customer_id, ref FROM trade_orders WHERE id=:i', { i: c.order_id }) : null;
      const dc = c.declaration_id ? await one('SELECT d.customer_id, d.booking_id, d.number, b.customer_id AS bk_customer FROM customs_declarations d LEFT JOIN bookings b ON b.id = d.booking_id WHERE d.id=:i', { i: c.declaration_id }) : null;
      const sh = c.shipment_id ? await one('SELECT customer_id FROM shipments WHERE id=:i', { i: c.shipment_id }) : null;
      const cust = (o && o.customer_id) || (dc && (dc.customer_id || dc.bk_customer)) || (sh && sh.customer_id) || null;
      const ref = (o && o.ref) || (dc && dc.number) || c.customs_ref || `CL-${c.id}`;
      if (cust) await X.notify(cust, 'customs', T[to] || 'Customs clearance update', `${ref}: ${to}${str(b.remarks) ? ' - ' + str(b.remarks).slice(0, 150) : ''}`, { customs: ref, status: to, booking_id: dc && dc.booking_id });
    } catch (e) { /* notification is best effort */ }
  }
  return clearanceDetail(c.id);
}

// ───────── international transit
const TR_STATUS = ['Planned', 'Awaiting Entry', 'Entered Transit Country', 'Under Inspection', 'Documents Pending', 'Transit Approved', 'In Transit', 'Exit Pending', 'Exited Transit Country', 'Delayed', 'On Hold', 'Completed'];
const EVT = { entry: 'Entered Transit Country', inspection: 'Under Inspection', exit: 'Exited Transit Country', delay: 'Delayed', note: null, permit: 'Transit Approved' };
const parseArr = (v) => { if (Array.isArray(v)) return v; try { return JSON.parse(v || '[]'); } catch (e) { return []; } };
async function createTransit(b, user) {
  const e = {}; const sh = await one('SELECT * FROM shipments WHERE id=:i AND deleted_at IS NULL', { i: id0(b.shipment_id) }); if (!sh) e.shipment_id = ['An existing shipment is required.'];
  if (!str(b.origin_country)) e.origin_country = ['Required.']; if (!str(b.destination_country)) e.destination_country = ['Required.'];
  const tc = Array.isArray(b.transit_countries) ? b.transit_countries.map(str).filter(Boolean) : str(b.transit_countries).split(',').map(str).filter(Boolean);
  if (!tc.length) e.transit_countries = ['At least one transit country is required (transit applies only to shipments crossing a third country).'];
  else if (tc.some((c) => [str(b.origin_country).toLowerCase(), str(b.destination_country).toLowerCase()].includes(c.toLowerCase()))) e.transit_countries = ['A transit country must differ from the origin and destination.'];
  for (const k of ['start_date', 'expected_exit']) if (str(b[k]) && !dateOk(str(b[k]))) e[k] = ['Use YYYY-MM-DD.'];
  if (str(b.start_date) && str(b.expected_exit) && b.expected_exit < b.start_date) e.expected_exit = ['Expected exit must be after start date.'];
  if (Object.keys(e).length) throw E(e);
  if (await one("SELECT id FROM ie_transits WHERE shipment_id=:s AND status<>'Completed'", { s: sh.id })) throw conflict('An open transit record already exists for this shipment.');
  const order = sh.booking_id ? await one('SELECT id FROM trade_orders WHERE booking_id=:b AND deleted_at IS NULL', { b: sh.booking_id }) : null; const r = newRef('TRN'); const fk = (k) => (b[k] ? id0(b[k]) || null : null);
  await run("INSERT INTO ie_transits (ref, order_id, shipment_id, declaration_id, origin_country, transit_countries, destination_country, route, checkpoint, start_date, expected_exit, permit_no, bond_ref, transporter_id, vehicle_id, driver_id, status, remarks, created_by, created_at, updated_at) VALUES (:r,:o,:s,:d,:oc,:tc,:dc,:rt,:cp,:sd,:ee,:pn,:br,:tr,:v,:dr,'Planned',:rm,:u,:t,:t)",
    { r, o: order ? order.id : null, s: sh.id, d: fk('declaration_id'), oc: str(b.origin_country), tc: JSON.stringify(tc), dc: str(b.destination_country), rt: str(b.route) || null, cp: str(b.checkpoint) || null, sd: str(b.start_date) || null, ee: str(b.expected_exit) || null, pn: str(b.permit_no) || null, br: str(b.bond_ref) || null, tr: fk('transporter_id'), v: fk('vehicle_id'), dr: fk('driver_id'), rm: str(b.remarks) || null, u: uid(user), t: now() });
  const t = await one('SELECT id FROM ie_transits WHERE ref=:r', { r });
  await run("INSERT INTO ie_transit_events (transit_id, type, note, occurred_at, user_id, created_at, updated_at) VALUES (:i,'created','Transit record created',:t,:u,:t,:t)", { i: t.id, t: now(), u: uid(user) }); await audit('transit', t.id, 'created', { shipment: sh.number }, user); return transitDetail(t.id);
}
async function transitDetail(id) {
  const t = await one('SELECT t.*, s.number shipment_no FROM ie_transits t JOIN shipments s ON s.id=t.shipment_id WHERE t.id=:i', { i: id0(id) }); if (!t) throw NF('Transit not found.');
  return { ...t, transit_countries: parseArr(t.transit_countries), statuses: TR_STATUS,
    events: await q('SELECT e.*, u.name by_user FROM ie_transit_events e LEFT JOIN users u ON u.id=e.user_id WHERE transit_id=:i ORDER BY e.occurred_at, e.id', { i: t.id }),
    documents: await q("SELECT id, doc_type, original_name, status FROM freight_documents WHERE owner_type='transit' AND owner_id=:i AND deleted_at IS NULL", { i: t.id }) };
}
async function listTransits(f) {
  const w = ['1=1']; const r = {}; const pg = page(f); if (str(f.status)) { w.push('t.status=:s'); r.s = str(f.status); } if (str(f.q)) { w.push('(t.ref LIKE :q OR s.number LIKE :q)'); r.q = `%${str(f.q)}%`; }
  const from = 'FROM ie_transits t JOIN shipments s ON s.id=t.shipment_id'; const [{ n }] = await q(`SELECT COUNT(*) n ${from} WHERE ${w.join(' AND ')}`, r);
  return { rows: await q(`SELECT t.*, s.number shipment_no ${from} WHERE ${w.join(' AND ')} ORDER BY t.id DESC LIMIT ${pg.per} OFFSET ${pg.off}`, r), meta: { page: pg.p, per_page: pg.per, total: num(n) }, statuses: TR_STATUS };
}
async function transitEvent(id, b, user) {
  const t = await one('SELECT * FROM ie_transits WHERE id=:i', { i: id0(id) }); if (!t) throw NF('Transit not found.'); const type = str(b.type);
  if (!Object.keys(EVT).includes(type)) throw E({ type: [`type must be one of: ${Object.keys(EVT).join(', ')}.`] }); if (t.status === 'Completed') throw conflict('Transit is completed.');
  const at = str(b.occurred_at) ? new Date(b.occurred_at) : now(); if (Number.isNaN(+at)) throw E({ occurred_at: ['Invalid date/time.'] });
  if (type === 'entry' && t.entry_at) throw conflict('Border entry is already recorded.');
  if (type === 'exit') { if (!t.entry_at) throw conflict('Record border entry before border exit.'); if (t.exit_at) throw conflict('Border exit is already recorded.'); if (at < new Date(t.entry_at)) throw E({ occurred_at: ['Exit cannot be before entry.'] }); }
  if (type === 'delay' && !str(b.note)) throw E({ note: ['Describe the delay.'] }); if (type === 'permit' && !str(b.permit_no) && !t.permit_no) throw E({ permit_no: ['Transit permit number is required.'] });
  await tx(async (x) => {
    await run('INSERT INTO ie_transit_events (transit_id, type, location, note, occurred_at, user_id, created_at, updated_at) VALUES (:i,:ty,:l,:n,:a,:u,:t,:t)', { i: t.id, ty: type, l: str(b.location) || t.checkpoint, n: str(b.note) || null, a: at, u: uid(user), t: now() }, x);
    const set = {}; if (EVT[type]) set.status = EVT[type]; if (type === 'entry') set.entry_at = at; if (type === 'exit') set.exit_at = at; if (type === 'permit') set.permit_no = str(b.permit_no) || t.permit_no;
    if (Object.keys(set).length) await run(`UPDATE ie_transits SET ${Object.keys(set).map((k) => `${k}=:${k}`).join(', ')}, updated_at=:ut WHERE id=:id`, { ...set, ut: now(), id: t.id }, x);
  });
  await audit('transit', t.id, `event.${type}`, b, user);
  if (type === 'delay' && t.order_id) { const o = await one('SELECT customer_id, ref FROM trade_orders WHERE id=:i', { i: t.order_id }); await X.notify(o.customer_id, 'shipment', 'Transit delayed', `${o.ref}: ${str(b.note)}`, { order: o.ref }); }
  return transitDetail(t.id);
}
async function transitStatus(id, b, user) {
  const t = await one('SELECT * FROM ie_transits WHERE id=:i', { i: id0(id) }); if (!t) throw NF('Transit not found.'); const to = str(b.status);
  if (!TR_STATUS.includes(to)) throw E({ status: [`status must be one of: ${TR_STATUS.join(', ')}.`] }); if (t.status === 'Completed') throw conflict('Transit is completed.');
  if (to === 'Exited Transit Country' && !t.exit_at) throw conflict('Record the border exit event instead.'); if (to === 'Entered Transit Country' && !t.entry_at) throw conflict('Record the border entry event instead.');
  if (to === 'Completed' && !t.exit_at) throw conflict('Transit cannot be completed before border exit is recorded.'); if (to === 'Transit Approved' && !t.permit_no) throw conflict('A transit permit number is required for approval.');
  if (['Delayed', 'On Hold'].includes(to) && !str(b.note)) throw E({ note: ['A reason is required.'] });
  await run('UPDATE ie_transits SET status=:s, updated_at=:t WHERE id=:i', { s: to, t: now(), i: t.id });
  await run("INSERT INTO ie_transit_events (transit_id, type, note, occurred_at, user_id, created_at, updated_at) VALUES (:i,'status',:n,:t,:u,:t,:t)", { i: t.id, n: `${t.status} → ${to}${str(b.note) ? `: ${str(b.note)}` : ''}`, t: now(), u: uid(user) }); await audit('transit', t.id, 'status', { from: t.status, to }, user); return transitDetail(t.id);
}
async function uploadTransitDoc(id, b, file, user) {
  const t = await one('SELECT * FROM ie_transits WHERE id=:i', { i: id0(id) }); if (!t) throw NF('Transit not found.');
  await uploadFor('transit', null, t.id, (await one('SELECT customer_id c FROM shipments WHERE id=:i', { i: t.shipment_id })).c, b, file, ['transit_permit', 'customs_bond', 'inspection_report', 'supporting_document'], 'transit_permit'); await audit('transit', t.id, 'document.uploaded', {}, user); return transitDetail(t.id);
}

// ───────── Import/Export shipments (existing shipment records only)
async function shipments(f) {
  const w = ['o.deleted_at IS NULL']; const r = {}; const pg = page(f); if (str(f.direction)) { w.push('o.direction=:d'); r.d = str(f.direction); } if (str(f.q)) { w.push('(o.ref LIKE :q OR s.number LIKE :q)'); r.q = `%${str(f.q)}%`; } if (str(f.status)) { w.push('s.status=:st'); r.st = str(f.status); }
  const from = 'FROM trade_orders o JOIN shipments s ON s.booking_id=o.booking_id JOIN customers c ON c.id=o.customer_id'; const [{ n }] = await q(`SELECT COUNT(*) n ${from} WHERE ${w.join(' AND ')}`, r);
  const rows = await q(`SELECT s.id shipment_id, s.number shipment_no, s.status shipment_status, s.eta expected_arrival, s.delivered_at actual_arrival, o.id order_id, o.ref order_ref, o.direction, c.name customer, o.counterparty, o.origin_country, o.destination_country, o.transport_method, o.freight_ref, o.stage, o.booking_id ${from} WHERE ${w.join(' AND ')} ORDER BY s.id DESC LIMIT ${pg.per} OFFSET ${pg.off}`, r);
  for (const x of rows) {
    x.declaration = await one('SELECT d.number, d.status, cl.status clearance_status FROM customs_declarations d LEFT JOIN ie_clearances cl ON cl.declaration_id=d.id WHERE d.booking_id=:b AND d.deleted_at IS NULL ORDER BY d.id DESC', { b: x.booking_id }) || null;
    x.transit = await one('SELECT ref, status FROM ie_transits WHERE shipment_id=:s ORDER BY id DESC', { s: x.shipment_id }) || null;
  }
  return { rows, meta: { page: pg.p, per_page: pg.per, total: num(n) } };
}
async function shipmentTimeline(shipmentId, orderId) {
  const o = orderId || (await one('SELECT o.id FROM trade_orders o JOIN shipments s ON s.booking_id=o.booking_id WHERE s.id=:i', { i: id0(shipmentId) }) || {}).id; const ev = [];
  if (o) for (const h of await X.timeline('TradeOrder', o)) ev.push({ at: h.at, source: 'order', title: h.stage, note: h.note, by: h.by_user });
  for (const c of await q('SELECT e.* FROM ie_clearance_events e JOIN ie_clearances c ON c.id=e.clearance_id WHERE c.shipment_id=:s', { s: id0(shipmentId) })) ev.push({ at: c.created_at, source: 'clearance', title: `${c.event}${c.to_status ? `: ${c.to_status}` : ''}`, note: c.note });
  for (const e of await q('SELECT e.* FROM ie_transit_events e JOIN ie_transits t ON t.id=e.transit_id WHERE t.shipment_id=:s', { s: id0(shipmentId) })) ev.push({ at: e.occurred_at, source: 'transit', title: e.type, note: e.note, location: e.location });
  return ev.sort((a, b) => new Date(a.at) - new Date(b.at));
}
async function shipmentDetail(shipmentId) {
  const s = await one('SELECT * FROM shipments WHERE id=:i AND deleted_at IS NULL', { i: id0(shipmentId) }); if (!s) throw NF('Shipment not found.');
  const o = await one('SELECT id FROM trade_orders WHERE booking_id=:b AND deleted_at IS NULL', { b: s.booking_id }); if (!o) throw NF('This shipment is not linked to an import/export order.');
  const d = await orderDetail(o.id); const o2 = await one('SELECT * FROM trade_orders WHERE id=:i', { i: o.id }); const transits = []; for (const t of await q('SELECT id FROM ie_transits WHERE shipment_id=:s', { s: s.id })) transits.push(await transitDetail(t.id));
  const clearances = []; for (const c of d.clearances) clearances.push(await clearanceDetail(c.id));
  const invoices = await q('SELECT id, number, amount, paid, due_on FROM invoices WHERE shipment_id=:s AND deleted_at IS NULL', { s: s.id });
  return { shipment: s, order: { id: d.order_id, ref: d.ref, direction: d.direction, stage: d.stage, party: d.party, order_ref: d.order_ref }, goods: d.items, documents: d.documents, checklist: d.checklist,
    freight: { transport_method: d.transport_method, carrier: d.carrier, freight_ref: d.freight_ref, container_no: d.container_no, port_loading: d.port_loading, port_discharge: d.port_discharge },
    customs: d.customs, clearances, transits, extras: await require('./IeOps2').shipmentExtras(s.id, o2), payments: { invoices, finance: d.finance }, timeline: await shipmentTimeline(s.id, o.id), audit: d.audit };
}
async function dashboard() {
  const c = async (sql) => num((await one(sql)).n);
  return { import_orders: await c("SELECT COUNT(*) n FROM trade_orders WHERE direction='import' AND deleted_at IS NULL"), export_orders: await c("SELECT COUNT(*) n FROM trade_orders WHERE direction='export' AND deleted_at IS NULL"),
    clearances_open: await c("SELECT COUNT(*) n FROM ie_clearances WHERE status NOT IN ('Cleared','Rejected')"), cleared: await c("SELECT COUNT(*) n FROM ie_clearances WHERE status='Cleared'"),
    transits_active: await c("SELECT COUNT(*) n FROM ie_transits WHERE status<>'Completed'"), active_requirements: await c("SELECT COUNT(*) n FROM document_rules WHERE active IS TRUE") };
}
async function auditLog(f) { const pg = page(f); return q(`SELECT a.*, u.name by_user FROM ie_audit_logs a LEFT JOIN users u ON u.id=a.user_id ${str(f.entity) ? 'WHERE a.entity=:e' : ''} ORDER BY a.id DESC LIMIT ${pg.per} OFFSET ${pg.off}`, { e: str(f.entity) }); }
module.exports = { saveItems, orderDetail, listOrders, checklist, saveReq, reqOne, setReqActive, listReqs, createClearance, clearanceDetail, listClearances, updateClearance, uploadClearanceDoc, verifyClearanceDoc, docFile,
  createTransit, transitDetail, listTransits, transitEvent, transitStatus, uploadTransitDoc, shipments, shipmentDetail, shipmentTimeline, dashboard, auditLog, getOrder, CL_STATUS, TR_STATUS, hsOk };
