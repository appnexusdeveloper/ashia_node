'use strict';
/** Import/Export + business transport: customer API handlers (Bearer, own records only) and staff handlers (admin session, JSON, role-checked). */
const fs = require('node:fs');
const { ApiError, ok } = require('../utils/apiResponse');
const { abort_unless } = require('../utils/HttpError');
const models = require('../models');
const Access = require('../support/Access');
const DC = require('./Api/CustomerDocumentController');
const { customerOf } = require('./Api/CustomerAppController');
const X = require('../services/OrderEngine');

const { C, q, one, run, str, num, E } = X;
const idOf = (req, k = 'id') => { const i = parseInt(req.params[k], 10); if (!i) throw new ApiError(404, 'Record not found.'); return i; };
const paging = (req) => { const per = Math.min(100, Math.max(1, parseInt(req.query.per_page, 10) || 20)); const page = Math.max(1, parseInt(req.query.page, 10) || 1); return { per, page, off: (page - 1) * per }; };
const withCustomer = (fn) => async (req, res) => fn(req, res, await customerOf(req.apiUser));

async function listOrders(table, req, base, filters) {
  const p = paging(req); const w = ['deleted_at IS NULL', ...base.w]; const r = { ...base.r };
  for (const [k, col] of Object.entries(filters)) if (str(req.query[k])) { w.push(`${col}=:${k}`); r[k] = str(req.query[k]); }
  if (str(req.query.search)) { w.push('ref LIKE :s'); r.s = `%${str(req.query.search)}%`; }
  if (req.query.from) { w.push('created_at >= :f'); r.f = str(req.query.from); } if (req.query.to) { w.push('created_at <= :t'); r.t = `${str(req.query.to)} 23:59:59`; }
  const [{ n }] = await q(`SELECT COUNT(*) n FROM ${table} WHERE ${w.join(' AND ')}`, r);
  const rows = await q(`SELECT * FROM ${table} WHERE ${w.join(' AND ')} ORDER BY id DESC LIMIT ${p.per} OFFSET ${p.off}`, r);
  return { rows, meta: { page: p.page, per_page: p.per, total: num(n), last_page: Math.max(1, Math.ceil(num(n) / p.per)) } };
}
const myTrade = async (req, c) => { const o = await one('SELECT * FROM trade_orders WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idOf(req), c: c.id }); if (!o) throw new ApiError(404, 'Order not found.'); return o; };
const anyTrade = async (req) => { const o = await one('SELECT * FROM trade_orders WHERE id=:i AND deleted_at IS NULL', { i: idOf(req) }); if (!o) throw new ApiError(404, 'Order not found.'); return o; };
const myTransport = async (req, c) => { const o = await one('SELECT * FROM transport_orders WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idOf(req), c: c.id }); if (!o) throw new ApiError(404, 'Order not found.'); return o; };
const anyTransport = async (req) => { const o = await one('SELECT * FROM transport_orders WHERE id=:i AND deleted_at IS NULL', { i: idOf(req) }); if (!o) throw new ApiError(404, 'Order not found.'); return o; };

async function saveDoc(req, owner, ownerId, customerId) {
  const type = str((req.body || {}).doc_type); if (!C.DOCS[type]) throw E({ doc_type: [`doc_type must be one of: ${Object.keys(C.DOCS).join(', ')}.`] });
  const files = DC.takeFiles(req, ['pdf', 'jpg', 'png']); if (files.some((f) => f.size > 10 * 1024 * 1024)) throw E({ file: ['Max file size is 10 MB.'] });
  for (const f of files) await run("INSERT INTO freight_documents (customer_id, owner_type, owner_id, doc_type, file_path, original_name, mime, size, status, created_at, updated_at) VALUES (:c,:ow,:o,:ty,:p,:n,:m,:s,'Submitted',:t,:t)", { c: customerId, ow: owner, o: ownerId, ty: type, p: DC.store(`trade/${customerId}`, f), n: f.name, m: f.mime, s: f.size, t: new Date() });
}

const tradeConfig = () => ({ categories: Object.entries(C.TRADE_CATEGORIES).map(([id, v]) => ({ id, label: v.label, fields: v.fields, methods: v.methods.map((m) => ({ id: m, label: C.METHODS[m] })), hs_required: !!v.hsRequired })), methods: C.METHODS, documents: C.DOCS, document_statuses: C.DOC_STATUS, import_stages: C.IMPORT_STAGES, export_stages: C.EXPORT_STAGES,
  required_documents: (direction, category, method) => C.requiredTradeDocs(direction, category, method) });
const businessConfig = async () => ({ order_fields: await require('../services/BusinessExtras').orderFieldMap(), business_types: C.BUSINESS_TYPES, allowed: C.ALLOWED, categories: Object.entries(C.TRANSPORT_CATEGORIES).map(([id, v]) => ({ id, label: v.label, fields: v.fields, stages: v.stages, fuel_checks: !!v.fuel, international: !!v.international, partial_delivery: !!v.partial })) });

// ───────────────────────── customer API
const customer = {
  tradeConfig: (req, res) => { const c = tradeConfig(); delete c.required_documents; ok(res, c); },
  freightOptions: async (req, res) => {
    const cat = C.TRADE_CATEGORIES[str(req.query.category)]; const dir = str(req.query.direction) || 'import'; if (!cat) throw E({ category: ['Unknown category.'] });
    const countries = [req.query.origin_country, req.query.destination_country].filter(Boolean); const out = [];
    for (const m of cat.methods) out.push({ id: m, label: C.METHODS[m], required_documents: (await X.docsFor(dir, str(req.query.category), m, countries)).map((d) => ({ id: d, label: C.DOCS[d] })) });
    ok(res, out);
  },
  businessConfig: async (req, res) => ok(res, await businessConfig()),

  createTrade: withCustomer(async (req, res, c) => ok(res, await X.createTrade(c.id, str((req.body || {}).direction), req.body || {}, null), 'Order submitted.', 201)),
  listTrade: withCustomer(async (req, res, c) => { const r = await listOrders('trade_orders', req, { w: ['customer_id=:c'], r: { c: c.id } }, { direction: 'direction', stage: 'stage', category: 'category' }); ok(res, { items: await Promise.all(r.rows.map((o) => X.tradeView(o, false))), meta: r.meta }); }),
  getTrade: withCustomer(async (req, res, c) => ok(res, await X.tradeView(await myTrade(req, c)))),
  updateTrade: withCustomer(async (req, res, c) => ok(res, await X.updateTrade(await myTrade(req, c), req.body || {}), 'Order updated.')),
  uploadTradeDoc: withCustomer(async (req, res, c) => { const o = await myTrade(req, c); if (o.stage === 'Rejected' || o.stage === 'Completed') throw X.conflict(`Documents cannot be added to a ${o.stage} order.`); await saveDoc(req, 'trade', o.id, c.id); ok(res, await X.tradeView(o), 'Document uploaded for review.', 201); }),
  tradeTimeline: withCustomer(async (req, res, c) => { const o = await myTrade(req, c); ok(res, { ref: o.ref, stage: o.stage, events: await X.timeline('TradeOrder', o.id) }); }),
  tradeTracking: withCustomer(async (req, res, c) => {
    const o = await myTrade(req, c); const v = await X.tradeView(o, false); const cu = await q('SELECT number, kind, status FROM customs_declarations WHERE booking_id=:b AND deleted_at IS NULL', { b: o.booking_id });
    const sh = v.shipment ? await one('SELECT status, current_location, eta, dispatched_at, delivered_at, delivery_date FROM shipments WHERE id=:i', { i: v.shipment.id }) : null;
    ok(res, { order_ref: o.ref, shipment_ref: v.shipment && v.shipment.number, type: o.direction, transport_method: o.transport_method, origin: o.origin_country, destination: o.destination_country, stage: o.stage, current_location: sh ? sh.current_location : null, estimated_arrival: sh ? sh.eta : null, departure_date: sh ? sh.dispatched_at : null, arrival_date: sh ? sh.delivered_at : null, customs: cu, delivery_status: sh ? sh.status : 'Not started', container: v.container, timeline: await X.timeline('TradeOrder', o.id) });
  }),

  getProfile: withCustomer(async (req, res, c) => ok(res, await X.profileOf(c.id))),
  saveProfile: withCustomer(async (req, res, c) => ok(res, await X.saveProfile(c.id, req.body || {}), 'Business profile saved.')),
  createTransport: withCustomer(async (req, res, c) => ok(res, await X.createTransport(c.id, req.body || {}, null), 'Transportation order submitted.', 201)),
  listTransport: withCustomer(async (req, res, c) => { const r = await listOrders('transport_orders', req, { w: ['customer_id=:c'], r: { c: c.id } }, { category: 'category', stage: 'stage' }); ok(res, { items: await Promise.all(r.rows.map(X.transportView)), meta: r.meta }); }),
  getTransport: withCustomer(async (req, res, c) => ok(res, await X.transportView(await myTransport(req, c)))),
  updateTransport: withCustomer(async (req, res, c) => ok(res, await X.updateTransport(await myTransport(req, c), req.body || {}), 'Order updated.')),
  repeatTransport: withCustomer(async (req, res, c) => {
    const o = await myTransport(req, c); const d = X.parse(o.details); delete d._key;
    ok(res, await X.createTransport(c.id, { ...d, category: o.category, pickup: o.pickup, dropoff: o.dropoff, quantity: o.quantity, unit: o.unit, scheduled_date: str((req.body || {}).scheduled_date), repeat_of: o.id }, null), 'New order created from the previous one.', 201);
  }),
  transportTimeline: withCustomer(async (req, res, c) => { const o = await myTransport(req, c); ok(res, { ref: o.ref, stage: o.stage, events: await X.timeline('TransportOrder', o.id) }); }),
  receipt: withCustomer(async (req, res, c) => ok(res, await X.receiptOf(await myTransport(req, c), str(req.params.no)))),
};

// ───────────────────────── staff (admin session)
const BX = () => require('../services/BusinessExtras');
const guard = (modules, fn) => async (req, res, next) => {
  try { abort_unless(req.user, 401); let allowed = false; for (const m of [].concat(modules)) if (await Access.can(req.user, m)) allowed = true; abort_unless(allowed, 403); const out = await fn(req, res); if (out !== undefined && !res.headersSent) res.json(out); }
  catch (e) { if (e instanceof ApiError) return res.status(e.status).json({ message: e.message, errors: e.fieldErrors }); return next(e); }
};
const staff = {
  tradeDashboard: guard('trade', (req) => X.tradeDashboard(req.query)), businessDashboard: guard('business', (req) => X.businessDashboard(req.query)),
  createTrade: guard('trade', async (req, res) => { const cid = parseInt(req.body.customer_id, 10); if (!cid || !(await one('SELECT id FROM customers WHERE id=:i AND deleted_at IS NULL', { i: cid }))) throw E({ customer_id: ['A valid customer is required.'] }); res.status(201); return X.createTrade(cid, str(req.body.direction), req.body, req.user.id); }),
  listTrade: guard('trade', async (req) => { const r = await listOrders('trade_orders', req, { w: [], r: {} }, { direction: 'direction', stage: 'stage', category: 'category', customer_id: 'customer_id' }); return { items: await Promise.all(r.rows.map((o) => X.tradeView(o, false))), meta: r.meta }; }),
  getTrade: guard('trade', async (req) => ({ ...(await X.tradeView(await anyTrade(req))), timeline: await X.timeline('TradeOrder', idOf(req)) })),
  updateTrade: guard('trade', async (req) => X.updateTrade(await anyTrade(req), req.body)),
  stageTrade: guard('trade', async (req) => X.advanceTrade(await anyTrade(req), str(req.body.stage), req.body, req.user)),
  rejectTrade: guard('trade', async (req) => X.rejectTrade(await anyTrade(req), req.body.reason, req.user)),
  containerTrade: guard('trade', async (req) => X.allocateContainer(await anyTrade(req), req.body, req.user)),
  freightTrade: guard('trade', async (req) => X.setFreight(await anyTrade(req), req.body, req.user)),
  customsTrade: guard(['trade', 'international'], async (req, res) => { res.status(201); return X.createCustoms(await anyTrade(req), req.body, req.user); }),
  uploadTradeDoc: guard('trade', async (req, res) => { const o = await anyTrade(req); await saveDoc(req, 'trade', o.id, o.customer_id); res.status(201); return X.tradeView(o); }),
  verifyDoc: guard('trade', async (req) => {
    const d = await one("SELECT * FROM freight_documents WHERE id=:i AND owner_type='trade' AND deleted_at IS NULL", { i: idOf(req) }); if (!d) throw new ApiError(404, 'Document not found.');
    const st = str(req.body.status); if (!C.DOC_STATUS.includes(st) || st === 'Pending') throw E({ status: [`status must be one of: ${C.DOC_STATUS.filter((s) => s !== 'Pending').join(', ')}.`] });
    if (['Rejected', 'Additional Information Required'].includes(st) && !str(req.body.note)) throw E({ note: ['A note is required for this decision.'] });
    await run('UPDATE freight_documents SET status=:s, reviewer_note=:n, reviewed_by=:u, reviewed_at=:t, updated_at=:t WHERE id=:i', { s: st, n: str(req.body.note).slice(0, 255) || null, u: req.user.id, t: new Date(), i: d.id });
    await X.notify(d.customer_id, 'document', `Document ${st.toLowerCase()}`, `${C.DOCS[d.doc_type]}: ${st}${str(req.body.note) ? ` - ${str(req.body.note)}` : ''}`, { document: d.id });
    return { id: d.id, doc_type: d.doc_type, status: st };
  }),
  createRule: guard('trade', async (req, res) => {
    const b = req.body || {}; const errs = {}; if (!str(b.jurisdiction)) errs.jurisdiction = ['Country name, or * for everywhere.']; if (!C.DOCS[str(b.doc_type)]) errs.doc_type = ['Unknown document type.']; if (!['require', 'waive'].includes(str(b.action))) errs.action = ['action must be require or waive.'];
    if (str(b.direction) && !['import', 'export'].includes(str(b.direction))) errs.direction = ['direction must be import or export.']; if (str(b.category) && !C.TRADE_CATEGORIES[str(b.category)]) errs.category = ['Unknown category.']; if (str(b.method) && !C.METHODS[str(b.method)]) errs.method = ['Unknown method.'];
    if (Object.keys(errs).length) throw E(errs);
    await run('INSERT INTO document_rules (jurisdiction, direction, category, method, doc_type, action, note, active, created_by, created_at, updated_at) VALUES (:j,:d,:c,:m,:t,:a,:n,1,:u,:x,:x)', { j: str(b.jurisdiction).slice(0, 60), d: str(b.direction) || null, c: str(b.category) || null, m: str(b.method) || null, t: str(b.doc_type), a: str(b.action), n: str(b.note).slice(0, 255) || null, u: req.user.id, x: new Date() });
    res.status(201); return { created: true };
  }),
  toggleRule: guard('trade', async (req) => {
    const r = await one('SELECT * FROM document_rules WHERE id=:i', { i: idOf(req) }); if (!r) throw new ApiError(404, 'Rule not found.'); const on = !(r.active === 1 || r.active === true || r.active === '1');
    await run('UPDATE document_rules SET active=:a, updated_at=:t WHERE id=:i', { a: !!on, t: new Date(), i: r.id }); return { id: r.id, active: on };
  }),
  businessCustomer: guard('business', async (req, res) => {
    const b = req.body || {}; const name = str(b.business_name || b.name); if (name.length < 2) throw E({ business_name: ['The business name is required.'] });
    const code = `BC-${Date.now().toString(36).toUpperCase()}`; await run("INSERT INTO customers (code, name, phone, city, kyc_status, status, created_at, updated_at) VALUES (:c,:n,:p,:ci,'Pending','Active',:t,:t)", { c: code, n: name.slice(0, 120), p: require('../services/PhoneNumbers').store(str(b.phone), b.country) || null, ci: str(b.city) || null, t: new Date() });
    const cust = await one('SELECT id FROM customers WHERE code=:c', { c: code }); try { const prof = await X.saveProfile(cust.id, { ...b, business_name: name }); res.status(201); return { customer_id: cust.id, profile: prof }; }
    catch (e) { await run('DELETE FROM customers WHERE id=:i', { i: cust.id }); throw e; }
  }),
  updateProfile: guard('business', async (req) => { const out = await X.saveProfile(idOf(req), req.body); await require('../services/BusinessAccounts').audit(idOf(req), req.user.id, 'update', { fields: Object.keys(req.body || {}) }); return out; }),
  profileDetail: guard('business', async (req, res) => {
    const d = await require('../services/BusinessAccounts').detail(idOf(req));
    if (!String(req.headers.accept || '').includes('text/html') || String(req.headers.accept || '').includes('json')) return d;
    const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const val = (v) => (v && typeof v === 'object') ? '<pre style="margin:0;white-space:pre-wrap">' + esc(JSON.stringify(v, null, 1)) + '</pre>' : esc(v);
    const rows = (o) => Object.entries(o || {}).filter(([k]) => !/password|token|deleted_at/.test(k)).map(([k, v]) => '<tr><th style="text-align:left;padding:4px 12px 4px 0;vertical-align:top;color:#555">' + esc(k.replace(/_/g, ' ')) + '</th><td style="padding:4px 0">' + val(v) + '</td></tr>').join('');
    const sections = Object.entries(d || {}).map(([k, v]) => Array.isArray(v) ? '<h3>' + esc(k.replace(/_/g, ' ')) + ' (' + v.length + ')</h3>' + (v.length ? v.map((x) => '<table style="margin-bottom:8px;border-bottom:1px solid #eee">' + rows(x) + '</table>').join('') : '<p style="color:#777">None</p>') : (v && typeof v === 'object') ? '<h3>' + esc(k.replace(/_/g, ' ')) + '</h3><table>' + rows(v) + '</table>' : '').join('');
    res.type('html').send('<!doctype html><meta charset="utf-8"><title>Business customer</title><body style="font:14px system-ui;max-width:860px;margin:24px auto;padding:0 16px"><h2>Business customer</h2><table>' + rows(Object.fromEntries(Object.entries(d || {}).filter(([, v]) => !v || typeof v !== 'object'))) + '</table>' + sections + '</body>');
  }),
  profileStatus: guard('business', async (req) => require('../services/BusinessAccounts').setStatus(idOf(req), str(req.body.action), req.body.reason, req.user)),
  bizCategories: guard('business', async () => ({ items: await BX().listCategories() })),
  bizCategorySave: guard('business', async (req, res) => { const id = req.params.id ? idOf(req) : 0; const out = await BX().saveCategory(id, req.body || {}); if (!id) res.status(201); return out; }),
  bizContacts: guard('business', async (req) => ({ items: await BX().contacts(idOf(req)) })),
  bizContactSave: guard('business', async (req) => ({ items: await BX().saveContact(idOf(req), req.params.child ? idOf(req, 'child') : 0, req.body || {}, req.user) })),
  bizContactDelete: guard('business', async (req) => ({ items: await BX().deleteContact(idOf(req), idOf(req, 'child'), req.user) })),
  bizAddresses: guard('business', async (req) => ({ items: await BX().addresses(idOf(req)) })),
  bizAddressSave: guard('business', async (req) => ({ items: await BX().saveAddress(idOf(req), req.params.child ? idOf(req, 'child') : 0, req.body || {}, req.user) })),
  bizAddressDelete: guard('business', async (req) => ({ items: await BX().deleteAddress(idOf(req), idOf(req, 'child'), req.user) })),
  bizDocuments: guard('business', async (req) => ({ items: await BX().documents(idOf(req)) })),
  bizDocumentAdd: guard('business', async (req, res) => { const f = (req.files || []).find((x) => x.fieldname === 'file'); const out = await BX().addDocument(idOf(req), req.body || {}, f, req.user); res.status(201); return { items: out }; }),
  bizDocumentVerify: guard('business', async (req) => ({ items: await BX().verifyDocument(idOf(req, 'doc'), req.body || {}, req.user) })),
  bizDocumentFile: async (req, res, next) => { try { abort_unless(req.user, 401); abort_unless(await Access.can(req.user, 'business'), 403); const d = await BX().documentFile(idOf(req, 'doc')); return res.download(d.file_path, d.file_name || 'document'); } catch (e) { if (e instanceof ApiError) return res.status(e.status).json({ message: e.message }); return next(e); } },
  bizReport: guard('business', async (req) => BX().report(req.query)),
  bizReminders: guard('business', async (req) => BX().reminders(parseInt(req.query.days, 10) || 14)),
  bizRemind: guard('finance', async () => BX().sendReminders()),
  profileCredit: guard('finance', async (req) => require('../services/BusinessAccounts').setCredit(idOf(req), req.body || {}, req.user)),
  listProfiles: guard('business', async (req) => { const p = paging(req); const w = ['p.deleted_at IS NULL']; const r = {}; if (str(req.query.category)) { w.push('p.category=:c'); r.c = str(req.query.category); } const rows = await q(`SELECT p.*, c.code FROM business_profiles p JOIN customers c ON c.id=p.customer_id WHERE ${w.join(' AND ')} ORDER BY p.id DESC LIMIT ${p.per} OFFSET ${p.off}`, r); return { items: rows, categories: C.BUSINESS_TYPES }; }),
  createTransport: guard('business', async (req, res) => {
    let cid = parseInt(req.body.customer_id, 10); const walk = !cid && req.body.category === 'cash';
    if (walk) { const code = `WI-${Date.now().toString(36).toUpperCase()}`; await run("INSERT INTO customers (code, name, phone, kyc_status, status, created_at, updated_at) VALUES (:c,:n,:p,'Pending','Active',:t,:t)", { c: code, n: str(req.body.walk_in_name).slice(0, 120) || 'Walk-in customer', p: require('../services/PhoneNumbers').store(str(req.body.walk_in_phone)) || null, t: new Date() }); cid = (await one('SELECT id FROM customers WHERE code=:c', { c: code })).id; }
    else if (!cid || !(await one('SELECT id FROM customers WHERE id=:i AND deleted_at IS NULL', { i: cid }))) throw E({ customer_id: ['A valid customer is required.'] });
    res.status(201); return X.createTransport(cid, req.body, req.user.id, { walkIn: walk });
  }),
  listTransport: guard('business', async (req) => { const r = await listOrders('transport_orders', req, { w: [], r: {} }, { category: 'category', stage: 'stage', customer_id: 'customer_id' }); return { items: await Promise.all(r.rows.map(X.transportView)), meta: r.meta }; }),
  getTransport: guard('business', async (req) => ({ ...(await X.transportView(await anyTransport(req))), timeline: await X.timeline('TransportOrder', idOf(req)) })),
  updateTransport: guard('business', async (req) => X.updateTransport(await anyTransport(req), req.body)),
  stageTransport: guard('business', async (req) => X.advanceTransport(await anyTransport(req), str(req.body.stage), req.body, req.user)),
  rejectTransport: guard('business', async (req) => X.rejectTransport(await anyTransport(req), req.body.reason, req.user)),
  chargesTransport: guard(['business', 'finance'], async (req) => X.setCharges(await anyTransport(req), req.body, req.user)),
  payTransport: guard('finance', async (req, res) => { res.status(201); return X.recordPayment(await anyTransport(req), req.body, req.user); }),
  receiptTransport: guard(['finance', 'business'], async (req, res) => {
    const r = await X.receiptOf(await anyTransport(req), str(req.params.no));
    const acc = String(req.headers.accept || ''); if (!acc.includes('text/html') || acc.includes('json')) return r;
    const e = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const m = (n) => Number(n || 0).toLocaleString(); const row = (k, v) => '<tr><td style="padding:6px 16px 6px 0;color:#555">' + k + '</td><td style="padding:6px 0;text-align:right"><b>' + v + '</b></td></tr>';
    res.type('html').send('<!doctype html><meta charset="utf-8"><title>Receipt ' + e(r.receipt_no) + '</title><body style="font:14px system-ui;max-width:420px;margin:24px auto;padding:0 16px"><h2 style="margin:0">Payment receipt</h2><p style="color:#555;margin:4px 0 16px">' + e(r.receipt_no) + '</p><table style="width:100%;border-top:1px solid #ddd;border-bottom:1px solid #ddd">' + row('Order', e(r.order_ref)) + row('Customer', e(r.customer)) + row('Amount received', m(r.amount) + ' ' + e(r.currency)) + row('Method', e(String(r.method).replace(/_/g, ' '))) + row('Received', e(r.received_at ? new Date(r.received_at).toLocaleString() : '-')) + row('Received by', e(r.received_by || '-')) + row('Total charges', m(r.total_charges) + ' ' + e(r.currency)) + row('Total paid', m(r.total_paid) + ' ' + e(r.currency)) + row('Balance', m(r.remaining) + ' ' + e(r.currency)) + row('Status', e(r.payment_status)) + '</table><p><button onclick="print()">Print</button></p></body>');
  }),
  tripCreate: guard('business', async (req, res) => { res.status(201); return X.createTrip(await anyTransport(req), req.body, req.user); }),
  tripStatus: guard('business', async (req) => X.tripStatus(await anyTransport(req), req.params.trip, req.body, req.user)),
  vehicleCompliance: guard('business', async (req) => {
    const v = await one('SELECT id, plate FROM vehicles WHERE id=:i AND deleted_at IS NULL', { i: idOf(req) }); if (!v) throw new ApiError(404, 'Vehicle not found.'); const b = req.body || {}; const errs = {};
    const date = (k) => { if (b[k] === undefined || b[k] === '') return null; if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(str(b[k])) || Number.isNaN(Date.parse(b[k]))) errs[k] = ['A valid date (YYYY-MM-DD) is required.']; return str(b[k]); };
    const permit = date('fuel_permit_expiry'); const insp = date('inspection_expiry'); const cap = b.tanker_capacity === undefined || b.tanker_capacity === '' ? null : Number(b.tanker_capacity); if (cap !== null && !(cap > 0)) errs.tanker_capacity = ['Capacity must be positive.'];
    const approved = ['1', 'true', 'yes', true, 1].includes(b.fuel_approved); if (approved && (!permit || !insp || !cap)) errs.fuel_approved = ['Approval needs tanker capacity, permit expiry and inspection expiry.'];
    if (Object.keys(errs).length) throw E(errs);
    await run('UPDATE vehicles SET fuel_approved=:a, tanker_capacity=:c, fuel_permit_expiry=:p, inspection_expiry=:i, vehicle_class=:k, updated_at=:t WHERE id=:id', { a: !!approved, c: cap, p: permit, i: insp, k: str(b.vehicle_class) || null, t: new Date(), id: v.id });
    return { id: v.id, plate: v.plate, fuel_approved: approved, tanker_capacity: cap, fuel_permit_expiry: permit, inspection_expiry: insp };
  }),
  driverCompliance: guard('business', async (req) => { const d = await one('SELECT id, name FROM drivers WHERE id=:i AND deleted_at IS NULL', { i: idOf(req) }); if (!d) throw new ApiError(404, 'Driver not found.'); const a = ['1', 'true', 'yes', true, 1].includes((req.body || {}).fuel_authorized); await run('UPDATE drivers SET fuel_authorized=:a, updated_at=:t WHERE id=:i', { a: !!a, t: new Date(), i: d.id }); return { id: d.id, name: d.name, fuel_authorized: a }; }),
  submitCustoms: guard(['trade', 'international'], async (req) => {
    const G = require('../services/CustomsGateway'); const d = await one('SELECT d.*, k.number AS booking_number, c.name AS customer_name FROM customs_declarations d LEFT JOIN bookings k ON k.id=d.booking_id LEFT JOIN customers c ON c.id=d.customer_id WHERE d.id=:i AND d.deleted_at IS NULL', { i: idOf(req) });
    if (!d) throw new ApiError(404, 'Declaration not found.'); if (!G.configured()) throw X.conflict('No customs gateway is configured (set CUSTOMS_API_URL). Clearance continues as an internal workflow.');
    if (d.external_ref) throw X.conflict('This declaration was already submitted to the customs gateway.'); if (['Cleared', 'Rejected'].includes(d.status)) throw X.conflict(`A ${d.status} declaration cannot be submitted.`);
    const r = await G.submit(d); if (!r.ok) throw new ApiError(502, `Customs gateway: ${r.message || r.reason}`, {}, 'BAD_GATEWAY');
    await run("UPDATE customs_declarations SET external_ref=:r, external_status='Submitted', submitted_externally_at=:t, updated_at=:t WHERE id=:i", { r: r.reference, t: new Date(), i: d.id });
    await X.notify(d.customer_id, 'customs', 'Customs declaration submitted', `${d.number} was submitted to the customs gateway${r.reference ? ` (ref ${r.reference})` : ''}.`, { customs: d.number });
    return { number: d.number, external_ref: r.reference, status: d.status };
  }),
  downloadDoc: guard('trade', async (req, res) => {
    const d = await one("SELECT * FROM freight_documents WHERE id=:i AND deleted_at IS NULL", { i: idOf(req) }); if (!d) throw new ApiError(404, 'Document not found.');
    const abs = DC.resolveFile(d.file_path); if (!fs.existsSync(abs)) throw new ApiError(404, 'File missing.'); res.set({ 'Content-Type': d.mime, 'Content-Disposition': `inline; filename="${d.original_name.replace(/[^\w.\- ]/g, '_')}"` }); res.send(fs.readFileSync(abs));
  }),
};
/** POST /api/v1/webhooks/customs - status callbacks from the customs gateway (shared secret, no user session). */
async function customsWebhook(req, res) {
  const secret = process.env.CUSTOMS_WEBHOOK_SECRET; const given = req.get('x-customs-secret') || '';
  if (!secret || given.length !== secret.length || !require('node:crypto').timingSafeEqual(Buffer.from(given), Buffer.from(secret))) throw new ApiError(401, 'Invalid or missing webhook secret.', {}, 'UNAUTHENTICATED');
  const b = req.body || {}; const d = await one('SELECT * FROM customs_declarations WHERE deleted_at IS NULL AND (number=:n OR (external_ref IS NOT NULL AND external_ref=:r))', { n: str(b.number) || '-', r: str(b.reference) || '-' }); if (!d) throw new ApiError(404, 'Unknown declaration.');
  const flow = require('./StaffFreightController').CUSTOMS_FLOW; const st = str(b.status); const set = { external_status: str(b.external_status || st).slice(0, 40) || null };
  if (st && st !== d.status) { if (!(flow[d.status] || []).includes(st)) throw X.conflict(`Cannot move customs from ${d.status} to ${st}.`); set.status = st; if (st === 'Cleared') set.completed_at = new Date(); }
  if (b.charges !== undefined && Number(b.charges) >= 0) { set.charges = Number(b.charges); set.currency = (str(b.currency) || d.currency || 'XAF').toUpperCase().slice(0, 3); }
  if (b.missing_docs !== undefined) set.missing_docs = str(b.missing_docs).slice(0, 500) || null; if (b.notes !== undefined) set.notes = str(b.notes).slice(0, 500) || null;
  await run(`UPDATE customs_declarations SET ${Object.keys(set).map((k) => `${k}=:${k}`).join(', ')}, updated_at=:t WHERE id=:id`, { ...set, t: new Date(), id: d.id });
  if (d.customer_id && (set.status || set.missing_docs)) await X.notify(d.customer_id, 'customs', 'Customs clearance update', `${d.number}: ${set.status || d.status}${set.missing_docs ? ` - documents needed: ${set.missing_docs}` : ''}`, { customs: d.number });
  ok(res, { number: d.number, status: set.status || d.status }, 'Updated.');
}
module.exports = { customsWebhook, customer, staff, tradeConfig, businessConfig, models };
