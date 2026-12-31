'use strict';
/** Workflow wiring for cross-border freight: auto legs/filings/consignment note on shipment creation, shipment status sync, invoices (advance/balance/extra/duty), notifications, audit, roles, private documents and data encryption. */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { sequelize } = require('../models');
const { HttpError } = require('../utils/HttpError');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const SYSTEM = { id: null, name: 'Cross-Border System', role: 'super_admin', is_active: true };

/* ---------------- notifications ---------------- */
const toCustomer = async (customerId, title, body, data = {}) => { try { if (customerId) await require('./Notifier').notify(customerId, data.type || 'shipment', title, body, data); } catch (e) { console.error('[xb] notify customer:', e.message); } };
const toPartner = async (transporterId, title, body, data = {}) => {
  if (!transporterId) return;
  try { await run("INSERT INTO partner_records (transporter_id, scope, ref_id, kind, status, ref, data, created_at, updated_at) VALUES (:t,'cross_border',:b,'notification','unread',:ref,:d,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)", { t: transporterId, b: data.booking_id || 0, ref: `xb-${data.type || 'note'}-${Date.now()}-${transporterId}`, d: JSON.stringify({ title, body, type: data.type || 'cross_border', ...data }) }); } catch (e) { /* in-app best effort */ }
  try { await require('./Push').sendToPartner(transporterId, title, body, Object.fromEntries(Object.entries({ ...data, type: data.type || 'cross_border' }).map(([k, v]) => [k, v == null ? '' : String(v)]))); } catch (e) { /* push best effort */ }
};
const toAdmins = async (title, body, bookingId) => { try { await run('INSERT INTO action_log (user_id, label, page, event, context, created_at, updated_at) VALUES (NULL, :l, :p, :e, :c, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)', { l: String(title).slice(0, 120), p: 'cross-border', e: 'admin_attention', c: `${body}${bookingId ? ` (booking ${bookingId})` : ''}`.slice(0, 190) }); } catch (e) { /* best effort */ } };
/** Send once per key (e.g. a permit expiry window). */
async function once(key, fn) { try { await run('INSERT INTO xb_notice_log (notice_key, created_at, updated_at) VALUES (:k,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { k: String(key).slice(0, 120) }); } catch (e) { return false; } await fn(); return true; }

/* ---------------- audit ---------------- */
async function audit(actor, req, { action, type, id, prev, next, desc, severity }) {
  try { await require('./Iam').audit(actor || SYSTEM, req || null, { action, module: 'cross-border', type, id, prev, next, desc, severity: severity || 'info' }); } catch (e) { console.error('[xb] audit failed:', e.message); }
}

/* ---------------- roles (SRS 7.6) ---------------- */
const PERMS = { admin: [], customs: ['customs_documentation_officer'], border: ['border_operations_coordinator'], pricing: ['pricing_procurement'], finance: ['finance_manager', 'finance_billing'] };
const ALWAYS = ['super_admin', 'operations_manager'];
const hasPerm = (user, perm) => !!user && (ALWAYS.includes(user.role) || (PERMS[perm] || []).includes(user.role));
const needPerm = (perm) => (req, res, next) => (hasPerm(req.user, perm) ? next() : res.status(403).json({ success: false, message: `Your role cannot perform ${perm} actions on cross-border freight.` }));

/* ---------------- legs, filings and the consignment note on shipment creation ---------------- */
async function afterShipmentCreated(bookingId, shipmentNumber) {
  let sh = null;
  for (let i = 0; i < 6 && !sh; i++) { [sh] = await q('SELECT id, booking_id, number FROM shipments WHERE number = :n', { n: shipmentNumber }); if (!sh) await new Promise((r) => setTimeout(r, 400)); }
  if (!sh) return null; return buildPlan(sh.id);
}
async function buildPlan(shipmentId) {
  const [sh] = await q('SELECT id, booking_id, customer_id, number FROM shipments WHERE id = :s', { s: shipmentId }); if (!sh || !sh.booking_id) return null;
  const [bk] = await q('SELECT * FROM bookings WHERE id = :b', { b: sh.booking_id }); if (!bk || !bk.corridor_id) return null;
  if ((await q('SELECT 1 FROM xb_shipment_legs WHERE shipment_id = :s LIMIT 1', { s: shipmentId })).length) return { skipped: 'legs exist' };
  const [c] = await q('SELECT * FROM xb_corridors WHERE id = :c', { c: bk.corridor_id });
  let posts = await q('SELECT p.id, p.name FROM xb_corridor_border_posts l JOIN xb_border_posts p ON p.id = l.border_post_id WHERE l.corridor_id = :c ORDER BY l.seq', { c: c.id });
  if (bk.xb_border_post_pref) { const pref = posts.find((p) => String(p.id) === String(bk.xb_border_post_pref)); if (pref) posts = [pref, ...posts.filter((p) => p !== pref)].slice(0, posts.length); }
  const [qt] = await q("SELECT * FROM xb_quotes WHERE booking_id = :b AND status = 'accepted' ORDER BY version DESC LIMIT 1", { b: bk.id }); const relay = qt && qt.pattern === 'relay';
  const Ops = require('./CrossBorderOps'); const first = posts[0], last = posts[posts.length - 1];
  await Ops.addLeg(shipmentId, { leg_type: 'origin_road', from_location: bk.origin, to_location: first ? first.name : bk.destination, border_post_id: first ? first.id : null });
  for (const p of posts) await Ops.addLeg(shipmentId, { leg_type: 'border_crossing', border_post_id: p.id, from_location: p.name, to_location: p.name });
  if (relay) await Ops.addLeg(shipmentId, { leg_type: 'relay', border_post_id: last ? last.id : null, from_location: last ? last.name : null, to_location: last ? last.name : null });
  await Ops.addLeg(shipmentId, { leg_type: 'destination_road', from_location: last ? last.name : bk.origin, to_location: bk.destination, border_post_id: last ? last.id : null });
  // payout default: end-to-end -> the accepted provider quote goes to the origin leg when it is in a single currency (admin can change it)
  if (qt && qt.transporter_id) {
    const items = await q("SELECT amount, currency FROM xb_quote_items WHERE quote_id = :q AND side = 'provider' AND pass_through = :f", { q: qt.id, f: false }); const cur = [...new Set(items.map((i) => i.currency))];
    const legs = await Ops.legs(shipmentId); const mine = relay ? legs.filter((l) => l.leg_type !== 'destination_road') : legs;
    let total = 0n; for (const i of items) { const [a, f = ''] = String(i.amount).split('.'); total += BigInt(a + f.slice(0, 2).padEnd(2, '0')); }
    for (const l of mine) await run('UPDATE xb_shipment_legs SET transporter_id = :t, updated_at = CURRENT_TIMESTAMP WHERE id = :i', { t: qt.transporter_id, i: l.id });
    if (cur.length === 1 && !relay) { const s = total.toString().padStart(3, '0'); await run('UPDATE xb_shipment_legs SET payout_amount = :a, payout_currency = :c WHERE id = :i', { a: s.slice(0, -2) + '.' + s.slice(-2), c: cur[0], i: legs[0].id }); }
  }
  const party = bk.customs_responsibility || 'broker';
  await require('./CrossBorderOps').saveFiling(shipmentId, { type: 'export', responsible_party: party, border_post_id: first ? first.id : null });
  for (const country of String(c.transit_countries || '').split(',').map((x) => x.trim()).filter(Boolean)) await require('./CrossBorderOps').saveFiling(shipmentId, { type: 'transit', country, responsible_party: 'broker' });
  await require('./CrossBorderOps').saveFiling(shipmentId, { type: 'import', responsible_party: party, border_post_id: last ? last.id : null });
  await run("INSERT INTO xb_booking_documents (booking_id, shipment_id, doc_code, version, file_ref, uploaded_by, status, customer_visible, created_at, updated_at) VALUES (:b,:s,'CONSIGNMENT_NOTE',1,:f,'system','approved',:t,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)", { b: bk.id, s: shipmentId, f: `generated:CN-${sh.number}`, t: true });
  await require('./CrossBorderExceptions').recomputeEta(shipmentId).catch(() => {});
  await toAdmins('Cross-border plan created', `Shipment ${sh.number}: legs, customs filings and the consignment note were generated. Offer the legs to providers.`, bk.id);
  return { legs: (await require('./CrossBorderOps').legs(shipmentId)).length };
}
/** Printable consignment note (road waybill) generated by ASHIA. */
async function consignmentNote(shipmentId) {
  const [s] = await q('SELECT s.*, b.cargo_description, b.weight_kg, b.incoterm, b.hs_code, b.consignee_tax_id_enc, b.declared_value, b.declared_currency, b.consignee_tax_id, b.number AS booking_number, c.name AS customer_name, co.name AS corridor FROM shipments s JOIN bookings b ON b.id = s.booking_id LEFT JOIN customers c ON c.id = s.customer_id LEFT JOIN xb_corridors co ON co.id = b.corridor_id WHERE s.id = :s', { s: shipmentId }); if (!s) throw new HttpError(404, 'Shipment not found.');
  const legs = await require('./CrossBorderOps').legs(shipmentId); const e = (v) => String(v == null ? '' : v).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  const html = `<!doctype html><meta charset="utf-8"><title>Consignment note CN-${e(s.number)}</title><body style="font-family:Arial;max-width:760px;margin:20px auto"><h2>ASHIA Logistics — Road Consignment Note (CMR-style waybill)</h2><p><b>No:</b> CN-${e(s.number)} · <b>Booking:</b> ${e(s.booking_number)} · <b>Corridor:</b> ${e(s.corridor)}</p><table border="1" cellpadding="6" cellspacing="0" width="100%"><tr><td>Consignor / customer</td><td>${e(s.customer_name)}</td></tr><tr><td>Origin → Destination</td><td>${e(s.origin)} → ${e(s.destination)}</td></tr><tr><td>Goods</td><td>${e(s.cargo_description)} · ${e(s.weight_kg)} kg · HS ${e(s.hs_code)}</td></tr><tr><td>Declared value</td><td>${e(s.declared_value)} ${e(s.declared_currency)}</td></tr><tr><td>Incoterm / consignee tax ID</td><td>${e(s.incoterm)} / ${e(s.consignee_tax_id_enc ? decrypt(s.consignee_tax_id_enc) : s.consignee_tax_id)}</td></tr><tr><td>Legs</td><td>${legs.map((l) => `${l.seq}. ${e(l.leg_type)} ${e(l.from_location)} → ${e(l.to_location)}`).join('<br>')}</td></tr></table><p>Signatures: consignor ______ carrier ______ consignee ______</p></body>`;
  return { number: `CN-${s.number}`, html };
}

/* ---------------- shipment status sync (milestones drive the shipment lifecycle) ---------------- */
const STATUS_FOR = { PICKED_UP: 'Picked Up', IN_TRANSIT_ORIGIN: 'In Transit', BORDER_ARRIVED_EXPORT: 'Arrived at Hub', BORDER_DEPARTED_EXPORT: 'In Transit', BORDER_ARRIVED_IMPORT: 'Arrived at Hub', BORDER_DEPARTED_IMPORT: 'In Transit', IN_TRANSIT_DESTINATION: 'In Transit', ARRIVED_DELIVERY: 'Out for Delivery' };
async function syncShipment(shipmentId, type, evidence = {}) {
  try {
    const Ship = require('./ShipmentOps');
    if (type === 'DELIVERED') { const [s] = await q('SELECT status FROM shipments WHERE id = :s', { s: shipmentId }); if (s && s.status !== 'Delivered') await Ship.deliver(shipmentId, { receiver_name: evidence.receiver_name, delivered_at: new Date().toISOString(), remarks: `Customs release ${evidence.customs_release_ref || ''}`.trim() }, { user: SYSTEM }); return; }
    const to = STATUS_FOR[type]; if (!to) return;
    await sequelize.transaction((t) => Ship.applyStatus(t, shipmentId, to, { user: SYSTEM }, { bypass: true, confirmed_by: 'Driver (cross-border)', remarks: `Cross-border: ${type.replace(/_/g, ' ').toLowerCase()}`, activity: 'Cross-Border' }));
  } catch (e) { if (!/already/i.test(e.message || '')) console.error('[xb] shipment sync:', e.message); }
}
async function closeBookingStatus(bookingId) { await run("UPDATE bookings SET status = 'Closed', updated_at = CURRENT_TIMESTAMP WHERE id = :b AND status IN ('Shipment Created','Confirmed','Approved')", { b: bookingId }); }

/* ---------------- invoices (advance / balance / extra / duty) ---------------- */
async function raiseInvoice(bookingId, kind, amount, currency, refId, dueDays = 7) {
  const [bk] = await q('SELECT id, customer_id, number FROM bookings WHERE id = :b', { b: bookingId }); if (!bk) throw new HttpError(404, 'Booking not found.');
  if (refId && (await q('SELECT 1 FROM xb_invoice_links WHERE booking_id = :b AND kind = :k AND ref_id = :r', { b: bookingId, k: kind, r: refId })).length) return null;
  if (!refId && (await q('SELECT 1 FROM xb_invoice_links WHERE booking_id = :b AND kind = :k', { b: bookingId, k: kind })).length) return null;
  const number = `INV-XB${kind[0].toUpperCase()}-${Date.now().toString(36).toUpperCase()}`.slice(0, 24); const today = new Date(); const due = new Date(Date.now() + dueDays * 864e5);
  await run('INSERT INTO invoices (number, customer_id, booking_id, issued_on, due_on, amount, paid, currency, subtotal, tax_total, created_at, updated_at) VALUES (:n,:c,:b,:d,:due,:a,0,:cur,:a,0,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { n: number, c: bk.customer_id, b: bk.id, d: today.toISOString().slice(0, 10), due: due.toISOString().slice(0, 10), a: amount, cur: currency });
  const [inv] = await q('SELECT id FROM invoices WHERE number = :n', { n: number });
  await run('INSERT INTO xb_invoice_links (booking_id, invoice_id, kind, ref_id, created_at, updated_at) VALUES (:b,:i,:k,:r,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { b: bk.id, i: inv.id, k: kind, r: refId || null });
  await toCustomer(bk.customer_id, kind === 'duty' ? 'Duty or tax invoice issued' : 'Invoice ready', kind === 'duty' ? 'Import duties are ready for payment.' : `Invoice ${number} for ${amount} ${currency} is ready.`, { code: kind === 'duty' ? 'duty_invoice' : 'invoice_ready', booking_id: bk.id, invoice_id: inv.id, screen: 'payment', type: 'booking' });
  return { id: inv.id, number, amount, currency };
}
/** At quote acceptance: advance invoice (XB_ADVANCE_PCT, default 100) and, when less than 100%, a balance invoice due before destination release. */
async function invoiceForAcceptedQuote(bookingId) {
  const [qt] = await q("SELECT * FROM xb_quotes WHERE booking_id = :b AND status = 'accepted' ORDER BY version DESC LIMIT 1", { b: bookingId }); if (!qt) return null;
  const pct = Math.min(100, Math.max(1, Number(process.env.XB_ADVANCE_PCT || 100))); const [i, f = ''] = String(qt.customer_total).split('.'); const total = BigInt(i + f.slice(0, 2).padEnd(2, '0'));
  const adv = (total * BigInt(pct) * 2n + 100n) / 200n; const bal = total - adv; const fmt = (m) => { const s = m.toString().padStart(3, '0'); return s.slice(0, -2) + '.' + s.slice(-2); };
  await run('UPDATE bookings SET amount = :a, currency = :c, updated_at = CURRENT_TIMESTAMP WHERE id = :b', { a: qt.customer_total, c: qt.customer_currency, b: bookingId }).catch(() => {});
  const a = await raiseInvoice(bookingId, 'advance', fmt(adv), qt.customer_currency, null, 3);
  const b = bal > 0n ? await raiseInvoice(bookingId, 'balance', fmt(bal), qt.customer_currency, null, 30) : null; return { advance: a, balance: b };
}
/** After a payment is recorded: if the invoice belongs to a cross-border booking, record the FX difference vs the quote-time rate (current stored rate of the invoice currency). */
async function onPayment(paymentId) {
  const [p] = await q("SELECT id, invoice_id, amount, currency FROM payments WHERE id = :i AND status = 'Success'", { i: paymentId }); if (!p) return null;
  const [l] = await q("SELECT booking_id, kind FROM xb_invoice_links WHERE invoice_id = :i AND kind IN ('advance','balance')", { i: p.invoice_id }); if (!l) return null;
  const c = await require('./Currencies').get(p.currency); if (!c) return null;
  const [qt] = await q("SELECT customer_currency FROM xb_quotes WHERE booking_id = :b AND status = 'accepted' ORDER BY version DESC LIMIT 1", { b: l.booking_id }); if (!qt || qt.customer_currency !== p.currency) return null;
  return require('./CrossBorderExceptions').recordPaymentFx(l.booking_id, { actual_rate: String(c.rate_to_usd), amount: String(p.amount), payment_ref: p.id });
}
/** Delivery gate: a balance invoice must be paid before final delivery at the destination. */
async function balanceBlock(shipmentId) {
  const [s] = await q('SELECT booking_id FROM shipments WHERE id = :s', { s: shipmentId }); if (!s || !s.booking_id) return null;
  const open = await q("SELECT i.number FROM xb_invoice_links l JOIN invoices i ON i.id = l.invoice_id WHERE l.booking_id = :b AND l.kind = 'balance' AND COALESCE(i.paid,0) < i.amount", { b: s.booking_id });
  return open.length ? `Balance invoice ${open[0].number} must be paid before release at the destination.` : null;
}

/* ---------------- encryption at rest + data access log ---------------- */
const key = () => crypto.createHash('sha256').update(String(process.env.XB_DATA_KEY || process.env.APP_KEY || process.env.SESSION_SECRET || 'ashia-xb-dev-key')).digest();
function encrypt(text) { const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', key(), iv); const enc = Buffer.concat([c.update(String(text), 'utf8'), c.final()]); return 'enc:' + Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64'); }
function decrypt(v) { if (!String(v || '').startsWith('enc:')) return v; try { const b = Buffer.from(v.slice(4), 'base64'); const d = crypto.createDecipheriv('aes-256-gcm', key(), b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'); } catch (e) { return null; } }
const mask = (v) => { const s = decrypt(v) || ''; return s.length <= 3 ? '***' : '*'.repeat(s.length - 3) + s.slice(-3); };
async function logAccess(user, req, entity, id, action = 'view') { try { await run('INSERT INTO xb_data_access_log (user_id, user_name, entity, entity_id, action, ip, created_at, updated_at) VALUES (:u,:n,:e,:i,:a,:ip,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)', { u: user ? user.id : null, n: user ? user.name : null, e: entity, i: id, a: action, ip: req && req.ip ? String(req.ip).slice(0, 45) : null }); } catch (e) { /* best effort */ } }

/* ---------------- private documents with short-lived signed URLs ---------------- */
const DIR = path.join(__dirname, '..', '..', 'storage', 'xb-private');
const secret = () => String(process.env.XB_URL_SECRET || process.env.APP_KEY || process.env.SESSION_SECRET || 'ashia-xb-url');
function storeFile(name, base64) {
  const buf = Buffer.from(String(base64 || '').replace(/^data:[^;]+;base64,/, ''), 'base64'); if (!buf.length || buf.length > 8 * 1024 * 1024) throw new HttpError(422, 'File is empty or larger than 8 MB.');
  fs.mkdirSync(DIR, { recursive: true }); const id = crypto.randomUUID(); const ext = path.extname(String(name || '')).replace(/[^.a-z0-9]/gi, '').slice(0, 8);
  fs.writeFileSync(path.join(DIR, id + ext), buf, { mode: 0o600 }); return `xbp:${id}${ext}`;
}
function signUrl(docId, ttlSec = 300) { const exp = Math.floor(Date.now() / 1000) + ttlSec; const sig = crypto.createHmac('sha256', secret()).update(`${docId}.${exp}`).digest('hex'); return `/api/v1/xb-files/${docId}?exp=${exp}&sig=${sig}`; }
async function serveSigned(docId, exp, sig, res) {
  const ok = exp && Number(exp) > Date.now() / 1000 && crypto.timingSafeEqual(Buffer.from(String(sig || '').padEnd(64, '0').slice(0, 64)), Buffer.from(crypto.createHmac('sha256', secret()).update(`${docId}.${exp}`).digest('hex')));
  if (!ok) return res.status(403).json({ success: false, message: 'This link is invalid or has expired.' });
  const [d] = await q('SELECT file_ref FROM xb_booking_documents WHERE id = :i', { i: docId }); const app = !!d && /^xb\/[a-z]+\/[0-9a-f]{24}\.(pdf|png|jpg|webp)$/.test(String(d.file_ref));   // multipart uploads from the apps
  if (!app && (!d || !String(d.file_ref).startsWith('xbp:'))) return res.status(404).json({ success: false, message: 'No stored file.' });
  const f = app ? path.join(require('../config').paths.storage, 'app', 'private', ...d.file_ref.split('/')) : path.join(DIR, path.basename(d.file_ref.slice(4))); if (!fs.existsSync(f)) return res.status(404).json({ success: false, message: 'File not found.' }); return res.sendFile(f);
}

module.exports = { onPayment, SYSTEM, toCustomer, toPartner, toAdmins, once, audit, PERMS, hasPerm, needPerm, afterShipmentCreated, buildPlan, consignmentNote, syncShipment, closeBookingStatus, raiseInvoice, invoiceForAcceptedQuote, balanceBlock, encrypt, decrypt, mask, logAccess, storeFile, signUrl, serveSigned };
