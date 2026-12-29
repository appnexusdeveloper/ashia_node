'use strict';
/**
 * Dispatch & Allocation. A dispatch request is a dispatch_job in `Pending`; the same row then moves through allocation, scheduling,
 * approval, release and departure. Reuses bookings, shipments, transporters (+contracts/profiles), vehicles, drivers, shipment documents,
 * tracking, ShipmentOps' status machine (applyStatus), the legacy `dispatches` row and the customer Notifier. Resource writes are serialised
 * (process mutex + row locks on PostgreSQL) and every change is audited; assignments are never deleted, only released.
 */
const models = require('../models');
const Ship = require('./ShipmentOps');

const sq = models.sequelize;
const rows = (sql, r, t) => sq.query(sql, { replacements: r || {}, type: 'SELECT', transaction: t });
const one = async (sql, r, t) => (await rows(sql, r, t))[0] || null;
const run = (sql, r, t) => sq.query(sql, { replacements: r || {}, transaction: t });
const err = (status, message, errors) => Object.assign(new Error(message), { status, errors });
const now = () => new Date();
const PG = sq.getDialect() === 'postgres';
const D = {};

D.STATUSES = ['Pending', 'Awaiting Allocation', 'Partially Allocated', 'Fully Allocated', 'Scheduled', 'Pending Approval', 'Changes Requested', 'Approved', 'Ready for Dispatch', 'Dispatched', 'In Transit', 'Delayed', 'On Hold', 'Completed', 'Cancelled'];
D.PRIORITIES = ['Low', 'Normal', 'High', 'Urgent'];
D.REASSIGN_TYPES = ['Transporter', 'Vehicle', 'Driver', 'Pickup Date', 'Dispatch Schedule', 'Route'];
D.REASSIGN_REASONS = ['Vehicle Breakdown', 'Driver Unavailable', 'Transporter Unavailable', 'Route Disruption', 'Capacity Mismatch', 'Operational Issue', 'Customer Request', 'Other'];
D.CANCEL_REASONS = ['Customer Cancellation', 'Shipment Cancelled', 'Vehicle Breakdown', 'Transporter Unavailable', 'Driver Unavailable', 'Operational Restrictions', 'Other'];
D.RECOVERY_ACTIONS = ['Stopped en route', 'Returned to origin', 'Cargo transferred to another vehicle'];
D.APPROVERS = Ship.APPROVERS;
const PRE = ['Awaiting Allocation', 'Partially Allocated', 'Fully Allocated', 'Scheduled', 'Changes Requested'];
const COMMITTED = ['Approved', 'Ready for Dispatch'];
const DEPARTED = ['Dispatched', 'In Transit', 'Delayed'];
const TERMINAL = ['Completed', 'Cancelled'];
const BUF_H = () => (process.env.DISPATCH_BUFFER_HOURS === undefined ? 2 : Number(process.env.DISPATCH_BUFFER_HOURS));
const BLOCKED_V = ['maintenance', 'under maintenance', 'inactive', 'blocked', 'suspended', 'retired'];
const BLOCKED_D = ['inactive', 'suspended', 'on leave', 'blocked', 'terminated', 'rejected', 'application pending', 'under review', 'unavailable', 'off duty'];
const SQ_TERM = "('Cancelled','Completed')";
const KIND_COL = { Transporter: 'transporter_id', Vehicle: 'vehicle_id', Driver: 'driver_id' };

// ───────── utilities
const toD = (v) => { if (!v) return null; if (v instanceof Date) return isNaN(v) ? null : v; let s = String(v).trim(); if (/^\d{4}-\d\d-\d\d \d/.test(s)) s = s.replace(' ', 'T').replace(/\s*\+00:00$/, 'Z'); const d = new Date(s); return isNaN(d) ? null : d; };
const ymd = (v) => { if (!v) return null; if (v instanceof Date) return v.toISOString().slice(0, 10); return String(v).slice(0, 10); };
const iso = (d) => (d ? d.toISOString() : null);
const capKg = (s) => { if (s == null) return null; const m = /([\d.,]+)\s*(kgs?|tonnes?|tons?|mt|t)?\b/i.exec(String(s)); if (!m) return null; const n = parseFloat(m[1].replace(/,/g, '')); if (!isFinite(n)) return null; const u = (m[2] || '').toLowerCase(); if (!u) return n < 100 ? n * 1000 : n; return u.startsWith('kg') ? n : n * 1000; };
const arr = (v) => { if (Array.isArray(v)) return v; try { const j = JSON.parse(v || '[]'); return Array.isArray(j) ? j : []; } catch (e) { return String(v || '').split(',').map((x) => x.trim()).filter(Boolean); } };
const ctxOf = (c) => ({ user: c && c.user ? c.user : null, ip: c && c.ip ? c.ip : null });
const uid = (c) => (ctxOf(c).user ? ctxOf(c).user.id : null);
const isApprover = (u) => !!u && D.APPROVERS.includes(u.role);
const need = (b, f, msg) => { if (b[f] === undefined || b[f] === null || String(b[f]).trim() === '') throw err(422, msg || `${f} is required.`, { [f]: msg || 'Required.' }); };
const oneOf = (v, list, f) => { if (!list.includes(v)) throw err(422, `Select a valid ${f.replace(/_/g, ' ')}.`, { [f]: 'Invalid value.' }); };

const driverHook = (t, jobId, kind) => { const f = () => require('./driver/ops').tripEvent(jobId, kind).catch(() => {}); if (t && t.afterCommit) t.afterCommit(f); else f(); };
let chain = Promise.resolve();
const exclusive = (fn) => { const p = chain.then(() => fn()); chain = p.catch(() => {}); return p; };
const tx = (fn) => exclusive(() => sq.transaction(fn));
const lock = async (t, table, id) => { if (PG) await run(`SELECT id FROM ${table} WHERE id = :id FOR UPDATE`, { id }, t); };

async function audit(t, jobId, action, c, o = {}) {
  const { user, ip } = ctxOf(c);
  await run('INSERT INTO dispatch_audit_logs (job_id, action, detail, old_values, new_values, user_id, user_name, user_role, ip_address, created_at, updated_at) VALUES (:j,:a,:d,:o,:n,:u,:un,:ur,:ip,:at,:at)', {
    j: jobId, a: action, d: String(o.detail || action).slice(0, 500), o: o.old ? JSON.stringify(o.old) : null, n: o.new ? JSON.stringify(o.new) : null, u: user ? user.id : null, un: user ? user.name : 'System', ur: user ? user.role : null, ip, at: now(),
  }, t);
}
async function setStatus(t, job, to, c, note) {
  const from = job.status; if (from === to) return;
  await run('UPDATE dispatch_jobs SET status = :to, prev_status = :from, updated_at = :at WHERE id = :id', { to, from, at: now(), id: job.id }, t);
  await run('INSERT INTO dispatch_status_history (job_id, from_status, to_status, note, user_id, created_at, updated_at) VALUES (:j,:f,:t,:n,:u,:at,:at)', { j: job.id, f: from, t: to, n: note ? String(note).slice(0, 500) : null, u: uid(c), at: now() }, t);
  job.prev_status = from; job.status = to;
  // customer timeline (booking_status_history) and a driver push, so the apps follow the dispatch lifecycle as it happens
  const CUST = { Scheduled: 'Dispatch scheduled', 'Ready for Dispatch': 'Dispatch released', Dispatched: 'Dispatched', 'In Transit': 'In transit' };
  if (CUST[to] && job.booking_id) await run("INSERT INTO booking_status_history (booking_id, kind, action, remarks, user_name, user_role, created_at) VALUES (:b,'assignment',:a,NULL,'ASHIA Operations','system',:at)", { b: job.booking_id, a: CUST[to], at: now() }, t).catch(() => {});
  if (['Ready for Dispatch', 'Dispatched'].includes(to) && job.driver_id) { const dr = job.driver_id; const f = () => Promise.resolve().then(() => require('./SmartAlert').pushDriver(dr, to === 'Dispatched' ? 'Trip dispatched' : 'Dispatch released', to === 'Dispatched' ? 'Departure was confirmed. You can start your trip.' : 'Departure authorised by Operations. You can start your trip.', { type: 'dispatch_released', notification_type: 'dispatch_released', booking_id: job.booking_id, dispatch_job_id: job.id, action: 'refresh_readiness' })).catch(() => {}); if (t && t.afterCommit) t.afterCommit(f); else f(); }
  // the driver's departure request is answered by the release / departure itself: resolve it so the driver app flips to "Departure Authorised"
  if (['Ready for Dispatch', 'Dispatched'].includes(to) && job.shipment_id) { const dx = await one('SELECT id FROM dispatches WHERE shipment_id = :s', { s: job.shipment_id }, t); if (dx) await run("UPDATE driver_records SET status = 'approved', updated_at = :at WHERE dispatch_id = :d AND kind = 'departure_request' AND status = 'pending'", { d: dx.id, at: now() }, t).catch(() => {}); }
  if (job.vehicle_id) { const VF = require('./VehicleFleet'); if (to === 'Dispatched' || to === 'In Transit') await VF.markOnTrip(job.vehicle_id, t); else if (to === 'Completed' || to === 'Cancelled') await VF.afterTrip(job.vehicle_id, t); }
}
const notifyAfter = (t, job, title, body) => { if (!job.customer_id) return; const f = () => Promise.resolve().then(() => require('./Notifier').notify(job.customer_id, 'dispatch', title, body, { dispatch_id: job.id, shipment_id: job.shipment_id })).catch(() => {}); if (t && t.afterCommit) t.afterCommit(f); else f(); };
const AWAIT = 'awaiting_transporter_acceptance';
/** Hard gate: nothing past allocation may proceed while the assigned transporter has not accepted the offer (NULL = legacy job, treated as accepted). */
const needAccepted = (j, action) => { if (j.transporter_id && j.acceptance_status && j.acceptance_status !== 'accepted') throw Object.assign(err(409, `Awaiting transporter acceptance: the transporter must accept job ${j.number} before you can ${action}.`, { acceptance_status: j.acceptance_status }), { code: 'job_not_accepted' }); };
D.needAccepted = needAccepted;
const mustJob = async (id, t) => { const j = await one('SELECT * FROM dispatch_jobs WHERE id = :id', { id }, t); if (!j) throw err(404, 'Dispatch job not found.'); return j; };

const JOB_SELECT = `SELECT j.*, CASE WHEN j.transporter_id IS NOT NULL AND j.acceptance_status = 'awaiting_transporter_acceptance' THEN 'Awaiting transporter acceptance' WHEN j.acceptance_status = 'rejected' THEN 'Rejected by transporter' END acceptance_label, s.number shipment_number, s.status shipment_status, s.current_location, s.last_tracked_at, b.number booking_number, b.status booking_status, c.name customer_name, s.cargo_description,
  (SELECT COUNT(*) FROM driver_records dr0 JOIN dispatches dx0 ON dx0.id = dr0.dispatch_id WHERE dx0.shipment_id = j.shipment_id AND dr0.kind = 'departure_request' AND dr0.status = 'pending') departure_requested, t.name transporter_name, t.code transporter_code, v.plate vehicle_plate, v.type vehicle_type, d.name driver_name, d.phone driver_phone
  FROM dispatch_jobs j JOIN shipments s ON s.id = j.shipment_id LEFT JOIN bookings b ON b.id = j.booking_id LEFT JOIN customers c ON c.id = j.customer_id
  LEFT JOIN transporters t ON t.id = j.transporter_id LEFT JOIN vehicles v ON v.id = j.vehicle_id LEFT JOIN drivers d ON d.id = j.driver_id`;
const jobRow = async (id, t) => { const j = await one(`${JOB_SELECT} WHERE j.id = :id`, { id }, t); if (!j) throw err(404, 'Dispatch job not found.'); return j; };

// ───────── requests (eligible approved bookings → jobs)
const ELIGIBLE_B = "('Approved','Confirmed','Shipment Created')";
const ELIGIBLE_S = "('Created','Confirmed','Pending','Pending Pickup')";
const REQ_SELECT = `SELECT s.id sid, s.number, s.booking_id, s.customer_id, s.origin, s.destination, s.priority s_priority, s.transport_mode s_mode, s.category, s.cargo_description, s.expected_pickup_date, s.pickup_date s_pickup, s.expected_delivery_date, s.delivery_date,
  s.route, b.pickup_date b_pickup, b.expected_delivery_date b_delivery, b.weight_kg, b.pickup_address, b.priority b_priority, b.transport_mode b_mode, b.cargo_category,
  (SELECT SUM(i.weight) FROM shipment_items i WHERE i.shipment_id = s.id) item_weight, (SELECT MAX(i.length || 'x' || i.width || 'x' || i.height) FROM shipment_items i WHERE i.shipment_id = s.id AND i.length IS NOT NULL) dims
  FROM shipments s JOIN bookings b ON b.id = s.booking_id`;
async function createJob(t, r, c) {
  const priority = D.PRIORITIES.includes(r.s_priority) ? r.s_priority : D.PRIORITIES.includes(r.b_priority) ? r.b_priority : 'Normal';
  const weight = Number(r.weight_kg) > 0 ? Number(r.weight_kg) : Number(r.item_weight) > 0 ? Number(r.item_weight) : null;
  const tmp = 'TMP-' + Math.random().toString(36).slice(2, 12);
  await run(`INSERT INTO dispatch_jobs (number, booking_id, shipment_id, customer_id, status, priority, cargo_weight_kg, cargo_dimensions, cargo_category, transport_mode, pickup_location, destination, route, pickup_date, expected_delivery_date, requested_at, created_by, created_at, updated_at)
    VALUES (:n,:b,:s,:c,'Pending',:p,:w,:dim,:cat,:m,:pl,:dest,:route,:pd,:ed,:at,:u,:at,:at)`, {
    n: tmp, b: r.booking_id, s: r.sid, c: r.customer_id, p: priority, w: weight, dim: r.dims || null, cat: r.cargo_category || r.category || null, m: r.s_mode || r.b_mode || 'Road', pl: r.pickup_address || r.origin, dest: r.destination, route: r.route || `${r.origin} → ${r.destination}`,
    pd: ymd(r.expected_pickup_date || r.s_pickup || r.b_pickup), ed: ymd(r.expected_delivery_date || r.delivery_date || r.b_delivery), at: now(), u: uid(c),
  }, t);
  const j = await one('SELECT id FROM dispatch_jobs WHERE number = :n', { n: tmp }, t);
  await run('UPDATE dispatch_jobs SET number = :n WHERE id = :id', { n: 'DJ-' + String(j.id).padStart(6, '0'), id: j.id }, t);
  await run('INSERT INTO dispatch_status_history (job_id, from_status, to_status, note, user_id, created_at, updated_at) VALUES (:j,NULL,\'Pending\',\'Dispatch request created\',:u,:at,:at)', { j: j.id, u: uid(c), at: now() }, t);
  await audit(t, j.id, 'Request Created', c, { detail: `Dispatch request for shipment ${r.number}` });
  // a transporter already accepted this booking in Available Bookings: the new job goes straight to them (no manual allocation)
  try { await sq.transaction({ transaction: t }, (t2) => autoAssignTx(t2, j.id, c)); } catch (e) { console.error('[dispatch] auto-assign on creation skipped:', e && e.message); }
  return j.id;
}
/** Accept means assigned: put the transporter who accepted the booking (booking_offers.acceptance_source = 'transporter') on its dispatch job, already accepted, with history. No-op when nobody accepted or the job already has a transporter. */
async function autoAssignTx(t, jobId, c) {
  const j = await one('SELECT id, booking_id, transporter_id, status FROM dispatch_jobs WHERE id = :i', { i: jobId }, t);
  if (!j || !j.booking_id || j.transporter_id || ['Cancelled', 'Completed'].includes(j.status)) return null;
  const o = await one("SELECT transporter_id, transporter_accepted_at FROM booking_offers WHERE booking_id = :b AND transporter_id > 0 AND acceptance_source = 'transporter'", { b: j.booking_id }, t);
  if (!o) return null;
  await assignTx(t, jobId, 'Transporter', { transporter_id: o.transporter_id, remarks: 'Auto-assigned: the transporter accepted the booking' }, c, 'assign', true);
  const at = o.transporter_accepted_at ? new Date(o.transporter_accepted_at) : now();
  await run("UPDATE dispatch_jobs SET acceptance_status = 'accepted', accepted_at = :at, offer_expires_at = NULL, updated_at = :n WHERE id = :id", { at, n: now(), id: jobId }, t);
  { const cur = await mustJob(jobId, t); if (cur.status === 'Pending') await derive(t, cur, c, 'Transporter accepted the booking', true); }   // skip "Awaiting Allocation": a transporter already took it
  await run('INSERT INTO dispatch_status_history (job_id, from_status, to_status, note, user_id, created_at, updated_at) VALUES (:j,:s,:s,:n,NULL,:at,:at)', { j: jobId, s: (await one('SELECT status FROM dispatch_jobs WHERE id = :i', { i: jobId }, t)).status, n: 'Transporter Accepted', at: now() }, t);
  await run("INSERT INTO booking_status_history (booking_id, kind, action, remarks, user_name, user_role, created_at) VALUES (:b,'assignment','Transporter assigned',NULL,'System','system',:at)", { b: j.booking_id, at: now() }, t).catch(() => {});
  await audit(t, jobId, 'Transporter Accepted', c, { detail: 'The transporter accepted the booking in Available Bookings and was assigned automatically.' });
  return { job_id: jobId, transporter_id: o.transporter_id };
}
/** Called right after a transporter wins a booking: assign them to the booking's open dispatch job when it exists (otherwise createJob does it when the job is created). */
D.autoAssignForBooking = (bookingId, c) => tx(async (t) => { const j = await one("SELECT id FROM dispatch_jobs WHERE booking_id = :b AND status NOT IN ('Cancelled','Completed') ORDER BY id DESC LIMIT 1", { b: bookingId }, t); return j ? autoAssignTx(t, j.id, c) : null; });

/** Trip over (Delivered / Completed): close the booking's open dispatch job, end its allocations and free the vehicle and driver straight away, so they no longer block a new allocation. */
D.completeForBooking = (bookingId, c) => tx(async (t) => {
  const jobs = await rows("SELECT * FROM dispatch_jobs WHERE booking_id = :b AND status NOT IN ('Cancelled','Completed')", { b: bookingId }, t); const freed = [];
  for (const j of jobs) {
    const veh = j.vehicle_id; const drv = j.driver_id;
    await setStatus(t, j, 'Completed', c || {}, 'Trip delivered: vehicle and driver released');
    await run("UPDATE dispatch_assignments SET active = :f, released_at = :at, release_reason = 'Trip completed', end_at = CASE WHEN end_at > :at THEN :at ELSE end_at END, updated_at = :at WHERE job_id = :j AND active = :tr", { f: false, tr: true, at: now(), j: j.id }, t);
    if (j.shipment_id) await run('UPDATE shipment_assignments SET active = :f, released_at = :at WHERE shipment_id = :id AND active = :tr', { f: false, tr: true, at: now(), id: j.shipment_id }, t).catch(() => {});
    const open = async (col, id) => Number((await one(`SELECT COUNT(*) n FROM dispatch_jobs WHERE ${col} = :i AND status NOT IN ('Cancelled','Completed') AND id <> :j`, { i: id, j: j.id }, t)).n) > 0;
    if (veh && !(await open('vehicle_id', veh))) { await run("UPDATE vehicles SET status = 'Available', updated_at = :at WHERE id = :i AND status IN ('On Trip','Assigned','Allocated')", { at: now(), i: veh }, t); freed.push('vehicle'); }
    if (drv && !(await open('driver_id', drv))) { await run("UPDATE drivers SET status = 'Available', updated_at = :at WHERE id = :i AND status IN ('On Trip','Assigned')", { at: now(), i: drv }, t); freed.push('driver'); }
    await audit(t, j.id, 'Resources Released', c || {}, { detail: `Trip ended: ${freed.join(' and ') || 'nothing'} released.` });
  }
  return { jobs: jobs.map((j) => j.id), freed };
}).then(async (r) => { await require('./SmartAlert').healDriverStatuses(); return r; });   // same driver + vehicle rule as every other release (other open trips are respected)
/** Idempotent: every approved booking's shipment that has no dispatch job yet becomes a pending request. */
D.ensureRequests = (c) => tx(async (t) => {
  const list = await rows(`${REQ_SELECT} WHERE s.deleted_at IS NULL AND b.deleted_at IS NULL AND b.status IN ${ELIGIBLE_B} AND COALESCE(b.approval_status,'') <> 'Rejected' AND s.status IN ${ELIGIBLE_S}
    AND NOT EXISTS (SELECT 1 FROM dispatch_jobs j WHERE j.shipment_id = s.id) ORDER BY s.id LIMIT 200`, {}, t);
  for (const r of list) await createJob(t, r, c);
  return list.length;
});
D.createRequest = (b, c) => tx(async (t) => {
  b = b || {}; need(b, 'shipment_id', 'Select a shipment.');
  const s = await one('SELECT * FROM shipments WHERE id = :id AND deleted_at IS NULL', { id: b.shipment_id }, t); if (!s) throw err(422, 'Shipment not found.', { shipment_id: 'Select an existing shipment.' });
  if (!s.booking_id) throw err(422, 'The shipment is not linked to a booking; only approved bookings can be dispatched.', { shipment_id: 'No linked booking.' });
  const bk = await one('SELECT * FROM bookings WHERE id = :id AND deleted_at IS NULL', { id: s.booking_id }, t);
  if (!bk || !['Approved', 'Confirmed', 'Shipment Created'].includes(bk.status)) throw err(422, `Booking ${bk ? bk.number : ''} is ${bk ? bk.status : 'missing'}; only approved bookings can be dispatched.`, { shipment_id: 'Booking is not approved.' });
  if (!['Created', 'Confirmed', 'Pending', 'Pending Pickup'].includes(s.status)) throw err(422, `Shipment ${s.number} is ${s.status} and cannot be dispatched.`, { shipment_id: `Shipment is ${s.status}.` });
  const dup = await one(`SELECT number, status FROM dispatch_jobs WHERE shipment_id = :id AND status NOT IN ${SQ_TERM}`, { id: s.id }, t);
  if (dup) throw err(409, `Shipment ${s.number} already has an active dispatch job (${dup.number}, ${dup.status}).`, { shipment_id: 'Duplicate active dispatch job.' });
  const r = await one(`${REQ_SELECT} WHERE s.id = :id`, { id: s.id }, t);
  const id = await createJob(t, r, c); return jobRow(id, t);
});

// ───────── validation of the request itself
async function requestIssues(j, t) {
  const issues = []; const warnings = [];
  const s = await one('SELECT status, cargo_description FROM shipments WHERE id = :id AND deleted_at IS NULL', { id: j.shipment_id }, t);
  if (!s) issues.push('Shipment is missing or deleted.'); else if (!['Created', 'Confirmed', 'Pending', 'Pending Pickup', 'Picked Up', 'On Hold'].includes(s.status) && !DEPARTED.includes(j.status)) issues.push(`Shipment is ${s.status}.`);
  const b = j.booking_id ? await one('SELECT status FROM bookings WHERE id = :id AND deleted_at IS NULL', { id: j.booking_id }, t) : null;
  if (!b || !['Approved', 'Confirmed', 'Shipment Created'].includes(b.status)) issues.push(`Booking is ${b ? b.status : 'missing'}, not approved.`);
  let cargoText = s && String(s.cargo_description || '').trim();
  if (s && !cargoText) {   // the description lives on the booking (cargo details), not always on the shipment row: use it, and copy it to the shipment
    const bc = await one('SELECT COALESCE((SELECT cd.description FROM booking_cargo_details cd WHERE cd.booking_id = :b), (SELECT bk.cargo_description FROM bookings bk WHERE bk.id = :b)) d', { b: j.booking_id || 0 }, t).catch(() => null);
    cargoText = bc && String(bc.d || '').trim(); if (cargoText) await run('UPDATE shipments SET cargo_description = :d, updated_at = :n WHERE id = :id AND (cargo_description IS NULL OR cargo_description = \'\')', { d: cargoText.slice(0, 255), n: now(), id: j.shipment_id }, t).catch(() => {});
  }
  if (!cargoText) issues.push('Cargo description is missing.');
  if (!(Number(j.cargo_weight_kg) > 0)) issues.push('Cargo weight is missing.');
  if (!String(j.pickup_location || '').trim() || !String(j.destination || '').trim()) issues.push('Pickup or destination is missing.');
  if (!j.pickup_date) issues.push('Pickup date is missing.');
  const docs = await one('SELECT COUNT(*) n FROM shipment_documents WHERE shipment_id = :id', { id: j.shipment_id }, t);
  if (!Number(docs.n)) warnings.push('No cargo documents uploaded yet. The customer uploads them with the booking, or Admin adds them on the shipment (Shipment > Documents); they are required before approval. The transporter and driver can read them once uploaded, but do not upload them.');
  return { issues, warnings };
}

// ───────── windows & conflicts
const winOf = async (j, t) => {
  const sc = await one('SELECT planned_dispatch_at, expected_arrival_at FROM dispatch_schedules WHERE job_id = :id AND active = :tr', { id: j.id, tr: true }, t);
  if (sc) return { start: toD(sc.planned_dispatch_at), end: toD(sc.expected_arrival_at) };
  // no schedule yet: the pickup day in the booking market's zone (its pickup time when known), not midnight UTC (which reads 05:30 for an Indian 08:00 pickup)
  const Z = require('../support/Zone'); const pd = ymd(j.pickup_date) || ymd(now());
  const bk = j.booking_id ? await one("SELECT b.currency, (SELECT a.scheduled_time FROM booking_addresses a WHERE a.booking_id = b.id AND a.type = 'Pickup' LIMIT 1) pickup_time FROM bookings b WHERE b.id = :b", { b: j.booking_id }, t).catch(() => null) : null;
  const cur = bk && bk.currency; const tm = bk && /^\d{1,2}:\d\d/.test(String(bk.pickup_time || '')) ? String(bk.pickup_time).slice(0, 5).padStart(5, '0') : '00:00';
  const ed = ymd(j.expected_delivery_date) || pd; return { start: Z.parseLocal(`${pd} ${tm}`, cur) || toD(pd + 'T00:00:00Z'), end: Z.parseLocal(`${ed} 23:59:59`, cur) || toD(ed + 'T23:59:59Z') };
};
async function conflicts(t, kind, refId, start, end, exJob) {
  const buf = BUF_H() * 36e5; const out = [];
  const a = await rows(`SELECT a.id, j.number, j.id job_id, a.start_at, a.end_at FROM dispatch_assignments a JOIN dispatch_jobs j ON j.id = a.job_id WHERE a.kind = :k AND a.ref_id = :r AND a.active = :tr AND j.status NOT IN ${SQ_TERM} AND j.id <> :ex AND a.start_at < :e AND a.end_at > :s`,
    { k: kind, r: refId, tr: true, ex: exJob || 0, s: new Date(start.getTime() - buf), e: new Date(end.getTime() + buf) }, t);
  for (const x of a) out.push(`${kind} already allocated to ${x.number} (${iso(toD(x.start_at))} – ${iso(toD(x.end_at))})`);
  if (kind !== 'Transporter') {   // physically on the road under the older shipment/dispatch flow
    const col = kind === 'Vehicle' ? 'vehicle_id' : 'driver_id';
    const s = await one(`SELECT s.number FROM shipments s WHERE s.${col} = :r AND s.deleted_at IS NULL AND s.status IN ('Dispatched','In Transit','Arrived at Hub','Out for Delivery','Delivery Attempted') AND NOT EXISTS (SELECT 1 FROM dispatch_jobs j WHERE j.shipment_id = s.id AND j.status NOT IN ${SQ_TERM}) LIMIT 1`, { r: refId }, t);
    if (s) out.push(`${kind} is currently on the road with shipment ${s.number}`);
  }
  return out;
}
const dayEnd = (d) => ymd(d);

// ───────── eligibility
async function transporterCheck(t, tr, j, win) {
  const why = [];
  if (tr.status !== 'Active') why.push(`Transporter is ${tr.status}.`);
  if (tr.kyc_status !== 'Approved') why.push(`KYC is ${tr.kyc_status}.`);
  if (tr.onboarding_status !== 'Approved') why.push(`Onboarding is ${tr.onboarding_status}.`);
  const ct = await one("SELECT number, end_date FROM transporter_contracts WHERE transporter_id = :id AND status = 'Active' AND deleted_at IS NULL AND start_date <= :e AND end_date >= :s ORDER BY end_date DESC", { id: tr.id, s: ymd(win.start), e: ymd(win.end) }, t);
  // Smart-alert trips are awarded per booking and paid as a one-off payout, so no transporter contract is needed. Status/KYC/onboarding/area checks still apply.
  const smart = !!(j.shipment_id && await one('SELECT o.id FROM booking_offers o JOIN shipments s ON s.booking_id = o.booking_id WHERE s.id = :s', { s: j.shipment_id }, t));
  if (!ct && !smart) why.push('No active contract covers the dispatch dates.');
  const p = await one('SELECT service_areas, transport_categories FROM transporter_profiles WHERE transporter_id = :id', { id: tr.id }, t) || {};
  const areas = arr(p.service_areas).map((x) => String(x).toLowerCase()); const loc = `${j.pickup_location} ${j.destination} ${j.route || ''}`.toLowerCase();
  if (areas.length && !areas.some((a) => loc.includes(a) || a.includes(String(j.destination || '').toLowerCase()) || a.includes(String(j.pickup_location || '').toLowerCase().split(',')[0]))) why.push('Route is outside the transporter\'s service areas.');
  const cats = arr(p.transport_categories).map((x) => String(x).toLowerCase());
  if (cats.length && j.cargo_category && !cats.includes(String(j.cargo_category).toLowerCase())) why.push(`Cargo category "${j.cargo_category}" is not supported.`);
  const veh = await rows("SELECT id, plate, capacity, status, verification_status FROM vehicles WHERE transporter_id = :id AND deleted_at IS NULL", { id: tr.id }, t);
  const usable = veh.filter((v) => v.verification_status === 'Verified' && !BLOCKED_V.includes(String(v.status).toLowerCase()));
  const fitting = usable.filter((v) => (capKg(v.capacity) || 0) >= Number(j.cargo_weight_kg || 0));
  if (!fitting.length) why.push(usable.length ? 'No vehicle has enough capacity for the cargo.' : 'No verified, usable vehicle.');
  const drv = await one("SELECT COUNT(*) n FROM drivers WHERE transporter_id = :id AND deleted_at IS NULL AND verification_status = 'Verified'", { id: tr.id }, t);
  if (!Number(drv.n)) why.push('No verified driver.');
  const cf = await conflicts(t, 'Transporter', tr.id, win.start, win.end, j.id); // informational: a transporter may run many jobs
  const prev = await one('SELECT COUNT(*) n FROM dispatch_jobs WHERE transporter_id = :id', { id: tr.id }, t);
  return { eligible: !why.length, reasons: why, available_fleet: fitting.length, fleet_total: veh.length, fleet_capacity_kg: usable.reduce((a, v) => a + (capKg(v.capacity) || 0), 0), available_drivers: Number(drv.n), previous_assignments: Number(prev.n), active_jobs: cf.length, contract: ct ? ct.number : null, service_areas: arr(p.service_areas), categories: arr(p.transport_categories) };
}
async function vehicleCheck(t, v, j, win) {
  const why = []; const warn = []; const end = ymd(win.end);
  if (v.verification_status !== 'Verified') why.push(`Vehicle is ${v.verification_status}, not verified.`);
  if (BLOCKED_V.includes(String(v.status).toLowerCase())) why.push(`Vehicle is ${v.status}.`);
  if (!j.transporter_id) why.push('Assign a transporter first.'); else if (String(v.transporter_id) !== String(j.transporter_id)) why.push('Vehicle belongs to a different transporter.');
  let cap = capKg(v.capacity); if (cap == null && v.type) { try { cap = await require('./MasterItems').vehicleCapacityKg(v.type); } catch (e) { cap = null; } }   // fall back to the Master Data vehicle-type capacity
  if (cap == null) why.push('Vehicle capacity is not recorded.'); else if (cap < Number(j.cargo_weight_kg || 0)) why.push(`Capacity ${cap} kg is below the cargo weight ${j.cargo_weight_kg} kg.`);
  if (!v.insurance_expiry) why.push('Insurance is not recorded.'); else if (ymd(v.insurance_expiry) < end) why.push(`Insurance expires ${ymd(v.insurance_expiry)}, before the delivery.`);
  if (!v.fitness_expiry) why.push('Fitness certificate is not recorded.'); else if (ymd(v.fitness_expiry) < end) why.push(`Fitness certificate expires ${ymd(v.fitness_expiry)}, before the delivery.`);
  if (!String(v.permit_details || '').trim()) why.push('Permit details are missing.');
  if (j.required_vehicle_type && v.type && String(v.type).toLowerCase() !== String(j.required_vehicle_type).toLowerCase()) warn.push(`Type ${v.type} differs from the requested ${j.required_vehicle_type}.`);
  why.push(...await conflicts(t, 'Vehicle', v.id, win.start, win.end, j.id));
  for (const x of await require('./VehicleFleet').blockers(v, t, end)) if (!why.includes(x)) why.push(x);
  return { eligible: !why.length, reasons: why, warnings: warn, capacity_kg: cap };
}
async function driverCheck(t, d, j, win, vehicle) {
  const why = []; const end = ymd(win.end);
  const duty = (await require('./SmartAlert').dutyMap([d.id]).catch(() => ({})))[Number(d.id)] || null;   // off-duty drivers cannot be assigned (same rule as the transporter app and API)
  if (duty && !duty.on_duty) why.push('Driver is off duty. Ask the driver to go on duty before assigning a trip.');
  if (d.verification_status !== 'Verified') why.push(`Driver is ${d.verification_status}, not verified.`);
  if (BLOCKED_D.includes(String(d.status).toLowerCase())) why.push(`Driver is ${d.status}.`);
  if (!j.transporter_id) why.push('Assign a transporter first.'); else if (String(d.transporter_id) !== String(j.transporter_id)) why.push('Driver belongs to a different transporter.');
  if (!d.licence) why.push('Driving licence number is missing.');
  if (!d.licence_expiry) why.push('Licence expiry is not recorded.'); else if (ymd(d.licence_expiry) < end) why.push(`Licence expires ${ymd(d.licence_expiry)}, before the delivery.`);
  const cap = vehicle ? capKg(vehicle.capacity) : null; const heavy = (cap || Number(j.cargo_weight_kg || 0)) > 7500;
  if (!d.licence_type) why.push('Licence category is not recorded.'); else if (heavy && !/^(C|CE|C1E|D|E|HGV|HMV|HEAVY)/i.test(String(d.licence_type).trim())) why.push(`Licence category ${d.licence_type} cannot drive a heavy goods vehicle.`);
  why.push(...await conflicts(t, 'Driver', d.id, win.start, win.end, j.id));
  for (const x of await require('./driver/core').dispatchReasons(t, d, j, win, vehicle)) if (!why.includes(x)) why.push(x);
  return { eligible: !why.length, reasons: why, on_duty: duty ? duty.on_duty : null, duty_changed_at: duty ? duty.duty_changed_at : null };
}
const checkRef = async (t, kind, id, j, win) => {
  if (kind === 'Transporter') { const x = await one('SELECT * FROM transporters WHERE id = :id AND deleted_at IS NULL', { id }, t); if (!x) throw err(422, 'Transporter not found.', { transporter_id: 'Select an existing transporter.' }); return { row: x, label: x.name, ...await transporterCheck(t, x, j, win) }; }
  if (kind === 'Vehicle') { const x = await one('SELECT * FROM vehicles WHERE id = :id AND deleted_at IS NULL', { id }, t); if (!x) throw err(422, 'Vehicle not found.', { vehicle_id: 'Select an existing vehicle.' }); return { row: x, label: x.plate, ...await vehicleCheck(t, x, j, win) }; }
  const x = await one('SELECT * FROM drivers WHERE id = :id AND deleted_at IS NULL', { id }, t); if (!x) throw err(422, 'Driver not found.', { driver_id: 'Select an existing driver.' });
  const veh = j.vehicle_id ? await one('SELECT * FROM vehicles WHERE id = :id', { id: j.vehicle_id }, t) : null; return { row: x, label: x.name, ...await driverCheck(t, x, j, win, veh) };
};

// candidates
const pg = (qs, d = 20) => { const size = Math.min(100, Math.max(1, parseInt(qs.size, 10) || d)); const page = Math.max(1, parseInt(qs.page, 10) || 1); return { size, page, off: (page - 1) * size }; };
D.candidates = async (id, kind, qs) => {
  qs = qs || {}; const j = await mustJob(id); const win = await winOf(j); const { size, page, off } = pg(qs, 50);
  const like = qs.q ? `%${String(qs.q).replace(/[%_]/g, '')}%` : null; const w = []; const r = { off, size };
  let list;
  if (kind === 'Transporter') {
    w.push('t.deleted_at IS NULL');
    // Master Data > Partner Options by Country: when the country has partner rules, only eligible active partners are offered
    try { const cc = qs.country || j.pickup_country || j.country; if (cc) { const MI = require('./MasterItems'); if (await MI.hasPartnerRules(cc)) { const ids = (await MI.eligiblePartners({ country: cc, service: qs.service || j.service, mode: qs.mode || j.mode })).map((p) => Number(p.partner_id)); w.push(ids.length ? `t.id IN (${ids.join(',')})` : '1 = 0'); } } } catch (e) { /* master data unavailable: no restriction */ }
    if (like) { w.push('(t.name LIKE :q OR t.code LIKE :q OR t.city LIKE :q)'); r.q = like; } if (qs.status) { w.push('t.status = :st'); r.st = qs.status; }
    list = await rows(`SELECT t.id, t.code, t.name, t.status, t.kyc_status, t.onboarding_status, t.rating, t.city FROM transporters t WHERE ${w.join(' AND ')} ORDER BY t.rating DESC, t.name LIMIT :size OFFSET :off`, r);
    for (const x of list) Object.assign(x, await transporterCheck(null, x, j, win));
    try { const [bk] = j.booking_id ? await rows('SELECT preferred_partner_id FROM bookings WHERE id = :b', { b: j.booking_id }) : []; const pid = bk && bk.preferred_partner_id; if (pid) { for (const x of list) x.customer_preferred = Number(x.id) === Number(pid); list.sort((a, b) => (b.customer_preferred ? 1 : 0) - (a.customer_preferred ? 1 : 0)); } } catch (e) { /* column not migrated yet */ }
  } else {
    const trId = qs.transporter_id || j.transporter_id; if (kind === 'Vehicle') { w.push('v.deleted_at IS NULL'); if (trId) { w.push('v.transporter_id = :tr'); r.tr = trId; } if (like) { w.push('(v.plate LIKE :q OR v.code LIKE :q)'); r.q = like; } if (qs.type) { w.push('v.type = :ty'); r.ty = qs.type; } }
    else { w.push('d.deleted_at IS NULL'); if (trId) { w.push('d.transporter_id = :tr'); r.tr = trId; } if (like) { w.push('(d.name LIKE :q OR d.code LIKE :q OR d.licence LIKE :q OR d.phone LIKE :q)'); r.q = like; } }
    if (kind === 'Vehicle') {
      list = await rows(`SELECT v.*, t.name transporter_name FROM vehicles v LEFT JOIN transporters t ON t.id = v.transporter_id WHERE ${w.join(' AND ')} ORDER BY v.plate LIMIT :size OFFSET :off`, r);
      for (const x of list) { Object.assign(x, await vehicleCheck(null, x, j, win)); x.capacity_kg = capKg(x.capacity); }
      if (qs.min_capacity) list = list.filter((x) => (x.capacity_kg || 0) >= Number(qs.min_capacity));
    } else {
      list = await rows(`SELECT d.*, t.name transporter_name, v.plate vehicle_plate FROM drivers d LEFT JOIN transporters t ON t.id = d.transporter_id LEFT JOIN vehicles v ON v.id = d.vehicle_id WHERE ${w.join(' AND ')} ORDER BY d.name LIMIT :size OFFSET :off`, r);
      const veh = j.vehicle_id ? await one('SELECT * FROM vehicles WHERE id = :id', { id: j.vehicle_id }) : null;
      for (const x of list) { Object.assign(x, await driverCheck(null, x, j, win, veh)); const cur = await one(`SELECT j.number FROM dispatch_assignments a JOIN dispatch_jobs j ON j.id = a.job_id WHERE a.kind = 'Driver' AND a.ref_id = :id AND a.active = :tr AND j.status NOT IN ${SQ_TERM} LIMIT 1`, { id: x.id, tr: true }); x.current_assignment = cur ? cur.number : null; }
    }
  }
  if (qs.eligible === '1' || qs.eligible === 'true') list = list.filter((x) => x.eligible);
  list.forEach((x) => { x.availability = x.eligible ? 'Available' : 'Unavailable'; });
  return { job: { id: j.id, number: j.number, transporter_id: j.transporter_id, vehicle_id: j.vehicle_id, driver_id: j.driver_id, status: j.status }, window: { start: iso(win.start), end: iso(win.end) }, rows: list, page, size, message: kind !== 'Transporter' && !(qs.transporter_id || j.transporter_id) ? 'Assign a transporter first.' : null };
};

// ───────── allocation
async function release(t, j, kind, reason, c) {
  await run('UPDATE dispatch_assignments SET active = :f, released_at = :at, release_reason = :r, updated_at = :at WHERE job_id = :j AND kind = :k AND active = :tr', { f: false, tr: true, at: now(), r: String(reason || '').slice(0, 250), j: j.id, k: kind }, t);
  await run(`UPDATE dispatch_jobs SET ${KIND_COL[kind]} = NULL WHERE id = :id`, { id: j.id }, t); const old = j[KIND_COL[kind]]; j[KIND_COL[kind]] = null;
  await run(`UPDATE shipments SET ${KIND_COL[kind]} = NULL WHERE id = :id`, { id: j.shipment_id }, t);
  await run('UPDATE shipment_assignments SET active = :f, released_at = :at WHERE shipment_id = :id AND kind = :k AND active = :tr', { f: false, tr: true, at: now(), id: j.shipment_id, k: kind }, t);
  if (kind === 'Vehicle' && old) await require('./VehicleFleet').afterTrip(old, t);
  return old;
}
async function place(t, j, kind, refId, label, win, remarks, c) {
  await run('INSERT INTO dispatch_assignments (job_id, kind, ref_id, label, start_at, end_at, remarks, active, assigned_by, created_at, updated_at) VALUES (:j,:k,:r,:l,:s,:e,:rm,:tr,:u,:at,:at)', { j: j.id, k: kind, r: refId, l: label, s: win.start, e: win.end, rm: remarks ? String(remarks).slice(0, 500) : null, tr: true, u: uid(c), at: now() }, t);
  await run(`UPDATE dispatch_jobs SET ${KIND_COL[kind]} = :r, updated_at = :at WHERE id = :id`, { r: refId, at: now(), id: j.id }, t); j[KIND_COL[kind]] = refId;
  await run(`UPDATE shipments SET ${KIND_COL[kind]} = :r, updated_at = :at WHERE id = :id`, { r: refId, at: now(), id: j.shipment_id }, t);
  await run('INSERT INTO shipment_assignments (shipment_id, kind, ref_id, label, active, assigned_by, created_at, updated_at) VALUES (:id,:k,:r,:l,:tr,:u,:at,:at)', { id: j.shipment_id, k: kind, r: refId, l: label, tr: true, u: uid(c), at: now() }, t);
  await Ship.audit(t, j.shipment_id, `${kind} Assigned`, c, { desc: `${kind} allocated via dispatch ${j.number}: ${label}`, new: { [KIND_COL[kind]]: refId } });
}
const hasSchedule = async (t, id) => !!(await one('SELECT id FROM dispatch_schedules WHERE job_id = :id AND active = :tr', { id, tr: true }, t));
/** Derive the allocation-level status after any change (only for pre-approval statuses). */
async function derive(t, j, c, note, force) {
  if (!force && !PRE.includes(j.status)) return;
  const n = [j.transporter_id, j.vehicle_id, j.driver_id].filter(Boolean).length; const sc = await hasSchedule(t, j.id);
  const to = n === 0 ? 'Awaiting Allocation' : n < 3 ? 'Partially Allocated' : sc ? 'Scheduled' : 'Fully Allocated';
  await setStatus(t, j, to, c, note);
}
const ALLOC_OK = ['Awaiting Allocation', 'Partially Allocated', 'Fully Allocated', 'Scheduled', 'Changes Requested'];
const guard = (j, force) => { if (force) return; if (j.status === 'Pending') throw err(409, 'Start allocation on this request first.'); if (!ALLOC_OK.includes(j.status)) throw err(409, `A ${j.status} job cannot be allocated directly${COMMITTED.includes(j.status) || DEPARTED.includes(j.status) ? '; use Job Reassignment' : ''}.`); };

/** Driver-app assignment (the legacy `dispatches` row). Created only once the transporter has accepted AND a driver is allocated; follows driver/vehicle changes; removed if the offer is rejected. */
async function ensureAssignment(t, j) {
  if (!j.shipment_id) return;
  const ok = j.driver_id && (!j.transporter_id || !j.acceptance_status || j.acceptance_status === 'accepted');
  const ex = await one('SELECT id, status FROM dispatches WHERE shipment_id = :s', { s: j.shipment_id }, t);
  if (!ok) { if (ex && ex.status === 'Assigned') await run("UPDATE dispatches SET driver_id = NULL, status = 'Pending', updated_at = :at WHERE id = :id", { at: now(), id: ex.id }, t); return; }
  if (ex) { if (['Assigned', 'Pending'].includes(ex.status)) await run("UPDATE dispatches SET vehicle_id = :v, driver_id = :d, transporter_id = :tr, status = 'Assigned', updated_at = :at WHERE id = :id", { v: j.vehicle_id || null, d: j.driver_id, tr: j.transporter_id || null, at: now(), id: ex.id }, t); return; }
  await run("INSERT INTO dispatches (shipment_id, vehicle_id, driver_id, transporter_id, status, dispatched_at, created_at, updated_at) VALUES (:s,:v,:d,:tr,'Assigned',:at,:at,:at)", { s: j.shipment_id, v: j.vehicle_id || null, d: j.driver_id, tr: j.transporter_id || null, at: now() }, t);
}
async function assignTx(t, id, kind, b, c, mode, force) {
  b = b || {}; const refId = Number(b[kind.toLowerCase() + '_id']); if (!refId) throw err(422, `${kind} is required.`, { [kind.toLowerCase() + '_id']: `Select a ${kind.toLowerCase()}.` });
  const j = await mustJob(id, t); guard(j, force);
  const cur = j[KIND_COL[kind]];
  if (mode === 'assign' && cur) throw err(409, `A ${kind.toLowerCase()} is already assigned; use change instead.`);
  if (mode === 'change' && !cur) throw err(409, `No ${kind.toLowerCase()} is assigned yet; use assign instead.`);
  if (cur && String(cur) === String(refId)) throw err(409, `That ${kind.toLowerCase()} is already assigned.`);
  if (kind !== 'Transporter') await lock(t, kind === 'Vehicle' ? 'vehicles' : 'drivers', refId);
  const iss = await requestIssues(j, t); if (iss.issues.length && !force) throw err(422, 'The request is incomplete: ' + iss.issues[0], { issues: iss.issues });
  if (b.pickup_date || b.expected_delivery_date) { const pd = b.pickup_date || ymd(j.pickup_date); const ed = b.expected_delivery_date || ymd(j.expected_delivery_date); if (ed && pd && ed < pd) throw err(422, 'Expected delivery is before pickup.', { expected_delivery_date: 'Must not precede pickup.' }); await run('UPDATE dispatch_jobs SET pickup_date = :p, expected_delivery_date = :e WHERE id = :id', { p: pd, e: ed, id }, t); j.pickup_date = pd; j.expected_delivery_date = ed; }
  const win = await winOf(j, t); if (b.start_at || b.end_at) { const s = toD(b.start_at) || win.start; const e = toD(b.end_at) || win.end; if (e <= s) throw err(422, 'End time must be after the start time.', { end_at: 'Must be after start.' }); win.start = s; win.end = e; }
  if (kind === 'Vehicle' && j.shipment_id) { const sh = await one('SELECT booking_id FROM shipments WHERE id = :i', { i: j.shipment_id }, t); await require('./VehicleClasses').assertFits(sh && sh.booking_id, refId, t); }
  const chk = await checkRef(t, kind, refId, j, win);
  if (!chk.eligible) throw err(422, `${chk.label} cannot be allocated: ${chk.reasons[0]}`, { [kind.toLowerCase() + '_id']: chk.reasons[0], reasons: chk.reasons });
  const released = [];
  if (kind === 'Transporter' && cur) { for (const k of ['Vehicle', 'Driver']) if (j[KIND_COL[k]]) { await release(t, j, k, `Transporter changed on ${j.number}`, c); released.push(k); } }
  if (cur) await release(t, j, kind, `${mode === 'change' ? 'Changed' : 'Replaced'} by ${chk.label}`, c);
  await place(t, j, kind, refId, chk.label, win, b.remarks, c);
  if (kind === 'Transporter') { const at = now(); await run('UPDATE dispatch_jobs SET acceptance_status = :s, offered_at = :at, offer_expires_at = :ex, accepted_at = NULL, rejected_at = NULL, rejection_reason = NULL WHERE id = :id', { s: AWAIT, at, ex: new Date(at.getTime() + 24 * 36e5), id }, t); j.acceptance_status = AWAIT; }
  await audit(t, id, `${kind} ${cur ? 'Changed' : 'Assigned'}`, c, { detail: `${kind} ${cur ? 'changed to' : 'assigned:'} ${chk.label}${released.length ? ` (released ${released.join(', ').toLowerCase()})` : ''}`, old: { [KIND_COL[kind]]: cur }, new: { [KIND_COL[kind]]: refId } });
  await derive(t, j, c, `${kind} ${chk.label}`); await ensureAssignment(t, j);
  notifyAfter(t, j, `${kind} allocated`, `${kind} ${chk.label} has been allocated to dispatch ${j.number}.`);
  return { id, kind, ref_id: refId, label: chk.label, released, status: j.status };
}
/** Push to the transporter on the job after an allocation commits (assigned / reassigned). */
const jobPush = async (id, status, title, body, tid) => { try { const [j] = await rows('SELECT number, transporter_id FROM dispatch_jobs WHERE id = :id', { id }); const t0 = tid || (j && j.transporter_id); if (t0) await require('./PartnerAppAdmin').pushEvent(t0, { type: 'job', entity: 'job', id, status }, title, body.replace('{n}', j ? j.number : '#' + id)); } catch (_) { /* best effort */ } };
D.assign = async (id, kind, b, c) => { const r = await tx((t) => assignTx(t, id, kind, b, c, 'assign')); if (kind === 'Transporter') jobPush(id, AWAIT, 'New job offer', 'Job {n} has been offered to you. Accept or reject it to continue.'); else jobPush(id, 'assigned', 'Job assigned', `${kind} allocated to job {n}.`); return r; };

// ───────── transporter offers (Transporter app: Pending tab, accept / reject)
const OFFER_SQL = `SELECT j.id, j.number, j.status, j.acceptance_status, j.offered_at, j.offer_expires_at, j.accepted_at, j.rejected_at, j.rejection_reason, j.transporter_id, j.vehicle_id, j.driver_id, j.booking_id, j.shipment_id, j.pickup_location, j.destination, j.route, j.cargo_category, j.cargo_weight_kg, j.pickup_date, s.number shipment_number, b.number booking_number,
  (SELECT o.transporter_payout FROM booking_offers o WHERE o.booking_id = j.booking_id) rate, (SELECT o.currency FROM booking_offers o WHERE o.booking_id = j.booking_id) offer_currency, (SELECT o.booking_status FROM booking_offers o WHERE o.booking_id = j.booking_id) smart_status,
  (SELECT sq.amount FROM smart_quotations sq WHERE sq.booking_id = j.booking_id AND sq.transporter_id = j.transporter_id AND sq.status NOT IN ('WITHDRAWN','REJECTED','EXPIRED') ORDER BY sq.id DESC LIMIT 1) quote_amount,
  (SELECT sq.currency FROM smart_quotations sq WHERE sq.booking_id = j.booking_id AND sq.transporter_id = j.transporter_id AND sq.status NOT IN ('WITHDRAWN','REJECTED','EXPIRED') ORDER BY sq.id DESC LIMIT 1) quote_currency,
  (SELECT sq.eta_days FROM smart_quotations sq WHERE sq.booking_id = j.booking_id AND sq.transporter_id = j.transporter_id AND sq.status NOT IN ('WITHDRAWN','REJECTED','EXPIRED') ORDER BY sq.id DESC LIMIT 1) eta_days,
  b.currency booking_currency, (SELECT a.address FROM booking_addresses a WHERE a.booking_id = j.booking_id AND a.type = 'Delivery' LIMIT 1) delivery_address, (SELECT a.address FROM booking_addresses a WHERE a.booking_id = j.booking_id AND a.type = 'Pickup' LIMIT 1) pickup_address, (SELECT cd.description FROM booking_cargo_details cd WHERE cd.booking_id = j.booking_id) cargo_description, (SELECT cd.category FROM booking_cargo_details cd WHERE cd.booking_id = j.booking_id) cargo_detail_category,
  (SELECT v.plate FROM vehicles v WHERE v.id = j.vehicle_id) vehicle_plate, (SELECT dr.name FROM drivers dr WHERE dr.id = j.driver_id) driver_name FROM dispatch_jobs j LEFT JOIN shipments s ON s.id = j.shipment_id LEFT JOIN bookings b ON b.id = j.booking_id`;
const offerView = (r) => ({ id: `DJ-${r.id}`, dispatch_id: r.id, source: 'dispatch', job_number: r.number, load_number: r.booking_number || r.number, booking_number: r.booking_number || null, booking_id: r.booking_id == null ? null : Number(r.booking_id), smart_booking: r.smart_status != null, smart_status: r.smart_status || null, shipment_number: r.shipment_number || null,
  status: r.acceptance_status === AWAIT ? 'awarded' : r.acceptance_status === 'rejected' ? 'rejected' : 'accepted', offer_status: r.acceptance_status || 'accepted', acceptance_label: r.acceptance_status === AWAIT ? 'Awaiting transporter acceptance' : null,
  origin: r.pickup_location, destination: r.destination, pickup_address: r.pickup_address || null, delivery_address: r.delivery_address || null, cargo_description: r.cargo_description || null, route: r.route || [r.pickup_location, r.destination].filter(Boolean).join(' → '), cargo: r.cargo_description || r.cargo_detail_category || r.cargo_category, cargo_category: r.cargo_detail_category || r.cargo_category, eta_days: r.eta_days == null ? null : Number(r.eta_days), awarded_at: iso(toD(r.offered_at)), vehicle_plate: r.vehicle_plate || null, driver_name: r.driver_name || null, weight_kg: r.cargo_weight_kg == null ? null : Number(r.cargo_weight_kg), weight_t: r.cargo_weight_kg == null ? null : Number(r.cargo_weight_kg) / 1000,
  pickup_date: r.pickup_date, agreed_price: Number(r.rate) > 0 ? Number(r.rate) : (r.quote_amount == null ? null : Number(r.quote_amount)), rate: Number(r.rate) > 0 ? Number(r.rate) : (r.quote_amount == null ? null : Number(r.quote_amount)), currency: (Number(r.rate) > 0 ? r.offer_currency : null) || r.quote_currency || r.booking_currency || r.offer_currency || null, offered_at: iso(toD(r.offered_at)), expires_at: iso(toD(r.offer_expires_at)), rejection_reason: r.rejection_reason || null,
  vehicle_id: r.vehicle_id, driver_id: r.driver_id, dispatch_status: r.status });
/** Dispatch jobs offered to (or accepted by) a transporter, shaped like partner jobs. Legacy rows (no acceptance status) are not listed here. */
D.partnerOffers = async (tid) => (await rows(`${OFFER_SQL} WHERE j.transporter_id = :t AND j.acceptance_status IS NOT NULL ORDER BY j.id DESC`, { t: tid })).map(offerView);
D.partnerOffer = async (tid, id) => { const r = await one(`${OFFER_SQL} WHERE j.id = :id AND j.transporter_id = :t`, { id, t: tid }); return r ? offerView(r) : null; };
D.transporterRespond = (id, tid, accept, reason, c) => respondTx(id, tid, accept, reason, c).then(async (out) => {
  if (accept) {
    try {
      const o = await one('SELECT o.booking_id FROM booking_offers o JOIN dispatch_jobs j ON j.booking_id = o.booking_id WHERE j.id = :i AND o.transporter_id = :t AND o.partner_confirmed_at IS NULL AND o.booking_status = :s', { i: id, t: tid, s: 'WAITING_FOR_PAYMENT' });
      if (o) await require('./Bidding').confirmAssignment(tid, o.booking_id);
    } catch (e) { console.error('[dispatch] booking confirmation failed', id, e.message); }
  }
  return out;
});
const respondTx = (id, tid, accept, reason, c) => tx(async (t) => {
  const j = await mustJob(id, t); if (!j.transporter_id || String(j.transporter_id) !== String(tid)) throw err(404, 'Job not found.');
  if (j.acceptance_status !== AWAIT) throw err(409, `This job offer is already ${j.acceptance_status || 'accepted'}.`);
  if (j.offer_expires_at && toD(j.offer_expires_at) < now()) throw err(409, 'This job offer has expired.');
  if (accept) { await run("UPDATE dispatch_jobs SET acceptance_status = 'accepted', accepted_at = :at, updated_at = :at WHERE id = :id", { at: now(), id }, t); j.acceptance_status = 'accepted'; await ensureAssignment(t, j); await audit(t, id, 'Transporter Accepted', c, { detail: 'Transporter accepted the job offer' }); return { id, acceptance_status: 'accepted', status: j.status }; }
  reason = String(reason || '').trim(); if (!reason) throw err(422, 'A reason is required to reject the job.', { reason: 'Enter a rejection reason.' });
  for (const k of ['Vehicle', 'Driver', 'Transporter']) if (j[KIND_COL[k]]) await release(t, j, k, `Transporter rejected ${j.number}`, c);
  j.acceptance_status = 'rejected'; await ensureAssignment(t, j);
  await run("UPDATE dispatch_jobs SET acceptance_status = 'rejected', rejected_at = :at, rejection_reason = :r, updated_at = :at WHERE id = :id", { at: now(), r: reason.slice(0, 500), id }, t);
  await run("DELETE FROM dispatch_schedules WHERE job_id = :id AND active = :tr", { id, tr: true }, t).catch(() => {});
  await derive(t, j, c, `Transporter rejected: ${reason.slice(0, 120)}`, true); await audit(t, id, 'Transporter Rejected', c, { detail: `Transporter rejected the job: ${reason}` });
  return { id, acceptance_status: 'rejected', status: j.status, reason };
});
/** Transporter picks vehicle + driver for an accepted dispatch job. */
D.partnerAssignResources = async (id, tid, b, c) => {
  const j = await one('SELECT * FROM dispatch_jobs WHERE id = :id AND transporter_id = :t', { id, t: tid }); if (!j) throw err(404, 'Job not found.'); needAccepted(j, 'assign a vehicle and driver');
  b = b || {}; if (!b.vehicle_id) throw err(422, 'Select a vehicle.', { vehicle_id: 'Select a vehicle.' }); if (!b.driver_id) throw err(422, 'Select a driver.', { driver_id: 'Select a driver.' });
  const res = {}; for (const [k, f] of [['Vehicle', 'vehicle_id'], ['Driver', 'driver_id']]) { const cur = (await mustJob(id))[KIND_COL[k]]; if (cur && String(cur) === String(b[f])) continue; res[k] = await tx((t) => assignTx(t, id, k, { [f]: b[f] }, c, cur ? 'change' : 'assign', true)); }
  return { id: `DJ-${id}`, dispatch_id: id, vehicle_id: Number(b.vehicle_id), driver_id: Number(b.driver_id) };
};

/** Smart-booking assignments (transporter app) write the booking first; mirror them onto the linked dispatch job, its shipment and the assignment history so Release, Confirm departure and the job panel read one source. Idempotent. */
D.syncResources = (jobId, ids, c) => tx(async (t) => {
  const j = await mustJob(jobId, t); const win = await winOf(j, t); const done = [];
  for (const [kind, table, col] of [['Transporter', 'transporters', 'name'], ['Vehicle', 'vehicles', 'plate'], ['Driver', 'drivers', 'name']]) {
    const ref = Number(ids && ids[kind.toLowerCase() + '_id']); if (!ref) continue;
    const row = await one(`SELECT ${col} AS label FROM ${table} WHERE id = :i`, { i: ref }, t); if (!row) continue;
    const cur = j[KIND_COL[kind]]; const act = await one('SELECT id FROM dispatch_assignments WHERE job_id = :j AND kind = :k AND ref_id = :r AND active = :tr', { j: j.id, k: kind, r: ref, tr: true }, t);
    const sh = j.shipment_id ? await one(`SELECT ${KIND_COL[kind]} AS v FROM shipments WHERE id = :s`, { s: j.shipment_id }, t) : null;
    if (cur && String(cur) === String(ref) && act && (!sh || String(sh.v) === String(ref))) continue;
    if (cur && String(cur) !== String(ref)) await release(t, j, kind, 'Changed by the transporter (smart booking)', c); else if (act) await run('UPDATE dispatch_assignments SET active = :f, released_at = :at, release_reason = :r WHERE id = :id', { f: false, at: now(), r: 'Re-recorded', id: act.id }, t);
    await place(t, j, kind, ref, row.label, win, 'Assigned by the transporter (smart booking)', c); done.push(kind);
  }
  if (done.length) { await audit(t, j.id, 'Assignment Synced', c, { detail: `${done.join(', ')} recorded from the smart booking` }); await ensureAssignment(t, j); }
  return { job_id: j.id, synced: done };
});
/** Backfill: every dispatch job linked to a smart booking whose offer has a vehicle/driver. */
D.backfillSmartAssignments = async (c) => { const out = []; for (const r of await rows("SELECT j.id, o.transporter_id, o.vehicle_id, o.driver_id FROM dispatch_jobs j JOIN booking_offers o ON o.booking_id = j.booking_id WHERE o.transporter_id > 0 AND (o.vehicle_id IS NOT NULL OR o.driver_id IS NOT NULL) AND j.status NOT IN ('Cancelled','Completed')")) out.push(await D.syncResources(r.id, { transporter_id: r.transporter_id, vehicle_id: r.vehicle_id, driver_id: r.driver_id }, c).catch((e) => ({ job_id: r.id, error: e.message }))); return out; };
D.change = async (id, kind, b, c) => { let old = null; try { const [j] = await rows('SELECT transporter_id FROM dispatch_jobs WHERE id = :id', { id }); old = j && j.transporter_id; } catch (_) { /* ignore */ } const r = await tx((t) => assignTx(t, id, kind, b, c, 'change')); jobPush(id, 'reassigned', 'Job reassigned', `${kind} changed on job {n}.`); if (kind === 'Transporter' && old) jobPush(id, 'reassigned', 'Job reassigned', 'Job {n} was reassigned to another transporter.', old); return r; };
D.remove = (id, kind, b, c) => tx(async (t) => {
  const j = await mustJob(id, t); guard(j); if (!j[KIND_COL[kind]]) throw err(409, `No ${kind.toLowerCase()} is assigned.`);
  const gone = [kind]; if (kind === 'Transporter') for (const k of ['Vehicle', 'Driver']) if (j[KIND_COL[k]]) { await release(t, j, k, 'Transporter removed', c); gone.push(k); }
  await release(t, j, kind, String((b && b.reason) || 'Removed by dispatcher'), c);
  await audit(t, id, `${kind} Removed`, c, { detail: `${gone.join(', ')} assignment removed` });
  await derive(t, j, c, `${kind} removed`); return { id, released: gone, status: j.status };
});
D.assignments = async (id) => { await mustJob(id); return rows('SELECT a.*, u.name assigned_by_name FROM dispatch_assignments a LEFT JOIN users u ON u.id = a.assigned_by WHERE a.job_id = :id ORDER BY a.id DESC', { id }); };

// ───────── request actions
D.startAllocation = (id, c) => tx(async (t) => {
  const j = await mustJob(id, t); if (j.status !== 'Pending') throw err(409, `Only a Pending request can start allocation (this one is ${j.status}).`);
  const r = await requestIssues(j, t); if (r.issues.length) throw err(422, 'The request failed validation: ' + r.issues.join(' '), { issues: r.issues });
  await derive(t, j, c, 'Allocation started', true); await audit(t, id, 'Allocation Started', c, { detail: 'Allocation started' });
  notifyAfter(t, j, 'Dispatch request received', `Dispatch ${j.number} has been received and allocation has started.`); return { id, status: j.status, warnings: r.warnings };
});
D.hold = (id, b, c) => tx(async (t) => {
  b = b || {}; need(b, 'reason', 'Enter the reason for the hold.'); const j = await mustJob(id, t);
  if (['On Hold', ...DEPARTED, ...TERMINAL].includes(j.status)) throw err(409, `A ${j.status} job cannot be put on hold.`);
  await run('UPDATE dispatch_jobs SET hold_reason = :r WHERE id = :id', { r: String(b.reason).slice(0, 250), id }, t); await setStatus(t, j, 'On Hold', c, b.reason); await audit(t, id, 'Put On Hold', c, { detail: b.reason }); return { id, status: 'On Hold' };
});
D.resume = (id, c) => tx(async (t) => {
  const j = await mustJob(id, t); if (!['On Hold', 'Delayed'].includes(j.status)) throw err(409, 'Only a held or delayed job can be resumed.');
  const back = j.prev_status && !['On Hold', 'Delayed'].includes(j.prev_status) ? j.prev_status : 'Pending'; await run('UPDATE dispatch_jobs SET hold_reason = NULL WHERE id = :id', { id }, t);
  await setStatus(t, j, back, c, 'Resumed'); await audit(t, id, 'Resumed', c, { detail: `Resumed to ${back}` }); return { id, status: back };
});
D.rejectRequest = (id, b, c) => tx(async (t) => {
  b = b || {}; need(b, 'reason', 'Enter the rejection reason.'); const j = await mustJob(id, t); if (!['Pending', 'On Hold', 'Awaiting Allocation'].includes(j.status) || j.transporter_id) throw err(409, 'Only an unallocated request can be rejected; use cancellation for allocated jobs.');
  await run('UPDATE dispatch_jobs SET reject_reason = :r WHERE id = :id', { r: String(b.reason).slice(0, 250), id }, t); await setStatus(t, j, 'Cancelled', c, 'Request rejected: ' + b.reason); await audit(t, id, 'Request Rejected', c, { detail: b.reason });
  notifyAfter(t, j, 'Dispatch request rejected', `Dispatch ${j.number} was rejected: ${b.reason}`); return { id, status: 'Cancelled' };
});
D.update = (id, b, c) => tx(async (t) => {
  b = b || {}; const j = await mustJob(id, t); if (TERMINAL.includes(j.status) || DEPARTED.includes(j.status)) throw err(409, `A ${j.status} job cannot be edited.`);
  const f = {}; if (b.priority !== undefined) { oneOf(b.priority, D.PRIORITIES, 'priority'); f.priority = b.priority; } if (b.required_vehicle_type !== undefined) f.required_vehicle_type = b.required_vehicle_type || null; if (b.remarks !== undefined) f.remarks = b.remarks || null; if (b.warehouse_id !== undefined) { if (b.warehouse_id && !(await one('SELECT id FROM warehouses WHERE id = :id AND deleted_at IS NULL', { id: b.warehouse_id }, t))) throw err(422, 'Warehouse not found.', { warehouse_id: 'Select an existing warehouse.' }); f.warehouse_id = b.warehouse_id || null; }
  if (b.cargo_weight_kg !== undefined) { if (!(Number(b.cargo_weight_kg) > 0)) throw err(422, 'Cargo weight must be positive.', { cargo_weight_kg: 'Enter a positive weight.' }); if (j.vehicle_id || j.transporter_id) throw err(409, 'Cargo weight cannot change after allocation; remove the allocation first.'); f.cargo_weight_kg = Number(b.cargo_weight_kg); }
  const keys = Object.keys(f); if (!keys.length) throw err(422, 'Nothing to update.');
  await run(`UPDATE dispatch_jobs SET ${keys.map((k) => `${k} = :${k}`).join(', ')}, updated_at = :at WHERE id = :id`, { ...f, at: now(), id }, t); await audit(t, id, 'Job Updated', c, { detail: `Updated ${keys.join(', ')}`, old: Object.fromEntries(keys.map((k) => [k, j[k]])), new: f }); return { id };
});

// ───────── scheduling
const SCHED_F = ['pickup_at', 'loading_start_at', 'loading_end_at', 'planned_dispatch_at', 'expected_arrival_at', 'delivery_deadline'];
function parseSched(b) {
  b = b || {}; const e = {}; const v = {};
  for (const f of SCHED_F) { if (b[f]) { v[f] = toD(b[f]); if (!v[f]) e[f] = 'Invalid date/time.'; } }
  if (!v.planned_dispatch_at && !e.planned_dispatch_at) e.planned_dispatch_at = 'Planned dispatch time is required.'; if (!v.expected_arrival_at && !e.expected_arrival_at) e.expected_arrival_at = 'Expected arrival is required.';
  if (!Object.keys(e).length) {
    if (v.expected_arrival_at <= v.planned_dispatch_at) e.expected_arrival_at = 'Arrival must be after the planned dispatch.';
    if (v.loading_start_at && v.loading_end_at && v.loading_end_at <= v.loading_start_at) e.loading_end_at = 'Loading must end after it starts.';
    if (v.loading_end_at && v.loading_end_at > v.planned_dispatch_at) e.loading_end_at = 'Loading must finish before the planned dispatch.';
    if (v.pickup_at && v.loading_start_at && v.loading_start_at < v.pickup_at) e.loading_start_at = 'Loading cannot start before pickup.';
    if (v.delivery_deadline && v.delivery_deadline < v.expected_arrival_at) e.delivery_deadline = 'Expected arrival is later than the delivery deadline.';
  }
  if (Object.keys(e).length) throw err(422, Object.values(e)[0], e);
  return v;
}
async function scheduleConflicts(t, j, win) {
  const out = [];
  if (j.transporter_id) { const x = await one('SELECT * FROM transporters WHERE id = :id', { id: j.transporter_id }, t); const k = await transporterCheck(t, x, j, win); out.push(...k.reasons.filter((r) => !/capacity|vehicle|driver/i.test(r)).map((r) => 'Transporter: ' + r)); }
  if (j.vehicle_id) { const x = await one('SELECT * FROM vehicles WHERE id = :id', { id: j.vehicle_id }, t); const k = await vehicleCheck(t, x, j, win); out.push(...k.reasons.map((r) => `Vehicle ${x.plate}: ${r}`)); }
  if (j.driver_id) { const x = await one('SELECT * FROM drivers WHERE id = :id', { id: j.driver_id }, t); const veh = j.vehicle_id ? await one('SELECT * FROM vehicles WHERE id = :id', { id: j.vehicle_id }, t) : null; const k = await driverCheck(t, x, j, win, veh); out.push(...k.reasons.map((r) => `Driver ${x.name}: ${r}`)); }
  return out;
}
async function scheduleTx(t, id, b, c, mode, force) {
  const v = parseSched(b); const j = await mustJob(id, t); if (!force) needAccepted(j, 'schedule it');
  if (j.status === 'Pending' && !force) { const r = await requestIssues(j, t); if (r.issues.length) throw err(422, 'The request failed validation: ' + r.issues.join(' '), { issues: r.issues }); await setStatus(t, j, 'Awaiting Allocation', c, 'Allocation started by scheduling'); }
  if (!force && ![...PRE, ...COMMITTED, 'On Hold'].includes(j.status)) throw err(409, `A ${j.status} job cannot be scheduled; use Job Reassignment.`);
  if (j.status === 'Pending Approval' && !force) throw err(409, 'Decide the pending approval before changing the schedule.');
  const cur = await one('SELECT * FROM dispatch_schedules WHERE job_id = :id AND active = :tr', { id, tr: true }, t);
  if (mode === 'create' && cur && !force) throw err(409, 'A schedule already exists; use reschedule.'); if (mode === 'edit' && !cur) throw err(409, 'No schedule exists yet; create one first.');
  if (cur && mode === 'edit' && !String((b || {}).change_reason || '').trim() && !force) throw err(422, 'Enter a reason for rescheduling.', { change_reason: 'Required.' });
  const win = { start: v.planned_dispatch_at, end: v.expected_arrival_at };
  if (j.vehicle_id) await lock(t, 'vehicles', j.vehicle_id); if (j.driver_id) await lock(t, 'drivers', j.driver_id);
  const cf = await scheduleConflicts(t, j, win);
  if (cf.length) throw Object.assign(err(409, 'Scheduling conflict: ' + cf[0], { conflicts: cf }), { conflicts: cf });
  if (b.check) return { ok: true, conflicts: [] };
  if (cur) await run('UPDATE dispatch_schedules SET active = :f, updated_at = :at WHERE id = :id', { f: false, at: now(), id: cur.id }, t);
  const route = (b.route && String(b.route).trim()) || j.route;
  await run('INSERT INTO dispatch_schedules (job_id, pickup_at, loading_start_at, loading_end_at, planned_dispatch_at, expected_arrival_at, delivery_deadline, route, remarks, active, change_reason, created_by, created_at, updated_at) VALUES (:j,:p,:ls,:le,:pd,:ea,:dd,:r,:rm,:tr,:cr,:u,:at,:at)', {
    j: id, p: v.pickup_at || null, ls: v.loading_start_at || null, le: v.loading_end_at || null, pd: v.planned_dispatch_at, ea: v.expected_arrival_at, dd: v.delivery_deadline || null, r: route, rm: b.remarks ? String(b.remarks).slice(0, 500) : null, tr: true, cr: b.change_reason ? String(b.change_reason).slice(0, 250) : null, u: uid(c), at: now(),
  }, t);
  const pDate = ymd(v.pickup_at || v.planned_dispatch_at); const eDate = ymd(v.delivery_deadline || v.expected_arrival_at);
  await run('UPDATE dispatch_jobs SET plan_start_at = :s, plan_end_at = :e, route = :r, pickup_date = :pd, expected_delivery_date = :ed, updated_at = :at WHERE id = :id', { s: v.planned_dispatch_at, e: v.expected_arrival_at, r: route, pd: pDate, ed: eDate, at: now(), id }, t);
  await run('UPDATE dispatch_assignments SET start_at = :s, end_at = :e, updated_at = :at WHERE job_id = :id AND active = :tr', { s: v.planned_dispatch_at, e: v.expected_arrival_at, at: now(), id, tr: true }, t);
  await run('UPDATE shipments SET expected_pickup_date = :pd, expected_delivery_date = :ed, route = :r, updated_at = :at WHERE id = :id', { pd: pDate, ed: eDate, r: route, at: now(), id: j.shipment_id }, t);
  await Ship.audit(t, j.shipment_id, 'Shipment Updated', c, { desc: `Dispatch ${j.number} ${cur ? 'rescheduled' : 'scheduled'}: dispatch ${iso(v.planned_dispatch_at)}, arrival ${iso(v.expected_arrival_at)}` });
  await audit(t, id, cur ? 'Rescheduled' : 'Schedule Created', c, { detail: `Dispatch ${iso(v.planned_dispatch_at)} → arrival ${iso(v.expected_arrival_at)}${b.change_reason ? ' — ' + b.change_reason : ''}`, old: cur ? { planned_dispatch_at: cur.planned_dispatch_at, expected_arrival_at: cur.expected_arrival_at } : null, new: { planned_dispatch_at: iso(v.planned_dispatch_at), expected_arrival_at: iso(v.expected_arrival_at) } });
  j.pickup_date = pDate; j.expected_delivery_date = ed(eDate);
  if (COMMITTED.includes(j.status)) await derive(t, j, c, 'Rescheduled: re-approval required', true); else await derive(t, j, c, cur ? 'Rescheduled' : 'Schedule created');
  notifyAfter(t, j, cur ? 'Dispatch rescheduled' : 'Dispatch scheduled', `Dispatch ${j.number} is planned for ${iso(v.planned_dispatch_at)} with expected arrival ${iso(v.expected_arrival_at)}.`);
  return { id, status: j.status };
}
function ed(x) { return x; }
D.schedule = (id, b, c) => tx((t) => scheduleTx(t, id, b || {}, c, 'create'));
D.reschedule = (id, b, c) => tx((t) => scheduleTx(t, id, b || {}, c, 'edit'));
D.checkSchedule = (id, b, c) => tx((t) => scheduleTx(t, id, { ...(b || {}), check: true }, c, 'any', true).then((r) => r).catch((e) => { if (e.conflicts) return { ok: false, conflicts: e.conflicts }; throw e; }));
D.scheduleHistory = async (id) => { await mustJob(id); return rows('SELECT s.*, u.name created_by_name FROM dispatch_schedules s LEFT JOIN users u ON u.id = s.created_by WHERE s.job_id = :id ORDER BY s.id DESC', { id }); };

/** Which transporters / vehicles / drivers are free (no overlapping allocation incl. buffer) in a window. */
D.availability = async (qs) => {
  qs = qs || {}; const s = toD(qs.from) || now(); const e = toD(qs.to) || new Date(s.getTime() + 864e5); if (e <= s) throw err(422, 'The end must be after the start.', { to: 'Must be after from.' });
  const buf = BUF_H() * 36e5; const busy = async (kind) => new Set((await rows(`SELECT a.ref_id FROM dispatch_assignments a JOIN dispatch_jobs j ON j.id = a.job_id WHERE a.kind = :k AND a.active = :tr AND j.status NOT IN ${SQ_TERM} AND a.start_at < :e AND a.end_at > :s`, { k: kind, tr: true, s: new Date(s.getTime() - buf), e: new Date(e.getTime() + buf) })).map((x) => String(x.ref_id)));
  const bv = await busy('Vehicle'); const bd = await busy('Driver'); const bt = await busy('Transporter'); const end = ymd(e);
  const tr = (await rows("SELECT id, code, name, status, kyc_status FROM transporters WHERE deleted_at IS NULL AND status = 'Active' AND kyc_status = 'Approved' ORDER BY name LIMIT 200")).map((x) => ({ ...x, busy: bt.has(String(x.id)) }));
  const vh = (await rows("SELECT id, plate, type, capacity, status, transporter_id, insurance_expiry, fitness_expiry, verification_status FROM vehicles WHERE deleted_at IS NULL ORDER BY plate LIMIT 300")).filter((v) => v.verification_status === 'Verified' && !BLOCKED_V.includes(String(v.status).toLowerCase()) && v.insurance_expiry && ymd(v.insurance_expiry) >= end && v.fitness_expiry && ymd(v.fitness_expiry) >= end).map((v) => ({ ...v, busy: bv.has(String(v.id)) }));
  const dr = (await rows("SELECT id, code, name, status, transporter_id, licence_type, licence_expiry, verification_status FROM drivers WHERE deleted_at IS NULL ORDER BY name LIMIT 300")).filter((d) => d.verification_status === 'Verified' && !BLOCKED_D.includes(String(d.status).toLowerCase()) && d.licence_expiry && ymd(d.licence_expiry) >= end).map((d) => ({ ...d, busy: bd.has(String(d.id)) }));
  return { from: iso(s), to: iso(e), buffer_hours: BUF_H(), transporters: tr, vehicles: vh, drivers: dr, free: { transporters: tr.filter((x) => !x.busy).length, vehicles: vh.filter((x) => !x.busy).length, drivers: dr.filter((x) => !x.busy).length } };
};

// ───────── approval
D.checklist = async (id, t) => {
  const j = await mustJob(id, t); const win = await winOf(j, t); const sc = await one('SELECT * FROM dispatch_schedules WHERE job_id = :id AND active = :tr', { id, tr: true }, t);
  const items = []; const add = (key, label, ok, detail) => items.push({ key, label, ok: !!ok, detail: detail || (ok ? 'OK' : 'Not satisfied') });
  const smart = !!(j.shipment_id && await one('SELECT o.id FROM booking_offers o JOIN shipments s ON s.booking_id = o.booking_id WHERE s.id = :s', { s: j.shipment_id }, t));   // smart-alert trip: planned and tracked through the booking, not the older schedule/document flow
  const r = await requestIssues(j, t); const bk = j.booking_id ? await one('SELECT status FROM bookings WHERE id = :id', { id: j.booking_id }, t) : null;
  add('booking', 'Booking is approved', bk && ['Approved', 'Confirmed', 'Shipment Created'].includes(bk.status), bk ? bk.status : 'No booking');
  const sh = await one('SELECT status FROM shipments WHERE id = :id AND deleted_at IS NULL', { id: j.shipment_id }, t); add('shipment', 'Shipment is valid', sh && !['Draft', 'Cancelled', 'Delivered', 'Returned', 'Failed'].includes(sh.status), sh ? `Shipment status: ${sh.status}` : 'Shipment is missing');
  const tr = j.transporter_id ? await one('SELECT * FROM transporters WHERE id = :id', { id: j.transporter_id }, t) : null; const tk = tr ? await transporterCheck(t, tr, j, win) : null;
  add('transporter', 'Transporter is assigned', !!tr, tr ? tr.name : 'Not assigned'); add('transporter_ok', 'Transporter eligibility is valid', tk && tk.eligible, tk ? tk.reasons.join(' ') || 'KYC, contract, service area OK' : 'Not assigned');
  const v = j.vehicle_id ? await one('SELECT * FROM vehicles WHERE id = :id', { id: j.vehicle_id }, t) : null; const vk = v ? await vehicleCheck(t, v, j, win) : null;
  add('vehicle', 'Vehicle is assigned', !!v, v ? v.plate : 'Not assigned'); add('capacity', 'Vehicle capacity is sufficient', vk && vk.capacity_kg != null && vk.capacity_kg >= Number(j.cargo_weight_kg || 0), vk ? `${vk.capacity_kg} kg vs ${j.cargo_weight_kg} kg` : 'Not assigned');
  add('vehicle_docs', 'Vehicle documents are valid', vk && !vk.reasons.some((x) => /Insurance|Fitness|Permit/.test(x)), vk ? vk.reasons.filter((x) => /Insurance|Fitness|Permit/.test(x)).join(' ') || 'Insurance, fitness and permit valid' : 'Not assigned');
  const d = j.driver_id ? await one('SELECT * FROM drivers WHERE id = :id', { id: j.driver_id }, t) : null; const dk = d ? await driverCheck(t, d, j, win, v) : null;
  add('driver', 'Driver is assigned', !!d, d ? d.name : 'Not assigned'); add('licence', 'Driving licence is valid', dk && !dk.reasons.some((x) => /icence/.test(x)), dk ? dk.reasons.filter((x) => /icence/.test(x)).join(' ') || 'Licence valid' : 'Not assigned');
  add('schedule', 'Schedule is confirmed', !!sc || smart, sc ? `Dispatch ${iso(toD(sc.planned_dispatch_at))}` : smart ? 'Not required for smart-alert trips' : 'No schedule');
  const detIssues = r.issues.filter((x) => /Pickup|destination|weight|Cargo/.test(x));
  add('details', 'Pickup and delivery details exist', j.pickup_location && j.destination && j.pickup_date && Number(j.cargo_weight_kg) > 0 && (smart || !detIssues.length), detIssues.length ? detIssues.join(' ') + (smart ? ' (does not block a smart-alert trip)' : '') : 'Complete');
  const docs = await one('SELECT COUNT(*) n FROM shipment_documents WHERE shipment_id = :id', { id: j.shipment_id }, t); add('documents', 'Required cargo documents exist', Number(docs.n) > 0 || smart, smart && !Number(docs.n) ? 'Not required for smart-alert trips' : `${docs.n} document(s)`);
  const cfs = (v || d) ? (await scheduleConflicts(t, j, win)).filter((x) => /already allocated|on the road|maintenance|Maintenance/.test(x) && !(smart && /on the road/.test(x))) : [];   // smart-alert trips are the live trip of this vehicle/driver: an older-flow shipment on the road is not a conflict add('operational', 'Operational requirements are satisfied (no conflicts)', !cfs.length, cfs.join(' ') || 'No conflicts');
  return { job_id: id, ok: items.every((x) => x.ok), smart, items };   // smart = smart-alert trip: the server lets Admin approve it with failed checks (see decide), so the screen must too
};
D.submitApproval = (id, b, c) => tx(async (t) => {
  const j = await mustJob(id, t); needAccepted(j, 'submit it for approval'); if (!['Scheduled', 'Changes Requested'].includes(j.status)) throw err(409, `Only a fully allocated and scheduled job can be submitted (this one is ${j.status}).`);
  if (!j.transporter_id || !j.vehicle_id || !j.driver_id || !(await hasSchedule(t, id))) throw err(422, 'Allocate a transporter, vehicle and driver and create a schedule before requesting approval.');
  await run('INSERT INTO dispatch_approvals (job_id, decision, remarks, decided_by, decided_by_name, created_at, updated_at) VALUES (:j,\'Submitted\',:r,:u,:un,:at,:at)', { j: id, r: (b || {}).remarks || null, u: uid(c), un: ctxOf(c).user ? ctxOf(c).user.name : null, at: now() }, t);
  await setStatus(t, j, 'Pending Approval', c, 'Submitted for approval'); await audit(t, id, 'Approval Requested', c, { detail: 'Submitted for dispatch approval' }); return { id, status: j.status };
});
async function decide(id, decision, b, c, file) {
  b = b || {}; if (!isApprover(ctxOf(c).user)) throw err(403, 'Only a super admin or operations manager can decide dispatch approvals.');
  if (decision === 'Rejected') { need(b, 'reason', 'Select a rejection reason.'); need(b, 'description', 'Describe the rejection.'); } if (decision === 'Changes Requested') need(b, 'remarks', 'Describe the changes required.');
  return tx(async (t) => {
    const j = await mustJob(id, t); if (decision === 'Approved') needAccepted(j, 'approve it'); if (j.status !== 'Pending Approval') throw err(409, `This job is ${j.status}, not awaiting approval.`);
    const ck = await D.checklist(id, t); const smart = !!(j.shipment_id && await one('SELECT o.id FROM booking_offers o JOIN shipments s ON s.booking_id = o.booking_id WHERE s.id = :s', { s: j.shipment_id }, t)); if (decision === 'Approved' && !ck.ok && !smart) throw err(422, 'Approval checklist failed: ' + ck.items.filter((x) => !x.ok).map((x) => x.label).join('; '), { checklist: ck.items.filter((x) => !x.ok) });
    if (decision === 'Approved' && !ck.ok && smart && String(b.remarks || '').trim().length < 5) throw err(422, 'Some checks failed (' + ck.items.filter((x) => !x.ok).map((x) => x.label).join('; ') + '). To approve this smart-alert trip anyway, enter remarks (at least 5 characters) explaining why. The same override then applies to the release.', { remarks: 'Required to approve with failed checks.' });
    let docPath = null; if (file) { const docId = await Ship.addDocument(j.shipment_id, 'Other Supporting Document', file, c); docPath = String((docId && docId.id) || docId || ''); }
    await run('INSERT INTO dispatch_approvals (job_id, decision, remarks, reason, description, checklist, document_path, decided_by, decided_by_name, created_at, updated_at) VALUES (:j,:d,:r,:re,:de,:ck,:dp,:u,:un,:at,:at)', { j: id, d: decision, r: b.remarks || null, re: b.reason || null, de: b.description || null, ck: JSON.stringify(ck.items), dp: docPath, u: uid(c), un: ctxOf(c).user.name, at: now() }, t);
    if (decision === 'Approved') { await setStatus(t, j, 'Approved', c, b.remarks || 'Approved'); notifyAfter(t, j, 'Dispatch approved', `Dispatch ${j.number} has been approved.`); }
    else if (decision === 'Rejected') { await run('UPDATE dispatch_jobs SET reject_reason = :r WHERE id = :id', { r: `${b.reason}: ${b.description}`.slice(0, 250), id }, t); await derive(t, j, c, 'Rejected: ' + b.reason, true); notifyAfter(t, j, 'Dispatch rejected', `Dispatch ${j.number} was rejected: ${b.reason}.`); }
    else await setStatus(t, j, 'Changes Requested', c, b.remarks);
    await audit(t, id, `Dispatch ${decision}`, c, { detail: `${decision}${b.reason ? ' — ' + b.reason : ''}${b.remarks ? ' — ' + b.remarks : ''}` }); return { id, status: j.status, decision };
  });
}
D.approve = (id, b, c) => decide(id, 'Approved', b, c); D.reject = (id, b, c, f) => decide(id, 'Rejected', b, c, f); D.requestChanges = (id, b, c) => decide(id, 'Changes Requested', b, c);
D.approvalHistory = async (id) => { await mustJob(id); return rows('SELECT a.*, u.name decided_by_user FROM dispatch_approvals a LEFT JOIN users u ON u.id = a.decided_by WHERE a.job_id = :id ORDER BY a.id DESC', { id }).then((r) => r.map((x) => ({ ...x, checklist: x.checklist ? JSON.parse(x.checklist) : null }))); };

// ───────── release & departure
const genRef = (j) => `DSP-${ymd(now()).replace(/-/g, '')}-${String(j.id).padStart(5, '0')}`;
D.release = (id, b, c) => tx(async (t) => {
  b = b || {}; const j = await mustJob(id, t); needAccepted(j, 'release it'); if (j.status !== 'Approved') throw err(409, `Only an approved dispatch can be released (this one is ${j.status}).`);
  const miss = ['confirm_transporter', 'confirm_vehicle', 'confirm_driver', 'confirm_pickup', 'confirm_documents'].filter((k) => !(b[k] === true || b[k] === 'true' || b[k] === 1 || b[k] === '1' || b[k] === 'on')); if (miss.length) throw err(422, 'Confirm the transporter, vehicle, driver, pickup schedule and documents before release.', Object.fromEntries(miss.map((k) => [k, 'Confirmation required.'])));
  const nDocs = Number((await one('SELECT COUNT(*) n FROM shipment_documents WHERE shipment_id = :id', { id: j.shipment_id }, t)).n); const override = String(b.documents_override_reason || '').trim();
  if (!nDocs && override.length < 3) throw err(422, 'No cargo documents are uploaded for this job. Upload them, or give a reason to release without them.', { documents_override_reason: 'Reason required when no cargo documents exist.' });
  const ck = await D.checklist(id, t);
  if (!ck.ok) {   // ONE rule with the approval: a failed check blocks release too, unless Admin approved this (smart-alert) trip with remarks that overrode exactly those checks
    const bad = ck.items.filter((x) => !x.ok); const ap = await one("SELECT remarks, checklist FROM dispatch_approvals WHERE job_id = :j AND decision = 'Approved' ORDER BY id DESC", { j: id }, t);
    let was = []; try { was = ap && ap.checklist ? (typeof ap.checklist === 'string' ? JSON.parse(ap.checklist) : ap.checklist).filter((x) => !x.ok).map((x) => x.key) : []; } catch (e) { was = []; }
    const overridden = ck.smart && ap && String(ap.remarks || '').trim().length >= 5 && bad.every((x) => was.includes(x.key));
    if (!overridden) throw err(422, 'Pre-release checks failed: ' + bad.map((x) => `${x.label} (${x.detail})`).join('; ') + '. Fix them, or approve the dispatch again with remarks that explain the override.', { checklist: bad });
  }
  const ref = genRef(j); await run('UPDATE dispatch_jobs SET dispatch_reference = :r, released_at = :at, released_by = :u, updated_at = :at WHERE id = :id', { r: ref, at: now(), u: uid(c), id }, t); j.dispatch_reference = ref;
  await setStatus(t, j, 'Ready for Dispatch', c, `Released as ${ref}`); await audit(t, id, 'Dispatch Released', c, { detail: `Released with reference ${ref}${!nDocs ? '; no cargo documents, override reason: ' + override.slice(0, 200) : ''}` });
  await Ship.audit(t, j.shipment_id, 'Shipment Updated', c, { desc: `Dispatch ${ref} released (not yet departed)` }); return { id, status: j.status, dispatch_reference: ref };
});
const CHAIN = ['Created', 'Confirmed', 'Pending Pickup', 'Picked Up', 'Dispatched'];
D.confirmDeparture = (id, b, c) => tx(async (t) => {
  b = b || {}; const j = await mustJob(id, t); needAccepted(j, 'confirm departure'); if (j.status !== 'Ready for Dispatch') throw err(409, `Only a released dispatch can depart (this one is ${j.status}).`);
  need(b, 'confirmed_by', 'Enter who confirmed the pickup/departure.'); const at = b.departed_at ? toD(b.departed_at) : now(); if (!at) throw err(422, 'Invalid departure time.', { departed_at: 'Invalid date/time.' });
  if (at.getTime() > Date.now() + 5 * 6e4) throw err(422, 'Actual departure cannot be in the future.', { departed_at: 'Cannot be in the future.' }); if (j.released_at && at.getTime() < toD(j.released_at).getTime() - 6e4) throw err(422, 'Departure cannot precede the dispatch release.', { departed_at: 'Earlier than the release time.' });
  const s = await one('SELECT * FROM shipments WHERE id = :id AND deleted_at IS NULL', { id: j.shipment_id }, t); if (!s) throw err(409, 'The shipment no longer exists.');
  if (j.warehouse_id && !(b.loading_confirmed === true || b.loading_confirmed === 'true' || b.loading_confirmed === 'on' || b.loading_confirmed === '1')) throw err(422, 'Confirm loading at the warehouse before departure.', { loading_confirmed: 'Loading confirmation required.' });
  const idx = CHAIN.indexOf(Ship.norm(s.status)); if (idx < 0 && !['In Transit', 'Arrived at Hub', 'Out for Delivery'].includes(s.status)) throw err(409, `Shipment ${s.number} is ${s.status} and cannot depart.`);
  for (const step of idx < 0 ? [] : CHAIN.slice(idx + 1)) await Ship.applyStatus(t, s.id, step, c, { at, location: b.location || j.pickup_location, remarks: `Dispatch ${j.dispatch_reference}`, confirmed_by: b.confirmed_by, activity: step === 'Dispatched' ? 'Shipment Dispatched' : undefined });
  await Ship.track(t, s.id, 'Vehicle Departed', c, { location: b.location || j.pickup_location, description: `Dispatch ${j.dispatch_reference} departed${b.remarks ? ': ' + b.remarks : ''}`, source: 'Manual', at });
  await run('UPDATE dispatch_jobs SET actual_departure_at = :at, departed_by = :by, updated_at = :now WHERE id = :id', { at, by: String(b.confirmed_by).slice(0, 160), now: now(), id }, t);
  await setStatus(t, j, 'Dispatched', c, `Departed ${iso(at)}`); await audit(t, id, 'Departure Confirmed', c, { detail: `Vehicle departed ${iso(at)} (planned ${iso(toD(j.plan_start_at))}), confirmed by ${b.confirmed_by}` });
  driverHook(t, id, 'started'); notifyAfter(t, j, 'Vehicle departed', `Dispatch ${j.dispatch_reference} for your shipment has departed.`); return { id, status: 'Dispatched', actual_departure_at: iso(at), planned_dispatch_at: iso(toD(j.plan_start_at)) };
});
D.markInTransit = (id, b, c) => tx(async (t) => {
  const j = await mustJob(id, t); if (!['Dispatched', 'Delayed'].includes(j.status)) throw err(409, 'Only a dispatched job can move to In Transit.');
  const s = await one('SELECT status FROM shipments WHERE id = :id', { id: j.shipment_id }, t); if (s.status !== 'In Transit') await Ship.applyStatus(t, j.shipment_id, 'In Transit', c, { location: (b || {}).location, remarks: 'In transit' });
  await setStatus(t, j, 'In Transit', c, 'In transit'); await audit(t, id, 'In Transit', c, { detail: 'Marked in transit' }); return { id, status: 'In Transit' };
});
D.markDelayed = (id, b, c) => tx(async (t) => {
  b = b || {}; need(b, 'reason', 'Enter the reason for the delay.'); const j = await mustJob(id, t); if (![...COMMITTED, ...DEPARTED.filter((x) => x !== 'Delayed')].includes(j.status)) throw err(409, `A ${j.status} job cannot be flagged as delayed.`);
  await setStatus(t, j, 'Delayed', c, b.reason); await audit(t, id, 'Delayed', c, { detail: b.reason }); notifyAfter(t, j, 'Dispatch delayed', `Dispatch ${j.number} is delayed: ${b.reason}`); return { id, status: 'Delayed' };
});
async function finish(t, j, to, c, note) {
  for (const k of ['Vehicle', 'Driver']) await run('UPDATE dispatch_assignments SET active = :f, released_at = :at, release_reason = :r WHERE job_id = :j AND kind = :k AND active = :tr', { f: false, tr: true, at: now(), r: note, j: j.id, k }, t);
  await run("UPDATE dispatch_assignments SET active = :f, released_at = :at, release_reason = :r WHERE job_id = :j AND kind = 'Transporter' AND active = :tr", { f: false, tr: true, at: now(), r: note, j: j.id }, t);
  await run('UPDATE dispatch_jobs SET completed_at = :at WHERE id = :id', { at: now(), id: j.id }, t); await setStatus(t, j, to, c, note);
}
D.complete = (id, c) => tx(async (t) => {
  const j = await mustJob(id, t); if (!DEPARTED.includes(j.status)) throw err(409, 'Only a dispatched job can be completed.'); const s = await one('SELECT status FROM shipments WHERE id = :id', { id: j.shipment_id }, t);
  if (s.status !== 'Delivered') throw err(409, `Shipment is ${s.status}; deliver the shipment before completing the dispatch.`); await finish(t, j, 'Completed', c, 'Shipment delivered'); await audit(t, id, 'Completed', c, { detail: 'Dispatch completed' }); driverHook(t, id, 'completed'); return { id, status: 'Completed' };
});
/** A shipment delivered through Shipments Management / the driver app completes its dispatch job. */
D.sync = () => tx(async (t) => {
  const l = await rows(`SELECT j.* FROM dispatch_jobs j JOIN shipments s ON s.id = j.shipment_id WHERE j.status IN ('Dispatched','In Transit','Delayed') AND s.status = 'Delivered'`, {}, t);
  for (const j of l) { await finish(t, j, 'Completed', null, 'Shipment delivered'); await audit(t, j.id, 'Completed', null, { detail: 'Auto-completed: shipment delivered' }); driverHook(t, j.id, 'completed'); } return l.length;
});

// ───────── reassignment
const REQ_APPROVAL = (j, type) => COMMITTED.includes(j.status) || DEPARTED.includes(j.status) || type === 'Transporter';
async function applyReassign(t, rq, c) {
  const j = await mustJob(rq.job_id, t); const nv = JSON.parse(rq.new_value || '{}'); const type = rq.type;
  if (TERMINAL.includes(j.status) || j.status === 'Pending') throw err(409, `A ${j.status} job cannot be reassigned.`);
  const departed = DEPARTED.includes(j.status); const wasCommitted = COMMITTED.includes(j.status);
  if (KIND_COL[type]) {
    if (departed && type === 'Transporter') throw err(409, 'A departed dispatch cannot change transporter; use cancellation / recovery.');
    await assignTx(t, j.id, type, { [type.toLowerCase() + '_id']: nv.ref_id, remarks: `Reassignment: ${rq.reason}` }, c, 'change', true);
    if (departed) { const fresh = await mustJob(j.id, t); await syncLegacy(t, fresh, j, c); }
  } else if (type === 'Route') { await run('UPDATE dispatch_jobs SET route = :r WHERE id = :id', { r: nv.route, id: j.id }, t); await run('UPDATE shipments SET route = :r WHERE id = :id', { r: nv.route, id: j.shipment_id }, t); await run('UPDATE dispatch_schedules SET route = :r WHERE job_id = :id AND active = :tr', { r: nv.route, id: j.id, tr: true }, t); }
  else if (type === 'Dispatch Schedule') await scheduleTx(t, j.id, { ...nv, change_reason: `Reassignment: ${rq.reason}` }, c, (await hasSchedule(t, j.id)) ? 'edit' : 'create', true);
  else if (type === 'Pickup Date') {
    const sc = await one('SELECT * FROM dispatch_schedules WHERE job_id = :id AND active = :tr', { id: j.id, tr: true }, t);
    if (sc) { const delta = (toD(nv.pickup_date + 'T00:00:00Z') - toD(ymd(j.pickup_date) + 'T00:00:00Z')); const sh = (x) => (x ? iso(new Date(toD(x).getTime() + delta)) : null); await scheduleTx(t, j.id, { pickup_at: sh(sc.pickup_at), loading_start_at: sh(sc.loading_start_at), loading_end_at: sh(sc.loading_end_at), planned_dispatch_at: sh(sc.planned_dispatch_at), expected_arrival_at: sh(sc.expected_arrival_at), delivery_deadline: sh(sc.delivery_deadline), route: sc.route, remarks: sc.remarks, change_reason: `Pickup date moved: ${rq.reason}` }, c, 'edit', true); }
    else { await run('UPDATE dispatch_jobs SET pickup_date = :p WHERE id = :id', { p: nv.pickup_date, id: j.id }, t); await run('UPDATE shipments SET expected_pickup_date = :p WHERE id = :id', { p: nv.pickup_date, id: j.shipment_id }, t); }
  }
  if (wasCommitted && !departed) { const fresh = await mustJob(j.id, t); await derive(t, fresh, c, `Reassignment (${type}) applied: re-approval required`, true); }
  await run('UPDATE dispatch_reassignments SET status = :s, updated_at = :at WHERE id = :id', { s: 'Applied', at: now(), id: rq.id }, t);
  await audit(t, j.id, 'Reassignment Applied', c, { detail: `${type} reassigned (${rq.reason})${rq.new_label ? ': ' + rq.new_label : ''}` });
  notifyAfter(t, j, 'Dispatch updated', `Dispatch ${j.number}: ${type.toLowerCase()} was changed (${rq.reason}).`);
}
/** Keep the older fleet `dispatches` row and vehicle/driver availability in step when a departed job swaps resources. */
async function syncLegacy(t, j, before, c) {
  await run("UPDATE dispatches SET vehicle_id = :v, driver_id = :d, transporter_id = :tr, updated_at = :at WHERE shipment_id = :s AND status = 'Assigned'", { v: j.vehicle_id, d: j.driver_id, tr: j.transporter_id, at: now(), s: j.shipment_id }, t);
  if (String(before.vehicle_id) !== String(j.vehicle_id)) { await run("UPDATE vehicles SET status = 'Available' WHERE id = :id AND status = 'On Trip'", { id: before.vehicle_id }, t); await run("UPDATE vehicles SET status = 'On Trip' WHERE id = :id", { id: j.vehicle_id }, t); }
  if (String(before.driver_id) !== String(j.driver_id)) { await run("UPDATE drivers SET status = 'Available' WHERE id = :id AND status = 'On Trip'", { id: before.driver_id }, t); await run("UPDATE drivers SET status = 'On Trip' WHERE id = :id", { id: j.driver_id }, t); }
}
D.requestReassignment = (id, b, c) => tx(async (t) => {
  b = b || {}; oneOf(b.type, D.REASSIGN_TYPES, 'type'); oneOf(b.reason, D.REASSIGN_REASONS, 'reason'); if (b.reason === 'Other') need(b, 'details', 'Describe the reason.');
  const j = await mustJob(id, t); if (TERMINAL.includes(j.status) || j.status === 'Pending' || j.status === 'On Hold') throw err(409, `A ${j.status} job cannot be reassigned.`);
  if (j.status === 'Pending Approval') throw err(409, 'Decide the pending approval first.');
  const open = await one("SELECT id FROM dispatch_reassignments WHERE job_id = :id AND type = :ty AND status = 'Pending'", { id, ty: b.type }, t); if (open) throw err(409, `A ${b.type} reassignment is already pending for this job.`);
  let nv = {}; let label = null; let old = null;
  if (KIND_COL[b.type]) {
    if (!j[KIND_COL[b.type]]) throw err(409, `No ${b.type.toLowerCase()} is assigned to this job yet; allocate it instead.`);
    const ref = Number(b.new_ref_id); if (!ref) throw err(422, 'Select the replacement.', { new_ref_id: 'Required.' }); if (String(j[KIND_COL[b.type]]) === String(ref)) throw err(422, 'The replacement is the same as the current assignment.', { new_ref_id: 'Choose a different one.' });
    if (DEPARTED.includes(j.status) && b.type === 'Transporter') throw err(409, 'A departed dispatch cannot change transporter; use cancellation / recovery.');
    const win = await winOf(j, t); const probe = { ...j }; if (b.type === 'Transporter') probe.transporter_id = ref; const chk = await checkRef(t, b.type, ref, b.type === 'Transporter' ? { ...j } : probe, win);
    if (!chk.eligible) throw err(422, `Replacement not available: ${chk.reasons[0]}`, { new_ref_id: chk.reasons[0], reasons: chk.reasons }); nv = { ref_id: ref }; label = chk.label;
    old = j[KIND_COL[b.type]] ? (await one(`SELECT ${b.type === 'Vehicle' ? 'plate' : 'name'} n FROM ${b.type === 'Vehicle' ? 'vehicles' : b.type === 'Driver' ? 'drivers' : 'transporters'} WHERE id = :id`, { id: j[KIND_COL[b.type]] }, t) || {}).n : null;
  } else if (b.type === 'Route') { need(b, 'route', 'Enter the new route.'); nv = { route: String(b.route).slice(0, 255) }; label = nv.route; old = j.route; }
  else if (b.type === 'Pickup Date') { need(b, 'pickup_date', 'Select the new pickup date.'); if (!/^\d{4}-\d\d-\d\d$/.test(b.pickup_date)) throw err(422, 'Invalid date.', { pickup_date: 'Use YYYY-MM-DD.' }); nv = { pickup_date: b.pickup_date }; label = b.pickup_date; old = ymd(j.pickup_date); }
  else { const v = parseSched(b); nv = { planned_dispatch_at: iso(v.planned_dispatch_at), expected_arrival_at: iso(v.expected_arrival_at), pickup_at: iso(v.pickup_at), loading_start_at: iso(v.loading_start_at), loading_end_at: iso(v.loading_end_at), delivery_deadline: iso(v.delivery_deadline), remarks: b.remarks }; label = nv.planned_dispatch_at; old = iso(toD(j.plan_start_at)); const cf = await scheduleConflicts(t, j, { start: v.planned_dispatch_at, end: v.expected_arrival_at }); if (cf.length) throw err(409, 'Scheduling conflict: ' + cf[0], { conflicts: cf }); }
  const needs = REQ_APPROVAL(j, b.type);
  await run('INSERT INTO dispatch_reassignments (job_id, type, reason, details, old_ref, new_value, new_label, status, requires_approval, requested_by, created_at, updated_at) VALUES (:j,:ty,:re,:de,:o,:nv,:nl,\'Pending\',:ra,:u,:at,:at)', { j: id, ty: b.type, re: b.reason, de: b.details || null, o: old, nv: JSON.stringify(nv), nl: label, ra: needs, u: uid(c), at: now() }, t);
  const rq = await one('SELECT * FROM dispatch_reassignments WHERE job_id = :id ORDER BY id DESC', { id }, t);
  await audit(t, id, 'Reassignment Requested', c, { detail: `${b.type} reassignment requested (${b.reason})${label ? ' → ' + label : ''}` });
  if (needs && !isApprover(ctxOf(c).user)) return { ...rq, status: 'Pending', approval_required: true };
  if (needs) { /* approvers' own requests still need an explicit decision step for traceability */ return { ...rq, status: 'Pending', approval_required: true }; }
  await applyReassign(t, rq, c); return { ...rq, status: 'Applied', approval_required: false };
});
D.decideReassignment = (id, rid, decision, b, c) => tx(async (t) => {
  b = b || {}; if (!isApprover(ctxOf(c).user)) throw err(403, 'Only a super admin or operations manager can decide reassignments.');
  const rq = await one('SELECT * FROM dispatch_reassignments WHERE id = :r AND job_id = :j', { r: rid, j: id }, t); if (!rq) throw err(404, 'Reassignment request not found.'); if (rq.status !== 'Pending') throw err(409, `This request is already ${rq.status}.`);
  if (decision === 'Rejected') need(b, 'note', 'Enter the rejection reason.');
  await run('UPDATE dispatch_reassignments SET status = :s, decided_by = :u, decision_note = :n, decided_at = :at, updated_at = :at WHERE id = :id', { s: decision === 'Approved' ? 'Approved' : 'Rejected', u: uid(c), n: b.note || null, at: now(), id: rid }, t);
  if (decision === 'Approved') await applyReassign(t, { ...rq, status: 'Approved' }, c); else await audit(t, id, 'Reassignment Rejected', c, { detail: `${rq.type} reassignment rejected: ${b.note}` });
  return { id: rid, status: decision === 'Approved' ? 'Applied' : 'Rejected' };
});
D.reassignments = async (id, qs) => { qs = qs || {}; const w = ['1=1']; const r = {}; if (id) { w.push('r.job_id = :j'); r.j = id; } if (qs.status) { w.push('r.status = :s'); r.s = qs.status; } return rows(`SELECT r.*, j.number job_number, u.name requested_by_name, d.name decided_by_name FROM dispatch_reassignments r JOIN dispatch_jobs j ON j.id = r.job_id LEFT JOIN users u ON u.id = r.requested_by LEFT JOIN users d ON d.id = r.decided_by WHERE ${w.join(' AND ')} ORDER BY r.id DESC LIMIT 200`, r); };

// ───────── cancellation
D.requestCancellation = (id, b, c, file) => tx(async (t) => {
  b = b || {}; oneOf(b.reason, D.CANCEL_REASONS, 'reason'); if (b.reason === 'Other') need(b, 'description', 'Describe the reason.');
  const j = await mustJob(id, t); if (TERMINAL.includes(j.status)) throw err(409, `A ${j.status} job cannot be cancelled.`); if (await one("SELECT id FROM dispatch_cancellations WHERE job_id = :id AND status IN ('Pending','Recovery In Progress')", { id }, t)) throw err(409, 'A cancellation is already in progress for this job.');
  const departed = DEPARTED.includes(j.status); let doc = null; if (file) { const d = await Ship.addDocument(j.shipment_id, 'Cancellation Document', file, c); doc = String((d && d.id) || d || ''); }
  await run('INSERT INTO dispatch_cancellations (job_id, cancellation_type, reason, description, departed, status, requested_by, document_path, created_at, updated_at) VALUES (:j,:ty,:re,:de,:dp,\'Pending\',:u,:doc,:at,:at)', { j: id, ty: b.cancellation_type || (departed ? 'After Departure' : 'Before Departure'), re: b.reason, de: b.description || null, dp: departed, u: uid(c), doc, at: now() }, t);
  await audit(t, id, 'Cancellation Requested', c, { detail: `${departed ? 'Post-departure c' : 'C'}ancellation requested: ${b.reason}` }); const cx = await one('SELECT * FROM dispatch_cancellations WHERE job_id = :id ORDER BY id DESC', { id }, t); return { ...cx, requires_recovery: departed };
});
async function cancelNow(t, j, cx, c, note) {
  for (const k of ['Vehicle', 'Driver', 'Transporter']) if (j[KIND_COL[k]]) await release(t, j, k, note, c);
  await run("UPDATE vehicles SET status = 'Available' WHERE id IN (SELECT ref_id FROM dispatch_assignments WHERE job_id = :j AND kind = 'Vehicle') AND status = 'On Trip'", { j: j.id }, t);
  await run("UPDATE drivers SET status = 'Available' WHERE id IN (SELECT ref_id FROM dispatch_assignments WHERE job_id = :j AND kind = 'Driver') AND status = 'On Trip'", { j: j.id }, t);
  await run("UPDATE dispatches SET status = 'Cancelled', completed_at = :at, updated_at = :at WHERE shipment_id = :s AND status = 'Assigned'", { s: j.shipment_id, at: now() }, t);
  await run('UPDATE dispatch_jobs SET completed_at = :at WHERE id = :id', { at: now(), id: j.id }, t); await setStatus(t, j, 'Cancelled', c, note); driverHook(t, j.id, null); { const tid = j.transporter_id; if (tid) setTimeout(() => require('./PartnerAppAdmin').pushEvent(tid, { type: 'job', entity: 'job', id: j.id, status: 'cancelled' }, 'Job cancelled', `Job ${j.number} was cancelled.`).catch(() => {}), 1500); }
  if (['Customer Cancellation', 'Shipment Cancelled'].includes(cx.reason)) {   // booking & shipment follow a customer-driven cancellation
    const s = await one('SELECT status FROM shipments WHERE id = :id', { id: j.shipment_id }, t);
    if (s && Ship.allowedNext(s.status).includes('Cancelled')) await Ship.applyStatus(t, j.shipment_id, 'Cancelled', c, { remarks: `Dispatch ${j.number} cancelled: ${cx.reason}`, activity: 'Shipment Cancelled' });
    if (j.booking_id) await run("UPDATE bookings SET status = 'Cancelled', updated_at = :at WHERE id = :id AND status NOT IN ('Cancelled','Closed')", { id: j.booking_id, at: now() }, t);
  }
  await audit(t, j.id, 'Dispatch Cancelled', c, { detail: note }); notifyAfter(t, j, 'Dispatch cancelled', `Dispatch ${j.number} was cancelled (${cx.reason}).`);
}
D.decideCancellation = (id, cid, decision, b, c) => tx(async (t) => {
  b = b || {}; if (!isApprover(ctxOf(c).user)) throw err(403, 'Only a super admin or operations manager can decide cancellations.');
  const cx = await one('SELECT * FROM dispatch_cancellations WHERE id = :c AND job_id = :j', { c: cid, j: id }, t); if (!cx) throw err(404, 'Cancellation request not found.'); if (cx.status !== 'Pending') throw err(409, `This request is already ${cx.status}.`);
  const j = await mustJob(id, t); if (decision === 'Rejected') need(b, 'note', 'Enter the rejection reason.');
  const upd = (s) => run('UPDATE dispatch_cancellations SET status = :s, decided_by = :u, decision_note = :n, decided_at = :at, updated_at = :at WHERE id = :id', { s, u: uid(c), n: b.note || null, at: now(), id: cid }, t);
  if (decision === 'Rejected') { await upd('Rejected'); await audit(t, id, 'Cancellation Rejected', c, { detail: b.note }); return { id: cid, status: 'Rejected' }; }
  if (DEPARTED.includes(j.status)) {   // the vehicle is already on the road: stop/return/recover first, never just release the resources
    await upd('Recovery In Progress'); await run('UPDATE dispatch_jobs SET hold_reason = :r WHERE id = :id', { r: 'Recovery required: vehicle already departed', id }, t); await setStatus(t, j, 'On Hold', c, 'Cancellation approved: recovery required'); await audit(t, id, 'Recovery Required', c, { detail: 'Cancellation approved after departure; stop/return/recovery must be completed before resources are released' });
    return { id: cid, status: 'Recovery In Progress', requires_recovery: true };
  }
  await upd('Approved'); await cancelNow(t, j, cx, c, `Cancelled: ${cx.reason}`); return { id: cid, status: 'Approved' };
});
D.completeRecovery = (id, cid, b, c) => tx(async (t) => {
  b = b || {}; if (!isApprover(ctxOf(c).user)) throw err(403, 'Only a super admin or operations manager can close a recovery.'); oneOf(b.action, D.RECOVERY_ACTIONS, 'action'); need(b, 'location', 'Enter where the vehicle/cargo now is.');
  const cx = await one('SELECT * FROM dispatch_cancellations WHERE id = :c AND job_id = :j', { c: cid, j: id }, t); if (!cx || cx.status !== 'Recovery In Progress') throw err(409, 'No recovery is in progress for this cancellation.'); const j = await mustJob(id, t);
  const s = await one('SELECT status FROM shipments WHERE id = :id', { id: j.shipment_id }, t); if (s && s.status !== 'On Hold' && Ship.allowedNext(s.status).includes('On Hold')) await Ship.applyStatus(t, j.shipment_id, 'On Hold', c, { location: b.location, remarks: `Dispatch cancelled; ${b.action}`, activity: 'Shipment Updated' });
  await Ship.track(t, j.shipment_id, 'Recovery Completed', c, { location: b.location, description: `${b.action}`, source: 'Manual' });
  await run('UPDATE dispatch_cancellations SET status = :s, recovery_action = :a, recovery_location = :l, updated_at = :at WHERE id = :id', { s: 'Approved', a: b.action, l: b.location, at: now(), id: cid }, t);
  await cancelNow(t, j, { ...cx, reason: 'Recovery' }, c, `Cancelled after recovery: ${b.action} at ${b.location}`); return { id: cid, status: 'Approved', job_status: 'Cancelled' };
});
D.cancellations = async (id, qs) => { qs = qs || {}; const w = ['1=1']; const r = {}; if (id) { w.push('x.job_id = :j'); r.j = id; } if (qs.status) { w.push('x.status = :s'); r.s = qs.status; } return rows(`SELECT x.*, j.number job_number, u.name requested_by_name FROM dispatch_cancellations x JOIN dispatch_jobs j ON j.id = x.job_id LEFT JOIN users u ON u.id = x.requested_by WHERE ${w.join(' AND ')} ORDER BY x.id DESC LIMIT 200`, r); };

// ───────── listing, detail, dashboard
const SORTS = { number: 'j.number', shipment: 's.number', booking: 'b.number', customer: 'c.name', status: 'j.status', priority: 'j.priority', pickup_date: 'j.pickup_date', requested_at: 'j.requested_at', plan_start_at: 'j.plan_start_at', transporter: 't.name', destination: 'j.destination' };
function jobWhere(qs, r) {
  const w = ['1=1']; const q = qs || {};
  if (q.status) { const a = String(q.status).split(',').filter((x) => D.STATUSES.includes(x)); if (a.length) { w.push(`j.status IN (${a.map((x, i) => { r['st' + i] = x; return ':st' + i; }).join(',')})`); } }
  if (q.q) { r.q = `%${String(q.q).replace(/[%_]/g, '').slice(0, 60)}%`; w.push('(j.number LIKE :q OR s.number LIKE :q OR b.number LIKE :q OR c.name LIKE :q OR j.pickup_location LIKE :q OR j.destination LIKE :q OR j.dispatch_reference LIKE :q)'); }
  for (const [k, col] of [['transporter_id', 'j.transporter_id'], ['vehicle_id', 'j.vehicle_id'], ['driver_id', 'j.driver_id'], ['shipment_id', 'j.shipment_id'], ['booking_id', 'j.booking_id']]) if (q[k]) { r[k] = Number(q[k]) || 0; w.push(`${col} = :${k}`); }
  if (q.priority && D.PRIORITIES.includes(q.priority)) { r.pr = q.priority; w.push('j.priority = :pr'); }
  if (q.origin) { r.or = `%${String(q.origin).replace(/[%_]/g, '')}%`; w.push('j.pickup_location LIKE :or'); } if (q.destination) { r.de = `%${String(q.destination).replace(/[%_]/g, '')}%`; w.push('j.destination LIKE :de'); }
  if (q.date) { r.d0 = new Date(q.date + 'T00:00:00Z'); r.d1 = new Date(q.date + 'T23:59:59Z'); w.push('((j.plan_start_at >= :d0 AND j.plan_start_at <= :d1) OR (j.plan_start_at IS NULL AND j.pickup_date = :dd))'); r.dd = q.date; }
  if (q.from) { r.f0 = q.from; w.push('j.pickup_date >= :f0'); } if (q.to) { r.f1 = q.to; w.push('j.pickup_date <= :f1'); }
  return w;
}
const actionsFor = (j, u) => {
  const w = Ship.APPROVERS.includes(u && u.role) ? 'approver' : 'writer'; const a = []; const s = j.status;
  if (s === 'Pending') a.push('start-allocation', 'hold', 'reject');
  if (ALLOC_OK.includes(s)) a.push('allocate', 'schedule');
  if (['Scheduled', 'Changes Requested'].includes(s) && j.transporter_id && j.vehicle_id && j.driver_id) a.push('submit');
  if (s === 'Pending Approval' && w === 'approver') a.push('decide');
  if (s === 'Approved') a.push('release');
  if (s === 'Ready for Dispatch') a.push('depart');
  if (s === 'Dispatched') a.push('in-transit'); if ([...COMMITTED, 'Dispatched', 'In Transit'].includes(s)) a.push('delay');
  if (['On Hold', 'Delayed'].includes(s)) a.push('resume'); if (!['Pending', ...TERMINAL, 'On Hold', 'Pending Approval'].includes(s)) a.push('reassign');
  if (!TERMINAL.includes(s) && s !== 'Pending') a.push('cancel'); return a;
};
/** Driver app "Request Dispatch Release": a job whose driver already acknowledged readiness but was never queued (requested before the queue step existed) goes to Pending Approval, once. */
D.requeueReleases = async () => {
  try {
    const js = await rows("SELECT j.id FROM dispatch_jobs j JOIN dispatches d ON d.shipment_id = j.shipment_id JOIN driver_records r ON r.dispatch_id = d.id AND r.kind = 'readiness_ack' WHERE j.status IN ('Pending','Awaiting Allocation','Partially Allocated','Fully Allocated','Scheduled')");
    for (const x of [...new Set(js.map((j) => j.id))]) {
      const n = now();
      await run("UPDATE dispatch_jobs SET status = 'Pending Approval', updated_at = :n WHERE id = :i", { n, i: x });
      await run("INSERT INTO dispatch_approvals (job_id, decision, remarks, decided_by_name, created_at, updated_at) VALUES (:j,'Submitted','Dispatch release requested by the driver (readiness complete)','Driver app',:n,:n)", { j: x, n }).catch(() => {});
    }
  } catch (e) { console.error('[dispatch] requeue releases', e.message); }
};
D.list = async (qs, user) => {
  qs = qs || {}; await D.requeueReleases(); await D.ensureRequests({ user }); await D.sync(); const r = {}; const w = jobWhere(qs, r); const { size, page, off } = pg(qs);
  if (qs.view === 'pending') w.push("j.status IN ('Pending','On Hold')"); if (qs.view === 'approval') w.push("(j.status IN ('Pending Approval','Changes Requested') OR (j.status IN ('Approved','Ready for Dispatch') AND (SELECT COUNT(*) FROM driver_records dr0 JOIN dispatches dx0 ON dx0.id = dr0.dispatch_id WHERE dx0.shipment_id = j.shipment_id AND dr0.kind = 'departure_request' AND dr0.status = 'pending') > 0))");
  const total = Number((await one(`SELECT COUNT(*) n FROM dispatch_jobs j JOIN shipments s ON s.id = j.shipment_id LEFT JOIN bookings b ON b.id = j.booking_id LEFT JOIN customers c ON c.id = j.customer_id WHERE ${w.join(' AND ')}`, r)).n);
  const dir = String(qs.dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC'; const sort = SORTS[qs.sort] || 'j.id';
  const list = await rows(`${JOB_SELECT} WHERE ${w.join(' AND ')} ORDER BY ${sort} ${dir}, j.id DESC LIMIT :size OFFSET :off`, { ...r, size, off });
  return { rows: list.map((j) => ({ ...j, actions: actionsFor(j, user) })), total, page, size, pages: Math.max(1, Math.ceil(total / size)) };
};
D.detail = async (id, user) => {
  const j = await jobRow(id); const sched = await one('SELECT * FROM dispatch_schedules WHERE job_id = :id AND active = :tr', { id, tr: true });
  const [assign, approvals, history, audits, reass, canc, docs] = await Promise.all([D.assignments(id), D.approvalHistory(id), rows('SELECT h.*, u.name user_name FROM dispatch_status_history h LEFT JOIN users u ON u.id = h.user_id WHERE h.job_id = :id ORDER BY h.id DESC', { id }), rows('SELECT * FROM dispatch_audit_logs WHERE job_id = :id ORDER BY id DESC LIMIT 100', { id }), D.reassignments(id), D.cancellations(id), rows('SELECT id, doc_type, original_name, created_at FROM shipment_documents WHERE shipment_id = :s ORDER BY id DESC', { s: j.shipment_id })]);
  const rq = await requestIssues(j); const sh = await one('SELECT id, number, status, route, current_location, last_tracked_at FROM shipments WHERE id = :id', { id: j.shipment_id });
  return { job: { ...j, actions: actionsFor(j, user) }, schedule: sched, assignments: assign, approvals, status_history: history, audit: audits, reassignments: reass, cancellations: canc, documents: docs, validation: rq, shipment: sh };
};
D.history = async (id) => { await mustJob(id); return { status_history: await rows('SELECT h.*, u.name user_name FROM dispatch_status_history h LEFT JOIN users u ON u.id = h.user_id WHERE h.job_id = :id ORDER BY h.id', { id }), audit: await rows('SELECT * FROM dispatch_audit_logs WHERE job_id = :id ORDER BY id', { id }), assignments: await D.assignments(id) }; };
D.addDocument = async (id, b, file, c) => { const j = await mustJob(id); return Ship.addDocument(j.shipment_id, (b && b.doc_type) || 'Other Supporting Document', file, c); };

D.calendar = async (qs) => {
  qs = qs || {}; await D.sync(); const view = ['day', 'week', 'month', 'upcoming', 'delayed'].includes(qs.view) ? qs.view : 'month'; const base = toD((qs.date || ymd(now())) + 'T00:00:00Z') || now(); let from; let to;
  if (view === 'day') { from = base; to = new Date(base.getTime() + 864e5); } else if (view === 'week') { from = new Date(base.getTime() - ((base.getUTCDay() + 6) % 7) * 864e5); to = new Date(from.getTime() + 7 * 864e5); } else if (view === 'month') { from = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), 1)); to = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 1)); } else { from = now(); to = new Date(from.getTime() + 14 * 864e5); }
  const base_sql = `${JOB_SELECT} WHERE j.status NOT IN ${SQ_TERM} AND j.plan_start_at IS NOT NULL`; let list;
  if (view === 'delayed') list = await rows(`${base_sql} AND (j.status = 'Delayed' OR (j.status IN ('Scheduled','Pending Approval','Approved','Ready for Dispatch') AND j.plan_start_at < :n) OR (j.status IN ('Dispatched','In Transit') AND j.plan_end_at < :n)) ORDER BY j.plan_start_at`, { n: now() });
  else list = await rows(`${base_sql} AND j.plan_start_at >= :f AND j.plan_start_at < :t ORDER BY j.plan_start_at`, { f: from, t: to });
  const unsched = await rows(`${JOB_SELECT} WHERE j.status IN ('Awaiting Allocation','Partially Allocated','Fully Allocated','Changes Requested') ORDER BY j.pickup_date LIMIT 50`);
  const alerts = []; const today = ymd(now());
  for (const j of unsched) alerts.push({ level: 'amber', job_id: j.id, text: `${j.number} is not scheduled yet${j.pickup_date && ymd(j.pickup_date) <= today ? ' and its pickup date is due' : ''}.` });
  for (const j of list) if (['Scheduled', 'Pending Approval'].includes(j.status) && toD(j.plan_start_at) < now()) alerts.push({ level: 'red', job_id: j.id, text: `${j.number} passed its planned dispatch time without approval/departure.` });
  return { view, from: iso(from), to: iso(to), rows: list, unscheduled: unsched, alerts };
};

D.reference = async () => ({
  statuses: D.STATUSES, priorities: D.PRIORITIES, reassign_types: D.REASSIGN_TYPES, reassign_reasons: D.REASSIGN_REASONS, cancel_reasons: D.CANCEL_REASONS, recovery_actions: D.RECOVERY_ACTIONS, buffer_hours: BUF_H(),
  transporters: await rows("SELECT id, code, name FROM transporters WHERE deleted_at IS NULL ORDER BY name LIMIT 500"), vehicles: await rows("SELECT id, plate, type, transporter_id FROM vehicles WHERE deleted_at IS NULL ORDER BY plate LIMIT 800"), drivers: await rows("SELECT id, code, name, transporter_id FROM drivers WHERE deleted_at IS NULL ORDER BY name LIMIT 800"),
  vehicle_types: (await rows('SELECT DISTINCT type FROM vehicles WHERE deleted_at IS NULL AND type IS NOT NULL ORDER BY type')).map((x) => x.type), warehouses: await rows('SELECT id, name, city FROM warehouses WHERE deleted_at IS NULL ORDER BY name LIMIT 200'), doc_types: Ship.DOC_TYPES,
});

D.stats = async (qs, user) => {
  qs = qs || {}; await D.requeueReleases(); await D.ensureRequests({ user }); await D.sync(); const r = {}; const w = jobWhere(qs, r).join(' AND '); const from = `FROM dispatch_jobs j JOIN shipments s ON s.id = j.shipment_id LEFT JOIN bookings b ON b.id = j.booking_id LEFT JOIN customers c ON c.id = j.customer_id`;
  const cnt = async (extra, rr) => Number((await one(`SELECT COUNT(*) n ${from} WHERE ${w}${extra ? ' AND ' + extra : ''}`, { ...r, ...(rr || {}) })).n);
  const live = "j.status NOT IN ('Cancelled','Completed')"; const nowD = now();
  const delayed = await cnt("(j.status = 'Delayed' OR (j.status IN ('Scheduled','Pending Approval','Approved','Ready for Dispatch') AND j.plan_start_at < :n) OR (j.status IN ('Dispatched','In Transit') AND j.plan_end_at < :n))", { n: nowD });
  const stats = {
    total: await cnt(), pending_requests: await cnt("j.status = 'Pending'"), pending_allocation: await cnt("j.status IN ('Pending','Awaiting Allocation','Partially Allocated')"),
    transporter_assigned: await cnt(`${live} AND j.transporter_id IS NOT NULL`), vehicle_assigned: await cnt(`${live} AND j.vehicle_id IS NOT NULL`), driver_assigned: await cnt(`${live} AND j.driver_id IS NOT NULL`),
    fully_allocated: await cnt(`${live} AND j.transporter_id IS NOT NULL AND j.vehicle_id IS NOT NULL AND j.driver_id IS NOT NULL`), pending_approval: await cnt("j.status = 'Pending Approval'"), departure_requested: await cnt("j.status IN ('Approved','Ready for Dispatch') AND (SELECT COUNT(*) FROM driver_records dr0 JOIN dispatches dx0 ON dx0.id = dr0.dispatch_id WHERE dx0.shipment_id = j.shipment_id AND dr0.kind = 'departure_request' AND dr0.status = 'pending') > 0"), awaiting_acceptance: await cnt("j.transporter_id IS NOT NULL AND j.acceptance_status = 'awaiting_transporter_acceptance'"),
    approved: await cnt("j.status IN ('Approved','Ready for Dispatch')"), dispatched: await cnt("j.status IN ('Dispatched','In Transit','Delayed') AND j.actual_departure_at IS NOT NULL"), delayed, cancelled: await cnt("j.status = 'Cancelled'"),
    reassignment_requests: Number((await one("SELECT COUNT(*) n FROM dispatch_reassignments WHERE status = 'Pending'")).n), completed: await cnt("j.status = 'Completed'"), on_hold: await cnt("j.status = 'On Hold'"),
  };
  const sel = (extra, order, lim) => rows(`${JOB_SELECT} WHERE ${w}${extra ? ' AND ' + extra : ''} ORDER BY ${order} LIMIT ${lim}`, { ...r, n: nowD, t0: new Date(ymd(nowD) + 'T00:00:00Z'), t1: new Date(ymd(nowD) + 'T23:59:59Z'), t2: new Date(nowD.getTime() + 7 * 864e5) });
  const jw = w.replace(/\bj\./g, 'j.'); void jw;
  const av = await D.availability({ from: iso(nowD), to: iso(new Date(nowD.getTime() + 864e5)) });
  const gps = await rows(`SELECT j.id, j.number, j.dispatch_reference, v.plate, s.number shipment_number, e.latitude, e.longitude, e.occurred_at, e.source, e.location FROM dispatch_jobs j JOIN shipments s ON s.id = j.shipment_id LEFT JOIN vehicles v ON v.id = j.vehicle_id
    JOIN shipment_tracking_events e ON e.id = (SELECT MAX(e2.id) FROM shipment_tracking_events e2 WHERE e2.shipment_id = j.shipment_id AND e2.latitude IS NOT NULL) WHERE j.status IN ('Dispatched','In Transit','Delayed')`);
  const byStatus = await rows(`SELECT j.status label, COUNT(*) n ${from} WHERE ${w} GROUP BY j.status ORDER BY n DESC`, r);
  const byTr = await rows(`SELECT COALESCE(t.name,'Unassigned') label, COUNT(*) n FROM dispatch_jobs j JOIN shipments s ON s.id = j.shipment_id LEFT JOIN bookings b ON b.id = j.booking_id LEFT JOIN customers c ON c.id = j.customer_id LEFT JOIN transporters t ON t.id = j.transporter_id WHERE ${w} GROUP BY t.name ORDER BY n DESC LIMIT 8`, r);
  const days = []; for (let i = 6; i >= 0; i--) { const d = ymd(new Date(nowD.getTime() - i * 864e5)); days.push({ label: d, n: await cnt('j.created_at >= :a AND j.created_at <= :z', { a: new Date(d + 'T00:00:00Z'), z: new Date(d + 'T23:59:59Z') }) }); }
  return {
    stats, today: await sel('j.plan_start_at >= :t0 AND j.plan_start_at <= :t1', 'j.plan_start_at', 10), upcoming: await sel("j.plan_start_at > :t1 AND j.plan_start_at <= :t2 AND j.status NOT IN ('Cancelled','Completed')", 'j.plan_start_at', 10), pending_approvals: await sel("j.status = 'Pending Approval'", 'j.id DESC', 10),
    delayed_list: await sel("(j.status = 'Delayed' OR (j.status IN ('Scheduled','Pending Approval','Approved','Ready for Dispatch') AND j.plan_start_at < :n) OR (j.status IN ('Dispatched','In Transit') AND j.plan_end_at < :n))", 'j.plan_start_at', 10),
    available: { transporters: av.transporters.filter((x) => !x.busy).slice(0, 8), vehicles: av.vehicles.filter((x) => !x.busy).slice(0, 8), drivers: av.drivers.filter((x) => !x.busy).slice(0, 8), counts: av.free },
    activity: await rows('SELECT a.*, j.number job_number FROM dispatch_audit_logs a LEFT JOIN dispatch_jobs j ON j.id = a.job_id ORDER BY a.id DESC LIMIT 15'), charts: { by_status: byStatus, by_transporter: byTr, created_7d: days }, map: gps,
  };
};

D.audits = async (qs) => rows('SELECT a.*, j.number job_number FROM dispatch_audit_logs a LEFT JOIN dispatch_jobs j ON j.id = a.job_id ORDER BY a.id DESC LIMIT :n', { n: Math.min(500, Number((qs || {}).limit) || 100) });
D.mustJob = mustJob;
module.exports = D;
