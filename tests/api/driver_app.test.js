'use strict';
// Driver app: spec coverage, activation/login, profile/compliance, full trip lifecycle with state guards, uploads, money, messaging, support, security.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');

let server; let base; let T; let drv; let trip; let shipment; let veh;
const stamp = Date.now().toString().slice(-6); const phone = `+23766${stamp}1`;
async function api(method, path, { body, token = T, form, headers } = {}) {
  const init = { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(headers || {}) } };
  if (form) init.body = form; else if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await fetch(`${base}/api/v1/driver${path}`, init); const t = await res.text(); let b; try { b = JSON.parse(t); } catch (e) { b = t; }
  return { status: res.status, body: b };
}
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(32)]); const PDF = Buffer.from('%PDF-1.4\n%%EOF');
const up = (path, fields = {}, buf = PNG, name = 'a.png', field = 'file', token = T) => { const fd = new FormData(); for (const [k, v] of Object.entries(fields)) fd.append(k, v); fd.append(field, new Blob([buf]), name); return api('POST', path, { form: fd, token }); };
const ok = (r, s = 200) => assert.equal(r.status, s, JSON.stringify(r.body));

test.before(async () => {
  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
  const { Driver, Shipment, Vehicle, Dispatch } = models;
  drv = await Driver.create({ code: `DRV${stamp}`, name: 'Test Driver', phone, status: 'Available', rating: 4.5 });
  veh = await Vehicle.create({ plate: `LT-${stamp}-X`, type: 'Rigid truck', capacity: '10t', status: 'Available' });
  const cu = await models.Customer.create({ code: `CUS${stamp}`, name: 'Driver Test Customer' });
  shipment = await Shipment.create({ customer_id: cu.id, number: `SHP${stamp}`, service: 'Domestic Road Freight', origin: 'Douala', destination: 'Yaoundé', status: 'Pending', containers: 3, receiver_name: 'Rec', receiver_phone: '+237670000001' });
  trip = await Dispatch.create({ shipment_id: shipment.id, vehicle_id: veh.id, driver_id: drv.id, status: 'Assigned', dispatched_at: new Date() });
  // Item 100: a driver only sees a trip that has a dispatch job (assigned by Admin / the transporter); a bare dispatches row is hidden.
  await models.sequelize.query("INSERT INTO dispatch_jobs (number, shipment_id, customer_id, status, driver_id, vehicle_id, pickup_location, destination, created_at, updated_at) VALUES (:n,:s,:c,'Allocated',:d,:v,'Douala','Yaoundé',:t,:t)", { replacements: { n: `DJ-${stamp}`, s: shipment.id, c: cu.id, d: drv.id, v: veh.id, t: new Date() } });
});
test.after(() => server.close());

test('every endpoint in the driver spec is registered', () => {
  const md = fs.readFileSync('docs/DRIVER_APP_API_ENDPOINTS.md', 'utf8'); const spec = [...md.matchAll(/^\| \d+ \| (GET|POST|PUT|PATCH|DELETE) \| `([^`]+)`/gm)].map((m) => [m[1], m[2]]);
  assert.ok(spec.length >= 240, `spec rows: ${spec.length}`);
  const router = require('../../src/routes/driver')((q, s, n) => n(), (q, s, n) => n());
  const have = router.stack.filter((l) => l.route).flatMap((l) => Object.keys(l.route.methods).map((m) => `${m.toUpperCase()} ${l.route.path.replace(/:\w+/g, ':x')}`));
  const missing = spec.filter(([m, p]) => !have.includes(`${m} ${p.replace(/\{\w+\}/g, ':x')}`));
  assert.deepEqual(missing, []);
});

test('activation, login, token rules', async () => {
  assert.equal((await api('GET', '/dashboard', { token: null })).status, 401);
  assert.equal((await api('POST', '/auth/activate/verify-details', { body: { driver_id: 'NOPE', phone }, token: null })).status, 404);
  const v = await api('POST', '/auth/activate/verify-details', { body: { driver_id: drv.code, phone }, token: null }); ok(v);
  const o = await api('POST', '/auth/otp/verify', { body: { login: phone, otp: v.body.data.debug_otp }, token: null }); ok(o); T = o.body.data.access_token;
  await api('GET', '/profile', { token: T });   // the driver is linked to the account on the first signed-in call after the code is verified
  assert.equal((await api('POST', '/auth/activate/verify-details', { body: { driver_id: drv.code, phone }, token: null })).status, 409);
  assert.equal((await api('POST', '/auth/activate/set-credentials', { body: { password: 'short', pin: '12' } })).status, 422);
  ok(await api('POST', '/auth/activate/set-credentials', { body: { password: 'Drive#2026ok', pin: '4821' } }));
  ok(await api('POST', '/auth/activate/confirm'));
  assert.equal((await api('POST', '/auth/login', { body: { login: drv.code, password: 'wrong' }, token: null })).status, 401);
  const l = await api('POST', '/auth/login', { body: { login: drv.code, password: 'Drive#2026ok' }, token: null }); ok(l); T = l.body.data.access_token;
  ok(await api('POST', '/auth/pin/login', { body: { login: phone, pin: '4821' }, token: null }));
  assert.equal((await api('POST', '/auth/pin/login', { body: { login: phone, pin: '0000' }, token: null })).status, 401);
  ok(await api('GET', '/auth/session-status'));
  const cust = await fetch(`${base}/api/v1/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Cust X', phone: `+23766${stamp}2`, password: 'Passw0rd!x', account_type: 'individual' }) }); const ct = (await cust.json()).data.access_token;
  assert.equal((await api('GET', '/dashboard', { token: ct })).status, 403);
});

test('masters, profile, licence, documents, compliance', async () => {
  for (const p of ['/master/languages', '/master/blood-groups', '/master/rejection-reasons', '/master/expense-types', '/master/incident-categories', '/master/ticket-categories', '/master/licence-categories', '/app/config', '/app/legal/terms']) ok(await api('GET', p, { token: null }));
  assert.equal((await api('GET', '/app/legal/nope', { token: null })).status, 404);
  const p = await api('GET', '/profile'); ok(p); assert.equal(p.body.data.code, drv.code);
  ok(await api('PUT', '/profile/personal', { body: { date_of_birth: '1988-04-12', blood_group: 'O+' } }));
  assert.equal((await api('PUT', '/profile/personal', { body: { date_of_birth: 'garbage' } })).status, 422);
  assert.equal((await api('PUT', '/profile/contact', { body: { phone: '+237600000000' } })).status, 422);
  ok(await api('PUT', '/profile/emergency-contact', { body: { name: 'Mum', phone: '+237670000009', relationship: 'parent' } }));
  assert.equal((await api('PUT', '/profile/emergency-contact', { body: { name: 'Mum' } })).status, 422);
  ok(await api('POST', '/profile/change-requests', { body: { field: 'phone', new_value: '+237600000001', reason: 'New SIM' } }), 201);
  assert.equal((await api('POST', '/profile/change-requests', { body: { field: 'phone', new_value: '+237600000002', reason: 'x' } })).status, 409);
  ok(await up('/profile/photo', {}, PNG, 'p.png', 'photo'));
  assert.equal((await up('/profile/photo', {}, Buffer.from('not an image'), 'p.png', 'photo')).status, 422);
  assert.equal((await api('PUT', '/licence', { body: { number: 'L1', issue_date: '2024-01-01', expiry_date: '2023-01-01' } })).status, 422);
  ok(await api('PUT', '/licence', { body: { number: 'CM-L-77', issue_date: '2024-01-01', expiry_date: '2031-01-01' } }));
  ok(await api('PUT', '/licence/categories', { body: { categories: ['C', 'CE'] } }));
  assert.equal((await api('PUT', '/licence/categories', { body: { categories: ['ZZ'] } })).status, 422);
  const d = await up('/documents', { type: 'medical', expiry_date: new Date(Date.now() + 10 * 864e5).toISOString().slice(0, 10) }, PDF, 'm.pdf'); ok(d, 201);
  assert.ok(d.body.data.download.url);
  assert.equal((await up('/documents', { type: 'bogus' }, PDF, 'm.pdf')).status, 422);
  const dl = await fetch(d.body.data.download.url); assert.equal(dl.status, 200); assert.equal(dl.headers.get('content-type'), 'application/pdf');
  assert.equal((await fetch(`${d.body.data.download.url.slice(0, -2)}xx`)).status, 403);
  ok(await api('GET', `/documents/${d.body.data.id}`));
  const rf = new FormData(); rf.append('expiry_date', '2028-01-01'); rf.append('file', new Blob([PDF]), 'r.pdf'); ok(await api('POST', `/documents/${d.body.data.id}/renew`, { form: rf }), 201);
  ok(await api('DELETE', `/documents/${d.body.data.id}`)); assert.equal((await api('GET', `/documents/${d.body.data.id}`)).status, 404);
  const c = await api('GET', '/compliance/status'); ok(c); assert.equal(c.body.data.state, 'pending');
  const ea = await api('GET', '/compliance/expiry-alerts'); ok(ea);
  assert.equal((await api('PUT', '/compliance/reminder-preferences', { body: { reminder_days: 5 } })).status, 422);
  ok(await api('PUT', '/compliance/reminder-preferences', { body: { reminder_days: 15 } }));
});

test('availability, vehicle, dashboard', async () => {
  // going online needs a verified licence (same rule as admin): verify the synced licence first
  await models.sequelize.query("UPDATE driver_licences SET status='Verified' WHERE driver_id = :d", { replacements: { d: drv.id } });
  ok(await api('PUT', '/availability/status', { body: { online: true } })); assert.equal((await api('PUT', '/availability/status', { body: { online: 'yes' } })).status, 422);
  assert.equal((await api('POST', '/availability/requests', { body: { type: 'leave', start_date: '2026-12-10', end_date: '2026-12-01' } })).status, 422);
  ok(await api('POST', '/availability/requests', { body: { type: 'leave', start_date: '2026-12-01', end_date: '2026-12-03' } }), 201);
  const v = await api('GET', '/vehicle'); ok(v); assert.equal(v.body.data.vehicle.plate, veh.plate);
  ok(await api('GET', `/vehicles/${veh.id}`)); assert.equal((await api('GET', '/vehicles/999999')).status, 404);
  ok(await api('POST', `/assignments/${trip.id}/vehicle/confirm`), 201); assert.equal((await api('POST', `/assignments/${trip.id}/vehicle/confirm`)).status, 409);
  const dsh = await api('GET', '/dashboard'); ok(dsh); assert.equal(dsh.body.data.stats.upcoming, 1);
});

test('trip lifecycle with state guards', async () => {
  const A = `/assignments/${trip.id}`;
  assert.equal((await api('GET', '/assignments/999999')).status, 404);
  const list = await api('GET', '/assignments?status=upcoming'); ok(list); assert.equal(list.body.data.items.length, 1);
  ok(await api('GET', `${A}/cargo`)); ok(await api('GET', `${A}/route`)); ok(await api('GET', `${A}/instructions`));
  assert.equal((await api('POST', `${A}/start-journey`, { body: {} })).status, 409);
  assert.equal((await api('POST', `${A}/pod`, { body: {} })).status, 422);
  assert.equal((await api('POST', `${A}/reject`, { body: { reason: 'nope' } })).status, 422);
  ok(await api('POST', `${A}/accept`)); { const again = await api('POST', `${A}/accept`); ok(again); assert.equal(again.body.data.trip_state, 'accepted'); }   // a repeat is answered, not an error
  ok(await api('GET', `${A}/inspection-template`));
  const ins = await api('POST', `${A}/inspections`); ok(ins, 201); const I = `/inspections/${ins.body.data.id}`;
  assert.equal((await api('PUT', `${I}/checklist`, { body: { items: [{ item: 'Brakes', result: 'fail' }] } })).status, 422);
  ok(await api('PUT', `${I}/checklist`, { body: { items: [{ item: 'Brakes', result: 'pass' }, { item: 'Tyres', result: 'pass' }] } }));
  assert.equal((await api('POST', `${I}/submit`, { body: { declaration: true } })).status, 422);
  assert.equal((await api('PUT', `${I}/fuel-odometer`, { body: { odometer: 1000, fuel_level: 150 } })).status, 422);
  ok(await api('PUT', `${I}/fuel-odometer`, { body: { odometer: 1000, fuel_level: 80 } })); ok(await up(`${I}/photos`));
  const sub = await api('POST', `${I}/submit`, { body: { declaration: true } }); ok(sub); assert.equal(sub.body.data.trip_state, 'inspected');
  assert.equal((await api('PUT', `${I}/checklist`, { body: { items: [{ item: 'x', result: 'pass' }] } })).status, 409);
  ok(await api('GET', `${A}/readiness`));
  // pickup and later steps need Operations to release the dispatch first
  assert.equal((await api('POST', `${A}/arrival`, { body: { lat: 4.05, lng: 9.7 } })).body.error.code, 'TRIP_NOT_RELEASED');
  await models.sequelize.query("UPDATE dispatch_jobs SET status = 'Approved' WHERE shipment_id = :s", { replacements: { s: shipment.id } });
  ok(await api('POST', `${A}/arrival`, { body: { lat: 4.05, lng: 9.7 } }), 201);
  { const again = await api('POST', `${A}/arrival`, { body: { lat: 4.05, lng: 9.7 } }); ok(again); assert.equal(again.body.data.already, true); }
  ok(await api('POST', `${A}/loading/start`, { body: {} }), 201);
  assert.equal((await api('POST', `${A}/loading/complete`, { body: {} })).status, 422);
  assert.equal((await api('POST', `${A}/loading/cargo-verification`, { body: { package_count: 0 } })).status, 422);
  ok(await api('POST', `${A}/loading/cargo-verification`, { body: { package_count: 3 } }), 201);
  ok(await api('POST', `${A}/loading/seal`, { body: { seal_number: 'S-100' } }), 201);
  ok(await api('POST', `${A}/loading/complete`, { body: {} }), 201);
  ok(await api('POST', `${A}/departure-request`, { body: {} }), 201);
  ok(await api('POST', `${A}/start-journey`, { body: { lat: 4.05, lng: 9.7 } }), 201);
  assert.equal((await api('POST', `${A}/locations`, { body: { lat: 'x', lng: 9.7 } })).status, 422);
  ok(await api('POST', `${A}/locations`, { body: { lat: 4.06, lng: 9.71 } }), 201);
  const key = { 'Idempotency-Key': `k${stamp}` }; const evBody = { event_type: 'delay', occurred_at: new Date().toISOString(), lat: 4, lng: 9 };
  const e1 = await api('POST', `${A}/events`, { body: evBody, headers: key }); ok(e1, 201);
  const e2 = await api('POST', `${A}/events`, { body: evBody, headers: key }); assert.ok([200, 201].includes(e2.status), JSON.stringify(e2.body)); assert.equal(e2.body.data.id, e1.body.data.id);
  assert.equal((await api('POST', `${A}/events`, { body: { event_type: 'teleport', occurred_at: new Date().toISOString() } })).status, 422);
  const bt = await api('POST', `${A}/locations/batch`, { body: { locations: [{ lat: 4.1, lng: 9.6, client_id: 'a' }, { lat: 4.2, lng: 9.5, client_id: 'a' }, { lat: 'bad', lng: 1 }] } }); ok(bt); assert.equal(bt.body.data.saved, 1); assert.equal(bt.body.data.skipped, 2);
  const pr = await api('GET', `${A}/progress`); ok(pr); assert.equal(pr.body.data.state, 'in_transit');
  ok(await api('POST', `${A}/stops`, { body: { type: 'rest' } }), 201);
  const stops = await api('GET', `${A}/stops`); ok(stops); ok(await api('PUT', `${A}/stops/${stops.body.data[0].id}/end`)); assert.equal((await api('PUT', `${A}/stops/${stops.body.data[0].id}/end`)).status, 409);
  ok(await api('POST', `${A}/expenses`, { body: { type: 'fuel', amount: 25000 } }), 201); assert.equal((await api('POST', `${A}/expenses`, { body: { type: 'fuel', amount: -5 } })).status, 422);
  const ex = await api('GET', `${A}/expenses`); ok(ex); assert.equal(ex.body.data.total, 25000);
  const inc = await api('POST', `${A}/incidents`, { body: { category: 'breakdown', description: 'Flat tyre', severity: 'low' } }); ok(inc, 201);
  ok(await up(`/incidents/${inc.body.data.id}/evidence`)); ok(await api('POST', `/incidents/${inc.body.data.id}/support-request`, { body: { type: 'mechanic' } }), 201);
  assert.equal((await api('POST', `/incidents/${inc.body.data.id}/support-request`, { body: { type: 'wizard' } })).status, 422);
  const ig = await api('GET', `/incidents/${inc.body.data.id}`); ok(ig); assert.equal(ig.body.data.timeline.length, 2);
  assert.equal((await api('POST', `${A}/delivery/receiver`, { body: { name: 'R' } })).status, 409);
  ok(await api('POST', `${A}/delivery/arrival`, { body: { lat: 3.86, lng: 11.5 } }), 201);
  assert.equal((await api('POST', `${A}/pod`, { body: {} })).status, 422);
  ok(await api('POST', `${A}/delivery/receiver`, { body: { name: 'Mr Receiver', phone: '+237670000001' } }), 201);
  const os = await api('POST', `${A}/delivery/otp/send`, { body: {} }); ok(os);
  assert.equal((await api('POST', `${A}/delivery/otp/verify`, { body: { otp: '000000' } })).status, 422);
  ok(await api('POST', `${A}/delivery/otp/verify`, { body: { otp: os.body.data.debug_otp } }));
  assert.equal((await api('POST', `${A}/delivery/outcome`, { body: { outcome: 'partial' } })).status, 422);
  ok(await api('POST', `${A}/delivery/outcome`, { body: { outcome: 'full' } }), 201); ok(await up(`${A}/delivery/signature`, {}, PNG, 's.png'), 201); ok(await up(`${A}/delivery/photos`), 201);
  const pod = await api('POST', `${A}/pod`, { body: { notes: 'ok' } }); ok(pod, 201); assert.equal(pod.body.data.trip_state, 'delivered');
  assert.equal((await api('POST', `${A}/pod`, { body: {} })).status, 409);
  const pg = await api('GET', `${A}/pod`); ok(pg); assert.equal(pg.body.data.submitted, true); ok(await api('GET', `${A}/pod/pdf`));
  assert.equal((await api('POST', `${A}/close-out`, { body: {} })).status, 422); ok(await api('POST', `${A}/close-out`, { body: { declaration: true } }));
  { const again = await api('POST', `${A}/close-out`, { body: { declaration: true } }); ok(again); assert.equal(again.body.data.already, true); }
  assert.equal((await models.Dispatch.findByPk(trip.id)).status, 'Completed'); assert.equal((await models.Shipment.findByPk(shipment.id)).status, 'Delivered');
  const hist = await api('GET', '/trips/history?tab=completed'); ok(hist); assert.equal(hist.body.data.items.length, 1);
  const perf = await api('GET', '/performance'); ok(perf); assert.equal(perf.body.data.trips_completed, 1);
  const tl = await api('GET', `${A}/timeline`); ok(tl); assert.ok(tl.body.data.length > 8);
});

test('ownership isolation, money, messaging, support, settings, security', async () => {
  const d2 = await models.Driver.create({ code: `DRX${stamp}`, name: 'Other', phone: `+23766${stamp}3`, status: 'Available' });
  const act = await api('POST', '/auth/activate/verify-details', { body: { driver_id: d2.code, phone: d2.phone }, token: null }); const t2 = (await api('POST', '/auth/otp/verify', { body: { login: d2.phone, otp: act.body.data.debug_otp }, token: null })).body.data.access_token;
  assert.equal((await api('GET', `/assignments/${trip.id}`, { token: t2 })).status, 404); assert.equal((await api('POST', `/assignments/${trip.id}/accept`, { token: t2 })).status, 404);
  assert.equal((await api('GET', `/earnings/trips/${trip.id}`, { token: t2 })).status, 404);
  ok(await api('GET', '/earnings/summary')); ok(await api('GET', '/earnings/trips')); ok(await api('GET', '/payments/history')); ok(await api('GET', '/allowances'));
  assert.equal((await api('POST', '/advances', { body: { amount: -1, reason: 'x' } })).status, 422);
  ok(await api('POST', '/advances', { body: { amount: 50000, reason: 'Fuel' } }), 201); assert.equal((await api('POST', '/advances', { body: { amount: 1000, reason: 'again' } })).status, 409);
  ok(await api('POST', '/reimbursements', { body: { amount: 25000, assignment_id: trip.id } }), 201); assert.equal((await api('POST', '/reimbursements', { body: { amount: 1, assignment_id: 99999 } })).status, 422);
  const ph = await api('GET', '/payments/history'); assert.ok(ph.body.data.items.some((x) => x.type === 'advance')); ok(await api('GET', `/payments/${ph.body.data.items[0].id}`));
  const cv = await api('GET', '/conversations'); ok(cv); const cid = cv.body.data[0].id;
  ok(await api('POST', `/conversations/${cid}/messages`, { body: { body: 'Hello ops' } }), 201); assert.equal((await api('POST', `/conversations/${cid}/messages`, { body: { body: '' } })).status, 422);
  assert.equal((await api('GET', `/conversations/${cid}/messages`, { token: t2 })).status, 404); const ms = await api('GET', `/conversations/${cid}/messages`); assert.equal(ms.body.data.items.length, 1);
  ok(await up(`/conversations/${cid}/attachments`), 201); ok(await api('POST', `/conversations/${cid}/read`));
  const tk = await api('POST', '/support/tickets', { body: { category: 'payment', subject: 'Advance', description: 'Where is it', urgency: 'high' } }); ok(tk, 201);
  assert.equal((await api('POST', '/support/tickets', { body: { category: 'zzz', subject: 's', description: 'd' } })).status, 422);
  ok(await api('POST', `/support/tickets/${tk.body.data.id}/replies`, { body: { body: 'Any update?' } }), 201);
  const tg = await api('GET', `/support/tickets/${tk.body.data.id}`); assert.equal(tg.body.data.replies.length, 1); assert.equal((await api('GET', `/support/tickets/${tk.body.data.id}`, { token: t2 })).status, 404);
  ok(await api('GET', '/help/articles?q=incident')); ok(await api('GET', '/help/faqs'));
  const nt = await api('GET', '/notifications'); ok(nt); assert.ok(nt.body.data.items.length > 0); const un = await api('GET', '/notifications/unread-count'); assert.ok(un.body.data.count > 0);
  ok(await api('POST', `/notifications/${nt.body.data.items[0].id}/read`)); ok(await api('POST', '/notifications/read-all')); assert.equal((await api('GET', '/notifications/unread-count')).body.data.count, 0);
  ok(await api('PUT', '/settings', { body: { theme: 'dark', language: 'fr' } })); assert.equal((await api('PUT', '/settings', { body: { bogus: 1 } })).status, 422); assert.equal((await api('GET', '/settings')).body.data.theme, 'dark');
  assert.equal((await api('POST', '/settings/permissions', { body: { permission: 'location', state: 'maybe' } })).status, 422); ok(await api('POST', '/settings/permissions', { body: { permission: 'location', state: 'granted' } }), 201);
  assert.equal((await api('PUT', '/security/pin', { body: { current_pin: '0000', new_pin: '5555' } })).status, 422); ok(await api('PUT', '/security/pin', { body: { current_pin: '4821', new_pin: '5555' } }));
  assert.equal((await api('PUT', '/security/password', { body: { current_password: 'bad', password: 'NewDrive#2026' } })).status, 422);
  ok(await api('PUT', '/security/biometric', { body: { enabled: true } })); assert.equal((await api('PUT', '/security/2fa', { body: { enabled: true } })).status, 422);
  ok(await api('PUT', '/security/2fa', { body: { enabled: true, password: 'Drive#2026ok' } }));
  const l = await api('POST', '/auth/login', { body: { login: drv.code, password: 'Drive#2026ok' }, token: null }); ok(l); assert.ok(!l.body.data.access_token);
  ok(await api('POST', '/devices/register', { body: { device_id: 'dev-1', platform: 'android', fcm_token: 'tok' } }), 201); ok(await api('GET', '/devices')); ok(await api('PUT', '/devices/fcm-token', { body: { device_id: 'dev-1', fcm_token: 't2' } })); ok(await api('DELETE', '/devices/dev-1')); assert.equal((await api('DELETE', '/devices/dev-1x')).status, 404);
  ok(await api('GET', '/sessions')); ok(await api('GET', '/sync/status')); ok(await api('POST', '/sync/retry', { body: {} })); ok(await api('POST', '/diagnostics/logs', { body: { log: 'x' } }), 201);
  const sos = await api('POST', '/emergency/sos', { body: { lat: 4, lng: 9 } }); ok(sos, 201); assert.ok(sos.body.data.emergency_numbers.length);
  assert.equal((await api('POST', '/account/deactivation-request', { body: { reason: 'x', password: 'bad' } })).status, 422);
  ok(await api('POST', '/account/deactivation-request', { body: { reason: 'Moving', password: 'Drive#2026ok' } }), 201);
});

test('back-office review: decisions have real effects on the driver', async () => {
  const Reviews = require('../../src/services/DriverReviews');
  const open = await Reviews.list({ driver: drv.id }); assert.ok(open.length > 0);
  const find = (kind) => open.find((x) => x.kind === kind);
  await assert.rejects(Reviews.decide(find('advance').id, 'reject', ''), (e) => e.status === 422);
  await assert.rejects(Reviews.decide(find('advance').id, 'maybe'), (e) => e.status === 422);
  const adv = await Reviews.decide(find('advance').id, 'approve'); assert.equal(adv.status, 'approved');
  await assert.rejects(Reviews.decide(find('advance').id, 'approve'), (e) => e.status === 409);
  assert.equal((await models.DriverPayout.count({ where: { driver_id: drv.id } })), 1);
  const pend = await api('GET', '/payments/pending', { token: await relog() }); ok(pend); assert.equal(pend.body.data.payouts.length, 1);
  const cr = await Reviews.decide(find('change_request').id, 'approve'); assert.equal(cr.status, 'approved'); assert.equal((await drv.reload()).phone, '+237600000001');
  const rej = await Reviews.decide(find('reimbursement').id, 'reject', 'Receipt missing'); assert.equal(rej.status, 'rejected');
  const nt = await api('GET', '/notifications?type=payments', { token: await relog() }); assert.ok(nt.body.data.items.some((n) => /rejected/.test(n.title)));
  const de = await Reviews.decide(find('deactivation').id, 'approve'); assert.equal(de.status, 'approved');
  assert.equal((await drv.reload()).status, 'Inactive');
  const l = await api('POST', '/auth/login', { body: { login: drv.code, password: 'Drive#2026ok' }, token: null }); assert.equal(l.status, 401);   // deactivated
});
async function relog() { const u = await models.AppUser.findByPk((await drv.reload()).user_id); return require('../../src/services/ApiTokens').signAccess(u); }

test('manual payouts: Pending -> Approved -> Paid by finance only, reference required', async () => {
  const Reviews = require('../../src/services/DriverReviews'); const fin = { id: 1, role: 'finance_manager' };
  const [p] = await Reviews.payouts(); assert.ok(p, 'an approved advance produced a payout');
  await assert.rejects(Reviews.payout(p.id, 'Approved', {}, { id: 2, role: 'dispatcher' }), (e) => e.status === 403);
  await assert.rejects(Reviews.payout(p.id, 'Paid', { method: 'Cash', reference: 'R1' }, fin), (e) => e.status === 409);   // must be approved first
  assert.equal((await Reviews.payout(p.id, 'Approved', {}, fin)).status, 'Approved');
  await assert.rejects(Reviews.payout(p.id, 'Paid', { method: 'Cash', reference: '' }, fin), (e) => e.status === 422);
  await assert.rejects(Reviews.payout(p.id, 'Paid', { method: 'Bitcoin', reference: 'x' }, fin), (e) => e.status === 422);
  assert.equal((await Reviews.payout(p.id, 'Paid', { method: 'MTN MoMo', reference: 'MM-123' }, fin)).status, 'Paid');
  await assert.rejects(Reviews.payout(p.id, 'Cancelled', {}, fin), (e) => e.status === 409);
  assert.equal((await models.DriverPayout.findByPk(p.id)).status, 'Paid'); assert.equal((await Reviews.payouts()).length, 0);
  const R = models.DriverRecord; assert.equal((await R.findAll({ where: { driver_id: drv.id, kind: 'advance' } }))[0].status, 'paid');
});
test('editable FAQ/help files override the placeholders', () => {
  const M = require('../../src/support/DriverReference'); const f = require('../../resources/driver/faqs.json'); assert.deepEqual(M.faqs, f);
});
