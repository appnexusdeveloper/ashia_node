'use strict';
// Customer app completion: auth extras (2FA, email verify, Google), settings, company, addresses, payment methods, sessions,
// KYC + draft uploads, signed downloads/PDFs, statistics, refunds, disputes, booking confirm, locations, international routes.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') {
  throw new Error('These tests create records. Run them with `npm test` (isolated SQLite) - refusing to write to the configured database.');
}
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');

let server; let base; let A; let B; let custA; let userA;
const realFetch = global.fetch; const stub = { handler: null };
global.fetch = (url, opts) => (stub.handler && /nominatim|oauth2\.googleapis/.test(String(url)) ? stub.handler(String(url)) : realFetch(url, opts));
const jres = (data, status = 200) => Promise.resolve(new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } }));

async function api(method, path, { body, token } = {}) {
  const res = await realFetch(`${base}/api/v1${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text(); let b; try { b = JSON.parse(text); } catch (e) { b = text; }
  return { status: res.status, body: b, headers: res.headers };
}
async function upload(path, token, fields, file) {
  const fd = new FormData(); for (const [k, v] of Object.entries(fields || {})) fd.append(k, v);
  if (file) fd.append(file.field || 'file', new Blob([file.data], { type: file.type || 'application/octet-stream' }), file.name);
  const res = await realFetch(`${base}/api/v1${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: fd });
  return { status: res.status, body: await res.json() };
}
const run = (q, r = {}) => models.sequelize.query(q, { replacements: r });
const sql = (q, r = {}) => models.sequelize.query(q, { replacements: r, type: 'SELECT' });
const stamp = Date.now().toString().slice(-6);
const days = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF'); const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(32)]);
async function register(type, n) {
  const phone = `+23765${stamp}${n}`;
  const r = await api('POST', '/auth/register', { body: { name: `CC ${n}`, phone, email: `c${n}${stamp}@example.com`, password: 'Passw0rd!x', account_type: type } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); return { token: r.body.data.access_token, id: r.body.data.user.id, phone, email: `c${n}${stamp}@example.com` };
}

test.before(async () => {
  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
  const a = await register('individual', 1); const b = await register('company', 2); A = a.token; B = b.token; userA = a;
  await api('GET', '/customer/profile', { token: A }); await api('GET', '/customer/profile', { token: B });
  [custA] = await sql("SELECT id FROM customers WHERE name='CC 1'");
});
test.after(() => { global.fetch = realFetch; server.close(); });


const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
test('profile: alt_phone persists, clears, validates; contact route', async () => {
  let r = await api('PATCH', '/customer/profile', { token: A, body: { name: 'Amit test 1', alt_phone: '+918859658090', alternate_phone: '+918859658090', full_name: 'Amit test 1' } });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.data.alt_phone, '+918859658090'); assert.equal(r.body.data.alt_phone_verified, false);
  r = await api('GET', '/customer/profile', { token: A }); assert.equal(r.body.data.alt_phone, '+918859658090');
  r = await api('GET', '/customer/profile/contact', { token: A }); assert.equal(r.status, 200); assert.equal(r.body.data.alt_phone, '+918859658090');
  r = await api('PATCH', '/customer/profile', { token: A, body: { alt_phone: 'abc' } }); assert.equal(r.status, 422); assert.ok(r.body.error.field_errors.alt_phone, JSON.stringify(r.body));
  r = await api('PATCH', '/customer/profile', { token: A, body: { alt_phone: '' } }); assert.equal(r.status, 200); assert.equal(r.body.data.alt_phone, null);
  assert.equal((await api('GET', '/customer/profile', { token: A })).body.data.alt_phone, null);
});
test('profile: national id via PATCH and PUT /personal shows in GET', async () => {
  let r = await api('PATCH', '/customer/profile', { token: A, body: { national_id: 'ID-12345' } }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.data.id_number, 'ID-12345');
  assert.equal((await api('GET', '/customer/profile', { token: A })).body.data.id_number, 'ID-12345');
  await api('PUT', '/customer/profile/personal', { token: A, body: { first_name: 'A', last_name: 'B', id_number: 'XY99' } });
  assert.equal((await api('GET', '/customer/profile', { token: A })).body.data.id_number, 'XY99');
});
test('profile photo: multipart upload, bad file, served back', async () => {
  let r = await upload('/customer/profile/photo', A, {}, { field: 'file', data: JPG, type: 'image/jpeg', name: 'me.jpg' });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.match(r.body.data.photo_url, /\/api\/v1\/avatars\/\d+-[a-f0-9]{24}\.jpg$/);
  const img = await realFetch(r.body.data.photo_url.replace(/^https?:\/\/[^/]+/, base)); assert.equal(img.status, 200);
  assert.equal((await api('GET', '/customer/profile', { token: A })).body.data.photo_url, r.body.data.photo_url);
  r = await upload('/customer/profile/photo', A, {}, { field: 'file', data: Buffer.from('not an image'), type: 'image/jpeg', name: 'x.jpg' }); assert.equal(r.status, 422); assert.ok(r.body.error.field_errors.photo);
  r = await upload('/customer/profile/photo', A, {}, null); assert.equal(r.status, 422);
});
test('verification submit: replaces note, status Pending', async () => {
  let r = await api('PUT', '/customer/verification/submit', { token: A, body: { note: 'first' } }); assert.equal(r.status, 200); assert.equal(r.body.data.status, 'Pending');
  r = await api('PUT', '/customer/verification/submit', { token: A, body: {} }); assert.equal(r.body.data.note, null);
  r = await api('GET', '/customer/verification/submit', { token: A }); assert.equal(r.body.data.status, 'Pending'); assert.equal(r.body.data.note, null);
});
test('addresses: aliases in, address_lines out, E.164, instructions, geo', async () => {
  let r = await api('POST', '/customer/addresses', { token: A, body: { label: 'Karan', type: 'pickup', country_code: 'IN', city: 'Nagpur', address_lines: 'Plot 4, MIDC Road', line1: 'Plot 4, MIDC Road', address: 'Plot 4, MIDC Road', contact_name: 'Karan', contact_phone: '+916617789745', instructions: 'Gate 2' } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); const id = r.body.data.id; assert.equal(r.body.data.address_lines, 'Plot 4, MIDC Road');
  r = await api('GET', '/customer/addresses', { token: A }); const a = r.body.data.find((x) => x.id === id);
  assert.equal(a.address_lines, 'Plot 4, MIDC Road'); assert.equal(a.contact_phone, '+916617789745'); assert.equal(a.instructions, 'Gate 2'); assert.equal(a.country_code, 'IN'); assert.equal(a.type, 'pickup');
  r = await api('PATCH', `/customer/addresses/${id}`, { token: A, body: { address: 'New Street 9', instructions: null } }); assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.address_lines, 'New Street 9'); assert.equal(r.body.data.instructions, null);
  r = await api('PATCH', `/customer/addresses/${id}/geo-point`, { token: A, body: { lat: 21.14, lon: 79.08 } }); assert.equal(r.status, 200);
  assert.equal((await api('GET', `/customer/addresses/${id}`, { token: A })).body.data.geo_point.lng, 79.08);
});
test('contacts: role + E.164 phone', async () => {
  let r = await api('POST', '/customer/contacts', { token: A, body: { name: 'Rec', phone: '918565565646', role: 'receiver' } }); assert.equal(r.status, 201, JSON.stringify(r.body));
  r = await api('GET', '/customer/contacts', { token: A }); assert.equal(r.body.data[0].phone, '+918565565646'); assert.equal(r.body.data[0].role, 'receiver');
});
test('locations: reverse-geocode lng/lon + errors, search shape', async () => {
  stub.handler = (u) => jres(/reverse/.test(u) ? { display_name: 'Mumbai, India', address: { city: 'Mumbai', state: 'Maharashtra', country: 'India', country_code: 'in' } } : [{ display_name: 'Mumbai, India', lat: '19.07', lon: '72.87', type: 'city', address: { city: 'Mumbai', country_code: 'in' } }]);
  for (const k of ['lng', 'lon']) { const r = await api('GET', `/locations/reverse-geocode?lat=19.076&${k}=72.8777`, { token: A }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.data.city, 'Mumbai'); assert.equal(r.body.data.lng, 72.8777); }
  let r = await api('GET', '/locations/reverse-geocode?lat=999&lng=1', { token: A }); assert.equal(r.status, 422); assert.ok(r.body.error.field_errors.lat);
  r = await api('GET', '/locations/search?q=mumbai', { token: A }); assert.equal(r.status, 200); assert.equal(r.body.data[0].country_code, 'IN'); assert.equal(r.body.data[0].city, 'Mumbai');
  stub.handler = null;
});
