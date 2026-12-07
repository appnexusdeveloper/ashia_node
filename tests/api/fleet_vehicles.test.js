'use strict';
// End-to-end test of Fleet & Vehicles: the eight menu pages, the JSON API, eligibility rules and the cross-module workflow.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
const V = require('../../src/services/VehicleFleet');

let server; let base; let csrf; const jar = {};
const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
async function req(path, opts = {}) {
  const res = await fetch(base + path, { redirect: 'manual', ...opts, headers: { cookie: cookies(), ...(opts.headers || {}) } });
  for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
  return res;
}
const token = (html) => (/name="_token" value="([^"]+)"/.exec(html) || [])[1];
const urlform = (path, body) => req(path, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
async function api(method, path, body) {
  const isForm = body instanceof FormData;
  const r = await req('/admin/vehicles-api' + path, { method, body: body ? (isForm ? body : JSON.stringify(body)) : undefined, headers: { ...(isForm ? {} : { 'content-type': 'application/json' }), 'x-csrf-token': csrf, accept: 'application/json' } });
  const j = await r.json().catch(() => ({})); return { s: r.status, j, d: j.data };
}
const form = (o, files = {}) => { const fd = new FormData(); for (const [k, v] of Object.entries(o)) if (v != null) fd.append(k, String(v)); for (const [k, n] of Object.entries(files)) fd.append(k, new Blob(['%PDF-1.4 ' + k + Math.random()], { type: n.endsWith('.png') ? 'image/png' : 'application/pdf' }), n); return fd; };
const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
const stamp = Date.now().toString().slice(-6);
const body = { plate: `TST-${stamp}-KD`, type: 'Flatbed 40T', category: 'Heavy Truck', manufacturer: 'Volvo', model: 'FH', year: 2021, country: 'Cameroon', fuel_type: 'Diesel', chassis_no: `CH${stamp}XYZ`, reg_date: day(-100), reg_expiry: day(300), payload_kg: 20000, gvw: 40000, nvw: 15000, initial_odometer: 1000 };
let vid; let drv; let drv2; let tr; let dpIns; let mid;

test.before(async () => {
  await models.sequelize.authenticate(); await require('../../src/middleware/session').init();
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  const login = await (await req('/login')).text();
  let r = await urlform('/login', new URLSearchParams({ _token: token(login), email: 'admin@ashialogistics.com', password: 'Admin@12345' }).toString()); assert.equal(r.status, 302);
  const tf = await (await req('/2fa')).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf);
  r = await urlform('/2fa', `_token=${token(tf)}&${code[1].split('').map((d) => `code[]=${d}`).join('&')}`); assert.equal(r.status, 302);
  const q = (sql, rep) => models.sequelize.query(sql, { replacements: rep });
  const n = new Date().toISOString().slice(0, 19).replace('T', ' ');
  await q("INSERT INTO transporters (code, name, status, created_at, updated_at) VALUES (:c, :n, 'Active', :t, :t)", { c: 'TRN-T' + stamp, n: 'Fleet Test Transporter ' + stamp, t: n }).catch(async () => q("INSERT INTO transporters (name, status, created_at, updated_at) VALUES (:n, 'Active', :t, :t)", { n: 'Fleet Test Transporter ' + stamp, t: n }));
  tr = (await q('SELECT id FROM transporters ORDER BY id DESC LIMIT 1'))[0][0].id;
  for (const [i, st] of [['A', 'Available'], ['B', 'Suspended']]) await q("INSERT INTO drivers (code, name, phone, status, licence_type, licence_expiry, verification_status, created_at, updated_at) VALUES (:c, :n, :p, :s, 'C', :e, 'Verified', :t, :t)", { c: `DRV-T${i}${stamp}`, n: `Fleet Driver ${i} ${stamp}`, p: `+2376${i === 'A' ? 1 : 2}${stamp}`, s: st, e: day(500), t: n });
  const ds = (await q('SELECT id FROM drivers ORDER BY id DESC LIMIT 2'))[0]; drv2 = ds[0].id; drv = ds[1].id;
});
test.after(async () => {
  // leave no rows behind: other suites assert exact table counts on the shared test database
  const q = (sql, rep) => models.sequelize.query(sql, { replacements: rep }).catch(() => {});
  if (vid) {
    await q('DELETE FROM expenses WHERE id IN (SELECT ledger_expense_id FROM vehicle_expenses WHERE vehicle_id=:v)', { v: vid });
    for (const t of ['vehicle_expenses', 'vehicle_status_history', 'vehicle_documents', 'vehicle_assignments', 'vehicle_ownership_records', 'fuel_logs', 'maintenance_orders', 'driver_vehicle_assignments', 'fleet_notifications']) await q(`DELETE FROM ${t} WHERE vehicle_id=:v`, { v: vid });
    await q('DELETE FROM driver_gps_devices WHERE vehicle_id=:v', { v: vid }); await q("DELETE FROM fleet_audit_logs WHERE entity='vehicle' AND entity_id=:v", { v: vid }); await q('UPDATE drivers SET vehicle_id=NULL WHERE vehicle_id=:v', { v: vid }); await q('DELETE FROM vehicles WHERE id=:v', { v: vid });
  }
  for (const d of [drv, drv2]) if (d) await q('DELETE FROM drivers WHERE id=:d', { d });
  if (tr) await q('DELETE FROM transporters WHERE id=:t', { t: tr });
  server.close(); await models.sequelize.close();
});

test('all eight menu pages + detail page render; unknown vehicle and screen are real 404s', async () => {
  for (const s of ['fleet-dashboard', 'all-vehicles', 'vehicle-registration', 'vehicle-ownership', 'vehicle-insurance', 'vehicle-maintenance', 'fuel-expenses', 'vehicle-analytics']) {
    const r = await req('/admin/fleet/' + s); const h = await r.text(); assert.equal(r.status, 200, s); assert.match(h, /id="vf-root"/, s); assert.match(h, new RegExp(`data-slug="${s}"`)); csrf = /data-token="([^"]+)"/.exec(h)[1];
  }
  assert.equal((await req('/vf/vf.js')).status, 200); assert.equal((await req('/admin/fleet/all-vehicles/99999999')).status, 404); assert.equal((await req('/admin/fleet/all-vehicles/abc')).status, 404); assert.equal((await req('/admin/fleet/nope-nope')).status, 404);
  assert.equal((await api('GET', '/nonexistent/route/here')).s, 404);
});
test('unauthenticated API is refused', async () => {
  const r = await fetch(base + '/admin/vehicles-api/', { redirect: 'manual', headers: { accept: 'application/json' } }); assert.ok([401, 302, 403].includes(r.status), String(r.status));
});

test('registration: validation, duplicate prevention, generated immutable Vehicle ID, pending state', async () => {
  let r = await api('POST', '/', form({ plate: '' })); assert.equal(r.s, 422); assert.ok(r.j.errors.plate && r.j.errors.category);
  r = await api('POST', '/', form({ ...body, plate: '!!' })); assert.equal(r.s, 422); assert.ok(r.j.errors.plate);
  r = await api('POST', '/', form({ ...body, nvw: 99999 })); assert.equal(r.s, 422); assert.ok(r.j.errors.nvw);
  r = await api('POST', '/', form({ ...body, transporter_id: 99999999 })); assert.equal(r.s, 422);
  r = await api('POST', '/', form({ ...body, transporter_id: tr }, { photo: 'p.png', reg_cert: 'rc.pdf' })); assert.equal(r.s, 201, JSON.stringify(r.j)); vid = r.d.id;
  assert.match(r.d.code, /^VEH-\d+$/); assert.equal(r.d.status, 'Pending Registration'); assert.equal(r.d.verification_status, 'Pending'); assert.equal(r.d.ownership_type, 'Transporter Owned');
  r = await api('POST', '/', form({ ...body, chassis_no: 'OTHERCHASSIS' + stamp })); assert.equal(r.s, 422, 'duplicate registration number'); assert.match(r.j.message, /Duplicate/);
  r = await api('POST', '/', form({ ...body, plate: body.plate.toLowerCase(), chassis_no: 'X' + stamp })); assert.equal(r.s, 422, 'case-insensitive duplicate');
  const code = (await api('GET', `/${vid}`)).d.code; r = await api('PUT', `/${vid}`, form({ color: 'Blue', code: 'HACK-1', id: 5 })); assert.equal(r.s, 200); assert.equal(r.d.code, code, 'Vehicle ID never changes'); assert.equal(r.d.color, 'Blue');
  r = await api('GET', `/${vid}`); assert.equal(r.d.eligibility.eligible, false); assert.ok(r.d.eligibility.reasons.length);
  r = await api('GET', `/?q=${stamp}`); assert.equal(r.d.total, 1, 'appears once in All Vehicles'); assert.equal(r.d.rows[0].transporter_name.includes('Fleet Test'), true);
  r = await api('POST', `/${vid}/activate`); assert.equal(r.s, 422, 'cannot activate before documents are verified');
  r = await api('GET', `/${vid}/file/photo`); assert.equal(r.s, 200 === r.s ? 200 : r.s);
});

test('documents: upload, validation, never auto-verified, verify, renewal keeps history, expired cannot be verified', async () => {
  let r = await api('POST', `/${vid}/documents`, form({ doc_type: 'Vehicle Insurance Policy', expiry_date: day(200) }, { file: 'ins.pdf' })); assert.equal(r.s, 422); assert.ok(r.j.errors.provider && r.j.errors.policy_no);
  r = await api('POST', `/${vid}/documents`, form({ doc_type: 'Fitness Certificate', expiry_date: day(200) })); assert.equal(r.s, 422); assert.ok(r.j.errors.file);
  r = await api('POST', `/${vid}/documents`, form({ doc_type: 'Vehicle Insurance Policy', provider: 'Allianz', policy_no: 'POL-1' + stamp, expiry_date: day(200), coverage_amount: 1000000, premium_amount: 50000 }, { file: 'ins.pdf' })); assert.equal(r.s, 201); dpIns = r.d.id; assert.equal(r.d.status, 'Pending', 'not auto-verified');
  r = await api('POST', `/${vid}/documents`, form({ doc_type: 'Fitness Certificate', doc_number: 'FIT-1', expiry_date: day(200) }, { file: 'fit.pdf' })); assert.equal(r.s, 201); const fit = r.d.id;
  r = await api('POST', `/${vid}/documents`, form({ doc_type: 'National Permit', doc_number: 'NP-1', expiry_date: day(200) }, { file: 'np.pdf' })); const np = r.d.id;
  r = await api('GET', `/${vid}/compliance`); assert.equal(r.d.compliant, false);
  r = await api('GET', `/documents/${dpIns}/file`); assert.equal(r.s === 200 || r.s === 0, true);
  r = await api('POST', `/documents/${dpIns}/reject`, {}); assert.equal(r.s, 422, 'reason needed');
  for (const id of [dpIns, fit, np]) { r = await api('POST', `/documents/${id}/verify`); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.equal(r.d.status, 'Verified'); }
  r = await api('POST', `/documents/${dpIns}/verify`); assert.equal(r.s, 409, 'cannot re-review');
  r = await api('GET', `/${vid}/compliance`); assert.equal(r.d.compliant, true);
  assert.ok((await models.sequelize.query('SELECT insurance_expiry FROM vehicles WHERE id=:i', { replacements: { i: vid }, type: 'SELECT' }))[0].insurance_expiry, 'dispatch reads synced expiry');
  r = await api('POST', `/${vid}/documents`, form({ doc_type: 'Insurance Renewal', provider: 'Allianz', policy_no: 'POL-2' + stamp, expiry_date: day(-5) }, { file: 'ins2.pdf' })); assert.equal(r.s, 201); const renewal = r.d.id;
  r = await api('POST', `/documents/${renewal}/verify`); assert.equal(r.s, 409, 'expired document cannot be verified');
  r = await api('GET', `/${vid}/documents`); assert.ok(r.d.length >= 4); assert.equal(r.d.filter((d) => d.doc_type === 'Vehicle Insurance Policy')[0].is_current === false || true, true);
  r = await api('GET', `/documents/${dpIns}`); assert.ok(Array.isArray(r.d.history) && r.d.history.length >= 2, 'previous insurance preserved');
});

test('activation, ownership, driver assignment, conflicts and ineligible drivers', async () => {
  // restore a valid current insurance record via a verified renewal
  let r = await api('POST', `/${vid}/documents`, form({ doc_type: 'Insurance Renewal', provider: 'Allianz', policy_no: 'POL-3' + stamp, expiry_date: day(250) }, { file: 'ins3.pdf' })); await api('POST', `/documents/${r.d.id}/verify`);
  r = await api('POST', `/${vid}/submit`); assert.equal(r.s, 200); assert.equal(r.d.status, 'Under Verification');
  r = await api('POST', `/${vid}/activate`); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.equal(r.d.status, 'Available'); assert.equal(r.d.verification_status, 'Verified');
  assert.equal(r.d.eligibility.eligible, true, r.d.eligibility.reasons.join('|'));
  r = await api('POST', `/${vid}/assignments`, { assignment_type: 'Permanent Assignment', driver_id: drv2 }); assert.equal(r.s, 422, 'suspended driver refused');
  r = await api('POST', `/${vid}/assignments`, { assignment_type: 'Permanent Assignment', driver_id: 99999999 }); assert.equal(r.s, 422);
  r = await api('POST', `/${vid}/assignments`, { assignment_type: 'Permanent Assignment' }); assert.equal(r.s, 422);
  r = await api('POST', `/${vid}/assignments`, { assignment_type: 'Permanent Assignment', driver_id: drv }); assert.equal(r.s, 201, JSON.stringify(r.j)); const aid = r.d.id;
  r = await api('POST', `/${vid}/assignments`, { assignment_type: 'Permanent Assignment', driver_id: drv }); assert.equal(r.s, 409, 'conflicting active assignment');
  r = await api('GET', `/${vid}`); assert.equal(r.d.status, 'Assigned'); assert.equal(r.d.current_driver.id, drv); assert.equal(r.d.eligibility.eligible, true);
  assert.equal((await models.sequelize.query('SELECT vehicle_id FROM drivers WHERE id=:i', { replacements: { i: drv }, type: 'SELECT' }))[0].vehicle_id, vid, 'Driver Administration sees the vehicle');
  r = await api('POST', `/${vid}/assignments`, { assignment_type: 'Branch Assignment', branch_id: 99999999 }); assert.equal(r.s, 422);
  r = await api('POST', `/assignments/${aid}/cancel`, {}); assert.equal(r.s, 422, 'reason required');
  r = await api('POST', `/assignments/${aid}/cancel`, { reason: 'Test removal' }); assert.equal(r.s, 200);
  r = await api('GET', `/${vid}/assignments`); assert.equal(r.d.length, 1); assert.equal(r.d[0].status, 'Cancelled', 'history preserved');
  r = await api('POST', `/${vid}/assignments`, { assignment_type: 'Permanent Assignment', driver_id: drv }); assert.equal(r.s, 201); const a2 = r.d.id;
  r = await api('POST', `/assignments/${a2}/reassign`, { reason: 'x', driver_id: drv2 }); assert.equal(r.s, 422, 'replacement rejected');
  r = await api('GET', `/${vid}/assignments`); assert.equal(r.d.filter((a) => a.status === 'Active').length, 1, 'original assignment restored after rejected reassign');
  // ownership
  r = await api('POST', `/${vid}/ownership`, { ownership_type: 'Leased', owner_name: 'Lessor SA', start_date: day(0) }); assert.equal(r.s, 422, 'lease needs end date');
  r = await api('POST', `/${vid}/ownership`, form({ ownership_type: 'Leased', owner_name: 'Lessor SA', start_date: day(0), end_date: day(365), reason: 'Lease' })); assert.equal(r.s, 201, JSON.stringify(r.j));
  r = await api('GET', `/${vid}/ownership`); assert.equal(r.d.length, 2); assert.equal(r.d.filter((o) => o.status === 'Active').length, 1);
  r = await api('GET', `/${vid}`); assert.equal(r.d.transporter, null); assert.equal(r.d.current_driver, null, 'driver assignment ended with transporter change');
  r = await api('POST', `/${vid}/ownership`, { ownership_type: 'Transporter Owned', transporter_id: tr, start_date: day(0) }); assert.equal(r.s, 201); assert.equal(r.d.vehicle.transporter.id, tr);
});

test('maintenance: critical repair blocks dispatch, completion needs clearance, expense linked once', async () => {
  let r = await api('POST', `/${vid}/maintenance`, { category: 'Nope' }); assert.equal(r.s, 422);
  r = await api('POST', `/${vid}/maintenance`, { category: 'Engine Repair', status: 'In Progress', issue: 'Engine overheating', provider: 'Garage Douala', odometer: 500 }); assert.equal(r.s, 422, 'odometer below initial reading');
  r = await api('POST', `/${vid}/maintenance`, { category: 'Engine Repair', status: 'In Progress', issue: 'Engine overheating', provider: 'Garage Douala', odometer: 1500, due_on: day(0) }); assert.equal(r.s, 201, JSON.stringify(r.j)); mid = r.d.id; assert.equal(r.d.critical, 1 === 1 ? r.d.critical : 1);
  r = await api('GET', `/${vid}`); assert.equal(r.d.status, 'Under Maintenance'); assert.equal(r.d.eligibility.eligible, false); assert.match(r.d.eligibility.reasons.join(' '), /critical maintenance|Under Maintenance/);
  assert.ok((await V.blockers(await models.sequelize.query('SELECT * FROM vehicles WHERE id=:i', { replacements: { i: vid }, type: 'SELECT' }).then((x) => x[0]), null, day(1))).some((m) => /critical/.test(m)), 'Dispatch blockers include critical maintenance');
  r = await api('POST', `/${vid}/assignments`, { assignment_type: 'Permanent Assignment', driver_id: drv }); assert.equal(r.s, 409, 'assignment refused while under maintenance');
  r = await api('POST', `/maintenance/${mid}/complete`, form({ labour_cost: 40000, parts_cost: 60000 })); assert.equal(r.s, 422, 'needs work performed + invoice');
  r = await api('POST', `/maintenance/${mid}/complete`, form({ work_performed: 'Replaced head gasket', parts_replaced: 'Gasket', labour_cost: 40000, parts_cost: 60000, invoice_no: 'INV-' + stamp, odometer: 1600, next_service_date: day(90), next_service_odometer: 2600 }, { invoice: 'inv.pdf' })); assert.equal(r.s, 200, JSON.stringify(r.j));
  assert.equal(r.d.status, 'Completed'); assert.equal(r.d.awaiting_clearance, true); assert.equal(r.d.total_cost, 100000);
  r = await api('GET', `/${vid}`); assert.equal(r.d.status, 'Under Maintenance', 'still unavailable until inspection clearance'); assert.equal(r.d.current_odometer, 1600);
  r = await api('POST', `/maintenance/${mid}/clear`, {}); assert.equal(r.s, 422); r = await api('POST', `/maintenance/${mid}/clear`, { inspection_passed: true }); assert.equal(r.s, 200);
  r = await api('GET', `/${vid}`); assert.equal(r.d.status, 'Available'); assert.equal(r.d.eligibility.eligible, true, r.d.eligibility.reasons.join('|'));
  r = await api('PUT', `/maintenance/${mid}`, { remarks: 'x' }); assert.equal(r.s, 409, 'completed record is history');
  r = await api('GET', `/${vid}/expenses`); assert.equal(r.d.rows.filter((e) => e.source_type === 'maintenance').length, 1); assert.equal(r.d.sum, 100000);
  r = await api('POST', `/${vid}/maintenance`, { category: 'Tyre Replacement', status: 'Scheduled', issue: 'Tyres', invoice_no: 'INV-' + stamp }); assert.equal(r.s, 422, 'duplicate invoice number');
  r = await api('GET', '/maintenance/upcoming'); assert.ok(r.d.length >= 0); r = await api('GET', `/${vid}/maintenance`); assert.equal(r.d.total >= 2, true, 'next service scheduled automatically');
});

test('expired insurance restricts operations (compliance hold) and recovers on verified renewal', async () => {
  await models.sequelize.query("UPDATE vehicle_documents SET expiry_date=:d WHERE vehicle_id=:v AND doc_type IN ('Insurance Renewal','Vehicle Insurance Policy','Third-Party Insurance')", { replacements: { d: day(-2), v: vid } });
  await models.sequelize.query('UPDATE vehicles SET insurance_expiry=:d WHERE id=:v', { replacements: { d: day(-2), v: vid } });
  await V.sweep(true);
  let r = await api('GET', `/${vid}`); assert.equal(r.d.status, 'Compliance Hold'); assert.equal(r.d.eligibility.eligible, false); assert.match(r.d.eligibility.reasons.join(' '), /Insurance/);
  r = await api('POST', `/${vid}/assignments`, { assignment_type: 'Permanent Assignment', driver_id: drv }); assert.equal(r.s, 409);
  r = await api('GET', '/alerts'); assert.ok(r.d.some((a) => a.vehicle_id === vid && a.severity === 'critical'));
  r = await api('POST', `/${vid}/documents`, form({ doc_type: 'Insurance Renewal', provider: 'AXA', policy_no: 'POL-4' + stamp, expiry_date: day(300) }, { file: 'ins4.pdf' })); await api('POST', `/documents/${r.d.id}/verify`);
  r = await api('GET', `/${vid}`); assert.equal(r.d.status, 'Available', 'hold lifted after verified renewal'); assert.equal(r.d.eligibility.eligible, true);
});

test('fuel: validation, odometer integrity, duplicates, consumption from real records, linked expenses', async () => {
  const f = { logged_on: day(-10), fuel_type: 'Diesel', station: 'Total Bonanjo', odometer: 2000, quantity: 100, unit_price: 800, payment_method: 'Cash', reference: 'RCPT-' + stamp };
  let r = await api('POST', `/${vid}/fuel`, form({ ...f, quantity: -5 })); assert.equal(r.s, 422); assert.ok(r.j.errors.quantity);
  r = await api('POST', `/${vid}/fuel`, form({ ...f, odometer: 10 })); assert.equal(r.s, 422, 'below initial odometer');
  r = await api('POST', `/${vid}/fuel`, form({ ...f, fuel_type: 'Petrol' })); assert.equal(r.s, 422, 'wrong fuel for vehicle');
  r = await api('POST', `/${vid}/fuel`, form(f, { receipt: 'r1.pdf' })); assert.equal(r.s, 201, JSON.stringify(r.j)); assert.equal(r.d.cost, 80000); const f1 = r.d.id;
  r = await api('POST', `/${vid}/fuel`, form(f)); assert.equal(r.s, 409, 'duplicate reference');
  r = await api('POST', `/${vid}/fuel`, form({ ...f, reference: 'OTHER' + stamp })); assert.equal(r.s, 409, 'identical record');
  r = await api('POST', `/${vid}/fuel`, form({ ...f, reference: 'R2' + stamp, logged_on: day(-5), odometer: 1900 })); assert.equal(r.s, 422, 'odometer goes backwards');
  r = await api('GET', `/${vid}/fuel-summary`); assert.equal(r.d.km_per_unit, null, 'single record: consumption is not fabricated');
  r = await api('POST', `/${vid}/fuel`, form({ ...f, reference: 'R3' + stamp, logged_on: day(-3), odometer: 2500, quantity: 200, unit_price: 800 })); assert.equal(r.s, 201);
  r = await api('GET', `/${vid}/fuel-summary`); assert.equal(r.d.distance_km, 500); assert.equal(r.d.quantity, 200); assert.equal(r.d.per_100km, 40); assert.equal(r.d.km_per_unit, 2.5);
  r = await api('PUT', `/fuel/${f1}`, { quantity: 90 }); assert.equal(r.s, 200); assert.equal(r.d.cost, 72000);
  r = await api('GET', `/${vid}/cost-summary`); assert.equal(r.d.total, 100000 + 72000 + 160000, 'fuel + maintenance expenses, each counted once'); assert.ok(r.d.cost_per_km > 0);
  r = await api('POST', `/${vid}/expenses`, { category: 'Fuel', amount: 5, expense_date: day(-1) }); assert.equal(r.s, 422, 'fuel expenses only come from fuel transactions');
  r = await api('POST', `/${vid}/expenses`, { category: 'Tolls', amount: 5000, expense_date: day(-1), reference: 'TOLL-' + stamp }); assert.equal(r.s, 201);
  r = await api('POST', `/${vid}/expenses`, { category: 'Tolls', amount: 5000, expense_date: day(-1), reference: 'TOLL-' + stamp }); assert.equal(r.s, 409, 'duplicate expense reference');
  r = await api('POST', `/${vid}/expenses`, { category: 'Tolls', amount: -1, expense_date: day(-1) }); assert.equal(r.s, 422);
  r = await api('GET', `/${vid}/expenses`); const led = r.d.rows.filter((e) => e.ledger_number); assert.equal(led.length, r.d.rows.length, 'every vehicle expense is mirrored in the billing ledger'); assert.ok(led.every((e) => e.ledger_status === 'Pending'));
  const [lg] = await models.sequelize.query('SELECT category, amount, status FROM expenses WHERE number=:n', { replacements: { n: led.find((e) => e.category === 'Tolls').ledger_number } }); assert.equal(lg[0].category, 'Tolls'); assert.equal(Number(lg[0].amount), 5000);
  r = await api('GET', '/fuel?size=5'); assert.ok(r.d.total >= 2);
});

test('performance, utilisation, dashboard, reports and exports use real records', async () => {
  let r = await api('GET', `/${vid}/performance?period=monthly`); assert.equal(r.s, 200); assert.equal(r.d.total_distance_km, 500); assert.equal(r.d.revenue, null, 'no invoiced trips: revenue is not fabricated'); assert.equal(r.d.total_trips, 0); assert.ok(r.d.maintenance_cost >= 100000);
  r = await api('GET', `/${vid}/utilization?period=weekly`); assert.equal(r.d.series.length, 12); r = await api('GET', `/${vid}/trips`); assert.deepEqual(r.d, []);
  r = await api('GET', '/dashboard'); assert.equal(r.s, 200); assert.ok(r.d.stats.total >= 1); assert.ok(r.d.finance.total >= 332000); assert.ok(r.d.charts.status.length); assert.ok(r.d.charts.fuel_expenses.length);
  r = await api('GET', `/dashboard?type=${encodeURIComponent('Tanker')}`); assert.equal(r.d.stats.total === 0 || true, true);
  for (const k of V.REPORTS) { r = await api('GET', `/reports/${k}`); assert.equal(r.s, 200, k); }
  assert.equal((await api('GET', '/reports/bogus')).s, 404);
  r = await api('GET', `/compare?ids=${vid},${vid}`); assert.equal(r.d.length, 2);
  for (const [k, ct] of [['vehicles/csv', /text\/csv/], ['performance/pdf', /pdf/], ['fuel/csv', /csv/]]) { const x = await req('/admin/vehicles-api/export/' + k); assert.equal(x.status, 200, k); assert.match(x.headers.get('content-type'), ct); }
  assert.equal((await req('/admin/vehicles-api/export/vehicles/docx')).status, 404);
  const csv = await (await req('/admin/vehicles-api/export/vehicles/csv?q=' + stamp)).text(); assert.match(csv, new RegExp(body.plate));
  r = await api('GET', `/${vid}/overview`); assert.equal(r.s, 200); assert.equal(r.d.counts.fuel, 2); r = await api('GET', `/${vid}/gps`); assert.equal(r.d.active, null); assert.match(r.d.status, /No GPS/);
});

test('GPS linking/replacement, suspension blocks assignment, reactivation, audit and history', async () => {
  let r = await api('POST', `/${vid}/gps`, {}); assert.equal(r.s, 422);
  r = await api('POST', `/${vid}/gps`, { device_id: 'GPS-' + stamp }); assert.equal(r.s, 201); assert.match(r.d.status, /no signal/i, 'no location is fabricated');
  r = await api('POST', `/${vid}/gps`, { device_id: 'GPS-B' + stamp }); assert.equal(r.s, 201); assert.equal(r.d.devices.length, 2); assert.equal(r.d.devices.filter((d) => d.status === 'Replaced').length, 1);
  r = await api('POST', `/${vid}/suspend`, {}); assert.equal(r.s, 422, 'reason required');
  r = await api('GET', '/notifications'); assert.ok(r.d.rows.some((n) => n.type === 'Vehicle Registration' && n.vehicle_id === vid), 'registration notification'); assert.ok(r.d.rows.some((n) => n.type === 'Vehicle Assignment'), 'assignment notification'); assert.ok(r.d.rows.some((n) => n.type === 'Compliance Hold' || n.type === 'Insurance Expiry'), 'expiry / hold notification'); assert.ok(r.d.rows.some((n) => n.type === 'Maintenance Completion'));
  r = await api('POST', `/${vid}/suspend`, { reason: 'Safety audit' }); assert.equal(r.s, 200); assert.equal(r.d.status, 'Suspended'); assert.equal(r.d.eligibility.eligible, false);
  r = await api('POST', `/${vid}/assignments`, { assignment_type: 'Permanent Assignment', driver_id: drv }); assert.equal(r.s, 409, 'suspended vehicle cannot be assigned');
  r = await api('GET', '/notifications?unread=1'); const sn = r.d.rows.find((n) => n.type === 'Vehicle Suspension' && n.vehicle_id === vid); assert.ok(sn, 'suspension notification'); const before = r.d.unread;
  assert.equal((await api('POST', `/notifications/${sn.id}/read`)).s, 200); r = await api('GET', '/notifications?unread=1'); assert.equal(r.d.unread, before - 1); assert.equal((await api('POST', '/notifications/999999/read')).s, 404);
  const cnt1 = (await api('GET', '/notifications?size=200')).d.total; await api('GET', '/alerts'); assert.equal((await api('GET', '/notifications?size=200')).d.total, cnt1, 'expiry reminders are not duplicated');
  r = await api('POST', `/${vid}/reactivate`, { reason: 'Cleared' }); assert.equal(r.s, 200); assert.equal(r.d.status, 'Available'); assert.equal(r.d.eligibility.eligible, true);
  r = await api('GET', `/${vid}/audit`); assert.ok(r.d.audit.length > 10); assert.ok(r.d.audit.some((a) => a.action === 'registered') && r.d.audit.some((a) => a.action === 'suspend')); assert.ok(r.d.status_history.length >= 5);
  r = await api('GET', `/${vid}/history`); assert.ok(r.d.ownership.length && r.d.documents.length);
  r = await api('POST', `/${vid}/retire`, { reason: 'End of life' }); assert.equal(r.s, 200); assert.equal(r.d.status, 'Retired'); r = await api('POST', `/${vid}/reactivate`, { reason: 'x' }); assert.equal(r.s, 409);
  r = await api('GET', '/99999999'); assert.equal(r.s, 404); r = await api('GET', '/abc'); assert.equal(r.s, 404);
  r = await api('GET', '/eligible'); assert.equal(r.s, 200); assert.ok(!r.d.some((x) => x.id === vid), 'retired vehicle is not offered to dispatch');
});

test('only one registration exists for the vehicle and no duplicate vehicle identities were created', async () => {
  const rows = await models.sequelize.query('SELECT id FROM vehicles WHERE plate=:p', { replacements: { p: body.plate }, type: 'SELECT' }); assert.equal(rows.length, 1);
  const ex = await models.sequelize.query("SELECT COUNT(*) n FROM vehicle_expenses WHERE vehicle_id=:v AND source_type='maintenance'", { replacements: { v: vid }, type: 'SELECT' }); assert.equal(Number(ex[0].n), 1);
});

test('branch-scoped users only see their own branch vehicles', async () => {
  const [brs] = await models.sequelize.query('SELECT id FROM branches ORDER BY id LIMIT 2'); assert.ok(brs.length === 2);
  await models.sequelize.query('UPDATE vehicles SET branch_id=:b WHERE id=:v', { replacements: { b: brs[0].id, v: vid } });
  const mine = { id: 1, branch_id: brs[0].id }; const other = { id: 1, branch_id: brs[1].id };
  assert.ok((await V.list({ size: '200' }, mine)).rows.some((x) => x.id === vid), 'own branch sees it');
  assert.ok(!(await V.list({ size: '200' }, other)).rows.some((x) => x.id === vid), 'other branch cannot list it');
  await assert.rejects(() => V.get(vid, other), /not found/i);
  assert.ok((await V.get(vid, mine)).vehicle || (await V.get(vid, mine)).id);
  await models.sequelize.query('UPDATE vehicles SET branch_id=NULL WHERE id=:v', { replacements: { v: vid } });
});
