'use strict';
/**
 * Shared truck loading: one transporter vehicle + driver carries 1 to 3 customer bookings. Every booking keeps its own quotation, payment,
 * shipment, proof of delivery, cancellation and refund; the trip only groups them and orders the stops. Only the driver moves a stop.
 */
const crypto = require('crypto');
const { sequelize } = require('../models');

const MAX_BOOKINGS = 3;
const CLOSE_KM = 30;   // a new pickup and drop are "close" to a planned trip when each is within this straight-line distance of its stop-to-stop route
const MAX_CODE_TRIES = 5;
const q = (sql, r, t) => sequelize.query(sql, { replacements: r || {}, type: 'SELECT', transaction: t || null });
const run = (sql, r, t) => sequelize.query(sql, { replacements: r || {}, transaction: t || null });
const one = async (sql, r, t) => (await q(sql, r, t))[0] || null;
const now = () => new Date();
const fail = (status, code, message, errors) => Object.assign(new Error(message), { status, code, errors });
const SA = () => require('./SmartAlert');
const dayOf = (v) => (v ? new Date(v).toISOString().slice(0, 10) : null);
const daysApart = (a, b) => Math.abs((Date.parse(dayOf(a)) - Date.parse(dayOf(b))) / 86400000);
const log = (tripId, bookingId, action, actor, t) => run('INSERT INTO shared_trip_events (trip_id, booking_id, action, actor, created_at) VALUES (:t,:b,:a,:w,:n)', { t: tripId, b: bookingId || null, a: action.slice(0, 250), w: actor, n: now() }, t);

// ── distances (flat-earth projection is accurate enough at these ranges)
const xy = (p, lat0) => ({ x: Number(p.lng) * 111.32 * Math.cos((lat0 * Math.PI) / 180), y: Number(p.lat) * 110.57 });
const km = (a, b) => { const u = xy(a, Number(a.lat)); const v = xy(b, Number(a.lat)); return Math.hypot(u.x - v.x, u.y - v.y); };
/** Nearest point of the stop-to-stop route: { off (km from route), along (km from its start) }. */
function onRoute(p, route) {
  const P = xy(p, Number(p.lat)); let best = { off: Infinity, along: 0 }; let run0 = 0;
  for (let i = 0; i < route.length - 1; i++) {
    const A = xy(route[i], Number(p.lat)); const B = xy(route[i + 1], Number(p.lat)); const dx = B.x - A.x; const dy = B.y - A.y; const len = Math.hypot(dx, dy);
    const f = len ? Math.max(0, Math.min(1, ((P.x - A.x) * dx + (P.y - A.y) * dy) / (len * len))) : 0;
    const off = Math.hypot(P.x - A.x - f * dx, P.y - A.y - f * dy); if (off < best.off) best = { off, along: run0 + f * len }; run0 += len;
  }
  return best;
}

// ── a booking's load and a vehicle's space
async function load(bookingId, t) {
  const b = await one('SELECT id, number, customer_id, status, sharing_mode, date_flex_days, load_volume_m3, weight_kg, total_packages, pickup_date, origin, destination FROM bookings WHERE id = :i AND deleted_at IS NULL', { i: bookingId }, t);
  if (!b) throw fail(404, 'NOT_FOUND', 'Booking not found.');
  const c = await one('SELECT weight, volume, packages, description FROM booking_cargo_details WHERE booking_id = :i', { i: bookingId }, t) || {};
  return { ...b, shared: b.sharing_mode === 'shared', kg: Number(c.weight) || Number(b.weight_kg) || 0, m3: Number(b.load_volume_m3) || Number(c.volume) || 0, packs: Number(c.packages) || Number(b.total_packages) || 1, cargo: c.description || null };
}
async function pointsOf(bookingId, t) {
  const rows = await q('SELECT type, latitude, longitude, address, city, name, phone FROM booking_addresses WHERE booking_id = :i', { i: bookingId }, t);
  const get = (type) => { const r = rows.find((x) => x.type === type) || {}; return { lat: r.latitude == null ? null : Number(r.latitude), lng: r.longitude == null ? null : Number(r.longitude), address: r.address || null, city: r.city || null, contact_name: r.name || null, contact_phone: r.phone || null }; };
  return { pickup: get('Pickup'), drop: get('Delivery') };
}
const kgFromText = (v) => { const m = /([\d.]+)\s*(t\b|ton|kg)?/i.exec(String(v || '')); if (!m) return 0; const n = Number(m[1]); return /^t/i.test(m[2] || '') ? n * 1000 : /kg/i.test(m[2] || '') ? n : 0; };
const spaceOf = (v) => ({ max_weight_kg: Number(v.max_load_kg) || Number(v.payload_kg) || kgFromText(v.capacity) || null, max_volume_m3: Number(v.max_volume_m3) || null });
const vehicleRow = (id, t) => one('SELECT * FROM vehicles WHERE id = :i AND deleted_at IS NULL', { i: id }, t);

/** Highest load on board at any stop, in the given order. */
function peak(stops, loads) {
  let kg = 0; let m3 = 0; const out = { weight_kg: 0, volume_m3: 0 };
  for (const s of stops) {
    const l = loads[s.booking_id]; const sign = s.type === 'pickup' ? 1 : -1; kg += sign * l.kg; m3 += sign * l.m3;
    out.weight_kg = Math.max(out.weight_kg, Math.round(kg * 100) / 100); out.volume_m3 = Math.max(out.volume_m3, Math.round(m3 * 1000) / 1000);
  }
  return out;
}
const fits = (p, space) => p.weight_kg <= space.max_weight_kg && p.volume_m3 <= space.max_volume_m3;
/** Suggested order: nearest next stop that is allowed (a drop only after its pickup, a pickup only if it fits). */
function suggest(stops, loads, space) {
  const left = [...stops]; const out = []; let at = null; let kg = 0; let m3 = 0;
  while (left.length) {
    const ok = left.filter((s) => (s.type === 'drop' ? out.some((d) => d.booking_id === s.booking_id && d.type === 'pickup') : kg + loads[s.booking_id].kg <= space.max_weight_kg && m3 + loads[s.booking_id].m3 <= space.max_volume_m3));
    if (!ok.length) throw fail(409, 'NO_SPACE', 'The loads cannot be carried in any stop order.');
    const pos = (s) => ({ lat: s.latitude, lng: s.longitude });
    const next = at ? ok.sort((a, b) => km(at, pos(a)) - km(at, pos(b)))[0] : ok.find((s) => s.type === 'pickup');
    const sign = next.type === 'pickup' ? 1 : -1; kg += sign * loads[next.booking_id].kg; m3 += sign * loads[next.booking_id].m3;
    out.push(next); left.splice(left.indexOf(next), 1); at = { lat: next.latitude, lng: next.longitude };
  }
  return out;
}
const stopsOf = (tripId, t) => q("SELECT * FROM shared_trip_stops WHERE trip_id = :t AND status <> 'cancelled' ORDER BY seq, id", { t: tripId }, t);
const membersOf = (tripId, t) => q("SELECT * FROM shared_trip_bookings WHERE trip_id = :t AND status = 'active' ORDER BY id", { t: tripId }, t);
const loadsOf = async (ids, t) => { const out = {}; for (const id of ids) out[id] = await load(id, t); return out; };
async function saveOrder(stops, t) { for (let i = 0; i < stops.length; i++) await run('UPDATE shared_trip_stops SET seq = :s, updated_at = :n WHERE id = :i', { s: i + 1, n: now(), i: stops[i].id }, t); }

/** Follow cancellations and office-recorded deliveries, so one booking changing never touches the others. */
async function sync(tripId) {
  const trip = await one('SELECT * FROM shared_trips WHERE id = :i', { i: tripId }); if (!trip || ['completed', 'cancelled'].includes(trip.status)) return trip;
  for (const m of await membersOf(tripId)) {
    const s = await one('SELECT o.booking_status, b.status FROM bookings b LEFT JOIN booking_offers o ON o.booking_id = b.id WHERE b.id = :i', { i: m.booking_id });
    const loaded = await one("SELECT id FROM shared_trip_stops WHERE trip_id = :t AND booking_id = :b AND type = 'pickup' AND status = 'done'", { t: tripId, b: m.booking_id });
    if (s && (s.booking_status === 'CANCELLED' || s.status === 'Cancelled') && !loaded) {
      await run("UPDATE shared_trip_bookings SET status = 'cancelled', updated_at = :n WHERE id = :i", { n: now(), i: m.id });
      await run("UPDATE shared_trip_stops SET status = 'cancelled', updated_at = :n WHERE trip_id = :t AND booking_id = :b", { n: now(), t: tripId, b: m.booking_id });
      await log(tripId, m.booking_id, 'Booking cancelled; its stops were removed', 'System');
    } else if (s && ['DELIVERED', 'COMPLETED'].includes(s.booking_status)) {
      await run("UPDATE shared_trip_stops SET status = 'done', done_at = COALESCE(done_at, :n), updated_at = :n WHERE trip_id = :t AND booking_id = :b AND status <> 'done'", { n: now(), t: tripId, b: m.booking_id });
    }
  }
  const members = await membersOf(tripId); const open = (await stopsOf(tripId)).filter((s) => s.status !== 'done');
  const status = !members.length ? 'cancelled' : !open.length ? 'completed' : trip.status;
  if (status !== trip.status) { await run('UPDATE shared_trips SET status = :s, completed_at = :c, updated_at = :n WHERE id = :i', { s: status, c: status === 'completed' ? now() : null, n: now(), i: tripId }); await log(tripId, null, `Trip ${status}`, 'System'); }
  return { ...trip, status };
}
/** The planned or running shared trip a booking is on, if any. */
const activeTripOf = async (bookingId) => one("SELECT t.* FROM shared_trips t JOIN shared_trip_bookings m ON m.trip_id = t.id WHERE m.booking_id = :b AND m.status = 'active' AND t.status IN ('planned','in_progress')", { b: bookingId });

/** Would this booking fit on the trip (space only, in a suggested order)? */
async function hasRoomOn(trip, L, pts) {
  const members = await membersOf(trip.id); if (trip.status !== 'planned' || members.length >= MAX_BOOKINGS || members.some((m) => Number(m.booking_id) === Number(L.id))) return false;
  const v = await vehicleRow(trip.vehicle_id); if (!v) return false; const space = spaceOf(v); if (!space.max_weight_kg || !space.max_volume_m3) return false;
  const loads = await loadsOf(members.map((m) => m.booking_id)); loads[L.id] = L;
  const extra = [{ booking_id: L.id, type: 'pickup', latitude: pts.pickup.lat, longitude: pts.pickup.lng }, { booking_id: L.id, type: 'drop', latitude: pts.drop.lat, longitude: pts.drop.lng }];
  try { return fits(peak(suggest([...(await stopsOf(trip.id)), ...extra], loads, space), loads), space); } catch (e) { return false; }
}
/** Transporters with a planned shared trip that has room, on matching dates, along a route close to this booking: { transporterId: trip }. */
async function alertMatches(bookingId) {
  const L = await load(bookingId); if (!L.shared || !L.pickup_date) return {};
  const pts = await pointsOf(bookingId); if (pts.pickup.lat == null || pts.drop.lat == null) return {};
  const out = {};
  for (const trip of await q("SELECT * FROM shared_trips WHERE status = 'planned'")) {
    if (daysApart(trip.trip_date, L.pickup_date) > Number(L.date_flex_days || 0)) continue;
    const route = (await stopsOf(trip.id)).map((s) => ({ lat: s.latitude, lng: s.longitude })); if (route.length < 2) continue;
    const a = onRoute(pts.pickup, route); const b = onRoute(pts.drop, route);
    if (a.off > CLOSE_KM || b.off > CLOSE_KM || b.along < a.along) continue;
    if (await hasRoomOn(trip, L, pts)) out[trip.transporter_id] = trip;
  }
  return out;
}
/** Used by the quote / vehicle checks: a truck already planned on a shared trip with room is not "busy" for another shared booking. */
async function hasRoom(transporterId, bookingId, vehicleId) {
  const L = await load(bookingId); if (!L.shared) return false;
  const pts = await pointsOf(bookingId);
  for (const trip of await q("SELECT * FROM shared_trips WHERE status = 'planned' AND transporter_id = :t", { t: transporterId })) {
    if (vehicleId && String(trip.vehicle_id) !== String(vehicleId)) continue;
    if (daysApart(trip.trip_date, L.pickup_date) <= Number(L.date_flex_days || 0) && await hasRoomOn(trip, L, pts)) return true;
  }
  return false;
}

// ── transporter side
const own = async (transporterId, tripId) => { const t = /^\d+$/.test(String(tripId)) ? await one('SELECT * FROM shared_trips WHERE id = :i AND transporter_id = :t', { i: tripId, t: transporterId }) : null; if (!t) throw fail(404, 'NOT_FOUND', 'Shared trip not found.'); return sync(t.id); };
/** Won, confirmed, paid, not yet moving, not already on a trip. */
async function assertAddable(transporterId, bookingId) {
  const L = await load(bookingId); const o = await one('SELECT * FROM booking_offers WHERE booking_id = :b', { b: bookingId });
  if (!o || String(o.transporter_id) !== String(transporterId)) throw fail(403, 'NOT_YOUR_BOOKING', 'Only the transporter who won a booking can add it to a trip.');
  if (!L.shared) throw fail(422, 'NOT_SHARED', 'This is a full-truck booking and cannot share a truck.');
  await require('./FreightAdminSync').assertTransporterConfirmed(bookingId);
  if (o.booking_status !== 'CONFIRMED' || o.payment_status !== 'FULLY_PAID') throw fail(409, 'NOT_CONFIRMED_AND_PAID', 'The booking must be confirmed and paid before it is added to a trip.');
  if (await activeTripOf(bookingId)) throw fail(409, 'ALREADY_ON_TRIP', 'This booking is already on a shared trip.');
  if (!(L.kg > 0) || !(L.m3 > 0)) throw fail(422, 'LOAD_UNKNOWN', 'This booking has no weight or volume.');
  const pts = await pointsOf(bookingId); if (pts.pickup.lat == null || pts.drop.lat == null) throw fail(422, 'LOCATION_MISSING', 'This booking has no map position for pickup or drop.');
  return { L, pts };
}
const code = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');
async function attach(trip, transporterId, bookingId) {
  const { L, pts } = await assertAddable(transporterId, bookingId);
  if (daysApart(trip.trip_date, L.pickup_date) > Number(L.date_flex_days || 0)) throw fail(409, 'DATE_MISMATCH', `The trip date ${dayOf(trip.trip_date)} is outside this booking's pickup date ${dayOf(L.pickup_date)} (flexible ${Number(L.date_flex_days || 0)} day(s)).`);
  await require('./VehicleClasses').assertFits(bookingId, trip.vehicle_id);
  await sequelize.transaction(async (t) => {
    if (sequelize.getDialect() === 'postgres') await run('SELECT id FROM shared_trips WHERE id = :i FOR UPDATE', { i: trip.id }, t);
    const cur = await one('SELECT status FROM shared_trips WHERE id = :i', { i: trip.id }, t);
    if (cur.status !== 'planned') throw fail(409, 'TRIP_STARTED', 'No booking can be added after the first pickup has started.');
    const members = await membersOf(trip.id, t); if (members.length >= MAX_BOOKINGS) throw fail(409, 'TRIP_FULL', `A trip holds at most ${MAX_BOOKINGS} bookings.`);
    const space = spaceOf(await vehicleRow(trip.vehicle_id, t));
    for (const [type, p] of [['pickup', pts.pickup], ['drop', pts.drop]]) await run('INSERT INTO shared_trip_stops (trip_id, booking_id, type, seq, status, latitude, longitude, code_attempts, created_at, updated_at) VALUES (:t,:b,:ty,99,:s,:la,:lo,0,:n,:n)', { t: trip.id, b: bookingId, ty: type, s: 'pending', la: p.lat, lo: p.lng, n: now() }, t);
    const loads = await loadsOf([...members.map((m) => m.booking_id), Number(bookingId)], t);
    const ordered = suggest((await stopsOf(trip.id, t)).map((s) => ({ ...s, booking_id: Number(s.booking_id) })), loads, space);
    if (!fits(peak(ordered, loads), space)) throw fail(409, 'NO_SPACE', 'This booking does not fit in the space left on the truck.');
    await saveOrder(ordered, t);
    await run('INSERT INTO shared_trip_bookings (trip_id, booking_id, weight_kg, volume_m3, packages, status, pickup_code, delivery_code, created_at, updated_at) VALUES (:t,:b,:w,:v,:p,:s,:pc,:dc,:n,:n)', { t: trip.id, b: bookingId, w: L.kg, v: L.m3, p: L.packs, s: 'active', pc: code(), dc: code(), n: now() }, t);
    await log(trip.id, bookingId, `Booking ${L.number} added`, 'Transporter app', t);
  });
  try {   // each booking gets its own shipment and driver assignment, on the trip's vehicle and driver
    await run("UPDATE booking_offers SET vehicle_id = :v, driver_id = :d, booking_status = 'DRIVER_ASSIGNED', updated_at = :n WHERE booking_id = :b", { v: trip.vehicle_id, d: trip.driver_id, n: now(), b: bookingId });
    if (!(await SA().linkDispatch(bookingId))) throw new Error('The trip could not be created for the driver.');
  } catch (e) {
    console.error('[shared-trip] link failed', bookingId, e.message); await detach(trip.id, bookingId, 'System');
    throw fail(502, 'DISPATCH_LINK_FAILED', 'The booking could not be added: the driver assignment was not created. Please try again.');
  }
  await require('./TripControl').noteOffer(bookingId, 'DRIVER_ASSIGNED', 'transporter').catch(() => {});
  SA().tellCustomer(bookingId, 'DRIVER_ASSIGNED', 'Truck assigned', 'A truck and driver were assigned to your booking {n} (shared truck).');
}
/** Take a booking off a planned trip and return it to CONFIRMED; the other bookings are not changed. */
async function detach(tripId, bookingId, actor) {
  await run("UPDATE shared_trip_bookings SET status = 'removed', updated_at = :n WHERE trip_id = :t AND booking_id = :b AND status = 'active'", { n: now(), t: tripId, b: bookingId });
  await run("UPDATE shared_trip_stops SET status = 'cancelled', updated_at = :n WHERE trip_id = :t AND booking_id = :b", { n: now(), t: tripId, b: bookingId });
  await run("UPDATE booking_offers SET booking_status = 'CONFIRMED', vehicle_id = NULL, driver_id = NULL, updated_at = :n WHERE booking_id = :b AND booking_status = 'DRIVER_ASSIGNED'", { n: now(), b: bookingId });
  const sh = await one('SELECT id FROM shipments WHERE booking_id = :b AND deleted_at IS NULL ORDER BY id DESC', { b: bookingId });
  if (sh) {
    await run("UPDATE dispatch_assignments SET active = :f, released_at = :n, release_reason = 'Removed from shared trip' WHERE active = :y AND job_id IN (SELECT id FROM dispatch_jobs WHERE shipment_id = :s)", { f: false, y: true, n: now(), s: sh.id });
    await run("UPDATE dispatch_jobs SET status = 'Cancelled', updated_at = :n WHERE shipment_id = :s AND status NOT IN ('Cancelled','Completed')", { n: now(), s: sh.id });
    await run("UPDATE dispatches SET status = 'Cancelled', updated_at = :n WHERE shipment_id = :s", { n: now(), s: sh.id });
    await run('UPDATE shipments SET vehicle_id = NULL, driver_id = NULL, updated_at = :n WHERE id = :s', { n: now(), s: sh.id });
  }
  await log(tripId, bookingId, 'Booking removed from the trip', actor);
  await SA().healDriverStatuses();
}
async function createTrip(transporterId, b) {
  b = b || {}; const errors = {};
  for (const f of ['vehicle_id', 'driver_id', 'booking_id']) if (!/^\d+$/.test(String(b[f] || ''))) errors[f] = 'Required.';
  if (Object.keys(errors).length) throw fail(422, 'VALIDATION', 'vehicle_id, driver_id and booking_id are required.', errors);
  const { L } = await assertAddable(transporterId, b.booking_id);
  const v = await vehicleRow(b.vehicle_id); if (!v || String(v.transporter_id) !== String(transporterId)) throw fail(422, 'VEHICLE_INVALID', 'That vehicle is not one of yours.', { vehicle_id: 'Invalid.' });
  if (v.verification_status !== 'Verified' || (v.status && !['Available', 'Active'].includes(v.status))) throw fail(409, 'VEHICLE_NOT_FREE', 'The vehicle must be verified and free.', { vehicle_id: 'Not available.' });
  const space = spaceOf(v); if (!space.max_weight_kg || !space.max_volume_m3) throw fail(422, 'VEHICLE_SPACE_MISSING', 'Set the maximum weight and volume of this vehicle first (PUT /partner/shared/vehicles/{id}/space).');
  const d = await one('SELECT id, status, verification_status, transporter_id FROM drivers WHERE id = :i AND deleted_at IS NULL', { i: b.driver_id });
  if (!d || String(d.transporter_id) !== String(transporterId)) throw fail(422, 'DRIVER_INVALID', 'That driver is not one of yours.', { driver_id: 'Invalid.' });
  if (d.verification_status !== 'Verified' || (d.status && !['Available', 'Active'].includes(d.status))) throw fail(409, 'DRIVER_NOT_FREE', 'The driver must be verified and free.', { driver_id: 'Not available.' });
  const flex = Number(L.date_flex_days || 0); const date = b.trip_date ? dayOf(b.trip_date) : dayOf(L.pickup_date);
  if (!date || daysApart(date, L.pickup_date) > flex) throw fail(422, 'DATE_MISMATCH', 'trip_date must be within the booking pickup date and its flexible days.', { trip_date: 'Invalid.' });
  const t0 = now();
  await run('INSERT INTO shared_trips (transporter_id, vehicle_id, driver_id, trip_date, status, created_at, updated_at) VALUES (:t,:v,:d,:dt,:s,:n,:n)', { t: transporterId, v: v.id, d: d.id, dt: date, s: 'planned', n: t0 });
  const trip = await one('SELECT * FROM shared_trips WHERE transporter_id = :t ORDER BY id DESC', { t: transporterId });
  try { await attach(trip, transporterId, Number(b.booking_id)); } catch (e) { await run("UPDATE shared_trips SET status = 'cancelled', updated_at = :n WHERE id = :i", { n: now(), i: trip.id }); throw e; }
  return partnerView(transporterId, trip.id);
}
async function addBooking(transporterId, tripId, bookingId) {
  if (!/^\d+$/.test(String(bookingId || ''))) throw fail(422, 'VALIDATION', 'booking_id is required.', { booking_id: 'Required.' });
  const trip = await own(transporterId, tripId); await attach(trip, transporterId, Number(bookingId)); return partnerView(transporterId, trip.id);
}
async function removeBooking(transporterId, tripId, bookingId) {
  const trip = await own(transporterId, tripId);
  if (trip.status !== 'planned') throw fail(409, 'TRIP_STARTED', 'No booking can be removed after the first pickup has started.');
  if (!(await membersOf(trip.id)).some((m) => String(m.booking_id) === String(bookingId))) throw fail(404, 'NOT_FOUND', 'That booking is not on this trip.');
  await detach(trip.id, Number(bookingId), 'Transporter app'); await sync(trip.id); return partnerView(transporterId, trip.id);
}
async function reorder(transporterId, tripId, ids) {
  const trip = await own(transporterId, tripId);
  if (trip.status !== 'planned') throw fail(409, 'TRIP_STARTED', 'The stop order cannot change after the trip has started.');
  const stops = await stopsOf(trip.id); const order = (Array.isArray(ids) ? ids : []).map((id) => stops.find((s) => String(s.id) === String(id)));
  if (order.length !== stops.length || order.some((s) => !s) || new Set(order).size !== stops.length) throw fail(422, 'VALIDATION', 'stop_ids must list every stop of the trip exactly once.', { stop_ids: 'Invalid.' });
  for (const s of order) if (s.type === 'drop' && order.findIndex((x) => x.type === 'pickup' && x.booking_id === s.booking_id) > order.indexOf(s)) throw fail(422, 'DROP_BEFORE_PICKUP', 'A drop cannot come before its own pickup.');
  const loads = await loadsOf((await membersOf(trip.id)).map((m) => m.booking_id));
  if (!fits(peak(order, loads), spaceOf(await vehicleRow(trip.vehicle_id)))) throw fail(409, 'NO_SPACE', 'In this order the truck would be over its maximum weight or volume.');
  await saveOrder(order); await log(trip.id, null, 'Stop order changed', 'Transporter app'); return partnerView(transporterId, trip.id);
}
const stopView = (s, members, pts) => {
  const m = members.find((x) => String(x.booking_id) === String(s.booking_id)); const p = pts[s.booking_id][s.type];
  return { stop_id: Number(s.id), seq: s.seq, type: s.type, booking_id: Number(s.booking_id), address: p.address, city: p.city, position: { lat: Number(s.latitude), lng: Number(s.longitude) }, package_count: m ? m.packages : null, status: s.status, arrived_at: s.arrived_at, done_at: s.done_at };
};
/** Trip, stops and space. Never contains a customer price or a receiver code. */
async function tripData(trip) {
  const members = await membersOf(trip.id); const stops = await stopsOf(trip.id); const pts = {}; const loads = {};
  for (const m of members) { pts[m.booking_id] = await pointsOf(m.booking_id); loads[m.booking_id] = await load(m.booking_id); }
  const v = await vehicleRow(trip.vehicle_id) || {}; const d = await one('SELECT name, phone FROM drivers WHERE id = :i', { i: trip.driver_id }) || {};
  const space = spaceOf(v); const used = peak(stops.filter((s) => loads[s.booking_id]), loads);
  return {
    trip_id: Number(trip.id), status: trip.status, trip_date: dayOf(trip.trip_date), vehicle: { id: Number(trip.vehicle_id), plate: v.plate || null }, driver: { id: Number(trip.driver_id), name: d.name || null, phone: d.phone || null },
    space: { ...space, peak_weight_kg: used.weight_kg, peak_volume_m3: used.volume_m3, bookings: members.length, max_bookings: MAX_BOOKINGS },
    bookings: members.map((m) => ({ booking_id: Number(m.booking_id), booking_number: loads[m.booking_id].number, weight_kg: Number(m.weight_kg), volume_m3: Number(m.volume_m3), packages: m.packages, cargo_description: loads[m.booking_id].cargo })),
    stops: stops.filter((s) => pts[s.booking_id]).map((s) => stopView(s, members, pts)), pts,
  };
}
async function partnerView(transporterId, tripId) {
  const trip = await own(transporterId, tripId); const { pts, ...x } = await tripData(trip);
  for (const b of x.bookings) { const o = await one('SELECT transporter_payout, currency FROM booking_offers WHERE booking_id = :b', { b: b.booking_id }); b.my_payout = o ? Number(o.transporter_payout) : null; b.currency = o ? o.currency : null; }
  return x;
}
async function partnerTrips(transporterId) {
  const out = []; for (const t of await q('SELECT id FROM shared_trips WHERE transporter_id = :t ORDER BY id DESC LIMIT 50', { t: transporterId })) out.push(await partnerView(transporterId, t.id)); return out;
}
/** Confirmed and paid shared bookings waiting for a trip, each with the trips it can join. */
async function partnerWaiting(transporterId) {
  const rows = await q("SELECT b.id FROM bookings b JOIN booking_offers o ON o.booking_id = b.id WHERE o.transporter_id = :t AND b.sharing_mode = 'shared' AND o.booking_status = 'CONFIRMED' AND o.payment_status = 'FULLY_PAID' AND b.deleted_at IS NULL", { t: transporterId });
  const out = [];
  for (const r of rows) {
    if (await activeTripOf(r.id)) continue;
    const L = await load(r.id); const pts = await pointsOf(r.id); const trips = [];
    for (const t of await q("SELECT * FROM shared_trips WHERE transporter_id = :t AND status = 'planned'", { t: transporterId })) if (daysApart(t.trip_date, L.pickup_date) <= Number(L.date_flex_days || 0) && await hasRoomOn(t, L, pts)) trips.push(Number(t.id));
    out.push({ booking_id: Number(r.id), booking_number: L.number, pickup_city: L.origin, destination_city: L.destination, pickup_date: dayOf(L.pickup_date), date_flex_days: Number(L.date_flex_days || 0), weight_kg: L.kg, volume_m3: L.m3, packages: L.packs, can_join_trip_ids: trips });
  }
  return out;
}
async function partnerVehicles(transporterId) {
  return (await q('SELECT * FROM vehicles WHERE transporter_id = :t AND deleted_at IS NULL ORDER BY id', { t: transporterId })).map((v) => ({ vehicle_id: Number(v.id), plate: v.plate, status: v.status, ...spaceOf(v) }));
}
async function setSpace(transporterId, vehicleId, b) {
  const v = /^\d+$/.test(String(vehicleId)) ? await vehicleRow(vehicleId) : null; if (!v || String(v.transporter_id) !== String(transporterId)) throw fail(404, 'NOT_FOUND', 'Vehicle not found.');
  const w = Number(b && b.max_weight_kg); const m = Number(b && b.max_volume_m3);
  if (!(w > 0 && w <= 100000) || !(m > 0 && m <= 500)) throw fail(422, 'VALIDATION', 'Enter max_weight_kg and max_volume_m3 as positive numbers.', { max_weight_kg: 'Required.', max_volume_m3: 'Required.' });
  if (await one("SELECT id FROM shared_trips WHERE vehicle_id = :v AND status IN ('planned','in_progress')", { v: v.id })) throw fail(409, 'VEHICLE_ON_TRIP', 'This vehicle is on a shared trip; its space cannot change now.');
  await run('UPDATE vehicles SET max_load_kg = :w, max_volume_m3 = :m, updated_at = :n WHERE id = :i', { w, m, n: now(), i: v.id });
  return { vehicle_id: Number(v.id), max_weight_kg: w, max_volume_m3: m };
}

// ── driver side
async function driverView(driverId, tripId) {
  let trip = /^\d+$/.test(String(tripId)) ? await one('SELECT * FROM shared_trips WHERE id = :i AND driver_id = :d', { i: tripId, d: driverId }) : null; if (!trip) throw fail(404, 'NOT_FOUND', 'Shared trip not found.');
  trip = await sync(trip.id); const x = await tripData(trip); const next = x.stops.find((s) => s.status !== 'done');
  const stops = x.stops.map((s) => { const p = x.pts[s.booking_id][s.type]; const b = x.bookings.find((y) => y.booking_id === s.booking_id) || {}; return { ...s, booking_number: b.booking_number || null, cargo_description: b.cargo_description || null, contact_name: p.contact_name, contact_phone: p.contact_phone, next: !!next && next.stop_id === s.stop_id }; });
  return { trip_id: x.trip_id, status: x.status, trip_date: x.trip_date, vehicle: { plate: x.vehicle.plate }, stops };
}
async function driverTrips(driverId) {
  // open trips first, then the ones finished in the last 7 days (newest first)
  const rows = await q("SELECT id FROM shared_trips WHERE driver_id = :d AND (status IN ('planned','in_progress') OR (status = 'completed' AND completed_at >= :since)) ORDER BY CASE WHEN status = 'completed' THEN 1 ELSE 0 END, CASE WHEN status = 'completed' THEN NULL ELSE trip_date END, completed_at DESC, id", { d: driverId, since: new Date(Date.now() - 7 * 86400000) });
  const out = []; for (const t of rows) { const v = await driverView(driverId, t.id); if (v.status !== 'cancelled') out.push(v); }
  return out.sort((a, b) => (a.status === 'completed') - (b.status === 'completed'));
}
/** The stop, checked: this driver's, its trip still open, and the next one in the list. */
async function driverStop(driverId, stopId) {
  const s = /^\d+$/.test(String(stopId)) ? await one('SELECT s.* FROM shared_trip_stops s JOIN shared_trips t ON t.id = s.trip_id WHERE s.id = :i AND t.driver_id = :d', { i: stopId, d: driverId }) : null;
  if (!s) throw fail(404, 'NOT_FOUND', 'Stop not found.');
  await sync(s.trip_id); const stops = await stopsOf(s.trip_id); const cur = stops.find((x) => String(x.id) === String(s.id));
  if (!cur) throw fail(409, 'STOP_CANCELLED', 'This stop was cancelled.');
  if (cur.status !== 'done') { const next = stops.find((x) => x.status !== 'done'); if (next && String(next.id) !== String(cur.id)) throw fail(409, 'NOT_NEXT_STOP', `Finish stop ${next.seq} first.`); }
  const sh = await one('SELECT id FROM shipments WHERE booking_id = :b AND deleted_at IS NULL ORDER BY id DESC', { b: cur.booking_id });
  const assignment = sh ? await require('../models').Dispatch.findOne({ where: { shipment_id: sh.id, driver_id: driverId } }) : null;
  if (!assignment) throw fail(409, 'NO_ASSIGNMENT', 'This booking has no driver assignment. Contact ASHIA.');
  return { stop: cur, assignment };
}
/** First arrival closes the trip for adding and removing bookings. */
async function markArrived(stop) {
  await run("UPDATE shared_trip_stops SET status = 'arrived', arrived_at = :n, updated_at = :n WHERE id = :i", { n: now(), i: stop.id });
  await run("UPDATE shared_trips SET status = 'in_progress', started_at = COALESCE(started_at, :n), updated_at = :n WHERE id = :i AND status = 'planned'", { n: now(), i: stop.trip_id });
  await log(stop.trip_id, stop.booking_id, `Arrived at ${stop.type}`, 'Driver app');
}
/** Count and receiver code. The code belongs to the customer; five wrong tries lock the stop for 10 minutes. */
async function checkProof(stop, b) {
  if (stop.status !== 'arrived') throw fail(409, 'ARRIVE_FIRST', 'Record your arrival at this stop first.');
  if (stop.locked_until && new Date(stop.locked_until) > now()) throw fail(429, 'CODE_LOCKED', 'Too many wrong codes. Try again in a few minutes.');
  const m = await one("SELECT * FROM shared_trip_bookings WHERE trip_id = :t AND booking_id = :b AND status = 'active'", { t: stop.trip_id, b: stop.booking_id });
  const count = Number(b.count); const note = String(b.count_note || '').trim().slice(0, 255);
  if (!Number.isInteger(count) || count < 0) throw fail(422, 'VALIDATION', 'count must be a whole number.', { count: 'Required.' });
  if (count !== Number(m.packages) && !note) throw fail(422, 'COUNT_MISMATCH', `Expected ${m.packages} package(s). Send count_note to explain the difference.`, { count_note: 'Required when the count differs.' });
  if (String(b.receiver_code || '').trim() !== (stop.type === 'pickup' ? m.pickup_code : m.delivery_code)) {
    const tries = Number(stop.code_attempts) + 1; const lock = tries >= MAX_CODE_TRIES;
    await run('UPDATE shared_trip_stops SET code_attempts = :a, locked_until = :l WHERE id = :i', { a: lock ? 0 : tries, l: lock ? new Date(Date.now() + 600000) : null, i: stop.id });
    throw fail(422, 'WRONG_CODE', 'The receiver code is not correct.', { receiver_code: 'Wrong code.' });
  }
  return { count, note: note || null };
}
async function markDone(stop, proof, photoPath) {
  await run("UPDATE shared_trip_stops SET status = 'done', counted = :c, count_note = :no, photo_path = :p, done_at = :n, updated_at = :n WHERE id = :i", { c: proof.count, no: proof.note, p: photoPath, n: now(), i: stop.id });
  await log(stop.trip_id, stop.booking_id, `${stop.type === 'pickup' ? 'Loaded' : 'Delivered'} (${proof.count} packages${proof.note ? `, ${proof.note}` : ''})`, 'Driver app');
  await sync(stop.trip_id);
}

// ── customer side: only this booking. No other booking, name, address, price or stop is returned.
async function customerView(bookingId, photoLink) {
  const L = await load(bookingId); if (!L.shared) return { load_type: 'full' };
  const base = { load_type: 'shared', booking_id: Number(bookingId), weight_kg: L.kg, volume_m3: L.m3, packages: L.packs, date_flex_days: Number(L.date_flex_days || 0) };
  const m = await one("SELECT * FROM shared_trip_bookings WHERE booking_id = :b AND status = 'active' ORDER BY id DESC", { b: bookingId });
  if (!m) return { ...base, on_trip: false };
  const trip = await sync(m.trip_id); const all = await stopsOf(trip.id); const pts = await pointsOf(bookingId);
  const last = [...all].reverse().find((s) => s.status === 'done');
  const eta = (stop) => {   // estimate from the trip's last finished stop, along the remaining stops, at 40 km/h plus 15 minutes per stop
    if (!last || stop.status !== 'pending') return null;
    let at = { lat: last.latitude, lng: last.longitude }; let minutes = 0;
    for (const s of all.filter((x) => x.status !== 'done')) { const p = { lat: s.latitude, lng: s.longitude }; minutes += (km(at, p) * 1.25 / 40) * 60; at = p; if (String(s.id) === String(stop.id)) break; minutes += 15; }
    return new Date(new Date(last.done_at).getTime() + minutes * 60000);
  };
  return { ...base, on_trip: true, trip_date: dayOf(trip.trip_date), pickup_code: m.pickup_code, delivery_code: m.delivery_code,
    stops: all.filter((s) => String(s.booking_id) === String(bookingId)).map((s) => ({ type: s.type, address: pts[s.type].address, status: s.status, package_count: m.packages, counted: s.counted, arrived_at: s.arrived_at, done_at: s.done_at, estimated_arrival_at: eta(s), photo: s.photo_path ? photoLink(s.photo_path) : null })) };
}

// ── admin (monitoring only)
async function adminList() {
  return q("SELECT t.id, t.status, t.trip_date, tr.name transporter, v.plate, d.name driver, (SELECT COUNT(*) FROM shared_trip_bookings m WHERE m.trip_id = t.id AND m.status = 'active') bookings FROM shared_trips t LEFT JOIN transporters tr ON tr.id = t.transporter_id LEFT JOIN vehicles v ON v.id = t.vehicle_id LEFT JOIN drivers d ON d.id = t.driver_id ORDER BY t.id DESC LIMIT 200");
}
async function adminDetail(tripId) {
  const trip = /^\d+$/.test(String(tripId)) ? await sync(tripId) : null; if (!trip) throw fail(404, 'NOT_FOUND', 'Shared trip not found.');
  const { pts, ...x } = await tripData(trip);
  return { ...x, timeline: await q('SELECT e.created_at, e.action, e.actor, b.number booking_number FROM shared_trip_events e LEFT JOIN bookings b ON b.id = e.booking_id WHERE e.trip_id = :t ORDER BY e.id', { t: trip.id }) };
}

module.exports = {
  MAX_BOOKINGS, CLOSE_KM, load, activeTripOf, alertMatches, hasRoom,
  createTrip, addBooking, removeBooking, reorder, partnerView, partnerTrips, partnerWaiting, partnerVehicles, setSpace,
  driverTrips, driverView, driverStop, markArrived, checkProof, markDone, customerView, adminList, adminDetail,
};
