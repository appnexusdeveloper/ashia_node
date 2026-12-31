'use strict';
/**
 * Quotation -> transporter bidding workflow.
 *   customer quotation (admin) -> customer accepts -> admin publishes a SEPARATE transporter bid (default 90 km from pickup)
 *   -> eligible transporters quote privately -> admin compares + selects -> atomic automatic assignment to the original booking.
 * Reuses the smart-alert machinery: booking_distributions (+ bid_id) = bid publication, booking_distribution_recipients = bid invites,
 * smart_quotations = transporter quotations (+ versions), booking_offers = the booking's transporter assignment / customer price / payout.
 * Customer price and transporter price never cross: this module only returns transporter prices to admin endpoints.
 */
const { sequelize } = require('../models');
const SA = require('./SmartAlert');

const q = (sql, r, t) => sequelize.query(sql, { replacements: r || {}, type: 'SELECT', transaction: t || null });
const run = (sql, r, t) => sequelize.query(sql, { replacements: r || {}, transaction: t || null });
const one = async (sql, r, t) => (await q(sql, r, t))[0] || null;
const guarded = async (sql, rep, t) => (await q(`${sql} RETURNING id`, rep, t)).length;   // rows changed (UPDATE ... RETURNING: PostgreSQL + SQLite)
const err = (status, message, errors) => Object.assign(new Error(message), { status, errors });
const num = (v) => (v === '' || v == null ? NaN : Number(v));
const r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const now = () => new Date();

/** Bid status machine. Allowed transitions are defined ONLY here. */
const BID = { CREATED: 'BID_CREATED', OPEN: 'BID_OPEN', CLOSED: 'BID_CLOSED', NO_ELIGIBLE: 'NO_ELIGIBLE_TRANSPORTERS', SELECTED: 'TRANSPORTER_SELECTED', FAILED: 'BID_FAILED', CANCELLED: 'BID_CANCELLED' };
const TRANSITIONS = {
  BID_CREATED: ['BID_OPEN', 'NO_ELIGIBLE_TRANSPORTERS', 'BID_CANCELLED'],
  BID_OPEN: ['BID_OPEN', 'BID_CLOSED', 'BID_FAILED', 'NO_ELIGIBLE_TRANSPORTERS', 'TRANSPORTER_SELECTED', 'BID_CANCELLED'],
  NO_ELIGIBLE_TRANSPORTERS: ['BID_OPEN', 'NO_ELIGIBLE_TRANSPORTERS', 'BID_FAILED', 'BID_CANCELLED'],
  BID_CLOSED: ['BID_OPEN', 'NO_ELIGIBLE_TRANSPORTERS', 'TRANSPORTER_SELECTED', 'BID_FAILED', 'BID_CANCELLED'],
  BID_FAILED: ['BID_OPEN', 'NO_ELIGIBLE_TRANSPORTERS', 'BID_CANCELLED'],
  TRANSPORTER_SELECTED: ['BID_CANCELLED'],   // admin-controlled re-bid after the transporter cannot fulfil
  BID_CANCELLED: [],
};
const ACTIVE_BID = ['BID_CREATED', 'BID_OPEN', 'NO_ELIGIBLE_TRANSPORTERS', 'BID_CLOSED', 'BID_FAILED'];
const LIVE_QUOTE = ['SUBMITTED', 'UNDER_REVIEW', 'SHORTLISTED'];
const assertTransition = (from, to) => { if (!(TRANSITIONS[from] || []).includes(to)) throw err(409, `A bid that is ${from} cannot become ${to}.`); };

// ── settings (stored in smart_alert_settings; defaults here)
/* bid_selection: 'customer' (default) = bids are published on booking creation and the CUSTOMER selects; 'admin' = the older quotation-first workflow. */
const BID_DEFAULTS = { bid_selection: process.env.BIDDING_FLOW === 'admin' ? 'admin' : 'customer', bidding_required: '1', bid_radius_km: '90', bid_quote_hours: '24', bid_allow_edit: '1', bid_allow_withdraw: '1' };
async function cfg() {
  const o = { ...BID_DEFAULTS };
  for (const r of await q("SELECT name, value FROM smart_alert_settings WHERE name IN ('bid_selection','bidding_required','bid_radius_km','bid_quote_hours','bid_allow_edit','bid_allow_withdraw','road_flow_mode')")) o[r.name] = r.value;
  const on = (v) => v === '1' || v === 'true' || v === true;
  return { road_flow_mode: o.road_flow_mode === 'admin' ? 'admin' : 'auto', required: on(o.bidding_required), customer_select: on(o.bidding_required) && o.bid_selection === 'customer', radius_km: Number(o.bid_radius_km) || 90, quote_hours: Number(o.bid_quote_hours) || 24, allow_edit: on(o.bid_allow_edit), allow_withdraw: on(o.bid_allow_withdraw) };
}
const isRequired = async () => (await cfg()).required;
async function saveConfig(b, ctx) {
  const put = {}; const e = {}; const flag = (v) => (v === true || v === '1' || v === 'true' ? '1' : '0');
  if (b.bidding_required !== undefined) put.bidding_required = flag(b.bidding_required);
  if (b.bid_selection !== undefined) { if (!['customer', 'admin'].includes(b.bid_selection)) e.bid_selection = 'Use customer or admin.'; else put.bid_selection = b.bid_selection; }
  if (b.road_flow_mode !== undefined) { if (!['auto', 'admin'].includes(b.road_flow_mode)) e.road_flow_mode = 'Use auto or admin.'; else put.road_flow_mode = b.road_flow_mode; }
  if (b.bid_allow_edit !== undefined) put.bid_allow_edit = flag(b.bid_allow_edit);
  if (b.bid_allow_withdraw !== undefined) put.bid_allow_withdraw = flag(b.bid_allow_withdraw);
  if (b.bid_radius_km !== undefined) { const v = num(b.bid_radius_km); if (!(v > 0 && v <= 2000)) e.bid_radius_km = 'Radius must be 1-2000 km.'; else put.bid_radius_km = String(v); }
  if (b.bid_quote_hours !== undefined) { const v = num(b.bid_quote_hours); if (!(v > 0 && v <= 720)) e.bid_quote_hours = 'Deadline must be 1-720 hours.'; else put.bid_quote_hours = String(v); }
  if (Object.keys(e).length) throw err(422, 'Invalid bidding settings.', e);
  for (const [name, value] of Object.entries(put)) {
    const ex = await one('SELECT id, value FROM smart_alert_settings WHERE name = :n', { n: name }); await SA.auditSetting(name, ex ? ex.value : BID_DEFAULTS[name], value, ctx);
    if (ex) await run('UPDATE smart_alert_settings SET value = :v, updated_at = :n WHERE id = :id', { v: value, n: now(), id: ex.id });
    else await run('INSERT INTO smart_alert_settings (name, value, created_at, updated_at) VALUES (:name,:v,:n,:n)', { name, v: value, n: now() });
  }
  return cfg();
}

// ── history (booking_status_history, kind 'bid')
const who = (ctx) => (ctx && ctx.user ? { id: ctx.user.id, name: ctx.user.name || ctx.user.email || 'Admin', role: ctx.user.role || 'admin' } : { id: null, name: 'System', role: 'system' });
async function hist(bookingId, action, from, to, remarks, ctx, t) {
  const w = who(ctx);
  const sql = "INSERT INTO booking_status_history (booking_id, kind, from_status, to_status, action, remarks, performed_by, user_name, user_role, ip_address, created_at) VALUES (:b,'bid',:f,:to,:a,:r,:u,:un,:ur,:ip,:n)";
  const rep = { b: bookingId, f: from || null, to: to || null, a: String(action).slice(0, 60), r: remarks ? String(remarks).slice(0, 500) : null, u: w.id, un: w.name, ur: w.role, ip: ctx && ctx.ip ? String(ctx.ip).slice(0, 45) : null, n: now() };
  if (t) return run(sql, rep, t);
  return run(sql, rep).catch((e) => console.error('[bidding] history', e.message));
}

// ── customer quotation state (the booking's quotations rows are the versions; revision/parent_id preserved)
const ACCEPTED_WF = ['Customer Accepted', 'Converted to Booking'];
const isAccepted = (x) => ACCEPTED_WF.includes(x.workflow) || x.status === 'Accepted';
async function customerQuotations(bookingId) {
  const rows = await q('SELECT id, number, official_number, current_revision, amount, currency, status, workflow, revision, parent_id, sent_at, responded_at, valid_until, created_at FROM quotations WHERE booking_id = :b AND deleted_at IS NULL ORDER BY revision DESC, id DESC', { b: bookingId });
  for (const x of rows) {   // the number the customer sees (QTN-...) and when it was sent; older rows never had sent_at written, so fall back to its sent revision
    if (!x.sent_at) { const rv = await one("SELECT MIN(sent_at) s FROM quotation_revisions WHERE quotation_id = :i AND sent_at IS NOT NULL", { i: x.id }).catch(() => null); x.sent_at = (rv && rv.s) || null; }
    x.customer_number = x.official_number || null; if (x.official_number) x.number = x.official_number;
  }
  return rows;
}
async function customerAcceptance(bookingId) {
  const all = await customerQuotations(bookingId); const latest = all[0] || null; const acc = all.find(isAccepted) || null;
  const declined = latest && (latest.workflow === 'Customer Declined' || latest.status === 'Declined' || latest.status === 'Rejected');
  return { accepted: !!acc, quotation: acc, latest, declined: !!declined && !acc, sent: !!latest && ['Sent to Customer'].includes(latest.workflow), versions: all };
}

// ── bid rows
async function bidRow(id, t) { const b = await one('SELECT * FROM transporter_bids WHERE id = :i', { i: id }, t); if (!b) throw err(404, 'Bid not found.'); return b; }
const vehicleReq = (bid, bk) => ({ vehicle_type: bid.vehicle_type || null, min_capacity_kg: bid.min_capacity_kg == null ? 0 : Number(bid.min_capacity_kg), pickup_date: bk && bk.pickup_date && !isNaN(new Date(bk.pickup_date).getTime()) ? bk.pickup_date : null, booking_id: bid.booking_id });
async function latestBid(bookingId) { return one('SELECT * FROM transporter_bids WHERE booking_id = :b ORDER BY seq DESC LIMIT 1', { b: bookingId }); }

/** Derived booking lifecycle (PENDING_ADMIN_REVIEW ... COMPLETED). Derived from facts so it can never drift from the data. */
const OFFER_TO_LIFECYCLE = { WAITING_FOR_PAYMENT: 'TRANSPORTER_ASSIGNED', CONFIRMED: 'TRANSPORTER_ASSIGNED', VEHICLE_ASSIGNED: 'TRANSPORTER_ASSIGNED', DRIVER_ASSIGNED: 'DRIVER_ASSIGNED', DRIVER_ACCEPTED: 'DRIVER_ACCEPTED', PRE_TRIP_INSPECTION: 'PRE_TRIP_INSPECTION', PICKED_UP: 'PICKUP_COMPLETED', IN_TRANSIT: 'IN_TRANSIT', DELIVERED: 'DELIVERY_COMPLETED', COMPLETED: 'COMPLETED', CANCELLED: 'CANCELLED' };
async function lifecycle(bookingId) {
  const bk = await SA.bookingOf(bookingId); if (/^cancel/i.test(String(bk.status || ''))) return 'CANCELLED';
  const off = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: bookingId });
  if (off && Number(off.transporter_id) > 0) {
    if (off.booking_status === 'CONFIRMED' || off.booking_status === 'WAITING_FOR_PAYMENT' || off.booking_status === 'VEHICLE_ASSIGNED') { if (off.driver_id && off.booking_status === 'VEHICLE_ASSIGNED') return 'DRIVER_ASSIGNED'; }
    return OFFER_TO_LIFECYCLE[off.booking_status] || 'TRANSPORTER_ASSIGNED';
  }
  const bid = await latestBid(bookingId);
  if (bid) {
    if (bid.status === BID.OPEN) { const n = await one("SELECT COUNT(*) n FROM smart_quotations WHERE bid_id = :i AND status IN ('SUBMITTED','UNDER_REVIEW','SHORTLISTED')", { i: bid.id }); return Number(n.n) ? 'TRANSPORTER_QUOTATION_SUBMITTED' : 'BID_OPEN'; }
    if (bid.status === BID.CREATED) return 'BID_CREATED';
    if (bid.status === BID.SELECTED) return 'TRANSPORTER_SELECTED';
    if (bid.status === BID.CLOSED) return 'BID_CLOSED';
    return bid.status;   // NO_ELIGIBLE_TRANSPORTERS | BID_FAILED | BID_CANCELLED
  }
  const cq = await customerAcceptance(bookingId);
  if (cq.accepted) return 'CUSTOMER_QUOTATION_ACCEPTED';
  if (cq.declined) return 'CUSTOMER_QUOTATION_REJECTED';
  if (cq.sent) return 'CUSTOMER_QUOTATION_SENT';
  return 'PENDING_ADMIN_REVIEW';
}

async function bookingState(bookingId) {
  const bk = await SA.bookingOf(bookingId); const c = await cfg(); const cq = await customerAcceptance(bookingId); const bid = await latestBid(bookingId);
  const off = await one('SELECT transporter_id FROM booking_offers WHERE booking_id = :b', { b: bookingId });
  let reason = null;
  if (!c.required) reason = 'Bidding is switched off (legacy approval-time alerts are active).';
  else if (!cq.accepted && !c.customer_select) reason = 'The customer has not accepted a quotation yet. Transporter bidding starts only after acceptance.';
  else if (/^cancel/i.test(String(bk.status || ''))) reason = 'The booking is cancelled.';
  else if (off && Number(off.transporter_id) > 0) reason = 'A transporter is already assigned.';
  else if (bid && ACTIVE_BID.includes(bid.status)) reason = 'An active bid already exists for this booking.';
  return { booking_id: Number(bookingId), lifecycle: await lifecycle(bookingId), bidding_required: c.required, defaults: { radius_km: c.radius_km, quote_hours: c.quote_hours }, customer_quotation: { accepted: cq.accepted, accepted_version: cq.quotation, latest: cq.latest, versions: cq.versions }, bid: bid || null, can_create_bid: !reason, reason };
}

// ── admin: create / publish / cancel
async function defaultsFromBooking(bookingId) {
  const tr = await one('SELECT vehicle_type, load_capacity_tonnes FROM booking_transport_requirements WHERE booking_id = :b', { b: bookingId }) || {};
  const cg = await one('SELECT weight, weight_unit FROM booking_cargo_details WHERE booking_id = :b', { b: bookingId }) || {};
  let cap = Number(tr.load_capacity_tonnes) > 0 ? Number(tr.load_capacity_tonnes) * 1000 : 0;
  if (!cap && Number(cg.weight) > 0) cap = /t/i.test(String(cg.weight_unit || 'kg')) && !/kg/i.test(String(cg.weight_unit || '')) ? Number(cg.weight) * 1000 : Number(cg.weight);
  return { vehicle_type: tr.vehicle_type || null, min_capacity_kg: cap || null };
}
function deadlineOf(b, c) {
  if (b.quote_deadline) { const d = new Date(b.quote_deadline); if (isNaN(d.getTime())) throw err(422, 'Invalid bid deadline.', { quote_deadline: 'Invalid date.' }); return d; }
  const h = b.quote_hours === undefined || b.quote_hours === '' ? c.quote_hours : num(b.quote_hours); if (!(h > 0 && h <= 720)) throw err(422, 'Deadline must be 1-720 hours from now.', { quote_hours: 'Invalid.' });
  return new Date(Date.now() + h * 3600000);
}
async function createBid(bookingId, b, ctx) {
  b = b || {}; const c = await cfg(); if (!c.required) throw err(409, 'Transporter bidding is switched off.');
  const st = await bookingState(bookingId); if (!st.can_create_bid) throw err(409, st.reason);
  const local = (await require('./LocalMoves').moveType(bookingId)) === 'intracity';
  const radius = b.radius_km === undefined || b.radius_km === '' ? (local ? (await require('./LocalMoves').settings()).local_radius_1_km : c.radius_km) : num(b.radius_km); if (!(radius > 0 && radius <= 2000)) throw err(422, 'Radius must be between 1 and 2000 km.', { radius_km: 'Invalid.' });
  const deadline = deadlineOf(b, c); if (deadline.getTime() <= Date.now()) throw err(422, 'The bid deadline must be in the future.', { quote_deadline: 'Must be in the future.' });
  const d = await defaultsFromBooking(bookingId); const cq = st.customer_quotation.accepted_version;
  const seq = ((await one('SELECT MAX(seq) m FROM transporter_bids WHERE booking_id = :b', { b: bookingId })) || {}).m || 0;
  const w = who(ctx); const mc = b.min_capacity_kg === undefined ? d.min_capacity_kg : (num(b.min_capacity_kg) > 0 ? num(b.min_capacity_kg) : null);
  try {
    await run('INSERT INTO transporter_bids (booking_id, seq, status, radius_km, quote_deadline, vehicle_type, min_capacity_kg, special_requirements, eligibility_rules, notes, customer_quotation_id, created_by, created_at, updated_at) VALUES (:b,:s,:st,:r,:dl,:vt,:mc,:sr,:er,:no,:cq,:u,:n,:n)',
      { b: bookingId, s: Number(seq) + 1, st: BID.CREATED, r: radius, dl: deadline, vt: b.vehicle_type === undefined ? d.vehicle_type : (b.vehicle_type || null), mc, sr: b.special_requirements ? String(b.special_requirements).slice(0, 500) : null, er: b.eligibility_rules ? String(b.eligibility_rules).slice(0, 500) : null, no: b.notes ? String(b.notes).slice(0, 500) : null, cq: cq ? cq.id : null, u: w.id, n: now() });
  } catch (e) { throw err(409, 'A bid was just created for this booking by someone else.'); }   // unique (booking_id, seq) = no duplicate bids
  const bid = await latestBid(bookingId);
  await hist(bookingId, 'Bid created', null, BID.CREATED, `Radius ${radius} km, deadline ${deadline.toISOString()}`, ctx);
  if (b.publish) return publish(bid.id, {}, ctx);
  return bid;
}
/** Publish (or republish with a wider radius / new deadline). Alerts only eligible transporters inside the radius; never auto-expands. */
async function publish(bidId, b, ctx) {
  b = b || {}; const bid = await bidRow(bidId); const c = await cfg(); if (!c.required) throw err(409, 'Transporter bidding is switched off.');
  if (!['BID_CREATED', 'BID_OPEN', 'NO_ELIGIBLE_TRANSPORTERS', 'BID_CLOSED', 'BID_FAILED'].includes(bid.status)) throw err(409, `A ${bid.status} bid cannot be published.`);
  const cq = await customerAcceptance(bid.booking_id); if (!cq.accepted && !c.customer_select) throw err(409, 'The customer has not accepted the quotation. Transporter bidding cannot start.');
  const bk = await SA.bookingOf(bid.booking_id); if (/^cancel/i.test(String(bk.status || ''))) throw err(409, 'The booking is cancelled.');
  const radius = b.radius_km === undefined || b.radius_km === '' ? Number(bid.radius_km) : num(b.radius_km); if (!(radius > 0 && radius <= 2000)) throw err(422, 'Radius must be between 1 and 2000 km.', { radius_km: 'Invalid.' });
  let deadline = bid.quote_deadline ? new Date(bid.quote_deadline) : null;
  if (b.quote_deadline || b.quote_hours !== undefined || !deadline || deadline.getTime() <= Date.now()) deadline = deadlineOf(b, c);
  if (deadline.getTime() <= Date.now()) throw err(422, 'The bid deadline must be in the future.', { quote_deadline: 'Must be in the future.' });
  const patch = {}; for (const k of ['vehicle_type', 'special_requirements', 'eligibility_rules', 'notes']) if (b[k] !== undefined) patch[k] = b[k] ? String(b[k]).slice(0, 500) : null;
  if (b.min_capacity_kg !== undefined) patch.min_capacity_kg = num(b.min_capacity_kg) > 0 ? num(b.min_capacity_kg) : null;
  const merged = { ...bid, ...patch };
  const hasDist = await one('SELECT id FROM booking_distributions WHERE booking_id = :b LIMIT 1', { b: bid.booking_id });
  const hours = Math.max((deadline.getTime() - Date.now()) / 3600000, 0.01);
  const res = await SA.distribute(bid.booking_id, { radius_km: radius, quote_hours: hours, redistribute: !!hasDist, bid_id: bid.id, vehicle_req: vehicleReq(merged, bk), note: `Bid #${bid.seq}` }, ctx);
  const dist = res.distribution; const eligible = res.zero_matches ? 0 : Number(res.eligible || 0);
  const next = eligible ? BID.OPEN : BID.NO_ELIGIBLE; assertTransition(bid.status, next);
  const sets = ['status = :st', 'radius_km = :r', 'quote_deadline = :dl', 'distribution_id = :d', 'eligible_count = :e', 'notified_count = :nc', 'published_at = COALESCE(published_at, :n)', 'closed_at = NULL', 'updated_at = :n']; const rep = { id: bid.id, st: next, r: radius, dl: deadline, d: dist ? dist.id : null, e: eligible, nc: Number(res.notified || 0), n: now() };
  Object.entries(patch).forEach(([k, v], i) => { sets.push(`${k} = :p${i}`); rep['p' + i] = v; });
  await run(`UPDATE transporter_bids SET ${sets.join(', ')} WHERE id = :id`, rep);
  await run('UPDATE booking_distributions SET bid_id = :x WHERE id = :d', { x: bid.id, d: dist.id });
  await hist(bid.booking_id, next === BID.OPEN ? 'Bid published' : 'No eligible transporters', bid.status, next, `Radius ${radius} km, ${eligible} eligible, ${res.notified || 0} alerted`, ctx);
  return { ...(await bidRow(bid.id)), zero_matches: !eligible, excluded: (res.excluded || []).map((x) => ({ transporter_id: x.transporter_id, name: x.name, distance_km: x.distance_km, reason: x.exclusion_reason, label: SA.EXCLUSION_LABELS[x.exclusion_reason] || x.exclusion_reason, group: SA.EXCLUSION_GROUP[x.exclusion_reason] || null, detail: x.exclusion_detail })) };
}
async function cancelBid(bidId, b, ctx) {
  const bid = await bidRow(bidId); assertTransition(bid.status, BID.CANCELLED); const reason = String((b || {}).reason || '').trim(); if (!reason) throw err(422, 'A reason is required.', { reason: 'Required.' });
  await sequelize.transaction(async (t) => {
    const n = await guarded("UPDATE transporter_bids SET status = 'BID_CANCELLED', closed_at = :n, selection_note = :r, updated_at = :n WHERE id = :id AND status = :s", { n: now(), r: reason.slice(0, 255), id: bid.id, s: bid.status }, t);
    if (!n) throw err(409, 'The bid changed while you were cancelling it. Reload and retry.');
    await run("UPDATE smart_quotations SET status = 'REJECTED', updated_at = :n WHERE bid_id = :i AND status IN ('SUBMITTED','UNDER_REVIEW','SHORTLISTED')", { n: now(), i: bid.id }, t);
    await run("UPDATE booking_distribution_recipients SET status = 'CANCELLED', updated_at = :n WHERE booking_id = :b AND status NOT IN ('CANCELLED','EXPIRED','NOT_SELECTED','TAKEN')", { n: now(), b: bid.booking_id }, t);
    await run("UPDATE booking_distributions SET status = 'STOPPED', updated_at = :n WHERE bid_id = :i", { n: now(), i: bid.id }, t);
    await hist(bid.booking_id, 'Bid cancelled', bid.status, BID.CANCELLED, reason, ctx, t);
  });
  return bidRow(bid.id);
}
/** Booking cancelled: close any active bid (transporters are told by SmartAlert.cancelBooking). */
async function onBookingCancelled(bookingId) {
  const bid = await latestBid(bookingId); if (!bid || ![...ACTIVE_BID, 'TRANSPORTER_SELECTED'].includes(bid.status)) return;
  await run("UPDATE transporter_bids SET status = 'BID_CANCELLED', closed_at = :n, updated_at = :n WHERE id = :i", { n: now(), i: bid.id });
  await run("UPDATE smart_quotations SET status = 'REJECTED', updated_at = :n WHERE bid_id = :i AND status IN ('SUBMITTED','UNDER_REVIEW','SHORTLISTED')", { n: now(), i: bid.id });
  await hist(bookingId, 'Bid cancelled (booking cancelled)', bid.status, BID.CANCELLED, null, null);
}
/** Deadline reached: BID_OPEN -> BID_CLOSED (offers received) or BID_FAILED (none). Idempotent; admins are told. */
async function expireBids() {
  const due = await q("SELECT * FROM transporter_bids WHERE status = 'BID_OPEN' AND quote_deadline < :n", { n: now() }); const out = [];
  for (const bid of due) {
    const n = Number((await one("SELECT COUNT(*) n FROM smart_quotations WHERE bid_id = :i AND status IN ('SUBMITTED','UNDER_REVIEW','SHORTLISTED')", { i: bid.id })).n); const to = n ? BID.CLOSED : BID.FAILED;
    const ok = await guarded("UPDATE transporter_bids SET status = :to, closed_at = :n, updated_at = :n WHERE id = :id AND status = 'BID_OPEN'", { to, n: now(), id: bid.id });
    if (!ok) continue;
    await hist(bid.booking_id, 'Bidding deadline reached', BID.OPEN, to, `${n} quotation(s) received`, null);
    await SA.notifyAdmins(n ? 'Bidding closed - select a transporter' : 'Bidding failed - no quotation received', n ? `${n} transporter quotation(s) are ready to compare.` : 'The bid deadline passed with no quotation. Widen the radius, extend the deadline or cancel.', bid.booking_id);
    out.push({ bid_id: bid.id, booking_id: bid.booking_id, status: to, quotations: n });
  }
  return out;
}

/** Item 115: a bid that alerted nobody is republished once a transporter becomes eligible. Same radius (never widened); run by the scheduler. */
let republishing = false;   // two timers call expireDue; never publish the same bid twice at once
async function republishUnalerted() {
  if (republishing) return [];
  republishing = true;
  try { return await republishPass(); } finally { republishing = false; }
}
async function republishPass() {
  if (!(await cfg()).required) return [];
  const today = new Date().toISOString().slice(0, 10); const out = [];
  for (const bid of await q("SELECT * FROM transporter_bids WHERE status = 'NO_ELIGIBLE_TRANSPORTERS'")) {
    try {
      if (Number((await latestBid(bid.booking_id)).id) !== Number(bid.id)) continue;
      const bk = await SA.bookingOf(bid.booking_id);
      if (/^cancel/i.test(String(bk.status || ''))) continue;
      if (bk.pickup_date && new Date(bk.pickup_date).toISOString().slice(0, 10) < today) continue;   // too late to move it
      // checked without writing, so an empty search adds no distribution and no admin alert every minute
      if (!(await SA.hasEligible(bid.booking_id, Number(bid.radius_km)))) continue;
      const res = await publish(bid.id, {}, null);
      if (!res.zero_matches) out.push({ bid_id: bid.id, booking_id: bid.booking_id });
    } catch (e) { console.error('[bidding] automatic republish failed', bid.booking_id, e.message); }
  }
  return out;
}

/** Local moves with no quotation after the waiting time: alert a wider circle (15 -> 30 -> 90 km by default). Run by the scheduler. */
let widening = false;
async function widenLocal() {
  if (widening) return [];
  widening = true;
  try {
    if (!(await cfg()).required) return [];
    const LM = require('./LocalMoves'); const s = await LM.settings(); const out = [];
    const rows = await q("SELECT tb.* FROM transporter_bids tb JOIN bookings b ON b.id = tb.booking_id WHERE tb.status IN ('BID_OPEN','NO_ELIGIBLE_TRANSPORTERS') AND b.move_type = 'intracity' AND b.deleted_at IS NULL AND LOWER(b.status) NOT LIKE 'cancel%'");
    for (const bid of rows) {
      try {
        if (Number((await latestBid(bid.booking_id)).id) !== Number(bid.id)) continue;
        const next = [s.local_radius_2_km, s.local_radius_3_km].find((r) => r > Number(bid.radius_km));
        if (!next || (bid.quote_deadline && new Date(bid.quote_deadline).getTime() <= Date.now())) continue;
        const since = await one('SELECT started_at FROM booking_distributions WHERE booking_id = :b AND radius_km = :r ORDER BY seq LIMIT 1', { b: bid.booking_id, r: bid.radius_km });
        const from = new Date((since && since.started_at) || bid.published_at || bid.created_at).getTime();
        if (Date.now() - from < s.local_widen_minutes * 60000) continue;
        if (Number((await one('SELECT COUNT(*) n FROM smart_quotations WHERE booking_id = :b', { b: bid.booking_id })).n)) continue;
        await publish(bid.id, { radius_km: next }, null);
        out.push({ bid_id: bid.id, booking_id: bid.booking_id, radius_km: next });
      } catch (e) { console.error('[bidding] local radius widening failed', bid.booking_id, e.message); }
    }
    return out;
  } finally { widening = false; }
}

// ── transporter quotations
/** smart_quotations.vehicle_capacity comes from migration 000143; without it the app's quotation must still be saved and shown (capacity is then simply not stored). */
let _capCol = null;
async function hasCapacityCol() {
  if (_capCol === true) return true;
  try { await q('SELECT vehicle_capacity FROM smart_quotations WHERE 1 = 0'); _capCol = true; } catch (e) { _capCol = false; console.warn('[bidding] smart_quotations.vehicle_capacity is missing: run `npm run migrate` so the vehicle capacity entered in the app is stored.'); }
  return _capCol;
}
async function preSubmit(transporterId, bookingId, b) {
  const c = await cfg(); if (!c.required) return null;
  b = b || {};
  if (b.earliest_pickup_at == null && b.earliest_pickup != null) b.earliest_pickup_at = b.earliest_pickup;   // app alias
  const r = await one('SELECT r.id rid, d.bid_id FROM booking_distribution_recipients r JOIN booking_distributions d ON d.id = r.distribution_id WHERE r.booking_id = :b AND r.transporter_id = :t AND r.eligible = :y AND d.bid_id IS NOT NULL ORDER BY r.id DESC LIMIT 1', { b: bookingId, t: transporterId, y: true });
  if (!r) {
    // Bookings alerted BEFORE bidding was introduced (distribution without a bid) keep working on the legacy quotation path; nothing new is created that way.
    const legacy = await one('SELECT r.id FROM booking_distribution_recipients r JOIN booking_distributions d ON d.id = r.distribution_id WHERE r.booking_id = :b AND r.transporter_id = :t AND r.eligible = :y AND d.bid_id IS NULL ORDER BY r.id DESC LIMIT 1', { b: bookingId, t: transporterId, y: true });
    if (legacy && !(await latestBid(bookingId))) return null;
    throw err(403, 'No open bid was offered to you for this booking. The admin publishes a bid after the customer accepts the quotation.');
  }
  const bid = await bidRow(r.bid_id); if (bid.status !== BID.OPEN) throw Object.assign(err(422, 'Bidding closed', { bid: 'This bid is not open for quotations.' }), { code: 'BIDDING_CLOSED' });
  if (bid.quote_deadline && new Date(bid.quote_deadline).getTime() < Date.now()) throw Object.assign(err(422, 'Bidding closed', { bid: 'The bidding deadline has passed.' }), { code: 'BIDDING_CLOSED' });
  const e = {}; const add = b.additional_charges == null || b.additional_charges === '' ? 0 : num(b.additional_charges); if (!(add >= 0)) e.additional_charges = 'Must be zero or more.';
  const charge = (k) => { const v = b[k] == null || b[k] === '' ? 0 : num(b[k]); if (!(v >= 0)) e[k] = 'Must be zero or more.'; return v; };
  const loading = charge('loading_charges'); const unloading = charge('unloading_charges');
  const dh = b.delivery_hours == null || b.delivery_hours === '' ? (b.eta_days == null || b.eta_days === '' ? null : num(b.eta_days) * 24) : num(b.delivery_hours); if (dh != null && !(dh >= 0)) e.delivery_hours = 'Invalid duration.';
  if (b.earliest_pickup_at && isNaN(new Date(b.earliest_pickup_at).getTime())) e.earliest_pickup_at = 'Invalid date.';
  if (Object.keys(e).length) throw err(422, 'Invalid quotation.', e);
  const ex = await one('SELECT id, status FROM smart_quotations WHERE booking_id = :b AND transporter_id = :t', { b: bookingId, t: transporterId });
  if (ex && !c.allow_edit && ex.status !== 'WITHDRAWN') throw err(409, 'Editing a submitted quotation is not allowed for this bid.');
  if (ex && ex.status === 'WITHDRAWN') await run("UPDATE smart_quotations SET status = 'SUBMITTED', updated_at = :n WHERE id = :id", { n: now(), id: ex.id });   // re-submit before the deadline
  if (!b.eta_days && dh != null) b.eta_days = Math.max(0, Math.ceil(dh / 24));   // SmartAlert keeps eta in days
  return { bid, loading: r2(loading), unloading: r2(unloading), additional: r2(add), delivery_hours: dh == null ? null : Math.round(dh) };
}
async function postSubmit(ctx, transporterId, bookingId, b) {
  const sq = await one('SELECT * FROM smart_quotations WHERE booking_id = :b AND transporter_id = :t', { b: bookingId, t: transporterId }); if (!sq) return;
  const total = r2(Number(sq.amount) + ctx.loading + ctx.unloading + ctx.additional); const version = sq.submitted_at ? Number(sq.version || 1) + 1 : 1;
  const ZN = require('../support/Zone'); const bkc = await one('SELECT currency FROM bookings WHERE id = :b', { b: bookingId }); const epAt = ZN.parseLocal(b.earliest_pickup_at, bkc && bkc.currency);   // one instant: a naive "2026-12-25 08:00" is the booking market's local time
  const upd = { bid: ctx.bid.id, ad: ctx.additional, tot: total, ep: epAt, dh: ctx.delivery_hours, vd: b.vehicle_details ? String(b.vehicle_details).slice(0, 255) : null, vc: b.vehicle_capacity != null && b.vehicle_capacity !== '' ? String(b.vehicle_capacity).slice(0, 40) : null, cm: b.comments ? String(b.comments).slice(0, 500) : (b.terms ? String(b.terms).slice(0, 500) : null), v: version, n: now(), id: sq.id };
  const hasCap = await hasCapacityCol();
  await run('UPDATE smart_quotations SET loading_charges = :l, unloading_charges = :u WHERE id = :id', { l: ctx.loading, u: ctx.unloading, id: sq.id });
  await run(`UPDATE smart_quotations SET bid_id = :bid, additional_charges = :ad, total = :tot, earliest_pickup_at = :ep, delivery_hours = :dh, vehicle_details = :vd,${hasCap ? ' vehicle_capacity = :vc,' : ''} comments = :cm, version = :v, submitted_at = :n, updated_at = :n WHERE id = :id`, upd);
  await run('INSERT INTO smart_quotation_versions (quotation_id, version, amount, additional_charges, total, snapshot, created_at, updated_at) VALUES (:q,:v,:a,:ad,:t,:s,:n,:n)', { q: sq.id, v: version, a: sq.amount, ad: ctx.additional, t: total, s: JSON.stringify({ vehicle_capacity: b.vehicle_capacity != null && b.vehicle_capacity !== '' ? String(b.vehicle_capacity).slice(0, 40) : null, vehicle_details: b.vehicle_details || null, earliest_pickup_at: epAt ? epAt.toISOString() : null, delivery_hours: ctx.delivery_hours, comments: b.comments || null }), n: now() });
  const tr = await one('SELECT name FROM transporters WHERE id = :i', { i: transporterId });
  await hist(bookingId, version > 1 ? 'Transporter quotation revised' : 'Transporter quotation submitted', null, null, `${(tr && tr.name) || 'Transporter #' + transporterId}: v${version}, total ${total}`, null);
  if ((await cfg()).customer_select) SA.tellCustomer(bookingId, 'QUOTATION_RECEIVED', 'New transporter quotation', 'A transporter quoted for booking {n}. Open the app to compare quotations.');
  await SA.notifyAdmins('New transporter quotation', `${(tr && tr.name) || 'A transporter'} ${version > 1 ? 'revised' : 'submitted'} a quotation (${total}). [q${sq.id}v${version}]`, bookingId);
}
/** Which quotation revision an admin alert is about: the [q<id>v<n>] marker in its text, else the revision of that booking saved closest in time to the alert (alerts raised before the marker existed). */
async function revisionFor(bookingId, context, createdAt) {
  try {
    const m = /\[q(\d+)v(\d+)\]/.exec(String(context || '')); if (m) return { quotation_id: Number(m[1]), version: Number(m[2]) };
    const t0 = new Date(createdAt).getTime(); if (!bookingId || isNaN(t0)) return null;
    const rows = await q('SELECT v.quotation_id, v.version, v.created_at FROM smart_quotation_versions v JOIN smart_quotations sq ON sq.id = v.quotation_id WHERE sq.booking_id = :b', { b: bookingId });
    let best = null; let bd = Infinity; for (const r of rows) { const d = Math.abs(new Date(r.created_at).getTime() - t0); if (d < bd) { bd = d; best = r; } }
    return best && bd < 90000 ? { quotation_id: Number(best.quotation_id), version: Number(best.version) } : null;
  } catch (e) { return null; }
}
async function preWithdraw(transporterId, bookingId) {
  const c = await cfg(); if (!c.required) return;
  const sq = await one('SELECT bid_id FROM smart_quotations WHERE booking_id = :b AND transporter_id = :t', { b: bookingId, t: transporterId }); if (!sq || !sq.bid_id) return;
  if (!c.allow_withdraw) throw err(409, 'Withdrawing a quotation is not allowed for this bid.');
  const bid = await bidRow(sq.bid_id); if (bid.status !== BID.OPEN || (bid.quote_deadline && new Date(bid.quote_deadline).getTime() < Date.now())) throw err(409, 'A quotation can only be withdrawn before the bidding deadline.');
}
/** Alert-list status for a non-awarded invitation in the bid flow: WITHDRAWN (own quote withdrawn), BID_CLOSED (deadline passed / failed) or NOT_SELECTED (another quotation chosen). */
async function alertStatus(transporterId, bookingId, status) {
  const row = await one('SELECT d.bid_id FROM booking_distribution_recipients r JOIN booking_distributions d ON d.id = r.distribution_id WHERE r.booking_id = :b AND r.transporter_id = :t AND d.bid_id IS NOT NULL ORDER BY r.id DESC LIMIT 1', { b: bookingId, t: transporterId });
  if (!row) return status;
  const bid = await bidRow(row.bid_id); const mine = await one('SELECT status FROM smart_quotations WHERE bid_id = :i AND transporter_id = :t', { i: bid.id, t: transporterId });
  if (mine && mine.status === 'WITHDRAWN') return 'WITHDRAWN';
  if (bid.status === BID.SELECTED) return 'NOT_SELECTED';
  if (['BID_CLOSED', 'BID_FAILED'].includes(bid.status) && !(mine && LIVE_QUOTE.includes(mine.status))) return 'BID_CLOSED';
  if (bid.status === BID.CANCELLED) return 'CANCELLED';
  return status;
}
/** Transporter-safe view of a bid: own quotation only, never competitors' prices or the customer's price. */
async function bidInfoFor(transporterId, bookingId) {
  const serviceType = await require('./LocalMoves').moveType(bookingId);
  const r = await one('SELECT r.distance_km, d.bid_id FROM booking_distribution_recipients r JOIN booking_distributions d ON d.id = r.distribution_id WHERE r.booking_id = :b AND r.transporter_id = :t AND r.eligible = :y AND d.bid_id IS NOT NULL ORDER BY r.id DESC LIMIT 1', { b: bookingId, t: transporterId, y: true });
  if (!r) throw err(404, 'Bid not found.');
  const bid = await bidRow(r.bid_id); const c = await cfg(); const mine = await one('SELECT * FROM smart_quotations WHERE (bid_id = :i OR (bid_id IS NULL AND booking_id = :bk)) AND transporter_id = :t ORDER BY id DESC', { i: bid.id, t: transporterId, bk: bookingId });
  const open = bid.status === BID.OPEN && !(bid.quote_deadline && new Date(bid.quote_deadline).getTime() < Date.now());
  const sel = bid.status === BID.SELECTED ? (Number(bid.selected_transporter_id) === Number(transporterId) ? 'SELECTED' : 'NOT_SELECTED') : null;
  const dl = bid.quote_deadline; const myq = mine ? { id: mine.id, status: mine.status, amount: Number(mine.amount), additional_charges: Number(mine.additional_charges || 0), total: Number(mine.total == null ? Number(mine.amount) : mine.total), currency: mine.currency, version: mine.version, earliest_pickup_at: mine.earliest_pickup_at, earliest_pickup: mine.earliest_pickup_at, delivery_hours: mine.delivery_hours, eta_days: mine.eta_days != null ? mine.eta_days : (mine.delivery_hours ? Math.ceil(mine.delivery_hours / 24) : null), vehicle_details: mine.vehicle_details, vehicle_capacity: mine.vehicle_capacity || null, comments: mine.comments || mine.terms, terms: mine.comments || mine.terms, submitted_at: mine.submitted_at || mine.created_at } : null;
  const fit = await SA.eligibleVehicles(transporterId, bookingId);
  return { service_type: serviceType, eligible_vehicles: fit, ...(await require('./VehicleClasses').bookingView(Number(bookingId))), bid_id: bid.id, booking_id: Number(bookingId), bid_status: bid.status, deadline: dl, bid_deadline: dl, distance_km: r.distance_km == null ? null : Math.round(Number(r.distance_km) * 10) / 10, status: bid.status, result: sel, radius_km: Number(bid.radius_km), quote_deadline: bid.quote_deadline, vehicle_type: bid.vehicle_type, min_capacity_kg: bid.min_capacity_kg == null ? null : Number(bid.min_capacity_kg), special_requirements: bid.special_requirements, notes: bid.notes, pickup_distance_km: r.distance_km == null ? null : Math.round(Number(r.distance_km) * 10) / 10,
    can_submit: open, can_edit: open && c.allow_edit, can_withdraw: open && c.allow_withdraw && !!mine && LIVE_QUOTE.includes(mine.status), my_quotation: myq };
}

// ── admin: comparison + atomic selection
async function comparison(bidId) {
  const capSel = (await hasCapacityCol()) ? 'sq.vehicle_capacity,' : 'NULL AS vehicle_capacity,';
  await expireBids(); const bid = await bidRow(bidId); const cq = await customerAcceptance(bid.booking_id);
  const rows = await q(`SELECT sq.id, sq.transporter_id, sq.status, sq.amount, COALESCE(sq.loading_charges, 0) loading_charges, COALESCE(sq.unloading_charges, 0) unloading_charges, COALESCE(sq.additional_charges, 0) additional_charges, COALESCE(sq.total, sq.amount + COALESCE(sq.additional_charges, 0)) grand_total, sq.currency, sq.eta_days, sq.delivery_hours, sq.earliest_pickup_at, sq.vehicle_details, ${capSel} COALESCE(sq.comments, sq.terms) comments, sq.version, COALESCE(sq.submitted_at, sq.created_at) submitted_at,
      t.name transporter_name, t.rating, t.status transporter_status, t.kyc_status,
      (SELECT r.distance_km FROM booking_distribution_recipients r WHERE r.booking_id = sq.booking_id AND r.transporter_id = sq.transporter_id AND r.eligible = :y ORDER BY r.id DESC LIMIT 1) distance_km,
      (SELECT COUNT(*) FROM booking_offers o WHERE o.transporter_id = sq.transporter_id AND o.booking_status = 'COMPLETED') completed_jobs
    FROM smart_quotations sq LEFT JOIN transporters t ON t.id = sq.transporter_id WHERE (sq.bid_id = :b OR (sq.bid_id IS NULL AND sq.booking_id = :bk)) ORDER BY grand_total ASC, sq.id ASC`, { b: bid.id, bk: bid.booking_id, y: true });
  const fleet = {}; for (const id of [...new Set(rows.map((x) => Number(x.transporter_id)).filter(Boolean))]) fleet[id] = Math.max(0, ...(await q('SELECT payload_kg, max_load_kg, capacity FROM vehicles WHERE transporter_id = :t AND deleted_at IS NULL', { t: id })).map((v) => SA.capacityKg(v)));   // payload / max load, else the capacity text ("5t")
  rows.forEach((x) => { x.max_capacity_kg = fleet[Number(x.transporter_id)] || 0; });
  const live = rows.filter((x) => [...LIVE_QUOTE, 'SELECTED'].includes(x.status)); const min = live.length ? Math.min(...live.map((x) => Number(x.grand_total))) : null;
  const price = cq.quotation ? Number(cq.quotation.amount) : null;
  const out = rows.map((x) => ({ ...x, amount: Number(x.amount), additional_charges: Number(x.additional_charges), total: Number(x.grand_total), grand_total: undefined, distance_km: x.distance_km == null ? null : Math.round(Number(x.distance_km) * 10) / 10, rating: x.rating == null ? null : Number(x.rating),
    verification: x.transporter_status === 'Active' && (!x.kyc_status || x.kyc_status === 'Approved') ? 'Verified' : 'Not verified', is_lowest: min != null && live.includes(x) && Number(x.grand_total) === min, margin_if_selected: price == null ? null : r2(price - Number(x.grand_total)) }));
  try {
    const ids = out.map((x) => Number(x.id)).filter((n) => n > 0);
    if (ids.length) {
      const vr = await q(`SELECT quotation_id, version, amount, additional_charges, total, snapshot, created_at FROM smart_quotation_versions WHERE quotation_id IN (${ids.join(',')}) ORDER BY version DESC`);
      const by = {};
      const bkc = await one('SELECT currency FROM bookings WHERE id = :b', { b: bid.booking_id }); const ZN = require('../support/Zone');
      for (const v of vr) { let sn = v.snapshot; if (typeof sn === 'string') { try { sn = JSON.parse(sn); } catch (e) { sn = {}; } }
        /* one instant: older revisions stored the typed local time without a zone */
        if (sn && sn.earliest_pickup_at) { const d = ZN.parseLocal(sn.earliest_pickup_at, bkc && bkc.currency); if (d) sn.earliest_pickup_at = d.toISOString(); } (by[v.quotation_id] = by[v.quotation_id] || []).push({ version: Number(v.version), amount: Number(v.amount), additional_charges: Number(v.additional_charges || 0), total: Number(v.total), snapshot: sn || {}, created_at: v.created_at }); }
      out.forEach((x) => {
        const vs = by[x.id] || []; x.versions = vs;   // newest first
        let cur = vs.length ? vs[0].version : null;
        // once selected, the quotation carries the price of the revision the admin chose (maybe an earlier one): that revision is the effective one
        if (x.status === 'SELECTED') { const m = vs.find((v) => Math.abs(v.total - Number(x.total)) < 0.005 && Math.abs(v.amount - Number(x.amount)) < 0.005); if (m) cur = m.version; }
        x.current_version = cur;
      });
    }
  } catch (e) { /* revision history is optional */ }
  const lowest = out.find((x) => x.is_lowest); const customerSelects = (await cfg()).customer_select;
  return { customer_selects: customerSelects, bid, customer_price: price, customer_currency: cq.quotation ? cq.quotation.currency : null, lowest_quotation_id: lowest ? lowest.id : null, note: customerSelects ? 'The lowest offer is highlighted as a comparison aid only. The customer selects the transporter in the app.' : 'The lowest offer is highlighted as a comparison aid only; the admin makes the final selection.', quotations: out };
}
async function select(bidId, b, ctx) {
  b = b || {}; const bid = await bidRow(bidId); const qid = Number(b.quotation_id); if (!(qid > 0)) throw err(422, 'Choose a quotation.', { quotation_id: 'Required.' });
  let sq = await one('SELECT * FROM smart_quotations WHERE id = :i', { i: qid }); if (!sq || Number(sq.bid_id) !== Number(bid.id)) throw err(404, 'That quotation does not belong to this bid.');
  if (bid.status === BID.SELECTED) { if (Number(bid.selected_quotation_id) === qid) return { already: true, ...(await comparison(bid.id)) }; throw err(409, 'A transporter was already selected for this bid.'); }   // retry after a network failure = same answer, no duplicate assignment
  assertTransition(bid.status, BID.SELECTED);
  if (!LIVE_QUOTE.includes(sq.status)) throw err(409, `A ${sq.status} quotation cannot be selected.`);
  // Optional: select an EARLIER revision of the same transporter's quotation (b.version). Its price/terms become the quotation's price, recorded in the history.
  let rev = null; const wantV = b.version == null || b.version === '' ? null : Number(b.version);
  if (wantV != null) {
    if (!(wantV >= 1)) throw err(422, 'Invalid revision.', { version: 'Invalid.' });
    if (wantV !== Number(sq.version || 1)) {
      const vr = await one('SELECT * FROM smart_quotation_versions WHERE quotation_id = :q AND version = :v', { q: qid, v: wantV }); if (!vr) throw err(404, 'That quotation revision was not found.');
      let sn = vr.snapshot; if (typeof sn === 'string') { try { sn = JSON.parse(sn); } catch (e) { sn = {}; } }
      rev = { version: wantV, amount: Number(vr.amount), additional: Number(vr.additional_charges || 0), total: Number(vr.total), sn: sn || {} };
      sq = { ...sq, amount: rev.amount, additional_charges: rev.additional, total: rev.total };
    }
  }
  // revalidate bid, booking, customer acceptance, transporter and vehicle availability
  const bk = await SA.bookingOf(bid.booking_id); if (/^cancel/i.test(String(bk.status || ''))) throw err(409, 'The booking is cancelled.');
  const conf = await cfg(); const cq = await customerAcceptance(bid.booking_id); const direct = conf.customer_select && !cq.accepted;   // direct = the accepted transporter quotation IS the customer fare
  if (!cq.accepted && !direct) throw err(409, 'The customer quotation is no longer accepted.');
  const override = String(b.override_reason || b.exception_reason || b.note || '').trim();
  if (direct && !(ctx && ctx.customer) && !override) throw err(422, 'The customer selects the transporter. An admin override needs a reason.', { override_reason: 'Required.' });
  const off0 = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: bid.booking_id }); if (off0 && Number(off0.transporter_id) > 0) throw err(409, 'A transporter is already assigned to this booking.');
  const tr = await one('SELECT * FROM transporters WHERE id = :i AND deleted_at IS NULL', { i: sq.transporter_id });
  if (!tr || tr.status !== 'Active' || (tr.kyc_status && tr.kyc_status !== 'Approved')) throw err(409, 'This transporter is no longer active and verified.');
  const why = await SA.vehicleGateDetail(tr.id, vehicleReq(bid, bk)); if (why) throw err(409, `This transporter has no suitable available vehicle (${why.code.replace(/_/g, ' ')}). ${why.detail}`);
  const payout = r2(Number(sq.total == null ? Number(sq.amount) + Number(sq.additional_charges || 0) : sq.total)); const price = direct ? payout : r2(Number(cq.quotation.amount));
  const pr = await one('SELECT tax_rate, currency FROM booking_pricing WHERE booking_id = :b AND is_current = :c', { b: bid.booking_id, c: true }); const rate = !direct && pr ? Number(pr.tax_rate || 0) : 0; const tax = rate > 0 ? r2(price - price / (1 + rate / 100)) : 0;
  const net = price - tax; const margin = r2(net - payout); const mpct = net > 0 ? r2((margin / net) * 100) : 0; const cf = await SA.settings();
  const below = !direct && (margin < 0 || mpct < cf.min_margin_pct); if (below && !String(b.exception_reason || '').trim()) throw err(422, 'This transporter cost is above the customer price net of tax (or under the minimum margin). Record an authorised exception reason to select it.', { exception_reason: 'Exception reason required.' });
  const policy = !direct && cf.payment_policy === 'ADVANCE' ? 'ADVANCE' : 'FULL'; const advance = policy === 'ADVANCE' ? r2((price * cf.advance_pct) / 100) : 0; const cur = String(sq.currency || (pr && pr.currency) || bk.currency || 'XAF').toUpperCase().slice(0, 3);
  const w = who(ctx); const revTag = rev ? `Revision v${rev.version} selected (total ${payout})` : null; const note = [b.note ? String(b.note) : null, revTag].filter(Boolean).join(' - ').slice(0, 255) || null; const t0 = now(); const hasCap = rev ? await hasCapacityCol() : false;
  await sequelize.transaction(async (t) => {
    const n = await guarded("UPDATE transporter_bids SET status = 'TRANSPORTER_SELECTED', selected_quotation_id = :q, selected_transporter_id = :tr, selected_at = :n, selected_by = :u, selection_note = :no, closed_at = COALESCE(closed_at, :n), updated_at = :n WHERE id = :id AND status IN ('BID_OPEN','BID_CLOSED')", { q: qid, tr: sq.transporter_id, n: t0, u: w.id, no: note, id: bid.id }, t);
    if (!n) throw err(409, 'Another admin already selected a transporter for this bid (or its state changed). Reload and review.');
    await run("UPDATE smart_quotations SET status = 'NOT_SELECTED', updated_at = :n WHERE bid_id = :i AND id <> :q AND status IN ('SUBMITTED','UNDER_REVIEW','SHORTLISTED')", { n: t0, i: bid.id, q: qid }, t);
    await run("UPDATE smart_quotations SET status = 'SELECTED', updated_at = :n WHERE id = :q", { n: t0, q: qid }, t);
    if (rev) {   // the chosen revision becomes the quotation's effective price and terms (the other revisions stay in smart_quotation_versions)
      const sn = rev.sn; const patch = { a: rev.amount, ad: rev.additional, tot: rev.total, vd: sn.vehicle_details || null, ep: sn.earliest_pickup_at ? require('../support/Zone').parseLocal(sn.earliest_pickup_at, bk.currency) : null, dh: sn.delivery_hours == null ? null : Number(sn.delivery_hours), cm: sn.comments ? String(sn.comments).slice(0, 500) : null, vc: sn.vehicle_capacity || null, n: t0, id: qid };
      await run(`UPDATE smart_quotations SET amount = :a, additional_charges = :ad, total = :tot, vehicle_details = :vd, earliest_pickup_at = :ep, delivery_hours = :dh, comments = :cm,${hasCap ? ' vehicle_capacity = :vc,' : ''} updated_at = :n WHERE id = :id`, patch, t);
    }
    const vals = { b: bid.booking_id, q: qid, t: sq.transporter_id, p: price, po: payout, tx: tax, ma: margin, mp: mpct, ex: below ? String(b.exception_reason).slice(0, 255) : null, pol: policy, adv: advance, u: w.id, n: t0, cu: cur, no: note };
    if (direct) { const s = await require('./Earnings').snapshot(bid.booking_id, sq.transporter_id, qid, price, cur, t); vals.po = s.net; vals.ma = s.commission; vals.mp = s.percent; }
    if (off0) await run("UPDATE booking_offers SET quotation_id = :q, transporter_id = :t, customer_price = :p, transporter_payout = :po, tax_amount = :tx, margin_amount = :ma, margin_pct = :mp, exception_reason = :ex, payment_policy = :pol, advance_amount = :adv, approved_by = :u, currency = :cu, valid_until = NULL, customer_status = 'ACCEPTED', booking_status = 'TRANSPORTER_ASSIGNED', accepted_at = COALESCE(accepted_at, :n), transporter_accepted_at = :n, acceptance_source = 'admin_bid', acceptance_note = :no, vehicle_id = NULL, driver_id = NULL, updated_at = :n WHERE booking_id = :b", vals, t);
    else await run("INSERT INTO booking_offers (booking_id, quotation_id, transporter_id, customer_price, transporter_payout, tax_amount, margin_amount, margin_pct, exception_reason, payment_policy, advance_amount, approved_by, currency, customer_status, booking_status, accepted_at, transporter_accepted_at, acceptance_source, acceptance_note, created_at, updated_at) VALUES (:b,:q,:t,:p,:po,:tx,:ma,:mp,:ex,:pol,:adv,:u,:cu,'ACCEPTED','TRANSPORTER_ASSIGNED',:n,:n,'admin_bid',:no,:n,:n)", vals, t);
    if (direct) {
      await run("UPDATE booking_offers SET booking_status = 'WAITING_FOR_PAYMENT', customer_status = 'ACCEPTED', partner_confirmed_at = NULL, transporter_accepted_at = NULL, acceptance_source = :src WHERE booking_id = :b", { src: ctx && ctx.customer ? 'customer' : 'admin_override', b: bid.booking_id }, t);
      await run("UPDATE bookings SET amount = :a, currency = :c, status = 'Approved', updated_at = :n WHERE id = :b", { a: price, c: cur, n: t0, b: bid.booking_id }, t);
      await run("UPDATE booking_pricing SET freight = :a, loading = 0, unloading = 0, handling = 0, insurance = 0, additional = 0, discount = 0, tax_rate = 0, tax = 0, total = :a, currency = :c, source = 'quotation', updated_at = :n WHERE booking_id = :b AND is_current = :y", { a: price, c: cur, n: t0, b: bid.booking_id, y: true }, t);
    }
    await run("UPDATE booking_distribution_recipients SET status = 'ACCEPTED', updated_at = :n WHERE booking_id = :b AND transporter_id = :t AND eligible = :y AND status NOT IN ('CANCELLED','EXPIRED')", { n: t0, b: bid.booking_id, t: sq.transporter_id, y: true }, t);
    await SA.closeOthers(bid.booking_id, sq.transporter_id, t);
    await run('INSERT INTO pricing_audit_logs (booking_id, action, old_price, new_price, old_payout, new_payout, reason, admin_id, created_at, updated_at) VALUES (:b,:a,NULL,:p,NULL,:po,:r,:u,:n,:n)', { b: bid.booking_id, a: 'bid_selected', p: price, po: payout, r: note || (below ? String(b.exception_reason).slice(0, 255) : null), u: w.id, n: t0 }, t);
    await hist(bid.booking_id, 'Transporter selected', bid.status, 'TRANSPORTER_SELECTED', `${tr.name}: total ${payout}${note ? ' - ' + note : ''}`, ctx, t);
    await hist(bid.booking_id, 'Transporter assigned to booking', 'TRANSPORTER_SELECTED', 'TRANSPORTER_ASSIGNED', tr.name, ctx, t);
  });
  let assigned = null; try { assigned = await require('./Dispatch').autoAssignForBooking(bid.booking_id, {}); } catch (e) { console.error('[bidding] dispatch auto-assign failed:', e && e.message); }
  SA.notifyPartner(sq.transporter_id, 'Your quotation was selected', `Your quotation for booking ${bk.number} (${bk.origin} to ${bk.destination}) was selected${rev ? ` at your revision v${rev.version} price (total ${payout})` : ''}. ${direct ? 'Confirm or reject the assignment in the app.' : 'Assign a vehicle and driver in the app.'}`, { notification_type: 'quotation_selected', booking_id: bid.booking_id });
  for (const x of await q("SELECT DISTINCT transporter_id FROM smart_quotations WHERE bid_id = :i AND status = 'NOT_SELECTED'", { i: bid.id })) SA.notifyPartner(x.transporter_id, 'Quotation not selected', `Another quotation was chosen for booking ${bk.number}.`, { notification_type: 'quotation_rejected', booking_id: bid.booking_id });
  SA.tellCustomer(bid.booking_id, 'TRANSPORTER_ASSIGNED', 'Transporter assigned', 'A transporter has been assigned to booking {n}.');
  await SA.notifyAdmins('Transporter assigned', `${tr.name} was selected and assigned to booking ${bk.number}.`, bid.booking_id);
  return { ...(await comparison(bid.id)), assigned: !!assigned, dispatch_job_id: assigned ? assigned.job_id : null, lifecycle: await lifecycle(bid.booking_id) };
}
const clearPrice = (bookingId, t) => run("UPDATE booking_pricing SET freight = 0, total = 0, updated_at = :n WHERE booking_id = :b AND is_current = :y AND source = 'quotation'", { n: now(), b: bookingId, y: true }, t);
/** Admin-controlled re-bid: the selected transporter cannot fulfil (before pickup). Releases the assignment and cancels the bid so a new one can be created. */
async function rebid(bookingId, b, ctx) {
  const reason = String((b || {}).reason || '').trim(); if (!reason) throw err(422, 'A reason is required.', { reason: 'Required.' });
  const bid = await latestBid(bookingId); if (!bid || bid.status !== BID.SELECTED) throw err(409, 'There is no assigned bid to re-bid.');
  const off = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: bookingId }); if (!off || !['TRANSPORTER_ASSIGNED', 'WAITING_FOR_PAYMENT', 'CONFIRMED', 'VEHICLE_ASSIGNED', 'DRIVER_ASSIGNED'].includes(off.booking_status)) throw err(409, `The trip is already ${off ? off.booking_status : 'unassigned'}; it can no longer be re-bid. Use Reassign instead.`);
  const prev = Number(off.transporter_id); const E = require('./Earnings'); const flow = !!(await E.snapshotOf(bookingId));
  if (flow && Number(off.paid_amount) > 0) throw err(409, 'The customer has already paid. Refund the payment and cancel the booking instead of re-bidding.');
  await sequelize.transaction(async (t) => {
    const n = await guarded("UPDATE transporter_bids SET status = 'BID_CANCELLED', closed_at = :n, selection_note = :r, updated_at = :n WHERE id = :id AND status = 'TRANSPORTER_SELECTED'", { n: now(), r: reason.slice(0, 255), id: bid.id }, t); if (!n) throw err(409, 'The bid changed. Reload and retry.');
    await run("UPDATE smart_quotations SET status = 'WITHDRAWN', updated_at = :n WHERE bid_id = :i AND status = 'SELECTED'", { n: now(), i: bid.id }, t);
    await run("UPDATE booking_offers SET transporter_id = 0, vehicle_id = NULL, driver_id = NULL, quotation_id = NULL, transporter_payout = 0, margin_amount = 0, margin_pct = 0, customer_status = 'NONE', booking_status = 'WAITING_FOR_QUOTATIONS', acceptance_source = NULL, transporter_accepted_at = NULL, updated_at = :n WHERE booking_id = :b", { n: now(), b: bookingId }, t);
    if (flow) { await E.voidSnapshot(bookingId, t); await clearPrice(bookingId, t); await run("UPDATE bookings SET amount = 0, status = 'Submitted', updated_at = :n WHERE id = :b", { n: now(), b: bookingId }, t); }
    await hist(bookingId, 'Re-bid requested', 'TRANSPORTER_ASSIGNED', 'BID_CANCELLED', reason, ctx, t);
  });
  const bk = await SA.bookingOf(bookingId); SA.notifyPartner(prev, 'Assignment released', `Booking ${bk.number} was released from your assignment.`, { notification_type: 'booking_reassigned', booking_id: bookingId });
  return bookingState(bookingId);
}

async function list(f) {
  f = f || {}; const w = []; const rep = {}; if (f.status) { w.push('tb.status = :s'); rep.s = f.status; } if (f.booking_id) { w.push('tb.booking_id = :b'); rep.b = f.booking_id; }
  return q(`SELECT tb.*, b.number booking_number, b.origin, b.destination, (SELECT COUNT(*) FROM smart_quotations sq WHERE sq.bid_id = tb.id AND sq.status IN ('SUBMITTED','UNDER_REVIEW','SHORTLISTED','SELECTED')) quotations FROM transporter_bids tb JOIN bookings b ON b.id = tb.booking_id ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY tb.id DESC LIMIT 200`, rep);
}
async function detail(bidId) { return { bid: await bidRow(bidId), ...(await comparison(bidId)), distribution: await SA.distributionOf((await bidRow(bidId)).booking_id) }; }
async function history(bookingId) { return q("SELECT id, action, from_status, to_status, remarks, user_name, user_role, created_at FROM booking_status_history WHERE booking_id = :b AND kind = 'bid' ORDER BY id", { b: bookingId }); }

// ── customer-driven flow
/** Domestic goods transport goes straight to transporter bidding; parcel, warehousing, international and cross-border keep their own pricing. */
async function usesCustomerSelection(svc, crossBorder) {
  if (!svc || crossBorder || svc.group === 'international' || ['parcel_express', 'express_courier', 'warehousing'].includes(svc.id)) return false;
  return (await cfg()).customer_select;
}
/** After a booking is created: publish the bid to eligible transporters (default 90 km). Never fails the booking. */
async function autoPublish(bookingId) {
  try {
    const bid = await createBid(bookingId, { publish: true }, null);
    if (bid && bid.zero_matches) SA.tellCustomer(bookingId, 'NO_TRANSPORTER', 'No transporter found yet', 'No transporter is available near the pickup of booking {n} yet. Our team has been informed.');
    return bid;
  } catch (e) {
    console.error('[bidding] auto publish failed', bookingId, e.message);
    await SA.notifyAdmins('Transporter discovery failed', e.message, bookingId);
    SA.tellCustomer(bookingId, 'NO_TRANSPORTER', 'Searching for transporters', 'We could not start the transporter search for booking {n}. Our team has been informed.');
  }
}
async function ownBooking(bookingId, customerId) { const bk = await SA.bookingOf(bookingId); if (String(bk.customer_id) !== String(customerId)) throw err(404, 'Booking not found.'); return bk; }
const quoteExpired = (bid, hours) => !!(bid.quote_deadline && new Date(bid.quote_deadline).getTime() + hours * 3600000 < Date.now());   // selectable for one more bidding window after the deadline
/** Customer comparison view: prices and services only; never commission, payout or margin. */
async function customerQuotes(bookingId, customerId, sort) {
  await ownBooking(bookingId, customerId); const bid = await latestBid(bookingId); const c = await cfg();
  if (!bid) return { booking_id: Number(bookingId), status: 'SEARCHING_TRANSPORTERS', quotations: [] };
  const cmp = await comparison(bid.id); const expired = quoteExpired(cmp.bid, c.quote_hours);
  // partner_confirmed_at is what the payment step checks, so the list and Pay now always agree
  const off = await one('SELECT partner_confirmed_at FROM booking_offers WHERE booking_id = :b', { b: bookingId }); const confirmed = !!(off && off.partner_confirmed_at);
  const stateOf = (x) => (x.status !== 'SELECTED' ? 'submitted' : confirmed ? 'confirmed' : 'selected');
  const list = cmp.quotations.filter((x) => [...LIVE_QUOTE, 'SELECTED'].includes(x.status)).map((x) => ({ quotation_id: x.id, transporter_name: x.transporter_name, verification: x.verification, rating: x.rating, completed_jobs: Number(x.completed_jobs), distance_km: x.distance_km,
    vehicle_details: x.vehicle_details, vehicle_capacity: x.vehicle_capacity, transportation_charges: x.amount, loading_charges: Number(x.loading_charges), unloading_charges: Number(x.unloading_charges), additional_charges: x.additional_charges, total: x.total, currency: x.currency,
    estimated_pickup_at: x.earliest_pickup_at, estimated_delivery_hours: x.delivery_hours, remarks: x.comments,
    earliest_pickup_at: x.earliest_pickup_at, eta_days: x.eta_days != null ? Number(x.eta_days) : (x.delivery_hours != null ? Math.ceil(x.delivery_hours / 24) : null), terms: x.comments, submitted_at: x.submitted_at, selected: x.status === 'SELECTED', status: stateOf(x), confirmed: x.status === 'SELECTED' && confirmed, can_select: !expired && ['BID_OPEN', 'BID_CLOSED'].includes(cmp.bid.status) }));
  const by = { rating: (a, b) => (b.rating || 0) - (a.rating || 0), delivery: (a, b) => (a.estimated_delivery_hours ?? 1e9) - (b.estimated_delivery_hours ?? 1e9), price: (a, b) => a.total - b.total }[sort] || ((a, b) => a.total - b.total);
  return { booking_id: Number(bookingId), status: confirmed && cmp.bid.status === BID.SELECTED ? 'CONFIRMED' : cmp.bid.status, quote_deadline: cmp.bid.quote_deadline, expired, quotations: list.sort(by) };
}
async function customerSelect(bookingId, customerId, quotationId, ctx) {
  await ownBooking(bookingId, customerId); const c = await cfg(); const bid = await latestBid(bookingId);
  if (!c.customer_select || !bid || (await customerAcceptance(bookingId)).accepted) throw err(409, 'There are no transporter quotations to choose from on this booking.');
  if (bid.status !== BID.SELECTED && quoteExpired(bid, c.quote_hours)) throw err(409, 'These quotations have expired.');
  await select(bid.id, { quotation_id: quotationId }, { ...ctx, customer: true });
  const s = await require('./Earnings').snapshotOf(bookingId);
  return { booking_id: Number(bookingId), quotation_id: Number(quotationId), fare: s ? Number(s.fare) : null, currency: s ? s.currency : null, next_step: 'Wait for the transporter to confirm, then pay.' };
}
async function flowOffer(transporterId, bookingId) {
  const o = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: bookingId });
  if (!o || String(o.transporter_id) !== String(transporterId) || !(await require('./Earnings').snapshotOf(bookingId))) throw err(404, 'Booking not found.');
  return o;
}
async function confirmAssignment(transporterId, bookingId) {
  const o = await flowOffer(transporterId, bookingId);
  if (!o.partner_confirmed_at) {
    await run('UPDATE booking_offers SET partner_confirmed_at = :n, transporter_accepted_at = :n, updated_at = :n WHERE booking_id = :b', { n: now(), b: bookingId });
    await hist(bookingId, 'Transporter confirmed the assignment', null, null, null, null);
    SA.tellCustomer(bookingId, 'WAITING_FOR_PAYMENT', 'Transporter confirmed', 'Your transporter confirmed booking {n}. Please pay to continue.');
    await SA.notifyAdmins('Transporter confirmed', 'The selected transporter confirmed availability.', bookingId);
  }
  return { booking_id: Number(bookingId), confirmed: true };
}
/** Transporter cannot take the job (before payment): the other quotations become selectable again; nobody is picked automatically. */
async function rejectAssignment(transporterId, bookingId, reason) {
  const o = await flowOffer(transporterId, bookingId); reason = String(reason || '').trim(); if (!reason) throw err(422, 'A reason is required.', { reason: 'Required.' });
  if (Number(o.paid_amount) > 0) throw err(409, 'The customer has already paid. Contact ASHIA support.');
  const bid = await latestBid(bookingId);
  await sequelize.transaction(async (t) => {
    const n = await guarded("UPDATE transporter_bids SET status = 'BID_CLOSED', selected_quotation_id = NULL, selected_transporter_id = NULL, selected_at = NULL, updated_at = :n WHERE id = :id AND status = 'TRANSPORTER_SELECTED'", { n: now(), id: bid.id }, t);
    if (!n) throw err(409, 'The booking changed. Reload and retry.');
    await run("UPDATE smart_quotations SET status = 'WITHDRAWN', updated_at = :n WHERE bid_id = :i AND transporter_id = :t", { n: now(), i: bid.id, t: transporterId }, t);
    await run("UPDATE smart_quotations SET status = 'SUBMITTED', updated_at = :n WHERE bid_id = :i AND status = 'NOT_SELECTED'", { n: now(), i: bid.id }, t);
    await run("UPDATE booking_offers SET transporter_id = 0, vehicle_id = NULL, driver_id = NULL, quotation_id = NULL, transporter_payout = 0, margin_amount = 0, margin_pct = 0, customer_status = 'NONE', booking_status = 'WAITING_FOR_QUOTATIONS', acceptance_source = NULL, transporter_accepted_at = NULL, partner_confirmed_at = NULL, updated_at = :n WHERE booking_id = :b", { n: now(), b: bookingId }, t);
    await run("UPDATE bookings SET amount = 0, status = 'Submitted', updated_at = :n WHERE id = :b", { n: now(), b: bookingId }, t);
    await require('./Earnings').voidSnapshot(bookingId, t);
    await clearPrice(bookingId, t);
    await hist(bookingId, 'Transporter rejected the assignment', 'TRANSPORTER_SELECTED', 'BID_CLOSED', reason, null, t);
  });
  SA.tellCustomer(bookingId, 'TRANSPORTER_REJECTED', 'Transporter unavailable', 'The transporter you chose cannot take booking {n}. Please choose another quotation.');
  await SA.notifyAdmins('Transporter rejected the assignment', reason, bookingId);
  return { booking_id: Number(bookingId), rejected: true };
}

module.exports = { widenLocal, latestBid, vehicleReq, republishUnalerted, usesCustomerSelection, autoPublish, customerQuotes, customerSelect, confirmAssignment, rejectAssignment, revisionFor, alertStatus, BID, TRANSITIONS, isRequired, cfg, saveConfig, customerAcceptance, customerQuotations, lifecycle, bookingState, createBid, publish, cancelBid, onBookingCancelled, expireBids, preSubmit, postSubmit, preWithdraw, bidInfoFor, comparison, select, rebid, list, detail, history, latestBid };
