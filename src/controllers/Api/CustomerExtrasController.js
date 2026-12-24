'use strict';
/** Customer app extras: app config/legal, dashboard statistics, announcements, refunds, disputes, booking confirm/policy/approval, delivery instructions, locations, international routes. */
const fs = require('node:fs');
const path = require('node:path');
const config = require('../../config');
const { sequelize } = require('../../models');
const { ApiError, ok } = require('../../utils/apiResponse');
const { customerOf } = require('./CustomerAppController');
const Maps = require('../../services/Maps');
const R = require('../../support/MobileReference');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const one = async (sql, r) => (await q(sql, r))[0];
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const str = (v) => (v == null ? '' : String(v).trim());
const num = (v) => Number(v || 0);
const E = (field, msg) => new ApiError(422, 'The given data was invalid.', { [field]: [msg] });
const conflict = (m) => new ApiError(409, m, {}, 'CONFLICT');
const wrap = (fn) => async (req, res) => fn(req, res, await customerOf(req.apiUser));
const idOf = (req) => { const i = parseInt(req.params.id, 10); if (!i) throw new ApiError(404, 'Record not found.'); return i; };
const day = (d) => new Date(d).toISOString().slice(0, 10);
const code = (p) => `${p}-${Date.now().toString(36)}${Math.floor(Math.random() * 36 ** 2).toString(36)}`.toUpperCase().slice(0, 20);

const RANGES = { '7d': 7, '30d': 30, '90d': 90, '12m': 365 };
function range(req) {
  const key = str(req.query.range) || '30d'; if (!RANGES[key]) throw E('range', `The range must be one of: ${Object.keys(RANGES).join(', ')}.`);
  return { key, since: day(Date.now() - RANGES[key] * 86400000) };
}
const inRange = (c, since) => q('SELECT service, status, value, eta, delivered_at, created_at FROM shipments WHERE customer_id=:c AND deleted_at IS NULL AND created_at >= :s', { c: c.id, s: since });

module.exports = {
  // ── public app info ────────────────────────────────────────────────────────────────
  languages: (req, res) => ok(res, [{ code: 'en', name: 'English', native_name: 'English' }, { code: 'fr', name: 'French', native_name: 'Français' }]),
  onboarding: (req, res) => ok(res, [
    { id: 1, title: 'Book freight in minutes', body: 'Choose a service, route and truck, and get a price instantly.' },
    { id: 2, title: 'Track every shipment', body: 'Follow your cargo from pickup to delivery with live status updates.' },
    { id: 3, title: 'Pay and manage invoices', body: 'Review invoices, pay securely and download your documents.' },
  ]),
  legal(req, res) {
    const type = req.params.type; if (!['terms', 'privacy'].includes(type)) throw new ApiError(404, 'Document not found.');
    const wanted = (str(req.query.locale) || str(req.get('Accept-Language')).slice(0, 2) || 'en').toLowerCase();
    for (const loc of [wanted, 'en']) {
      const f = path.join(config.paths.root || path.join(__dirname, '..', '..', '..'), 'resources', 'legal', `${type}.${loc}.md`);
      if (/^[a-z]{2}$/.test(loc) && fs.existsSync(f)) return ok(res, { type, locale: loc, version: fs.statSync(f).mtime.toISOString().slice(0, 10), content: fs.readFileSync(f, 'utf8') });
    }
    throw new ApiError(404, 'Document not found.');
  },

  // ── dashboard ──────────────────────────────────────────────────────────────────────
  stats: wrap(async (req, res, c) => {
    const { key, since } = range(req); const rows = await inRange(c, since);
    const by = {}; rows.forEach((r) => { by[r.status] = (by[r.status] || 0) + 1; });
    const done = rows.filter((r) => r.status === 'Delivered' && r.delivered_at && r.eta); const onTime = done.filter((r) => day(r.delivered_at) <= day(r.eta)).length;
    // active / in-transit: same definitions and scope as /customer/portal-dashboard (all of the customer's shipments)
    const [live] = await q("SELECT SUM(CASE WHEN status NOT IN ('Delivered','Cancelled') THEN 1 ELSE 0 END) a, SUM(CASE WHEN status IN (" + require('../../support/ShipmentStages').sqlList(require('../../support/ShipmentStages').IN_TRANSIT) + ") THEN 1 ELSE 0 END) t FROM shipments WHERE customer_id=:c AND deleted_at IS NULL", { c: c.id });
    ok(res, { range: key, active: num(live && live.a), active_shipments: num(live && live.a), in_transit: num(live && live.t), total: rows.length, by_status: by, total_value: rows.reduce((s, r) => s + num(r.value), 0), delivered: done.length, on_time_rate: done.length ? Math.round((onTime / done.length) * 100) : null });
  }),
  trend: wrap(async (req, res, c) => {
    const { key, since } = range(req); const rows = await inRange(c, since); const monthly = RANGES[key] > 90; const buckets = {};
    for (let i = RANGES[key] - 1; i >= 0; i--) { const k = day(Date.now() - i * 86400000).slice(0, monthly ? 7 : 10); buckets[k] = 0; }
    rows.forEach((r) => { const k = day(r.created_at).slice(0, monthly ? 7 : 10); if (k in buckets) buckets[k] += 1; });
    ok(res, { range: key, interval: monthly ? 'month' : 'day', points: Object.entries(buckets).map(([period, shipments]) => ({ period, shipments })) });
  }),
  serviceBreakdown: wrap(async (req, res, c) => {
    const { key, since } = range(req); const rows = await inRange(c, since); const g = {};
    rows.forEach((r) => { g[r.service] = g[r.service] || { service: r.service, shipments: 0, value: 0 }; g[r.service].shipments += 1; g[r.service].value += num(r.value); });
    ok(res, { range: key, services: Object.values(g).sort((a, b) => b.shipments - a.shipments) });
  }),
  async announcements(req, res) { ok(res, await q("SELECT id, code, description, valid_until FROM offers WHERE status='Active' AND valid_until >= :d AND deleted_at IS NULL ORDER BY valid_until", { d: day(Date.now()) })); },

  // ── money ──────────────────────────────────────────────────────────────────────────
  refunds: wrap(async (req, res, c) => {
    const rows = await q("SELECT bc.id, b.number booking, bc.change_type, bc.reason, bc.fee, bc.refund, bc.status, bc.updated_at FROM booking_changes bc JOIN bookings b ON b.id=bc.booking_id WHERE b.customer_id=:c AND bc.deleted_at IS NULL AND (bc.refund > 0 OR bc.status='Refunded') ORDER BY bc.id DESC", { c: c.id });
    ok(res, rows.map((r) => ({ ...r, fee: num(r.fee), refund: num(r.refund) })));
  }),
  dispute: wrap(async (req, res, c) => {
    const p = await one('SELECT * FROM payments WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idOf(req), c: c.id }); if (!p) throw new ApiError(404, 'Payment not found.');
    const reason = str((req.body || {}).reason); if (reason.length < 5) throw E('reason', 'Please describe the problem (at least 5 characters).');
    const subject = `Payment dispute ${p.number}`;
    if (await one("SELECT id FROM tickets WHERE customer_id=:c AND subject=:s AND status NOT IN ('Closed','Resolved') AND deleted_at IS NULL", { c: c.id, s: subject })) throw conflict('A dispute for this payment is already open.');
    const t = new Date();
    await run("INSERT INTO tickets (number, subject, requester, priority, status, customer_id, channel, created_at, updated_at) VALUES (:n,:s,:r,'High','Open',:c,'App',:t,:t)", { n: code('TKT'), s: subject, r: c.name.slice(0, 120), c: c.id, t });
    const tk = await one('SELECT id, number, subject, priority, status FROM tickets WHERE customer_id=:c ORDER BY id DESC LIMIT 1', { c: c.id });
    await run("INSERT INTO ticket_messages (ticket_id, sender, body, created_at, updated_at) VALUES (:i,'customer',:b,:t,:t)", { i: tk.id, b: reason.slice(0, 1000), t });
    ok(res, { ticket: tk, payment: { id: p.id, number: p.number, status: p.status } }, 'Dispute opened. Our team will review it.', 201);
  }),

  // ── bookings / shipments ───────────────────────────────────────────────────────────
  confirmBooking: wrap(async (req, res, c) => {
    const b = await one('SELECT * FROM bookings WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idOf(req), c: c.id }); if (!b) throw new ApiError(404, 'Booking not found.');
    if (b.status === 'Confirmed') throw conflict('This booking is already confirmed.');
    if (b.status !== 'Approved') throw conflict(b.status === 'Pending' || b.status === 'Under Review' ? 'This booking is still awaiting approval.' : `A ${b.status.toLowerCase()} booking cannot be confirmed.`);
    await run("UPDATE bookings SET status='Confirmed', updated_at=:t WHERE id=:i", { t: new Date(), i: b.id }); ok(res, { id: b.id, number: b.number, status: 'Confirmed' }, 'Booking confirmed.');
  }),
  cancellationPolicy: wrap(async (req, res, c) => {
    const b = await one('SELECT * FROM bookings WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idOf(req), c: c.id }); if (!b) throw new ApiError(404, 'Booking not found.');
    const s = await one('SELECT status FROM shipments WHERE booking_id=:b AND deleted_at IS NULL ORDER BY id DESC', { b: b.id });
    const pct = (k, d) => { const v = process.env[k]; const n = v === undefined || v === '' ? d : Number(v); return Number.isFinite(n) && n >= 0 ? n : d; };
    const DISPATCHED = ['Dispatched', 'In Transit', 'Delayed', 'Arrived at Hub', 'Out for Delivery']; const DONE = ['Delivered', 'Completed', 'Closed'];
    let can = true; let reason = null; let tier = 'before_confirmation'; let rate = 0;
    if (['Rejected', 'Cancelled'].includes(b.status)) { can = false; reason = `This booking is ${b.status.toLowerCase()}.`; }
    else if (DONE.includes(b.status) || (s && DONE.includes(s.status))) { can = false; tier = 'delivered'; reason = 'This booking has been delivered or completed, so it can no longer be cancelled.'; }
    else if (s && DISPATCHED.includes(s.status)) { tier = 'dispatched'; rate = pct('CANCELLATION_FEE_PERCENT_DISPATCHED', 25); }
    else if (['Confirmed', 'Shipment Created'].includes(b.status) || s) { tier = 'confirmed'; rate = pct('CANCELLATION_FEE_PERCENT_CONFIRMED', 10); }
    const open = await one("SELECT id, change_type, status FROM booking_changes WHERE booking_id=:b AND status='Requested' AND deleted_at IS NULL ORDER BY id DESC", { b: b.id });
    if (can) { const SAc = require('../../services/SmartAlert'); const off = await one('SELECT transporter_id, booking_status, customer_status FROM booking_offers WHERE booking_id=:b', { b: b.id }).catch(() => null); if (SAc.isAssignedOffer(off)) { can = false; tier = 'assigned'; rate = 0; reason = SAc.CANCEL_LOCKED_TEXT; } }   // transporter assigned: cancellation is no longer offered to the customer
    if (open && can) { can = false; reason = `There is already an open ${open.change_type.toLowerCase()} request. Withdraw it first.`; }
    const cur = b.currency || 'XAF'; const f = /^(XAF|XOF)$/.test(cur) ? 1 : 100;
    const paid = Number((await one('SELECT COALESCE(SUM(paid), 0) p FROM invoices WHERE (booking_id=:b OR shipment_id IN (SELECT id FROM shipments WHERE booking_id=:b)) AND deleted_at IS NULL', { b: b.id }).catch(() => ({ p: 0 }))).p) || 0;
    const total = Number(b.amount) || 0; const fee = paid > 0 ? Math.min(Math.round(total * rate / 100 * f), Math.round(paid * f)) : 0; const refund = paid > 0 ? Math.max(0, Math.round(paid * f) - fee) : 0;
    const text = { before_confirmation: 'No cancellation fee applies before the booking is confirmed (0%).', confirmed: `Booking confirmed and not yet dispatched: a ${rate}% cancellation fee applies to the booking total.`, dispatched: `Booking dispatched or in transit: a ${rate}% cancellation fee applies to the booking total.`, delivered: 'Delivered or completed bookings cannot be cancelled.' }[tier];
    ok(res, { booking: b.number, can_request_cancellation: can, reason, open_request: open || null, tier, fee_percent: rate, fee_minor: can ? fee : null, refund_minor: can ? refund : null, currency: cur, fee_policy: text });
  }),
  approval: wrap(async (req, res, c) => {
    const b = await one('SELECT number, status, approved_at, amount FROM bookings WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idOf(req), c: c.id }); if (!b) throw new ApiError(404, 'Booking not found.');
    const state = ['Approved', 'Confirmed'].includes(b.status) ? 'approved' : b.status === 'Rejected' ? 'rejected' : 'pending';
    ok(res, { booking: b.number, approval_status: state, booking_status: b.status, approved_at: b.approved_at || null });
  }),
  deliveryInstructions: wrap(async (req, res, c) => {
    const s = await one('SELECT * FROM shipments WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idOf(req), c: c.id }); if (!s) throw new ApiError(404, 'Shipment not found.');
    if (s.status === 'Delivered') throw conflict('This shipment has already been delivered.');
    const b = req.body || {}; const set = {}; const errs = {};
    if (b.receiver_name !== undefined) { const v = str(b.receiver_name); if (v.length < 2) errs.receiver_name = ['The receiver name must be at least 2 characters.']; else set.receiver_name = v.slice(0, 120); }
    if (b.receiver_phone !== undefined) { const v = str(b.receiver_phone).replace(/[^\d+]/g, ''); if (!/^\+?\d{8,15}$/.test(v)) errs.receiver_phone = ['A valid phone number is required.']; else set.receiver_phone = v; }
    if (b.instructions !== undefined) set.delivery_instructions = str(b.instructions).slice(0, 500) || null;
    if (Object.keys(errs).length) throw new ApiError(422, 'The given data was invalid.', errs); if (!Object.keys(set).length) throw E('instructions', 'Nothing to update.');
    await run(`UPDATE shipments SET ${Object.keys(set).map((k) => `${k}=:${k}`).join(', ')}, updated_at=:t WHERE id=:i`, { ...set, t: new Date(), i: s.id });
    ok(res, await one('SELECT id, number, receiver_name, receiver_phone, delivery_instructions FROM shipments WHERE id=:i', { i: s.id }), 'Delivery instructions saved.');
  }),

  // ── locations / routes ─────────────────────────────────────────────────────────────
  async locationSearch(req, res) {
    const text = str(req.query.q); if (text.length < 3) throw E('q', 'Type at least 3 characters.');
    const r = await Maps.search(text, 5, str(req.query.country)); if (!r) throw new ApiError(503, 'The location service is unavailable right now.', {}, 'SERVICE_UNAVAILABLE'); ok(res, r);
  },
  async reverseGeocode(req, res) {
    const rl = req.query.lon !== undefined ? req.query.lon : req.query.lng; const lat = Number(req.query.lat); const lon = Number(rl);
    if (req.query.lat === undefined || !(lat >= -90 && lat <= 90)) throw E('lat', 'A valid latitude (-90 to 90) is required.'); if (rl === undefined || !(lon >= -180 && lon <= 180)) throw E('lng', 'A valid longitude (-180 to 180) is required, as lng or lon.');
    const r = await Maps.reverse(lat, lon); if (!r) throw new ApiError(404, 'No address found for this location.'); ok(res, r);
  },
  international(req, res) {
    const b = req.body || {}; const a = str(b.origin_country).toUpperCase(); const d = str(b.destination_country).toUpperCase(); const find = (k) => R.COUNTRIES.find((x) => x.code === k);
    if (!find(a)) throw E('origin_country', 'A valid origin_country code is required.'); if (!find(d)) throw E('destination_country', 'A valid destination_country code is required.');
    if (a === d) throw E('destination_country', 'The destination country must differ from the origin.');
    const path2 = R.CORRIDORS[`${a}-${d}`] || (R.CORRIDORS[`${d}-${a}`] || []).slice().reverse();
    if (!path2.length) throw new ApiError(422, 'No land corridor is available between these countries.', { route: ['No land corridor is available between these countries.'] });
    ok(res, { origin: a, destination: d, countries: path2.map((k) => { const { cities, ...x } = find(k); return x; }), transit: path2.slice(1, -1), border_crossings: path2.length - 1, required_documents: R.documentsFor('international') });
  },
};
