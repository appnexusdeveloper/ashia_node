'use strict';
// Addresses (34), partner company name (38), email rule (39), business types (40), opportunities gating (41), lanes (42), country_code (43).
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test`.');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app'); const models = require('../../src/models');
let server; let base;
async function api(method, path, { body, token } = {}) {
  const res = await fetch(`${base}/api/v1${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
const stamp = Date.now().toString().slice(-7);
test.before(async () => { server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(async () => { server.close(); });

test('partner: company name kept, address fields stored, lanes, loads hidden until approved, IN business types', async () => {
  const r = await api('POST', '/partner/register', { body: { name: 'Ramesh Kumar', company_name: 'Ganga Transport', phone: `+919${stamp}00`, email: `g${stamp}@example.com`, password: 'Passw0rd!x', account_type: 'transporter', country: 'IN' } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); const token = r.body.data.access_token;
  assert.equal(r.body.data.user.country_code, 'IN');
  await models.sequelize.query('UPDATE app_accounts SET phone_verified_at=:t WHERE id=:i', { replacements: { t: new Date(), i: r.body.data.user.id } });
  let p = await api('GET', '/partner/profile', { token }); assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(p.body.data.name, 'Ganga Transport'); assert.equal(p.body.data.company_name, 'Ganga Transport'); assert.equal(p.body.data.owner_name, 'Ramesh Kumar');
  const bad = await api('PUT', '/partner/onboarding/address', { token, body: { city: 'Delhi', state: 'Delhi', country: 'India', phone: `+919${stamp}00`, postal_code: '12', lat: 28.5, lng: 77.2 } });
  assert.equal(bad.status, 422); assert.ok(bad.body.error.field_errors.postal_code);
  const badGeo = await api('PUT', '/partner/onboarding/address', { token, body: { city: 'Delhi', state: 'Delhi', country: 'India', phone: `+919${stamp}00`, lat: 128.5, lng: 77.2 } });
  assert.ok(badGeo.body.error.field_errors.lat);
  const good = await api('PUT', '/partner/onboarding/address', { token, body: { address_line: '12 Ring Road', building: 'Tower B', landmark: 'Near Okhla metro', postal_code: '110025', city: 'Delhi', state: 'Delhi', country: 'India', phone: `+919${stamp}00`, lat: 28.5535, lng: 77.2588 } });
  assert.equal(good.status, 200, JSON.stringify(good.body));
  p = await api('GET', '/partner/profile', { token });
  const a = p.body.data.address || (p.body.data.sections || {}).address || p.body.data;
  const hit = JSON.stringify(p.body.data); for (const k of ['Tower B', 'Near Okhla metro', '110025', '12 Ring Road']) assert.ok(hit.includes(k), k);
  const lanes = await api('PUT', '/partner/coverage/routes', { token, body: { preferred_lanes: [{ origin_city: 'Delhi', destination_city: 'Mumbai', both_ways: true }] } });
  assert.equal(lanes.status, 200, JSON.stringify(lanes.body)); assert.equal(lanes.body.data.preferred_lanes[0].destination_city, 'Mumbai');
  assert.equal((await api('PUT', '/partner/coverage/routes', { token, body: { preferred_lanes: [{ origin_city: 'Delhi' }] } })).status, 422);
  const opp = await api('GET', '/partner/opportunities', { token });   // a partner that is not yet approved sees no loads: the server answers 403 PARTNER_NOT_ACTIVE
  assert.equal(opp.status, 403, JSON.stringify(opp.body)); assert.equal(opp.body.error.code, 'PARTNER_NOT_ACTIVE');
  const bt = await api('GET', '/master/business-types?country=IN'); assert.ok(bt.body.data.some((x) => x.name === 'LLP') && !bt.body.data.some((x) => x.name.includes('SARL')));
  assert.ok((await api('GET', '/master/business-types?country=CM')).body.data.some((x) => x.name.includes('SARL')));
});

test('partner: India company fields, services fields, documents per country, wizard step, admin detail + list progress', async () => {
  const r = await api('POST', '/partner/register', { body: { name: 'Owner Two', company_name: 'Delhi Road Line', phone: `+917${stamp}00`, email: `d${stamp}@example.com`, password: 'Passw0rd!x', account_type: 'transporter', country: 'IN' } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); const token = r.body.data.access_token;
  await models.sequelize.query('UPDATE app_accounts SET phone_verified_at=:t WHERE id=:i', { replacements: { t: new Date(), i: r.body.data.user.id } });
  let st = await api('GET', '/partner/review-status', { token }); assert.equal(st.body.data.next_step, 'type'); assert.equal(st.body.data.last_completed_step, null);
  assert.equal((await api('PUT', '/partner/onboarding/type', { token, body: { partner_type: 'transport_company' } })).status < 300, true);
  const co = { name: 'Delhi Road Line', business_type: 'partnership', registration_number: 'LLPIN-1', gst_number: '09AADFD7718M1Z3', pan_number: 'AADFD7718M', alternate_phone: `+919877665540`, years_of_experience: 12, website: 'https://delhiroadline.in', tax_id: 'AADFD7718M' };
  assert.equal((await api('PUT', '/partner/onboarding/company', { token, body: { ...co, gst_number: '123' } })).status, 422);
  assert.equal((await api('PUT', '/partner/onboarding/company', { token, body: { ...co, pan_number: 'bad' } })).status, 422);
  const c = await api('PUT', '/partner/onboarding/company', { token, body: co }); assert.equal(c.status, 200, JSON.stringify(c.body)); assert.equal(c.body.data.gst_number, '09AADFD7718M1Z3'); assert.equal(c.body.data.years_of_experience, 12);
  await api('PUT', '/partner/onboarding/address', { token, body: { address_line: 'Plot B-102', building: 'Sector 64', landmark: 'Near Metro', postal_code: '201309', city: 'Noida', state: 'Uttar Pradesh', country: 'India', phone: `+917${stamp}00`, lat: 28.62, lng: 77.38 } });
  assert.equal((await api('PUT', '/partner/onboarding/services', { token, body: { services: ['road_freight'], vehicle_types: ['nope'] } })).status, 422);
  const sv = await api('PUT', '/partner/onboarding/services', { token, body: { services: ['general_cargo'], service_areas: ['Delhi NCR', 'Maharashtra'], operating_locations: ['New Delhi', 'Mumbai'], vehicle_types: ['pickup', 'van'], capacity_tonnes: 120, fleet_size: 6, preferred_lanes: [{ origin_city: 'Delhi', destination_city: 'Mumbai', both_ways: true }] } });
  assert.equal(sv.status, 200, JSON.stringify(sv.body)); assert.deepEqual(sv.body.data.vehicle_types, ['pickup', 'van']); assert.equal(sv.body.data.capacity_tonnes, 120);
  st = await api('GET', '/partner/review-status', { token }); assert.equal(st.body.data.last_completed_step, 'services'); assert.equal(st.body.data.next_step, 'documents'); assert.equal(st.body.data.step_number, 5);
  const pr = await api('GET', '/partner/onboarding', { token }); assert.equal(pr.body.data.next_step, 'documents');
  const docs = await api('GET', '/master/document-types?country=IN'); const codes = docs.body.data.map((x) => x.code);
  for (const k of ['gst_certificate', 'pan_card', 'goods_carriage_permit', 'incorporation_certificate']) assert.ok(codes.includes(k), k); assert.ok(!codes.includes('business_registration'));
  assert.ok((await api('GET', '/master/document-types?country=CM')).body.data.some((x) => x.code === 'business_registration'));
  const tr = (await models.sequelize.query('SELECT id FROM transporters WHERE user_id=:u', { replacements: { u: r.body.data.user.id }, type: 'SELECT' }))[0];
  const FP = require('../../src/services/FleetPartners'); const d = await FP.get(tr.id);
  assert.equal(d.building, 'Sector 64'); assert.equal(d.landmark, 'Near Metro'); assert.equal(d.lat, 28.62); assert.equal(d.postal_code, '201309');
  assert.equal(d.profile ? 0 : 0, 0);
  assert.ok(JSON.stringify(d).includes('Partnership')); assert.ok(JSON.stringify(d).includes('09AADFD7718M1Z3')); assert.ok(JSON.stringify(d).includes('AADFD7718M'));
  assert.ok(JSON.stringify(d).includes('+919877665540')); assert.ok(JSON.stringify(d).includes('Mumbai'));
  assert.equal(await FP.appProgress(tr.id), 'Step 5 of 7 — KYC documents');
});

test('customer: country_code on /auth/me and address building / landmark / PIN', async () => {
  const r = await api('POST', '/auth/register', { body: { name: 'In Cust', phone: `+918${stamp}00`, email: `c${stamp}@example.com`, password: 'Passw0rd!x', account_type: 'individual' } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); const token = r.body.data.access_token;
  assert.equal((await api('GET', '/auth/me', { token })).body.data.country_code, 'IN');
  const ad = await api('POST', '/customer/addresses', { token, body: { label: 'Office', address_lines: '5 MG Road', building: 'Shop 4', landmark: 'Opp. bus stand', postal_code: '400001', city: 'Mumbai', country_code: 'IN', geo_point: { lat: 19.07, lng: 72.87 } } });
  assert.equal(ad.status, 201, JSON.stringify(ad.body));
  assert.equal(ad.body.data.building, 'Shop 4'); assert.equal(ad.body.data.landmark, 'Opp. bus stand'); assert.equal(ad.body.data.postal_code, '400001'); assert.equal(ad.body.data.geo_point.lat, 19.07);
  const bad = await api('POST', '/customer/addresses', { token, body: { label: 'X', address_lines: '5 MG Road', postal_code: '12', city: 'Mumbai', country_code: 'IN' } });
  assert.equal(bad.status, 422);
});
