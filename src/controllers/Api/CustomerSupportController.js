'use strict';
/** Customer app: in-app notifications, push-token registration, support tickets, claims, FAQ and contact info. All data is scoped to the caller's customer record. */
const { sequelize } = require('../../models');
const { ApiError, ok } = require('../../utils/apiResponse');
const { customerOf } = require('./CustomerAppController');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const one = async (sql, r) => (await q(sql, r))[0];
const str = (v) => (v == null ? '' : String(v).trim());
const E = (field, msg) => new ApiError(422, 'The given data was invalid.', { [field]: [msg] });
const conflict = (m) => new ApiError(409, m, {}, 'CONFLICT');
const wrap = (fn) => async (req, res) => fn(req, res, await customerOf(req.apiUser));
const code = (p) => `${p}-${Date.now().toString(36)}${Math.floor(Math.random() * 36 ** 2).toString(36)}`.toUpperCase().slice(0, 20);
const idOf = (req) => { const i = parseInt(req.params.id, 10); if (!i) throw new ApiError(404, 'Record not found.'); return i; };
const pageOf = (req) => { const per = Math.min(100, Math.max(1, parseInt(req.query.per_page, 10) || 20)); const pg = Math.max(1, parseInt(req.query.page, 10) || 1); return { per, pg, off: (pg - 1) * per }; };
const parse = (v) => { if (!v) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return null; } };
const ENTITY_TYPES = ['booking', 'quote', 'shipment', 'invoice', 'payment', 'refund', 'ticket', 'claim', 'document', 'kyc'];
const TYPE_ENTITY = { customs: 'shipment', delivery: 'shipment', dispatch: 'shipment', marketplace: 'booking' };
/** Which screen a notification opens: { type, id } from the notification type and the ids stored in its data. */
function entityOf(r, data) {
  const d = data || {}; const t = String(r.type || '').toLowerCase();
  const base = ENTITY_TYPES.includes(t) ? t : TYPE_ENTITY[t];
  const order = [base, 'booking', 'quote', 'shipment', 'invoice', 'payment', 'refund', 'ticket', 'claim', 'document'].filter(Boolean);
  for (const k of order) { const v = d[`${k}_id`] !== undefined ? d[`${k}_id`] : (k === 'document' ? d.doc_id : undefined); if (v !== undefined && v !== null) return { type: k, id: Number(v) || v }; }
  if (d.entity && d.entity.type) return d.entity;
  if (t === 'kyc') return { type: 'kyc', id: r.customer_id || null };
  return { type: base || null, id: null };
}
const noteView = (r) => { const data = parse(r.data); return { id: r.id, type: r.type, title: r.title, body: r.body, data, entity: entityOf(r, data), read: !!r.read_at, created_at: r.created_at }; };

const PRIORITIES = { low: 'Low', medium: 'Medium', high: 'High' };
const CLAIM_TYPES = { damage: 'Damage', loss: 'Loss', theft: 'Theft', delay_penalty: 'Delay penalty' };

async function myTicket(req, c) {
  const t = await one('SELECT * FROM tickets WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idOf(req), c: c.id });
  if (!t) throw new ApiError(404, 'Ticket not found.');
  return t;
}
const ticketView = (t) => ({ id: t.id, number: t.number, subject: t.subject, priority: t.priority, status: t.status, shipment_id: t.shipment_id || null, created_at: t.created_at });
const addMessage = (id, sender, body) => sequelize.query('INSERT INTO ticket_messages (ticket_id, sender, body, created_at, updated_at) VALUES (:t,:s,:b,:n,:n)', { replacements: { t: id, s: sender, b: body.slice(0, 1000), n: new Date() } });

const FAQ = [
  { q: 'How do I book a shipment?', a: 'Open Book a Shipment, pick a service, enter the route, cargo, vehicle and pickup time, then review the price and submit. Our team approves it and you are notified.' },
  { q: 'How do I track my shipment?', a: 'Go to My Shipments and open a shipment to see its live status and history, or enter a tracking number on the Track screen.' },
  { q: 'How do I pay an invoice?', a: 'Open Invoices, choose the invoice and tap Pay, then pick a payment method. The payment shows as pending until it is confirmed.' },
  { q: 'Can I change or cancel a booking?', a: 'Yes. Open the booking and request a modification, reschedule or cancellation. Our team reviews the request and confirms any fees.' },
  { q: 'What if my cargo is damaged or late?', a: 'Open the shipment and submit a claim, or create a support ticket and our team will follow up.' },
];

module.exports = {
  // ── notifications ──────────────────────────────────────────────────────────────────
  notifications: wrap(async (req, res, c) => {
    const p = pageOf(req); const w = ['customer_id=:c']; if (['1', 'true'].includes(str(req.query.unread))) w.push('read_at IS NULL');
    const [{ n }] = await q(`SELECT COUNT(*) n FROM notifications WHERE ${w.join(' AND ')}`, { c: c.id });
    const rows = await q(`SELECT * FROM notifications WHERE ${w.join(' AND ')} ORDER BY id DESC LIMIT ${p.per} OFFSET ${p.off}`, { c: c.id });
    ok(res, { items: rows.map(noteView), meta: { page: p.pg, per_page: p.per, total: Number(n), last_page: Math.max(1, Math.ceil(Number(n) / p.per)) } });
  }),
  unreadCount: wrap(async (req, res, c) => { const [{ n }] = await q('SELECT COUNT(*) n FROM notifications WHERE customer_id=:c AND read_at IS NULL', { c: c.id }); ok(res, { unread: Number(n) }); }),
  markRead: wrap(async (req, res, c) => {
    const r = await one('SELECT * FROM notifications WHERE id=:i AND customer_id=:c', { i: idOf(req), c: c.id });
    if (!r) throw new ApiError(404, 'Notification not found.');
    if (!r.read_at) await sequelize.query('UPDATE notifications SET read_at=:t, updated_at=:t WHERE id=:i', { replacements: { t: new Date(), i: r.id } });
    ok(res, noteView({ ...r, read_at: r.read_at || new Date() }));
  }),
  markAllRead: wrap(async (req, res, c) => { await sequelize.query('UPDATE notifications SET read_at=:t, updated_at=:t WHERE customer_id=:c AND read_at IS NULL', { replacements: { t: new Date(), c: c.id } }); ok(res, {}, 'All notifications marked as read.'); }),
  registerDevice: wrap(async (req, res, c) => {
    const b = req.body || {}; const token = str(b.token); const platform = str(b.platform).toLowerCase();
    if (token.length < 8 || token.length > 255) throw E('token', 'A valid push token is required.');
    if (platform && !['android', 'ios', 'web'].includes(platform)) throw E('platform', 'The platform must be android, ios or web.');
    const t = new Date(); const row = await one('SELECT id FROM device_tokens WHERE token=:k', { k: token });
    if (row) await sequelize.query('UPDATE device_tokens SET customer_id=:c, platform=:p, updated_at=:t WHERE id=:i', { replacements: { c: c.id, p: platform || null, t, i: row.id } });   // a device moving to another account is re-assigned
    else await sequelize.query('INSERT INTO device_tokens (customer_id, token, platform, created_at, updated_at) VALUES (:c,:k,:p,:t,:t)', { replacements: { c: c.id, k: token, p: platform || null, t } });
    ok(res, { registered: true }, 'Device registered.', row ? 200 : 201);
  }),

  // ── tickets ────────────────────────────────────────────────────────────────────────
  tickets: wrap(async (req, res, c) => {
    const p = pageOf(req); const [{ n }] = await q('SELECT COUNT(*) n FROM tickets WHERE customer_id=:c AND deleted_at IS NULL', { c: c.id });
    const rows = await q(`SELECT * FROM tickets WHERE customer_id=:c AND deleted_at IS NULL ORDER BY id DESC LIMIT ${p.per} OFFSET ${p.off}`, { c: c.id });
    ok(res, { items: rows.map(ticketView), meta: { page: p.pg, per_page: p.per, total: Number(n), last_page: Math.max(1, Math.ceil(Number(n) / p.per)) } });
  }),
  createTicket: wrap(async (req, res, c) => {
    const b = req.body || {}; const subject = str(b.subject); const message = str(b.message); const errs = {};
    if (subject.length < 3) errs.subject = ['The subject must be at least 3 characters.'];
    if (!message) errs.message = ['The message field is required.'];
    const pr = PRIORITIES[str(b.priority).toLowerCase() || 'medium']; if (!pr) errs.priority = ['The priority must be low, medium or high.'];
    let shipmentId = null;
    if (b.shipment_id !== undefined && b.shipment_id !== null && b.shipment_id !== '') {
      const s = await one('SELECT id FROM shipments WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: parseInt(b.shipment_id, 10) || 0, c: c.id });
      if (!s) errs.shipment_id = ['Shipment not found.']; else shipmentId = s.id;
    }
    if (Object.keys(errs).length) throw new ApiError(422, 'The given data was invalid.', errs);
    const t = new Date();
    await sequelize.query("INSERT INTO tickets (number, subject, requester, priority, status, customer_id, shipment_id, channel, created_at, updated_at) VALUES (:n,:s,:r,:p,'Open',:c,:sh,'App',:t,:t)",
      { replacements: { n: code('TKT'), s: subject.slice(0, 255), r: c.name.slice(0, 120), p: pr, c: c.id, sh: shipmentId, t } });
    const row = await one('SELECT * FROM tickets WHERE customer_id=:c ORDER BY id DESC LIMIT 1', { c: c.id });
    await addMessage(row.id, 'customer', message);
    ok(res, ticketView(row), 'Ticket created.', 201);
  }),
  getTicket: wrap(async (req, res, c) => {
    const t = await myTicket(req, c);
    ok(res, { ...ticketView(t), messages: await q('SELECT id, sender, body, created_at FROM ticket_messages WHERE ticket_id=:i ORDER BY id', { i: t.id }) });
  }),
  replyTicket: wrap(async (req, res, c) => {
    const t = await myTicket(req, c); const body = str((req.body || {}).message);
    if (!body) throw E('message', 'The message field is required.');
    if (['Closed', 'Resolved'].includes(t.status)) throw conflict(`This ticket is ${t.status.toLowerCase()}; open a new ticket.`);
    await addMessage(t.id, 'customer', body);
    ok(res, { ticket_id: t.id, sender: 'customer', body: body.slice(0, 1000) }, 'Reply sent.', 201);
  }),

  // ── claims ─────────────────────────────────────────────────────────────────────────
  submitClaim: wrap(async (req, res, c) => {
    const b = req.body || {}; const errs = {}; const type = CLAIM_TYPES[str(b.type).toLowerCase()];
    const sh = await one('SELECT id, number, status FROM shipments WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: parseInt(b.shipment_id, 10) || 0, c: c.id });
    if (!sh) errs.shipment_id = ['Shipment not found.'];
    if (!type) errs.type = [`The type must be one of: ${Object.keys(CLAIM_TYPES).join(', ')}.`];
    if (!(Number(b.claimed_amount) > 0)) errs.claimed_amount = ['The claimed amount must be a positive number.'];
    if (Object.keys(errs).length) throw new ApiError(422, 'The given data was invalid.', errs);
    if (sh.status === 'Pending') throw conflict('A claim can be filed only after the shipment has been dispatched.');
    if (await one("SELECT id FROM claims WHERE shipment_id=:s AND type=:t AND status NOT IN ('Rejected','Closed') AND deleted_at IS NULL", { s: sh.id, t: type })) throw conflict('A claim of this type is already open for this shipment.');
    const t = new Date();
    await sequelize.query("INSERT INTO claims (number, shipment_id, customer_id, type, claimed, description, status, created_at, updated_at) VALUES (:n,:s,:c,:ty,:a,:d,'Pending',:t,:t)",
      { replacements: { n: code('CLM'), s: sh.id, c: c.id, ty: type, a: Number(b.claimed_amount), d: str(b.description).slice(0, 500) || null, t } });
    ok(res, claimView(await one('SELECT * FROM claims WHERE customer_id=:c ORDER BY id DESC LIMIT 1', { c: c.id })), 'Claim submitted.', 201);
  }),
  getClaim: wrap(async (req, res, c) => {
    const r = await one('SELECT * FROM claims WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idOf(req), c: c.id });
    if (!r) throw new ApiError(404, 'Claim not found.');
    ok(res, claimView(r));
  }),

  // ── help ───────────────────────────────────────────────────────────────────────────
  faq(req, res) { ok(res, FAQ); },
  contact(req, res) {
    const e = process.env; const data = { email: e.SUPPORT_EMAIL || null, phone: e.SUPPORT_PHONE || null, whatsapp: e.SUPPORT_WHATSAPP || null, hours: e.SUPPORT_HOURS || null };
    ok(res, { ...data, configured: !!(data.email || data.phone || data.whatsapp) });
  },
};

function claimView(r) {
  return { id: r.id, number: r.number, shipment_id: r.shipment_id, type: r.type, claimed_amount: Number(r.claimed), assessed_amount: r.assessed == null ? null : Number(r.assessed), description: r.description || null, status: r.status, created_at: r.created_at };
}
