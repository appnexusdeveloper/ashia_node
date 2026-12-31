'use strict';
/** Shared truck loading endpoints for the Transporter, Driver and Customer apps. Logic lives in services/SharedTrips. */
const { ApiError } = require('../utils/apiResponse');
const ST = require('../services/SharedTrips');

const api = (e) => (e instanceof ApiError || !e.status ? e : new ApiError(e.status, e.message, e.errors || {}, e.code));
const reply = (res, data, message, status) => res.status(status || 200).json({ success: true, message: message || 'OK', data });
const safe = (fn) => async (req, res, next) => { try { await fn(req, res, next); } catch (e) { throw api(e); } };

function partner(sec, tid) {
  const h = (fn, msg, status) => safe(async (req, res) => reply(res, await fn(req, await tid(req), req.body || {}), msg, status));
  sec('get', '/partner/shared/bookings', h((q, t) => ST.partnerWaiting(t)));
  sec('get', '/partner/shared/vehicles', h((q, t) => ST.partnerVehicles(t)));
  sec('put', '/partner/shared/vehicles/:id/space', h((q, t, b) => ST.setSpace(t, q.params.id, b), 'Vehicle space saved.'));
  sec('get', '/partner/shared/trips', h((q, t) => ST.partnerTrips(t)));
  sec('post', '/partner/shared/trips', h((q, t, b) => ST.createTrip(t, b), 'Shared trip created.', 201));
  sec('get', '/partner/shared/trips/:id', h((q, t) => ST.partnerView(t, q.params.id)));
  sec('post', '/partner/shared/trips/:id/bookings', h((q, t, b) => ST.addBooking(t, q.params.id, b.booking_id), 'Booking added to the trip.', 201));
  sec('delete', '/partner/shared/trips/:id/bookings/:bookingId', h((q, t) => ST.removeBooking(t, q.params.id, q.params.bookingId), 'Booking removed from the trip.'));
  sec('put', '/partner/shared/trips/:id/stops/order', h((q, t, b) => ST.reorder(t, q.params.id, b.stop_ids), 'Stop order saved.'));
}

function driver(sec, H) {
  const me = async (req) => { await H.driverOf(req); return req.driver.id; };
  sec('get', '/shared-trips', safe(async (req, res) => reply(res, await ST.driverTrips(await me(req)))));
  sec('get', '/shared-trips/:id', safe(async (req, res) => reply(res, await ST.driverView(await me(req), req.params.id))));

  sec('post', '/shared-stops/:id/arrive', safe(async (req, res) => {
    const id = await me(req); const { stop, assignment } = await ST.driverStop(id, req.params.id);
    if (stop.status !== 'pending') return reply(res, await ST.driverView(id, stop.trip_id), 'Already recorded.');
    const release = await H.releaseOf(assignment);
    if (release.job_status && !release.released) throw new ApiError(422, 'This trip has not been released for dispatch yet.', { release_status: release.release_status }, 'TRIP_NOT_RELEASED');
    const at = stop.type === 'pickup' ? 'at_pickup' : 'at_delivery';
    await H.add(req, 'state', { note: 'shared trip' }, { a: assignment, status: at });
    if (stop.type === 'drop') await H.add(req, 'delivery_arrival', { lat: (req.body || {}).lat, lng: (req.body || {}).lng }, { a: assignment, status: 'submitted' });
    await require('../services/TripControl').noteDriver(assignment, at);
    await H.bookingNote(assignment, stop.type === 'pickup' ? 'Arrived at pickup' : 'Arrived at delivery', req.driver.name ? `Driver: ${req.driver.name}` : null);
    if (req.driver.status !== 'On Trip') await req.driver.update({ status: 'On Trip' });
    await ST.markArrived(stop);
    return reply(res, await ST.driverView(id, stop.trip_id), 'Arrival recorded.');
  }));

  // multipart: count, receiver_code, photo, count_note?, receiver_name?, lat?, lng?
  sec('post', '/shared-stops/:id/complete', safe(async (req, res) => {
    const id = await me(req); const b = req.body || {}; const { stop, assignment } = await ST.driverStop(id, req.params.id);
    if (stop.status === 'done') return reply(res, await ST.driverView(id, stop.trip_id), 'Already recorded.');
    const proof = await ST.checkProof(stop, b);
    const SA = require('../services/SmartAlert'); const bookingId = Number(stop.booking_id);
    if (stop.type === 'drop') {
      const FG = require('../services/FleetGeo'); const ck = await FG.deliveryCheck(bookingId, (await SA.settings()).arrival_radius_km);
      if (ck.checked && !ck.ok) throw new ApiError(409, FG.deliveryMessage(ck), { distance_m: ck.distance_m ?? null, radius_m: ck.radius_m }, 'NOT_AT_DELIVERY');
    }
    const [photo] = H.files(req, { allowed: ['png', 'jpg', 'webp'], field: 'photo' });
    const geo = { latitude: b.lat, longitude: b.lng };
    const offer = async () => (await require('../models').sequelize.query('SELECT booking_status FROM booking_offers WHERE booking_id = :b', { replacements: { b: bookingId }, type: 'SELECT' }))[0].booking_status;
    if (stop.type === 'pickup') {
      await H.add(req, 'loading_photo', { files: [photo], count: proof.count, count_note: proof.note }, { a: assignment, status: 'submitted' });
      if (await offer() === 'DRIVER_ASSIGNED') await SA.driverMilestone(id, bookingId, { ...geo, status: 'PICKED_UP' });
      if (await offer() === 'PICKED_UP') await SA.driverMilestone(id, bookingId, { ...geo, status: 'IN_TRANSIT' });
    } else {
      await H.add(req, 'pod', { files: [photo], delivered_quantity: proof.count, notes: proof.note, receiver_name: b.receiver_name || null, code_verified: true, submitted_at: new Date().toISOString() }, { a: assignment, status: 'submitted' });
      if (await offer() === 'PICKED_UP') await SA.driverMilestone(id, bookingId, { ...geo, status: 'IN_TRANSIT' });
      if (await offer() === 'IN_TRANSIT') await SA.driverMilestone(id, bookingId, { ...geo, status: 'DELIVERED' });
      await H.add(req, 'state', { note: 'shared trip' }, { a: assignment, status: 'delivered' });
      const { Shipment } = require('../models'); const sh = await Shipment.findByPk(assignment.shipment_id);
      if (sh) await sh.update({ delivered_at: sh.delivered_at || new Date(), status: 'Delivered', ...(b.receiver_name ? { receiver_name: String(b.receiver_name).slice(0, 120) } : {}) });
      await H.bookingNote(assignment, 'POD submitted', `Shared trip delivery: ${proof.count} package(s), receiver code verified.`);
      await require('../services/AutoFlow').completeAfterPod(bookingId);
    }
    await ST.markDone(stop, proof, photo.path);
    return reply(res, await ST.driverView(id, stop.trip_id), stop.type === 'pickup' ? 'Loaded.' : 'Delivered.');
  }));
}

function customer(v1, authApi, wrap, own) {
  v1.get('/customer/bookings/:id/shared', authApi, wrap(safe(async (req, res) => {
    const b = await own(req, req.params.id);
    const H = require('../controllers/Api/DriverAppController');
    return reply(res, await ST.customerView(b.id, (p) => H.link(req, p)));
  })));
}

module.exports = { partner, driver, customer };
