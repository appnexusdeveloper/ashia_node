'use strict';
// Transporter Add Driver: driver_type is validated, stored, defaults to partner, listed everywhere, and is final for the Driver app.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
let server; let base; let T; const stamp = Date.now().toString().slice(-6);
async function api(method, path, { body, token = T } = {}) {
  const res = await fetch(`${base}/api/v1${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await res.text(); let b; try { b = JSON.parse(t); } catch (e) { b = t; } return { status: res.status, body: b };
}
test.before(async () => {
  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
  const r = await api('POST', '/partner/register', { token: null, body: { name: `DT ${stamp}`, phone: `+23768${stamp}1`, email: `dt${stamp}@example.com`, password: 'Passw0rd!x', account_type: 'transporter', country: 'cm' } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); T = r.body.data.access_token || r.body.data.token;
  // Item 72: fleet, drivers, depots and dashboard are locked until the transporter is Active with KYC + onboarding approved (done in the back-office).
  const me = await api('GET', '/partner/profile'); assert.equal(me.status, 200, JSON.stringify(me.body));
  await models.sequelize.query("UPDATE transporters SET status='Active', onboarding_status='Approved', kyc_status='Approved' WHERE id=:i", { replacements: { i: me.body.data.id } });
});
test.after(async () => { server.close(); await models.sequelize.close(); });

test('driver_type: validate, store, default, list, and lock against the Driver app', async () => {
  const bad = await api('POST', '/partner/drivers', { body: { name: 'Bad Type', phone: `+23768${stamp}2`, licence_category: 'C', licence_expiry: '2031-01-01', licence: `L1-DT${stamp}`, licence_category: 'C', licence_expiry: '2031-01-01', driver_type: 'boss' } });
  assert.equal(bad.status, 422); assert.ok(bad.body.error.field_errors.driver_type);
  const a = await api('POST', '/partner/drivers', { body: { name: 'Owner Op', phone: `+23768${stamp}3`, licence_category: 'C', licence: `L2-DT${stamp}`, licence_category: 'C', licence_expiry: '2031-01-01', driver_type: 'owner_operator' } });
  assert.equal(a.status, 201, JSON.stringify(a.body)); assert.equal(a.body.data.driver_type, 'owner_operator');
  const d = await api('POST', '/partner/drivers', { body: { name: 'Default', phone: `+23768${stamp}4`, licence_category: 'C', licence_expiry: '2031-01-01', licence: `L3-DT${stamp}`, licence_category: 'C', licence_expiry: '2031-01-01' } });
  assert.equal(d.status, 201); assert.equal(d.body.data.driver_type, 'partner');
  const show = await api('GET', `/partner/drivers/${a.body.data.id}`); assert.equal(show.body.data.driver_type, 'owner_operator');
  // admin profile shows what the app entered: employment type, country (from the transporter), joined date
  const prof = await require('../../src/services/driver/core').get(a.body.data.id, { id: 1, role: 'Super Admin', permissions: ['*'] }).catch((e) => ({ err: e.message }));
  assert.ok(!prof.err, prof.err); assert.ok(prof.employment_type, 'employment type shown'); assert.ok(prof.joined_on, 'joined date shown'); assert.ok(prof.country, 'country shown'); assert.equal(prof.app_driver_type.code, 'owner_operator');
  const list = await api('GET', '/partner/drivers'); const rows = list.body.data.items || list.body.data; assert.ok(rows.every((x) => x.driver_type));
  const dash = await api('GET', '/partner/dashboard/drivers'); assert.ok(dash.body.data.length && dash.body.data.every((x) => x.driver_type));
  const ch = await api('PUT', `/partner/drivers/${a.body.data.id}`, { body: { driver_type: 'co_driver' } }); assert.equal(ch.status, 409); assert.equal(ch.body.error.code, 'DRIVER_TYPE_LOCKED');
  assert.equal((await api('PUT', `/partner/drivers/${a.body.data.id}`, { body: { driver_type: 'nope' } })).status, 422);
  assert.equal((await api('PUT', `/partner/drivers/${a.body.data.id}`, { body: { driver_type: 'owner_operator', name: 'Owner Op 2' } })).status, 200);
  const row = await models.Driver.findByPk(a.body.data.id); assert.equal(row.driver_type_locked, true);
});

test('rules by type, verification queue, push-ready decisions and activation', async () => {
  const adm = await api('POST', '/partner/drivers', { body: { name: 'Staff', phone: `+23768${stamp}5`, licence_category: 'C', licence_expiry: '2031-01-01', licence: 'L5', licence_category: 'C', licence_expiry: '2031-01-01', driver_type: 'ashia_employed' } });
  assert.equal(adm.status, 403); assert.equal(adm.body.error.code, 'DRIVER_TYPE_ADMIN_ONLY');
  const noMain = await api('POST', '/partner/drivers', { body: { name: 'Co', phone: `+23768${stamp}6`, licence_category: 'C', licence_expiry: '2031-01-01', licence: 'L6', licence_category: 'C', licence_expiry: '2031-01-01', driver_type: 'co_driver', main_driver_id: 999999 } });
  assert.equal(noMain.status, 422); assert.ok(noMain.body.error.field_errors.main_driver_id);
  const co = await api('POST', '/partner/drivers', { body: { name: 'Co Driver', phone: `+23768${stamp}7`, licence_category: 'C', licence_expiry: '2031-01-01', licence: 'L7', licence_category: 'C', licence_expiry: '2031-01-01', driver_type: 'co_driver' } }); assert.equal(co.status, 201);
  const oo = await api('POST', '/partner/drivers', { body: { name: 'Owner', phone: `+23768${stamp}8`, licence_category: 'C', licence_expiry: '2031-01-01', licence: 'L8', licence_category: 'C', licence_expiry: '2031-01-01', driver_type: 'owner_operator' } }); assert.equal(oo.status, 201);
  const PQ = require('../../src/services/driver/PartnerQueue'); const admin = await models.User.findOne({ where: { email: 'admin@ashialogistics.com' } });
  const user = { id: admin.id, name: admin.name, role: admin.role, permissions: ['*'] };
  const q = await PQ.list({ size: 50 }); const rowCo = q.rows.find((x) => x.id === co.body.data.id); const rowOo = q.rows.find((x) => x.id === oo.body.data.id);
  assert.equal(rowCo.driver_type, 'co_driver'); assert.ok(rowCo.transporter_name); assert.ok(rowCo.missing_documents.includes('Driving Licence')); assert.ok(rowCo.reasons.some((x) => /main driver/.test(x))); assert.ok(rowOo.reasons.some((x) => /vehicle/.test(x)));
  await assert.rejects(PQ.decide(co.body.data.id, 'approve', {}, user), (e) => e.status === 422);
  await assert.rejects(PQ.decide(co.body.data.id, 'reject', {}, user), (e) => e.status === 422);
  const rej = await PQ.decide(co.body.data.id, 'reject', { reason: 'Blurry licence photo' }, user); assert.equal(rej.verification_status, 'Rejected');
  const seen = await api('GET', `/partner/drivers/${co.body.data.id}`); assert.equal(seen.body.data.verification_status, 'Rejected'); assert.equal(seen.body.data.activated, false);
  const notes = await models.PartnerRecord.findAll({ where: { kind: 'notification' } }); assert.ok(notes.some((n) => JSON.stringify(n.data).includes('Blurry licence photo')));
  // activation: driver ID + registered phone -> OTP, invite becomes active
  const inv = await api('POST', `/partner/drivers/${oo.body.data.id}/invite`, { body: {} }); assert.equal(inv.status, 201);
  const act = await api('POST', '/driver/auth/activate/verify-details', { token: null, body: { driver_id: oo.body.data.code, phone: `+23768${stamp}8` } }); assert.equal(act.status, 200, JSON.stringify(act.body)); assert.equal(act.body.data.otp_sent, true);
  assert.equal((await api('GET', `/partner/drivers/${oo.body.data.id}`)).body.data.invite_status, 'pending', 'not activated before the code is verified');
  const otp = await api('POST', '/driver/auth/otp/verify', { token: null, body: { login: `+23768${stamp}8`, otp: act.body.data.debug_otp } }); assert.equal(otp.status, 200, JSON.stringify(otp.body));
  await api('GET', '/driver/profile', { token: otp.body.data.access_token });   // the driver is linked to the account on the first signed-in call
  const after = await api('GET', `/partner/drivers/${oo.body.data.id}`); assert.equal(after.body.data.invite_status, 'active');
  const wrong = await api('POST', '/driver/auth/activate/verify-details', { token: null, body: { driver_id: co.body.data.code, phone: '+237600000000' } }); assert.equal(wrong.status, 404);
});

test('main_driver_id + activation_blockers in driver payloads', async () => {
  const main = await api('POST', '/partner/drivers', { body: { name: 'Main', phone: `+23768${stamp}9`, licence: 'LM', licence_category: 'C', licence_expiry: '2031-01-01', driver_type: 'partner' } });
  assert.equal(main.status, 201, JSON.stringify(main.body));
  const co = await api('POST', '/partner/drivers', { body: { name: 'Co Two', phone: `+23769${stamp}1`, licence: 'LC', licence_category: 'C', licence_expiry: '2031-01-01', driver_type: 'co_driver', main_driver_id: main.body.data.id } });
  assert.equal(co.status, 201, JSON.stringify(co.body)); assert.equal(co.body.data.main_driver_id, main.body.data.id); assert.equal(co.body.data.main_driver_name, 'Main');
  assert.ok(!co.body.data.activation_blockers.includes('needs_main_driver')); assert.ok(co.body.data.activation_blockers.includes('licence_pending'));
  const bad = await api('PUT', `/partner/drivers/${co.body.data.id}`, { body: { main_driver_id: 999999 } }); assert.equal(bad.status, 422); assert.ok(bad.body.error.field_errors.main_driver_id);
  const oo = await api('POST', '/partner/drivers', { body: { name: 'OO Two', phone: `+23769${stamp}2`, licence: 'LO', licence_category: 'C', licence_expiry: '2031-01-01', driver_type: 'owner_operator' } });
  assert.ok(oo.body.data.activation_blockers.includes('needs_vehicle'));
  const show = await api('GET', `/partner/drivers/${co.body.data.id}`); assert.equal(show.body.data.main_driver_name, 'Main'); assert.ok(Array.isArray(show.body.data.activation_blockers));
  const list = await api('GET', '/partner/drivers'); assert.ok((list.body.data.items || list.body.data).every((x) => Array.isArray(x.activation_blockers)));
});

test('logout by device token, currency on loads, job_id', async () => {
  const add = await api('POST', '/partner/devices', { body: { token: `tok-${stamp}-abcdefgh`, platform: 'android' } }); assert.ok(add.status < 300, JSON.stringify(add.body));
  const del = await api('DELETE', '/partner/devices', { body: { token: `tok-${stamp}-abcdefgh` } }); assert.equal(del.status, 200, JSON.stringify(del.body)); assert.equal(del.body.data.removed, 1);
  assert.equal((await api('DELETE', '/partner/devices', { body: { token: 'unknown-token-xyz' } })).status, 200);
  assert.equal((await api('DELETE', '/partner/devices', { body: {} })).status, 422);
  const cust = await models.Customer.create({ code: `CU${stamp}`, name: 'Shipper' });
  const load = await models.MarketplaceLoad.create({ number: `LD-C${stamp}`, customer_id: cust.id, cargo: 'Cocoa', origin: 'Douala', destination: 'Yaoundé', weight_t: 5, budget: 500000, closes_at: new Date(Date.now() + 864e5), status: 'Open' });
  await models.sequelize.query("INSERT INTO marketplace_load_requirements (load_id, currency, created_at, updated_at) VALUES (:l, 'USD', :n, :n)", { replacements: { l: load.id, n: new Date() } }).catch(() => {});
  const list = await api('GET', '/partner/dashboard/opportunities'); const row = list.body.data.find((x) => x.id === load.id); assert.ok(row, JSON.stringify(list.body)); assert.ok(row.currency);
  assert.ok((await api('GET', `/partner/opportunities/${load.id}`)).body.data.currency);
});

test('fleet map: positions, depots, geofence events, load coordinates', async () => {
  const me = await api('GET', '/partner/profile'); const tid = me.body.data.id;
  assert.equal((await api('POST', '/partner/depots', { body: { name: 'Bad', lat: 95, lng: 10 } })).status, 422);
  const dep = await api('POST', '/partner/depots', { body: { name: 'Douala Depot', lat: 4.0511, lng: 9.7679 } }); assert.equal(dep.status, 201, JSON.stringify(dep.body)); assert.equal(dep.body.data.radius_m, 250);
  const upd = await api('PUT', `/partner/depots/${dep.body.data.id}`, { body: { radius_m: 400 } }); assert.equal(upd.body.data.radius_m, 400); assert.equal(upd.body.data.name, 'Douala Depot');
  assert.equal((await api('GET', '/partner/depots')).body.data.length, 1);
  const veh = await models.Vehicle.create({ plate: `LT-${stamp}-GEO`, type: 'Truck', transporter_id: tid, status: 'Available' });
  const drv = await models.Driver.create({ code: `DRV-G${stamp}`, name: 'Geo Driver', phone: `+23767${stamp}1`, licence: `LG-DT${stamp}`, status: 'Available', transporter_id: tid, vehicle_id: veh.id });
  const none = await api('GET', '/partner/fleet/positions'); const v0 = none.body.data.find((x) => x.vehicle_id === veh.id); assert.equal(v0.state, 'offline'); assert.equal(v0.lat, null); assert.equal(v0.driver.name, 'Geo Driver');
  const ping = (lat, lng, speed) => models.DriverRecord.create({ driver_id: drv.id, kind: 'location', status: 'ping', data: { lat, lng, speed } });
  await ping(4.0512, 9.7680, 0); await new Promise((r) => setTimeout(r, 400));
  let ev = await api('GET', '/partner/geofence-events'); assert.equal(ev.body.data.items[0].event, 'entered'); assert.equal(ev.body.data.items[0].depot_id, dep.body.data.id); assert.equal(ev.body.data.items[0].vehicle_id, veh.id);
  const pos = (await api('GET', '/partner/fleet/positions')).body.data.find((x) => x.vehicle_id === veh.id); assert.equal(pos.state, 'idle'); assert.equal(Math.round(pos.lat * 1e4), 40512);
  await ping(4.0512, 9.7681, 0); await new Promise((r) => setTimeout(r, 300)); assert.equal((await api('GET', '/partner/geofence-events')).body.data.meta.total, 1, 'no duplicate enter');
  await ping(4.10, 9.80, 45); await new Promise((r) => setTimeout(r, 400));
  ev = await api('GET', '/partner/geofence-events'); assert.equal(ev.body.data.items[0].event, 'left'); assert.equal(ev.body.data.meta.total, 2);
  assert.equal((await api('GET', '/partner/fleet/positions')).body.data.find((x) => x.vehicle_id === veh.id).state, 'moving');
  const notes = await models.PartnerRecord.findAll({ where: { transporter_id: tid, kind: 'notification' } }); assert.ok(notes.some((n) => JSON.stringify(n.data).includes('"type":"geofence"') && JSON.stringify(n.data).includes(`"depot_id":"${dep.body.data.id}"`)));
  assert.equal((await api('DELETE', `/partner/depots/${dep.body.data.id}`)).status, 200); assert.equal((await api('GET', `/partner/depots/${dep.body.data.id}`)).status, 404);
  // load coordinates
  const cust = await models.Customer.create({ code: `CG${stamp}`, name: 'Geo Shipper' });
  const load = await models.MarketplaceLoad.create({ number: `LD-G${stamp}`, customer_id: cust.id, cargo: 'Fuel', origin: 'Douala', destination: 'Yaoundé', weight_t: 5, budget: 500000, closes_at: new Date(Date.now() + 864e5), status: 'Open' });
  await models.sequelize.query("INSERT INTO marketplace_load_addresses (load_id, kind, city, country, lat, lng, created_at, updated_at) VALUES (:l,'pickup','Douala','CM',4.0511,9.7679,:n,:n), (:l,'delivery','Yaoundé','CM',3.8480,11.5021,:n,:n)", { replacements: { l: load.id, n: new Date() } });
  const list = await api('GET', '/partner/dashboard/opportunities'); const row = list.body.data.find((x) => x.id === load.id); assert.equal(row.pickup_lat, 4.0511); assert.equal(row.pickup_lng, 9.7679);
  const det = await api('GET', `/partner/opportunities/${load.id}`); assert.equal(det.body.data.pickup_lat, 4.0511); assert.equal(det.body.data.delivery_lat, 3.848); assert.ok(det.body.data.distance_km > 100 && det.body.data.distance_km < 500); assert.ok(Array.isArray(det.body.data.waypoints));
});

test('live-location returns the same latest fix as fleet positions', async () => {
  const me = await api('GET', '/partner/profile'); const tid = me.body.data.id;
  const veh = await models.Vehicle.create({ plate: `LT-${stamp}-LL`, type: 'Truck', transporter_id: tid, status: 'On Trip' });
  const drv = await models.Driver.create({ code: `DRV-L${stamp}`, name: 'Live Driver', phone: `+23767${stamp}2`, licence: 'LL', status: 'On Trip', transporter_id: tid, vehicle_id: veh.id });
  const cust = await models.Customer.create({ code: `CL${stamp}`, name: 'Live Shipper' });
  const ship = await models.Shipment.create({ number: `TRP-L${stamp}`, origin: 'Douala', destination: 'Yaoundé', status: 'In Transit', customer_id: cust.id, service: 'Domestic' });
  const load = await models.MarketplaceLoad.create({ number: `LD-L${stamp}`, customer_id: cust.id, cargo: 'Sand', origin: 'Douala', destination: 'Yaoundé', weight_t: 5, budget: 1, closes_at: new Date(Date.now() + 864e5), status: 'Awarded', shipment_id: ship.id });
  const bid = await models.MarketplaceBid.create({ number: `BID-L${stamp}`, load_id: load.id, transporter_id: tid, amount: 1000, status: 'Awarded' }); await load.update({ awarded_bid_id: bid.id });
  await models.Dispatch.create({ shipment_id: ship.id, vehicle_id: veh.id, driver_id: drv.id, transporter_id: tid, status: 'Dispatched' });
  assert.equal((await api('GET', `/partner/trips/${load.id}/live-location`)).body.data.location, null);
  await models.DriverRecord.create({ driver_id: drv.id, kind: 'location', status: 'ping', data: { lat: 4.05, lng: 9.7, speed: 33 } });
  const live = (await api('GET', `/partner/trips/${load.id}/live-location`)).body.data.location; const fleet = (await api('GET', '/partner/fleet/positions')).body.data.find((x) => x.vehicle_id === veh.id);
  assert.equal(live.lat, 4.05); assert.equal(live.lng, 9.7); assert.equal(live.speed, 33); assert.ok(live.created_at); assert.equal(live.lat, fleet.lat); assert.equal(live.lng, fleet.lng);
});
