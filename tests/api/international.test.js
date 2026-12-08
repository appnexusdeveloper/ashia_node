'use strict';
// End-to-end test of the International Freight module: 9 pages, detail pages, JSON API, workflows, validation, RBAC and integration.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const { sequelize, User } = require('../../src/models');
let server; let base;
const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const stamp = Date.now().toString().slice(-6);
const hoursFromNow = (h) => new Date(Date.now() + h * 3600000).toISOString().slice(0, 16);

class Client {
  constructor() { this.jar = {}; this.csrf = ''; }
  cookies() { return Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; '); }
  async req(path, opts = {}) {
    const res = await fetch(base + path, { redirect: 'manual', ...opts, headers: { cookie: this.cookies(), ...(opts.headers || {}) } });
    for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); this.jar[kv.slice(0, i)] = kv.slice(i + 1); }
    return res;
  }
  async login(email, password) {
    const token = (html) => (/name="_token" value="([^"]+)"/.exec(html) || [])[1];
    const page = await (await this.req('/login')).text();
    let r = await this.req('/login', { method: 'POST', body: new URLSearchParams({ _token: token(page), email, password }).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(r.status, 302, 'login redirect');
    const tf = await (await this.req('/2fa')).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf);
    r = await this.req('/2fa', { method: 'POST', body: `_token=${token(tf)}&${code[1].split('').map((d) => `code[]=${d}`).join('&')}`, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(r.status, 302, '2fa redirect');
    const dash = await (await this.req('/admin/international/intl-overview')).text();
    this.csrf = (/data-token="([^"]+)"/.exec(dash) || [])[1] || '';
    // Read-only roles may not open International Freight, but still need a session CSRF token
    // to exercise the API's role authorization response instead of failing CSRF first.
    if (!this.csrf) { const page = await (await this.req('/admin/shipments/all-shipments')).text(); this.csrf = (/data-token="([^"]+)"/.exec(page) || [])[1] || ''; }
    return this;
  }
  async api(method, path, body, form) {
    const headers = { 'x-csrf-token': this.csrf, accept: 'application/json' }; if (body) headers['content-type'] = 'application/json';
    const r = await this.req('/admin/api/international-freight' + path, { method, body: form || (body ? JSON.stringify(body) : undefined), headers });
    const j = await r.json().catch(() => ({})); return { s: r.status, j, d: j.data };
  }
  async page(path) { const r = await this.req(path); return { s: r.status, text: await r.text() }; }
}
let admin; let viewer; let ops; const S = {};
async function mkUser(name, role) { const email = `${role}${stamp}${name}@example.com`; const u = await User.create({ name: `${name} ${role}`, email, role, is_active: true, password: await User.hashPassword('Pass@12345'), email_verified_at: new Date() }); return { u, email }; }

// Unique, valid identifiers per run (vessel IMO, AWB with its mod-7 check digit, ISO 6346 container number) so the file can be rerun on the same database.
const uniq7 = () => String(1000000 + Math.floor(Math.random() * 8999999));
const AWB = () => { const n = uniq7(); return `176-${n}${Number(n) % 7}`; };
const CONTAINER = () => { const base = `TEMU${String(100000 + Math.floor(Math.random() * 899999))}`; const V = '0123456789A?BCDEFGHIJK?LMNOPQRSTU?VWXYZ'; let sum = 0; for (let i = 0; i < 10; i++) sum += V.indexOf(base[i]) * 2 ** i; return base + (sum % 11) % 10; };
const VESSEL_NO = () => `IMO${uniq7()}`;
const id = (list, iso) => list.find((c) => c.l.includes(`(${iso})`)).id;

test.before(async () => {
  await sequelize.authenticate(); await require('../../src/middleware/session').init();
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  admin = await new Client().login('admin@ashialogistics.com', 'Admin@12345');
  const v = await mkUser('v', 'viewer'); const o = await mkUser('o', 'operations_manager');
  viewer = await new Client().login(v.email, 'Pass@12345'); ops = await new Client().login(o.email, 'Pass@12345');
  await run("INSERT INTO customers (code, name, phone, city, kyc_status, status, created_at, updated_at) VALUES (:c,'Intl Customer','+237600000009','Douala','Approved','Active',:t,:t)", { c: `IC${stamp}`, t: new Date() });
  S.cust = (await q('SELECT id FROM customers WHERE code = :c', { c: `IC${stamp}` }))[0].id;
  await run("INSERT INTO bookings (number, customer_id, service, origin, destination, pickup_date, amount, status, scope, created_at, updated_at) VALUES (:n,:c,'International','Douala','Hamburg','2026-12-20',1000,'Approved','international',:t,:t)", { n: `BK-IF${stamp}`, c: S.cust, t: new Date() });
  S.booking = (await q('SELECT id FROM bookings WHERE number = :n', { n: `BK-IF${stamp}` }))[0].id;
  for (const n of ['A', 'B']) await run("INSERT INTO shipments (number, booking_id, customer_id, service, origin, destination, status, value, created_at, updated_at) VALUES (:n,:b,:c,'International','Douala','Hamburg','Confirmed',1000,:t,:t)", { n: `SH-IF${stamp}${n}`, b: n === 'A' ? S.booking : null, c: S.cust, t: new Date() });
  S.ship = (await q('SELECT id FROM shipments WHERE number = :n', { n: `SH-IF${stamp}A` }))[0].id; S.ship2 = (await q('SELECT id FROM shipments WHERE number = :n', { n: `SH-IF${stamp}B` }))[0].id;
});
test.after(() => server && server.close());

test('all nine menu pages, detail routes and the 404 page', async () => {
  for (const s of ['intl-overview', 'country-management', 'routes-corridors', 'multi-leg', 'border-crossings', 'customs-clearance', 'shipping-partners', 'air-carriers', 'sea-ports']) {
    const r = await admin.page(`/admin/international/${s}`); assert.equal(r.s, 200, s); assert.match(r.text, /ix-app/, s);
    const r2 = await admin.page(`/admin/international/${s}/new`); assert.equal(r2.s, s === 'intl-overview' ? 404 : 200, `${s}/new`);
  }
  assert.equal((await admin.page('/admin/international/countries-xyz')).s, 404);
  assert.equal((await admin.page('/admin/international/country-management/999999')).s, 404);
  assert.equal((await admin.page('/admin/international/country-management/abc')).s, 404);
  const unauth = await new Client().page('/admin/international/intl-overview'); assert.ok([302, 401, 403].includes(unauth.s));
  assert.equal((await admin.api('GET', '/nope')).s, 404);
  assert.equal((await admin.api('GET', '/countries/999999')).s, 404);
});

test('meta + reference data seeded from verified sources', async () => {
  const m = await admin.api('GET', '/meta'); assert.equal(m.s, 200); assert.ok(m.d.resources.countries.fields.length >= 15);
  const c = await admin.api('GET', '/options/countries?q=cameroon'); assert.ok(c.d.length >= 1);
  S.cm = id(c.d, 'CM'); S.de = id((await admin.api('GET', '/options/countries?q=germany')).d, 'DE'); S.td = id((await admin.api('GET', '/options/countries?q=chad')).d, 'TD');
  assert.ok(((await admin.api('GET', '/ports')).d.total) > 0); assert.ok(((await admin.api('GET', '/airports')).d.total) > 0);
});

test('country management: add, duplicate ISO, edit, deactivate/activate, detail', async () => {
  // Countries cannot be deleted, so every run uses its own ISO codes / name (a fixed 'ZZ' made the test fail on a rerun against the same database).
  const L = 'abcdefghijklmnopqrstuvwxyz'; const pick = (n) => Array.from({ length: n }, () => L[Math.floor(Math.random() * 26)]).join('');
  let iso2; let iso3; for (let i = 0; i < 50; i++) { iso2 = 'x' + pick(1); iso3 = 'x' + pick(2); if (!(await q('SELECT id FROM countries WHERE UPPER(iso2) = :a OR UPPER(iso3) = :b', { a: iso2.toUpperCase(), b: iso3.toUpperCase() })).length) break; }
  const uname = `Testland${stamp}`;
  const body = { name: uname, iso2, iso3, currency: 'Test Dollar', currency_code: 'tzd', trade_region: 'Europe', status: 'Active' };
  let r = await admin.api('POST', '/countries', body); assert.equal(r.s, 201); assert.equal(r.d.iso2, iso2.toUpperCase()); S.zz = r.d.id;
  r = await admin.api('POST', '/countries', { ...body, name: `${uname} 2` }); assert.equal(r.s, 422); assert.ok(r.j.errors.iso2);
  r = await admin.api('POST', '/countries', { name: 'X' }); assert.equal(r.s, 422); assert.ok(r.j.errors.iso3);
  r = await admin.api('PUT', `/countries/${S.zz}`, { customs_authority: 'Testland Customs' }); assert.equal(r.s, 200); assert.equal(r.d.customs_authority, 'Testland Customs');
  r = await admin.api('PATCH', `/countries/${S.zz}/status`, { status: 'Inactive' }); assert.equal(r.s, 200); assert.equal(r.d.status, 'Inactive');
  r = await admin.api('PATCH', `/countries/${S.zz}/status`, { status: 'Bogus' }); assert.equal(r.s, 422);
  await admin.api('PATCH', `/countries/${S.zz}/status`, { status: 'Active' });
  r = await admin.api('GET', `/countries/${S.cm}`); assert.equal(r.s, 200); assert.ok(r.d.detail.ports);
  r = await admin.api('GET', `/countries?search=${uname.toLowerCase()}`); assert.equal(r.d.total, 1);
  assert.equal((await admin.api('DELETE', `/countries/${S.zz}`)).s, 404, 'countries cannot be deleted');
  r = await admin.api('POST', '/customs-requirements', { country_id: S.de, declaration_type: 'Import', document_type: 'Commercial Invoice', mandatory: true }); assert.ok([201, 422].includes(r.s), 'created, or already there from an earlier run');
  r = await admin.api('POST', '/customs-requirements', { country_id: S.de, declaration_type: 'Import', document_type: 'Commercial Invoice' }); assert.equal(r.s, 422);
  await admin.api('POST', '/customs-requirements', { country_id: S.de, declaration_type: 'Import', document_type: 'Packing List', mandatory: true });
});

test('sea ports, airports, shipping line, vessel, air carrier registration', async () => {
  let r = await admin.api('POST', '/ports', { name: 'Hamburg', port_code: 'DEHAM', country_id: S.de, status: 'Operational' }); assert.ok([201, 422].includes(r.s), JSON.stringify(r.j));
  S.hamPort = r.s === 201 ? r.d.id : (await admin.api('GET', '/ports?search=DEHAM&per_page=100')).d.items.find((x) => String(x.port_code).toUpperCase() === 'DEHAM').id;
  r = await admin.api('POST', '/ports', { name: 'Dup', port_code: 'deham', country_id: S.de }); assert.equal(r.s, 422);
  r = await admin.api('POST', '/ports', { name: 'Bad', port_code: 'X1', country_id: S.de }); assert.equal(r.s, 422);
  S.dlaPort = (await admin.api('GET', '/ports?search=CMDLA')).d.items[0].id;
  r = await admin.api('POST', '/airports', { name: 'Frankfurt', iata_code: 'FRA', country_id: S.de, city: 'Frankfurt', cargo_capable: true });
  // The airport reference list may already contain FRA (worldwide seed); either way it must exist exactly once.
  assert.ok([201, 422].includes(r.s), JSON.stringify(r.j)); S.fra = r.s === 201 ? r.d.id : (await admin.api('GET', '/airports?search=FRA&per_page=100')).d.items.find((x) => x.iata_code === 'FRA').id;
  S.dla = (await admin.api('GET', '/airports?search=DLA&per_page=100')).d.items.find((x) => x.iata_code === 'DLA').id;
  r = await admin.api('POST', '/shipping-lines', { name: `Test Line ${stamp}`, country_id: S.de, status: 'Active' }); assert.equal(r.s, 201); S.line = r.d.id;
  r = await admin.api('POST', '/shipping-lines', { name: `Test Line ${stamp}`, country_id: S.de }); assert.equal(r.s, 422);
  r = await admin.api('POST', '/vessels', { name: 'MV Test', vessel_no: VESSEL_NO(), line_id: S.line }); assert.equal(r.s, 201); S.vessel = r.d.id;
  for (let i = 0; i < 40; i++) { const code = 'xy'.charAt(i % 2) + 'abcdefghijklmnopqrstuvwxyz'[Math.floor(Math.random() * 26)]; r = await admin.api('POST', '/air-carriers', { name: `Test Air Cargo ${stamp}${i}`, airline_code: code, country_id: S.de, status: 'Active', service_types: ['General', 'Express'] }); if (r.s !== 422) { S.iata = code; break; } }   // a fixed IATA code made reruns fail
  assert.equal(r.s, 201, JSON.stringify(r.j)); S.carrier = r.d.id; assert.deepEqual(r.d.service_types, ['General', 'Express']);
  r = await admin.api('POST', '/air-carriers', { name: 'Other', airline_code: String(S.iata).toUpperCase(), country_id: S.de }); assert.equal(r.s, 422);
});

test('international routes: validation and corridor details', async () => {
  const base = { name: `DLA-HAM ${stamp}`, origin_country_id: S.cm, origin_city: 'Douala', destination_country_id: S.de, destination_city: 'Hamburg', mode: 'Sea Freight', origin_port_id: S.dlaPort, destination_port_id: S.hamPort, transit_days: 21, status: 'Active' };
  let r = await admin.api('POST', '/routes', { ...base, destination_country_id: S.cm }); assert.equal(r.s, 422);
  r = await admin.api('POST', '/routes', { ...base, origin_port_id: null }); assert.equal(r.s, 422); assert.ok(r.j.errors.origin_port_id);
  r = await admin.api('POST', '/routes', { ...base, transit_countries: [999999] }); assert.equal(r.s, 422);
  r = await admin.api('POST', '/routes', base); assert.equal(r.s, 201, JSON.stringify(r.j)); S.route = r.d.id; assert.match(r.d.ref, /^RTE-/);
  assert.equal((await admin.page(`/admin/international/routes-corridors/${S.route}`)).s, 200, 'existing route detail page');
  assert.match(r.d.detail.note, /manually configured/);
  r = await admin.api('POST', '/routes', { name: `DLA-NDJ ${stamp}`, origin_country_id: S.cm, origin_city: 'Douala', destination_country_id: S.td, destination_city: "N'Djamena", mode: 'Road Freight', transit_countries: [S.de], border_points: ['Kousseri'] }); assert.equal(r.s, 422); assert.ok(r.j.errors.permits, 'overland transit route needs permit');
  r = await admin.api('POST', '/routes', { name: `DLA-NDJ ${stamp}`, origin_country_id: S.cm, origin_city: 'Douala', destination_country_id: S.td, destination_city: "N'Djamena", mode: 'Road Freight', border_points: ['Kousseri'] }); assert.equal(r.s, 201); S.road = r.d.id;
  r = await admin.api('PUT', `/routes/${S.road}`, { transit_countries: [S.de], permits: ['Transit permit'], border_points: ['Kousseri', 'Other'] }); assert.equal(r.s, 200); assert.equal(r.d.detail.transit_countries.length, 1); assert.deepEqual(r.d.detail.permits, ['Transit permit']);
  assert.ok(r.d.detail.history.length >= 2);
  r = await admin.api('PATCH', `/routes/${S.road}/status`, { status: 'Inactive' }); assert.equal(r.d.status, 'Inactive');
  r = await admin.api('GET', `/routes?mode=${encodeURIComponent('Sea Freight')}`); assert.ok(r.d.total >= 1);
});

test('shipping partners: duplicates, approval needs verified documents, upload validation', async () => {
  const p = { company_name: `Hamburg Forwarders ${stamp}`, partner_type: 'Freight Forwarder', country_id: S.de, reg_no: `HRB${stamp}`, contact_person: 'A B', email: 'a@b.de', modes: ['Sea Freight', 'Road Freight'], service_areas: ['Germany', 'CM'], contract_end: '2099-01-01', bank_details: 'DE00 0000' };
  let r = await admin.api('POST', '/partners', p); assert.equal(r.s, 201, JSON.stringify(r.j)); S.partner = r.d.id; assert.equal(r.d.status, 'Pending');
  r = await admin.api('POST', '/partners', { ...p, company_name: 'Different' }); assert.equal(r.s, 409);
  r = await admin.api('POST', '/partners', { ...p, company_name: 'Third', reg_no: 'zzz', email: 'bad' }); assert.equal(r.s, 422);
  r = await admin.api('PATCH', `/partners/${S.partner}/status`, { status: 'Approved' }); assert.equal(r.s, 422, 'no verified registration doc');
  const fd = (name, type, content = 'pdf', ct = 'application/pdf') => { const f = new FormData(); f.append('doc_type', type); f.append('file', new Blob([content], { type: ct }), name); return f; };
  r = await admin.api('POST', `/partners/${S.partner}/documents`, null, fd('evil.exe', 'Business Registration')); assert.equal(r.s, 422);
  r = await admin.api('POST', `/partners/${S.partner}/documents`, null, fd('reg.pdf', 'Nope')); assert.equal(r.s, 422);
  r = await admin.api('POST', `/partners/${S.partner}/documents`, null, fd('reg.pdf', 'Business Registration')); assert.equal(r.s, 201); const doc = r.d[0].id;
  r = await viewer.api('POST', `/documents/${doc}/verify`, { status: 'Verified' }); assert.equal(r.s, 403);
  r = await ops.api('POST', `/documents/${doc}/verify`, { status: 'Verified' }); assert.equal(r.s, 200);
  const file = await admin.req(`/admin/api/international-freight/documents/${doc}/file`); assert.equal(file.status, 200);
  r = await admin.api('PATCH', `/partners/${S.partner}/status`, { status: 'Approved' }); assert.equal(r.s, 200); assert.equal(r.d.status, 'Approved');
  r = await admin.api('GET', `/partners/${S.partner}`); assert.equal(r.d.bank_details, 'DE00 0000');
  const o = await ops.api('GET', `/partners/${S.partner}`); assert.match(o.d.bank_details, /restricted/);
  r = await admin.api('POST', '/partners', { company_name: `Broker ${stamp}`, partner_type: 'Customs Broker', country_id: S.de, reg_no: `BR${stamp}`, contact_person: 'C D', email: 'c@d.de' }); assert.equal(r.s, 201); S.broker = r.d.id;
});

test('multi-leg route: connectivity, reorder, removal, execution events, shipment sync', async () => {
  let r = await admin.api('POST', '/multi-routes', { shipment_id: S.ship, origin_country_id: S.cm, destination_country_id: S.de, route_type: 'Road-Sea-Road' }); assert.equal(r.s, 201, JSON.stringify(r.j)); S.mr = r.d.id; assert.equal(r.d.booking_id, S.booking);
  r = await admin.api('POST', '/multi-routes', { shipment_id: S.ship, origin_country_id: S.cm, destination_country_id: S.de }); assert.equal(r.s, 409);
  const leg = (o) => ({ origin_country_id: S.cm, destination_country_id: S.cm, mode: 'Road Freight', est_departure: hoursFromNow(1), est_arrival: hoursFromNow(11), ...o });
  r = await admin.api('POST', `/multi-routes/${S.mr}/legs`, leg({ origin_location: 'Douala Warehouse', destination_location: 'Port of Douala' })); assert.equal(r.s, 201, JSON.stringify(r.j)); S.l1 = r.d.id; assert.equal(r.d.seq, 1);
  r = await admin.api('POST', `/multi-routes/${S.mr}/legs`, leg({ origin_location: 'Somewhere Else', destination_location: 'Hamburg', mode: 'Sea Freight', destination_country_id: S.de, line_id: S.line })); assert.equal(r.s, 422, 'disconnected leg');
  r = await admin.api('POST', `/multi-routes/${S.mr}/legs`, leg({ origin_location: 'Port of Douala', destination_location: 'Hamburg Port', mode: 'Sea Freight', destination_country_id: S.de })); assert.equal(r.s, 422, 'sea leg needs line/partner');
  r = await admin.api('POST', `/multi-routes/${S.mr}/legs`, leg({ origin_location: 'Port of Douala', destination_location: 'Hamburg Port', mode: 'Sea Freight', destination_country_id: S.de, line_id: S.line, partner_id: S.partner, est_arrival: hoursFromNow(500) })); assert.equal(r.s, 201, JSON.stringify(r.j)); S.l2 = r.d.id;
  r = await admin.api('POST', `/multi-routes/${S.mr}/legs`, leg({ origin_country_id: S.de, origin_location: 'Hamburg Port', destination_country_id: S.de, destination_location: 'German DC' })); assert.equal(r.s, 201, JSON.stringify(r.j)); S.l3 = r.d.id;
  r = await admin.api('GET', `/multi-routes/${S.mr}`); assert.equal(r.d.legs_count, 3); assert.ok(r.d.total_hours > 0);
  r = await admin.api('POST', `/multi-routes/${S.mr}/legs/reorder`, { order: [S.l1, S.l3, S.l2] }); assert.equal(r.s, 409);
  r = await admin.api('POST', `/multi-routes/${S.mr}/legs/reorder`, { order: [S.l1] }); assert.equal(r.s, 422);
  r = await admin.api('DELETE', `/legs/${S.l2}`); assert.equal(r.s, 409, 'removal would break connectivity');
  r = await admin.api('POST', `/legs/${S.l1}/events`, { event: 'depart' }); assert.equal(r.s, 409, 'route still draft');
  r = await admin.api('PATCH', `/multi-routes/${S.mr}/status`, { status: 'Planned' }); assert.equal(r.s, 200);
  r = await admin.api('POST', `/legs/${S.l2}/events`, { event: 'depart' }); assert.equal(r.s, 409, 'previous leg not handed over');
  r = await admin.api('POST', `/legs/${S.l1}/events`, { event: 'depart' }); assert.equal(r.s, 200); assert.equal(r.d.status, 'Departed');
  r = await admin.api('PUT', `/legs/${S.l1}`, { instructions: 'x' }); assert.equal(r.s, 409, 'executed legs are immutable');
  r = await admin.api('DELETE', `/legs/${S.l1}`); assert.equal(r.s, 409);
  r = await admin.api('POST', `/legs/${S.l1}/events`, { event: 'arrive' }); assert.equal(r.s, 200);
  r = await admin.api('POST', `/legs/${S.l1}/events`, { event: 'handover', location: 'Port of Douala' }); assert.equal(r.s, 200);
  r = await admin.api('POST', `/legs/${S.l2}/events`, { event: 'depart' }); assert.equal(r.s, 200);
  r = await admin.api('GET', `/shipments/${S.ship}/timeline`); assert.ok(r.d.some((e) => e.event_type.includes('Departed')));
  assert.equal((await q('SELECT status FROM shipments WHERE id = :i', { i: S.ship }))[0].status, 'In Transit', 'shipment status synchronised');
  r = await admin.api('GET', `/shipments/${S.ship}`); assert.equal(r.d.multi_routes.length, 1);
  assert.ok(Number((await q('SELECT COUNT(*) n FROM shipment_tracking_events WHERE shipment_id = :i', { i: S.ship }))[0].n) > 0);
  assert.ok(Number((await q('SELECT COUNT(*) n FROM notifications WHERE customer_id = :c', { c: S.cust }))[0].n) > 0, 'customer notified');
  r = await admin.api('POST', '/multi-routes', { shipment_id: S.ship2, origin_country_id: S.cm, destination_country_id: S.de }); const mr2 = r.d.id;
  r = await admin.api('POST', `/multi-routes/${mr2}/legs`, leg({ origin_location: 'A', destination_location: 'B' })); const a = r.d.id;
  r = await admin.api('POST', `/multi-routes/${mr2}/legs`, leg({ origin_location: 'B', destination_location: 'C' })); const b = r.d.id;
  r = await admin.api('POST', `/multi-routes/${mr2}/legs/reorder`, { order: [b, a] }); assert.equal(r.s, 409);
  r = await admin.api('DELETE', `/legs/${b}`); assert.equal(r.s, 200); r = await admin.api('GET', `/multi-routes/${mr2}/legs`); assert.equal(r.d.length, 1);
});

test('border crossing: registration, flow rules, evidence-based clearance, leg + shipment sync', async () => {
  const b = { shipment_id: S.ship, route_id: S.road, leg_id: S.l1, origin_country_id: S.cm, destination_country_id: S.td, transit_country_id: S.td, checkpoint: 'Kousseri', vehicle_reg: 'lt-123-xx', permit_no: 'P-1' };
  const otherLeg = (await q('SELECT id FROM international_route_legs WHERE shipment_id <> :s LIMIT 1', { s: S.ship }))[0].id;
  let r = await admin.api('POST', '/border-crossings', { ...b, leg_id: otherLeg }); assert.equal(r.s, 422, 'leg of another shipment');
  r = await admin.api('POST', '/border-crossings', { ...b, route_id: S.route }); assert.equal(r.s, 422, 'country not on route');
  r = await admin.api('POST', '/border-crossings', { ...b, route_id: S.road, transit_country_id: S.td }); assert.equal(r.s, 201, JSON.stringify(r.j)); S.border = r.d.id; assert.equal(r.d.vehicle_reg, 'LT-123-XX'); assert.equal(r.d.status, 'Upcoming');
  r = await admin.api('PATCH', `/border-crossings/${S.border}/status`, { status: 'Cleared' }); assert.equal(r.s, 422, 'invalid transition');
  for (const s of ['Approaching Border', 'Arrived at Border', 'Inspection Pending', 'Under Inspection']) { r = await admin.api('PATCH', `/border-crossings/${S.border}/status`, { status: s }); assert.equal(r.s, 200, s); }
  assert.ok(r.d.entry_at, 'entry time recorded');
  r = await admin.api('PATCH', `/border-crossings/${S.border}/status`, { status: 'Cleared' }); assert.equal(r.s, 422, 'evidence required');
  r = await admin.api('PATCH', `/border-crossings/${S.border}/status`, { status: 'Delayed' }); assert.equal(r.s, 422, 'delay hours required');
  r = await admin.api('POST', `/border-crossings/${S.border}/inspection`, { inspection_status: 'Passed', remarks: 'ok' }); assert.equal(r.s, 200);
  r = await admin.api('PATCH', `/border-crossings/${S.border}/status`, { status: 'Cleared', evidence: 'Stamp ref 77' }); assert.equal(r.s, 200); assert.equal(r.d.inspection_status, 'Passed');
  r = await admin.api('PATCH', `/border-crossings/${S.border}/status`, { status: 'Crossing Completed' }); assert.equal(r.s, 200); assert.ok(r.d.exit_at);
  r = await admin.api('PATCH', `/border-crossings/${S.border}/status`, { status: 'Delayed', delay_hours: 3 }); assert.equal(r.s, 422, 'final state');
  r = await admin.api('GET', `/border-crossings/${S.border}`); assert.ok(r.d.detail.history.length >= 4);
  r = await viewer.api('POST', '/border-crossings', b); assert.equal(r.s, 403);
  r = await admin.api('GET', '/reports/border-crossings'); assert.equal(r.s, 200); assert.ok(r.d.by_checkpoint.length >= 1);
});

test('customs: duplicate guard, requirements, document verification gate, clearance evidence, duty/tax', async () => {
  const c = { shipment_id: S.ship, declaration_type: 'Import', exporter: 'Ashia Exports', importer: 'Hamburg GmbH', origin_country_id: S.cm, destination_country_id: S.de, hs_code: '1801.00', goods: 'Cocoa beans', declared_value: 50000, currency: 'eur' };
  let r = await admin.api('POST', '/customs', { ...c, broker_id: S.partner }); assert.equal(r.s, 422, 'partner is not a broker');
  r = await admin.api('POST', '/customs', { ...c, broker_id: S.broker }); assert.equal(r.s, 422, 'broker not approved');
  r = await admin.api('POST', '/customs', { ...c, hs_code: 'abc' }); assert.equal(r.s, 422);
  r = await admin.api('POST', '/customs', c); assert.equal(r.s, 201, JSON.stringify(r.j)); S.cus = r.d.id; assert.equal(r.d.booking_id, S.booking); assert.equal(r.d.currency, 'EUR'); assert.equal(r.d.status, 'Not Started');
  r = await admin.api('POST', '/customs', c); assert.equal(r.s, 409);
  r = await admin.api('GET', `/customs/${S.cus}/requirements`); assert.equal(r.d.length, 2);
  r = await admin.api('PATCH', `/customs/${S.cus}/status`, { status: 'Cleared' }); assert.equal(r.s, 422, 'invalid transition from Not Started');
  r = await admin.api('PATCH', `/customs/${S.cus}/status`, { status: 'Documents Submitted' }); assert.equal(r.s, 422, 'no documents');
  const fd = (t) => { const f = new FormData(); f.append('doc_type', t); f.append('file', new Blob(['x'], { type: 'application/pdf' }), `${t}.pdf`); return f; };
  r = await admin.api('POST', `/customs/${S.cus}/documents`, null, fd('Commercial Invoice')); assert.equal(r.s, 201); const d1 = r.d[0].id;
  r = await admin.api('POST', `/customs/${S.cus}/documents`, null, fd('Packing List')); const d2 = r.d[0].id;
  r = await admin.api('PATCH', `/customs/${S.cus}/status`, { status: 'Documents Submitted' }); assert.equal(r.s, 200);
  r = await admin.api('PATCH', `/customs/${S.cus}/status`, { status: 'Under Review' }); assert.equal(r.s, 200);
  r = await admin.api('PATCH', `/customs/${S.cus}/status`, { status: 'Cleared', customs_ref: 'DE-CLR-1', evidence: 'portal' }); assert.equal(r.s, 422, 'documents unverified');
  await admin.api('POST', `/documents/${d1}/verify`, { status: 'Verified' }); await admin.api('POST', `/documents/${d2}/verify`, { status: 'Verified' });
  r = await admin.api('PATCH', `/customs/${S.cus}/status`, { status: 'Cleared', evidence: 'x' }); assert.equal(r.s, 422, 'customs reference required');
  r = await ops.api('PATCH', `/customs/${S.cus}/duty-tax`, { duty_amount: 1200, tax_amount: 300 }); assert.equal(r.s, 200);
  r = await admin.api('PATCH', `/customs/${S.cus}/status`, { status: 'Cleared', customs_ref: 'DE-CLR-1', evidence: 'Customs portal receipt 99' }); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.equal(r.d.status, 'Cleared'); assert.ok(r.d.clearance_date);
  r = await admin.api('GET', `/customs/${S.cus}`); assert.ok(r.d.detail.events.length >= 5); assert.match(r.d.detail.disclaimer, /manual/);
  r = await viewer.api('PATCH', `/customs/${S.cus}/status`, { status: 'On Hold' }); assert.equal(r.s, 403);
  r = await admin.api('GET', '/reports/customs'); assert.equal(r.s, 200);
});

test('air cargo booking workflow (manual verified records, no fabricated tracking)', async () => {
  const b = { shipment_id: S.ship2, carrier_id: S.carrier, origin_airport_id: S.dla, destination_airport_id: S.fra, weight_kg: 120, chargeable_kg: 150, packages: 4, awb_no: AWB(), freight_charges: 900, handling_charges: 80 };
  let r = await admin.api('POST', '/air-bookings', { ...b, destination_airport_id: S.dla }); assert.equal(r.s, 422);
  r = await admin.api('POST', '/air-bookings', { ...b, awb_no: '12' }); assert.equal(r.s, 422);
  r = await admin.api('POST', '/air-bookings', { ...b, weight_kg: 0 }); assert.equal(r.s, 422);
  r = await admin.api('POST', '/air-bookings', b); assert.equal(r.s, 201, JSON.stringify(r.j)); S.air = r.d.id; assert.equal(r.d.status, 'Booked');
  r = await admin.api('PATCH', `/air-bookings/${S.air}/status`, { status: 'Departed' }); assert.equal(r.s, 422, 'flow');
  r = await admin.api('PATCH', `/air-bookings/${S.air}/status`, { status: 'Accepted' }); assert.equal(r.s, 200);
  r = await admin.api('PATCH', `/air-bookings/${S.air}/status`, { status: 'Departed' }); assert.equal(r.s, 422, 'flight number needed');
  r = await admin.api('PUT', `/air-bookings/${S.air}`, { flight_no: 'TX123' }); assert.equal(r.s, 200);
  r = await admin.api('PATCH', `/air-bookings/${S.air}/status`, { status: 'Departed' }); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.ok(r.d.departure_at);
  r = await admin.api('POST', `/air-bookings/${S.air}/events`, { event_type: 'Airborne confirmation', location: 'DLA' }); assert.equal(r.s, 200);
  r = await admin.api('PATCH', `/air-bookings/${S.air}/status`, { status: 'Arrived' }); assert.equal(r.s, 200);
  r = await admin.api('GET', `/air-bookings/${S.air}`); assert.ok(r.d.detail.events.length >= 4); assert.match(r.d.detail.disclaimer, /no live flight/);
  await admin.api('PUT', `/air-carriers/${S.carrier}`, { status: 'Suspended' });
  r = await admin.api('POST', '/air-bookings', { ...b, shipment_id: S.ship }); assert.equal(r.s, 422, 'suspended carrier');
});

test('sea freight booking workflow', async () => {
  const b = { shipment_id: S.ship2, line_id: S.line, vessel_id: S.vessel, voyage_no: 'V001', origin_port_id: S.dlaPort, destination_port_id: S.hamPort, container_type: '40HC', container_qty: 1, etd: hoursFromNow(24), eta: hoursFromNow(500), freight_charges: 3000 };
  let r = await admin.api('POST', '/sea-bookings', { ...b, container_no: 'BAD' }); assert.equal(r.s, 422);
  r = await admin.api('POST', '/sea-bookings', { ...b, eta: hoursFromNow(1) }); assert.equal(r.s, 422);
  r = await admin.api('POST', '/sea-bookings', { ...b, destination_port_id: S.dlaPort }); assert.equal(r.s, 422);
  const cno = CONTAINER(); r = await admin.api('POST', '/sea-bookings', { ...b, container_no: cno.toLowerCase() }); assert.equal(r.s, 201, JSON.stringify(r.j)); S.sea = r.d.id; assert.equal(r.d.container_no, cno);
  for (const [s, ok] of [['Loaded', 422], ['Container Allocated', 200], ['Loaded', 200], ['Departed', 422]]) { r = await admin.api('PATCH', `/sea-bookings/${S.sea}/status`, { status: s }); assert.equal(r.s, ok, s); }
  r = await admin.api('PATCH', `/sea-bookings/${S.sea}/status`, { status: 'Departed', bl_no: 'BL-1' }); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.ok(r.d.actual_departure);
  r = await admin.api('POST', `/sea-bookings/${S.sea}/containers`, { container_no: CONTAINER() }); assert.equal(r.s, 409, 'qty 1 already allocated');
  for (const s of ['Arrived', 'Unloaded', 'Released']) { r = await admin.api('PATCH', `/sea-bookings/${S.sea}/status`, { status: s, demurrage_amount: 50 }); assert.equal(r.s, 200, s); }
  r = await admin.api('GET', `/sea-bookings/${S.sea}`); assert.ok(r.d.detail.events.length >= 6); assert.equal(r.d.detail.containers.length, 1);
  r = await admin.api('GET', `/shipments/${S.ship2}/timeline`); assert.ok(r.d.some((e) => e.module === 'sea') && r.d.some((e) => e.module === 'air'));
});

test('dashboard statistics come from the database and respond to filters; RBAC + audit', async () => {
  let r = await admin.api('GET', '/dashboard/statistics'); assert.equal(r.s, 200); const s = r.d.stats;
  assert.ok(s.total >= 2); assert.ok(s.air >= 1 && s.sea >= 1); assert.ok(s.multimodal >= 1); assert.ok(s.customs_cleared >= 1);
  r = await admin.api('GET', `/dashboard/statistics?mode=${encodeURIComponent('Air Freight')}`); assert.ok(r.d.stats.total <= s.total);
  r = await admin.api('GET', `/dashboard/statistics?origin_country_id=${S.de}&destination_country_id=${S.de}`); assert.equal(r.d.stats.total, 0);
  r = await admin.api('GET', '/dashboard/activities'); assert.ok(r.d.length > 0);
  r = await viewer.api('POST', '/countries', { name: 'V', iso2: 'VV', iso3: 'VVV' }); assert.equal(r.s, 403);
  r = await new Client().api('GET', '/countries'); assert.ok([401, 302, 403].includes(r.s));
  r = await admin.api('GET', '/audit-logs'); assert.ok(r.d.length > 10);
  await admin.api('PUT', `/routes/${S.route}`, { remarks: 'history kept' }); assert.ok((await admin.api('GET', `/routes/${S.route}`)).d.detail.history.length >= 2);
});
