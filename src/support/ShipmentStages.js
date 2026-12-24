'use strict';
/**
 * ONE definition of shipment stages for every customer endpoint and the admin Executive Overview.
 * Sequence: Created -> Confirmed -> Pending Pickup -> Picked Up -> Dispatched -> In Transit -> (Arrived at Hub -> Out for Delivery ->) Delivered.
 * "Dispatched" = cargo has been collected AND the vehicle has departed (Dispatch.js confirms departure only after stepping through Picked Up). It is in transit, never an upcoming pickup.
 */
const PRE_PICKUP = ['Draft', 'Created', 'Confirmed', 'Pending', 'Pending Pickup'];   // cargo not collected yet
const IN_TRANSIT = ['Dispatched', 'In Transit', 'Arrived at Hub', 'Out for Delivery', 'Delivery Attempted'];   // moving (Delayed is reported on its own)
const DONE = ['Delivered', 'Completed', 'Closed'];
const KEYS = { Draft: 'created', Created: 'created', Confirmed: 'confirmed', Pending: 'confirmed', 'Pending Pickup': 'assigned', 'Picked Up': 'picked_up', Dispatched: 'dispatched', 'In Transit': 'in_transit', 'Arrived at Hub': 'at_hub', 'Out for Delivery': 'out_for_delivery', 'Delivery Attempted': 'delivery_attempted', Delayed: 'delayed', 'On Hold': 'on_hold', Delivered: 'delivered', Completed: 'delivered', Closed: 'delivered', Cancelled: 'cancelled', 'Vehicle & driver assigned': 'assigned', 'Trip started': 'trip_started', 'At pickup': 'at_pickup', Loading: 'loading', Loaded: 'loaded', 'In transit': 'in_transit', 'At delivery': 'at_delivery', Unloading: 'unloading', 'Trip completed': 'completed', 'POD pending': 'pod_pending', 'POD uploaded': 'pod_uploaded', 'POD approved': 'pod_approved' };
const key = (status) => KEYS[status] || String(status || '').toLowerCase().replace(/\s+/g, '_');
const sqlList = (l) => l.map((x) => `'${x}'`).join(',');
/** SQL condition for ?status=: in_transit | active | pre_pickup | delivered | cancelled | a raw status label. Returns {sql, bind}. */
function filter(v) {
  const k = String(v || '').toLowerCase().replace(/[\s-]+/g, '_');
  if (k === 'in_transit') return { sql: `status IN (${sqlList([...IN_TRANSIT, 'Delayed'])})` };
  if (k === 'active') return { sql: `status NOT IN ('Delivered','Completed','Closed','Cancelled')` };
  if (k === 'pre_pickup' || k === 'upcoming') return { sql: `status IN (${sqlList(PRE_PICKUP)})` };
  if (k === 'delivered') return { sql: `status IN (${sqlList(DONE)})` };
  const hit = Object.keys(KEYS).find((s) => key(s) === k && s !== 'Draft');
  return hit ? { sql: 'status=:s', bind: hit } : { sql: 'status=:s', bind: String(v) };
}
module.exports = { PRE_PICKUP, IN_TRANSIT, DONE, key, filter, sqlList };
