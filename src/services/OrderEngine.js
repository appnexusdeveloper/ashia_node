'use strict';
/** One order engine for Import/Export (trade_orders) and business transport (transport_orders): validation, strict stage transitions with gates,
 *  trips/partial deliveries, charges -> invoice -> payments -> receipts, history, dashboards. Rules come from support/OrderConfig.js. */
const crypto = require('node:crypto');
const { sequelize, Booking, Shipment, Transporter, Vehicle, Driver } = require('../models');
const { ApiError } = require('../utils/apiResponse');
const Workflow = require('./Workflow');
const C = require('../support/OrderConfig');

const q = (sql, r = {}, t) => sequelize.query(sql, { replacements: r, type: 'SELECT', transaction: t });
const one = async (sql, r, t) => (await q(sql, r, t))[0];
const run = (sql, r = {}, t) => sequelize.query(sql, { replacements: r, transaction: t });
const str = (v) => (v == null ? '' : String(v).trim());
const num = (v) => Number(v || 0);
const today = () => new Date().toISOString().slice(0, 10);
const okDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d));
const E = (errs, msg = 'The given data was invalid.', status = 422) => new ApiError(status, msg, errs);
const conflict = (m, errs) => new ApiError(409, m, errs || {}, 'CONFLICT');
const parse = (v) => { if (!v) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return {}; } };
const ref = async (prefix, table) => `${prefix}-${String(10000 + num((await one(`SELECT COUNT(*) n FROM ${table}`)).n) + 1)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

const notify = (...a) => require('./Notifier').notify(...a);
async function history(kind, id, from, to, note, userId, t) {
  await run('INSERT INTO status_histories (subject_type, subject_id, from_status, to_status, note, user_id, created_at) VALUES (:s,:i,:f,:to,:n,:u,:c)', { s: kind, i: id, f: from, to, n: note ? String(note).slice(0, 255) : null, u: userId || null, c: new Date() }, t);
}
const stagesOf = (direction) => (direction === 'import' ? C.IMPORT_STAGES : C.EXPORT_STAGES);

/** Required documents = OrderConfig defaults + active admin rules for the order's countries ('*' = everywhere). 'waive' removes, 'require' adds. */
async function docsFor(direction, category, method, countries = []) {
  const set = new Set(C.requiredTradeDocs(direction, category, method)); const cs = countries.map((c) => str(c).toLowerCase()).filter(Boolean);
  const rules = await q("SELECT * FROM document_rules WHERE active IS TRUE ORDER BY id");
  const hit = (r) => (r.jurisdiction === '*' || cs.includes(str(r.jurisdiction).toLowerCase())) && (!r.direction || r.direction === direction) && (!r.category || r.category === category) && (!r.method || r.method === method) && C.DOCS[r.doc_type];
  for (const r of rules.filter(hit)) { if (r.action === 'waive') set.delete(r.doc_type); else set.add(r.doc_type); }
  return [...set];
}
// ═════════════════════════ TRADE (import / export) ═════════════════════════
function validateTrade(direction, b, partial = false) {
  const errs = {}; const need = (k, m) => { if (!str(b[k])) errs[k] = [m || `The ${k.replace(/_/g, ' ')} field is required.`]; };
  const cat = C.TRADE_CATEGORIES[str(b.category)]; if (!cat) errs.category = [`category must be one of: ${Object.keys(C.TRADE_CATEGORIES).join(', ')}.`];
  const method = str(b.transport_method); if (!C.METHODS[method]) errs.transport_method = [`transport_method must be one of: ${Object.keys(C.METHODS).join(', ')}.`];
  else if (cat && !cat.methods.includes(method)) errs.transport_method = [`${C.METHODS[method]} is not available for ${cat.label}. Options: ${cat.methods.map((m) => C.METHODS[m]).join(', ')}.`];
  need('origin_country'); need('destination_country'); need('counterparty', direction === 'import' ? 'Supplier company name is required.' : 'Consignee details are required.');
  if (str(b.origin_country) && str(b.origin_country).toLowerCase() === str(b.destination_country).toLowerCase()) errs.destination_country = ['Destination country must differ from the origin country.'];
  if (['sea', 'air'].includes(method)) { need('port_loading', method === 'sea' ? 'Port of loading is required.' : 'Origin airport is required.'); need('port_discharge', method === 'sea' ? 'Port of discharge is required.' : 'Destination airport is required.'); }
  if (method === 'sea' && !['FCL', 'LCL'].includes(str(b.load_type).toUpperCase())) errs.load_type = ['load_type must be FCL or LCL.'];
  for (const k of ['quantity', 'weight_kg', 'cargo_value']) if (!(Number(b[k]) > 0)) errs[k] = [`${k.replace(/_/g, ' ')} must be a positive number.`];
  if (b.volume_cbm !== undefined && b.volume_cbm !== '' && !(Number(b.volume_cbm) >= 0)) errs.volume_cbm = ['Volume must be zero or more.'];
  if (!/^[A-Za-z]{3}$/.test(str(b.currency))) errs.currency = ['A 3-letter currency code is required.'];
  const hs = str(b.hs_code); if (hs && !/^\d{4}(\.?\d{2}){0,3}$/.test(hs)) errs.hs_code = ['The HS code must be 4 to 10 digits.']; else if (!hs && cat && cat.hsRequired) errs.hs_code = ['An HS code is required for this category.'];
  const ed = str(b.expected_date); if (!okDate(ed) || ed < today()) errs.expected_date = [`A valid future ${direction === 'import' ? 'expected arrival' : 'expected shipping'} date (YYYY-MM-DD) is required.`];
  need(direction === 'import' ? 'destination_address' : 'pickup_address');
  const d = {};
  if (cat) for (const f of cat.fields) { const v = str(b[f.n]); if (f.req && !v) errs[f.n] = [`${f.l} is required for ${cat.label}.`]; else if (v) d[f.n] = v.slice(0, 255); }
  for (const k of ['pickup_address', 'destination_address', 'delivery_address', 'special_handling', 'importer_type', 'exporter_name']) if (str(b[k])) d[k] = str(b[k]).slice(0, 255);
  if (Object.keys(errs).length) throw E(errs);
  return { cat, method, hs, d, ed };
}
const serviceName = (m) => (m === 'sea' ? 'Sea Freight' : m === 'air' ? 'Air Freight' : 'International');

async function createTrade(customerId, direction, b, userId) {
  if (!['import', 'export'].includes(direction)) throw E({ direction: ['direction must be import or export.'] });
  const v = validateTrade(direction, b); const stages = stagesOf(direction);
  const key = crypto.createHash('sha1').update(JSON.stringify([customerId, direction, b])).digest('hex');
  const dup = await one("SELECT o.ref FROM trade_orders o JOIN bookings k ON k.id=o.booking_id WHERE o.customer_id=:c AND k.request_key=:k AND o.created_at > :t", { c: customerId, k: key, t: new Date(Date.now() - 120000) });
  if (dup) throw conflict(`Duplicate submission: order ${dup.ref} was just created.`);
  const orderRef = await ref(direction === 'import' ? 'IMP' : 'EXP', 'trade_orders'); const bkRef = await ref('BKG', 'bookings'); const t0 = new Date(); const draft = b.draft === true || b.draft === 'true';
  const id = await sequelize.transaction(async (t) => {
    const [bid] = await sequelize.query("INSERT INTO bookings (number, customer_id, service, origin, destination, pickup_date, amount, status, cargo_description, weight_kg, pickup_address, delivery_address, scope, mode, trade_type, details, request_key, created_at, updated_at) VALUES (:n,:c,:sv,:o,:d,:p,0,'Pending',:cd,:w,:pa,:da,'international',:m,:tt,:dt,:k,:t,:t)",
      { transaction: t, replacements: { n: bkRef, c: customerId, sv: serviceName(v.method), o: str(b.origin_country).slice(0, 80), d: str(b.destination_country).slice(0, 80), p: v.ed, cd: (v.d.description || v.d.product_category || v.d.commodity_type || v.cat.label).slice(0, 255), w: Number(b.weight_kg), pa: v.d.pickup_address || null, da: v.d.destination_address || v.d.delivery_address || null, m: v.method, tt: direction, dt: JSON.stringify({ category: str(b.category), order_ref: orderRef }), k: key, t: t0 } });
    await sequelize.query('INSERT INTO trade_orders (ref, direction, customer_id, booking_id, category, stage, transport_method, origin_country, destination_country, port_loading, port_discharge, counterparty, hs_code, quantity, weight_kg, volume_cbm, cargo_value, currency, expected_date, details, load_type, created_by, created_at, updated_at) VALUES (:r,:dir,:c,(SELECT id FROM bookings WHERE number=:bk),:cat,:st,:m,:oc,:dc,:pl,:pd,:cp,:hs,:q,:w,:v,:cv,:cu,:ed,:d,:lt,:u,:t,:t)',
      { transaction: t, replacements: { r: orderRef, dir: direction, c: customerId, bk: bkRef, cat: str(b.category), st: stages[draft ? 0 : 1], m: v.method, oc: str(b.origin_country), dc: str(b.destination_country), pl: str(b.port_loading) || null, pd: str(b.port_discharge) || null, cp: str(b.counterparty).slice(0, 120), hs: v.hs || null, q: Number(b.quantity), w: Number(b.weight_kg), v: b.volume_cbm ? Number(b.volume_cbm) : null, cv: Number(b.cargo_value), cu: str(b.currency).toUpperCase(), ed: v.ed, d: JSON.stringify(v.d), lt: str(b.load_type).toUpperCase() || null, u: userId || null, t: t0 } });
    const o = await one('SELECT id FROM trade_orders WHERE ref=:r', { r: orderRef }, t);
    await history('TradeOrder', o.id, null, stages[0], 'Order created', userId, t); if (!draft) await history('TradeOrder', o.id, stages[0], stages[1], 'Request submitted', userId, t);
    await notify(customerId, 'booking', `${direction === 'import' ? 'Import' : 'Export'} order ${draft ? 'created' : 'submitted'}`, `${orderRef} (${bkRef}) is ${draft ? 'saved as a draft' : 'pending review'}.`, { order: orderRef, booking: bkRef }); // best effort
    return o.id;
  });
  return tradeView(await one('SELECT * FROM trade_orders WHERE id=:i', { i: id }));
}

async function tradeView(o, withDocs = true) {
  const cat = C.TRADE_CATEGORIES[o.category] || {}; const bk = o.booking_id ? await one('SELECT number, status, amount FROM bookings WHERE id=:i', { i: o.booking_id }) : null;
  const sh = o.booking_id ? await one('SELECT id, number, status, current_location, eta FROM shipments WHERE booking_id=:i AND deleted_at IS NULL', { i: o.booking_id }) : null;
  const out = { id: o.id, ref: o.ref, direction: o.direction, category: o.category, category_label: cat.label, stage: o.stage, stages: stagesOf(o.direction), transport_method: o.transport_method, origin_country: o.origin_country, destination_country: o.destination_country, port_loading: o.port_loading, port_discharge: o.port_discharge,
    counterparty: o.counterparty, hs_code: o.hs_code, quantity: num(o.quantity), weight_kg: num(o.weight_kg), volume_cbm: o.volume_cbm == null ? null : num(o.volume_cbm), cargo_value: num(o.cargo_value), currency: o.currency, expected_date: o.expected_date, load_type: o.load_type, details: parse(o.details),
    freight_ref: o.freight_ref, carrier: o.carrier, container: o.container_no ? { number: o.container_no, type: o.container_type, size: o.container_size, seal_no: o.seal_no, loading_status: o.loading_status, loading_date: o.loading_date } : null, warehouse_id: o.warehouse_id, rejected_reason: o.rejected_reason,
    booking: bk, shipment: sh, created_at: o.created_at };
  if (withDocs) {
    const need = await docsFor(o.direction, o.category, o.transport_method, [o.origin_country, o.destination_country]); const docs = await q("SELECT id, doc_type, original_name, size, status, reviewer_note, created_at FROM freight_documents WHERE owner_type='trade' AND owner_id=:i AND deleted_at IS NULL ORDER BY id", { i: o.id });
    const approved = new Set(docs.filter((d) => d.status === 'Approved').map((d) => d.doc_type)); const have = new Set(docs.map((d) => d.doc_type));
    out.documents = docs; out.required_documents = need.map((id) => ({ id, label: C.DOCS[id], uploaded: have.has(id), approved: approved.has(id) })); out.missing_documents = need.filter((id) => !approved.has(id));
    out.quotations = o.booking_id ? (await q('SELECT id, number, amount, currency, status, valid_until, lines, terms FROM quotations WHERE booking_id=:i AND deleted_at IS NULL ORDER BY id DESC', { i: o.booking_id })).map((x) => ({ ...x, amount: num(x.amount), lines: parse(x.lines) })) : [];
  }
  return out;
}
async function timeline(kind, id) {
  return q('SELECT h.to_status stage, h.note, h.created_at at, u.name by_user FROM status_histories h LEFT JOIN users u ON u.id=h.user_id WHERE h.subject_type=:k AND h.subject_id=:i ORDER BY h.id', { k: kind, i: id });
}

async function tradeGate(o, to, p, user) {
  const gate = (C.TRADE_GATES[to] || 'none').split(':'); const kind = gate[1]; const bk = o.booking_id;
  switch (gate[0]) {
    case 'docs_approved': {
      const v = await tradeView(o); if (v.missing_documents.length) throw conflict('Required documents are not yet approved.', { documents: v.missing_documents.map((d) => `${C.DOCS[d]} must be uploaded and approved.`) }); break; }
    case 'quote_exists': if (!(await one("SELECT id FROM quotations WHERE booking_id=:b AND status IN ('Approved','Accepted') AND deleted_at IS NULL", { b: bk }))) throw conflict('Prepare a quotation for this order first.'); break;
    case 'quote_accepted': if (!(await one("SELECT id FROM quotations WHERE booking_id=:b AND status='Accepted' AND deleted_at IS NULL", { b: bk }))) throw conflict('The customer must accept a quotation first.'); break;
    case 'container': if (!o.container_no) throw conflict('Allocate a container before loading cargo.'); break;
    case 'dispatch': {
      const sh = await one('SELECT id FROM shipments WHERE booking_id=:b AND deleted_at IS NULL', { b: bk }); if (!sh) throw conflict('The order has no shipment yet.');
      const e = {}; for (const k of ['transporter_id', 'vehicle_id', 'driver_id']) if (!p[k]) e[k] = [`${k} is required to dispatch.`]; if (Object.keys(e).length) throw E(e);
      break; }
    case 'customs_cleared': if (!(await one("SELECT id FROM customs_declarations WHERE booking_id=:b AND kind=:k AND status='Cleared' AND deleted_at IS NULL", { b: bk, k: kind }))) throw conflict(`A ${kind} customs declaration must be Cleared first.`); break;
    case 'delivery': if (!str(p.receiver_name)) throw E({ receiver_name: ['Receiver name is required.'] }); break;
    case 'delivered': { const sh = await one('SELECT status FROM shipments WHERE booking_id=:b AND deleted_at IS NULL', { b: bk }); if (!sh || sh.status !== 'Delivered') throw conflict('The shipment is not delivered yet.'); break; }
    default: break;
  }
}
async function advanceTrade(o, to, p = {}, user = null) {
  const st = stagesOf(o.direction); const cur = st.indexOf(o.stage); const nxt = st.indexOf(to);
  if (nxt < 0) throw E({ stage: [`Unknown stage. Valid stages: ${st.join(', ')}.`] });
  if (cur < 0) throw conflict(`Order is ${o.stage} and cannot change stage.`);
  if (nxt !== cur + 1) throw conflict(`Cannot move from "${o.stage}" to "${to}". Next stage is "${st[cur + 1] || 'none'}".`);
  await tradeGate(o, to, p, user);
  const uid = user ? user.id : null; const bk = o.booking_id && (await Booking.findByPk(o.booking_id));
  if (/Order Approved$/.test(to)) await Workflow.approveBooking(bk, user);
  if (to === 'Shipment Dispatched') { const sh = await Shipment.findOne({ where: { booking_id: o.booking_id } }); await Workflow.dispatch(sh, await Transporter.findByPk(p.transporter_id), await Vehicle.findByPk(p.vehicle_id), await Driver.findByPk(p.driver_id), user); }
  if (to === 'Delivered') { const sh = await Shipment.findOne({ where: { booking_id: o.booking_id } }); await Workflow.confirmDelivery(sh, { receiver_name: p.receiver_name, receiver_phone: p.receiver_phone }, null, user); }
  if (to === 'Cargo Loading') await run("UPDATE trade_orders SET loading_status='Loaded', loading_date=:d WHERE id=:i", { d: today(), i: o.id });
  await run('UPDATE trade_orders SET stage=:s, updated_at=:t WHERE id=:i', { s: to, t: new Date(), i: o.id });
  let note = p.note || null;
  if (/Warehouse Receiving$/.test(to)) { const rr = await ensureReceipt({ bookingId: o.booking_id, userId: uid, warehouseId: p.warehouse_id }); note = `${note ? note + ' - ' : ''}${rr ? 'Smart Warehouse receipt ' + rr : 'no active warehouse: receipt not created'}`; }
  await history('TradeOrder', o.id, o.stage, to, note, uid);
  await notify(o.customer_id, 'shipment', `${o.direction === 'import' ? 'Import' : 'Export'} order update`, `${o.ref}: ${to}`, { order: o.ref });
  return tradeView(await one('SELECT * FROM trade_orders WHERE id=:i', { i: o.id }));
}
async function rejectTrade(o, reason, user) {
  const st = stagesOf(o.direction); if (st.indexOf(o.stage) < 0 || st.indexOf(o.stage) >= st.indexOf(st.find((s) => /Order Approved$/.test(s)))) throw conflict(`An order at "${o.stage}" cannot be rejected.`);
  if (!str(reason)) throw E({ reason: ['A reason is required.'] });
  await run("UPDATE trade_orders SET stage='Rejected', rejected_reason=:r, updated_at=:t WHERE id=:i", { r: str(reason).slice(0, 255), t: new Date(), i: o.id });
  await run("UPDATE bookings SET status='Rejected', admin_note=:r, updated_at=:t WHERE id=:i", { r: str(reason).slice(0, 255), t: new Date(), i: o.booking_id });
  await history('TradeOrder', o.id, o.stage, 'Rejected', reason, user && user.id); await notify(o.customer_id, 'booking', 'Order rejected', `${o.ref}: ${reason}`, { order: o.ref });
  return tradeView(await one('SELECT * FROM trade_orders WHERE id=:i', { i: o.id }));
}
const CONTAINER_NO = /^[A-Z]{4}\d{7}$/;
async function allocateContainer(o, b, user) {
  if (o.transport_method !== 'sea') throw conflict('Containers apply to sea freight orders only.');
  const errs = {}; const no = str(b.container_no).toUpperCase(); if (!CONTAINER_NO.test(no)) errs.container_no = ['Container number must look like ABCD1234567.'];
  const size = str(b.container_size); if (!['20', '40', '45'].includes(size)) errs.container_size = ['container_size must be 20, 40 or 45.'];
  if (!str(b.container_type)) errs.container_type = ['container_type is required (e.g. GP, HC, RF).']; if (str(b.seal_no) && !/^[A-Za-z0-9-]{4,20}$/.test(str(b.seal_no))) errs.seal_no = ['Invalid seal number.'];
  if (Object.keys(errs).length) throw E(errs);
  const used = await one('SELECT ref FROM trade_orders WHERE container_no=:c AND id<>:i AND deleted_at IS NULL AND stage NOT IN (:done)', { c: no, i: o.id, done: ['Completed', 'Rejected'] });
  if (used) throw conflict(`Container ${no} is already allocated to ${used.ref}.`);
  await run('UPDATE trade_orders SET container_no=:c, container_type=:t, container_size=:s, seal_no=:sl, loading_status=COALESCE(loading_status,:ls), warehouse_id=COALESCE(:w, warehouse_id), updated_at=:u WHERE id=:i', { c: no, t: str(b.container_type).toUpperCase(), s: size, sl: str(b.seal_no) || null, ls: 'Allocated', w: b.warehouse_id ? parseInt(b.warehouse_id, 10) : null, u: new Date(), i: o.id });
  const wc = await one('SELECT id FROM wms_containers WHERE container_no=:c AND deleted_at IS NULL', { c: no });   // reuse Container Management (Smart Warehouse)
  const bkNo = (await one('SELECT number FROM bookings WHERE id=:i', { i: o.booking_id })).number;
  if (wc) await run('UPDATE wms_containers SET booking_ref=:b, seal_no=COALESCE(:s, seal_no), customer_id=:c, status=:st, updated_at=:t WHERE id=:i', { b: bkNo, s: str(b.seal_no) || null, c: o.customer_id, st: 'Allocated', t: new Date(), i: wc.id });
  else await run("INSERT INTO wms_containers (container_no, size, ctype, booking_ref, seal_no, loaded, status, customer_id, warehouse_id, created_at, updated_at) VALUES (:c,:s,:ty,:b,:sl,0,'Allocated',:cu,:w,:t,:t)", { c: no, s: size, ty: str(b.container_type).toUpperCase(), b: bkNo, sl: str(b.seal_no) || null, cu: o.customer_id, w: b.warehouse_id ? parseInt(b.warehouse_id, 10) : null, t: new Date() });
  await run('UPDATE wms_receipts SET container_no=:c, container_id=(SELECT id FROM wms_containers WHERE container_no=:c AND deleted_at IS NULL), updated_at=:t WHERE po_ref=:p', { c: no, p: bkNo, t: new Date() });   // keep an existing receipt in step with the container
  await history('TradeOrder', o.id, o.stage, o.stage, `Container ${no} allocated`, user && user.id); await notify(o.customer_id, 'shipment', 'Container allocated', `${o.ref}: container ${no}`, { order: o.ref });
  return tradeView(await one('SELECT * FROM trade_orders WHERE id=:i', { i: o.id }));
}
async function setFreight(o, b, user) {
  const set = {}; if (str(b.freight_ref)) set.freight_ref = str(b.freight_ref).slice(0, 40); if (str(b.carrier)) set.carrier = str(b.carrier).slice(0, 80);
  if (b.warehouse_id) { if (!(await one('SELECT id FROM warehouses WHERE id=:i AND deleted_at IS NULL', { i: parseInt(b.warehouse_id, 10) || 0 }))) throw E({ warehouse_id: ['Unknown warehouse.'] }); set.warehouse_id = parseInt(b.warehouse_id, 10); }
  if (!Object.keys(set).length) throw E({ freight: ['Provide freight_ref, carrier or warehouse_id.'] });
  await run(`UPDATE trade_orders SET ${Object.keys(set).map((k) => `${k}=:${k}`).join(', ')}, updated_at=:t WHERE id=:id`, { ...set, t: new Date(), id: o.id });
  await history('TradeOrder', o.id, o.stage, o.stage, `Freight booking updated${set.carrier ? ` (${set.carrier})` : ''}`, user && user.id);
  return tradeView(await one('SELECT * FROM trade_orders WHERE id=:i', { i: o.id }));
}
async function createCustoms(o, b, user) {
  const kind = str(b.kind); if (!['import', 'export'].includes(kind)) throw E({ kind: ['kind must be import or export.'] });
  if (await one("SELECT id FROM customs_declarations WHERE booking_id=:b AND kind=:k AND deleted_at IS NULL AND status<>'Rejected'", { b: o.booking_id, k: kind })) throw conflict(`A ${kind} customs declaration already exists.`);
  let sh = await one('SELECT id FROM shipments WHERE booking_id=:b AND deleted_at IS NULL', { b: o.booking_id }); const num_ = await ref('CUS', 'customs_declarations');
  if (sh && await one('SELECT id FROM customs_declarations WHERE shipment_id=:s AND deleted_at IS NULL', { s: sh.id })) sh = null;   // legacy rule: one declaration per shipment link; the others are tied to the booking only
  await run("INSERT INTO customs_declarations (number, shipment_id, customer_id, booking_id, kind, goods, hs_code, border, broker, status, submitted_on, created_at, updated_at) VALUES (:n,:s,:c,:b,:k,:g,:h,:bo,:br,'Requested',:d,:t,:t)", { n: num_, s: sh ? sh.id : null, c: o.customer_id, b: o.booking_id, k: kind, g: (parse(o.details).description || o.category).slice(0, 255), h: o.hs_code, bo: str(b.border || (kind === 'export' ? o.port_loading : o.port_discharge)).slice(0, 80), br: str(b.broker).slice(0, 120) || null, d: today(), t: new Date() });
  await history('TradeOrder', o.id, o.stage, o.stage, `${kind} customs declaration ${num_} opened`, user && user.id);
  return { number: num_, kind, status: 'Requested' };
}

/** Smart Warehouse: one receipt (ASN) per booking with a real line item (a product for the cargo, expected quantity). Idempotent. Returns the receipt ref or null (no active warehouse). */
async function ensureReceipt({ bookingId, userId, warehouseId, containerNo }) {
  const bk = await one('SELECT id, number, customer_id, cargo_description, details FROM bookings WHERE id=:i', { i: bookingId }); if (!bk) return null;
  const to = await one('SELECT * FROM trade_orders WHERE booking_id=:b AND deleted_at IS NULL', { b: bookingId }); const d = parse(bk.details);
  const qty = Math.max(1, Math.round(to ? num(to.quantity) : num(d.packages) || 1)); const cn = containerNo || (to && to.container_no) || null;
  let rc = await one('SELECT id, ref_no, warehouse_id FROM wms_receipts WHERE po_ref=:p AND deleted_at IS NULL', { p: bk.number });
  if (!rc) {
    const wid = parseInt(warehouseId, 10) || (to && to.warehouse_id) || (await one("SELECT id FROM warehouses WHERE reg_status='Active' AND deleted_at IS NULL ORDER BY id LIMIT 1"))?.id; if (!wid) return null;
    const cust = await one('SELECT name FROM customers WHERE id=:i', { i: bk.customer_id }); const rno = await ref('RCV', 'wms_receipts'); const now = new Date();
    await run("INSERT INTO wms_receipts (ref_no, warehouse_id, customer_id, supplier, po_ref, container_no, stage, status, inspection, documents_ok, expected_total, received_total, damaged_total, created_by, received_at, created_at, updated_at) VALUES (:r,:w,:c,:s,:p,:cn,'ASN Received','Open','Pending',0,:e,0,0,:u,:t,:t,:t)", { r: rno, w: wid, c: bk.customer_id, s: (to && to.counterparty) || (cust && cust.name) || 'Customer', p: bk.number, cn, e: qty, u: userId || null, t: now });
    rc = await one('SELECT id, ref_no, warehouse_id FROM wms_receipts WHERE ref_no=:r', { r: rno });
  } else if (cn) await run('UPDATE wms_receipts SET container_no=:c, updated_at=:t WHERE id=:i', { c: cn, t: new Date(), i: rc.id });
  const wc = cn && (await one('SELECT id FROM wms_containers WHERE container_no=:c AND deleted_at IS NULL', { c: cn })); if (wc) await run('UPDATE wms_receipts SET container_id=:k WHERE id=:i', { k: wc.id, i: rc.id });
  const sku = `FRT-${to ? to.ref : bk.number}`.slice(0, 40); let p = await one('SELECT id FROM wms_products WHERE sku=:s AND deleted_at IS NULL', { s: sku });
  if (!p) {
    const name = String(d.description || d.product_category || d.commodity_type || bk.cargo_description || 'Freight cargo').slice(0, 120);
    await run("INSERT INTO wms_products (sku, name, category, unit, weight, customer_id, reorder_level, unit_cost, serial_tracked, imei_tracked, high_value, needs_cold, hazardous, rotation, created_at, updated_at) VALUES (:s,:n,:c,'pcs',:w,:cu,0,0,0,0,0,0,0,'FIFO',:t,:t)", { s: sku, n: name, c: to ? to.category : (d.category || null), w: to ? num(to.weight_kg) : null, cu: bk.customer_id, t: new Date() });
    p = await one('SELECT id FROM wms_products WHERE sku=:s', { s: sku });
  }
  if (!(await one('SELECT id FROM wms_receipt_items WHERE receipt_id=:r AND product_id=:p AND deleted_at IS NULL', { r: rc.id, p: p.id }))) {
    await run('INSERT INTO wms_receipt_items (receipt_id, product_id, expected_qty, received_qty, damaged_qty, scanned, created_at, updated_at) VALUES (:r,:p,:q,0,0,0,:t,:t)', { r: rc.id, p: p.id, q: qty, t: new Date() });
    await run('UPDATE wms_receipts SET expected_total=:q, updated_at=:t WHERE id=:r', { q: qty, t: new Date(), r: rc.id });
  }
  return rc.ref_no;
}
// ═════════════════════════ BUSINESS PROFILES ═════════════════════════
async function saveProfile(customerId, b) {
  await require('./BusinessExtras').syncConfig();
  { const cur = await one('SELECT category FROM business_profiles WHERE customer_id=:c', { c: customerId }); if (C.BUSINESS_TYPES[str(b.category)]) await require('./BusinessExtras').assertActive(str(b.category), cur && cur.category); }
  const errs = {}; const cat = str(b.category); if (!C.BUSINESS_TYPES[cat]) errs.category = [`category must be one of: ${Object.keys(C.BUSINESS_TYPES).join(', ')}.`];
  if (str(b.business_name).length < 2) errs.business_name = ['The business name is required.'];
  if (cat !== 'individual' && !/^[A-Za-z0-9./\- ]{4,40}$/.test(str(b.reg_no))) errs.reg_no = ['A valid business registration number is required.'];
  if (str(b.tax_id) && !/^[A-Za-z0-9\-]{5,30}$/.test(str(b.tax_id))) errs.tax_id = ['Invalid tax identification number.'];
  if (str(b.email) && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(str(b.email))) errs.email = ['Invalid email address.'];
  const terms = str(b.payment_terms) || 'Prepaid'; if (!['Prepaid', 'Net 7', 'Net 15', 'Net 30'].includes(terms)) errs.payment_terms = ['payment_terms must be Prepaid, Net 7, Net 15 or Net 30.'];
  if (Object.keys(errs).length) throw E(errs);
  const BA = require('./BusinessAccounts'); const rk = cat !== 'individual' ? await BA.assertUniqueReg(customerId, b.reg_no) : null;
  const r = { c: customerId, cat, bn: str(b.business_name).slice(0, 120), rn: str(b.reg_no) || null, tx: str(b.tax_id) || null, co: str(b.country) || null, st: str(b.state) || null, ci: str(b.city) || null, ad: str(b.address) || null, cp: str(b.contact_person) || null, em: str(b.email) || null, ph: str(b.phone) || null, pt: terms, bl: JSON.stringify(b.billing || {}), lo: JSON.stringify(Array.isArray(b.locations) ? b.locations.slice(0, 50) : []), rk, t: new Date() };
  if (await one('SELECT id FROM business_profiles WHERE customer_id=:c', { c: customerId })) await run('UPDATE business_profiles SET category=:cat, business_name=:bn, reg_no=:rn, tax_id=:tx, country=:co, state=:st, city=:ci, address=:ad, contact_person=:cp, email=:em, phone=:ph, payment_terms=:pt, reg_key=:rk, billing=:bl, locations=:lo, deleted_at=NULL, updated_at=:t WHERE customer_id=:c', r);
  else await run("INSERT INTO business_profiles (customer_id, category, business_name, reg_no, tax_id, country, state, city, address, contact_person, email, phone, payment_terms, reg_key, billing, locations, status, created_at, updated_at) VALUES (:c,:cat,:bn,:rn,:tx,:co,:st,:ci,:ad,:cp,:em,:ph,:pt,:rk,:bl,:lo,'Active',:t,:t)", r);
  return profileOf(customerId);
}
async function profileOf(customerId) { const p = await one('SELECT * FROM business_profiles WHERE customer_id=:c AND deleted_at IS NULL', { c: customerId }); return p && { ...p, billing: parse(p.billing), locations: Array.isArray(p.locations) ? p.locations : (() => { try { return JSON.parse(p.locations || '[]'); } catch (e) { return []; } })(), category_label: C.BUSINESS_TYPES[p.category] }; }

// ═════════════════════════ TRANSPORT ═════════════════════════
async function createTransport(customerId, b, userId, opts = {}) {
  const cat = C.TRANSPORT_CATEGORIES[str(b.category)]; if (!cat) throw E({ category: [`category must be one of: ${Object.keys(C.TRANSPORT_CATEGORIES).join(', ')}.`] });
  const key = str(b.category); const prof = await profileOf(customerId); const errs = {};
  if (prof && prof.status !== 'Active') throw conflict('This business account is not active.');
  if (key !== 'cash' || prof) { if (!prof && !opts.walkIn) throw E({ profile: ['Register a business profile before creating this order.'] }); if (prof && !C.ALLOWED[prof.category].includes(key)) errs.category = [`${prof.category_label} accounts cannot book ${cat.label}.`]; }
  if (!str(b.pickup)) errs.pickup = ['The pickup / loading location is required.']; if (!str(b.dropoff)) errs.dropoff = ['The delivery location is required.'];
  const sd = str(b.scheduled_date); if (!okDate(sd) || sd < today()) errs.scheduled_date = ['A valid future scheduled_date (YYYY-MM-DD) is required.'];
  if (cat.quantityRequired && !(Number(b.quantity) > 0)) errs.quantity = ['The quantity must be a positive number.']; if (b.quantity !== undefined && b.quantity !== '' && !(Number(b.quantity) > 0)) errs.quantity = ['The quantity must be a positive number.'];
  const unit = str(b.unit) || (cat.fuel ? 'L' : 'ton'); if (!/^[A-Za-z0-9 ³]{1,12}$/.test(unit)) errs.unit = ['Invalid unit.'];
  const d = {}; const extraF = prof ? await require('./BusinessExtras').orderFields(prof.category) : []; for (const f of [...cat.fields, ...extraF]) { const v = str(b[f.n]); if (f.req && !v) errs[f.n] = [`${f.l} is required.`]; else if (v) { if (f.opts && !f.opts.includes(v)) errs[f.n] = [`${f.l} must be one of: ${f.opts.join(', ')}.`]; d[f.n] = v.slice(0, 255); } }
  for (const k of ['instructions', 'contact_name', 'contact_phone']) if (str(b[k])) d[k] = str(b[k]).slice(0, 255);
  if (opts.walkIn) { if (!str(b.walk_in_name)) errs.walk_in_name = ['Customer name is required for a walk-in.']; }
  if (Object.keys(errs).length) throw E(errs);
  const key2 = crypto.createHash('sha1').update(JSON.stringify([customerId, b])).digest('hex'); const dup = await one('SELECT ref FROM transport_orders WHERE customer_id=:c AND created_at > :t AND CAST(details AS TEXT) LIKE :k', { c: customerId, t: new Date(Date.now() - 120000), k: `%${key2}%` });
  if (dup) throw conflict(`Duplicate submission: order ${dup.ref} was just created.`); d._key = key2;
  let tradeId = null;
  if (cat.international) {
    const dir = str(b.direction); if (!['import', 'export'].includes(dir)) throw E({ direction: ['direction must be import or export for international commodity transport.'] });
    const trade = await createTrade(customerId, dir, { category: 'general', transport_method: d.method, origin_country: d.origin_country, destination_country: d.destination_country, port_loading: b.port_loading, port_discharge: b.port_discharge, load_type: b.load_type, counterparty: b.counterparty, quantity: b.quantity, weight_kg: b.weight_kg || b.quantity, cargo_value: b.cargo_value, currency: b.currency, expected_date: sd, description: d.commodity_type, pickup_address: b.pickup, destination_address: b.dropoff, hs_code: b.hs_code }, userId);
    tradeId = trade.id;
  }
  const r = await ref('TRN', 'transport_orders'); const st = cat.stages;
  const id = await sequelize.transaction(async (t) => {
    await run("INSERT INTO transport_orders (ref, customer_id, category, stage, pickup, dropoff, scheduled_date, quantity, unit, details, trade_order_id, walk_in_name, walk_in_phone, repeat_of, created_by, delivered_qty, amount, currency, paid_amount, pay_status, created_at, updated_at) VALUES (:r,:c,:cat,:st,:p,:d,:sd,:q,:u,:dt,:tr,:wn,:wp,:rp,:cb,0,0,'XAF',0,'Unpaid',:t,:t)",
      { r, c: customerId, cat: key, st: st[0], p: str(b.pickup).slice(0, 255), d: str(b.dropoff).slice(0, 255), sd, q: b.quantity ? Number(b.quantity) : null, u: unit, dt: JSON.stringify(d), tr: tradeId, wn: str(b.walk_in_name) || null, wp: str(b.walk_in_phone) || null, rp: b.repeat_of ? parseInt(b.repeat_of, 10) : null, cb: userId || null, t: new Date() }, t);
    const o = await one('SELECT id FROM transport_orders WHERE ref=:r', { r }, t); await history('TransportOrder', o.id, null, st[0], 'Order created', userId, t); return o.id;
  });
  await notify(customerId, 'booking', 'Transport order received', `${r} (${cat.label}) is pending review.`, { order: r });
  return transportView(await one('SELECT * FROM transport_orders WHERE id=:i', { i: id }));
}
async function transportView(o) {
  const cat = C.TRANSPORT_CATEGORIES[o.category]; const trips = await q('SELECT t.*, v.plate, dr.name AS driver, sh.number AS shipment_no, sh.status AS shipment_status FROM transport_trips t LEFT JOIN vehicles v ON v.id=t.vehicle_id LEFT JOIN drivers dr ON dr.id=t.driver_id LEFT JOIN shipments sh ON sh.id=t.shipment_id WHERE t.order_id=:i ORDER BY t.id', { i: o.id });
  const veh = o.vehicle_id ? await one('SELECT plate, type FROM vehicles WHERE id=:i', { i: o.vehicle_id }) : null; const drv = o.driver_id ? await one('SELECT name, driver_type FROM drivers WHERE id=:i', { i: o.driver_id }) : null;
  const d = parse(o.details); delete d._key; const rc = await q('SELECT receipt_no, amount, method, received_at FROM cash_receipts WHERE order_id=:i ORDER BY id', { i: o.id });
  const trade = o.trade_order_id ? await one('SELECT id, ref, stage FROM trade_orders WHERE id=:i', { i: o.trade_order_id }) : null;
  return { id: o.id, ref: o.ref, category: o.category, category_label: cat && cat.label, stage: o.stage, stages: cat ? cat.stages : [], pickup: o.pickup, dropoff: o.dropoff, scheduled_date: o.scheduled_date, quantity: o.quantity == null ? null : num(o.quantity), unit: o.unit, delivered_qty: num(o.delivered_qty), remaining_qty: o.quantity == null ? null : Math.max(0, num(o.quantity) - num(o.delivered_qty)),
    details: d, vehicle: veh && { id: o.vehicle_id, ...veh }, driver: drv && { id: o.driver_id, ...drv }, amount: num(o.amount), currency: o.currency, paid_amount: num(o.paid_amount), balance: num(o.amount) - num(o.paid_amount), pay_status: o.pay_status, trips: trips.map((x) => ({ id: x.id, vehicle: x.plate, driver: x.driver, qty_loaded: num(x.qty_loaded), qty_delivered: num(x.qty_delivered), status: x.status, delivered_at: x.delivered_at })), receipts: rc.map((x) => ({ ...x, amount: num(x.amount) })), trade_order: trade, walk_in_name: o.walk_in_name, rejected_reason: o.rejected_reason, customer_id: o.customer_id, created_at: o.created_at };
}
/** Safety/compliance checks - thresholds come from the vehicle/driver records; which categories need them comes from config (cat.fuel). */
async function eligibleVehicle(cat, o, id, t) {
  const v = await one('SELECT * FROM vehicles WHERE id=:i AND deleted_at IS NULL', { i: parseInt(id, 10) || 0 }, t); if (!v) throw E({ vehicle_id: ['Unknown vehicle.'] });
  if (v.status !== 'Available' && !(num(o.vehicle_id) === v.id)) throw conflict(`Vehicle ${v.plate} is ${v.status}, not available.`, { vehicle_id: ['Not available.'] });
  if (cat.fuel) {
    const bad = []; if (!v.fuel_approved) bad.push('not approved for fuel transport'); if (!v.tanker_capacity) bad.push('has no tanker capacity recorded');
    const lim = new Date(Date.now() + (Number(process.env.FUEL_MIN_VALIDITY_DAYS) || 0) * 864e5).toISOString().slice(0, 10); if (!v.fuel_permit_expiry || String(v.fuel_permit_expiry).slice(0, 10) < lim) bad.push('fuel permit missing or expiring too soon'); if (!v.inspection_expiry || String(v.inspection_expiry).slice(0, 10) < lim) bad.push('inspection missing or expiring too soon');
    if (v.tanker_capacity && o.unit === 'L' && o.quantity && v.tanker_capacity < num(o.quantity)) bad.push(`tanker capacity ${v.tanker_capacity} L is below the ordered ${num(o.quantity)} L (split into trips)`);
    if (bad.length && !(v.tanker_capacity && bad.length === 1 && /capacity/.test(bad[0]) && o.allowSplit)) throw conflict(`Vehicle ${v.plate} cannot be assigned: ${bad.join('; ')}.`, { vehicle_id: bad });
  }
  return v;
}
async function eligibleDriver(cat, o, id, t) {
  const d = await one('SELECT * FROM drivers WHERE id=:i AND deleted_at IS NULL', { i: parseInt(id, 10) || 0 }, t); if (!d) throw E({ driver_id: ['Unknown driver.'] });
  if (d.status !== 'Available' && !(num(o.driver_id) === d.id)) throw conflict(`Driver ${d.name} is ${d.status}, not available.`, { driver_id: ['Not available.'] });
  if (cat.fuel && !d.fuel_authorized) throw conflict(`Driver ${d.name} is not authorised for fuel transport.`, { driver_id: ['Not fuel-authorised.'] });
  return d;
}
async function transportGate(o, cat, to, p) {
  const g = cat.gates[to]; if (!g) return {}; const upd = {};
  const trips = await q('SELECT status FROM transport_trips WHERE order_id=:i', { i: o.id });
  switch (g) {
    case 'quantity': if (!(num(o.quantity) > 0)) throw conflict('Confirm the fuel quantity first.'); break;
    case 'amount': if (!(num(o.amount) > 0)) throw conflict('Set the transportation charges / quotation amount first.'); break;
    case 'vehicle': { const v = await eligibleVehicle(cat, { ...o, allowSplit: cat.partial || cat.fuel }, p.vehicle_id || o.vehicle_id); upd.vehicle_id = v.id; break; }
    case 'driver': { const d = await eligibleDriver(cat, o, p.driver_id || o.driver_id); upd.driver_id = d.id; break; }
    case 'loaded': if (!trips.length) throw conflict('Record the loading first (create a trip).'); break;
    case 'trip_dispatched': if (!trips.some((x) => ['Dispatched', 'In Transit', 'Delivered'].includes(x.status))) throw conflict('Dispatch a loaded trip first.'); break;
    case 'any_delivery': if (!(num(o.delivered_qty) > 0)) throw conflict('No delivery has been recorded yet.'); break;
    case 'full_delivery': if (o.quantity != null && num(o.delivered_qty) < num(o.quantity)) throw conflict(`Delivery incomplete: ${num(o.quantity) - num(o.delivered_qty)} ${o.unit} still to deliver.`); break;
    case 'some_payment': if (!(num(o.paid_amount) > 0)) throw conflict('Record the payment first.'); break;
    case 'paid_full': if (o.pay_status !== 'Paid') throw conflict(`Payment is ${o.pay_status}; the outstanding balance is ${num(o.amount) - num(o.paid_amount)} ${o.currency}.`); break;
    case 'receipt': if (!(await one('SELECT id FROM cash_receipts WHERE order_id=:i', { i: o.id }))) throw conflict('No payment receipt exists for this order.'); break;
    case 'trade_linked': if (!o.trade_order_id) throw conflict('No linked import/export order.'); break;
    case 'trade_dispatched': case 'trade_delivered': { const t = await one('SELECT direction, stage FROM trade_orders WHERE id=:i', { i: o.trade_order_id }); const st = stagesOf(t.direction); const need = g === 'trade_dispatched' ? 'Shipment Dispatched' : 'Delivered'; if (st.indexOf(t.stage) < st.indexOf(need)) throw conflict(`The linked international order (stage "${t.stage}") has not reached "${need}".`); break; }
    default: break;
  }
  return upd;
}
async function advanceTransport(o, to, p = {}, user = null) {
  const cat = C.TRANSPORT_CATEGORIES[o.category]; const st = cat.stages; const cur = st.indexOf(o.stage); const nxt = st.indexOf(to);
  if (nxt < 0) throw E({ stage: [`Unknown stage. Valid stages: ${st.join(', ')}.`] }); if (cur < 0) throw conflict(`Order is ${o.stage} and cannot change stage.`);
  if (nxt !== cur + 1) throw conflict(`Cannot move from "${o.stage}" to "${to}". Next stage is "${st[cur + 1] || 'none'}".`);
  const upd = await transportGate(o, cat, to, p); const set = { stage: to, ...upd };
  await run(`UPDATE transport_orders SET ${Object.keys(set).map((k) => `${k}=:${k}`).join(', ')}, updated_at=:t WHERE id=:id`, { ...set, t: new Date(), id: o.id });
  await history('TransportOrder', o.id, o.stage, to, p.note || null, user && user.id); await notify(o.customer_id, 'shipment', 'Transport order update', `${o.ref}: ${to}`, { order: o.ref });
  return transportView(await one('SELECT * FROM transport_orders WHERE id=:i', { i: o.id }));
}
async function rejectTransport(o, reason, user) {
  const cat = C.TRANSPORT_CATEGORIES[o.category]; if (cat.stages.indexOf(o.stage) > 1) throw conflict(`An order at "${o.stage}" cannot be rejected.`); if (!str(reason)) throw E({ reason: ['A reason is required.'] });
  await run("UPDATE transport_orders SET stage='Rejected', rejected_reason=:r, updated_at=:t WHERE id=:i", { r: str(reason).slice(0, 255), t: new Date(), i: o.id });
  await history('TransportOrder', o.id, o.stage, 'Rejected', reason, user && user.id); await notify(o.customer_id, 'booking', 'Order rejected', `${o.ref}: ${reason}`, { order: o.ref });
  return transportView(await one('SELECT * FROM transport_orders WHERE id=:i', { i: o.id }));
}
async function createTrip(o, b, user) {
  const cat = C.TRANSPORT_CATEGORIES[o.category]; if (cat.stages.indexOf(o.stage) < 1 || o.stage === 'Rejected' || /Completed|Payment/.test(o.stage)) throw conflict(`Trips cannot be created while the order is "${o.stage}".`);
  const ql = num(b.qty_loaded); if (!(ql > 0)) throw E({ qty_loaded: ['Loaded quantity must be positive.'] });
  const loaded = num((await one("SELECT COALESCE(SUM(CASE WHEN status='Delivered' THEN qty_delivered ELSE qty_loaded END),0) s FROM transport_trips WHERE order_id=:i AND status<>'Cancelled'", { i: o.id })).s);
  if (o.quantity != null && loaded + ql > num(o.quantity) + 1e-9) throw conflict(`Total loaded would exceed the ordered quantity (${num(o.quantity)} ${o.unit}); ${num(o.quantity) - loaded} remaining.`, { qty_loaded: ['Exceeds ordered quantity.'] });
  const v = await eligibleVehicle(cat, { ...o, quantity: ql, allowSplit: false }, b.vehicle_id || o.vehicle_id); const d = await eligibleDriver(cat, o, b.driver_id || o.driver_id);
  await sequelize.transaction(async (t) => {
    await run("INSERT INTO transport_trips (order_id, vehicle_id, driver_id, qty_loaded, qty_delivered, status, loaded_at, note, created_at, updated_at) VALUES (:o,:v,:d,:q,0,'Loaded',:t,:n,:t,:t)", { o: o.id, v: v.id, d: d.id, q: ql, t: new Date(), n: str(b.note).slice(0, 255) || null }, t);
    await run("UPDATE vehicles SET status='On Trip' WHERE id=:i", { i: v.id }, t); await run("UPDATE drivers SET status='On Trip' WHERE id=:i", { i: d.id }, t);
    const tr = await one('SELECT id FROM transport_trips WHERE order_id=:o ORDER BY id DESC LIMIT 1', { o: o.id }, t); await require('./BusinessLinks').link(o, tr.id, v.id, d.id, t);
    await run('UPDATE transport_orders SET vehicle_id=COALESCE(vehicle_id,:v), driver_id=COALESCE(driver_id,:d), updated_at=:t WHERE id=:i', { v: v.id, d: d.id, t: new Date(), i: o.id }, t);
  });
  await history('TransportOrder', o.id, o.stage, o.stage, `Trip loaded: ${ql} ${o.unit || ''} (${v.plate})`, user && user.id);
  return transportView(await one('SELECT * FROM transport_orders WHERE id=:i', { i: o.id }));
}
const TRIP_FLOW = ['Loaded', 'Dispatched', 'In Transit', 'Delivered'];
async function tripStatus(o, tripId, b, user) {
  const trip = await one('SELECT * FROM transport_trips WHERE id=:i AND order_id=:o', { i: parseInt(tripId, 10) || 0, o: o.id }); if (!trip) throw new ApiError(404, 'Trip not found.');
  const to = str(b.status); const a = TRIP_FLOW.indexOf(trip.status); const z = TRIP_FLOW.indexOf(to);
  if (z < 0) throw E({ status: [`status must be one of: ${TRIP_FLOW.slice(1).join(', ')}.`] }); if (z <= a || (to === 'Delivered' && trip.status === 'Loaded')) throw conflict(`A trip cannot move from ${trip.status} to ${to}.`);
  if (to === 'Delivered') {
    const qd = num(b.qty_delivered); if (!(qd > 0) || qd > num(trip.qty_loaded) + 1e-9) throw E({ qty_delivered: [`Delivered quantity must be between 0 and the loaded ${num(trip.qty_loaded)}.`] });
    await sequelize.transaction(async (t) => {
      await run("UPDATE transport_trips SET status='Delivered', qty_delivered=:q, delivered_at=:d, receipt_ref=:r, updated_at=:d WHERE id=:i", { q: qd, d: new Date(), r: str(b.receipt_ref) || null, i: trip.id }, t);
      await run('UPDATE transport_orders SET delivered_qty = delivered_qty + :q, updated_at=:d WHERE id=:i', { q: qd, d: new Date(), i: o.id }, t);
      await require('./BusinessLinks').sync(trip, 'Delivered', t);
      await run("UPDATE vehicles SET status='Available' WHERE id=:i AND status='On Trip'", { i: trip.vehicle_id }, t); await run("UPDATE drivers SET status='Available' WHERE id=:i AND status='On Trip'", { i: trip.driver_id }, t);
    });
    await history('TransportOrder', o.id, o.stage, o.stage, `Delivered ${qd} ${o.unit || ''}${num(o.quantity) && num(o.delivered_qty) + qd < num(o.quantity) ? ' (partial)' : ''}`, user && user.id);
    await notify(o.customer_id, 'shipment', 'Delivery recorded', `${o.ref}: ${qd} ${o.unit || ''} delivered`, { order: o.ref });
  } else { await sequelize.transaction(async (t) => { await run('UPDATE transport_trips SET status=:s, dispatched_at=COALESCE(dispatched_at,:t), updated_at=:t WHERE id=:i', { s: to, t: new Date(), i: trip.id }, t); await require('./BusinessLinks').sync(trip, to, t); }); await history('TransportOrder', o.id, o.stage, o.stage, `Trip ${to}`, user && user.id); }
  return transportView(await one('SELECT * FROM transport_orders WHERE id=:i', { i: o.id }));
}

// ═════════════════════════ CHARGES / PAYMENTS / RECEIPTS ═════════════════════════
async function setCharges(o, b, user) {
  const amt = Number(b.amount); if (!(amt > 0)) throw E({ amount: ['Amount must be positive.'] }); if (amt < num(o.paid_amount)) throw conflict('Charges cannot be set below the amount already paid.');
  await require('./BusinessAccounts').assertCredit(o, amt);
  const cur = (str(b.currency) || o.currency || 'XAF').toUpperCase(); if (!/^[A-Z]{3}$/.test(cur)) throw E({ currency: ['Invalid currency.'] });
  const status = amt - num(o.paid_amount) <= 0 ? 'Paid' : num(o.paid_amount) > 0 ? 'Partial' : 'Unpaid';
  await sequelize.transaction(async (t) => {
    let inv = o.invoice_id; if (!inv) { await run('INSERT INTO invoices (number, customer_id, issued_on, due_on, amount, paid, created_at, updated_at) VALUES (:n,:c,:d,:du,:a,0,:t,:t)', { n: await ref('INV', 'invoices'), c: o.customer_id, d: today(), du: new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10), a: amt, t: new Date() }, t); inv = (await one('SELECT id FROM invoices WHERE customer_id=:c ORDER BY id DESC LIMIT 1', { c: o.customer_id }, t)).id; }
    else await run('UPDATE invoices SET amount=:a, updated_at=:t WHERE id=:i', { a: amt, t: new Date(), i: inv }, t);
    await run('UPDATE transport_orders SET amount=:a, currency=:c, invoice_id=:i, pay_status=:s, updated_at=:t WHERE id=:o', { a: amt, c: cur, i: inv, s: status, t: new Date(), o: o.id }, t);
  });
  await history('TransportOrder', o.id, o.stage, o.stage, `Charges set: ${amt} ${cur}`, user && user.id); await notify(o.customer_id, 'quote', 'Transportation charges', `${o.ref}: ${amt} ${cur}`, { order: o.ref });
  return transportView(await one('SELECT * FROM transport_orders WHERE id=:i', { i: o.id }));
}
const METHODS_PAY = ['cash', 'mobile_money', 'bank_transfer', 'card'];
async function recordPayment(o, b, user) {
  if (!user) throw new ApiError(403, 'Only authorised staff can record payments.', {}, 'FORBIDDEN');
  if (!o.invoice_id || !(num(o.amount) > 0)) throw conflict('Set the transportation charges before recording a payment.');
  const amt = Number(b.amount); const method = str(b.method) || 'cash'; const errs = {};
  if (!(amt > 0)) errs.amount = ['Amount must be positive.']; if (!METHODS_PAY.includes(method)) errs.method = [`method must be one of: ${METHODS_PAY.join(', ')}.`]; if (Object.keys(errs).length) throw E(errs);
  const bal = num(o.amount) - num(o.paid_amount); if (amt > bal + 1e-9) throw conflict(`Payment exceeds the outstanding balance (${bal} ${o.currency}).`, { amount: ['Exceeds balance.'] });
  const idem = str(b.idempotency_key) || null; if (idem && (await one('SELECT receipt_no FROM cash_receipts WHERE idem_key=:k', { k: idem }))) throw conflict('Duplicate transaction: this payment was already recorded.');
  const rno = await ref('RC', 'cash_receipts'); const pno = await ref('PAY', 'payments'); const t0 = new Date();
  await sequelize.transaction(async (t) => {
    await run("INSERT INTO payments (number, invoice_id, customer_id, method, amount, fee, paid_on, status, created_at, updated_at) VALUES (:n,:i,:c,:m,:a,0,:d,'Success',:t,:t)", { n: pno, i: o.invoice_id, c: o.customer_id, m: method, a: amt, d: today(), t: t0 }, t);
    const pay = await one('SELECT id FROM payments WHERE number=:n', { n: pno }, t);
    await run('INSERT INTO cash_receipts (receipt_no, order_id, payment_id, amount, method, idem_key, received_by, received_at, note, created_at, updated_at) VALUES (:r,:o,:p,:a,:m,:k,:u,:t,:n,:t,:t)', { r: rno, o: o.id, p: pay.id, a: amt, m: method, k: idem, u: user.id, t: t0, n: str(b.note).slice(0, 255) || null }, t);
    await run('UPDATE invoices SET paid = paid + :a, updated_at=:t WHERE id=:i', { a: amt, t: t0, i: o.invoice_id }, t);
    const paid = num(o.paid_amount) + amt; await run('UPDATE transport_orders SET paid_amount=:p, pay_status=:s, updated_at=:t WHERE id=:i', { p: paid, s: paid + 1e-9 >= num(o.amount) ? 'Paid' : 'Partial', t: t0, i: o.id }, t);
    await history('TransportOrder', o.id, o.stage, o.stage, `Payment ${rno}: ${amt} ${o.currency} (${method}) received by user ${user.id}`, user.id, t);
  });
  await notify(o.customer_id, 'payment', 'Payment received', `${o.ref}: ${amt} ${o.currency} - receipt ${rno}`, { order: o.ref, receipt: rno });
  return receiptOf(await one('SELECT * FROM transport_orders WHERE id=:i', { i: o.id }), rno);
}
async function receiptOf(o, rno) {
  const r = await one('SELECT r.*, u.name AS received_by_name FROM cash_receipts r LEFT JOIN users u ON u.id=r.received_by WHERE r.receipt_no=:n AND r.order_id=:o', { n: rno, o: o.id }); if (!r) throw new ApiError(404, 'Receipt not found.');
  const cust = await one('SELECT name FROM customers WHERE id=:i', { i: o.customer_id });
  return { receipt_no: r.receipt_no, order_ref: o.ref, customer: o.walk_in_name || (cust && cust.name), amount: num(r.amount), method: r.method, currency: o.currency, received_at: r.received_at, received_by: r.received_by_name, total_charges: num(o.amount), total_paid: num(o.paid_amount), remaining: num(o.amount) - num(o.paid_amount), payment_status: o.pay_status };
}

// ═════════════════════════ DASHBOARDS ═════════════════════════
function range(f, col = 'created_at') { const w = []; const r = {}; if (f.from) { w.push(`${col} >= :from`); r.from = f.from; } if (f.to) { w.push(`${col} <= :to`); r.to = `${f.to} 23:59:59`; } if (f.customer_id) { w.push('customer_id=:cu'); r.cu = parseInt(f.customer_id, 10); } return { w, r }; }
async function tradeDashboard(f = {}) {
  const { w, r } = range(f); if (f.direction) { w.push('direction=:dir'); r.dir = f.direction; } if (f.category) { w.push('category=:cat'); r.cat = f.category; } if (f.method) { w.push('transport_method=:m'); r.m = f.method; } if (f.stage) { w.push('stage=:st'); r.st = f.stage; }
  const where = ['deleted_at IS NULL', ...w].join(' AND '); const c = async (extra = '') => num((await one(`SELECT COUNT(*) n FROM trade_orders WHERE ${where} ${extra}`, r)).n);
  const rev = await one(`SELECT COALESCE(SUM(k.amount),0) s FROM bookings k JOIN trade_orders o ON o.booking_id=k.id WHERE ${where.replace(/\b(deleted_at|created_at|customer_id|direction|category|transport_method|stage)\b/g, 'o.$1')} AND k.status IN ('Approved','Confirmed')`, r);
  const customsPending = num((await one(`SELECT COUNT(*) n FROM customs_declarations d JOIN trade_orders o ON o.booking_id=d.booking_id WHERE d.deleted_at IS NULL AND d.status<>'Cleared' AND d.status<>'Rejected' AND o.deleted_at IS NULL${f.direction ? ' AND o.direction=:dir' : ''}`, r)).n);
  return { total_import: await c("AND direction='import'"), total_export: await c("AND direction='export'"), pending: await c("AND stage NOT IN ('Rejected','Completed','Delivered') AND stage IN ('Import Order Created','Import Request Submitted','Export Order Created','Export Request Submitted','Document Verification')"), approved: await c("AND stage NOT IN ('Rejected','Import Order Created','Import Request Submitted','Export Order Created','Export Request Submitted','Document Verification')"),
    in_transit: await c("AND stage IN ('International Transit','Shipment Dispatched','Destination Port Arrival','Destination Arrival')"), customs_pending: customsPending, delivered: await c("AND stage IN ('Delivered','Completed')"), freight_revenue: num(rev.s) };
}
async function businessDashboard(f = {}) {
  const { w, r } = range(f); if (f.category) { w.push('category=:cat'); r.cat = f.category; } if (f.stage) { w.push('stage=:st'); r.st = f.stage; }
  const where = ['deleted_at IS NULL', ...w].join(' AND '); const c = async (extra = '') => num((await one(`SELECT COUNT(*) n FROM transport_orders WHERE ${where} ${extra}`, r)).n);
  const out = await one(`SELECT COALESCE(SUM(amount-paid_amount),0) s FROM transport_orders WHERE ${where} AND amount>0`, r);
  const cust = num((await one('SELECT COUNT(*) n FROM business_profiles WHERE deleted_at IS NULL')).n);
  return { business_customers: cust, total_orders: await c(), regional_fuel: await c("AND category='fuel_regional'"), city_fuel: await c("AND category='fuel_city'"), commodity: await c("AND category IN ('commodity_regional','commodity_international')"), construction: await c("AND category='construction'"),
    completed_deliveries: await c("AND stage='Completed'"), pending_deliveries: await c("AND stage NOT IN ('Completed','Rejected') AND delivered_qty < COALESCE(quantity, 1e18)"), cash_transactions: await c("AND category='cash'"), outstanding_payments: num(out.s) };
}

module.exports = { docsFor, ensureReceipt, C, q, one, run, str, num, today, E, conflict, parse, notify, history, timeline, stagesOf,
  createTrade, tradeView, advanceTrade, rejectTrade, allocateContainer, setFreight, createCustoms,
  saveProfile, profileOf, createTransport, transportView, advanceTransport, rejectTransport, createTrip, tripStatus, setCharges, recordPayment, receiptOf, tradeDashboard, businessDashboard };

// ── updates (before approval only)
async function updateTrade(o, b) {
  const st = stagesOf(o.direction); if (st.indexOf(o.stage) < 0 || st.indexOf(o.stage) > 2) throw conflict(`An order at "${o.stage}" can no longer be edited.`);
  const cur = { category: o.category, transport_method: o.transport_method, origin_country: o.origin_country, destination_country: o.destination_country, port_loading: o.port_loading, port_discharge: o.port_discharge, counterparty: o.counterparty, hs_code: o.hs_code, quantity: o.quantity, weight_kg: o.weight_kg, volume_cbm: o.volume_cbm, cargo_value: o.cargo_value, currency: o.currency, expected_date: o.expected_date, load_type: o.load_type, ...parse(o.details) };
  const m = { ...cur, ...b }; const v = validateTrade(o.direction, m);
  await run('UPDATE trade_orders SET category=:cat, transport_method=:m, origin_country=:oc, destination_country=:dc, port_loading=:pl, port_discharge=:pd, counterparty=:cp, hs_code=:hs, quantity=:q, weight_kg=:w, volume_cbm=:v, cargo_value=:cv, currency=:cu, expected_date=:ed, load_type=:lt, details=:d, updated_at=:t WHERE id=:i',
    { cat: str(m.category), m: v.method, oc: str(m.origin_country), dc: str(m.destination_country), pl: str(m.port_loading) || null, pd: str(m.port_discharge) || null, cp: str(m.counterparty).slice(0, 120), hs: v.hs || null, q: Number(m.quantity), w: Number(m.weight_kg), v: m.volume_cbm ? Number(m.volume_cbm) : null, cv: Number(m.cargo_value), cu: str(m.currency).toUpperCase(), ed: v.ed, lt: str(m.load_type).toUpperCase() || null, d: JSON.stringify(v.d), t: new Date(), i: o.id });
  await history('TradeOrder', o.id, o.stage, o.stage, 'Order details updated', null);
  return tradeView(await one('SELECT * FROM trade_orders WHERE id=:i', { i: o.id }));
}
async function updateTransport(o, b) {
  const cat = C.TRANSPORT_CATEGORIES[o.category]; if (cat.stages.indexOf(o.stage) < 0 || cat.stages.indexOf(o.stage) > 1) throw conflict(`An order at "${o.stage}" can no longer be edited.`);
  const errs = {}; const d = parse(o.details); for (const f of cat.fields) if (b[f.n] !== undefined) { const v = str(b[f.n]); if (f.req && !v) errs[f.n] = [`${f.l} is required.`]; else if (f.opts && v && !f.opts.includes(v)) errs[f.n] = [`${f.l} must be one of: ${f.opts.join(', ')}.`]; else d[f.n] = v; }
  const sd = b.scheduled_date === undefined ? o.scheduled_date : str(b.scheduled_date); if (!okDate(String(sd).slice(0, 10)) || String(sd).slice(0, 10) < today()) errs.scheduled_date = ['A valid future scheduled_date is required.'];
  const qty = b.quantity === undefined ? o.quantity : b.quantity; if (cat.quantityRequired && !(Number(qty) > 0)) errs.quantity = ['The quantity must be a positive number.'];
  if (Object.keys(errs).length) throw E(errs);
  await run('UPDATE transport_orders SET pickup=:p, dropoff=:dr, scheduled_date=:sd, quantity=:q, details=:d, updated_at=:t WHERE id=:i', { p: str(b.pickup || o.pickup), dr: str(b.dropoff || o.dropoff), sd: String(sd).slice(0, 10), q: qty == null || qty === '' ? null : Number(qty), d: JSON.stringify(d), t: new Date(), i: o.id });
  return transportView(await one('SELECT * FROM transport_orders WHERE id=:i', { i: o.id }));
}
module.exports.updateTrade = updateTrade; module.exports.updateTransport = updateTransport;
