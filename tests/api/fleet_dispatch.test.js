'use strict';
// Fleet <-> Dispatch integration: Dispatch rejects ineligible vehicles through its own API, and a delivered shipment feeds the vehicle's trip history.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
const D = require('../../src/services/Dispatch');
const V = require('../../src/services/VehicleFleet');

let server; let base; let csrf; const jar = {}; const ids = {};
const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
async function req(path, opts = {}) {
  const res = await fetch(base + path, { redirect: 'manual', ...opts, headers: { cookie: cookies(), ...(opts.headers || {}) } });
  for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
  return res;
}
const token = (html) => (/name="_token" value="([^"]+)"/.exec(html) || [])[1];
const urlform = (path, body) => req(path, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
const call = (prefix) => async (method, path, body) => {
  const isForm = body instanceof FormData;
  const r = await req(prefix + path, { method, body: body ? (isForm ? body : JSON.stringify(body)) : undefined, headers: { ...(isForm ? {} : { 'content-type': 'application/json' }), 'x-csrf-token': csrf, accept: 'application/json' } });
  const j = await r.json().catch(() => ({})); return { s: r.status, j, d: j.data };
};
const fl = call('/admin/vehicles-api'); const dp = call('/admin/dispatch-api');
const form = (o, file) => { const fd = new FormData(); for (const [k, v] of Object.entries(o)) fd.append(k, String(v)); if (file) fd.append('file', new Blob(['%PDF-1.4 ' + Math.random()], { type: 'application/pdf' }), file); return fd; };
const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
const stamp = Date.now().toString().slice(-6);
const q = (sql, rep) => models.sequelize.query(sql, { replacements: rep });
const now = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
let vid; let job;

test.before(async () => {
  await models.sequelize.authenticate(); await require('../../src/middleware/session').init();
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  const login = await (await req('/login')).text();
  let r = await urlform('/login', new URLSearchParams({ _token: token(login), email: 'admin@ashialogistics.com', password: 'Admin@12345' }).toString()); assert.equal(r.status, 302);
  const tf = await (await req('/2fa')).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf);
  await urlform('/2fa', `_token=${token(tf)}&${code[1].split('').map((d) => `code[]=${d}`).join('&')}`);
  csrf = /data-token="([^"]+)"/.exec(await (await req('/admin/fleet/fleet-dashboard')).text())[1];
  const t = now();
  await q("INSERT INTO transporters (code, name, status, created_at, updated_at) VALUES (:c, :n, 'Active', :t, :t)", { c: 'TRN-D' + stamp, n: 'Dispatch Test Transporter ' + stamp, t }); ids.tr = (await q('SELECT MAX(id) m FROM transporters'))[0][0].m;
  await q("INSERT INTO drivers (code, name, phone, status, licence_type, licence_expiry, verification_status, transporter_id, created_at, updated_at) VALUES (:c, :n, :p, 'Available', 'C', :e, 'Verified', :tr, :t, :t)", { c: 'DRV-D' + stamp, n: 'Dispatch Driver ' + stamp, p: '+2377' + stamp, e: day(500), tr: ids.tr, t }); ids.drv = (await q('SELECT MAX(id) m FROM drivers'))[0][0].m;
  await q("INSERT INTO customers (code, name, status, created_at, updated_at) VALUES (:c, :n, 'Active', :t, :t)", { c: 'CUS-D' + stamp, n: 'Dispatch Customer ' + stamp, t }).catch(() => q('INSERT INTO customers (code, name, created_at, updated_at) VALUES (:c, :n, :t, :t)', { c: 'CUS-D' + stamp, n: 'Dispatch Customer ' + stamp, t })); ids.cu = (await q('SELECT MAX(id) m FROM customers'))[0][0].m;
  await q("INSERT INTO bookings (number, customer_id, service, origin, destination, pickup_date, status, created_at, updated_at) VALUES (:n, :c, 'Road', 'Douala', 'Yaounde', :d, 'Approved', :t, :t)", { n: 'BK-D' + stamp, c: ids.cu, d: day(1), t }); ids.bk = (await q('SELECT MAX(id) m FROM bookings'))[0][0].m;
  await q("INSERT INTO shipments (number, booking_id, customer_id, service, origin, destination, status, cargo_description, created_at, updated_at) VALUES (:n, :b, :c, 'Road', 'Douala', 'Yaounde', 'Created', 'Test cargo', :t, :t)", { n: 'SH-D' + stamp, b: ids.bk, c: ids.cu, t }); ids.sh = (await q('SELECT MAX(id) m FROM shipments'))[0][0].m;
  await q("INSERT INTO dispatch_jobs (number, booking_id, shipment_id, customer_id, status, cargo_weight_kg, pickup_location, destination, pickup_date, expected_delivery_date, transporter_id, plan_start_at, plan_end_at, created_at, updated_at) VALUES (:n, :b, :s, :c, 'Awaiting Allocation', 5000, 'Douala', 'Yaounde', :d, :e, :tr, :ps, :pe, :t, :t)", { n: 'DJ-D' + stamp, b: ids.bk, s: ids.sh, c: ids.cu, d: day(1), e: day(2), tr: ids.tr, ps: day(1) + ' 08:00:00', pe: day(2) + ' 18:00:00', t }); job = (await q('SELECT MAX(id) m FROM dispatch_jobs'))[0][0].m;
  // a fully verified vehicle owned by the transporter
  r = await fl('POST', '/', form({ plate: `DSP-${stamp}-KD`, type: 'Flatbed 40T', category: 'Heavy Truck', manufacturer: 'Volvo', model: 'FH', year: 2021, country: 'Cameroon', fuel_type: 'Diesel', chassis_no: 'DCH' + stamp, reg_date: day(-100), reg_expiry: day(300), payload_kg: 20000, transporter_id: ids.tr, initial_odometer: 100 }, 'rc.pdf')); assert.equal(r.s, 201, JSON.stringify(r.j)); vid = r.d.id;
  for (const [type, extra] of [['Vehicle Insurance Policy', { provider: 'Allianz', policy_no: 'DP' + stamp }], ['Fitness Certificate', { doc_number: 'F1' }], ['National Permit', { doc_number: 'NP1' }], ['Vehicle Registration Certificate', {}]]) {
    r = await fl('POST', `/${vid}/documents`, form({ doc_type: type, expiry_date: day(300), ...extra }, 'd.pdf')); assert.equal(r.s, 201, JSON.stringify(r.j)); ids[type] = r.d.id; assert.equal((await fl('POST', `/documents/${r.d.id}/verify`)).s, 200);
  }
  r = await fl('POST', `/${vid}/activate`); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.equal(r.d.eligibility.eligible, true, r.d.eligibility.reasons.join('|'));
});
test.after(async () => {
  const x = (sql, rep) => q(sql, rep).catch(() => {});
  await x('DELETE FROM dispatch_assignments WHERE job_id=:j', { j: job }); await x('DELETE FROM dispatch_audits WHERE job_id=:j', { j: job }); await x('DELETE FROM dispatch_status_history WHERE job_id=:j', { j: job }); await x('DELETE FROM dispatch_jobs WHERE id=:j', { j: job });
  await x('DELETE FROM invoices WHERE shipment_id=:s', { s: ids.sh }); await x('DELETE FROM shipments WHERE id=:s', { s: ids.sh }); await x('DELETE FROM bookings WHERE id=:b', { b: ids.bk });
  for (const t of ['vehicle_expenses', 'vehicle_status_history', 'vehicle_documents', 'vehicle_assignments', 'vehicle_ownership_records', 'fuel_logs', 'maintenance_orders', 'driver_vehicle_assignments', 'fleet_notifications']) await x(`DELETE FROM ${t} WHERE vehicle_id=:v`, { v: vid });
  await x("DELETE FROM fleet_audit_logs WHERE entity='vehicle' AND entity_id=:v", { v: vid }); await x('DELETE FROM vehicles WHERE id=:v', { v: vid }); await x('DELETE FROM drivers WHERE id=:d', { d: ids.drv }); await x('DELETE FROM customers WHERE id=:c', { c: ids.cu }); await x('DELETE FROM transporters WHERE id=:t', { t: ids.tr });
  server.close(); await models.sequelize.close();
});

const tryAssign = () => dp('POST', `/${job}/assign-vehicle`, { vehicle_id: vid });
const reasons = (r) => JSON.stringify(r.j);

test('Dispatch refuses ineligible vehicles through its own API, then accepts once the fleet record is clean', async () => {
  // 1. expired insurance
  await q('UPDATE vehicles SET insurance_expiry=:d WHERE id=:v', { d: day(-3), v: vid }); await q("UPDATE vehicle_documents SET expiry_date=:d WHERE vehicle_id=:v AND doc_type='Vehicle Insurance Policy'", { d: day(-3), v: vid });
  let r = await tryAssign(); assert.equal(r.s, 422, reasons(r)); assert.match(reasons(r), /Insurance/);
  await V.sweep(true); r = await tryAssign(); assert.equal(r.s, 422); assert.match(reasons(r), /Compliance Hold|Insurance/);
  // renew insurance -> hold lifted
  r = await fl('POST', `/${vid}/documents`, form({ doc_type: 'Insurance Renewal', provider: 'AXA', policy_no: 'DR' + stamp, expiry_date: day(300) }, 'i.pdf')); assert.equal((await fl('POST', `/documents/${r.d.id}/verify`)).s, 200);
  assert.equal((await fl('GET', `/${vid}`)).d.status, 'Available');
  // 2. critical maintenance
  r = await fl('POST', `/${vid}/maintenance`, { category: 'Brake Maintenance', status: 'In Progress', issue: 'Brake failure', provider: 'W', odometer: 200, due_on: day(0) }); assert.equal(r.s, 201); const mid = r.d.id;
  r = await tryAssign(); assert.equal(r.s, 422, reasons(r)); assert.match(reasons(r), /Under Maintenance|critical|Maintenance/i);
  // 3. completed but not cleared -> still blocked; cleared -> recalculated eligible
  r = await fl('POST', `/maintenance/${mid}/complete`, form({ work_performed: 'Pads', odometer: 300, labour_cost: 1000, parts_cost: 2000, invoice_no: 'DI' + stamp })); assert.equal(r.s, 200, reasons(r));
  r = await tryAssign(); assert.equal(r.s, 422, 'still awaiting clearance');
  assert.equal((await fl('POST', `/maintenance/${mid}/clear`, { inspection_passed: true })).s, 200);
  r = await fl('GET', `/${vid}/eligibility?cargo_kg=5000`); assert.equal(r.d.eligible, true, r.d.reasons.join('|'));
  r = await fl('GET', `/${vid}/eligibility?cargo_kg=99999999`); assert.equal(r.d.eligible, false, 'payload capacity enforced');
  // 4. suspended
  assert.equal((await fl('POST', `/${vid}/suspend`, { reason: 'Audit' })).s, 200); r = await tryAssign(); assert.equal(r.s, 422); assert.match(reasons(r), /Suspended/);
  assert.equal((await fl('POST', `/${vid}/reactivate`, { reason: 'ok' })).s, 200);
  // 5. clean vehicle is accepted
  r = await tryAssign(); assert.equal(r.s, 200, reasons(r));
  assert.equal((await q('SELECT vehicle_id FROM dispatch_jobs WHERE id=:j', { j: job }))[0][0].vehicle_id, vid);
});

test('a second job cannot take the same vehicle in an overlapping window', async () => {
  const t = now();
  await q("INSERT INTO bookings (number, customer_id, service, origin, destination, pickup_date, status, created_at, updated_at) VALUES (:n, :c, 'Road', 'Douala', 'Yaounde', :d, 'Approved', :t, :t)", { n: 'BK-E' + stamp, c: ids.cu, d: day(1), t }); ids.bk2 = (await q('SELECT MAX(id) m FROM bookings'))[0][0].m;
  await q("INSERT INTO shipments (number, booking_id, customer_id, service, origin, destination, status, cargo_description, created_at, updated_at) VALUES (:n, :b, :c, 'Road', 'Douala', 'Yaounde', 'Created', 'Cargo 2', :t, :t)", { n: 'SH-E' + stamp, b: ids.bk2, c: ids.cu, t });
  const sid = (await q('SELECT MAX(id) m FROM shipments'))[0][0].m;
  await q("INSERT INTO dispatch_jobs (number, booking_id, shipment_id, customer_id, status, cargo_weight_kg, pickup_location, destination, pickup_date, expected_delivery_date, transporter_id, plan_start_at, plan_end_at, created_at, updated_at) VALUES (:n, :b, :s, :c, 'Awaiting Allocation', 1000, 'Douala', 'Yaounde', :d, :e, :tr, :ps, :pe, :t, :t)", { n: 'DJ-E' + stamp, b: ids.bk2, s: sid, c: ids.cu, d: day(1), e: day(2), tr: ids.tr, ps: day(1) + ' 09:00:00', pe: day(2) + ' 12:00:00', t });
  const job2 = (await q('SELECT MAX(id) m FROM dispatch_jobs'))[0][0].m;
  const r = await dp('POST', `/${job2}/assign-vehicle`, { vehicle_id: vid }); assert.equal(r.s, 422, reasons(r)); assert.match(reasons(r), /already|allocated|overlap|conflict|assigned/i);
  await q('DELETE FROM dispatch_jobs WHERE id=:j', { j: job2 }); await q('DELETE FROM shipments WHERE id=:s', { s: sid }); await q('DELETE FROM bookings WHERE id=:b', { b: ids.bk2 });
});

test('a delivered shipment completes the dispatch, frees the vehicle and feeds trips, utilisation and revenue', async () => {
  await q("UPDATE dispatch_jobs SET status='Dispatched', plan_start_at=:ps, plan_end_at=:pe, completed_at=NULL WHERE id=:j", { ps: day(-1) + ' 08:00:00', pe: day(0) + ' 18:00:00', j: job });
  await q("UPDATE vehicles SET status='On Trip' WHERE id=:v", { v: vid }); await q("UPDATE shipments SET status='Delivered', delivered_at=:t WHERE id=:s", { t: now(), s: ids.sh });
  await q("INSERT INTO invoices (number, customer_id, shipment_id, issued_on, due_on, amount, created_at, updated_at) VALUES (:n, :c, :s, :a, :b, 250000, :t, :t)", { n: 'INV-D' + stamp, c: ids.cu, s: ids.sh, a: day(0), b: day(30), t: now() });
  assert.ok(await D.sync() >= 1, 'dispatch auto-completes on delivery');
  assert.equal((await q('SELECT status FROM dispatch_jobs WHERE id=:j', { j: job }))[0][0].status, 'Completed');
  let r = await fl('GET', `/${vid}`); assert.notEqual(r.d.status, 'On Trip', 'vehicle availability recalculated after trip'); assert.equal(r.d.status, 'Available');
  r = await fl('GET', `/${vid}/trips`); assert.equal(r.d.length, 1); assert.equal(r.d[0].status, 'Completed'); assert.equal(Number(r.d[0].revenue), 250000);
  r = await fl('GET', `/${vid}/performance?period=weekly`); assert.equal(r.d.completed_trips, 1); assert.equal(r.d.total_trips, 1); assert.ok(r.d.active_days >= 1 && r.d.utilization_rate > 0, 'utilisation updated'); assert.equal(r.d.revenue, 250000);
  r = await fl('GET', '/reports/trips'); assert.ok(r.d.rows.some((x) => x.plate.startsWith('DSP-' + stamp)));
});
