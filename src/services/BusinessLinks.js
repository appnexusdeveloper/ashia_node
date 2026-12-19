'use strict';
/** Links business transport trips to the Shipments and Dispatch modules so they show up in both and stay in step. */
const X = require('./OrderEngine');
const { one, run, q, str } = X;

const SHIP = { Dispatched: 'Dispatched', 'In Transit': 'In Transit', Delivered: 'Delivered' };
const DISP = { Dispatched: 'Dispatched', 'In Transit': 'In Transit', Delivered: 'Completed' };
const nextNo = async () => `BTS-${String(10000 + Number((await one('SELECT COUNT(*) n FROM shipments')).n) + 1)}-${require('node:crypto').randomBytes(2).toString('hex').toUpperCase()}`;

/** Called inside the trip-creation transaction (t). */
async function link(order, tripId, vehicleId, driverId, t) {
  const now = new Date(); const v = await one('SELECT transporter_id FROM vehicles WHERE id=:i', { i: vehicleId });
  await run("INSERT INTO shipments (number, customer_id, service, origin, destination, eta, status, created_at, updated_at) VALUES (:n,:c,'Business transport',:o,:d,:e,'Pending Pickup',:t,:t)",
    { n: await nextNo(), c: order.customer_id, o: str(order.pickup).slice(0, 80), d: str(order.dropoff).slice(0, 80), e: order.scheduled_date ? String(order.scheduled_date).slice(0, 10) : null, t: now }, t);
  const sh = await one('SELECT id, number FROM shipments WHERE customer_id=:c ORDER BY id DESC LIMIT 1', { c: order.customer_id }, t);
  await run("INSERT INTO dispatches (shipment_id, vehicle_id, driver_id, transporter_id, status, dispatched_at, created_at, updated_at) VALUES (:s,:v,:d,:tr,'Assigned',:t,:t,:t)", { s: sh.id, v: vehicleId, d: driverId, tr: (v && v.transporter_id) || null, t: now }, t);
  const dp = await one('SELECT id FROM dispatches WHERE shipment_id=:s ORDER BY id DESC LIMIT 1', { s: sh.id }, t);
  await run('UPDATE transport_trips SET shipment_id=:s, dispatch_id=:d WHERE id=:i', { s: sh.id, d: dp.id, i: tripId }, t);
  return sh;
}
/** Mirror a trip status change onto its shipment and dispatch. */
async function sync(trip, to, t) {
  if (!trip.shipment_id || !SHIP[to]) return;
  const now = new Date();
  await run('UPDATE shipments SET status=:s, dispatched_at=COALESCE(dispatched_at,:n), delivered_at=COALESCE(:da,delivered_at), updated_at=:n WHERE id=:i', { s: SHIP[to], n: now, da: SHIP[to] === 'Delivered' ? now : null, i: trip.shipment_id }, t);
  await run('UPDATE dispatches SET status=:s, completed_at=COALESCE(:ca,completed_at), updated_at=:n WHERE id=:i', { s: DISP[to], n: now, ca: DISP[to] === 'Completed' ? now : null, i: trip.dispatch_id }, t);
}
async function forOrder(orderId) { return q('SELECT t.id trip_id, s.id shipment_id, s.number shipment_no, s.status shipment_status, d.id dispatch_id, d.status dispatch_status FROM transport_trips t LEFT JOIN shipments s ON s.id=t.shipment_id LEFT JOIN dispatches d ON d.id=t.dispatch_id WHERE t.order_id=:o ORDER BY t.id', { o: orderId }); }
module.exports = { link, sync, forOrder };
