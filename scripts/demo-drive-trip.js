'use strict';
/**
 * DEMO / QA ONLY: drives a trip's truck along its planned route so the admin "Live Shipment Tracking Map" (and the customer app map) shows it moving.
 * It records driver positions through ShipmentOps.simulatePosition (flagged "simulated": true), exactly like the driver app would.
 *
 *   node scripts/demo-drive-trip.js <shipment id | booking id> [--steps 60] [--every 5] [--speed 55] [--dry]
 *
 *   --steps  number of points along the route (default 60)        --every  seconds between positions (default 5)
 *   --speed  km/h reported (default 55)                           --dry    only print the plan, write nothing
 *
 * Refuses to run when NODE_ENV=production (unless ALLOW_SIMULATED_POSITIONS=1). Stop with Ctrl+C; the truck stays where it stopped.
 * Positions older than the "live" window show as stale, so keep the script running while you present.
 */
require('dotenv').config();
const { sequelize } = require('../src/models');
const q = (s, r = {}) => sequelize.query(s, { replacements: r, type: 'SELECT' });

function decode(str) {   // Google encoded polyline -> [[lat, lng], ...]
  const out = []; let i = 0, lat = 0, lng = 0;
  while (i < str.length) {
    for (const axis of [0, 1]) { let b, shift = 0, res = 0; do { b = str.charCodeAt(i++) - 63; res |= (b & 31) << shift; shift += 5; } while (b >= 32); const d = res & 1 ? ~(res >> 1) : res >> 1; if (axis === 0) lat += d; else lng += d; }
    out.push([lat / 1e5, lng / 1e5]);
  }
  return out;
}
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? Number(process.argv[i + 1]) : d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const id = Number(process.argv[2]); if (!(id > 0)) throw new Error('Usage: node scripts/demo-drive-trip.js <shipment id | booking id> [--steps 60] [--every 5] [--speed 55] [--dry]');
  if (process.env.NODE_ENV === 'production' && process.env.ALLOW_SIMULATED_POSITIONS !== '1') throw new Error('Refusing to simulate positions in production.');
  const dry = process.argv.includes('--dry'), steps = Math.max(5, arg('steps', 60)), every = Math.max(1, arg('every', 5)), speed = arg('speed', 55);
  // the argument is a shipment id; if there is none with that id, treat it as a booking id
  let [sh] = await q('SELECT id, number, booking_id, status FROM shipments WHERE id = :i AND deleted_at IS NULL', { i: id });
  if (!sh) [sh] = await q('SELECT id, number, booking_id, status FROM shipments WHERE booking_id = :i AND deleted_at IS NULL ORDER BY id DESC LIMIT 1', { i: id });
  if (!sh) throw new Error(`No shipment (or booking with a shipment) found for id ${id}.`);
  const FleetGeo = require('../src/services/FleetGeo');
  const pos = (await FleetGeo.allPositions()).find((p) => Number(p.booking_id) === Number(sh.booking_id));
  if (!pos || !pos.route || !pos.route.polyline) throw new Error('This trip has no planned route yet (needs a pickup and delivery point and a first driver position).');
  const pts = decode(pos.route.polyline); if (pts.length < 2) throw new Error('The planned route is empty.');
  const pick = Array.from({ length: steps }, (_, k) => pts[Math.round((k * (pts.length - 1)) / (steps - 1))]);
  console.log(`Shipment ${sh.number} (booking ${sh.booking_id}, ${sh.status}): ${pts.length} route points -> ${steps} positions, one every ${every}s (~${Math.round((steps * every) / 60)} min), ${pos.route.distance_km} km route.`);
  if (dry) { console.log('Dry run: nothing written. First/last point:', pick[0], pick[pick.length - 1]); return; }
  const [admin] = await q("SELECT id, name, role FROM users WHERE role = 'super_admin' ORDER BY id LIMIT 1");
  const ctx = { user: admin || { id: null, name: 'Demo', role: 'super_admin' }, system: true };
  const Ship = require('../src/services/ShipmentOps');
  for (let k = 0; k < pick.length; k++) {
    const [lat, lng] = pick[k]; const last = k === pick.length - 1;
    await Ship.simulatePosition(sh.id, { latitude: lat, longitude: lng, speed: last ? 0 : speed, accuracy: 8 }, ctx);
    console.log(`[${k + 1}/${pick.length}] ${lat.toFixed(5)}, ${lng.toFixed(5)}`);
    if (!last) await sleep(every * 1000);
  }
  console.log('Arrived at the end of the route.');
}
main().then(() => process.exit(0)).catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
