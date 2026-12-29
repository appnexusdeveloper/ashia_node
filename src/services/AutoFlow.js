'use strict';
/**
 * Items 119-125: domestic road goods and household bookings run without admin approval when the `road_flow_mode` setting is "auto".
 * Flow: submit -> transporters alerted -> quotations -> customer selects -> transporter confirms -> customer pays -> vehicle and driver
 * -> trip -> proof of delivery -> completed. Admin watches, gets a "Needs attention" list, and can override with a reason.
 * International, parcel and warehousing bookings never match. KYC, documents, withdrawals, refunds and disputes stay with admin.
 */
const { sequelize } = require('../models');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const one = async (sql, r) => (await q(sql, r))[0] || null;
const err = (status, message, errors) => Object.assign(new Error(message), { status, errors });
const ROAD_SERVICES = ['Road Freight FTL', 'Road Freight LTL'];
const HOUR = 3600000;

async function mode() {
  const r = await one("SELECT value FROM smart_alert_settings WHERE name = 'road_flow_mode'").catch(() => null);
  return r && r.value === 'admin' ? 'admin' : 'auto';
}
async function enabled() { return (await mode()) === 'auto' && (await require('./Bidding').cfg()).customer_select; }

/** A road goods / household booking that went to transporters and is in the auto flow. */
async function isAuto(bookingId) {
  try {
    if (!bookingId || !(await enabled())) return false;
    const b = await one('SELECT * FROM bookings WHERE id = :i', { i: bookingId });
    if (!b || b.booking_type === 'International Freight' || b.corridor_id) return false;
    if (b.load_kind !== 'household' && !ROAD_SERVICES.includes(b.service)) return false;
    return !!(await one('SELECT id FROM transporter_bids WHERE booking_id = :b LIMIT 1', { b: bookingId }));
  } catch (e) { console.error('[auto-flow] check failed', bookingId, e.message); return false; }
}
async function isAutoShipment(shipmentId) {
  if (!shipmentId) return false;
  const s = await one('SELECT booking_id FROM shipments WHERE id = :i', { i: shipmentId });
  return !!s && isAuto(s.booking_id);
}
/** For admin routes that belong to the approval flow only. */
async function refuseInAuto(bookingId, what) {
  if (await isAuto(bookingId)) throw err(409, `${what} is not part of this booking: road bookings run automatically. Use "Admin override" on the booking page.`);
}

/** Automatic checks that replace the dispatch approval: documents valid, vehicle and driver active. Throws a message for the transporter. */
async function tripCheck(vehicleId, driverId) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const gone = (d) => !!d && new Date(d).getTime() < today.getTime();
  const off = (s) => /suspend|inactive|block|reject|maintenance|retired/i.test(String(s || ''));
  const problems = {};
  if (vehicleId) {
    const v = await one('SELECT * FROM vehicles WHERE id = :i AND deleted_at IS NULL', { i: vehicleId });
    const bad = [];
    if (!v) bad.push('the vehicle no longer exists');
    else {
      if (v.verification_status !== 'Verified') bad.push('the vehicle is not verified by ASHIA');
      if (off(v.status)) bad.push(`the vehicle is ${v.status}`);
      if (gone(v.insurance_expiry)) bad.push('the vehicle insurance has expired');
      if (gone(v.fitness_expiry)) bad.push('the vehicle fitness certificate has expired');
    }
    if (bad.length) problems.vehicle_id = bad.join(', ');
  }
  if (driverId) {
    const d = await one('SELECT * FROM drivers WHERE id = :i AND deleted_at IS NULL', { i: driverId });
    const bad = [];
    if (!d) bad.push('the driver no longer exists');
    else {
      if (d.verification_status !== 'Verified') bad.push('the driver is not verified by ASHIA');
      if (off(d.status)) bad.push(`the driver is ${d.status}`);
      if (gone(d.licence_expiry || d.license_expiry)) bad.push('the driving licence has expired');
    }
    if (bad.length) problems.driver_id = bad.join(', ');
  }
  const all = Object.values(problems);
  if (all.length) throw err(422, `This trip cannot continue: ${all.join(', ')}. Update the documents or choose another vehicle / driver.`, problems);
}

const HOLD_HOURS = 48;
const HELD = 'Earnings held for 48 hours';
/** 127: anything the customer raised about this booking (complaint, claim, support ticket or payment dispute). Such bookings are never released automatically. */
async function customerIssue(bookingId) {
  const b = await one('SELECT customer_id, created_at FROM bookings WHERE id = :b', { b: bookingId });
  const ships = 'SELECT id FROM shipments WHERE booking_id = :b';
  if (await one(`SELECT id FROM complaints WHERE deleted_at IS NULL AND shipment_id IN (${ships}) LIMIT 1`, { b: bookingId })) return 'complaint';
  if (await one(`SELECT id FROM claims WHERE deleted_at IS NULL AND shipment_id IN (${ships}) LIMIT 1`, { b: bookingId })) return 'claim';
  if (await one(`SELECT id FROM tickets WHERE deleted_at IS NULL AND customer_id = :c AND shipment_id IN (${ships}) LIMIT 1`, { b: bookingId, c: b.customer_id })) return 'support ticket';
  for (const [table, label] of [['complaints', 'complaint'], ['claims', 'claim']]) if (await one(`SELECT id FROM ${table} WHERE deleted_at IS NULL AND booking_id = :b LIMIT 1`, { b: bookingId }).catch(() => null)) return label;
  const byBooking = await one('SELECT id FROM tickets WHERE deleted_at IS NULL AND customer_id = :c AND booking_id = :b LIMIT 1', { b: bookingId, c: b.customer_id }).catch(() => null);   // column is absent on some databases
  if (byBooking) return 'support ticket';
  if (await one("SELECT id FROM tickets WHERE deleted_at IS NULL AND customer_id = :c AND subject LIKE 'Payment dispute %' AND status NOT IN ('Closed','Resolved') LIMIT 1", { c: b.customer_id })) return 'payment dispute';
  return null;
}
/** 127: release once 48 hours have passed since the proof of delivery and the customer raised nothing. */
async function releaseIfDue(bookingId) {
  try {
    const o = await one('SELECT booking_status, payout_status FROM booking_offers WHERE booking_id = :b', { b: bookingId });
    if (!o || o.booking_status !== 'COMPLETED' || o.payout_status !== 'PENDING') return false;
    const h = await one('SELECT created_at FROM booking_status_history WHERE booking_id = :b AND action = :a ORDER BY id LIMIT 1', { b: bookingId, a: HELD });
    if (!h || Date.now() - new Date(h.created_at).getTime() < HOLD_HOURS * HOUR) return false;
    if (await customerIssue(bookingId)) return false;   // listed under "Needs attention" for an admin decision
    await require('./SmartAlert').payoutAction(bookingId, 'verify_delivery', {});
    await run("INSERT INTO booking_status_history (booking_id, kind, action, remarks, user_name, user_role, created_at) VALUES (:b,'assignment','Earnings released automatically','48 hours passed with no complaint or dispute.','System','system',:n)", { b: bookingId, n: new Date() });
    return true;
  } catch (e) { console.error('[auto-flow] release not done', bookingId, e.message); return false; }
}

/** Delivered + proof of delivery => completed. The earnings stay pending for 48 hours (127). A dispute (payout on hold) or a rejected proof stops it. */
async function completeAfterPod(bookingId) {
  try {
    if (!(await isAuto(bookingId))) return false;
    const o = await one('SELECT booking_status, payout_status FROM booking_offers WHERE booking_id = :b', { b: bookingId });
    if (!o || o.booking_status !== 'DELIVERED' || o.payout_status === 'ON_HOLD') return false;
    const driverPod = await one("SELECT r.id FROM driver_records r JOIN dispatches d ON d.id = r.dispatch_id JOIN shipments s ON s.id = d.shipment_id WHERE s.booking_id = :b AND r.kind = 'pod' AND r.status <> 'rejected' LIMIT 1", { b: bookingId });
    const uploaded = await one("SELECT id FROM shipments WHERE booking_id = :b AND pod_path IS NOT NULL AND pod_path <> ''", { b: bookingId });
    if (!driverPod && !uploaded) return false;
    await run("UPDATE booking_offers SET booking_status = 'COMPLETED', updated_at = :n WHERE booking_id = :b AND booking_status = 'DELIVERED'", { b: bookingId, n: new Date() });
    await run("INSERT INTO booking_status_history (booking_id, kind, action, remarks, user_name, user_role, created_at) VALUES (:b,'assignment',:a,'Booking completed: proof of delivery received.','System','system',:n)", { b: bookingId, a: HELD, n: new Date() });
    return true;
  } catch (e) { console.error('[auto-flow] completion not done', bookingId, e.message); return false; }
}
async function sweepDelivered() {
  if (!(await enabled())) return;
  for (const x of await q("SELECT booking_id FROM booking_offers WHERE booking_status = 'DELIVERED' ORDER BY updated_at DESC LIMIT 100")) await completeAfterPod(x.booking_id);
  for (const x of await q("SELECT booking_id FROM booking_offers WHERE booking_status = 'COMPLETED' AND payout_status = 'PENDING' ORDER BY updated_at LIMIT 200")) await releaseIfDue(x.booking_id);
}

/** The only bookings admin has to act on. */
async function attention() {
  const out = []; const t = Date.now();
  const age = (d) => (d ? (t - new Date(d).getTime()) / HOUR : 0);
  const rows = await q(`SELECT b.id, b.number, b.origin, b.destination, b.pickup_date, o.booking_status, o.partner_confirmed_at, o.payout_status, o.hold_reason, o.updated_at offer_updated, o.transporter_id
    FROM bookings b LEFT JOIN booking_offers o ON o.booking_id = b.id
    WHERE b.deleted_at IS NULL AND b.status NOT IN ('Cancelled','Rejected','Closed','Draft') AND EXISTS (SELECT 1 FROM transporter_bids tb WHERE tb.booking_id = b.id)
    ORDER BY b.id DESC LIMIT 300`);
  for (const b of rows) {
    if (!(await isAuto(b.id))) continue;
    const add = (code, text) => out.push({ booking_id: Number(b.id), number: b.number, route: `${b.origin} to ${b.destination}`, code, text });
    const st = b.booking_status || null; const awarded = Number(b.transporter_id) > 0;
    if (b.payout_status === 'ON_HOLD' && st !== 'CANCELLED') add('dispute', `Dispute or claim: payout on hold${b.hold_reason ? ` (${b.hold_reason})` : ''}.`);
    if (st === 'COMPLETED' && b.payout_status === 'PENDING') { const why = await customerIssue(b.id).catch(() => null); if (why) add('earnings_held', `Earnings held: the customer raised a ${why}. Release them with Admin override once it is settled.`); }
    if (['COMPLETED', 'CANCELLED'].includes(st)) continue;
    if (!awarded) {
      const bid = await one('SELECT id, status, quote_deadline FROM transporter_bids WHERE booking_id = :b ORDER BY seq DESC LIMIT 1', { b: b.id });
      if (bid && bid.status === 'NO_ELIGIBLE_TRANSPORTERS') add('no_transporter', 'No eligible transporter near the pickup.');
      else if (bid && ['BID_OPEN', 'BID_FAILED'].includes(bid.status) && bid.quote_deadline && new Date(bid.quote_deadline).getTime() < t) {
        const n = await one("SELECT COUNT(*) n FROM smart_quotations WHERE bid_id = :i AND status IN ('SUBMITTED','UNDER_REVIEW','SHORTLISTED')", { i: bid.id });
        if (!Number(n.n)) add('no_quotation', 'No quotation before the deadline.');
      }
    }
    if (st === 'WAITING_FOR_PAYMENT' && !b.partner_confirmed_at && age(b.offer_updated) > 2) add('not_confirmed', 'The selected transporter has not confirmed.');
    else if (st === 'WAITING_FOR_PAYMENT' && b.partner_confirmed_at && age(b.partner_confirmed_at) > 24) add('payment_pending', 'Payment is still pending after 24 hours.');
    const failed = await one("SELECT id FROM offer_payments WHERE booking_id = :b AND status = 'FAILED' AND NOT EXISTS (SELECT 1 FROM offer_payments p2 WHERE p2.booking_id = :b AND p2.status = 'VERIFIED') LIMIT 1", { b: b.id }).catch(() => null);
    if (failed) add('payment_failed', 'A payment failed.');
    const today = new Date().toISOString().slice(0, 10);
    const pickup = b.pickup_date ? new Date(b.pickup_date).toISOString().slice(0, 10) : null;
    if (pickup && pickup < today && !['PICKED_UP', 'IN_TRANSIT', 'DELIVERED'].includes(st)) add('pickup_overdue', `Pickup was due on ${pickup}.`);
    if (['PICKED_UP', 'IN_TRANSIT'].includes(st)) {
      const j = await one('SELECT j.status FROM dispatch_jobs j JOIN shipments s ON s.id = j.shipment_id WHERE s.booking_id = :b ORDER BY j.id DESC LIMIT 1', { b: b.id }).catch(() => null);
      if (j && j.status === 'Delayed') add('delayed', 'The trip is marked delayed.');
      const live = await require('./FleetGeo').liveForBooking(b.id, { customer: true }).catch(() => null);
      if (live && live.age_seconds != null && live.age_seconds > 2 * 3600) add('gps_stopped', `No GPS position for ${Math.round(live.age_seconds / 3600)} hours.`);
    }
    if (st === 'DELIVERED') {
      const bad = await one("SELECT r.id FROM driver_records r JOIN dispatches d ON d.id = r.dispatch_id JOIN shipments s ON s.id = d.shipment_id WHERE s.booking_id = :b AND r.kind = 'pod' AND r.status = 'rejected' LIMIT 1", { b: b.id }).catch(() => null);
      if (bad) add('pod_rejected', 'The proof of delivery was rejected.');
    }
  }
  return out;
}

/** Read-only timeline for the booking page. */
async function monitor(bookingId) {
  if (!(await isAuto(bookingId))) return { auto: false };
  const Bd = require('./Bidding'); const SA = require('./SmartAlert');
  const bid = await Bd.latestBid(bookingId);
  const cmp = bid ? await Bd.comparison(bid.id) : null;
  const o = await one(`SELECT o.*, t.name transporter_name, v.plate, d.name driver_name, d.phone driver_phone FROM booking_offers o LEFT JOIN transporters t ON t.id = o.transporter_id
    LEFT JOIN vehicles v ON v.id = o.vehicle_id LEFT JOIN drivers d ON d.id = o.driver_id WHERE o.booking_id = :b`, { b: bookingId });
  const live = await require('./FleetGeo').liveForBooking(bookingId, { customer: true }).catch(() => null);
  const pod = await one("SELECT r.status, r.created_at FROM driver_records r JOIN dispatches d ON d.id = r.dispatch_id JOIN shipments s ON s.id = d.shipment_id WHERE s.booking_id = :b AND r.kind = 'pod' ORDER BY r.id DESC LIMIT 1", { b: bookingId }).catch(() => null);
  const history = await q('SELECT action, remarks, user_name, created_at FROM booking_status_history WHERE booking_id = :b ORDER BY id DESC LIMIT 60', { b: bookingId });
  return {
    auto: true, lifecycle: await Bd.lifecycle(bookingId), bid_status: bid ? bid.status : null, radius_km: bid ? Number(bid.radius_km) : null, quote_deadline: bid ? bid.quote_deadline : null,
    quotations: cmp ? cmp.quotations.map((x) => ({ transporter: x.transporter_name, total: x.total, currency: x.currency, status: x.status })) : [],
    transporter: o && Number(o.transporter_id) > 0 ? o.transporter_name : null, confirmed_at: o ? o.partner_confirmed_at : null,
    price: o && Number(o.customer_price) > 0 ? Number(o.customer_price) : null, currency: o ? o.currency : null, payment_status: o ? o.payment_status : null, paid_amount: o ? Number(o.paid_amount || 0) : 0,
    vehicle: o ? o.plate : null, driver: o && o.driver_name ? `${o.driver_name}${o.driver_phone ? ` (${o.driver_phone})` : ''}` : null, trip_status: o ? o.booking_status : null,
    location: live ? { lat: live.lat, lng: live.lng, updated_at: live.updated_at, state: live.state } : null,
    pod: pod ? { status: pod.status, at: pod.created_at } : null,
    candidates: await q('SELECT DISTINCT r.transporter_id id, t.name FROM booking_distribution_recipients r JOIN transporters t ON t.id = r.transporter_id WHERE r.booking_id = :b AND r.eligible = :y', { b: bookingId, y: true }),
    can_rebid: !!(await require('./Earnings').snapshotOf(bookingId)), history,
  };
}

/** The "Admin override" menu. Every action needs a reason and is written to the booking history. */
async function override(bookingId, body, ctx) {
  const b = body || {}; const action = String(b.action || ''); const reason = String(b.reason || '').trim();
  if (reason.length < 5) throw err(422, 'Give a reason (at least 5 characters).', { reason: 'Required.' });
  if (!(await isAuto(bookingId))) throw err(409, 'Admin override applies to automatic road bookings only.');
  const Bd = require('./Bidding'); const SA = require('./SmartAlert'); let result;
  if (action === 'reassign') {
    if (await require('./Earnings').snapshotOf(bookingId)) { result = await Bd.rebid(bookingId, { reason }, ctx); await Bd.autoPublish(bookingId); }   // the customer chooses again
    else result = await SA.reassignTransporter(bookingId, { transporter_id: b.transporter_id, reason }, ctx);
  } else if (action === 'move_stage') {
    const TC = require('./TripControl'); const cur = await TC.stageOf(bookingId);
    const target = b.to || (cur.index < TC.KEY.length - 1 ? TC.KEY[cur.index + 1] : null);
    if (!target) throw err(409, 'The trip is already completed.');
    result = await TC.applyStage(bookingId, target, { actor: 'admin', note: reason }, ctx);
    await completeAfterPod(bookingId);
  } else if (action === 'cancel') {
    const Bk = require('./BookingOps');
    await Bk.requestCancellation(bookingId, { reason: 'Other', description: reason }, ctx);
    result = await Bk.decideCancellation(bookingId, 'approve', { note: reason }, ctx);
  } else if (action === 'refund') {
    result = await require('./Earnings').refund(bookingId, { amount: b.amount, reference: b.reference, reason }, ctx.user);
  } else if (action === 'release_earnings') {
    result = await SA.payoutAction(bookingId, 'verify_delivery', {});
  } else if (action === 'widen_radius') {
    const bid = await Bd.latestBid(bookingId); if (!bid) throw err(409, 'This booking has no open search.');
    result = await Bd.publish(bid.id, { radius_km: b.radius_km }, ctx);
  } else throw err(422, 'Unknown override action.', { action: 'reassign, move_stage, cancel, refund, release_earnings or widen_radius.' });
  await run("INSERT INTO booking_status_history (booking_id, kind, action, remarks, user_name, user_role, created_at) VALUES (:b,'assignment',:a,:r,:u,'admin',:n)",
    { b: bookingId, a: `Admin override: ${action.replace(/_/g, ' ')}`, r: reason.slice(0, 500), u: (ctx && ctx.user && (ctx.user.name || ctx.user.email)) || 'Admin', n: new Date() });
  return { booking_id: Number(bookingId), action, done: true, result: result || null };
}

module.exports = { mode, enabled, isAuto, isAutoShipment, refuseInAuto, tripCheck, completeAfterPod, sweepDelivered, attention, monitor, override };
