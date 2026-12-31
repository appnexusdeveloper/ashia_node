'use strict';
/**
 * TRIP CONTROL - one canonical stage for every road trip, shared by Admin, the Customer app, the Transporter app and the Driver app.
 *
 *   Confirmed > Vehicle & driver assigned > Trip started > At pickup > Loading > Loaded > In transit > At delivery > Unloading > Delivered (POD pending) > Completed
 *
 * The stage lives in `trip_state` (+ the timeline in `trip_stage_events`). An Admin move writes the SAME records the apps already read
 * (booking offer, shipment + customer history, dispatch job, dispatch, driver trip state, transporter job state), so nothing can show a different stage.
 * A later driver / transporter action goes through noteExternal(): it only ever moves the trip FORWARD, so it continues from the stage Admin set.
 * Every move, hold and resume creates an in-app notification (+ push) for the customer, the transporter and the assigned driver.
 */
const { sequelize } = require('../models');

const q = (sql, r, t) => sequelize.query(sql, { replacements: r || {}, type: 'SELECT', transaction: t || null });
const run = (sql, r, t) => sequelize.query(sql, { replacements: r || {}, transaction: t || null });
const one = async (sql, r, t) => (await q(sql, r, t))[0] || null;
const now = () => new Date();
const err = (status, message, errors) => Object.assign(new Error(message), { status, errors });
const J = (v) => { if (v && typeof v === 'object') return v; try { return JSON.parse(v || '{}'); } catch (e) { return {}; } };

/** drv = internal Driver-app trip state written on a move; drvShow = the status value the Driver app reads; ptr = Transporter-app job state / ptrShow = value it reads. */
const STAGES = [
  { key: 'confirmed', label: 'Confirmed', offer: 'CONFIRMED', ship: 'Confirmed', bk: null, drv: 'assigned', drvShow: 'confirmed', ptr: 'assigned', text: 'Your booking is confirmed.' },
  { key: 'assigned', label: 'Vehicle & driver assigned', offer: 'DRIVER_ASSIGNED', ship: 'Pending Pickup', bk: null, drv: 'assigned', drvShow: 'driver_assigned', ptr: 'ready', text: 'A vehicle and driver have been assigned to your shipment.' },
  { key: 'trip_started', label: 'Trip started', offer: 'DRIVER_ASSIGNED', ship: 'Pending Pickup', bk: null, drv: 'inspected', drvShow: 'started', ptr: 'trip_started', text: 'The trip has started. The driver is heading to the pickup point.' },
  { key: 'at_pickup', label: 'At pickup', offer: 'DRIVER_ASSIGNED', ship: 'Pending Pickup', bk: null, drv: 'at_pickup', drvShow: 'at_pickup', ptr: 'at_pickup', text: 'The driver has reached the pickup point.' },
  { key: 'loading', label: 'Loading', offer: 'DRIVER_ASSIGNED', ship: 'Pending Pickup', bk: null, drv: 'loading', drvShow: 'loading', ptr: 'at_pickup', text: 'Your cargo is being loaded.' },
  { key: 'loaded', label: 'Loaded', offer: 'PICKED_UP', ship: 'Picked Up', bk: 'Picked Up', drv: 'loaded', drvShow: 'loaded', ptr: 'at_pickup', text: 'Your cargo is loaded and picked up.' },
  { key: 'in_transit', label: 'In transit', offer: 'IN_TRANSIT', ship: 'In Transit', bk: 'In Transit', drv: 'in_transit', drvShow: 'in_transit', ptr: 'in_transit', djob: 'In Transit', text: 'Your shipment is on its way.' },
  { key: 'at_delivery', label: 'At delivery', offer: 'IN_TRANSIT', ship: 'Out for Delivery', bk: 'In Transit', drv: 'at_delivery', drvShow: 'arrived_delivery', ptr: 'at_delivery', text: 'The vehicle has reached the delivery point.' },
  { key: 'unloading', label: 'Unloading', offer: 'IN_TRANSIT', ship: 'Out for Delivery', bk: 'In Transit', drv: 'at_delivery', drvShow: 'unloading', ptr: 'at_delivery', text: 'Your cargo is being unloaded.' },
  { key: 'delivered', label: 'Delivered (POD pending)', offer: 'DELIVERED', ship: 'Delivered', bk: 'Delivered', drv: 'delivered', drvShow: 'pod_pending', ptr: 'delivered', djob: 'Delivered', text: 'Your shipment has been delivered. The proof of delivery is being finalised.' },
  { key: 'completed', label: 'Completed', offer: 'COMPLETED', ship: 'Delivered', bk: 'Completed', drv: 'closed', drvShow: 'completed', ptr: 'completed', text: 'Your shipment is complete.' },
];
const KEY = STAGES.map((s) => s.key);
/** The wording of a stage in the customer's shipment history (the app matches its status_key). */
const histLabel = (k) => (k === 'delivered' ? 'Delivered' : k === 'completed' ? 'Trip completed' : (STAGES.find((s) => s.key === k) || {}).label || k);
const idx = (k) => KEY.indexOf(k);
const stageDef = (k) => STAGES[idx(k)] || null;
const OFFER_STAGE = { CONFIRMED: 'confirmed', TRANSPORTER_ASSIGNED: 'confirmed', VEHICLE_ASSIGNED: 'confirmed', DRIVER_ASSIGNED: 'assigned', PICKED_UP: 'loaded', IN_TRANSIT: 'in_transit', DELIVERED: 'delivered', COMPLETED: 'completed' };
const OFFER_ORDER = ['CONFIRMED', 'VEHICLE_ASSIGNED', 'DRIVER_ASSIGNED', 'PICKED_UP', 'IN_TRANSIT', 'DELIVERED', 'COMPLETED'];
const DRV_STAGE = { inspected: 'trip_started', at_pickup: 'at_pickup', loading: 'loading', loaded: 'loaded', in_transit: 'in_transit', at_delivery: 'at_delivery', delivered: 'delivered', closed: 'completed' };
const PTR_STAGE = { trip_started: 'trip_started', at_pickup: 'at_pickup', loaded: 'loaded', in_transit: 'in_transit', at_delivery: 'at_delivery', pod_submitted: 'unloading', delivered: 'delivered', completed: 'completed' };
const PRE_ASSIGNMENT = ['PENDING_ADMIN_APPROVAL', 'UNDER_REVIEW', 'APPROVED', 'WAITING_FOR_QUOTATIONS', 'WAITING_FOR_ADMIN_PRICING', 'WAITING_FOR_CUSTOMER_ACCEPTANCE', 'WAITING_FOR_PAYMENT', 'CANCELLED'];

// ── tables (created on first use when `npm run migrate` has not been run yet)
let ready = null;
function ensure() {
  if (!ready) ready = (async () => {
    try { await q('SELECT id FROM trip_state LIMIT 1'); await q('SELECT id FROM trip_stage_events LIMIT 1'); } catch (e) { await require('../../database/migrations/2027_03_27_000146_trip_control').up({ context: sequelize.getQueryInterface() }); }
  })().catch((e) => { ready = null; throw e; });
  return ready;
}

const guard = (c) => { const u = c && c.user; if (!u || !require('./ShipmentOps').APPROVERS.includes(u.role)) throw err(403, 'Only a super admin or operations manager can move a trip.'); return u; };
const who = (c) => { const u = c && c.user; return u ? { id: u.id || null, name: u.name || u.email || 'Admin', type: 'admin' } : { id: null, name: 'System', type: 'system' }; };

// ── reading the current stage ───────────────────────────────────────────────────────────────
/** Everything that says where a trip is: the stored stage, the booking offer, the driver's trip state and the transporter's job state - the furthest one wins. */
async function derive(bookingId, o) {
  o = o || await one('SELECT booking_status, transporter_id, vehicle_id, driver_id FROM booking_offers WHERE booking_id = :b', { b: bookingId });
  let best = o && OFFER_STAGE[o.booking_status] ? OFFER_STAGE[o.booking_status] : null; if (o && o.booking_status === 'DRIVER_ASSIGNED' && !(o.vehicle_id && o.driver_id)) best = 'confirmed';
  const take = (k) => { if (k && (best === null || idx(k) > idx(best))) best = k; };
  try {
    const d = await one('SELECT d.id FROM dispatches d JOIN shipments s ON s.id = d.shipment_id WHERE s.booking_id = :b ORDER BY d.id DESC', { b: bookingId });
    if (d) { const r = await one("SELECT status FROM driver_records WHERE dispatch_id = :d AND kind = 'state' ORDER BY id DESC", { d: d.id }); if (r) take(DRV_STAGE[r.status]); }
    if (o && o.transporter_id) {
      const ids = []; const dj = await one('SELECT j.id FROM dispatch_jobs j JOIN shipments s ON s.id = j.shipment_id WHERE s.booking_id = :b ORDER BY j.id DESC', { b: bookingId }); if (dj) ids.push(-Number(dj.id));
      for (const l of await q('SELECT id FROM marketplace_loads WHERE booking_id = :b', { b: bookingId }).catch(() => [])) ids.push(Number(l.id));
      if (ids.length) { const r = await one(`SELECT status FROM partner_records WHERE transporter_id = :t AND kind = 'state' AND scope = 'job' AND ref_id IN (${ids.join(',')}) ORDER BY id DESC`, { t: o.transporter_id }); if (r) take(PTR_STAGE[r.status]); }
    }
  } catch (e) { /* the offer alone decides */ }
  return best || 'confirmed';
}
const podLabel = { pending: 'POD pending', uploaded: 'POD uploaded', approved: 'POD approved' };
/** { stage, stage_label, index, on_hold, hold_reason, hold_kind, pod_status, updated_at, controlled } for a booking. */
async function stageOf(bookingId, o) {
  await ensure();
  const st = await one('SELECT * FROM trip_state WHERE booking_id = :b', { b: bookingId });
  const dv = await derive(bookingId, o); let stage = st && idx(st.stage) >= 0 ? st.stage : dv; if (idx(dv) > idx(stage)) stage = dv;
  const def = stageDef(stage);
  return { booking_id: Number(bookingId), stage, stage_label: def.label, index: idx(stage), on_hold: !!(st && (st.on_hold === true || st.on_hold === 1 || st.on_hold === '1')), hold_kind: st ? st.hold_kind : null, hold_reason: st ? st.hold_reason : null, pod_status: st ? st.pod_status : 'pending', pod_label: podLabel[st ? st.pod_status : 'pending'], updated_at: st ? st.updated_at : null, controlled: !!st, position: st && st.pos_lat != null ? { lat: Number(st.pos_lat), lng: Number(st.pos_lng), label: st.pos_label, set_at: st.pos_set_at, set_by: st.pos_set_by, set_by_admin: true } : null };
}
/** Short form for the apps: { stage, stage_label, on_hold, hold_reason, pod_status } (never throws). */
async function summary(bookingId) { try { if (!bookingId) return null; const s = await stageOf(bookingId); return { stage: s.stage, stage_label: s.stage_label, stage_index: s.index, stage_count: KEY.length, on_hold: s.on_hold, hold_reason: s.hold_reason, pod_status: s.pod_status, stage_updated_at: s.updated_at }; } catch (e) { return null; } }
async function summaries(bookingIds) { const out = {}; for (const b of [...new Set((bookingIds || []).filter(Boolean))]) out[b] = await summary(b); return out; }
const podShown = (s) => (s.pod_status === 'pending' ? 'pod_pending' : 'delivered');
/** What the Driver app reads as `status` for this trip (null = not a smart-alert / booking-backed trip, leave the app's own value). */
async function driverStatus(shipmentId) {
  try { const sh = await one('SELECT booking_id FROM shipments WHERE id = :i', { i: shipmentId }); if (!sh || !sh.booking_id) return null; const o = await one('SELECT booking_id FROM booking_offers WHERE booking_id = :b', { b: sh.booking_id }); if (!o) return null;
    const s = await stageOf(sh.booking_id); const def = stageDef(s.stage); const status = s.on_hold ? 'on_hold' : s.stage === 'delivered' ? podShown(s) : def.drvShow; return { status, status_label: s.on_hold ? 'On hold' : def.label, stage: s.stage, stage_label: def.label, on_hold: s.on_hold, hold_reason: s.hold_reason, pod_status: s.pod_status, booking_id: Number(sh.booking_id) };
  } catch (e) { return null; }
}

// ── writing ─────────────────────────────────────────────────────────────────────────────────
async function upsertState(t, bookingId, shipmentId, patch) {
  const ex = await one('SELECT id FROM trip_state WHERE booking_id = :b', { b: bookingId }, t); const n = now();
  const cols = Object.keys(patch);
  if (ex) await run(`UPDATE trip_state SET ${cols.map((k) => `${k} = :${k}`).join(', ')}${shipmentId ? ', shipment_id = :__sid' : ''}, updated_at = :__n WHERE id = :__id`, { ...patch, __sid: shipmentId || null, __n: n, __id: ex.id }, t);
  else { const all = { stage: 'confirmed', on_hold: false, pod_status: 'pending', ...patch }; const k = Object.keys(all); await run(`INSERT INTO trip_state (booking_id, shipment_id, ${k.join(', ')}, created_at, updated_at) VALUES (:__b, :__sid, ${k.map((x) => ':' + x).join(', ')}, :__n, :__n)`, { ...all, __b: bookingId, __sid: shipmentId || null, __n: n }, t); }
}
async function addEvent(t, e) {
  await run('INSERT INTO trip_stage_events (booking_id, shipment_id, kind, from_stage, stage, note, location, lat, lng, occurred_at, actor_type, actor_id, actor_name, created_at, updated_at) VALUES (:b,:s,:k,:f,:st,:n,:l,:la,:ln,:at,:at2,:ai,:an,:now,:now)',
    { b: e.booking_id, s: e.shipment_id || null, k: e.kind || 'move', f: e.from || null, st: e.stage, n: e.note ? String(e.note).slice(0, 500) : null, l: e.location ? String(e.location).slice(0, 160) : null, la: e.lat == null ? null : e.lat, ln: e.lng == null ? null : e.lng, at: e.at || now(), at2: e.actor_type || 'admin', ai: e.actor_id || null, an: e.actor_name || null, now: now() }, t);
}
/** The records of a booking's trip that every app reads. */
async function context(bookingId, t) {
  const o = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: bookingId }, t); if (!o) throw err(404, 'This booking has no assigned transporter, so there is no trip to control.');
  const bk = await one('SELECT id, number, customer_id, origin, destination, status FROM bookings WHERE id = :b', { b: bookingId }, t); if (!bk) throw err(404, 'Booking not found.');
  const sh = await one('SELECT * FROM shipments WHERE booking_id = :b AND deleted_at IS NULL ORDER BY id DESC', { b: bookingId }, t);
  const d = sh ? await one('SELECT * FROM dispatches WHERE shipment_id = :s ORDER BY id DESC', { s: sh.id }, t) : null;
  const dj = sh ? await one('SELECT id, number, status FROM dispatch_jobs WHERE shipment_id = :s ORDER BY id DESC', { s: sh.id }, t) : null;
  return { o, bk, sh, d, dj };
}

/**
 * Move a trip to `to`. opts: { actor: 'admin'|'driver'|'transporter', note, location, at, lat, lng, notify, mirrorOffer, skip_pod }.
 * Admin moves go forward only and need an unlocked (not on hold) trip. Other actors call noteExternal().
 */
async function applyStage(bookingId, to, opts, c) {
  await ensure(); opts = opts || {}; const actor = opts.actor || 'admin'; const admin = actor === 'admin';
  const def = stageDef(to); if (!def) throw err(422, 'Unknown stage.', { to: 'Unknown stage.' });
  const fromStage = stageDef(opts.from);   // a replayed stage names the stage before it, not the furthest one reached
  const person = admin ? who(c) : { id: null, name: actor === 'driver' ? 'Driver app' : actor === 'transporter' ? 'Transporter app' : 'Admin (manual)', type: actor };
  await require('./FreightAdminSync').assertTransporterConfirmed(bookingId);
  const cur = await stageOf(bookingId); const ctx0 = await context(bookingId);
  if (admin) {
    if (cur.on_hold) throw err(409, 'This trip is on hold. Resume it before moving to the next stage.');
    if (idx(to) <= cur.index) throw err(409, `The trip is already at "${cur.stage_label}". A trip can only move forward.`);
    if (idx(to) >= idx('assigned') && !(ctx0.o.vehicle_id && ctx0.o.driver_id)) throw err(422, 'Assign a vehicle and a driver to this booking first (Booking > Assignment), then move the trip.');
    if (idx(to) >= idx('assigned') && !ctx0.sh) { try { await require('./SmartAlert').linkDispatch(bookingId, c || {}); } catch (e) { /* reported below */ } }
    if (to === 'completed' && cur.pod_status === 'pending' && !opts.skip_pod) throw Object.assign(err(409, 'The proof of delivery is still pending. Upload or approve the POD first, or confirm "Complete without POD".'), { code: 'POD_PENDING' });
  }
  const ctx = idx(to) >= idx('assigned') && !ctx0.sh ? await context(bookingId) : ctx0; const { o, bk, sh, d, dj } = ctx;
  if (admin && idx(to) > idx('assigned') && !sh) throw err(422, 'This booking has no shipment yet. Open the booking and create the shipment, then move the trip.');
  const at = opts.at && !Number.isNaN(Date.parse(opts.at)) ? new Date(opts.at) : now(); if (at.getTime() > Date.now() + 60000) throw err(422, 'The time cannot be in the future.', { at: 'Choose a time that is not in the future.' });
  const location = opts.location ? String(opts.location).trim().slice(0, 160) : null; const note = opts.note ? String(opts.note).trim().slice(0, 500) : null;
  const lat = opts.lat != null && opts.lat !== '' ? Number(opts.lat) : null; const lng = opts.lng != null && opts.lng !== '' ? Number(opts.lng) : null;
  if ((lat != null && !(Math.abs(lat) <= 90)) || (lng != null && !(Math.abs(lng) <= 180))) throw err(422, 'Latitude / longitude is out of range.', { lat: 'Invalid.' });

  await sequelize.transaction(async (t) => {
    await upsertState(t, bookingId, sh ? sh.id : null, { stage: to, on_hold: false, hold_kind: null, hold_reason: null, ...(to === 'delivered' && cur.pod_status !== 'approved' && cur.pod_status !== 'uploaded' ? { pod_status: 'pending' } : {}) });
    await addEvent(t, { booking_id: bookingId, shipment_id: sh ? sh.id : null, kind: 'move', from: (fromStage || stageDef(cur.stage)).key, stage: to, note, location, lat, lng, at, actor_type: person.type, actor_id: person.id, actor_name: person.name });
    if (opts.mirrorOffer !== false && def.offer) {   // never move the offer backwards
      const from = OFFER_ORDER.indexOf(o.booking_status); const next = OFFER_ORDER.indexOf(def.offer);
      if (next > from || (from < 0 && next >= 0)) { await run('UPDATE booking_offers SET booking_status = :s, updated_at = :n WHERE booking_id = :b', { s: def.offer, n: now(), b: bookingId }, t); if (def.offer === 'COMPLETED') await run("UPDATE booking_offers SET payout_status = 'ELIGIBLE' WHERE booking_id = :b AND payout_status = 'PENDING'", { b: bookingId }, t); }
    }
    if (def.bk) await run('UPDATE bookings SET status = :s, updated_at = :n WHERE id = :b', { s: def.bk, n: now(), b: bookingId }, t).catch(() => {});
    await run("INSERT INTO booking_status_history (booking_id, kind, from_status, to_status, action, remarks, user_name, user_role, created_at) VALUES (:b,'trip',:f,:t,:a,:r,:un,:ur,:n)",
      { b: bookingId, f: fromStage ? fromStage.label : cur.stage_label, t: def.label, a: `Trip stage: ${def.label}`, r: [admin ? 'Moved by Admin' : `Updated from the ${person.name}`, note, location && `at ${location}`].filter(Boolean).join(' · ').slice(0, 500), un: person.name, ur: person.type, n: at }, t).catch(() => {});
    if (sh) {
      const fromShip = sh.status; const set = { milestone: def.label.slice(0, 40) }; let changed = false;
      if (def.ship && sh.status !== def.ship && sh.status !== 'Cancelled') { set.status = def.ship; changed = true; }
      if (to === 'loaded' && !sh.picked_up_at) { set.picked_up_at = at; set.pickup_confirmed_by = admin ? 'Admin' : person.name; }
      if (to === 'in_transit' && !sh.dispatched_at) set.dispatched_at = at;
      if (to === 'delivered' && !sh.delivered_at) set.delivered_at = at;
      if (location) { set.current_location = location; set.last_tracked_at = at; }
      const cols = Object.keys(set);
      await run(`UPDATE shipments SET ${cols.map((k) => `${k} = :${k}`).join(', ')}, updated_at = :__n WHERE id = :__id`, { ...set, __n: now(), __id: sh.id }, t);
      if (changed) await run('INSERT INTO shipment_status_history (shipment_id, from_status, to_status, status_at, location, remarks, updated_by, evidence_doc_id, created_at) VALUES (:id,:f,:t,:at,:loc,:rem,:u,NULL,:n)', { id: sh.id, f: fromShip, t: def.ship, at, loc: location, rem: note, u: admin && person.id ? person.id : null, n: now() }, t).catch(() => {});
      if (!(await one('SELECT id FROM status_histories WHERE subject_type = :ty AND subject_id = :id AND to_status = :t', { ty: 'App\\Models\\Shipment', id: sh.id, t: histLabel(to) }, t))) await run('INSERT INTO status_histories (subject_type, subject_id, from_status, to_status, note, user_id, created_at) VALUES (:ty,:id,:f,:t,:note,:u,:n)', { ty: 'App\\Models\\Shipment', id: sh.id, f: histLabel(fromStage ? fromStage.key : cur.stage), t: histLabel(to), note, u: admin && person.id ? person.id : null, n: at }, t);   // the customer app's milestone events
      await run('INSERT INTO shipment_tracking_events (shipment_id, event_type, latitude, longitude, description, source, occurred_at, created_at) VALUES (:s,:e,:la,:lo,:d,:src,:at,:n)', { s: sh.id, e: def.label.slice(0, 60), la: lat, lo: lng, d: [note, location].filter(Boolean).join(' · ') || `Trip stage: ${def.label}`, src: admin ? 'Admin' : person.name, at, n: now() }, t).catch(() => {});
    }
  });

  // the other apps' own records (best effort, each one on its own so a gap in one cannot undo the move)
  const m = async (name, fn) => { try { await fn(); } catch (e) { console.error(`[trip-control] ${name} failed for booking ${bookingId}:`, e.message); } };
  if (sh) {
    await m('dispatch job', async () => {
      if (dj && !['Cancelled', 'Completed'].includes(dj.status)) {
        if (idx(to) >= idx('trip_started') && ['Pending', 'Awaiting Allocation', 'Partially Allocated', 'Fully Allocated', 'Scheduled', 'Pending Approval', 'Changes Requested'].includes(dj.status) && admin) { await run("UPDATE dispatch_jobs SET status = 'Approved', updated_at = :n WHERE id = :i", { n: now(), i: dj.id }); await run("INSERT INTO dispatch_approvals (job_id, decision, remarks, decided_by_name, created_at, updated_at) VALUES (:j,'Approved','Released by Admin trip control',:u,:n,:n)", { j: dj.id, u: person.name, n: now() }).catch(() => {}); }
        if (def.djob && to !== 'completed') await run("UPDATE dispatch_jobs SET status = :s, updated_at = :n WHERE id = :i AND status NOT IN ('Cancelled','Completed')", { s: def.djob, n: now(), i: dj.id });
      }
    });
    if (d) await m('driver state', async () => {
      const last = await one("SELECT status FROM driver_records WHERE dispatch_id = :d AND kind = 'state' ORDER BY id DESC", { d: d.id });
      const forward = !last || !DRV_STAGE[last.status] ? true : idx(DRV_STAGE[last.status]) < idx(to) || ['assigned', 'accepted'].includes(last.status);
      if (actor !== 'driver' && d.driver_id && forward && (!last || last.status !== def.drv)) await run("INSERT INTO driver_records (driver_id, dispatch_id, kind, status, data, created_at, updated_at) VALUES (:dr,:d,'state',:st,:data,:n,:n)", { dr: d.driver_id, d: d.id, st: def.drv, data: JSON.stringify({ note, source: 'trip-control', by: person.name, stage: to }), n: now() });
      if (to === 'delivered' || to === 'completed') await run("UPDATE dispatches SET status = 'Completed', completed_at = COALESCE(completed_at, :n), updated_at = :n WHERE id = :i AND status <> 'Cancelled'", { n: now(), i: d.id });
    });
    await m('transporter state', async () => {
      if (actor === 'transporter' || !o.transporter_id) return; const ids = [];
      if (dj) ids.push(-Number(dj.id)); for (const l of await q('SELECT id FROM marketplace_loads WHERE booking_id = :b', { b: bookingId }).catch(() => [])) ids.push(Number(l.id));
      for (const id of ids) { const last = await one("SELECT status FROM partner_records WHERE transporter_id = :t AND kind = 'state' AND scope = 'job' AND ref_id = :r ORDER BY id DESC", { t: o.transporter_id, r: id }); if (!last || last.status !== def.ptr) await run("INSERT INTO partner_records (transporter_id, scope, ref_id, kind, status, data, created_at, updated_at) VALUES (:t,'job',:r,'state',:st,:data,:n,:n)", { t: o.transporter_id, r: id, st: def.ptr, data: JSON.stringify({ note, source: 'trip-control', by: person.name, stage: to }), n: now() }); }
    });
    if (to === 'delivered') await m('delivered event', async () => { await require('../utils/serviceKit').dispatchEvent('ShipmentDelivered', await require('../models').Shipment.findByPk(sh.id)); });
    if (to === 'delivered' || to === 'completed') await m('release vehicle and driver', async () => { await require('./Dispatch').completeForBooking(bookingId, c || {}); });
  }
  if (to === 'delivered' || to === 'completed') await m('free driver and vehicle', () => freeResources(bookingId));   // the driver and truck are free again as soon as the trip is over
  if (lat != null && lng != null && admin) await m('position',() => setPosition(bookingId, { lat, lng, label: location }, c, { quiet: true }));
  if (opts.notify !== false) await notifyAll(bookingId, { event: 'trip_move', stage: to, note, location, by: person.name, ctx, skip: opts.skip || (admin ? [] : [actor]) });   // everyone except the one who did it
  return stageOf(bookingId);
}

/** The stage the booking's records have been SYNCED to: the stored trip_state stage (every applyStage writes it), else what the booking offer alone says. Unlike stageOf() it ignores the driver's / transporter's own state records, which are written BEFORE the sync runs. */
async function syncedStage(bookingId) {
  const st = await one('SELECT stage FROM trip_state WHERE booking_id = :b', { b: bookingId }); if (st && idx(st.stage) >= 0) return st.stage;
  const o = await one('SELECT booking_status, vehicle_id, driver_id FROM booking_offers WHERE booking_id = :b', { b: bookingId }); let k = o && OFFER_STAGE[o.booking_status] ? OFFER_STAGE[o.booking_status] : 'confirmed';
  if (o && o.booking_status === 'DRIVER_ASSIGNED' && !(o.vehicle_id && o.driver_id)) k = 'confirmed'; return k;
}
/** A driver / transporter / offer-side action: only ever moves the trip forward, so it continues from whatever stage Admin set. */
async function noteExternal(bookingId, stage, actor, opts) {
  try {
    if (!bookingId || idx(stage) < 0) return null; await ensure(); const cur = await stageOf(bookingId); const done = await syncedStage(bookingId); if (idx(stage) <= idx(done)) return cur;   // compare with the SYNCED stage: the driver's own record (already saved) must not make the sync think it is done
    return await applyStage(bookingId, stage, { actor, ...(opts || {}) }, null);   // notifies the other parties (not the one who acted)
  } catch (e) { console.error('[trip-control] sync failed for booking', bookingId, e.message); return null; }
}
/** When each stage actually happened, from the driver's and transporter's own records: { stage: Date }. */
async function knownTimes(bookingId, dispatchId) {
  const when = {}; const put = (k, v) => { if (k && v && !when[k]) when[k] = new Date(v); };
  const asn = await one("SELECT MIN(created_at) at FROM booking_status_history WHERE booking_id = :b AND action = 'Driver assigned'", { b: bookingId }).catch(() => null); put('assigned', asn && asn.at);   // when the vehicle and driver were really assigned
  for (const r of await q("SELECT status, created_at FROM driver_records WHERE dispatch_id = :d AND kind = 'state' ORDER BY id", { d: dispatchId })) { put(DRV_STAGE[r.status], r.created_at); if (r.status === 'assigned' || r.status === 'accepted') put('assigned', r.created_at); }
  const dj = await one('SELECT j.id FROM dispatch_jobs j JOIN shipments s ON s.id = j.shipment_id WHERE s.booking_id = :b ORDER BY j.id DESC', { b: bookingId }); const o = await one('SELECT transporter_id FROM booking_offers WHERE booking_id = :b', { b: bookingId });
  if (dj && o && o.transporter_id) for (const r of await q("SELECT status, created_at FROM partner_records WHERE transporter_id = :t AND kind = 'state' AND scope = 'job' AND ref_id = :r ORDER BY id", { t: o.transporter_id, r: -Number(dj.id) }).catch(() => [])) put(PTR_STAGE[r.status], r.created_at);
  for (const r of await q("SELECT kind, MIN(created_at) at FROM driver_records WHERE dispatch_id = :d AND kind IN ('delivery_arrival','unloading') GROUP BY kind", { d: dispatchId }).catch(() => [])) put(r.kind === 'unloading' ? 'unloading' : 'at_delivery', r.at);
  return when;
}
async function lastEventTime(bookingId) { const r = await one("SELECT MAX(occurred_at) at FROM trip_stage_events WHERE booking_id = :b AND kind = 'move'", { b: bookingId }); return r && r.at ? new Date(r.at) : null; }
/** Put replayed ("Synced from the driver trip") events back in stage order: an earlier stage must not carry a later time than a later stage. Updates the events and the customer / admin history rows that copied their time. Idempotent. */
async function fixOrder(bookingId) {
  const ev = await q("SELECT id, stage, occurred_at FROM trip_stage_events WHERE booking_id = :b AND kind = 'move' ORDER BY id", { b: bookingId }); if (ev.length < 2) return realignReplayed(bookingId);
  const sh = await one('SELECT id FROM shipments WHERE booking_id = :b AND deleted_at IS NULL ORDER BY id DESC', { b: bookingId }); let fixed = 0; let limit = null;
  const bad = []; const byStage = [...ev].sort((x, y) => idx(y.stage) - idx(x.stage) || y.id - x.id);
  for (const e of byStage) { const t = new Date(e.occurred_at).getTime(); if (limit !== null && t > limit) { bad.push({ e, to: limit - 1000 }); limit -= 1000; } else limit = t; }
  for (const { e, to } of bad) {
    const row = await one('SELECT actor_type, note FROM trip_stage_events WHERE id = :i', { i: e.id }); if (!row || row.note !== 'Synced from the driver trip') continue;   /* only ever touch replayed events, never an Admin's own time */
    const old = e.occurred_at; const at = new Date(to); const def = stageDef(e.stage);
    await run('UPDATE trip_stage_events SET occurred_at = :at WHERE id = :i', { at, i: e.id });
    if (sh) { await run('UPDATE status_histories SET created_at = :at WHERE subject_type LIKE :ty AND subject_id = :s AND to_status = :l AND created_at = :old', { at, ty: '%Shipment', s: sh.id, l: histLabel(e.stage), old }).catch(() => {}); await run('UPDATE shipment_tracking_events SET occurred_at = :at WHERE shipment_id = :s AND event_type = :l AND occurred_at = :old', { at, s: sh.id, l: def.label.slice(0, 60), old }).catch(() => {}); }
    await run("UPDATE booking_status_history SET created_at = :at WHERE booking_id = :b AND kind = 'trip' AND action = :a AND remarks LIKE '%Synced from the driver trip%'", { at, b: bookingId, a: `Trip stage: ${def.label}` }).catch(() => {});
    fixed++;
  }
  await realignReplayed(bookingId);
  return fixed;
}
/** Copy the real stage times (and the right "from" stage) from the replayed timeline events onto the Admin booking history and the shipment history. Idempotent. */
async function realignReplayed(bookingId) {
  const ev = await q("SELECT id, stage, occurred_at FROM trip_stage_events WHERE booking_id = :b AND kind = 'move' AND note = 'Synced from the driver trip' ORDER BY id", { b: bookingId }); if (!ev.length) return 0;
  const sh = await one('SELECT id FROM shipments WHERE booking_id = :b AND deleted_at IS NULL ORDER BY id DESC', { b: bookingId });
  const asn = await one("SELECT MIN(created_at) at FROM booking_status_history WHERE booking_id = :b AND action = 'Driver assigned'", { b: bookingId });
  const shipDone = new Set();
  for (const e of ev.sort((x, y) => idx(x.stage) - idx(y.stage))) {
    const def = stageDef(e.stage); if (!def) continue; const prev = STAGES[idx(e.stage) - 1] || null; let at = new Date(e.occurred_at);
    if (e.stage === 'assigned' && asn && asn.at) { at = new Date(asn.at); await run('UPDATE trip_stage_events SET occurred_at = :at WHERE id = :i', { at, i: e.id }); }
    await run("UPDATE booking_status_history SET created_at = :at, from_status = :f WHERE booking_id = :b AND kind = 'trip' AND action = :a AND remarks LIKE :r", { at, f: prev ? prev.label : null, b: bookingId, a: `Trip stage: ${def.label}`, r: '%Synced from the driver trip%' });
    if (!sh) continue;
    await run("UPDATE status_histories SET created_at = :at, from_status = :f WHERE subject_type LIKE :ty AND subject_id = :s AND to_status = :l AND note = 'Synced from the driver trip'", { at, f: prev ? histLabel(prev.key) : null, ty: '%Shipment', s: sh.id, l: histLabel(e.stage) });
    await run("UPDATE shipment_tracking_events SET occurred_at = :at WHERE shipment_id = :s AND event_type = :l AND description = 'Synced from the driver trip'", { at, s: sh.id, l: def.label.slice(0, 60) });
    if (def.ship && !shipDone.has(def.ship)) { shipDone.add(def.ship); await run("UPDATE shipment_status_history SET status_at = :at WHERE shipment_id = :s AND to_status = :t AND remarks = 'Synced from the driver trip'", { at, s: sh.id, t: def.ship }); }
  }
  return ev.length;
}
/** A delay reported by the driver: one entry on the trip timeline every party reads, and the new ETA on the shipment. Never changes the trip stage. */
async function noteDelay(dispatch, d) {
  try {
    const bookingId = await bookingOfDispatch(dispatch); if (!bookingId) return null; await ensure(); d = d || {};
    const sh = await one('SELECT id, status FROM shipments WHERE id = :i', { i: dispatch.shipment_id });
    const at = d.at && !Number.isNaN(Date.parse(d.at)) ? new Date(d.at) : now(); const eta = d.eta && !Number.isNaN(Date.parse(d.eta)) ? new Date(d.eta) : null;
    const text = [d.reason ? String(d.reason).slice(0, 300) : null, eta && `new ETA ${eta.toISOString().replace('T', ' ').slice(0, 16)} UTC`].filter(Boolean).join(' · ') || 'Delay reported by the driver';
    if (await one("SELECT id FROM trip_stage_events WHERE booking_id = :b AND kind = 'delay' AND occurred_at = :at", { b: bookingId, at })) return null;
    const past = await one("SELECT stage FROM trip_stage_events WHERE booking_id = :b AND kind = 'move' AND occurred_at <= :at ORDER BY occurred_at DESC, id DESC", { b: bookingId, at });   // the stage when it was reported
    const cur = past && idx(past.stage) >= 0 ? { stage: past.stage } : await stageOf(bookingId);
    await addEvent(null, { booking_id: bookingId, shipment_id: sh.id, kind: 'delay', from: cur.stage, stage: cur.stage, note: text, at, actor_type: 'driver', actor_name: 'Driver app' });
    await run("INSERT INTO booking_status_history (booking_id, kind, action, remarks, user_name, user_role, created_at) VALUES (:b,'trip','Delay reported',:r,'Driver app','driver',:at)", { b: bookingId, r: text.slice(0, 500), at });
    await run("INSERT INTO status_histories (subject_type, subject_id, from_status, to_status, note, user_id, created_at) VALUES (:ty,:id,:f,'Delay reported',:n,NULL,:at)", { ty: 'App\\Models\\Shipment', id: sh.id, f: histLabel(cur.stage), n: text.slice(0, 255), at });
    await run("INSERT INTO shipment_tracking_events (shipment_id, event_type, description, source, occurred_at, created_at) VALUES (:s,'Delay reported',:d,'Driver app',:at,:at)", { s: sh.id, d: text.slice(0, 500), at });
    const o = await one('SELECT transporter_id FROM booking_offers WHERE booking_id = :b', { b: bookingId }); const dj = await one('SELECT id FROM dispatch_jobs WHERE shipment_id = :s ORDER BY id DESC', { s: sh.id });
    if (o && o.transporter_id && dj) await run("INSERT INTO partner_records (transporter_id, scope, ref_id, kind, status, data, created_at, updated_at) VALUES (:t,'job',:r,'delay','reported',:x,:at,:at)", { t: o.transporter_id, r: -Number(dj.id), x: JSON.stringify({ reason: d.reason || null, eta: eta ? eta.toISOString() : null, note: text, source: 'driver' }), at });
    if (eta && !['Delivered', 'Cancelled', 'Returned'].includes(sh.status)) await run('UPDATE shipments SET eta = :e, updated_at = :n WHERE id = :i', { e: new Date(eta.getTime() + 330 * 60000).toISOString().slice(0, 10), n: now(), i: sh.id });   // date column, India day like syncShipmentEta
    return true;
  } catch (e) { console.error('[trip-control] delay note failed', e.message); return null; }
}
/** Replay the stages a trip passed through while it was not being synced (older trips, or a failed sync) so the booking, shipment and history catch up. Quiet (no notifications), idempotent, never throws. */
async function catchUp(bookingId) {
  try {
    await ensure(); const o = await one('SELECT booking_status, transporter_id, vehicle_id, driver_id FROM booking_offers WHERE booking_id = :b', { b: bookingId }); if (!o || !(Number(o.transporter_id) > 0)) return null;
    await fixOrder(bookingId); const dv = await derive(bookingId, o); const done = await syncedStage(bookingId); if (idx(dv) <= idx(done)) return null;
    const d = await one('SELECT d.id FROM dispatches d JOIN shipments s ON s.id = d.shipment_id WHERE s.booking_id = :b ORDER BY d.id DESC', { b: bookingId }); if (!d) return null;
    const when = await knownTimes(bookingId, d.id); const t0 = await lastEventTime(bookingId);
    const from = idx(done) + 1; const to = idx(dv); const times = {};
    for (let i = to; i >= from; i--) { const k = KEY[i]; if (when[k]) times[k] = when[k]; else { const nx = KEY.slice(i + 1, to + 1).find((x) => times[x]); times[k] = nx ? new Date(times[nx].getTime() - 1000) : null; } }   /* a stage with no record of its own takes a moment just before the next recorded one */
    let prev = t0 || null; const dsp = await one('SELECT created_at FROM dispatches WHERE id = :i', { i: d.id });
    for (let i = from; i <= to; i++) {
      const k = KEY[i]; if (k === 'completed' || k === 'confirmed') continue;
      let at = times[k] || (prev ? new Date(prev.getTime() + 1000) : (dsp && dsp.created_at ? new Date(dsp.created_at) : null)); if (at && prev && at < prev) at = new Date(prev.getTime() + 1000);   /* never earlier than the stage before it */
      if (at && at.getTime() > Date.now()) at = null;
      await applyStage(bookingId, k, { actor: 'driver', from: KEY[i - 1], notify: false, at: at || undefined, note: 'Synced from the driver trip' }, null); prev = at || new Date();
    }
    return stageOf(bookingId);
  } catch (e) { console.error('[trip-control] catch-up failed for booking', bookingId, e.message); return null; }
}
const bookingOfDispatch = async (a) => { const r = a && a.shipment_id ? await one('SELECT booking_id FROM shipments WHERE id = :i', { i: a.shipment_id }) : null; return r && r.booking_id; };
const noteDriver = async (dispatch, state) => { const s = DRV_STAGE[state]; if (!s) return null; return noteExternal(await bookingOfDispatch(dispatch), s, 'driver'); };
const notePartner = async (bookingId, state) => { const s = PTR_STAGE[state]; if (!s) return null; return noteExternal(bookingId, s, 'transporter'); };
const noteOffer = async (bookingId, offerStatus, actor) => {
  const s = OFFER_STAGE[offerStatus]; if (!s || offerStatus === 'DRIVER_ASSIGNED' || offerStatus === 'CONFIRMED') return null; actor = actor || 'transporter';
  const skip = []; if (actor === 'transporter' || actor === 'driver') skip.push(actor);
  if (actor === 'driver' && ['PICKED_UP', 'IN_TRANSIT', 'DELIVERED'].includes(offerStatus)) skip.push('transporter');   // driverMilestone tells the transporter
  if (['PICKED_UP', 'IN_TRANSIT', 'DELIVERED'].includes(offerStatus)) skip.push('customer');   // SmartAlert already told the customer for these
  return noteExternal(bookingId, s, actor, { skip });
};

/** Trip over: the driver and the truck stop reading On Trip / Assigned in Admin, the Transporter app and the Driver app (unless they have another trip). The duty switch is the driver's own and is left alone. */
async function freeResources(bookingId) {
  const o = await one('SELECT vehicle_id, driver_id FROM booking_offers WHERE booking_id = :b', { b: bookingId }); const sh = await one('SELECT id FROM shipments WHERE booking_id = :b ORDER BY id DESC', { b: bookingId });
  const d = sh ? await one('SELECT vehicle_id, driver_id FROM dispatches WHERE shipment_id = :s ORDER BY id DESC', { s: sh.id }) : null; const sid = sh ? sh.id : 0;
  const uniq = (a) => [...new Set(a.filter(Boolean).map(Number))];
  for (const id of uniq([o && o.driver_id, d && d.driver_id])) {
    const busy = await one("SELECT id FROM booking_offers WHERE driver_id = :i AND booking_id <> :b AND booking_status IN ('DRIVER_ASSIGNED','PICKED_UP','IN_TRANSIT')", { i: id, b: bookingId })
      || await one("SELECT id FROM dispatches WHERE driver_id = :i AND status = 'Assigned' AND shipment_id <> :s", { i: id, s: sid })
      || await one("SELECT id FROM dispatch_jobs WHERE driver_id = :i AND status NOT IN ('Cancelled','Completed','Delivered') AND (booking_id IS NULL OR booking_id <> :b)", { i: id, b: bookingId });
    if (!busy) await run("UPDATE drivers SET status = 'Available', updated_at = :n WHERE id = :i AND status IN ('On Trip','Assigned')", { n: now(), i: id });
  }
  for (const id of uniq([o && o.vehicle_id, d && d.vehicle_id])) {
    const busy = await one("SELECT id FROM booking_offers WHERE vehicle_id = :i AND booking_id <> :b AND booking_status IN ('VEHICLE_ASSIGNED','DRIVER_ASSIGNED','PICKED_UP','IN_TRANSIT')", { i: id, b: bookingId })
      || await one("SELECT id FROM dispatches WHERE vehicle_id = :i AND status = 'Assigned' AND shipment_id <> :s", { i: id, s: sid })
      || await one("SELECT id FROM dispatch_jobs WHERE vehicle_id = :i AND status NOT IN ('Cancelled','Completed','Delivered') AND (booking_id IS NULL OR booking_id <> :b)", { i: id, b: bookingId });
    if (!busy) await run("UPDATE vehicles SET status = 'Available', updated_at = :n WHERE id = :i AND status IN ('On Trip','Assigned','Allocated')", { n: now(), i: id });
  }
}

// ── hold / resume ───────────────────────────────────────────────────────────────────────────
async function hold(bookingId, b, c) {
  guard(c); await ensure(); b = b || {}; const reason = String(b.reason || '').trim(); if (reason.length < 3) throw err(422, 'Enter the reason for the hold (at least 3 characters).', { reason: 'Required.' });
  const kind = b.kind === 'delayed' ? 'delayed' : 'hold'; const cur = await stageOf(bookingId); if (cur.on_hold) throw err(409, 'This trip is already on hold.');
  if (cur.stage === 'completed') throw err(409, 'A completed trip cannot be put on hold.'); const { sh } = await context(bookingId); const p = who(c);
  await sequelize.transaction(async (t) => {
    await upsertState(t, bookingId, sh ? sh.id : null, { stage: cur.stage, on_hold: true, hold_kind: kind, hold_reason: reason.slice(0, 255) });
    await addEvent(t, { booking_id: bookingId, shipment_id: sh ? sh.id : null, kind: 'hold', from: cur.stage, stage: cur.stage, note: reason, actor_type: 'admin', actor_id: p.id, actor_name: p.name });
    if (sh && sh.status !== 'Cancelled') {
      const to = kind === 'delayed' ? 'Delayed' : 'On Hold'; await run('UPDATE shipments SET status = :s, hold_from_status = :h, updated_at = :n WHERE id = :i', { s: to, h: sh.status === 'On Hold' || sh.status === 'Delayed' ? sh.hold_from_status || null : sh.status, n: now(), i: sh.id }, t).catch(() => {});
      await run('INSERT INTO status_histories (subject_type, subject_id, from_status, to_status, note, user_id, created_at) VALUES (:ty,:id,:f,:t,:note,:u,:n)', { ty: 'App\\Models\\Shipment', id: sh.id, f: sh.status, t: to, note: reason, u: p.id, n: now() }, t);
    }
    await run("INSERT INTO booking_status_history (booking_id, kind, from_status, to_status, action, remarks, user_name, user_role, created_at) VALUES (:b,'trip',:f,:t,:a,:r,:un,'admin',:n)", { b: bookingId, f: cur.stage_label, t: kind === 'delayed' ? 'Delayed' : 'On hold', a: kind === 'delayed' ? 'Trip delayed' : 'Trip put on hold', r: reason, un: p.name, n: now() }, t).catch(() => {});
  });
  await notifyAll(bookingId, { event: kind === 'delayed' ? 'trip_delayed' : 'trip_hold', stage: cur.stage, note: reason, by: p.name });
  return stageOf(bookingId);
}
async function resume(bookingId, b, c) {
  guard(c); await ensure(); const cur = await stageOf(bookingId); if (!cur.on_hold) throw err(409, 'This trip is not on hold.'); const { sh } = await context(bookingId); const p = who(c); const def = stageDef(cur.stage); const note = b && b.note ? String(b.note).slice(0, 500) : null;
  await sequelize.transaction(async (t) => {
    await upsertState(t, bookingId, sh ? sh.id : null, { on_hold: false, hold_kind: null, hold_reason: null });
    await addEvent(t, { booking_id: bookingId, shipment_id: sh ? sh.id : null, kind: 'resume', from: cur.stage, stage: cur.stage, note, actor_type: 'admin', actor_id: p.id, actor_name: p.name });
    if (sh && ['On Hold', 'Delayed'].includes(sh.status)) {
      await run('UPDATE shipments SET status = :s, hold_from_status = NULL, updated_at = :n WHERE id = :i', { s: def.ship || sh.hold_from_status || 'In Transit', n: now(), i: sh.id }, t).catch(() => {});
      await run('INSERT INTO status_histories (subject_type, subject_id, from_status, to_status, note, user_id, created_at) VALUES (:ty,:id,:f,:t,:note,:u,:n)', { ty: 'App\\Models\\Shipment', id: sh.id, f: sh.status, t: def.ship || 'In Transit', note: note || 'Resumed', u: p.id, n: now() }, t);
    }
    await run("INSERT INTO booking_status_history (booking_id, kind, from_status, to_status, action, remarks, user_name, user_role, created_at) VALUES (:b,'trip','On hold',:t,'Trip resumed',:r,:un,'admin',:n)", { b: bookingId, t: def.label, r: note, un: p.name, n: now() }, t).catch(() => {});
  });
  await notifyAll(bookingId, { event: 'trip_resume', stage: cur.stage, note, by: p.name });
  return stageOf(bookingId);
}

// ── notifications: customer + transporter + assigned driver, with the ids in `data` ───────────
async function notifyAll(bookingId, e) {
  try {
    const { o, bk, sh, d, dj } = e.ctx || await context(bookingId); const s = await stageOf(bookingId); const def = stageDef(e.stage || s.stage); const ref = sh ? sh.number : bk.number;
    const ev = e.event; const label = def.label; const skip = e.skip || []; const driverId = (d && d.driver_id) || o.driver_id || null;
    const T = { trip_move: ['Trip update', `${ref}: ${label}${e.location ? ' — ' + e.location : ''}.`], trip_hold: ['Trip on hold', `${ref} is on hold${e.note ? ': ' + e.note : ''}.`], trip_delayed: ['Trip delayed', `${ref} is delayed${e.note ? ': ' + e.note : ''}.`], trip_resume: ['Trip resumed', `${ref} has resumed (${label}).`], trip_pod: ['Proof of delivery updated', `${ref}: proof of delivery is ${s.pod_label.toLowerCase()}.`] }[ev] || ['Trip update', `${ref}: ${label}.`];
    const ids = { booking_id: bookingId, shipment_id: sh ? sh.id : null, trip_id: d ? d.id : null, assignment_id: d ? d.id : null, dispatch_id: d ? d.id : null, job_id: dj ? dj.id : null, reference: ref, event: ev, stage: s.stage, stage_label: def.label, on_hold: s.on_hold, pod_status: s.pod_status };
    const clean = (x) => Object.fromEntries(Object.entries(x).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => [k, v]));
    const customerBody = ev === 'trip_move' ? `${def.text}${e.location ? ' Location: ' + e.location + '.' : ''}` : T[1];
    if (bk.customer_id && !skip.includes('customer')) await require('./Notifier').notify(bk.customer_id, 'trip_milestone', T[0], ev === 'trip_move' ? `${ref}: ${customerBody}` : T[1], clean({ ...ids, status: s.stage, type: 'trip_milestone' })).catch((x) => console.error('[trip-control] customer notice', x.message));
    if (o.transporter_id && !skip.includes('transporter')) await require('./FleetGeo').notify(o.transporter_id, T[0], T[1], clean({ ...ids, status: def.ptr, type: 'trip_update', notification_type: 'trip_update', entity: 'booking', entity_id: bookingId, scope: 'booking_update', ref_id: bookingId })).catch((x) => console.error('[trip-control] transporter notice', x.message));
    if (driverId && !skip.includes('driver')) await require('./driver/kit').notifyDriver(driverId, 'trips', T[0], T[1], clean({ ...ids, status: s.on_hold ? 'on_hold' : def.drvShow })).catch((x) => console.error('[trip-control] driver notice', x.message));
    if (driverId && !skip.includes('driver')) require('./SmartAlert').pushDriver(driverId, T[0], T[1], clean({ ...ids, type: 'trip_update', status: s.on_hold ? 'on_hold' : def.drvShow })).catch(() => {});
  } catch (x) { console.error('[trip-control] notify failed for booking', bookingId, x.message); }
}

// ── vehicle position set by Admin ─────────────────────────────────────────────────────────────
async function points(bookingId) { try { const GP = require('./GeoPoints'); const p = await GP.bookingPoints(bookingId); return { pickup: p && p.pickup_point && p.pickup_point.lat != null ? p.pickup_point : null, delivery: p && p.delivery_point && p.delivery_point.lat != null ? p.delivery_point : null }; } catch (e) { return { pickup: null, delivery: null }; } }
/** Set the vehicle's position: { lat, lng, label } or { city } or { preset: 'pickup' | 'delivery' | 'percent', percent }. Stored as a position "set by admin" (never presented as live GPS). */
async function setPosition(bookingId, b, c, opts) {
  guard(c); await ensure(); b = b || {}; const { o, sh, d } = await context(bookingId); if (!d || !d.driver_id) throw err(409, 'Assign a vehicle and a driver and create the shipment first: there is no trip to place a vehicle on.');
  let lat = b.lat != null && b.lat !== '' ? Number(b.lat) : null; let lng = b.lng != null && b.lng !== '' ? Number(b.lng) : null; let label = b.label ? String(b.label).trim() : null; const pts = await points(bookingId);
  if (lat == null && b.preset === 'pickup' && pts.pickup) { lat = pts.pickup.lat; lng = pts.pickup.lng; label = label || 'Pickup point'; }
  if (lat == null && b.preset === 'delivery' && pts.delivery) { lat = pts.delivery.lat; lng = pts.delivery.lng; label = label || 'Delivery point'; }
  if (lat == null && b.preset === 'percent' && pts.pickup && pts.delivery) { const f = Math.min(100, Math.max(0, Number(b.percent) || 0)) / 100; lat = pts.pickup.lat + (pts.delivery.lat - pts.pickup.lat) * f; lng = pts.pickup.lng + (pts.delivery.lng - pts.pickup.lng) * f; label = label || `${Math.round(f * 100)}% of the way to the delivery point`; }
  if (lat == null && b.city) { const cp = require('./GeoPoints').cityPoint(b.city); if (!cp) throw err(422, `Could not find "${b.city}". Pick a place from the list or enter latitude and longitude.`, { city: 'Unknown place.' }); lat = cp[0]; lng = cp[1]; label = label || String(b.city).trim(); }
  if (!(Math.abs(lat) <= 90) || !(Math.abs(lng) <= 180) || lat == null || lng == null || Number.isNaN(lat) || Number.isNaN(lng)) throw err(422, 'Enter a valid position (city, route point or latitude / longitude).', { lat: 'Invalid.' });
  label = (label || `${lat.toFixed(5)}, ${lng.toFixed(5)}`).slice(0, 160); const p = who(c); const at = now();
  await require('../models').DriverRecord.create({ driver_id: d.driver_id, dispatch_id: d.id, kind: 'location', status: 'synced', data: { lat, lng, speed: 0, accuracy: 5, recorded_at: at.toISOString(), simulated: true, admin_set: true, label, set_by: p.name } });
  await sequelize.transaction(async (t) => {
    await upsertState(t, bookingId, sh ? sh.id : null, { pos_lat: lat, pos_lng: lng, pos_label: label, pos_set_at: at, pos_set_by: p.name });
    if (sh) { await run('UPDATE shipments SET current_location = :l, last_tracked_at = :a, updated_at = :a WHERE id = :i', { l: label, a: at, i: sh.id }, t); await run("INSERT INTO shipment_tracking_events (shipment_id, event_type, latitude, longitude, description, source, occurred_at, created_at) VALUES (:s,'GPS Position',:la,:lo,:d,'Admin',:at,:at)", { s: sh.id, la: lat, lo: lng, d: `Position set by Admin: ${label}`, at }, t).catch(() => {}); }
    const cur = await stageOf(bookingId); await addEvent(t, { booking_id: bookingId, shipment_id: sh ? sh.id : null, kind: 'position', from: cur.stage, stage: cur.stage, note: 'Vehicle position set by Admin', location: label, lat, lng, at, actor_type: 'admin', actor_id: p.id, actor_name: p.name });
  });
  try { require('./DemoDrive').pinTo(d.id, d.driver_id, lat, lng, label); } catch (e) { /* the pin only keeps the spot alive */ }
  if (!(opts && opts.quiet)) await notifyAll(bookingId, { event: 'trip_move', stage: (await stageOf(bookingId)).stage, location: label, note: null, by: p.name });
  return { lat, lng, label, set_by_admin: true, set_at: at.toISOString(), set_by: p.name };
}

// ── route checkpoints (planned by Admin; the Driver app confirms arrival / departure at each) ─────────
async function checkpointRows(dispatchId) {
  if (!dispatchId) return [];
  const plan = await q("SELECT id, data, created_at FROM driver_records WHERE dispatch_id = :d AND kind = 'checkpoint_plan' ORDER BY id", { d: dispatchId }); const done = await q("SELECT ref, created_at FROM driver_records WHERE dispatch_id = :d AND kind = 'checkpoint'", { d: dispatchId });
  return plan.map((p, i) => { const x = J(p.data); return { id: Number(p.id), order: i + 1, name: x.name || null, address: x.address || x.name || null, lat: x.lat != null ? Number(x.lat) : null, lng: x.lng != null ? Number(x.lng) : null, arrival: (done.find((r) => r.ref === `${p.id}:arrival`) || {}).created_at || null, departure: (done.find((r) => r.ref === `${p.id}:departure`) || {}).created_at || null }; });
}
/** Add a checkpoint (a border post, toll plaza, rest stop ...) to the trip's route. b: { name, address?, lat?, lng? | city? } */
async function addCheckpoint(bookingId, b, c) {
  guard(c); await ensure(); b = b || {}; const { d } = await context(bookingId); if (!d || !d.driver_id) throw err(409, 'Assign a vehicle and a driver and create the shipment first: there is no driver trip to add a checkpoint to.');
  const name = String(b.name || '').trim(); if (name.length < 2) throw err(422, 'Enter the checkpoint name.', { name: 'Required.' });
  let lat = b.lat != null && b.lat !== '' ? Number(b.lat) : null; let lng = b.lng != null && b.lng !== '' ? Number(b.lng) : null;
  if (lat == null && b.city) { const cp = require('./GeoPoints').cityPoint(b.city); if (cp) { lat = cp[0]; lng = cp[1]; } }
  if ((lat != null || lng != null) && (!(Math.abs(lat) <= 90) || !(Math.abs(lng) <= 180))) throw err(422, 'Latitude / longitude is out of range.', { lat: 'Invalid.' });
  const rec = await require('../models').DriverRecord.create({ driver_id: d.driver_id, dispatch_id: d.id, kind: 'checkpoint_plan', status: 'planned', data: { name: name.slice(0, 120), address: b.address ? String(b.address).slice(0, 255) : name.slice(0, 120), lat, lng, planned_by: who(c).name } });
  const sh = await one('SELECT id FROM shipments WHERE booking_id = :b ORDER BY id DESC', { b: bookingId });
  await run("INSERT INTO booking_status_history (booking_id, kind, action, remarks, user_name, user_role, created_at) VALUES (:b,'trip','Route checkpoint added',:r,:un,'admin',:n)", { b: bookingId, r: name.slice(0, 200), un: who(c).name, n: now() }).catch(() => {});
  try { await require('./driver/kit').notifyDriver(d.driver_id, 'trips', 'Route checkpoint added', `Checkpoint "${name}" was added to your route.`, { booking_id: bookingId, dispatch_id: d.id, assignment_id: d.id, shipment_id: sh ? sh.id : null, type: 'trip_update' }); } catch (e) { /* best effort */ }
  return { id: Number(rec.id), checkpoints: await checkpointRows(d.id) };
}
async function removeCheckpoint(bookingId, cpId, c) {
  guard(c); await ensure(); const { d } = await context(bookingId); if (!d) throw err(404, 'This booking has no driver trip.');
  const cp = await one("SELECT id FROM driver_records WHERE id = :i AND dispatch_id = :d AND kind = 'checkpoint_plan'", { i: cpId, d: d.id }); if (!cp) throw err(404, 'Checkpoint not found.');
  if (await one("SELECT id FROM driver_records WHERE dispatch_id = :d AND kind = 'checkpoint' AND ref LIKE :r", { d: d.id, r: `${cp.id}:%` })) throw err(409, 'The driver has already confirmed arrival at this checkpoint, so it cannot be removed.');
  await run('DELETE FROM driver_records WHERE id = :i', { i: cp.id }); return { checkpoints: await checkpointRows(d.id) };
}

// ── POD ───────────────────────────────────────────────────────────────────────────────────────
async function pod(bookingId, b, file, c) {
  guard(c); await ensure(); b = b || {}; const action = String(b.action || ''); const cur = await stageOf(bookingId);
  if (!['upload', 'approve', 'pending'].includes(action)) throw err(422, 'Choose upload, approve or pending.', { action: 'Invalid.' });
  if (idx(cur.stage) < idx('delivered')) throw err(409, 'Proof of delivery applies once the trip is Delivered.');
  const { sh, d } = await context(bookingId); if (!sh) throw err(409, 'This booking has no shipment.'); const p = who(c);
  if (action === 'upload') {
    if (!file) throw err(422, 'Choose the POD file to upload.', { file: 'Required.' });
    await require('./ShipmentOps').addDocument(sh.id, 'POD', file, c);
    await run("UPDATE shipments SET pod_path = COALESCE((SELECT path FROM shipment_documents WHERE shipment_id = :s AND doc_type = 'POD' ORDER BY id DESC LIMIT 1), pod_path), updated_at = :n WHERE id = :s", { s: sh.id, n: now() }).catch(() => {});
  }
  const status = action === 'upload' ? 'uploaded' : action === 'approve' ? 'approved' : 'pending';
  await sequelize.transaction(async (t) => {
    await upsertState(t, bookingId, sh.id, { pod_status: status });
    await addEvent(t, { booking_id: bookingId, shipment_id: sh.id, kind: 'pod', from: cur.stage, stage: cur.stage, note: `POD ${status}${b.note ? ': ' + b.note : ''}`, actor_type: 'admin', actor_id: p.id, actor_name: p.name });
    await run('INSERT INTO status_histories (subject_type, subject_id, from_status, to_status, note, user_id, created_at) VALUES (:ty,:id,:f,:t,:note,:u,:n)', { ty: 'App\\Models\\Shipment', id: sh.id, f: 'Delivered', t: status === 'pending' ? 'POD pending' : status === 'uploaded' ? 'POD uploaded' : 'POD approved', note: b.note || null, u: p.id, n: now() }, t);
  });
  if (status !== 'pending' && d && !(await one("SELECT id FROM driver_records WHERE dispatch_id = :d AND kind = 'pod'", { d: d.id }))) await run("INSERT INTO driver_records (driver_id, dispatch_id, kind, status, data, created_at, updated_at) VALUES (:dr,:d,'pod',:st,:data,:n,:n)", { dr: d.driver_id || null, d: d.id, st: status === 'approved' ? 'approved' : 'submitted', data: JSON.stringify({ submitted_at: new Date().toISOString(), source: 'admin', by: p.name }), n: now() }).catch(() => {});
  else if (d && status !== 'pending') await run("UPDATE driver_records SET status = :st, updated_at = :n WHERE dispatch_id = :d AND kind = 'pod'", { st: status === 'approved' ? 'approved' : 'submitted', n: now(), d: d.id }).catch(() => {});
  await notifyAll(bookingId, { event: 'trip_pod', stage: cur.stage, by: p.name });
  if (action !== 'pending') await require('./AutoFlow').completeAfterPod(bookingId);
  return stageOf(bookingId);
}

// ── admin: list + detail ──────────────────────────────────────────────────────────────────────
async function list(c, qs) {
  guard(c); await ensure(); qs = qs || {};
  const rows = await q(`SELECT o.booking_id, o.booking_status, o.transporter_id, o.vehicle_id, o.driver_id, o.updated_at offer_updated, b.number booking_no, b.origin, b.destination, b.customer_id, cu.name customer, t.name transporter, v.plate, dr.name driver
    FROM booking_offers o JOIN bookings b ON b.id = o.booking_id AND b.deleted_at IS NULL LEFT JOIN customers cu ON cu.id = b.customer_id LEFT JOIN transporters t ON t.id = o.transporter_id LEFT JOIN vehicles v ON v.id = o.vehicle_id LEFT JOIN drivers dr ON dr.id = o.driver_id
    WHERE o.transporter_id IS NOT NULL AND o.booking_status NOT IN (${PRE_ASSIGNMENT.map((x) => `'${x}'`).join(',')}) ORDER BY o.updated_at DESC`);
  const out = [];
  for (const r of rows) {
    const s = await stageOf(r.booking_id, { booking_status: r.booking_status, transporter_id: r.transporter_id, vehicle_id: r.vehicle_id, driver_id: r.driver_id }); const wantDone = qs.include_completed || qs.status === 'all' || qs.status === 'completed'; if (s.stage === 'completed' && !wantDone) continue; if (qs.status === 'completed' && s.stage !== 'completed') continue;
    const sh = await one('SELECT id, number FROM shipments WHERE booking_id = :b AND deleted_at IS NULL ORDER BY id DESC', { b: r.booking_id });
    const upd = [s.updated_at, r.offer_updated].filter(Boolean).map((x) => new Date(x).getTime()).sort((a, b) => b - a)[0];
    out.push({ booking_id: Number(r.booking_id), booking_no: r.booking_no, shipment_id: sh ? Number(sh.id) : null, shipment_no: sh ? sh.number : null, customer: r.customer, transporter: r.transporter, driver: r.driver, vehicle: r.plate, route: `${r.origin} → ${r.destination}`, origin: r.origin, destination: r.destination, stage: s.stage, stage_label: s.stage_label, stage_index: s.index, on_hold: s.on_hold, hold_reason: s.hold_reason, pod_status: s.pod_status, last_update: upd ? new Date(upd).toISOString() : null });
  }
  const term = String(qs.q || '').trim().toLowerCase(); return { stages: STAGES.map((x) => ({ key: x.key, label: x.label })), trips: term ? out.filter((t) => [t.booking_no, t.shipment_no, t.customer, t.transporter, t.driver, t.vehicle, t.route].join(' ').toLowerCase().includes(term)) : out };
}
async function detail(bookingId, c) {
  guard(c); await ensure(); const { o, bk, sh, d, dj } = await context(bookingId); const s = await stageOf(bookingId);
  const events = await q('SELECT * FROM trip_stage_events WHERE booking_id = :b ORDER BY occurred_at DESC, id DESC LIMIT 200', { b: bookingId });
  const lastAt = {}; for (const e of [...events].reverse()) if (e.kind === 'move') lastAt[e.stage] = e;
  const kt = d ? await knownTimes(bookingId, d.id).catch(() => ({})) : {};   /* a stage with no move event of its own (e.g. Unloading) shows the time the driver app recorded for it */
  const names = await one('SELECT (SELECT name FROM customers WHERE id = :c) customer, (SELECT name FROM transporters WHERE id = :t) transporter, (SELECT name FROM drivers WHERE id = :d) driver, (SELECT plate FROM vehicles WHERE id = :v) vehicle', { c: bk.customer_id || 0, t: o.transporter_id || 0, d: o.driver_id || 0, v: o.vehicle_id || 0 });
  const pts = await points(bookingId); const next = s.index < KEY.length - 1 ? STAGES[s.index + 1] : null;
  const depots = o.transporter_id ? await q('SELECT name, lat, lng FROM partner_depots WHERE transporter_id = :t AND deleted_at IS NULL AND lat IS NOT NULL ORDER BY id LIMIT 30', { t: o.transporter_id }).catch(() => []) : [];
  const live = await one("SELECT data, created_at FROM driver_records WHERE kind = 'location' AND dispatch_id = :d ORDER BY id DESC", { d: d ? d.id : 0 }).catch(() => null); const ld = live ? J(live.data) : null;
  return {
    booking: { id: Number(bk.id), number: bk.number, origin: bk.origin, destination: bk.destination, customer: names.customer, transporter: names.transporter, driver: names.driver, vehicle: names.vehicle, shipment_id: sh ? Number(sh.id) : null, shipment_number: sh ? sh.number : null, job_number: dj ? dj.number : null },
    stage: s.stage, stage_label: s.stage_label, stage_index: s.index, on_hold: s.on_hold, hold_kind: s.hold_kind, hold_reason: s.hold_reason, pod_status: s.pod_status, pod_label: s.pod_label,
    next: next ? { key: next.key, label: next.label } : null, can_move: !s.on_hold && !!next,
    stages: STAGES.map((x, i) => ({ key: x.key, label: x.label, state: i < s.index ? 'done' : i === s.index ? 'current' : 'upcoming', at: lastAt[x.key] ? lastAt[x.key].occurred_at : (i < s.index && kt[x.key] ? kt[x.key] : null), by: lastAt[x.key] ? lastAt[x.key].actor_name : (i < s.index && kt[x.key] ? 'Driver app' : null), location: lastAt[x.key] ? lastAt[x.key].location : null })),
    timeline: events.map((e) => ({ id: Number(e.id), kind: e.kind, from_stage: e.from_stage, stage: e.stage, stage_label: (stageDef(e.stage) || {}).label || e.stage, note: e.note, location: e.location, at: e.occurred_at, by: e.actor_name, by_type: e.actor_type })),
    position: ld && ld.lat != null ? { lat: Number(ld.lat), lng: Number(ld.lng), label: ld.label || null, updated_at: ld.recorded_at || live.created_at, set_by_admin: !!ld.admin_set, source: ld.admin_set ? 'admin' : (ld.simulated ? 'simulated' : 'gps') } : null,
    checkpoints: await checkpointRows(d ? d.id : null), delivery_otp: await require('./DeliveryOtp').describe(d ? d.id : null),
    place_options: { pickup: pts.pickup ? { lat: pts.pickup.lat, lng: pts.pickup.lng, label: `Pickup — ${bk.origin}` } : null, delivery: pts.delivery ? { lat: pts.delivery.lat, lng: pts.delivery.lng, label: `Delivery — ${bk.destination}` } : null, depots: depots.map((x) => ({ lat: Number(x.lat), lng: Number(x.lng), label: x.name })) },
  };
}

// ── customer-facing step list ─────────────────────────────────────────────────────────────────
/** [{ code, label, location, at, state: done | current | upcoming }] for the customer app's milestone screen. */
async function customerSteps(shipment) {
  try {
    if (!shipment || !shipment.booking_id) return null; const s = await stageOf(shipment.booking_id); await ensure();
    const ev = await q("SELECT stage, location, occurred_at FROM trip_stage_events WHERE booking_id = :b AND kind = 'move' ORDER BY id", { b: shipment.booking_id }); const at = {}; for (const e of ev) at[e.stage] = e;
    const created = shipment.created_at || null;
    return STAGES.map((x, i) => { const e = at[x.key]; const place = ['at_pickup', 'loading', 'loaded'].includes(x.key) ? shipment.origin : ['at_delivery', 'unloading', 'delivered', 'completed'].includes(x.key) ? shipment.destination : null;
      return { code: x.key, label: x.label, location: (e && e.location) || (i === s.index && x.key === 'in_transit' ? shipment.current_location : null) || place, at: e ? new Date(e.occurred_at).toISOString() : (x.key === 'confirmed' && created ? new Date(created).toISOString() : null), state: s.on_hold && i === s.index ? 'current' : i < s.index ? 'done' : i === s.index ? 'current' : 'upcoming' }; });
  } catch (e) { return null; }
}

module.exports = { realignReplayed, noteDelay, addCheckpoint, removeCheckpoint, checkpointRows, catchUp, syncedStage, STAGES, KEY, stageDef, ensure, stageOf, summary, summaries, driverStatus, applyStage, noteExternal, noteDriver, notePartner, noteOffer, hold, resume, setPosition, pod, list, detail, customerSteps, derive };
