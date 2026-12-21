'use strict';
// End-to-end test of Driver Administration: pages, JSON API, onboarding → verification → activation → dispatch assignment → suspension → reinstatement.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
const sq = models.sequelize;

let server; let base;
const stamp = Date.now().toString().slice(-6);
const today = () => new Date().toISOString().slice(0, 10);
const plus = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
const now = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const q = (sql, r = {}) => sq.query(sql, { replacements: r, type: 'SELECT' });
const ins = async (table, row) => { row = { created_at: now(), updated_at: now(), ...row }; const k = Object.keys(row); await sq.query(`INSERT INTO ${table} (${k.join(',')}) VALUES (${k.map((x) => ':' + x).join(',')})`, { replacements: row }); return Number((await q(`SELECT MAX(id) n FROM ${table}`))[0].n); };
const onDuty = (id) => ins('driver_records', { driver_id: id, kind: 'availability', status: 'Online', data: JSON.stringify({ online: true }) });   // drivers must be on duty to be assigned (same rule as the app)

function client() {
  const jar = {}; let csrf;
  const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  const req = async (path, opts = {}) => { const res = await fetch(base + path, { redirect: 'manual', ...opts, headers: { cookie: cookies(), ...(opts.headers || {}) } }); for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); } return res; };
  const token = (html) => (/name="_token" value="([^"]+)"/.exec(html) || [])[1];
  const form = (path, body) => req(path, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  const c = { req, jar };
  c.login = async (email, password) => {
    const login = await (await req('/login')).text(); let r = await form('/login', new URLSearchParams({ _token: token(login), email, password }).toString()); assert.equal(r.status, 302);
    const tf = await (await req('/2fa')).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf); r = await form('/2fa', `_token=${token(tf)}&${code[1].split('').map((d) => `code[]=${d}`).join('&')}`); assert.equal(r.status, 302);
    const page = await (await req('/admin/drivers/driver-list')).text(); csrf = /data-token="([^"]+)"/.exec(page)[1];
  };
  c.api = async (method, path, body) => { const isF = body instanceof FormData; const r = await req('/admin/driver-api' + path, { method, body: body ? (isF ? body : JSON.stringify(body)) : undefined, headers: { ...(isF ? {} : { 'content-type': 'application/json' }), 'x-csrf-token': csrf, accept: 'application/json' } }); const ct = r.headers.get('content-type') || ''; const j = ct.includes('json') ? await r.json() : { raw: await r.text() }; return { s: r.status, j, d: j.data }; };
  return c;
}
const fd = (o, files = {}) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null) f.append(k, String(v)); for (const [k, v] of Object.entries(files)) f.append(k, new Blob([v.body || '%PDF-1.4 test'], { type: v.type || 'application/pdf' }), v.name || k + '.pdf'); return f; };
const appBody = (o = {}) => ({ first_name: 'Test', last_name: 'Driver' + stamp, dob: '1988-04-12', phone: `+23767${stamp}1`, email: `drv${stamp}@example.com`, country: 'Cameroon', address: 'Bonabéri, Douala', licence_no: `LIC-${stamp}-A`, licence_category: 'CE', licence_authority: 'Ministry of Transport', licence_issue: '2020-01-10', licence_expiry: plus(900), emergency_contact: 'Marie · +237655000111', experience_years: 7, medical_fit: 'true', ...o });

let A; let D; // admin client, dispatcher client
let appId; let drvId; let trId; let vehId; let jobId; let jobId2; let aid; let licId;

async function makeJob(suffix, pickupOffsetDays = 3) {
  const cust = await ins('customers', { code: `CU${stamp}${suffix}`, name: `Cust ${suffix}`, status: 'Active' });
  const bk = await ins('bookings', { number: `BK${stamp}${suffix}`, customer_id: cust, service: 'Road', origin: 'Douala', destination: 'Yaoundé', pickup_date: plus(pickupOffsetDays), status: 'Approved', cargo_description: 'Cement', weight_kg: 12000, pickup_address: 'Douala port', expected_delivery_date: plus(pickupOffsetDays + 1) });
  const sh = await ins('shipments', { number: `SH${stamp}${suffix}`, booking_id: bk, customer_id: cust, service: 'Road', origin: 'Douala', destination: 'Yaoundé', status: 'Pending', cargo_description: 'Cement', expected_delivery_date: plus(pickupOffsetDays + 1) });
  const job = await require('../../src/services/Dispatch').createRequest({ shipment_id: sh }, { user: null }); return { id: job.id, number: job.number, shipment: sh };
}

test.before(async () => {
  await models.sequelize.authenticate(); await require('../../src/middleware/session').init();
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  A = client(); await A.login('admin@ashialogistics.com', 'Admin@12345');
  await models.User.create({ name: 'Disp Test', email: `disp${stamp}@example.com`, password: 'Dispatch@12345', role: 'dispatcher', is_active: true });
  D = client(); await D.login(`disp${stamp}@example.com`, 'Dispatch@12345');
  // an operational transporter (active, KYC approved, active contract) with a verified heavy vehicle
  trId = await ins('transporters', { code: `TRN${stamp}`, name: `DA Transport ${stamp}`, country: 'Cameroon', status: 'Active', kyc_status: 'Approved', onboarding_status: 'Approved' });
  await ins('transporter_contracts', { number: `CT${stamp}`, transporter_id: trId, start_date: plus(-30), end_date: plus(365), contract_type: 'Standard', status: 'Active' });
  vehId = await ins('vehicles', { plate: `LT-${stamp}-DA`, type: 'Flatbed 40T', transporter_id: trId, status: 'Available', capacity: '40 T', insurance_expiry: plus(300), fitness_expiry: plus(300), permit_details: 'PERMIT-1', verification_status: 'Verified' });
});
test.after(async () => { server.close(); await models.sequelize.close(); });

test('all eight menu pages render (no 404/500) and unknown routes are real 404s', async () => {
  for (const s of ['driver-list', 'driver-reviews', 'driver-profile', 'licence-verification', 'driver-documents', 'driver-availability', 'driver-safety', 'driver-disciplinary']) {
    const r = await A.req('/admin/drivers/' + s); const h = await r.text(); assert.equal(r.status, 200, s); assert.match(h, /id="da-root"/, s); assert.match(h, new RegExp(`data-slug="${s}"`), s);
  }
  assert.equal((await A.req('/admin/drivers/driver-reviews?legacy=1')).status, 200, 'driver app submissions page still works');
  assert.equal((await A.req('/da/da.js')).status, 200); assert.equal((await A.req('/admin/drivers/no-such-screen')).status, 404);
  const r = await A.api('GET', '/nope'); assert.equal(r.s, 404); assert.equal(r.j.success, false);
  const u = await fetch(base + '/admin/driver-api/drivers', { redirect: 'manual', headers: { accept: 'application/json' } }); assert.ok([401, 302, 403].includes(u.status), 'unauthenticated refused');
});

test('application: validation, creation, duplicate protection', async () => {
  let r = await A.api('POST', '/applications', fd({ first_name: '' })); assert.equal(r.s, 422); assert.ok(r.j.errors.first_name && r.j.errors.licence_no);
  r = await A.api('POST', '/applications', fd(appBody())); assert.equal(r.s, 422, 'licence document is required'); assert.ok(r.j.errors.licence_document);
  r = await A.api('POST', '/applications', fd(appBody({ medical_fit: 'false' }), { licence_document: {} })); assert.equal(r.s, 422); assert.ok(r.j.errors.medical_fit);
  r = await A.api('POST', '/applications', fd(appBody(), { licence_document: {}, document_1: { name: 'id.pdf' } })); assert.equal(r.s, 201, JSON.stringify(r.j));
  appId = r.d.id; assert.match(r.d.application_no, /^APP-\d{4}-\d{5}$/); assert.equal(r.d.status, 'Submitted'); assert.ok(r.d.documents.length >= 2);
  r = await A.api('POST', '/applications', fd(appBody(), { licence_document: {} })); assert.equal(r.s, 409, 'duplicate application'); assert.ok(r.j.errors.duplicate_application);
  r = await A.api('GET', '/applications?status=Submitted&search=' + stamp); assert.equal(r.s, 200); assert.ok(r.d.rows.length >= 1);
});

test('application review: transitions, remarks, request information, permissions', async () => {
  let r = await D.api('POST', `/applications/${appId}/approve`, {}); assert.equal(r.s, 403, 'dispatcher cannot approve');
  r = await A.api('POST', `/applications/${appId}/review`, {}); assert.equal(r.s, 200); assert.equal(r.d.status, 'Under Review');
  r = await A.api('POST', `/applications/${appId}/request-information`, {}); assert.equal(r.s, 422, 'reason required');
  r = await A.api('POST', `/applications/${appId}/request-information`, { remarks: 'Upload a clearer licence photo' }); assert.equal(r.d.status, 'Additional Information Required');
  r = await A.api('POST', `/applications/${appId}/documents`, fd({ doc_type: 'Address Proof' }, { file: {} })); assert.equal(r.s, 201); assert.equal(r.d.status, 'Pending', 'providing info returns the application to review queue');
  r = await A.api('POST', `/applications/${appId}/remarks`, { remarks: 'Looks good' }); assert.equal(r.s, 200);
  r = await A.api('POST', `/applications/${appId}/review`, {}); assert.equal(r.d.status, 'Under Review');
  r = await A.api('POST', `/applications/${appId}/reject`, {}); assert.equal(r.s, 422, 'rejection needs a reason');
});

test('approval creates exactly one driver, is idempotent and does not auto-activate', async () => {
  const r = await A.api('POST', `/applications/${appId}/approve`, { transporter_id: trId, remarks: 'Approved' }); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.equal(r.d.status, 'Approved'); drvId = r.d.driver_id; assert.ok(drvId);
  let d = await A.api('GET', `/drivers/${drvId}`); assert.equal(d.d.status, 'Under Review', 'not activated automatically'); assert.match(d.d.code, /^DRV-/); assert.equal(d.d.transporter_id, trId); assert.equal(d.d.employment.employment_type, 'Full-time');
  const again = await A.api('POST', `/applications/${appId}/approve`, {}); assert.equal(again.s, 200); assert.equal(again.d.driver_id, drvId);
  assert.equal(Number((await q('SELECT COUNT(*) n FROM drivers WHERE application_id = :a', { a: appId }))[0].n), 1, 'exactly one driver');
  const rr = await A.api('POST', `/applications/${appId}/reject`, { remarks: 'x' }); assert.equal(rr.s, 409, 'approved application cannot be rejected');
  assert.ok(d.d.assessment.reasons.some((x) => /licence/i.test(x)), 'eligibility blockers shown');
  const act = await A.api('POST', `/drivers/${drvId}/activate`); assert.equal(act.s, 422, 'cannot activate before verification');
  const dup = await A.api('POST', '/applications', fd(appBody({ first_name: 'Other', phone: '+2376' + stamp + '9' }), { licence_document: {} })); assert.equal(dup.s, 409, 'existing driver licence detected'); assert.ok(dup.j.errors.duplicate_driver);
  const dir = await A.api('GET', '/drivers?search=' + stamp); assert.ok(dir.d.rows.some((x) => x.id === drvId), 'driver appears in directory');
});

test('licence verification: evidence required, audit trail, renewal keeps history', async () => {
  let r = await A.api('GET', `/drivers/${drvId}/licences`); licId = r.d[0].id; assert.equal(r.d[0].status, 'Pending');
  r = await A.api('POST', `/licences/${licId}/verify`, { source: 'Manual Document Review' }); assert.equal(r.s, 422, 'cannot verify without an uploaded image'); assert.ok(r.j.errors.front);
  r = await A.api('PUT', `/licences/${licId}`, fd({ licence_no: `LIC-${stamp}-A`, category: 'CE', expiry_date: plus(900), issue_date: '2020-01-10' }, { front: { type: 'image/png', name: 'f.png', body: 'png' } })); assert.equal(r.s, 200);
  r = await A.api('POST', `/licences/${licId}/verify`, { source: 'Official Registry' }); assert.equal(r.s, 422, 'official verification needs a reference'); assert.ok(r.j.errors.reference);
  r = await D.api('POST', `/licences/${licId}/verify`, { source: 'Manual Document Review' }); assert.equal(r.s, 403);
  r = await A.api('POST', `/licences/${licId}/verify`, { source: 'Manual Document Review', remarks: 'Checked original' }); assert.equal(r.s, 200); assert.equal(r.d[0].status, 'Verified'); assert.equal(r.d[0].verification_source, 'Manual Document Review'); assert.ok(r.d[0].verified_at);
  r = await A.api('GET', `/licences/${licId}/history`); assert.ok(r.d.length >= 2);
  // expired licence cannot be verified
  const other = await ins('drivers', { code: `DRX${stamp}`, name: 'Expired Lic', phone: `+2379${stamp}`, licence: `EXP-${stamp}`, status: 'Under Review', verification_status: 'Pending', compliance_required: true });
  r = await A.api('POST', `/drivers/${other}/licences`, fd({ licence_no: `EXP-${stamp}`, category: 'C', expiry_date: plus(-5) }, { front: { type: 'image/png', name: 'f.png' } })); assert.equal(r.s, 201); const exp = r.d[0];
  assert.equal(exp.effective_status, 'Expired'); r = await A.api('POST', `/licences/${exp.id}/verify`, { source: 'Manual Document Review' }); assert.equal(r.s, 422);
  r = await A.api('POST', `/licences/${exp.id}/reject`, {}); assert.equal(r.s, 422); r = await A.api('POST', `/licences/${exp.id}/reject`, { remarks: 'Expired' }); assert.equal(r.d[0].status, 'Rejected');
  // clash with another driver's licence number
  r = await A.api('POST', `/drivers/${other}/licences`, fd({ licence_no: `LIC-${stamp}-A`, category: 'C', expiry_date: plus(400) }, {})); assert.equal(r.s, 409);
  // renewal preserves the previous record
  r = await A.api('POST', `/drivers/${drvId}/licences`, fd({ licence_no: `LIC-${stamp}-B`, category: 'CE', expiry_date: plus(1200), issue_date: today() }, { front: { type: 'image/png', name: 'f.png' } })); assert.equal(r.s, 201); assert.equal(r.d.length, 2); assert.equal(r.d.filter((x) => x.is_current).length, 1);
  const cur = r.d.find((x) => x.is_current); await A.api('POST', `/licences/${cur.id}/verify`, { source: 'Manual Document Review' }); licId = cur.id;
});

test('documents: upload, versions, verification controls compliance, expiry detected', async () => {
  let r = await A.api('POST', `/drivers/${drvId}/documents`, fd({ doc_type: 'Medical Fitness Certificate' }, { file: {} })); assert.equal(r.s, 422, 'expiry required'); assert.ok(r.j.errors.expiry_date);
  r = await A.api('POST', `/drivers/${drvId}/documents`, fd({ doc_type: 'Nonsense', expiry_date: plus(100) }, { file: {} })); assert.equal(r.s, 422);
  r = await A.api('POST', `/drivers/${drvId}/documents`, fd({ doc_type: 'Medical Fitness Certificate', expiry_date: plus(200), doc_number: 'MED-1' }, { file: { type: 'application/x-evil', name: 'x.exe' } })); assert.equal(r.s, 422, 'unsupported file type');
  r = await A.api('POST', `/drivers/${drvId}/documents`, fd({ doc_type: 'Medical Fitness Certificate', expiry_date: plus(200), doc_number: 'MED-1' }, { file: {} })); assert.equal(r.s, 201);
  const med = r.d.current.find((x) => x.doc_type === 'Medical Fitness Certificate'); assert.equal(med.status, 'Uploaded');
  assert.equal((await A.api('GET', `/drivers/${drvId}`)).d.assessment.document_status !== 'Verified', true);
  r = await A.api('POST', `/documents/${med.id}/verify`, {}); assert.equal(r.s, 200); assert.equal(r.d.status, 'Verified'); assert.ok(r.d.verified_at);
  r = await A.api('POST', `/documents/${med.id}/verify`, {}); assert.equal(r.s, 409, 'already verified');
  // identity proof (restricted category) - dispatcher cannot download
  r = await A.api('POST', `/drivers/${drvId}/documents`, fd({ doc_type: 'Identity Proof', doc_number: 'ID-1' }, { file: {} })); assert.equal(r.s, 201); const idDoc = r.d.current.find((x) => x.doc_type === 'Identity Proof');
  let f = await D.req(`/admin/driver-api/documents/${idDoc.id}/file`); assert.equal(f.status, 403, 'identity documents are permission controlled'); await f.text();
  f = await A.req(`/admin/driver-api/documents/${idDoc.id}/file`); assert.equal(f.status, 200); assert.match(f.headers.get('content-type'), /pdf/); await f.text();
  r = await A.api('POST', `/documents/${idDoc.id}/reject`, {}); assert.equal(r.s, 422); r = await A.api('POST', `/documents/${idDoc.id}/reject`, { remarks: 'Blurred' }); assert.equal(r.d.status, 'Rejected');
  r = await A.api('GET', `/drivers/${drvId}`); assert.ok(r.d.assessment.reasons.some((x) => /Identity Proof/.test(x)));
  assert.equal((await A.api('POST', `/drivers/${drvId}/activate`)).s, 422, 'still blocked');
  // replacement creates version 2 and keeps v1
  r = await A.api('PUT', `/documents/${idDoc.id}`, fd({ doc_number: 'ID-2' }, { file: {} })); assert.equal(r.s, 200); assert.equal(r.d.version, 3, 'v1 came with the application, v2 uploaded later'); assert.equal(r.d.versions.length, 3);
  r = await A.api('POST', `/documents/${r.d.id}/verify`, {}); assert.equal(r.d.status, 'Verified');
  // an expired document is detected
  r = await A.api('POST', `/drivers/${drvId}/documents`, fd({ doc_type: 'First Aid Certificate', expiry_date: plus(-2) }, { file: {} })); assert.equal(r.s, 201); const fa = r.d.current.find((x) => x.doc_type === 'First Aid Certificate'); assert.equal(fa.effective_status, 'Expired');
  r = await A.api('GET', `/drivers/${drvId}`); assert.ok(r.d.assessment.expired_documents.includes('First Aid Certificate')); assert.equal((await A.api('POST', `/drivers/${drvId}/activate`)).s, 422, 'expired document blocks activation');
  r = await A.api('POST', `/documents/${fa.id}/verify`, {}); assert.equal(r.s, 422, 'expired document cannot be verified');
  r = await A.api('POST', `/drivers/${drvId}/documents/not-applicable`, { doc_type: 'First Aid Certificate', remarks: 'x' }); assert.equal(r.s, 409);
  await sq.query('UPDATE driver_document_records SET is_current = :f WHERE id = :id', { replacements: { f: false, id: fa.id } }); // remove the expired one (superseded) to proceed
  const sw = await A.api('POST', '/sweep'); assert.equal(sw.s, 200);
});

test('activation once licence + documents + employment are satisfied; directory shows real data', async () => {
  let r = await A.api('GET', `/drivers/${drvId}`); assert.equal(r.d.assessment.eligible, true, r.d.assessment.reasons.join('|'));
  r = await A.api('POST', `/drivers/${drvId}/activate`); assert.equal(r.s, 200); assert.equal(r.d.status, 'Available'); assert.equal(r.d.verification_status, 'Verified');
  r = await A.api('POST', `/drivers/${drvId}/activate`); assert.equal(r.s, 409);
  r = await A.api('GET', `/drivers?status=Available&transporter_id=${trId}&licence_status=Verified&sort=name&dir=asc&size=5`); assert.ok(r.d.rows.some((x) => x.id === drvId)); assert.equal(r.d.rows[0].licence_status, 'Verified');
  r = await A.req(`/admin/driver-api/drivers/export?search=${stamp}`); const csv = await r.text(); assert.equal(r.status, 200); assert.match(csv, /Driver ID/); assert.ok(csv.includes(`Driver${stamp}`));
  r = await A.api('GET', '/drivers/999999'); assert.equal(r.s, 404);
});

test('profile & employment: validation, history is preserved, compensation is restricted', async () => {
  let r = await A.api('PUT', `/drivers/${drvId}`, fd({ phone: 'bad' })); assert.equal(r.s, 422);
  r = await A.api('PUT', `/drivers/${drvId}`, fd({ emergency_contact: 'Paul · +237 600 000 000', experience: 8, qualified_vehicle_types: 'Flatbed 40T' }, { photo: { type: 'image/png', name: 'p.png', body: 'png' } })); assert.equal(r.s, 200); assert.ok(r.d.photo);
  const t2 = await ins('transporters', { code: `TRN${stamp}B`, name: `DA Second ${stamp}`, country: 'Cameroon', status: 'Active', kyc_status: 'Approved', onboarding_status: 'Approved' });
  r = await A.api('POST', `/drivers/${drvId}/employment`, fd({ transporter_id: 999999, employment_type: 'Full-time' })); assert.equal(r.s, 422, 'invalid transporter');
  r = await D.api('POST', `/drivers/${drvId}/employment`, fd({ transporter_id: t2, employment_type: 'Full-time' })); assert.equal(r.s, 403);
  const susT = await ins('transporters', { code: `TRN${stamp}S`, name: `DA Suspended ${stamp}`, country: 'Cameroon', status: 'Suspended', kyc_status: 'Approved', onboarding_status: 'Approved' });
  r = await A.api('POST', `/drivers/${drvId}/employment`, fd({ transporter_id: susT, employment_type: 'Full-time' })); assert.equal(r.s, 409, 'suspended transporter refused');
  r = await A.api('POST', `/drivers/${drvId}/employment`, fd({ transporter_id: t2, employment_type: 'Contract', salary: 250000, designation: 'Driver', contract_start: today(), contract_end: plus(-1) })); assert.equal(r.s, 422, 'contract end before start');
  await sq.query('UPDATE drivers SET vehicle_id = NULL WHERE id = :i', { replacements: { i: drvId } });
  r = await A.api('POST', `/drivers/${drvId}/employment`, fd({ transporter_id: t2, employment_type: 'Contract', salary: 250000, designation: 'Driver', contract_start: today(), contract_end: plus(300) }, { contract: {} })); assert.equal(r.s, 201); assert.equal(r.d.length, 2); assert.equal(r.d.filter((x) => x.is_current).length, 1); assert.equal(r.d.find((x) => x.is_current).transporter_id, t2);
  r = await A.api('POST', `/drivers/${drvId}/employment`, fd({ transporter_id: trId, employment_type: 'Full-time' })); assert.equal(r.s, 201); assert.equal(r.d.length, 3, 'previous employment records preserved');
  assert.equal((await A.api('GET', `/drivers/${drvId}`)).d.transporter_id, trId);
  const hr = await models.User.create({ name: 'Ops Test', email: `ops${stamp}@example.com`, password: 'Ops@12345678', role: 'operations_manager', is_active: true }); const O2 = client(); await O2.login(`ops${stamp}@example.com`, 'Ops@12345678');
  r = await O2.api('GET', `/drivers/${drvId}/employment`); assert.equal(r.s, 200); assert.ok(r.d.every((x) => x.salary === null), 'compensation hidden from roles without permission'); assert.equal((await A.api('GET', `/drivers/${drvId}/employment`)).d.some((x) => Number(x.salary) === 250000), true);
  r = await A.api('GET', `/drivers/${drvId}/history`); assert.ok(r.d.audit.length >= 5); assert.equal((await D.api('GET', `/drivers/${drvId}/audit-logs`)).s, 403);
});

test('availability: status rules, shifts, leave conflicts, calendar', async () => {
  let r = await A.api('PUT', `/drivers/${drvId}/availability`, { status: 'Suspended' }); assert.equal(r.s, 422);
  r = await D.api('PUT', `/drivers/${drvId}/availability`, { status: 'Off Duty', reason: 'Rest' }); assert.equal(r.s, 200); assert.equal(r.d.status, 'Off Duty');
  r = await D.api('PUT', `/drivers/${drvId}/availability`, { status: 'Available' }); assert.equal(r.s, 200); assert.equal(r.d.status, 'Available');
  r = await A.api('POST', '/shifts', { driver_id: drvId, shift_date: plus(10), start_time: '08:00', end_time: '16:00' }); assert.equal(r.s, 201);
  r = await A.api('POST', '/shifts', { driver_id: drvId, shift_date: plus(10), start_time: '12:00', end_time: '20:00' }); assert.equal(r.s, 409, 'overlapping shift');
  r = await A.api('POST', '/shifts', { driver_id: drvId, shift_date: plus(10), start_time: '25:00', end_time: '20:00' }); assert.equal(r.s, 422);
  r = await A.api('POST', '/leaves', { driver_id: drvId, leave_type: 'Annual Leave', start_date: plus(20), end_date: plus(22) }); assert.equal(r.s, 201); const leaveId = r.d.id;
  r = await A.api('POST', '/leaves', { driver_id: drvId, leave_type: 'Sick Leave', start_date: plus(21), end_date: plus(23) }); assert.equal(r.s, 409, 'overlapping leave');
  r = await A.api('POST', '/shifts', { driver_id: drvId, shift_date: plus(21), start_time: '08:00', end_time: '16:00' }); assert.equal(r.s, 409, 'shift on leave day');
  r = await A.api('GET', `/calendar?from=${today()}&to=${plus(30)}`); assert.equal(r.s, 200); const row = r.d.drivers.find((x) => x.id === drvId); assert.equal(row.shifts.length, 1); assert.equal(row.leaves.length, 1);
  r = await A.api('DELETE', `/leaves/${leaveId}`); assert.equal(r.s, 200);
  r = await A.api('GET', '/availability?search=' + stamp); assert.equal(r.s, 200); assert.ok(r.d.rows.some((x) => x.id === drvId)); const av = r.d.rows.find((x) => x.id === drvId); assert.equal(av.gps, null, 'no GPS is never fabricated');
});

test('dispatch assignment: eligibility, conflicts, category, notification, accept, reassign', async () => {
  await onDuty(drvId); const j1 = await makeJob('A'); jobId = j1.id; const j2 = await makeJob('B'); jobId2 = j2.id;
  let r = await A.api('GET', '/dispatch-requests'); assert.ok(r.d.some((x) => x.id === jobId));
  r = await D.api('POST', '/assignments', { job_id: jobId, driver_id: drvId }); assert.equal(r.s, 422, 'transporter must be allocated first'); assert.ok(r.j.errors.transporter_id);
  r = await D.api('POST', '/assignments', { job_id: jobId, driver_id: 999999, transporter_id: trId }); assert.ok([404, 422].includes(r.s));
  r = await D.api('POST', '/assignments', { job_id: jobId, driver_id: drvId, transporter_id: trId, vehicle_id: vehId, remarks: 'Cement run' }); assert.equal(r.s, 201, JSON.stringify(r.j)); aid = r.d.id; assert.equal(r.d.driver_id, drvId); assert.equal(r.d.status, 'Assigned'); assert.equal(r.d.acknowledgement, 'Pending Acceptance');
  assert.equal((await q('SELECT driver_id FROM shipments WHERE id = :s', { s: j1.shipment }))[0].driver_id, drvId, 'shipment shows the assigned driver');
  assert.equal((await q('SELECT status FROM drivers WHERE id = :d', { d: drvId }))[0].status, 'Assigned');
  const note = await q("SELECT COUNT(*) n FROM driver_records WHERE driver_id = :d AND kind = 'notification'", { d: drvId }); assert.ok(Number(note[0].n) >= 1, 'driver notified');
  // same driver on a conflicting dispatch at the same time → rejected
  r = await A.api('POST', '/assignments', { job_id: jobId2, driver_id: drvId, transporter_id: trId }); assert.equal(r.s, 422); assert.match(r.j.message, /already allocated|cannot be allocated/);
  r = await A.api('GET', `/eligible-drivers?job_id=${jobId2}`); const c = r.d.rows.find((x) => x.id === drvId); assert.equal(c.eligible, false);
  // category mismatch: a B-class licence cannot drive the heavy flatbed
  const light = await ins('drivers', { code: `DRL${stamp}`, name: 'Light Licence', phone: `+2378${stamp}`, licence: `LGT-${stamp}`, licence_type: 'B', licence_expiry: plus(800), status: 'Available', verification_status: 'Verified', transporter_id: trId });
  await onDuty(light);
  const veh2 = await ins('vehicles', { plate: `LT-${stamp}-D2`, type: 'Flatbed 40T', transporter_id: trId, status: 'Available', capacity: '40 T', insurance_expiry: plus(300), fitness_expiry: plus(300), permit_details: 'PERMIT-2', verification_status: 'Verified' });
  r = await A.api('POST', '/assignments', { job_id: jobId2, driver_id: light, transporter_id: trId, vehicle_id: veh2 }); assert.equal(r.s, 422); assert.match(r.j.message, /category|cannot drive/i, r.j.message);
  // expired licence (legacy columns) → rejected
  const old = await ins('drivers', { code: `DRO${stamp}`, name: 'Old Licence', phone: `+2377${stamp}`, licence: `OLD-${stamp}`, licence_type: 'CE', licence_expiry: plus(-3), status: 'Available', verification_status: 'Verified', transporter_id: trId });
  r = await A.api('POST', '/assignments', { job_id: jobId2, driver_id: old, transporter_id: trId }); assert.equal(r.s, 422); assert.match(r.j.message, /icence/);
  // driver accepts; cannot respond twice
  r = await A.api('POST', `/assignments/${aid}/confirm`, { response: 'accept' }); assert.equal(r.s, 200); assert.equal(r.d.acknowledgement, 'Accepted');
  r = await A.api('POST', `/assignments/${aid}/confirm`, { response: 'reject', reason: 'x' }); assert.equal(r.s, 409);
  // reassign to the second driver
  const d2 = await ins('drivers', { code: `DRB${stamp}`, name: 'Backup Driver', phone: `+2375${stamp}`, licence: `BAK-${stamp}`, licence_type: 'CE', licence_expiry: plus(800), status: 'Available', verification_status: 'Verified', transporter_id: trId });
  await onDuty(d2);
  r = await D.api('POST', `/assignments/${aid}/reassign`, { driver_id: d2 }); assert.equal(r.s, 422, 'reason required');
  r = await D.api('POST', `/assignments/${aid}/reassign`, { driver_id: d2, reason: 'Driver unavailable' }); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.equal(r.d.driver_id, d2);
  assert.equal((await q('SELECT status FROM drivers WHERE id = :d', { d: drvId }))[0].status, 'Available', 'released driver is available again');
  const hist = await A.api('GET', `/drivers/${drvId}/assignments?view=history`); assert.ok(hist.d.rows.length >= 1, 'assignment history preserved');
  // reassign back, then cancel
  r = await A.api('GET', `/assignments?driver_id=${d2}&view=upcoming`); const a2 = r.d.rows[0]; assert.ok(a2);
  r = await A.api('POST', `/assignments/${a2.id}/reassign`, { driver_id: drvId, reason: 'Back to original' }); assert.equal(r.s, 200); aid = r.d.id;
});

test('suspension: requires authority, reviews assignments, blocks new ones, four-eyes reinstatement', async () => {
  let r = await D.api('POST', `/drivers/${drvId}/suspend`, { category: 'Misconduct', reason: 'Serious misconduct on site' }); assert.equal(r.s, 403);
  r = await A.api('POST', `/drivers/${drvId}/suspend`, fd({ category: 'Misconduct', reason: 'short' })); assert.equal(r.s, 422);
  r = await A.api('POST', `/drivers/${drvId}/suspend`, fd({ category: 'Safety Violation', reason: 'Repeated speeding on the N3', start_investigation: 'true', incident_ref: 'INC-REF-1' }, { evidence: { name: 'dashcam.pdf' } })); assert.equal(r.s, 201, JSON.stringify(r.j)); const sus = r.d; assert.equal(sus.status, 'Active'); assert.ok(sus.evidence_url); assert.equal(sus.assignments_reviewed.released.length, 1, 'active assignment released');
  assert.equal((await q('SELECT status FROM drivers WHERE id = :d', { d: drvId }))[0].status, 'Suspended');
  assert.equal(Number((await q('SELECT COUNT(*) n FROM dispatch_assignments WHERE ref_id = :d AND kind = :k', { d: drvId, k: 'Driver' }))[0].n) >= 1, true, 'historical assignment rows are kept');
  r = await A.api('POST', `/drivers/${drvId}/suspend`, fd({ category: 'Misconduct', reason: 'Another reason entirely' })); assert.equal(r.s, 409, 'already suspended');
  r = await A.api('POST', '/assignments', { job_id: jobId, driver_id: drvId, transporter_id: trId }); assert.equal(r.s, 422); assert.match(r.j.message, /Suspended|suspended/);
  r = await A.api('PUT', `/drivers/${drvId}/availability`, { status: 'Available' }); assert.equal(r.s, 409);
  r = await A.api('POST', `/suspensions/${sus.id}/request-reinstatement`, { reason: 'Training done' }); assert.equal(r.s, 409, 'investigation must be completed first');
  r = await A.api('POST', `/suspensions/${sus.id}/investigation`, { investigation_status: 'Completed' }); assert.equal(r.s, 422);
  r = await A.api('POST', `/suspensions/${sus.id}/investigation`, { investigation_status: 'Completed', outcome: 'Confirmed; retraining', corrective_action: 'Defensive driving course' }); assert.equal(r.s, 200);
  r = await A.api('POST', `/drivers/${drvId}/reactivate`, {}); assert.equal(r.s, 409, 'reinstatement must be requested first');
  r = await A.api('POST', `/suspensions/${sus.id}/request-reinstatement`, { reason: 'Completed defensive driving course' }); assert.equal(r.s, 200); assert.equal(r.d.status, 'Reinstatement Pending');
  r = await A.api('POST', `/suspensions/${sus.id}/decline-reinstatement`, {}); assert.equal(r.s, 422); r = await A.api('POST', `/suspensions/${sus.id}/decline-reinstatement`, { reason: 'Need medical' }); assert.equal(r.d.status, 'Active');
  await A.api('POST', `/suspensions/${sus.id}/request-reinstatement`, { reason: 'Medical cleared' });
  r = await D.api('POST', `/suspensions/${sus.id}/reinstate`, {}); assert.equal(r.s, 403, 'dispatcher cannot reinstate');
  r = await A.api('POST', `/drivers/${drvId}/reactivate`, { reason: 'Approved by management' }); assert.equal(r.s, 200); assert.equal(r.d.status, 'Reinstated');
  r = await A.api('GET', `/drivers/${drvId}`); assert.equal(r.d.status, 'Available'); assert.equal((await A.api('GET', `/drivers/${drvId}/disciplinary-history`)).d.records.length >= 4, true);
  r = await A.api('POST', `/drivers/${drvId}/restrict`, fd({ category: 'Document Compliance Failure', reason: 'Awaiting renewed medical certificate' })); assert.equal(r.s, 201); assert.equal((await A.api('GET', `/drivers/${drvId}`)).d.assessment.eligible, false, 'restriction blocks assignment');
  await A.api('POST', `/suspensions/${r.d.id}/request-reinstatement`, { reason: 'Medical renewed' }); r = await A.api('POST', `/suspensions/${r.d.id}/reinstate`, {}); assert.equal(r.s, 200); assert.equal((await A.api('GET', `/drivers/${drvId}`)).d.assessment.eligible, true);
});

test('trip completion recalculates availability; performance & safety come from real data', async () => {
  let r = await A.api('GET', `/drivers/${drvId}/performance`); assert.equal(r.d.score.value === null || typeof r.d.score.value === 'number', true);
  // fresh job: assign drvId, mark it departed + delivered, then let Dispatch auto-complete it
  const j3 = await makeJob('C', 40); r = await A.api('POST', '/assignments', { job_id: j3.id, driver_id: drvId, transporter_id: trId, vehicle_id: vehId }); assert.equal(r.s, 201, JSON.stringify(r.j));
  await sq.query("UPDATE dispatch_jobs SET status = 'In Transit' WHERE id = :i", { replacements: { i: j3.id } }); await sq.query("UPDATE shipments SET status = 'Delivered', delivered_at = :n, customer_rating = 5 WHERE id = :s", { replacements: { n: now(), s: j3.shipment } });
  await sq.query("UPDATE drivers SET status = 'On Trip' WHERE id = :d", { replacements: { d: drvId } });
  assert.ok(await require('../../src/services/Dispatch').sync() >= 1); await new Promise((x) => setTimeout(x, 400));
  assert.equal((await q('SELECT status FROM drivers WHERE id = :d', { d: drvId }))[0].status, 'Available', 'availability recalculated after trip');
  r = await A.api('GET', `/drivers/${drvId}/performance`); assert.equal(r.d.performance.completed_trips >= 1, true); assert.equal(r.d.performance.customer_rating, 5); assert.equal(typeof r.d.score.value, 'number'); assert.ok(r.d.score.components.length >= 2); assert.equal(r.d.performance.distance_km, null, 'distance is not fabricated');
  r = await A.api('GET', `/drivers/${drvId}/trips`); assert.ok(r.d.rows.some((x) => x.status === 'Completed'));
  // safety incidents: validation, de-duplication, audited correction, void
  const inc = { incident_type: 'Speeding', severity: 'High', occurred_on: today(), description: 'Exceeded limit by 30 km/h', location: 'N3 Edéa' };
  r = await D.api('POST', `/drivers/${drvId}/safety-incidents`, inc); assert.equal(r.s, 403);
  r = await A.api('POST', `/drivers/${drvId}/safety-incidents`, { ...inc, occurred_on: plus(3) }); assert.equal(r.s, 422);
  r = await A.api('POST', `/drivers/${drvId}/safety-incidents`, { ...inc, shipment_id: 999999 }); assert.equal(r.s, 422);
  r = await A.api('POST', `/drivers/${drvId}/safety-incidents`, inc); assert.equal(r.s, 201); const incId = r.d.id; assert.match(r.d.incident_no, /^INC-/);
  r = await A.api('POST', `/drivers/${drvId}/safety-incidents`, inc); assert.equal(r.s, 409, 'duplicate incident');
  r = await A.api('POST', `/drivers/${drvId}/safety-incidents`, { ...inc, incident_type: 'Accident', severity: 'Critical', shipment_id: j3.shipment }); assert.equal(r.s, 201); assert.ok(r.d.vehicle_plate, 'vehicle linked from the trip'); assert.ok(r.d.shipment_number);
  r = await A.api('PUT', `/incidents/${incId}`, { severity: 'Medium' }); assert.equal(r.s, 422, 'correction needs a reason');
  r = await A.api('PUT', `/incidents/${incId}`, { severity: 'Medium', reason: 'Re-measured with GPS' }); assert.equal(r.s, 200); assert.ok(r.d.history.some((h) => h.action === 'corrected' && /High/.test(h.old_values || '')), 'old values kept in history');
  r = await A.api('PUT', `/incidents/${incId}`, { status: 'Closed', reason: 'x' }); assert.equal(r.s, 409, 'invalid status transition');
  r = await A.api('PUT', `/incidents/${incId}`, { status: 'Resolved', reason: 'done' }); assert.equal(r.s, 422, 'resolution required');
  r = await A.api('PUT', `/incidents/${incId}`, { status: 'Resolved', resolution: 'Driver coached', reason: 'done' }); assert.equal(r.s, 200); assert.equal(r.d.status, 'Resolved');
  const before = (await A.api('GET', `/drivers/${drvId}/performance`)).d.score.value; r = await A.api('POST', `/incidents/${incId}/void`, { reason: 'Recorded in error' }); assert.equal(r.s, 200);
  const sf = await A.api('GET', `/drivers/${drvId}/safety-records`); assert.equal(sf.s, 200); assert.ok(sf.d.incidents.length >= 2); assert.equal(typeof before, 'number');
  assert.equal((await A.api('POST', `/drivers/${drvId}/training`, { course: 'Defensive driving', completed_on: today(), score: 91 })).s, 201);
  assert.equal((await A.api('POST', `/drivers/${drvId}/improvement-plans`, { title: 'Speed management', due_date: plus(30) })).s, 201);
  const empty = await ins('drivers', { code: `DRN${stamp}`, name: 'No Trips', phone: `+2374${stamp}`, status: 'Available' }); r = await A.api('GET', `/drivers/${empty}/performance`); assert.equal(r.d.score.value, null, 'no trips → no score (never fabricated)');
});

test('reports, settings, analytics, audit and CSRF protection', async () => {
  for (const n of ['performance', 'availability', 'transporter-drivers', 'vehicle-assignments', 'trip-completion', 'safety', 'licence-expiry', 'document-compliance', 'suspensions']) { const r = await A.api('GET', `/reports/${n}`); assert.equal(r.s, 200, n); assert.ok(Array.isArray(r.d.rows), n); }
  const csv = await A.req('/admin/driver-api/reports/licence-expiry?format=csv'); assert.equal(csv.status, 200); assert.match(await csv.text(), /Licence/);
  assert.equal((await A.api('GET', '/reports/unknown')).s, 404);
  let r = await A.api('PUT', '/settings', { min_rest_hours: -1 }); assert.equal(r.s, 422); r = await D.api('PUT', '/settings', { min_rest_hours: 5 }); assert.equal(r.s, 403);
  r = await A.api('PUT', '/settings', { licence_alert_days: 45, score_weights: { safety: 50, on_time: 25, completion: 15, rating: 10 } }); assert.equal(r.s, 200); assert.equal(r.d.licence_alert_days, 45);
  await A.api('PUT', '/settings', { licence_alert_days: 60 });
  r = await A.api('GET', '/analytics?days=7'); assert.equal(r.d.series.length, 8); assert.equal((await A.api('GET', '/summary')).s, 200);
  r = await A.api('GET', '/audit-logs?entity=suspension'); assert.equal(r.s, 200); assert.ok(r.d.rows.length >= 3);
  const noCsrf = await A.req('/admin/driver-api/shifts', { method: 'POST', body: JSON.stringify({}), headers: { 'content-type': 'application/json', accept: 'application/json' } }); assert.ok([403, 419].includes(noCsrf.status), 'CSRF enforced: ' + noCsrf.status);
});

test('a non-numeric or non-positive driver id is a 404, never a 500', async () => {
  for (const bad of ['abc', '0', '1.5']) { const b = await A.api('GET', '/drivers/' + bad); assert.equal(b.s, 404, 'bad id ' + bad); }
});
