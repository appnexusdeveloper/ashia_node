'use strict';
/**
 * Demo data for the Transporter app's Fleet Map (transporter TRN-20009, N'Djamena).
 *   node scripts/seed-fleet-map-demo.js                  seed (safe to re-run; refreshes timestamps)
 *   node scripts/seed-fleet-map-demo.js --simulate [min] seed, then keep sending GPS pings (default 120 min) so "moving" and "idle" stay live
 * Positions older than 10 minutes show as offline, which is why the simulator exists.
 */
require('dotenv').config();
const { models, sequelize } = require('../src/models');
const q = (s, r = {}) => sequelize.query(s, { replacements: r, type: 'SELECT' });
const run = (s, r = {}) => sequelize.query(s, { replacements: r });
const ago = (min) => new Date(Date.now() - min * 60000);
const CODE = 'TRN-20009'; const SEED = 'seed:fleetmap';
const DEPOT = { name: "N'Djamena Central Depot", lat: 12.1170, lng: 15.0530, radius_m: 250 };   // Grand Marché area
const FLEET = {
  'QA-DISPATCH-9': { driver: 'DRV-QA-9', state: 'moving', lat: 12.1337, lng: 15.0340, speed: 46, heading: 38 },    // near the airport, heading NE
  'QA-DISPATCH-10': { driver: 'DRV-QA-10', state: 'idle', lat: 12.1049, lng: 15.0392, speed: 0, heading: 190 },   // parked, south-west
  'DL-01-QA-1001': { driver: 'DRV-30005', state: 'offline', lat: 12.1488, lng: 15.0306, speed: 0, heading: 90, age_min: 180 },   // last fix 3 h ago
};
const ROUTE = [[12.1337, 15.0340], [12.1500, 15.0480], [12.1745, 15.0550], [12.1650, 15.0720], [12.1450, 15.0690], [12.1337, 15.0340]];   // simulated loop (stays outside the depot)
const LOADS = [   // [number, cargo, origin, destination, pickup[lat,lng], delivery[lat,lng], weight, budget]
  ['LD-FM-001', 'Cotton bales 18 t', "N'Djamena", 'Moundou', [12.1348, 15.0557], [8.5667, 16.0833], 18, 1800000],
  ['LD-FM-002', 'Fuel drums 12 t', "N'Djamena", 'Abéché', [12.1174, 15.0520], [13.8292, 20.8324], 12, 2400000],
  ['LD-FM-003', 'Sugar 20 t', "N'Djamena", 'Sarh', [12.1051, 15.0610], [9.1429, 18.3923], 20, 2100000],
];

async function main() {
  const [t] = await q('SELECT id FROM transporters WHERE code = :c', { c: CODE }); if (!t) throw new Error(`${CODE} not found`);
  // 1. vehicles <-> drivers, latest GPS fix per vehicle
  await run("DELETE FROM driver_records WHERE kind = 'location' AND ref LIKE 'seed:fleetmap%'");
  const trip = {}; const rows = [];
  for (const [plate, f] of Object.entries(FLEET)) {
    const [v] = await q('SELECT id FROM vehicles WHERE plate = :p AND transporter_id = :t', { p: plate, t: t.id }); const [d] = await q('SELECT id FROM drivers WHERE code = :c AND transporter_id = :t', { c: f.driver, t: t.id });
    if (!v || !d) throw new Error(`missing vehicle ${plate} or driver ${f.driver}`);
    await run('UPDATE drivers SET vehicle_id = :v WHERE id = :d', { v: v.id, d: d.id }); f.vid = v.id; f.did = d.id;
    const at = ago(f.age_min || 0.3);
    rows.push({ driver_id: d.id, kind: 'location', status: 'ping', ref: `${SEED}:${plate}`, data: { lat: f.lat, lng: f.lng, speed: f.speed, heading: f.heading, accuracy: 8, recorded_at: at.toISOString() }, created_at: at, updated_at: at });
  }
  await models.DriverRecord.bulkCreate(rows, { hooks: false });
  await run("DELETE FROM partner_records WHERE transporter_id = :t AND kind = 'notification' AND CAST(data AS TEXT) LIKE '%seed:fleetmap%'", { t: t.id });
  // 2. depot + enter/leave events (+ in-app notices; no push)
  await run("DELETE FROM geofence_events WHERE transporter_id = :t AND depot_id IN (SELECT id FROM partner_depots WHERE transporter_id = :t AND name = :n)", { t: t.id, n: DEPOT.name });
  await run('DELETE FROM partner_depots WHERE transporter_id = :t AND name = :n', { t: t.id, n: DEPOT.name });
  await run('INSERT INTO partner_depots (transporter_id, name, lat, lng, radius_m, created_at, updated_at) VALUES (:t,:n,:la,:ln,:r,:a,:a)', { t: t.id, n: DEPOT.name, la: DEPOT.lat, ln: DEPOT.lng, r: DEPOT.radius_m, a: new Date() });
  const [dep] = await q('SELECT id FROM partner_depots WHERE transporter_id = :t AND name = :n ORDER BY id DESC LIMIT 1', { t: t.id, n: DEPOT.name });
  const ev = [['QA-DISPATCH-9', 'enter', 45, 12.1172, 15.0528], ['QA-DISPATCH-9', 'exit', 28, 12.1196, 15.0561], ['DL-01-QA-1001', 'enter', 400, 12.1168, 15.0533], ['DL-01-QA-1001', 'exit', 380, 12.1191, 15.0556]];
  for (const [plate, e, min, la, ln] of ev) {
    const f = FLEET[plate]; const at = ago(min);
    await run('INSERT INTO geofence_events (transporter_id, vehicle_id, driver_id, depot_id, event, lat, lng, occurred_at, created_at, updated_at) VALUES (:t,:v,:d,:dp,:e,:la,:ln,:at,:at,:at)', { t: t.id, v: f.vid, d: f.did, dp: dep.id, e, la, ln, at });
    await models.PartnerRecord.create({ transporter_id: t.id, kind: 'notification', status: 'read', data: { type: 'geofence', title: `Vehicle ${e === 'enter' ? 'arrived at' : 'left'} ${DEPOT.name}`, body: `${plate} ${e === 'enter' ? 'entered' : 'left'} ${DEPOT.name}.`, event: e, vehicle_id: String(f.vid), depot_id: String(dep.id), seed: SEED } });
  }
  // 3. real coordinates: the existing awarded job (Adoni -> Barkot) and demo open loads around N'Djamena
  await run("UPDATE marketplace_load_addresses SET lat = 15.6285, lng = 77.2742 WHERE load_id = 1 AND kind = 'pickup' AND lat IS NULL");
  await run("UPDATE marketplace_load_addresses SET lat = 30.8083, lng = 78.2049 WHERE load_id = 1 AND kind = 'delivery' AND lat IS NULL");
  const [cust] = await q('SELECT id FROM customers ORDER BY id LIMIT 1'); const now = new Date(); const closes = new Date(Date.now() + 5 * 864e5);
  for (const [number, cargo, origin, destination, p, d, w, budget] of LOADS) {
    let [l] = await q('SELECT id FROM marketplace_loads WHERE number = :n', { n: number });
    if (!l) { const c = await models.MarketplaceLoad.create({ number, customer_id: cust.id, cargo, origin, destination, weight_t: w, budget, closes_at: closes, status: 'Open', pickup_date: new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10), delivery_date: new Date(Date.now() + 4 * 864e5).toISOString().slice(0, 10) }); l = { id: c.id }; }
    else await run("UPDATE marketplace_loads SET status = 'Open', closes_at = :c WHERE id = :i", { c: closes, i: l.id });
    await run('DELETE FROM marketplace_load_addresses WHERE load_id = :l', { l: l.id }); await run('DELETE FROM marketplace_load_requirements WHERE load_id = :l', { l: l.id });
    await run('INSERT INTO marketplace_load_addresses (load_id, kind, city, country, address, lat, lng, created_at, updated_at) VALUES (:l,\'pickup\',:c1,\'TD\',:a1,:p1,:p2,:n,:n), (:l,\'delivery\',:c2,\'TD\',:a2,:d1,:d2,:n,:n)', { l: l.id, c1: origin, a1: `${origin} depot`, c2: destination, a2: `${destination} warehouse`, p1: p[0], p2: p[1], d1: d[0], d2: d[1], n: now });
    await run("INSERT INTO marketplace_load_requirements (load_id, ftl_ltl, pricing_type, currency, additional_charges, visibility, show_price, created_at, updated_at) VALUES (:l,'FTL','Negotiable','XAF',0,'Public',true,:n,:n)", { l: l.id, n: now });
  }
  // 4. one awarded, in-transit trip for QA-DISPATCH-9: N'Djamena -> Moundou
  const number = 'LD-FM-TRIP';
  let [tl] = await q('SELECT id, awarded_bid_id, shipment_id FROM marketplace_loads WHERE number = :n', { n: number }); let load;
  if (tl && !tl.awarded_bid_id) { await run('DELETE FROM marketplace_load_addresses WHERE load_id = :l', { l: tl.id }); await run('DELETE FROM marketplace_loads WHERE id = :l', { l: tl.id }); tl = null; }   // half-finished earlier run
  if (!tl) {
    load = await models.MarketplaceLoad.create({ number, customer_id: cust.id, cargo: 'Rice 15 t', origin: "N'Djamena", destination: 'Moundou', weight_t: 15, budget: 1600000, closes_at: closes, status: 'Awarded' });
    const ship = await models.Shipment.create({ number: 'TRP-FM-001', origin: "N'Djamena", destination: 'Moundou', status: 'In Transit', customer_id: cust.id, service: 'Domestic' });
    const bid = await models.MarketplaceBid.create({ number: 'BID-FM-001', load_id: load.id, transporter_id: t.id, amount: 1500000, total_amount: 1500000, freight_amount: 1500000, currency: 'XAF', eta_days: 2, status: 'Awarded', vehicle_id: FLEET['QA-DISPATCH-9'].vid, vehicle_type: 'Flatbed Truck' });
    await load.update({ awarded_bid_id: bid.id, shipment_id: ship.id });
    await models.Dispatch.create({ shipment_id: ship.id, vehicle_id: FLEET['QA-DISPATCH-9'].vid, driver_id: FLEET['QA-DISPATCH-9'].did, transporter_id: t.id, status: 'Dispatched' });
    await models.PartnerRecord.create({ transporter_id: t.id, kind: 'state', scope: 'job', ref_id: load.id, status: 'in_transit', data: { seed: SEED } });
    tl = { id: load.id };
  }
  await run('DELETE FROM marketplace_load_addresses WHERE load_id = :l', { l: tl.id });
  await run("INSERT INTO marketplace_load_addresses (load_id, kind, city, country, address, lat, lng, created_at, updated_at) VALUES (:l,'pickup',\"N'Djamena\",'TD','Port sec N''Djamena',12.1051,15.0610,:n,:n), (:l,'delivery','Moundou','TD','Moundou market',8.5667,16.0833,:n,:n), (:l,'stop','Bongor','TD','Bongor transit stop',10.2831,15.3719,:n,:n)".replace('"N\'Djamena"', "'N''Djamena'"), { l: tl.id, n: now });
  console.log(`seeded ${CODE}: depot #${dep.id}, 3 vehicles (moving/idle/offline), 4 geofence events, ${LOADS.length} open loads, trip load #${tl.id}`);
  return FLEET;
}

async function simulate(minutes) {
  const stop = Date.now() + minutes * 60000; let seg = 0; let frac = 0;
  console.log(`simulating GPS for ${minutes} min (Ctrl+C to stop)`);
  while (Date.now() < stop) {
    const a = ROUTE[seg]; const b = ROUTE[seg + 1]; const speed = 38 + Math.round(Math.random() * 14);
    const lenKm = Math.hypot((b[0] - a[0]) * 111, (b[1] - a[1]) * 109); frac += (speed * 20 / 3600) / lenKm; if (frac >= 1) { frac = 0; seg = (seg + 1) % (ROUTE.length - 1); }
    const A = ROUTE[seg]; const B = ROUTE[seg + 1]; const lat = A[0] + (B[0] - A[0]) * frac; const lng = A[1] + (B[1] - A[1]) * frac; const heading = Math.round((Math.atan2(B[1] - A[1], B[0] - A[0]) * 180 / Math.PI + 360) % 360);
    const m = FLEET['QA-DISPATCH-9']; const i = FLEET['QA-DISPATCH-10'];
    await models.DriverRecord.create({ driver_id: m.did, kind: 'location', status: 'ping', ref: `${SEED}:sim`, data: { lat, lng, speed, heading, accuracy: 8, recorded_at: new Date().toISOString() } });
    await models.DriverRecord.create({ driver_id: i.did, kind: 'location', status: 'ping', ref: `${SEED}:sim`, data: { lat: i.lat, lng: i.lng, speed: 0, heading: i.heading, accuracy: 6, recorded_at: new Date().toISOString() } });
    await new Promise((r) => setTimeout(r, 20000));
  }
}

main().then(async () => { const i = process.argv.indexOf('--simulate'); if (i > -1) await simulate(Number(process.argv[i + 1]) || 120); await sequelize.close(); }).catch(async (e) => { console.error('seed failed:', e.message); await sequelize.close().catch(() => {}); process.exit(1); });
