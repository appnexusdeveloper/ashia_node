'use strict';
/** One place that notifies a customer: always an in-app row; plus email (existing mailer) and SMS (existing HTTP gateway) when configured.
 *  NOTIFY_EMAIL=off / NOTIFY_SMS=off disable a channel. SMS needs SMS_GATEWAY_URL; email uses MAIL_* (MAIL_MAILER=log|array only records it). Never throws. */
const { sequelize } = require('../models');

const q = (sql, r) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
/** FCM data payload for deep-linking: type, booking_id, reference (+ the raw ids the event carried). Values are strings. */
async function pushData(type, data) {
  const d = data || {}; const own = { quote: d.quotation, customs: d.customs, shipment: d.shipment, payment: d.invoice || d.receipt, document: d.booking || d.document }[type]; const ref = d.reference || own || d.booking || d.quotation || d.customs || d.shipment || d.order || d.invoice || d.ref || d.receipt || null;
  let bookingId = d.booking_id || null;
  if (!bookingId && d.booking) { const [b] = await q('SELECT id FROM bookings WHERE number=:n', { n: String(d.booking) }).catch(() => []); bookingId = b ? b.id : null; }
  // entity ids for deep links: quote_id (quotations.id), shipment_id (shipments.id), customs_id (customs_declarations.id - what /customer/customs/:id takes)
  const find = async (tbl, key) => { if (!key) return null; const [r] = await q(`SELECT id FROM ${tbl} WHERE number=:n`, { n: String(key) }).catch(() => []); return r ? r.id : null; };
  let quoteId = d.quote_id || null, shipmentId = d.shipment_id || null, customsId = d.customs_id || null;
  if (!quoteId && (type === 'quote' || d.quotation)) quoteId = await find('quotations', d.quotation || d.reference);
  if (!shipmentId && (type === 'shipment' || d.shipment)) shipmentId = await find('shipments', d.shipment || d.reference);
  if (!customsId && (type === 'customs' || d.customs)) customsId = await find('customs_declarations', d.customs || d.reference);
  if (!customsId && type === 'customs' && d.customs) { const [r] = await q('SELECT declaration_id id FROM ie_clearances WHERE ref=:n', { n: String(d.customs) }).catch(() => []); customsId = r ? r.id : null; }
  return { type: String(type), booking_id: bookingId == null ? '' : String(bookingId), reference: ref == null ? '' : String(ref), ...(quoteId ? { quote_id: String(quoteId) } : {}), ...(shipmentId ? { shipment_id: String(shipmentId) } : {}), ...(customsId ? { customs_id: String(customsId) } : {}), ...(d.status ? { status: String(d.status) } : {}), ...(d.code ? { code: String(d.code) } : {}) };
}
async function pushTo(customerId, type, title, body, data) {
  if (String(process.env.NOTIFY_PUSH || 'on').toLowerCase() === 'off') return;
  await require('./Push').sendToCustomer(customerId, String(title), String(body || ''), { ...(await pushData(type, data)), ...(data && data.entity ? { entity: String(data.entity), id: String(data.id), status: String(data.status) } : {}) });
}
async function notify(customerId, type, title, body, data) {
  if (!customerId) return;
  // every notification about a booking carries booking_id, so the app can open it
  try {
    if (data && !data.booking_id && data.booking) { const [b] = await q('SELECT id FROM bookings WHERE number = :n', { n: String(data.booking) }); if (b) data = { ...data, booking_id: b.id }; }
    if (data && !data.booking_id && (data.shipment_id || data.shipment)) { const [s] = await q('SELECT booking_id FROM shipments WHERE id = :i OR number = :n', { i: Number(data.shipment_id) || 0, n: String(data.shipment || '') }); if (s && s.booking_id) data = { ...data, booking_id: s.booking_id }; }
  } catch (e) { /* best effort */ }
  const t = new Date();
  try { await sequelize.query('INSERT INTO notifications (customer_id, type, title, body, data, created_at, updated_at) VALUES (:c,:ty,:ti,:b,:d,:t,:t)', { replacements: { c: customerId, ty: type, ti: String(title).slice(0, 120), b: String(body || '').slice(0, 255), d: JSON.stringify(data || {}), t } }); } catch (e) { /* in-app is best effort */ }
  try { await pushTo(customerId, type, title, body, data); } catch (e) { /* push is best effort */ }
  try {
    const wantMail = String(process.env.NOTIFY_EMAIL || 'on').toLowerCase() !== 'off'; const wantSms = String(process.env.NOTIFY_SMS || 'on').toLowerCase() !== 'off' && !!process.env.SMS_GATEWAY_URL;
    if (!wantMail && !wantSms) return;
    const [c] = await q('SELECT c.phone, u.email FROM customers c LEFT JOIN app_accounts u ON u.id=c.user_id WHERE c.id=:i', { i: customerId }); if (!c) return;
    let handled = false;
    try { const ev = require('./NotificationEvents').eventFor(type, title); if (ev && c.email) { const r = await require('./NotificationEvents').trigger(ev, { to: c.email, vars: { name: (data && data.name) || '', amount: data && data.amount, booking_number: data && (data.booking_number || data.number), shipment_number: data && data.shipment_number, invoice_number: data && data.invoice_number }, dedupeKey: data && data.id ? `${ev}:${data.id}:${data.status || ''}` : undefined }); handled = !!r.handled; } } catch (e) { /* fall back to the generic mail */ }
    if (wantMail && c.email && !handled) await require('../utils/mailer').send({ to: c.email, subject: `ASHIA Logistics: ${title}`, text: `${title}\n\n${body}\n\n- ASHIA Logistics` }).catch(() => {});
    if (wantSms && c.phone) await require('./Sms').send(c.phone, `ASHIA Logistics: ${title} - ${body}`.slice(0, 300)).catch(() => {});
  } catch (e) { /* external channels are best effort */ }
}
module.exports = { notify, pushData };
