'use strict';
// End-to-end test of Transporters & Fleet Partners: every menu page, the JSON API and the interconnected workflow.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');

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
  const r = await req('/admin/fp-api' + path, { method, body: body ? JSON.stringify(body) : undefined, headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, accept: 'application/json' } });
  const j = await r.json().catch(() => ({})); return { s: r.status, j, d: j.data };
}
async function upload(ownerType, ownerId, docType, expires, mime = 'application/pdf', name = 'doc.pdf') {
  const fd = new FormData(); fd.append('owner_type', ownerType); fd.append('owner_id', ownerId); fd.append('doc_type', docType); if (expires) fd.append('expires_on', expires);
  fd.append('file', new Blob(['%PDF-1.4 test'], { type: mime }), name);
  const r = await req('/admin/fp-api/documents', { method: 'POST', body: fd, headers: { 'x-csrf-token': csrf, accept: 'application/json' } }); return { s: r.status, j: await r.json() };
}
const stamp = Date.now().toString().slice(-7);
const base1 = { transporter_type: 'Company', name: `FP Test ${stamp}`, company_name: `FP Test Co ${stamp}`, contact_person: 'Test Person', email: `fp${stamp}@example.com`, phone: `+2376${stamp}`, business_reg_no: `RC-${stamp}`, business_type: 'Private Limited', address: '1 Test Street', country: 'Cameroon', state: 'Littoral', city: 'Douala', postal_code: '1000', service_areas: 'Douala, Yaoundé', transport_categories: 'General Cargo', fleet_size: 3, bank_holder: 'FP Test', bank_name: 'Afriland', bank_account: '1234567890', bank_code: 'AFRICMCX' };
let tid; let vid; let did; let cid;

test.before(async () => {
  await models.sequelize.authenticate(); await require('../../src/middleware/session').init();
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  const login = await (await req('/login')).text();
  let r = await urlform('/login', new URLSearchParams({ _token: token(login), email: 'admin@ashialogistics.com', password: 'Admin@12345' }).toString()); assert.equal(r.status, 302);
  const tf = await (await req('/2fa')).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf);
  r = await urlform('/2fa', `_token=${token(tf)}&${code[1].split('').map((d) => `code[]=${d}`).join('&')}`); assert.equal(r.status, 302);
});
test.after(async () => { server.close(); await models.sequelize.close(); });

test('all nine menu pages render and load the client script (no 404/500)', async () => {
  for (const s of ['transporter-directory', 'transporter-onboarding', 'transporter-profile', 'transporter-kyc', 'transporter-fleet', 'vehicle-directory', 'driver-directory', 'transporter-contracts', 'transporter-performance']) {
    const r = await req('/admin/transporters/' + s); const h = await r.text(); assert.equal(r.status, 200, s);
    assert.match(h, /id="fp-root"/, s); assert.match(h, new RegExp(`data-slug="${s}"`)); csrf = /data-token="([^"]+)"/.exec(h)[1];
  }
  assert.equal((await req('/fp/fp.js')).status, 200, 'client script served');
  assert.equal((await req('/admin/transporters/nope-nope')).status, 404, 'unknown screen is a real 404');
});

test('unauthenticated API is refused', async () => {
  const r = await fetch(base + '/admin/fp-api/transporters', { redirect: 'manual', headers: { accept: 'application/json' } }); assert.ok([401, 302, 403].includes(r.status), String(r.status));
});

test('registration: validation, draft, duplicate checks, documents, submit', async () => {
  let r = await api('POST', '/transporters', { name: '' }); assert.equal(r.s, 422); assert.ok(r.j.errors.name);
  r = await api('POST', '/transporters', { ...base1, reg_step: 2 }); assert.equal(r.s, 201); tid = r.d.id; assert.equal(r.d.onboarding_status, 'Draft'); assert.match(r.d.code, /^TRN-/);
  r = await api('POST', '/transporters', { ...base1, name: 'Other' + stamp }); assert.equal(r.s, 409, 'duplicate email');
  r = await api('PUT', `/transporters/${tid}`, { ...base1, submit: true }); assert.equal(r.s, 422, 'submit without BRC document is refused');
  r = await upload('transporter', tid, 'Business Registration Certificate', '2030-01-01'); assert.equal(r.s, 201);
  r = await upload('transporter', tid, 'Other Supporting Document', null, 'application/x-msdownload', 'a.exe'); assert.equal(r.s, 422, 'executable upload rejected');
  r = await api('PUT', `/transporters/${tid}`, { ...base1, submit: true }); assert.equal(r.s, 200); assert.equal(r.d.onboarding_status, 'Pending');
  r = await api('GET', `/transporters?q=${stamp}`); assert.equal(r.d.total, 1, 'appears in directory');
  r = await api('POST', `/transporters/${tid}/status`, { status: 'Active' }); assert.equal(r.s, 422, 'cannot activate before onboarding approval');
});

test('onboarding approval does not verify KYC; KYC reject needs reason; approve needs verified docs', async () => {
  let r = await api('POST', `/transporters/${tid}/onboarding`, { decision: 'approve' }); assert.equal(r.d.status, 'Active'); assert.equal(r.d.kyc_status, 'Not Submitted');
  r = await api('POST', `/transporters/${tid}/kyc`, { action: 'submit' }); assert.equal(r.d.transporter.kyc_status, 'Pending Verification');
  r = await api('POST', `/transporters/${tid}/kyc`, { action: 'reject' }); assert.equal(r.s, 422);
  r = await api('POST', `/transporters/${tid}/kyc`, { action: 'approve' }); assert.equal(r.s, 422, 'unverified docs');
  const docs = (await api('GET', `/transporters/${tid}/kyc`)).d.documents;
  r = await api('PATCH', `/documents/${docs[0].id}`, { status: 'Rejected' }); assert.equal(r.s, 422, 'reason mandatory');
  r = await api('PATCH', `/documents/${docs[0].id}`, { status: 'Verified' }); assert.equal(r.s, 200);
  r = await api('POST', `/transporters/${tid}/kyc`, { action: 'request_documents', reason: 'Need insurance' }); assert.equal(r.d.transporter.kyc_status, 'Additional Documents Required');
  await api('POST', `/transporters/${tid}/kyc`, { action: 'submit' }); r = await api('POST', `/transporters/${tid}/kyc`, { action: 'approve' }); assert.equal(r.d.transporter.kyc_status, 'Approved');
  assert.equal((await api('GET', `/transporters/${tid}`)).d.kyc_status, 'Approved', 'synced to profile');
  assert.equal((await api('GET', `/transporters?kyc=Approved&q=${stamp}`)).d.total, 1, 'synced to directory');
});

test('vehicles and drivers link to the transporter; assignment conflicts blocked', async () => {
  let r = await api('POST', '/vehicles', { transporter_id: tid, plate: `LT ${stamp} FP`, type: 'Flatbed', insurance_expiry: '2030-01-01' }); assert.equal(r.s, 201); vid = r.d.id;
  r = await api('POST', '/vehicles', { transporter_id: tid, plate: `lt ${stamp} fp`, type: 'Flatbed' }); assert.equal(r.s, 409, 'duplicate plate');
  r = await api('POST', '/drivers', { transporter_id: tid, name: 'Drv One', phone: `+2377${stamp}`, licence: `DL${stamp}`, licence_expiry: '2030-01-01', vehicle_id: vid }); assert.equal(r.s, 201); did = r.d.id; assert.equal(r.d.vehicle_id, vid);
  r = await api('POST', '/drivers', { transporter_id: tid, name: 'Drv Two', phone: `+2378${stamp}`, licence: `DM${stamp}`, licence_expiry: '2030-01-01' }); const d2 = r.d.id;
  r = await api('POST', `/drivers/${d2}/assign`, { vehicle_id: vid }); assert.equal(r.s, 409, 'vehicle already assigned');
  r = await api('DELETE', `/vehicles/${vid}`); assert.equal(r.s, 409, 'cannot delete assigned vehicle');
  const p = (await api('GET', `/transporters/${tid}/profile`)).d; assert.equal(p.vehicles.length, 1); assert.equal(p.drivers.length, 2);
  const f = (await api('GET', `/transporters/${tid}/fleet`)).d; assert.equal(f.kpis.vehicles, 1); assert.equal(f.kpis.drivers, 2);
  r = await api('POST', `/vehicles/${vid}/verification`, { status: 'Verified' }); assert.equal(r.s, 200);
  r = await api('POST', `/drivers/${did}/release`); assert.equal(r.s, 200); r = await api('POST', `/drivers/${d2}/assign`, { vehicle_id: vid }); assert.equal(r.s, 200, 'reassign after release');
  r = await api('PUT', `/vehicles/${vid}`, { transporter_id: tid, plate: `LT ${stamp} FP`, type: 'Flatbed', status: 'Maintenance' }); assert.equal(r.s, 200);
  assert.equal((await api('GET', `/transporters/${tid}/fleet`)).d.kpis.maintenance, 1, 'fleet overview updates');
});

test('contracts, commissions, performance and rating', async () => {
  let r = await api('POST', '/contracts', { transporter_id: tid, start_date: '2026-01-01', end_date: '2025-01-01', commission_type: 'Percentage', commission_pct: 5 }); assert.equal(r.s, 422);
  r = await api('POST', '/contracts', { transporter_id: tid, start_date: '2026-01-01', end_date: '2027-12-31', commission_type: 'Percentage', commission_pct: 7.5 }); assert.equal(r.s, 201); cid = r.d.id;
  r = await api('POST', `/contracts/${cid}/activate`); assert.equal(r.s, 409, 'signed agreement required');
  assert.equal((await upload('contract', cid, 'Signed Agreement')).s, 201);
  r = await api('POST', `/contracts/${cid}/activate`); assert.equal(r.d.status, 'Active');
  assert.equal((await api('GET', `/transporters/${tid}/profile`)).d.activeContract.id, cid, 'contract on profile');
  r = await api('POST', `/contracts/${cid}/renew`, { end_date: '2029-12-31' }); assert.equal(r.s, 201);
  r = await api('POST', `/contracts/${cid}/terminate`, { reason: 'x' }); assert.equal(r.s, 409, 'renewed contract cannot be terminated');
  r = await api('POST', `/transporters/${tid}/commissions/calculate`); assert.equal(r.s, 200); assert.equal(r.d.created, 0, 'no fabricated commissions');
  r = await api('GET', `/transporters/${tid}/performance`); assert.equal(r.d.orders, 0); assert.equal(r.d.onTimePct, null);
  r = await api('POST', `/transporters/${tid}/ratings`, { rating: 9 }); assert.equal(r.s, 422);
  r = await api('POST', `/transporters/${tid}/ratings`, { rating: 4, review: 'Good' }); assert.equal(r.s, 201);
  assert.equal((await api('GET', `/transporters/${tid}/performance`)).d.avgRating, 4);
});

test('status workflow, delete restrictions, 404s, list endpoints', async () => {
  let r = await api('POST', `/transporters/${tid}/status`, { status: 'Suspended' }); assert.equal(r.s, 422, 'reason required');
  r = await api('POST', `/transporters/${tid}/status`, { status: 'Suspended', reason: 'Audit' }); assert.equal(r.d.status, 'Suspended');
  r = await api('POST', '/vehicles', { transporter_id: tid, plate: `ZZ${stamp}`, type: 'Box' }); assert.equal(r.s, 409, 'suspended transporter cannot add vehicles');
  r = await api('DELETE', `/transporters/${tid}`); assert.equal(r.s, 409, 'has vehicles/drivers');
  for (const p of ['/transporters/999999', '/vehicles/999999', '/drivers/999999', '/contracts/999999', '/transporters/999999/profile', '/nonexistent']) assert.equal((await api('GET', p)).s, 404, p);
  for (const p of ['/reference', '/alerts', '/fleet', '/kyc', '/performance', '/vehicles', '/drivers', '/contracts', '/commissions', `/transporters/${tid}/kyc`, `/transporters/${tid}/vehicles`, `/transporters/${tid}/drivers`, `/transporters/${tid}/contracts`, `/transporters/${tid}/commissions`, `/transporters/${tid}/ratings`]) assert.equal((await api('GET', p)).s, 200, p);
});

test('server-side CSV and PDF export honour filters', async () => {
  let r = await req(`/admin/fp-api/transporters/export/csv?q=${stamp}`); assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /csv/);
  const t = await r.text(); assert.ok(t.includes(`FP Test ${stamp}`) && t.split('\n').length <= 3, 'filtered CSV');
  r = await req(`/admin/fp-api/transporters/export/pdf?q=${stamp}`); assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /pdf/);
  assert.equal(Buffer.from(await r.arrayBuffer()).subarray(0, 4).toString(), '%PDF');
  assert.equal((await req('/admin/fp-api/transporters/export/xls')).status, 404);
});

test('delivery event creates the commission and feeds performance (real event path)', async () => {
  const Workflow = require('../../src/services/Workflow');
  const cust = (await models.Customer.findOne()) || (await models.Customer.create({ code: 'FPC' + stamp, name: 'FP Cust ' + stamp, phone: '+237600' + stamp, city: 'Douala', kyc_status: 'Approved', status: 'Active' }));
  const ship = await models.Shipment.create({ customer_id: cust.id, service: 'Road Freight', containers: 1, number: `FP${stamp}`, status: 'In Transit', value: 200000, origin: 'Douala', destination: 'Yaounde', eta: new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10) });
  await models.Dispatch.create({ shipment_id: ship.id, transporter_id: tid, status: 'Assigned', dispatched_at: new Date() });
  await Workflow.markDelivered(ship);
  const c = (await api('GET', `/transporters/${tid}/commissions`)).d.rows.filter((x) => x.shipment_id === ship.id);
  assert.equal(c.length, 1, 'one commission row created automatically'); assert.equal(Number(c[0].commission_amount), 15000, '7.5% of 200000'); assert.equal(c[0].status, 'Pending');
  await Workflow.markDelivered(ship); assert.equal((await api('GET', `/transporters/${tid}/commissions`)).d.rows.filter((x) => x.shipment_id === ship.id).length, 1, 'idempotent');
  const p = (await api('GET', `/transporters/${tid}/performance`)).d; assert.equal(p.orders, 1); assert.equal(p.completed, 1); assert.equal(p.onTimePct, 100);
  let r = await api('POST', `/commissions/${c[0].id}/status`, { status: 'Paid' }); assert.equal(r.s, 409, 'must be approved first');
  r = await api('POST', `/commissions/${c[0].id}/status`, { status: 'Approved' }); assert.equal(r.s, 200); r = await api('POST', `/commissions/${c[0].id}/status`, { status: 'Paid' }); assert.equal(r.d.status, 'Paid');
  r = await api('POST', `/transporters/${tid}/ratings`, { rating: 5, shipment_id: ship.id }); assert.equal(r.s, 201); r = await api('POST', `/transporters/${tid}/ratings`, { rating: 5, shipment_id: ship.id }); assert.equal(r.s, 409, 'shipment rated once');
});
