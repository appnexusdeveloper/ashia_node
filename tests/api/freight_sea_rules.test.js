'use strict';
// Sea-freight booking rules: required fields schema, landlocked gateways, port seed, edit rule, category label, per-field errors, login prefill, admin detail.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');

let server; let base; let tok;
const stamp = Date.now().toString().slice(-6); const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
async function api(method, path, { body, t } = {}) {
  const headers = t ? { authorization: `Bearer ${t}` } : {}; if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`${base}/api/v1${path}`, { method, headers, body: method === 'GET' || body === undefined ? undefined : JSON.stringify(body) });
  const x = await r.text(); let b; try { b = JSON.parse(x); } catch { b = x; } return { status: r.status, body: b };
}
const sea = (o = {}) => ({ scope: 'international', mode: 'sea', trade_type: 'import', category: 'fmcg', origin: 'Nhava Sheva', destination: 'Douala', pickup_date: day(5), weight_kg: 4000, packages: 20, cargo_description: 'Packed foods',
  load_type: 'LCL', volume_cbm: 12, port_of_loading: 'INNSA', port_of_discharge: 'CMDLA', supplier_name: 'Acme Exports', origin_country: 'IN', destination_country: 'CM', ...o });
const fields = (r) => r.body.error.field_errors;

test.before(async () => {
  await models.sequelize.authenticate(); await require('../../src/middleware/session').init();
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  const r = await api('POST', '/auth/register', { body: { name: 'Sea Rules', phone: `+23766${stamp}9`, email: `sea${stamp}@example.com`, password: 'Passw0rd!x', account_type: 'company' } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); tok = r.body.data.access_token;
});
test.after(async () => { await new Promise((r) => server.close(r)); });

test('1. required fields are machine-readable and match validation', async () => {
  const r = await api('GET', '/freight/required-fields?scope=international&mode=sea&trade_type=import&load_type=LCL');
  assert.equal(r.status, 200); const d = r.body.data;
  for (const k of ['port_of_loading', 'port_of_discharge', 'volume_cbm', 'supplier_name']) assert.ok(d.required.includes(k), k);
  assert.ok(d.optional.includes('hs_code'));
  assert.deepEqual(d.conditional.volume_cbm.required_when, { load_type: 'LCL' });
  const fcl = (await api('GET', '/freight/required-fields?scope=international&mode=sea&trade_type=import&load_type=FCL')).body.data;
  assert.ok(!fcl.required.includes('volume_cbm') && fcl.required.includes('container_size'));
  const bad = await api('POST', '/customer/freight/bookings', { t: tok, body: sea({ port_of_loading: '', port_of_discharge: '', volume_cbm: '' }) });
  assert.equal(bad.status, 422); for (const k of ['port_of_loading', 'port_of_discharge', 'volume_cbm']) assert.ok(d.required.includes(k) && fields(bad)[k], k);
});

test('2. landlocked Chad import is possible through the Douala gateway', async () => {
  const r = await api('POST', '/customer/freight/bookings', { t: tok, body: sea({ destination: 'N\'Djamena', destination_country: 'TD', port_of_discharge: 'Douala' }) });
  assert.equal(r.status, 201, JSON.stringify(r.body)); const d = r.body.data.details;
  assert.equal(d.transit_country, 'CM'); assert.equal(d.final_destination_country, 'TD'); assert.equal(d.destination_country, 'TD');
  const no = await api('POST', '/customer/freight/bookings', { t: tok, body: sea({ destination_country: 'TD', port_of_discharge: 'Shanghai' }) });
  assert.equal(no.status, 422); assert.match(fields(no).port_of_discharge[0], /in CN, not in the destination country TD/);
  const coastal = await api('POST', '/customer/freight/bookings', { t: tok, body: sea({ destination_country: 'GA', port_of_discharge: 'Douala' }) });
  assert.equal(coastal.status, 422, 'a coastal country still needs a port in that country');
});

test('3. ports exist for every supported origin country incl. India', async () => {
  const r = await api('GET', '/seaports'); const codes = r.body.data.map((p) => p.code);
  for (const c of ['INNSA', 'INMUN', 'CNSHA', 'AEJEA', 'FRLEH', 'BEANR', 'CMDLA', 'TRMER', 'NLRTM']) assert.ok(codes.includes(c), c);
  assert.deepEqual((await api('GET', '/seaports?country=IN')).body.data.map((p) => p.code).sort().slice(0, 2), ['INCCU', 'INCOK']);
  assert.ok((await api('GET', '/seaports?country=TD')).body.data.some((p) => p.code === 'CMDLA'), 'landlocked country lists its gateway ports');
  const ok = await api('POST', '/customer/freight/bookings', { t: tok, body: sea({ port_of_loading: 'Mundra' }) }); assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const wrongOrigin = await api('POST', '/customer/freight/bookings', { t: tok, body: sea({ port_of_loading: 'Shanghai' }) }); assert.equal(wrongOrigin.status, 422);
});

test('3b. admin-managed ports and landlocked gateways are honoured', async () => {
  const [{ id: cid }] = await models.sequelize.query("SELECT id FROM countries WHERE iso2 = 'IN'", { type: 'SELECT' }).then((x) => (x.length ? x : [{ id: null }]));
  if (cid) {
    await models.sequelize.query("INSERT INTO sea_ports (ref, name, port_code, country_id, port_type, status, created_at, updated_at) VALUES ('PORT-T1','Visakhapatnam','INVTZ',:c,'Seaport','Operational',:t,:t)", { replacements: { c: cid, t: new Date() } });
    await require('../../src/support/FreightConfig').loadPorts(true);
    assert.ok((await api('GET', '/seaports?country=IN')).body.data.some((p) => p.code === 'INVTZ'));
  }
});

test('4. edit rule is enforced and exposed; 5. category is a label; 6. all errors at once', async () => {
  const c = await api('POST', '/customer/freight/bookings', { t: tok, body: sea() }); assert.equal(c.status, 201); const b = c.body.data;
  assert.equal(b.customer_status, 'Submitted'); assert.equal(b.editable, true); assert.match(b.edit_rule, /Pending/);
  assert.deepEqual(b.category, { code: 'fmcg', label: 'FMCG products' }); assert.equal(b.category_label, 'FMCG products'); assert.equal(b.details.category_label, 'FMCG products');
  assert.equal((await api('PUT', `/customer/freight/bookings/${b.id}`, { t: tok, body: { weight_kg: 4100 } })).status, 200);
  // once a quotation is issued the booking is locked
  await models.sequelize.query("UPDATE quotations SET status='Approved', amount=500000 WHERE booking_id=:i", { replacements: { i: b.id } });
  const locked = await api('PUT', `/customer/freight/bookings/${b.id}`, { t: tok, body: { weight_kg: 4200 } });
  assert.equal(locked.status, 409); assert.match(locked.body.error.message, /quotation/);
  const g = (await api('GET', `/customer/freight/bookings/${b.id}`, { t: tok })).body.data; assert.equal(g.editable, false); assert.ok(g.edit_blocked_reason);
  const c2 = await api('POST', '/customer/freight/bookings', { t: tok, body: sea({ packages: 21 }) }); await models.sequelize.query("UPDATE bookings SET status='Approved' WHERE id=:i", { replacements: { i: c2.body.data.id } });
  assert.equal((await api('PUT', `/customer/freight/bookings/${c2.body.data.id}`, { t: tok, body: { weight_kg: 1 } })).status, 409);
  const many = await api('POST', '/customer/freight/bookings', { t: tok, body: sea({ weight_kg: 0, packages: 0, port_of_loading: '', port_of_discharge: '', cargo_description: '', supplier_name: '', pickup_date: '' }) });
  assert.equal(many.status, 422); assert.ok(Object.keys(fields(many)).length >= 7, Object.keys(fields(many)).join(','));
});

test('admin booking detail shows what the customer app sent, with required-document status', async () => {
  const c = await api('POST', '/customer/freight/bookings', { t: tok, body: sea({ packages: 33, supplier_name: 'Detail Supplier' }) }); assert.equal(c.status, 201);
  const d = await require('../../src/services/BookingOps').get(c.body.data.id); const fi = d.booking.freight_info;
  assert.equal(fi.supplier_name, 'Detail Supplier'); assert.equal(fi.origin_country, 'IN'); assert.equal(fi.destination_country, 'CM'); assert.equal(fi.port_of_loading, 'Nhava Sheva (JNPT)'); assert.equal(fi.port_of_discharge, 'Douala');
  assert.equal(fi.load_type, 'LCL'); assert.equal(Number(fi.volume_cbm), 12); assert.equal(Number(fi.weight_kg), 4000); assert.equal(Number(fi.packages), 33); assert.ok(fi.pickup_date);
  assert.deepEqual(fi.required_documents.map((x) => x.label).sort(), ['Bill of Lading', 'Commercial Invoice', 'Import Permit', 'Packing List']);
  assert.ok(fi.required_documents.every((x) => x.status === 'Not uploaded'));
});

test('login page never ships credentials', async () => {
  const h = await (await fetch(`${base}/login`)).text();
  assert.ok(!h.includes('Admin@12345') && !h.includes('admin@ashialogistics.com'));
});
