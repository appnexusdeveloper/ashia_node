'use strict';
/** Import & Export phase 2: freight bookings, customs declarations (items + versions), trade documents (metadata, versions, expiry, generated PDFs), staff order creation, linked-module extras. */
const crypto = require('node:crypto');
const PDFDocument = require('pdfkit');
const { sequelize } = require('../models');
const X = require('./OrderEngine');
const I = require('./IeOps');
const DC = require('../controllers/Api/CustomerDocumentController');

const { C, q, one, run, str, num, E, conflict, parse } = X;
const now = () => new Date();
const NF = (m) => X.E({}, m, 404);
const id0 = (v) => parseInt(v, 10) || 0;
const uid = (u) => (u && u.id) || null;
const newRef = (p) => `${p}-${Date.now().toString().slice(-7)}${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
const dateOk = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d));
const today = () => new Date().toISOString().slice(0, 10);
const d10 = (v) => (v ? String(v).slice(0, 10) : null);
const page = (f) => { const p = Math.max(1, parseInt(f.page, 10) || 1); const per = Math.min(100, Math.max(1, parseInt(f.per_page, 10) || 20)); return { p, per, off: (p - 1) * per }; };
const audit = (entity, id, action, detail, user) => run('INSERT INTO ie_audit_logs (entity, entity_id, action, detail, user_id, created_at, updated_at) VALUES (:e,:i,:a,:d,:u,:t,:t)', { e: entity, i: id, a: action, d: JSON.stringify(detail || {}), u: uid(user), t: now() });
const tx = (fn) => sequelize.transaction(fn);

// ───────── staff order creation (same engine/validation as the customer app: no duplicate booking/shipment logic)
async function createOrder(b, user) {
  const cust = await one('SELECT id FROM customers WHERE id=:i AND deleted_at IS NULL', { i: id0(b.customer_id) }); if (!cust) throw E({ customer_id: ['Select an existing customer (importer/exporter).'] });
  if (str(b.order_ref)) { const d = await one('SELECT id FROM trade_orders WHERE direction=:d AND order_ref=:r AND deleted_at IS NULL', { d: str(b.direction), r: str(b.order_ref) }); if (d) throw conflict(`Reference "${b.order_ref}" is already used by another ${b.direction} order.`); }
  const v = await X.createTrade(cust.id, str(b.direction), b, uid(user));
  await run('UPDATE trade_orders SET order_ref=:r, party=:p, approval_status=:a WHERE id=:i', { r: str(b.order_ref) || null, p: JSON.stringify(b.party || {}), a: b.draft ? 'Draft' : 'Submitted', i: v.id });
  await audit('order', v.id, 'created (staff)', { direction: b.direction }, user);
  if (Array.isArray(b.items) && b.items.length) await I.saveItems(v.id, { items: b.items, finance: b.finance, party: b.party }, user);
  return I.orderDetail(v.id);
}
async function customerOptions(f) { return q(`SELECT id, code, name, type FROM customers WHERE deleted_at IS NULL ${str(f.q) ? 'AND (name LIKE :q OR code LIKE :q)' : ''} ORDER BY name LIMIT 50`, { q: `%${str(f.q)}%` }); }

// ───────── freight bookings
const FB_STATUS = ['Draft', 'Requested', 'Confirmed', 'In Transit', 'Completed', 'Cancelled'];
const FB_NEXT = { Draft: ['Requested', 'Confirmed', 'Cancelled'], Requested: ['Confirmed', 'Cancelled'], Confirmed: ['In Transit', 'Cancelled'], 'In Transit': ['Completed'], Completed: [], Cancelled: [] };
const FB_COLS = ['mode', 'forwarder', 'carrier', 'shipping_line', 'vessel', 'voyage', 'port_loading', 'port_discharge', 'airline', 'flight_no', 'awb_no', 'airport_departure', 'airport_arrival', 'container_type', 'container_qty', 'rail_operator', 'rail_terminal', 'route', 'origin_country', 'destination_country', 'pickup_location', 'delivery_location', 'cargo_weight', 'cargo_volume', 'pickup_date', 'expected_arrival', 'freight_charges', 'currency', 'payment_terms', 'remarks'];
async function fbValidate(b, cur) {
  const m = { ...(cur || {}), ...b }; const e = {}; const need = (k, msg) => { if (!str(m[k])) e[k] = [msg || 'Required for this transport mode.']; };
  if (!['sea', 'air', 'road', 'rail'].includes(str(m.mode))) e.mode = ['mode must be sea, air, road or rail.'];
  else if (m.mode === 'sea') { need('port_loading'); need('port_discharge'); need('shipping_line'); if (!(num(m.container_qty) > 0)) e.container_qty = ['Container quantity is required for sea freight.']; need('container_type'); }
  else if (m.mode === 'air') { need('airport_departure'); need('airport_arrival'); need('airline'); }
  else if (m.mode === 'road') { if (!m.transporter_id) e.transporter_id = ['Transporter is required for road freight.']; }
  else if (m.mode === 'rail') { need('rail_operator'); need('rail_terminal'); }
  for (const k of ['pickup_date', 'expected_arrival']) if (str(m[k]) && !dateOk(d10(m[k]))) e[k] = ['Use YYYY-MM-DD.'];
  if (str(m.pickup_date) && str(m.expected_arrival) && d10(m.expected_arrival) < d10(m.pickup_date)) e.expected_arrival = ['Expected arrival must be after pickup date.'];
  if (m.freight_charges != null && m.freight_charges !== '' && !(num(m.freight_charges) >= 0)) e.freight_charges = ['Freight charges must be 0 or more.'];
  if (str(m.currency) && !/^[A-Za-z]{3}$/.test(str(m.currency))) e.currency = ['Use a 3-letter currency code.'];
  for (const [k, t] of [['transporter_id', 'transporters'], ['vehicle_id', 'vehicles'], ['driver_id', 'drivers'], ['marketplace_load_id', 'marketplace_loads']]) if (m[k] && !(await one(`SELECT id FROM ${t} WHERE id=:i`, { i: id0(m[k]) }))) e[k] = ['Record not found.'];
  if (Object.keys(e).length) throw E(e);
}
async function fbDetail(id) {
  const f = await one('SELECT f.*, o.ref order_ref, s.number shipment_no FROM ie_freight_bookings f LEFT JOIN trade_orders o ON o.id=f.order_id LEFT JOIN shipments s ON s.id=f.shipment_id WHERE f.id=:i', { i: id0(id) }); if (!f) throw NF('Freight booking not found.');
  let containers = f.container_nos; if (typeof containers === 'string') try { containers = JSON.parse(containers); } catch (e) { containers = []; }
  return { ...f, container_nos: containers || [], allowed_next: FB_NEXT[f.status] || [],
    documents: await q("SELECT id, doc_type, original_name, status FROM freight_documents WHERE owner_type='freight' AND owner_id=:i AND deleted_at IS NULL", { i: f.id }),
    history: await q("SELECT a.action, a.detail, a.created_at, u.name by_user FROM ie_audit_logs a LEFT JOIN users u ON u.id=a.user_id WHERE a.entity='freight' AND a.entity_id=:i ORDER BY a.id DESC", { i: f.id }) };
}
async function fbCreate(b, user) {
  let o = null; if (b.order_id) { o = await I.getOrder(b.order_id); } let sh = b.shipment_id ? await one('SELECT * FROM shipments WHERE id=:i AND deleted_at IS NULL', { i: id0(b.shipment_id) }) : null;
  if (b.shipment_id && !sh) throw E({ shipment_id: ['Shipment not found.'] }); if (!o && !sh) throw E({ order_id: ['Link an import/export order or an existing shipment.'] });
  if (o && !sh && o.booking_id) sh = await one('SELECT * FROM shipments WHERE booking_id=:b AND deleted_at IS NULL', { b: o.booking_id });
  if (!o && sh && sh.booking_id) o = await one('SELECT * FROM trade_orders WHERE booking_id=:b AND deleted_at IS NULL', { b: sh.booking_id });
  const full = { origin_country: o && o.origin_country, destination_country: o && o.destination_country, mode: o && ['sea', 'air', 'road', 'rail'].includes(o.transport_method) ? o.transport_method : undefined, currency: o && o.currency, ...b };
  await fbValidate(full);
  const open = await one("SELECT ref FROM ie_freight_bookings WHERE status NOT IN ('Cancelled','Completed') AND ((:o IS NOT NULL AND order_id=:o) OR (:s IS NOT NULL AND shipment_id=:s))", { o: o ? o.id : null, s: sh ? sh.id : null });
  if (open && !(b.allow_duplicate === true || b.allow_duplicate === 'true')) throw conflict(`An open freight booking (${open.ref}) already exists for this order/shipment. Cancel it or set allow_duplicate.`);
  const ref = newRef('FB'); const cols = FB_COLS.filter((k) => str(full[k]) !== ''); const vals = { r: ref, o: o ? o.id : null, s: sh ? sh.id : null, u: uid(user), t: now(), tr: b.transporter_id ? id0(b.transporter_id) : null, v: b.vehicle_id ? id0(b.vehicle_id) : null, d: b.driver_id ? id0(b.driver_id) : null, ml: b.marketplace_load_id ? id0(b.marketplace_load_id) : null,
    cn: JSON.stringify(Array.isArray(b.container_nos) ? b.container_nos : str(b.container_nos).split(',').map(str).filter(Boolean)) };
  for (const k of cols) vals[`x_${k}`] = full[k];
  await run(`INSERT INTO ie_freight_bookings (ref, order_id, shipment_id, transporter_id, vehicle_id, driver_id, marketplace_load_id, container_nos, status, created_by, created_at, updated_at${cols.map((k) => `, ${k}`).join('')}) VALUES (:r,:o,:s,:tr,:v,:d,:ml,:cn,'Draft',:u,:t,:t${cols.map((k) => `, :x_${k}`).join('')})`, vals);
  const f = await one('SELECT id FROM ie_freight_bookings WHERE ref=:r', { r: ref }); await audit('freight', f.id, 'created', { order: o && o.ref, shipment: sh && sh.number }, user); return fbDetail(f.id);
}
async function fbUpdate(id, b, user) {
  const f = await one('SELECT * FROM ie_freight_bookings WHERE id=:i', { i: id0(id) }); if (!f) throw NF('Freight booking not found.'); if (['Completed', 'Cancelled'].includes(f.status)) throw conflict(`Booking is ${f.status} and cannot be edited.`);
  await fbValidate(b, f); const set = {}; for (const k of FB_COLS) if (b[k] !== undefined) set[k] = str(b[k]) === '' ? null : b[k]; for (const k of ['transporter_id', 'vehicle_id', 'driver_id']) if (b[k] !== undefined) set[k] = b[k] ? id0(b[k]) : null;
  if (b.container_nos !== undefined) set.container_nos = JSON.stringify(Array.isArray(b.container_nos) ? b.container_nos : str(b.container_nos).split(',').map(str).filter(Boolean));
  if (!Object.keys(set).length) throw E({ mode: ['Nothing to update.'] });
  await run(`UPDATE ie_freight_bookings SET ${Object.keys(set).map((k) => `${k}=:${k}`).join(', ')}, updated_at=:ut WHERE id=:id`, { ...set, ut: now(), id: f.id }); await audit('freight', f.id, 'updated', { before: f, after: set }, user); return fbDetail(f.id);
}
async function fbStatus(id, b, user) {
  const f = await one('SELECT * FROM ie_freight_bookings WHERE id=:i', { i: id0(id) }); if (!f) throw NF('Freight booking not found.'); const to = str(b.status);
  if (!FB_STATUS.includes(to)) throw E({ status: [`status must be one of: ${FB_STATUS.join(', ')}.`] }); if (!(FB_NEXT[f.status] || []).includes(to)) throw conflict(`Cannot move from "${f.status}" to "${to}".`);
  if (to === 'Cancelled' && !str(b.note)) throw E({ note: ['A reason is required to cancel.'] });
  if (to === 'Confirmed') { const miss = []; if (f.mode === 'sea' && !str(f.vessel)) miss.push('vessel'); if (f.mode === 'air' && !str(f.awb_no)) miss.push('air waybill number'); if (f.mode === 'road' && (!f.vehicle_id || !f.driver_id)) miss.push('vehicle and driver'); if (f.mode === 'rail' && !str(f.route)) miss.push('rail route');
    if (miss.length) throw conflict(`Cannot confirm without: ${miss.join(', ')}.`, { status: miss }); }
  await run('UPDATE ie_freight_bookings SET status=:s, updated_at=:t WHERE id=:i', { s: to, t: now(), i: f.id }); await audit('freight', f.id, `status ${f.status} → ${to}`, { note: b.note }, user);
  if (to === 'Confirmed' && f.order_id) {
    await run('UPDATE trade_orders SET carrier=COALESCE(:c, carrier), freight_ref=:r, updated_at=:t WHERE id=:i', { c: f.shipping_line || f.airline || f.carrier || null, r: f.awb_no || f.ref, t: now(), i: f.order_id });
    const o = await one('SELECT customer_id, ref FROM trade_orders WHERE id=:i', { i: f.order_id }); await X.notify(o.customer_id, 'shipment', 'Freight booking confirmed', `${o.ref}: ${f.ref}`, { order: o.ref });
    if (f.mode === 'road' && f.shipment_id && f.vehicle_id) await run('UPDATE dispatches SET vehicle_id=:v, driver_id=:d, updated_at=:t WHERE shipment_id=:s', { v: f.vehicle_id, d: f.driver_id, t: now(), s: f.shipment_id });
  }
  return fbDetail(f.id);
}
async function fbList(f) {
  const w = ['1=1']; const r = {}; const pg = page(f); if (str(f.status)) { w.push('f.status=:s'); r.s = str(f.status); } if (str(f.mode)) { w.push('f.mode=:m'); r.m = str(f.mode); } if (str(f.q)) { w.push('(f.ref LIKE :q OR o.ref LIKE :q OR f.awb_no LIKE :q)'); r.q = `%${str(f.q)}%`; }
  const from = 'FROM ie_freight_bookings f LEFT JOIN trade_orders o ON o.id=f.order_id LEFT JOIN shipments s ON s.id=f.shipment_id'; const [{ n }] = await q(`SELECT COUNT(*) n ${from} WHERE ${w.join(' AND ')}`, r);
  return { rows: await q(`SELECT f.*, o.ref order_ref, s.number shipment_no ${from} WHERE ${w.join(' AND ')} ORDER BY f.id DESC LIMIT ${pg.per} OFFSET ${pg.off}`, r), meta: { page: pg.p, per_page: pg.per, total: num(n) }, statuses: FB_STATUS };
}

async function custOfShipOrder(f) { if (f.order_id) return (await one('SELECT customer_id c FROM trade_orders WHERE id=:i', { i: f.order_id })).c; return (await one('SELECT customer_id c FROM shipments WHERE id=:i', { i: f.shipment_id })).c; }
async function fbUpload(id, b, file, user) { const f = await one('SELECT id, order_id, shipment_id FROM ie_freight_bookings WHERE id=:i', { i: id0(id) }); if (!f) throw NF('Freight booking not found.'); const t = str(b.doc_type) || 'other'; if (!['bill_of_lading', 'air_waybill', 'booking_confirmation', 'delivery_order', 'other'].includes(t)) throw E({ doc_type: ['Unsupported freight document type.'] }); await storeDoc('freight', f.id, await custOfShipOrder(f), t, file, b); await audit('freight', f.id, 'document.uploaded', { type: t }, user); return fbDetail(f.id); }
// ───────── documents (shared storage helper)
async function storeDoc(owner, ownerId, customerId, type, file, meta = {}, extra = {}) {
  const f = DC.takeFiles({ files: file ? [file] : [] }, ['pdf', 'jpg', 'png'])[0]; if (f.size > 10 * 1024 * 1024) throw E({ file: ['Max file size is 10 MB.'] });
  const rel = DC.store(`${owner}/${ownerId}`, f);
  await run("INSERT INTO freight_documents (customer_id, owner_type, owner_id, doc_type, file_path, original_name, mime, size, status, doc_number, authority, issue_date, expiry_date, version, supersedes_id, remarks, generated, created_at, updated_at) VALUES (:cu,:ow,:o,:ty,:p,:n,:m,:s,'Submitted',:dn,:au,:id,:ed,:v,:sp,:rm,:g,:t,:t)",
    // `generated` is a native boolean column; Postgres parameter binding rejects an integer 1/0 for it
    // (unlike the plain-boolean INSERT in IeOps.js's uploadFor, which doesn't touch this column at all) —
    // this made every document upload that goes through this richer insert (all Import/Export order
    // documents) fail with a DB type error, on top of the freight_documents.owner_id FK bug fixed earlier.
    { cu: customerId, ow: owner, o: ownerId, ty: type, p: rel, n: f.name, m: f.mime, s: f.size, dn: str(meta.doc_number) || null, au: str(meta.authority) || null, id: str(meta.issue_date) || null, ed: str(meta.expiry_date) || null, v: extra.version || 1, sp: extra.supersedes || null, rm: str(meta.remarks) || null, g: !!extra.generated, t: now() });
  return (await one('SELECT id FROM freight_documents WHERE owner_type=:ow AND owner_id=:o ORDER BY id DESC', { ow: owner, o: ownerId })).id;
}
function metaCheck(m) {
  const e = {}; for (const k of ['issue_date', 'expiry_date']) if (str(m[k]) && !dateOk(str(m[k]))) e[k] = ['Use YYYY-MM-DD.']; if (str(m.issue_date) && str(m.expiry_date) && m.expiry_date < m.issue_date) e.expiry_date = ['Expiry must be after issue date.']; if (Object.keys(e).length) throw E(e);
}
const withExpiry = (d) => ({ ...d, expired: !!d.expiry_date && d10(d.expiry_date) < today(), expiring_soon: !!d.expiry_date && d10(d.expiry_date) >= today() && d10(d.expiry_date) <= new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10) });
async function tradeDoc(id) { const d = await one("SELECT f.*, o.ref order_ref, o.direction, o.customer_id oc FROM freight_documents f JOIN trade_orders o ON o.id=f.owner_id WHERE f.id=:i AND f.owner_type='trade' AND f.deleted_at IS NULL", { i: id0(id) }); if (!d) throw NF('Document not found.'); return d; }
async function uploadTradeDoc(orderId, b, file, user) {
  const o = await I.getOrder(orderId); if (['Rejected', 'Completed'].includes(o.stage)) throw conflict(`Documents cannot be added to a ${o.stage} order.`); const type = str(b.doc_type); if (!C.DOCS[type]) throw E({ doc_type: [`doc_type must be one of: ${Object.keys(C.DOCS).join(', ')}.`] }); metaCheck(b);
  const cur = await one("SELECT id, version FROM freight_documents WHERE owner_type='trade' AND owner_id=:o AND doc_type=:t AND status<>'Superseded' AND deleted_at IS NULL ORDER BY id DESC", { o: o.id, t: type });
  if (cur && !(b.replace === true || b.replace === 'true')) throw conflict('This document type already exists. Use Replace to upload a new version.');
  const id = await storeDoc('trade', o.id, o.customer_id, type, file, b, { version: cur ? num(cur.version) + 1 : 1, supersedes: cur ? cur.id : null }); if (cur) await run("UPDATE freight_documents SET status='Superseded' WHERE id=:i", { i: cur.id });
  await audit('order', o.id, 'document.uploaded', { type, version: cur ? num(cur.version) + 1 : 1 }, user); await X.notify(o.customer_id, 'shipment', 'Document uploaded', `${o.ref}: ${C.DOCS[type]}`, { order: o.ref }); return tradeDocView(id);
}
async function replaceDoc(id, b, file, user) { const d = await tradeDoc(id); if (d.status === 'Superseded') throw conflict('Only the current version can be replaced.'); return uploadTradeDoc(d.owner_id, { ...b, doc_type: d.doc_type, replace: true, doc_number: b.doc_number || d.doc_number, authority: b.authority || d.authority }, file, user); }
async function editDocMeta(id, b, user) {
  const d = await tradeDoc(id); metaCheck(b); const set = {}; for (const k of ['doc_number', 'authority', 'issue_date', 'expiry_date', 'remarks']) if (b[k] !== undefined) set[k] = str(b[k]) || null; if (!Object.keys(set).length) throw E({ doc_number: ['Nothing to update.'] });
  if (d.status === 'Approved') set.status = 'Under Review'; // changed metadata must be re-verified
  await run(`UPDATE freight_documents SET ${Object.keys(set).map((k) => `${k}=:${k}`).join(', ')}, updated_at=:ut WHERE id=:id`, { ...set, ut: now(), id: d.id }); await audit('order', d.owner_id, 'document.metadata', { id: d.id, set }, user); return tradeDocView(d.id);
}
async function verifyTradeDoc(id, b, user) {
  const d = await tradeDoc(id); const st = str(b.status); if (!['Approved', 'Rejected', 'Additional Information Required'].includes(st)) throw E({ status: ['status must be Approved, Rejected or Additional Information Required (request correction).'] });
  if (d.status === 'Superseded') throw conflict('This version was replaced.'); if (st === 'Approved' && d.expiry_date && d10(d.expiry_date) < today()) throw conflict('An expired document cannot be verified. Replace it with a valid one.');
  if (st !== 'Approved' && !str(b.note)) throw E({ note: ['A note is required when rejecting or requesting correction.'] });
  await run('UPDATE freight_documents SET status=:s, reviewer_note=:n, reviewed_by=:u, reviewed_at=:t WHERE id=:i', { s: st, n: str(b.note) || null, u: uid(user), t: now(), i: d.id }); await audit('order', d.owner_id, `document.${st}`, { id: d.id, type: d.doc_type }, user);
  if (st !== 'Approved') await X.notify(d.oc, 'shipment', st === 'Rejected' ? 'Document rejected' : 'Document correction required', `${d.order_ref}: ${C.DOCS[d.doc_type] || d.doc_type} - ${str(b.note)}`, { order: d.order_ref }); return tradeDocView(d.id);
}
async function tradeDocView(id) { const d = withExpiry(await tradeDoc(id)); const hist = await q("SELECT id, version, status, original_name, doc_number, created_at, reviewer_note FROM freight_documents WHERE owner_type='trade' AND owner_id=:o AND doc_type=:t AND deleted_at IS NULL ORDER BY version DESC, id DESC", { o: d.owner_id, t: d.doc_type }); return { ...d, history: hist, label: C.DOCS[d.doc_type] || d.doc_type }; }
async function listTradeDocs(direction, f) {
  const w = ["f.owner_type='trade'", 'f.deleted_at IS NULL', 'o.direction=:d', "f.status<>'Superseded'"]; const r = { d: direction }; const pg = page(f);
  if (str(f.status)) { w.push('f.status=:s'); r.s = str(f.status); } if (str(f.q)) { w.push('(o.ref LIKE :q OR f.doc_number LIKE :q)'); r.q = `%${str(f.q)}%`; } if (str(f.expiry) === 'expired') { w.push('f.expiry_date < :td'); r.td = today(); }
  const from = 'FROM freight_documents f JOIN trade_orders o ON o.id=f.owner_id JOIN customers c ON c.id=o.customer_id'; const [{ n }] = await q(`SELECT COUNT(*) n ${from} WHERE ${w.join(' AND ')}`, r);
  const rows = (await q(`SELECT f.*, o.ref order_ref, o.direction, o.destination_country, o.origin_country, c.name customer ${from} WHERE ${w.join(' AND ')} ORDER BY f.id DESC LIMIT ${pg.per} OFFSET ${pg.off}`, r)).map((x) => ({ ...withExpiry(x), label: C.DOCS[x.doc_type] || x.doc_type }));
  return { rows, meta: { page: pg.p, per_page: pg.per, total: num(n) }, doc_types: C.DOCS, statuses: [...C.DOC_STATUS, 'Superseded'] };
}
async function tradeDocFile(id) { const d = await tradeDoc(id); return { path: DC.resolveFile(d.file_path), name: d.original_name }; }
/** Generate a document from the real order + goods. Numbers derive from the order reference; no certification/official numbers are invented. */
async function generateDoc(orderId, b, user) {
  const o = await I.getOrder(orderId); const type = str(b.doc_type); const allowed = { commercial_invoice: 'Commercial Invoice', packing_list: 'Packing List', purchase_order: 'Purchase Order' }; if (!allowed[type]) throw E({ doc_type: [`Generated documents: ${Object.keys(allowed).join(', ')}.`] });
  if (type === 'purchase_order' && o.direction !== 'import') throw conflict('Purchase orders are generated for import orders only.'); if (type === 'commercial_invoice' && o.direction !== 'export') throw conflict('Commercial invoices are generated for export orders (imports use the supplier invoice).');
  const items = await q('SELECT * FROM ie_order_items WHERE order_id=:o ORDER BY id', { o: o.id }); if (!items.length) throw conflict('Add goods to the order first.');
  const cust = await one('SELECT name FROM customers WHERE id=:i', { i: o.customer_id }); const party = parse(o.party); const fin = parse(o.finance); const no = `${{ commercial_invoice: 'CI', packing_list: 'PL', purchase_order: 'PO' }[type]}-${o.ref}`;
  const buf = await new Promise((res, rej) => {
    const doc = new PDFDocument({ margin: 40 }); const ch = []; doc.on('data', (c) => ch.push(c)); doc.on('end', () => res(Buffer.concat(ch))); doc.on('error', rej);
    doc.fontSize(18).text(allowed[type].toUpperCase(), { align: 'right' }).fontSize(10).text(`No: ${no}${o.order_ref ? `   Ref: ${o.order_ref}` : ''}`, { align: 'right' }).text(`Date: ${today()}`, { align: 'right' }).moveDown();
    doc.fontSize(11).text(o.direction === 'export' ? 'Exporter' : 'Importer', { underline: true }).fontSize(10).text(`${cust ? cust.name : ''}`).text(`${o.origin_country} → ${o.destination_country}`).text(`${o.counterparty || ''}`).moveDown();
    if (party && Object.keys(party).length) doc.text(Object.entries(party).map(([k, v]) => `${k}: ${v}`).join('  |  ')).moveDown();
    doc.fontSize(10).text(`Incoterms/Terms: ${party.incoterms || '-'}   Transport: ${o.transport_method}   Port: ${o.port_loading || '-'} → ${o.port_discharge || '-'}`).moveDown();
    doc.font('Helvetica-Bold').text('Description / HS / Origin / Qty / Unit price / Total'); doc.font('Helvetica');
    for (const i of items) doc.text(`${i.name} (${i.sku || '-'}) | HS ${i.hs_code} | ${i.origin_country || '-'} | ${i.quantity} ${i.unit || ''} | ${type === 'packing_list' ? `${i.packages || '-'} pkgs, gross ${i.gross_weight || '-'} kg, net ${i.net_weight || '-'} kg` : `${i.unit_price} | ${i.total_value}`}`);
    if (type !== 'packing_list') doc.moveDown().text(`Goods value: ${fin.goods_value || 0} ${o.currency || ''}   Freight: ${fin.freight || 0}   Insurance: ${fin.insurance || 0}   Total: ${fin.total || 0} ${o.currency || ''}`);
    doc.moveDown().fontSize(8).text('Generated from order data by the ASHIA portal. This document is not a customs or regulatory certification.'); doc.end();
  });
  const cur = await one("SELECT id, version FROM freight_documents WHERE owner_type='trade' AND owner_id=:o AND doc_type=:t AND status<>'Superseded' AND deleted_at IS NULL ORDER BY id DESC", { o: o.id, t: type });
  const id = await storeDoc('trade', o.id, o.customer_id, type, { fieldname: 'file', originalname: `${no}.pdf`, buffer: buf, size: buf.length }, { doc_number: no, authority: 'ASHIA Logistics (generated)' }, { version: cur ? num(cur.version) + 1 : 1, supersedes: cur ? cur.id : null, generated: true });
  if (cur) await run("UPDATE freight_documents SET status='Superseded' WHERE id=:i", { i: cur.id }); await audit('order', o.id, 'document.generated', { type, no }, user); return tradeDocView(id);
}

// ───────── customs declarations (items + versions; locked after submission)
const DECL_EDITABLE = ['Requested', 'Draft'];
function declItems(items) {
  if (!Array.isArray(items) || !items.length) throw E({ items: ['At least one goods item is required.'] }); const errs = {};
  const out = items.map((i, k) => { const e = []; if (!I.hsOk(i.hs_code)) e.push('HS code must be 6-10 digits.'); if (!str(i.description)) e.push('Description is required.'); if (!(num(i.quantity) > 0)) e.push('Quantity must be > 0.'); if (!(num(i.declared_value) > 0)) e.push('Declared value must be > 0.'); if (num(i.duty) < 0 || num(i.tax) < 0) e.push('Duty/tax cannot be negative.'); if (e.length) errs[`items.${k}`] = e; return i; });
  if (Object.keys(errs).length) throw E(errs); return out;
}
async function declDetail(id) {
  const d = await one('SELECT d.*, o.ref order_ref, o.direction FROM customs_declarations d LEFT JOIN trade_orders o ON o.booking_id=d.booking_id AND o.deleted_at IS NULL WHERE d.id=:i AND d.deleted_at IS NULL', { i: id0(id) }); if (!d) throw NF('Declaration not found.');
  const v = num(d.version) || 1; const cl = await one('SELECT id, ref, status FROM ie_clearances WHERE declaration_id=:i', { i: d.id });
  return { ...d, locked: !DECL_EDITABLE.includes(d.status), items: await q('SELECT * FROM ie_declaration_items WHERE declaration_id=:i AND version=:v ORDER BY id', { i: d.id, v }), versions: await q('SELECT id, version, created_at, user_id FROM ie_declaration_versions WHERE declaration_id=:i ORDER BY version DESC', { i: d.id }), clearance: cl || null,
    history: await q("SELECT a.action, a.detail, a.created_at, u.name by_user FROM ie_audit_logs a LEFT JOIN users u ON u.id=a.user_id WHERE a.entity='declaration' AND a.entity_id=:i ORDER BY a.id DESC", { i: d.id }) };
}
async function saveDeclItems(d, b, user, t) {
  const items = declItems(b.items); const v = (num(d.version) || 0) + 1; const total = items.reduce((s, i) => s + num(i.declared_value), 0);
  for (const i of items) await run('INSERT INTO ie_declaration_items (declaration_id, version, hs_code, description, origin_country, quantity, declared_value, duty, tax, created_at, updated_at) VALUES (:d,:v,:h,:de,:oc,:q,:dv,:du,:ta,:t,:t)', { d: d.id, v, h: String(i.hs_code).replace(/\D/g, ''), de: str(i.description), oc: str(i.origin_country) || null, q: num(i.quantity), dv: num(i.declared_value), du: num(i.duty), ta: num(i.tax), t: now() }, t);
  await run('INSERT INTO ie_declaration_versions (declaration_id, version, snapshot, user_id, created_at, updated_at) VALUES (:d,:v,:s,:u,:t,:t)', { d: d.id, v, s: JSON.stringify({ items, header: { customs_office: b.customs_office, broker: b.broker, valuation: b.valuation } }), u: uid(user), t: now() }, t);
  await run('UPDATE customs_declarations SET version=:v, declared_total=:tot, hs_code=:h, charges=:ch, updated_at=:t WHERE id=:d', { v, tot: total, h: String(items[0].hs_code).replace(/\D/g, '').slice(0, 12), ch: items.reduce((s, i) => s + num(i.duty) + num(i.tax), 0), t: now(), d: d.id }, t);
}
async function declCreate(b, user) {
  const kind = str(b.kind); if (!['import', 'export', 'transit'].includes(kind)) throw E({ kind: ['kind must be import, export or transit.'] });
  let o = null; let sh = null;
  if (kind === 'transit') { const t = await one('SELECT * FROM ie_transits WHERE id=:i', { i: id0(b.transit_id) }); if (!t) throw E({ transit_id: ['Transit declarations must link to an existing transit record.'] }); sh = await one('SELECT * FROM shipments WHERE id=:i', { i: t.shipment_id }); o = t.order_id ? await one('SELECT * FROM trade_orders WHERE id=:i', { i: t.order_id }) : null; }
  else { if (!b.order_id) throw E({ order_id: [`${kind === 'import' ? 'Import' : 'Export'} declarations must link to an ${kind} order.`] }); o = await I.getOrder(b.order_id); if (o.direction !== kind) throw conflict(`Declaration type "${kind}" does not match the order's trade direction (${o.direction}).`); sh = o.booking_id ? await one('SELECT * FROM shipments WHERE booking_id=:b AND deleted_at IS NULL', { b: o.booking_id }) : null; }
  if (o && await one("SELECT id FROM customs_declarations WHERE booking_id=:b AND kind=:k AND deleted_at IS NULL AND status<>'Rejected'", { b: o.booking_id, k: kind })) throw conflict(`A ${kind} customs declaration already exists for this order.`);
  const e = {}; if (!str(b.customs_office)) e.customs_office = ['Customs office is required.']; if (Object.keys(e).length) throw E(e); declItems(b.items);
  const number = newRef('CUS'); const shLink = sh && !(await one('SELECT id FROM customs_declarations WHERE shipment_id=:s AND deleted_at IS NULL', { s: sh.id })) ? sh.id : null;
  const id = await tx(async (t) => {
    await run("INSERT INTO customs_declarations (number, shipment_id, customer_id, booking_id, kind, goods, border, broker, status, submitted_on, currency, customs_office, valuation, version, created_at, updated_at) VALUES (:n,:s,:c,:b,:k,:g,:bo,:br,'Requested',:d,:cu,:co,:va,0,:t,:t)", { n: number, s: shLink, c: o ? o.customer_id : null, b: o ? o.booking_id : (sh && sh.booking_id), k: kind, g: str(b.items[0].description).slice(0, 255), bo: str(b.border) || str(b.customs_office), br: str(b.broker) || null, d: today(), cu: str(b.currency) || (o && o.currency) || null, co: str(b.customs_office), va: str(b.valuation) || null, t: now() }, t);
    const d = await one('SELECT * FROM customs_declarations WHERE number=:n', { n: number }, t); await saveDeclItems(d, b, user, t); return d.id;
  });
  await audit('declaration', id, 'created (draft v1)', { kind }, user); return declDetail(id);
}
async function declUpdate(id, b, user) {
  const d = await one('SELECT * FROM customs_declarations WHERE id=:i AND deleted_at IS NULL', { i: id0(id) }); if (!d) throw NF('Declaration not found.');
  if (str(b.broker) && !['Cleared', 'Rejected'].includes(d.status) && b.items === undefined) { await run('UPDATE customs_declarations SET broker=:b, updated_at=:t WHERE id=:i', { b: str(b.broker), t: now(), i: d.id }); await audit('declaration', d.id, 'broker assigned', { broker: b.broker }, user); return declDetail(d.id); }
  if (!DECL_EDITABLE.includes(d.status)) throw conflict(`Declaration is ${d.status}; submitted declarations cannot be edited. Record a customs query instead.`);
  await tx(async (t) => { if (b.items !== undefined) await saveDeclItems(d, { ...b, customs_office: b.customs_office || d.customs_office }, user, t); const set = {}; for (const k of ['customs_office', 'broker', 'valuation']) if (b[k] !== undefined) set[k] = str(b[k]) || null; if (Object.keys(set).length) await run(`UPDATE customs_declarations SET ${Object.keys(set).map((k) => `${k}=:${k}`).join(', ')}, updated_at=:ut WHERE id=:id`, { ...set, ut: now(), id: d.id }, t); });
  await audit('declaration', d.id, 'draft updated', {}, user); return declDetail(d.id);
}
async function declSubmit(id, user) {
  const d = await declDetail(id); if (d.locked) throw conflict(`Declaration is already ${d.status}.`); const miss = []; if (!d.items.length) miss.push('goods items'); if (!str(d.customs_office)) miss.push('customs office');
  if (d.kind !== 'transit' && d.order_id !== undefined) { const o = await one('SELECT id FROM trade_orders WHERE booking_id=:b AND deleted_at IS NULL', { b: d.booking_id }); if (o) { const items = await q('SELECT id FROM ie_order_items WHERE order_id=:o', { o: o.id }); if (!items.length) miss.push('order goods (HS codes)'); } }
  if (miss.length) throw conflict(`Cannot submit without: ${miss.join(', ')}.`, { submit: miss });
  await run("UPDATE customs_declarations SET status='Submitted', submitted_on=:d, updated_at=:t WHERE id=:i", { d: today(), t: now(), i: d.id }); await audit('declaration', d.id, 'submitted', { version: d.version }, user);
  const o = await one('SELECT customer_id, ref FROM trade_orders WHERE booking_id=:b AND deleted_at IS NULL', { b: d.booking_id }); if (o) await X.notify(o.customer_id, 'shipment', 'Customs declaration submitted', `${o.ref}: ${d.number}`, { order: o.ref }); return declDetail(d.id);
}
async function declEvent(id, b, user) {
  const d = await one('SELECT * FROM customs_declarations WHERE id=:i AND deleted_at IS NULL', { i: id0(id) }); if (!d) throw NF('Declaration not found.'); const type = str(b.type);
  if (!['query', 'inspection', 'reference'].includes(type)) throw E({ type: ['type must be query, inspection or reference.'] }); if (DECL_EDITABLE.includes(d.status)) throw conflict('Submit the declaration before recording customs activity.');
  if (type === 'reference') { if (!str(b.reference_no)) throw E({ reference_no: ['Official customs reference is required.'] }); await run('UPDATE customs_declarations SET reference_no=:r, updated_at=:t WHERE id=:i', { r: str(b.reference_no), t: now(), i: d.id }); const cl = await one('SELECT id FROM ie_clearances WHERE declaration_id=:i', { i: d.id }); if (cl) await run('UPDATE ie_clearances SET customs_ref=:r WHERE id=:c', { r: str(b.reference_no), c: cl.id }); }
  else if (!str(b.note)) throw E({ note: ['Note is required.'] });
  await audit('declaration', d.id, type, { note: b.note, reference_no: b.reference_no }, user); return declDetail(d.id);
}
async function declList(f) {
  const w = ['d.deleted_at IS NULL', 'd.kind IS NOT NULL']; const r = {}; const pg = page(f); for (const [k, c] of [['kind', 'd.kind'], ['status', 'd.status']]) if (str(f[k])) { w.push(`${c}=:${k}`); r[k] = str(f[k]); } if (str(f.q)) { w.push('(d.number LIKE :q OR d.reference_no LIKE :q OR o.ref LIKE :q)'); r.q = `%${str(f.q)}%`; }
  const from = 'FROM customs_declarations d LEFT JOIN trade_orders o ON o.booking_id=d.booking_id AND o.deleted_at IS NULL'; const [{ n }] = await q(`SELECT COUNT(*) n ${from} WHERE ${w.join(' AND ')}`, r);
  return { rows: await q(`SELECT d.id, d.number, d.reference_no, d.kind, d.status, d.customs_office, d.broker, d.version, d.declared_total, d.charges, d.currency, o.ref order_ref ${from} WHERE ${w.join(' AND ')} ORDER BY d.id DESC LIMIT ${pg.per} OFFSET ${pg.off}`, r), meta: { page: pg.p, per_page: pg.per, total: num(n) } };
}
async function declReport() {
  return { by_status: await q('SELECT kind, status, COUNT(*) n, SUM(declared_total) declared, SUM(charges) charges FROM customs_declarations WHERE deleted_at IS NULL AND kind IS NOT NULL GROUP BY kind, status ORDER BY kind, status'), generated_at: now() };
}

// ───────── linked-module extras for the shipment detail (warehouse, dispatch, payments, freight bookings)
async function shipmentExtras(shipmentId, order) {
  const sh = await one('SELECT booking_id FROM shipments WHERE id=:i', { i: shipmentId });
  return { freight_bookings: await q('SELECT id, ref, mode, status, carrier, awb_no, expected_arrival FROM ie_freight_bookings WHERE shipment_id=:s OR order_id=:o ORDER BY id DESC', { s: shipmentId, o: order ? order.id : 0 }),
    dispatch: await one('SELECT d.status, v.plate, dr.name driver FROM dispatches d LEFT JOIN vehicles v ON v.id=d.vehicle_id LEFT JOIN drivers dr ON dr.id=d.driver_id WHERE d.shipment_id=:s', { s: shipmentId }) || null,
    warehouse_receipts: await q('SELECT ref_no, stage, status, container_no FROM wms_receipts WHERE (po_ref=:p AND :p IS NOT NULL) OR (container_no=:c AND :c IS NOT NULL)', { p: order ? order.ref : null, c: order ? order.container_no : null }).catch(() => []),
    payments: await q('SELECT p.number, p.amount, p.status, p.paid_on, i.number invoice FROM payments p JOIN invoices i ON i.id=p.invoice_id WHERE i.shipment_id=:s AND p.deleted_at IS NULL', { s: shipmentId }).catch(() => []), booking_id: sh && sh.booking_id };
}
module.exports = { custOfShipOrder, fbUpload, createOrder, customerOptions, fbCreate, fbUpdate, fbStatus, fbList, fbDetail, uploadTradeDoc, replaceDoc, editDocMeta, verifyTradeDoc, tradeDocView, listTradeDocs, tradeDocFile, generateDoc, declCreate, declUpdate, declSubmit, declEvent, declList, declDetail, declReport, shipmentExtras, storeDoc, FB_STATUS };
