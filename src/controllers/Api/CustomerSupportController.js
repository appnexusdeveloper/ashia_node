'use strict';
/** Customer app: in-app notifications, push-token registration, support tickets, claims, FAQ and contact info. All data is scoped to the caller's customer record. */
const { sequelize } = require('../../models');
const { ApiError, ok } = require('../../utils/apiResponse');
const { customerOf } = require('./CustomerAppController');
const Desk = require('../../services/support/tickets'); const Cases = require('../../services/support/cases');
const { run, ownFile, sendFile, fileView } = require('../../services/support/appKit');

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
const who = (c) => ({ type: 'customer', id: c.id, name: c.name });
const fileOf = fileView('/api/v1/customer/support/files');
const ticketView = (t) => ({ id: t.id, number: t.number, subject: t.subject, priority: t.priority, status: t.status, category: t.category, shipment_id: t.shipment_id || null, booking_id: t.booking_id || null, invoice_id: t.invoice_id || null, escalated: Number(t.escalation_level) > 1, rating: t.csat == null ? null : Number(t.csat), resolved_at: t.resolved_at || null, created_at: t.created_at, updated_at: t.updated_at });
const CLAIM_TYPES = { damage: 'Damage', loss: 'Loss', theft: 'Theft', delay_penalty: 'Delay penalty' };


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
    const dev = str(b.device_id || req.get('X-Device-Id')) || null;
    const created = await require('../../services/Push').register(c.id, token, platform || null, dev);   // upsert: no duplicates, refreshed token replaces the old, row (re)activated
    ok(res, { registered: true, device_id: dev }, 'Device registered.', created ? 201 : 200);
  }),
  /** DELETE /customer/devices {token?, device_id?}: stop pushes to this device (also done on logout). */
  unregisterDevice: wrap(async (req, res, c) => {
    const b = req.body || {}; await require('../../services/Push').deactivate(c.id, { token: str(b.token || req.query.token), deviceId: str(b.device_id || req.get('X-Device-Id') || req.query.device_id) });
    ok(res, { registered: false }, 'Device unregistered.');
  }),

  // ── tickets (central support_tickets: the same record the admin portal works on; internal notes are never returned) ──
  tickets: wrap(async (req, res, c) => { const r = await run(() => Desk.appList('customer', c, req.query)); ok(res, { items: r.items.map(ticketView), meta: r.meta }); }),
  createTicket: wrap(async (req, res, c) => {
    const b = req.body || {}; const subject = str(b.subject || b.title); const message = str(b.message || b.description); const errs = {};
    if (subject.length < 3) errs.subject = ['The subject must be at least 3 characters.'];
    if (!message) errs.message = ['The message field is required.'];
    const pr = PRIORITIES[str(b.priority).toLowerCase() || 'medium']; if (!pr) errs.priority = ['The priority must be low, medium or high.'];
    if (Object.keys(errs).length) throw new ApiError(422, 'The given data was invalid.', errs);
    const d = await run(() => Desk.create('customer', { subject, description: message, priority: pr, category: b.category, subcategory: b.subcategory, shipment_id: b.shipment_id, booking_id: b.booking_id, invoice_id: b.invoice_id, contact_method: b.contact_method }, who(c), { partyRow: c, app: true, channel: 'App', status: 'Open', firstMessage: message, files: req.files }));
    ok(res, ticketView(d.ticket), 'Ticket created.', 201);
  }),
  getTicket: wrap(async (req, res, c) => {
    const d = await run(() => Desk.appGet('customer', c, idOf(req)));
    ok(res, { ...ticketView(d.ticket), description: d.ticket.description, resolution: ['Resolved', 'Closed'].includes(d.ticket.status) ? d.ticket.resolution_notes : null, messages: d.messages, attachments: d.attachments.map(fileOf), timeline: d.activities.map((x) => ({ action: x.action, status: x.to_status, detail: x.detail, at: x.created_at })) });
  }),
  replyTicket: wrap(async (req, res, c) => {
    const body = str((req.body || {}).message || (req.body || {}).body); if (!body && !(req.files || []).length) throw E('message', 'The message field is required.');
    const r = await run(() => Desk.appReply('customer', c, idOf(req), { message: body }, req.files)); ok(res, r, 'Reply sent.', 201);
  }),
  attachTicket: wrap(async (req, res, c) => { const r = await run(() => Desk.appAttach('customer', c, idOf(req), req.files, str((req.body || {}).kind) || 'evidence')); ok(res, { attachments: r }, 'Files attached.', 201); }),
  reopenTicket: wrap(async (req, res, c) => { await run(() => Desk.reopen(idOf(req), req.body || {}, who(c), { party: 'customer', P: c })); const d = await run(() => Desk.appGet('customer', c, idOf(req))); ok(res, ticketView(d.ticket), 'Ticket reopened.'); }),
  feedbackTicket: wrap(async (req, res, c) => { await run(() => Desk.feedback(idOf(req), req.body || {}, who(c), 'customer', c)); ok(res, {}, 'Thank you for your feedback.'); }),
  ticketCategories: (req, res) => ok(res, { categories: Desk.CATS.customer, priorities: Object.values(PRIORITIES) }),
  supportFile: wrap(async (req, res, c) => sendFile(res, await ownFile('customer', c, req.params.id))),

  // ── shipment complaints ──
  complaints: wrap(async (req, res, c) => ok(res, await run(() => Cases.complaints.appList(c, req.query)))),
  createComplaint: wrap(async (req, res, c) => ok(res, await run(() => Cases.complaints.create(req.body || {}, who(c), { customer: c, app: true, source: 'App', files: req.files })), 'Complaint submitted.', 201)),
  getComplaint: wrap(async (req, res, c) => ok(res, await run(() => Cases.complaints.appGet(c, idOf(req))))),
  respondComplaint: wrap(async (req, res, c) => ok(res, await run(() => Cases.complaints.appRespond(c, idOf(req), req.body || {}, req.files)), 'Response sent.', 201)),

  // ── claims (damage / loss) ──
  claims: wrap(async (req, res, c) => ok(res, await run(() => Cases.claims.appList(c, req.query)))),
  claimEvidence: wrap(async (req, res, c) => ok(res, await run(() => Cases.claims.appEvidence(c, idOf(req), req.files, str((req.body || {}).kind) || 'evidence', str((req.body || {}).note))), 'Evidence received.', 201)),
  refunds: wrap(async (req, res, c) => {
    const data = await run(() => Cases.refunds.appList(c, req.query));
    // refunds decided on a booking cancellation or change live in booking_changes, not in the support refund register
    const rows = await require('../../models').sequelize.query("SELECT bc.id, b.number booking, bc.change_type, bc.reason, bc.fee, bc.refund, bc.status, bc.updated_at FROM booking_changes bc JOIN bookings b ON b.id=bc.booking_id WHERE b.customer_id=:c AND bc.deleted_at IS NULL AND (bc.refund > 0 OR bc.status='Refunded') ORDER BY bc.id DESC", { replacements: { c: c.id }, type: 'SELECT' });
    ok(res, { ...data, cancellation_refunds: rows.map((r) => ({ ...r, fee: Number(r.fee) || 0, refund: Number(r.refund) || 0 })) });
  }),
  getRefund: wrap(async (req, res, c) => ok(res, await run(() => Cases.refunds.appGet(c, idOf(req))))),

  submitClaim: wrap(async (req, res, c) => ok(res, await run(() => Cases.claims.create(req.body || {}, who(c), { customer: c, app: true, source: 'App', files: req.files })), 'Claim submitted.', 201)),
  getClaim: wrap(async (req, res, c) => ok(res, await run(() => Cases.claims.appGet(c, idOf(req))))),

  // ── help ───────────────────────────────────────────────────────────────────────────
  faq(req, res) { ok(res, require('../../services/CrossBorderApp').faqShape(FAQ)); },
  async contact(req, res) { ok(res, await require('../../services/CrossBorderApp').supportContact()); },
};

