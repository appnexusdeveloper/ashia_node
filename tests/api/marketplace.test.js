'use strict';
// End-to-end test of the Load Marketplace: all 7 pages, detail pages, the JSON API, bidding, negotiation, awarding, integrations and RBAC.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
process.on('unhandledRejection', (e) => console.log('UNH', e && e.original && e.original.message, e && e.sql && e.sql.slice(0, 160)));
const app = require('../../src/app');
const models = require('../../src/models');
const { sequelize, User } = models;

let server; let base;
const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const ymd = (d) => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
const iso = (h) => new Date(Date.now() + h * 3600000).toISOString();

class Client {
  constructor() { this.jar = {}; this.csrf = null; }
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
    const dash = await (await this.req('/admin/marketplace/negotiation')).text(); this.csrf = (/data-token="([^"]+)"/.exec(dash) || [])[1] || '';
    return this;
  }
  async api(method, path, body) {
    const r = await this.req('/admin/marketplace-api' + path, { method, body: body ? JSON.stringify(body) : undefined, headers: { 'content-type': 'application/json', 'x-csrf-token': this.csrf, accept: 'application/json' } });
    const j = await r.json().catch(() => ({})); return { s: r.status, j, d: j.data };
  }
  async page(path) { const r = await this.req(path); return { s: r.status, text: await r.text() }; }
}
let admin; let ops; let ops2; let shipper; let tA; let tB; let tC; let other;
const S = {}; // shared ids
const stamp = Date.now().toString().slice(-6);

async function mkUser(name, role) { const email = `${role}${stamp}${name}@example.com`; const u = await User.create({ name: `${name} ${role}`, email, role, is_active: true, password: User.hashPassword ? await User.hashPassword('Pass@12345') : 'x', email_verified_at: new Date() }); return { u, email }; }
async function mkTransporter(name, { kyc = 'Approved', status = 'Active', areas = ['Douala', 'Yaoundé'], cats = ['General Cargo', 'Bulk Cargo'], cap = '30T', rating = 4.5, userId = null } = {}) {
  const id = (await q("SELECT COALESCE(MAX(id),0)+1 AS n FROM transporters"))[0].n;
  await run("INSERT INTO transporters (id, code, name, country, rating, status, kyc_status, onboarding_status, user_id, created_at, updated_at) VALUES (:id,:c,:n,'Cameroon',:r,:s,:k,'Approved',:u,:t,:t)", { id, c: `T${stamp}${id}`, n: name, r: rating, s: status, k: kyc, u: userId, t: new Date() });
  await run('INSERT INTO transporter_profiles (transporter_id, service_areas, transport_categories, created_at, updated_at) VALUES (:id,:a,:c,:t,:t)', { id, a: JSON.stringify(areas), c: JSON.stringify(cats), t: new Date() });
  const vid = (await q('SELECT COALESCE(MAX(id),0)+1 AS n FROM vehicles'))[0].n;
  await run("INSERT INTO vehicles (id, plate, type, transporter_id, capacity, status, created_at, updated_at) VALUES (:id,:p,'Flatbed Truck',:t,:c,'Available',:n,:n)", { id: vid, p: `LT-${stamp}-${vid}`, t: id, c: cap, n: new Date() });
  return { id, vid };
}
const loadBody = (o = {}) => ({
  title: `Cement Douala-Yaoundé ${stamp}`, load_type: 'Full Truck Load', cargo_category: 'Bulk Cargo', transport_mode: 'Road', priority: 'Normal', pickup_date: ymd(5), delivery_date: ymd(8), closes_at: iso(48), expiry_date: iso(24 * 20),
  customer_id: S.customer, pickup_country: 'Cameroon', pickup_state: 'Littoral', pickup_city: 'Douala', pickup_address: 'Port of Douala, Bonaberi', delivery_country: 'Cameroon', delivery_state: 'Centre', delivery_city: 'Yaoundé', delivery_address: 'Mvan, Yaoundé',
  cargo_description: 'Cement bags 28T', package_count: 560, total_weight: 28, weight_unit: 'tonne', packaging: 'Bag', vehicle_type: 'Flatbed Truck', capacity_t: 28, ftl_ltl: 'FTL', pricing_type: 'Negotiable', target_price: 900000, currency: 'XAF', payment_terms: '30 days', visibility: 'Public', show_price: true, ...o,
});
const bidBody = (tr, o = {}) => ({ transporter_id: tr.id, freight_amount: 800000, tax_amount: 154000, additional_charges: 20000, currency: 'XAF', vehicle_id: tr.vid, vehicle_type: 'Flatbed Truck', vehicle_capacity: 30, pickup_date: ymd(5), delivery_date: ymd(7), payment_terms: '30 days', validity_days: 7, remarks: 'We can load immediately', ...o });

test.before(async () => {
  await sequelize.authenticate(); await require('../../src/middleware/session').init();
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  admin = await new Client().login('admin@ashialogistics.com', 'Admin@12345');
  const o1 = await mkUser('a', 'operations_manager'); const o2 = await mkUser('b', 'operations_manager');
  const cust = await run("INSERT INTO customers (code, name, phone, city, kyc_status, status, user_id, created_at, updated_at) VALUES (:c,:n,'+237600000001','Douala','Approved','Active',NULL,:t,:t)", { c: `C${stamp}`, n: `Shipper Co ${stamp}`, t: new Date() });
  S.customer = (await q('SELECT id FROM customers WHERE code = :c', { c: `C${stamp}` }))[0].id;
  const sh = await mkUser('s', 'shipper'); await run('UPDATE customers SET user_id = :u WHERE id = :i', { u: sh.u.id, i: S.customer });
  const cust2 = await run("INSERT INTO customers (code, name, phone, city, kyc_status, status, created_at, updated_at) VALUES (:c,:n,'+237600000002','Yaoundé','Approved','Active',:t,:t)", { c: `D${stamp}`, n: `Other Co ${stamp}`, t: new Date() }); S.customer2 = (await q('SELECT id FROM customers WHERE code = :c', { c: `D${stamp}` }))[0].id;
  const tu = await mkUser('t', 'transporter');
  tA = await mkTransporter(`Alpha Haulage ${stamp}`, { userId: tu.u.id }); tB = await mkTransporter(`Bravo Freight ${stamp}`, { rating: 3.8 }); tC = await mkTransporter(`Charlie Cargo ${stamp}`, { kyc: 'Pending Verification' });
  S.tD = await mkTransporter(`Delta Small ${stamp}`, { cap: '10T' }); S.tE = await mkTransporter(`Echo Far ${stamp}`, { areas: ['Libreville'] });
  ops = await new Client().login(o1.email, 'Pass@12345'); ops2 = await new Client().login(o2.email, 'Pass@12345'); shipper = await new Client().login(sh.email, 'Pass@12345'); other = await new Client().login((await mkUser('t2', 'transporter')).email, 'Pass@12345'); S.tClient = await new Client().login(tu.u.email, 'Pass@12345');
});
test.after(() => server && server.close());

test('every marketplace menu page and the 404 page render (no Route Not Found)', async () => {
  for (const slug of ['marketplace-overview', 'create-load', 'available-loads', 'transporter-bids', 'bid-comparison', 'negotiation', 'load-awards']) {
    const r = await admin.page(`/admin/marketplace/${slug}`); assert.equal(r.s, 200, slug); assert.match(r.text, /mp-app/, slug);
  }
  assert.equal((await admin.page('/admin/marketplace/nope')).s, 404); assert.equal((await admin.page('/admin/marketplace-api/nope')).s, 404);
  assert.equal((await admin.page('/admin/marketplace/available-loads/99999999')).s, 404); assert.equal((await admin.page('/admin/marketplace/load-awards/99999999')).s, 404);
});
test('reference data, geo dependency and dashboard start from real (empty) data', async () => {
  const r = await admin.api('GET', '/reference'); assert.equal(r.s, 200); assert.ok(r.d.customers.some((c) => c.id === S.customer)); assert.ok(r.d.transporters.some((t) => t.id === tA.id)); assert.ok(r.d.countries.includes('Cameroon'));
  const g = await admin.api('GET', '/geo?country=Cameroon'); assert.equal(g.s, 200); assert.ok(Array.isArray(g.d.states));
  const d = await admin.api('GET', '/dashboard/statistics'); assert.equal(d.s, 200); for (const k of ['total_loads', 'draft_loads', 'published_loads', 'available_loads', 'loads_with_active_bids', 'pending_quotations', 'loads_under_negotiation', 'awarded_loads', 'expired_loads', 'cancelled_loads', 'pending_award_approvals']) assert.ok(k in d.d.stats, k);
});
test('create load: validation, draft, edit, duplicate customer prevention, documents', async () => {
  let r = await admin.api('POST', '/loads', {}); assert.equal(r.s, 422);
  r = await admin.api('POST', '/loads', { ...loadBody(), action: 'publish', closes_at: iso(-5) }); assert.equal(r.s, 422); assert.match(r.j.message, /future/i);
  r = await admin.api('POST', '/loads', { ...loadBody(), delivery_date: ymd(1) }); assert.equal(r.s, 422);
  r = await admin.api('POST', '/loads', { ...loadBody({ customer_id: '' }), shipper_name: `Shipper Co ${stamp}` }); assert.equal(r.s, 409, 'duplicate customer prevented');
  r = await admin.api('POST', '/loads', { ...loadBody(), action: 'draft' }); assert.equal(r.s, 201); S.draft = r.d; assert.equal(r.d.status, 'Draft'); assert.match(r.d.number, /^LD-\d+$/);
  r = await admin.api('PUT', `/loads/${S.draft.id}`, loadBody({ title: 'Edited title' })); assert.equal(r.s, 200); assert.equal(r.d.title, 'Edited title');
  r = await admin.api('GET', `/loads/${S.draft.id}`); assert.equal(r.d.addresses.pickup.city, 'Douala'); assert.equal(r.d.items[0].package_count, 560);
  const fd = new FormData(); fd.append('doc_type', 'Packing List'); fd.append('file', new Blob(['%PDF-1.4 x'], { type: 'application/pdf' }), 'pack.pdf');
  let u = await admin.req(`/admin/marketplace-api/loads/${S.draft.id}/documents`, { method: 'POST', body: fd, headers: { 'x-csrf-token': admin.csrf, accept: 'application/json' } }); assert.equal(u.status, 201);
  const bad = new FormData(); bad.append('doc_type', 'Packing List'); bad.append('file', new Blob(['MZ evil'], { type: 'application/pdf' }), 'evil.exe');
  u = await admin.req(`/admin/marketplace-api/loads/${S.draft.id}/documents`, { method: 'POST', body: bad, headers: { 'x-csrf-token': admin.csrf, accept: 'application/json' } }); assert.equal(u.status, 422);
  const fake = new FormData(); fake.append('doc_type', 'Packing List'); fake.append('file', new Blob(['not a pdf'], { type: 'application/pdf' }), 'fake.pdf');
  u = await admin.req(`/admin/marketplace-api/loads/${S.draft.id}/documents`, { method: 'POST', body: fake, headers: { 'x-csrf-token': admin.csrf, accept: 'application/json' } }); assert.equal(u.status, 422);
  r = await admin.api('GET', `/loads/${S.draft.id}`); assert.equal(r.d.documents.length, 1);
  const dl = await admin.req(`/admin/marketplace-api/documents/${r.d.documents[0].id}`); assert.equal(dl.status, 200);
  assert.equal((await admin.page(`/admin/marketplace/create-load/${S.draft.id}/edit`)).s, 200); assert.equal((await admin.page(`/admin/marketplace/available-loads/${S.draft.id}`)).s, 200);
  const notAvail = await admin.api('GET', '/available-loads'); assert.ok(!notAvail.d.rows.some((l) => l.id === S.draft.id), 'drafts are not available');
});
test('publish: incomplete rejected, publish, appears in available loads, unpublish/republish, duplicate, publication history', async () => {
  const bad = await admin.api('POST', '/loads', { title: 'Incomplete', customer_id: S.customer, action: 'publish' }); assert.equal(bad.s, 422);
  let r = await admin.api('PATCH', `/loads/${S.draft.id}/publish`); assert.equal(r.s, 200); assert.equal(r.d.status, 'Open for Bidding');
  r = await admin.api('GET', '/available-loads?q=Edited'); assert.ok(r.d.rows.some((l) => l.id === S.draft.id)); assert.equal(r.d.total >= 1, true);
  r = await admin.api('PUT', `/loads/${S.draft.id}`, loadBody()); assert.equal(r.s, 409, 'live load cannot be edited');
  r = await admin.api('PATCH', `/loads/${S.draft.id}/unpublish`, { reason: 'fix' }); assert.equal(r.s, 200); assert.equal(r.d.status, 'Unpublished');
  r = await admin.api('PATCH', `/loads/${S.draft.id}/publish`); assert.equal(r.d.status, 'Open for Bidding');
  r = await admin.api('POST', `/loads/${S.draft.id}/duplicate`); assert.equal(r.s, 201); assert.equal(r.d.status, 'Draft'); S.dup = r.d;
  r = await admin.api('GET', `/loads/${S.draft.id}/history`); assert.ok(r.d.length >= 4);
  r = await admin.api('GET', '/available-loads?status=Draft&page=1&size=5&sort=number&dir=asc'); assert.equal(r.s, 200);
  r = await admin.api('GET', '/loads?status=Draft'); assert.ok(r.d.rows.every((l) => l.status === 'Draft'));
  r = await admin.api('GET', '/loads?weight_min=100'); assert.equal(r.d.total, 0); r = await admin.api('GET', '/loads?origin=douala&destination=yaound&cargo_category=Bulk%20Cargo&transport_mode=Road&price_min=1&price_max=99999999');
  assert.ok(r.d.total >= 1); S.load = S.draft;
  r = await admin.api('POST', `/loads/${S.dup.id}/cancel`, {}); assert.equal(r.s, 422); r = await admin.api('POST', `/loads/${S.dup.id}/cancel`, { reason: 'not needed' }); assert.equal(r.d.status, 'Cancelled');
  r = await admin.api('PATCH', `/loads/${S.dup.id}/publish`); assert.equal(r.s, 409, 'cancelled cannot publish');
});
test('bids: eligibility rules, totals, duplicate prevention, edit, withdraw, confidentiality', async () => {
  const L = S.load.id; let r;
  r = await admin.api('POST', `/loads/${L}/bids`, bidBody(tC)); assert.equal(r.s, 422); assert.match(r.j.message, /KYC/);
  r = await admin.api('POST', `/loads/${L}/bids`, bidBody(S.tE)); assert.equal(r.s, 422); assert.match(r.j.message, /service area|route/i);
  r = await admin.api('POST', `/loads/${L}/bids`, bidBody(S.tD, { vehicle_capacity: 10 })); assert.equal(r.s, 422); assert.match(r.j.message, /capacity/i);
  r = await admin.api('POST', `/loads/${L}/bids`, bidBody(tA, { freight_amount: -5 })); assert.equal(r.s, 422);
  r = await admin.api('POST', `/loads/${L}/bids`, bidBody(tA, { delivery_date: ymd(1) })); assert.equal(r.s, 422);
  r = await admin.api('POST', `/loads/${L}/bids`, bidBody(tA, { vehicle_id: tB.vid })); assert.equal(r.s, 422); assert.match(r.j.message, /does not belong/);
  r = await admin.api('POST', `/loads/${L}/bids`, bidBody(tA)); assert.equal(r.s, 201, JSON.stringify(r.j)); S.bidA = r.d; assert.equal(Number(r.d.total_amount), 974000); assert.equal(r.d.status, 'Submitted');
  r = await admin.api('POST', `/loads/${L}/bids`, bidBody(tA)); assert.equal(r.s, 409, 'duplicate active bid');
  r = await admin.api('POST', `/loads/${L}/bids`, bidBody(tB, { freight_amount: 700000, tax_amount: 134750, delivery_date: ymd(9) })); assert.equal(r.s, 201); S.bidB = r.d;
  r = await admin.api('PUT', `/bids/${S.bidA.id}`, { freight_amount: 780000, tax_amount: 150150, vehicle_id: tA.vid, vehicle_type: 'Flatbed Truck', vehicle_capacity: 30 }); assert.equal(r.s, 200); assert.equal(Number(r.d.total_amount), 780000 + 150150 + 20000); assert.equal(r.d.version, 2);
  r = await admin.api('GET', `/bids/${S.bidA.id}`); assert.equal(r.d.versions.length >= 2, true); assert.equal(r.d.items.length, 3);
  r = await admin.api('POST', `/loads/${L}/bids`, bidBody(tC)); assert.equal(r.s, 422);
  // transporter role: own bids only, no competitor info, no comparison
  r = await S.tClient.api('GET', '/bids'); assert.equal(r.s, 200); assert.ok(r.d.rows.every((b) => b.transporter_id === tA.id));
  r = await S.tClient.api('GET', `/bids/${S.bidB.id}`); assert.equal(r.s, 403);
  r = await S.tClient.api('GET', `/loads/${L}/compare-bids`); assert.equal(r.s, 403);
  r = await S.tClient.api('GET', `/loads/${L}/bids`); assert.ok(r.d.rows.every((b) => b.transporter_id === tA.id));
  r = await S.tClient.api('GET', `/available-loads/${L}`); assert.equal(r.s, 200); assert.equal(r.d.customer, undefined); assert.equal(r.d.eligibility.eligible, true);
  r = await S.tClient.api('POST', `/loads/${L}/favourite`); assert.equal(r.d.favourite, true); r = await S.tClient.api('GET', '/available-loads'); assert.equal(r.d.rows.find((l) => l.id === L).favourite, true);
  r = await S.tClient.api('PUT', `/loads/${L}`, loadBody()); assert.equal(r.s, 403, 'transporter cannot edit loads');
  r = await other.api('POST', `/loads/${L}/bids`, bidBody(tA)); assert.equal(r.s, 403, 'other transporter user has no linked record');
  r = await S.tClient.api('GET', '/dashboard/statistics'); assert.equal(r.s, 200);
  // withdraw + resubmit
  r = await admin.api('POST', `/loads/${L}/bids`, bidBody(S.tF = await mkTransporter(`Foxtrot ${stamp}`))); assert.equal(r.s, 201); S.bidF = r.d;
  r = await admin.api('POST', `/bids/${S.bidF.id}/withdraw`, { reason: 'changed plan' }); assert.equal(r.d.status, 'Withdrawn');
  r = await admin.api('POST', `/bids/${S.bidF.id}/withdraw`, {}); assert.equal(r.s, 409);
  r = await admin.api('POST', `/loads/${L}/bids`, bidBody(S.tF)); assert.equal(r.s, 201); assert.equal(r.d.status, 'Submitted'); assert.equal(r.d.version, 2);
  r = await admin.api('GET', '/bids?status=Submitted&q=' + stamp); assert.ok(r.d.total >= 3);
  r = await admin.api('GET', '/bids/99999999'); assert.equal(r.s, 404); r = await admin.api('GET', '/loads/99999999/compare-bids'); assert.equal(r.s, 404); r = await admin.api('POST', '/loads/99999999/bids', bidBody(tA)); assert.equal(r.s, 404);
  r = await admin.api('GET', '/bids/abc'); assert.equal(r.s, 404);
});
test('comparison: real values, sorting, shortlist, reject with reason, preferred; shipper scope', async () => {
  const L = S.load.id; let r = await admin.api('GET', `/loads/${L}/compare-bids?sort=price`); assert.equal(r.s, 200); assert.ok(r.d.bids.length >= 3);
  const totals = r.d.bids.map((b) => b.total_amount); assert.deepEqual(totals, [...totals].sort((a, b) => a - b));
  const a = r.d.bids.find((b) => b.bid_id === S.bidA.id); assert.equal(a.total_amount, 950150); assert.equal(a.kyc_status, 'Approved'); assert.equal(a.rating, 4.5); assert.equal(a.route_eligible, true); assert.equal(a.eligible, true); assert.equal(a.performance.completed_jobs, 0);
  r = await admin.api('GET', `/loads/${L}/compare-bids?sort=rating`); assert.equal(r.d.bids[0].rating >= r.d.bids[1].rating, true); r = await admin.api('GET', `/loads/${L}/compare-bids?sort=delivery`); assert.equal(r.s, 200);
  r = await admin.api('GET', `/loads/${L}/compare-bids?vehicle_type=Tanker`); assert.equal(r.d.bids.length, 0);
  r = await admin.api('POST', `/loads/${L}/shortlist-bids`, { bid_ids: [S.bidA.id, S.bidB.id] }); assert.equal(r.s, 200);
  r = await admin.api('GET', `/bids/${S.bidA.id}`); assert.equal(r.d.bid.status, 'Shortlisted');
  r = await admin.api('POST', `/bids/${S.bidF.id}/reject`, {}); assert.equal(r.s, 422); r = await admin.api('POST', `/bids/${S.bidF.id}/reject`, { reason: 'Too far' }); assert.equal(r.d.status, 'Rejected');
  r = await admin.api('POST', `/loads/${L}/preferred-bid`, { bid_id: S.bidA.id }); assert.equal(r.s, 200);
  r = await admin.api('GET', `/loads/${L}/compare-bids`); assert.equal(r.d.bids.find((b) => b.bid_id === S.bidA.id).preferred, true); assert.ok(r.d.note.match(/not awarded automatically/));
  const dec = await q('SELECT COUNT(*) AS c FROM marketplace_bid_comparisons WHERE load_id = :l', { l: L }); assert.ok(Number(dec[0].c) >= 3);
  r = await shipper.api('GET', `/loads/${L}/compare-bids`); assert.equal(r.s, 200, 'owner sees its comparison'); r = await shipper.api('GET', '/loads'); assert.ok(r.d.total >= 1);
  const p = await admin.api('GET', `/transporters/${tA.id}/profile`); assert.equal(p.s, 200); assert.equal(p.d.fleet.length, 1);
});
test('negotiation: counteroffer, revised offer, accept, history preserved, original never overwritten', async () => {
  let r = await admin.api('POST', `/bids/${S.bidA.id}/counteroffers`, { amount: 0 }); assert.equal(r.s, 422);
  r = await admin.api('POST', `/bids/${S.bidA.id}/counteroffers`, { amount: 999999 }); assert.equal(r.s, 422, 'counter above quote');
  r = await admin.api('POST', `/bids/${S.bidA.id}/counteroffers`, { amount: 850000, payment_terms: '15 days', remarks: 'Best price?' }); assert.equal(r.s, 201); assert.equal(r.d.status, 'Counteroffer Sent'); assert.equal(r.d.offers.length, 1);
  let b = await admin.api('GET', `/bids/${S.bidA.id}`); assert.equal(b.d.bid.status, 'Counteroffer Received'); assert.equal(Number(b.d.bid.total_amount), 950150, 'original preserved');
  const n1 = r.d; const off1 = n1.offers[0].id;
  r = await admin.api('POST', `/bids/${S.bidA.id}/counteroffers`, { amount: 840000 }); assert.equal(r.s, 409, 'own offer pending');
  // transporter answers with a revised offer
  r = await S.tClient.api('POST', `/bids/${S.bidA.id}/counteroffers`, { amount: 900000, remarks: 'Final 900k' }); assert.equal(r.s, 201); assert.equal(r.d.status, 'Counteroffer Received'); assert.equal(r.d.offers.length, 2); assert.equal(r.d.offers[0].status, 'Superseded');
  r = await S.tClient.api('POST', `/counteroffers/${off1}/accept`, {}); assert.equal(r.s, 409, 'superseded');
  r = await S.tClient.api('POST', `/counteroffers/${r.d ? S.lastOffer || 0 : 0}/accept`, {}); // invalid id path covered below
  const neg = await admin.api('GET', `/bids/${S.bidA.id}/negotiations`); const off2 = neg.d.offers[1].id;
  r = await S.tClient.api('POST', `/counteroffers/${off2}/accept`, {}); assert.equal(r.s, 403, 'cannot accept own offer');
  r = await other.api('POST', `/counteroffers/${off2}/reject`, {}); assert.equal(r.s, 403, 'unrelated transporter');
  r = await admin.api('POST', `/counteroffers/${off2}/respond`, { action: 'bogus' }); assert.equal(r.s, 422);
  r = await admin.api('POST', `/counteroffers/${off2}/respond`, { action: 'accept', remarks: 'Deal' }); assert.equal(r.s, 200); assert.equal(r.d.status, 'Accepted'); assert.equal(Number(r.d.agreed_amount), 900000);
  b = await admin.api('GET', `/bids/${S.bidA.id}`); assert.equal(b.d.bid.status, 'Accepted'); assert.equal(Number(b.d.bid.total_amount), 950150);
  r = await admin.api('POST', `/counteroffers/${off2}/accept`, {}); assert.equal(r.s, 409, 'already accepted');
  // bid B: reject path
  r = await admin.api('POST', `/bids/${S.bidB.id}/counteroffers`, { amount: 800000 }); assert.equal(r.s, 201); const offB = r.d.offers[0].id;
  r = await admin.api('POST', `/counteroffers/${offB}/respond`, { action: 'reject', as_party: 'transporter', remarks: 'no' }); assert.equal(r.d.status, 'Rejected');
  r = await admin.api('GET', '/negotiations'); assert.ok(r.d.total >= 2); r = await admin.api('GET', '/negotiations?status=Accepted'); assert.equal(r.d.rows.length >= 1, true);
  const stored = await q('SELECT COUNT(*) AS c FROM marketplace_counteroffers WHERE bid_id = :b', { b: S.bidA.id }); assert.equal(Number(stored[0].c), 2, 'every offer preserved');
});
test('award: select, approval workflow, maker-checker, concurrency, booking link, notifications, one active award', async () => {
  const L = S.load.id; let r;
  r = await admin.api('POST', `/loads/${L}/award`, { bid_id: S.bidF.id }); assert.equal(r.s, 409, 'rejected bid cannot be awarded');
  r = await admin.api('POST', `/loads/${L}/award`, {}); assert.equal(r.s, 422);
  r = await S.tClient.api('POST', `/loads/${L}/award`, { bid_id: S.bidA.id }); assert.equal(r.s, 403);
  r = await ops.api('POST', `/loads/${L}/award`, { bid_id: S.bidA.id, remarks: 'Best fit' }); assert.equal(r.s, 201, JSON.stringify(r.j)); S.award = r.d; assert.equal(r.d.status, 'Pending Approval'); assert.equal(Number(r.d.final_amount), 900000); assert.equal(Number(r.d.original_amount), 950150);
  let l = await admin.api('GET', `/loads/${L}`); assert.equal(l.d.load.status, 'Award Pending Approval');
  r = await ops2.api('POST', `/loads/${L}/award`, { bid_id: S.bidB.id }); assert.equal(r.s, 409, 'second active award');
  r = await ops.api('POST', `/awards/${S.award.id}/approve`, {}); assert.equal(r.s, 403, 'maker-checker');
  r = await shipper.api('POST', `/awards/${S.award.id}/approve`, {}); assert.equal(r.s, 403);
  // concurrent approvals: only one can succeed
  const res = await Promise.all([ops2.api('POST', `/awards/${S.award.id}/approve`, {}), admin.api('POST', `/awards/${S.award.id}/approve`, {})]);
  console.log('DBG', JSON.stringify(res.map((x) => [x.s, x.d && x.d.status, x.j.message])), JSON.stringify((await q("SELECT action FROM marketplace_audit_logs WHERE action LIKE 'award.%'")).map((x) => x.action)));
  assert.equal(res.filter((x) => x.s === 200).length, 1, 'exactly one approval wins: ' + JSON.stringify(res.map((x) => [x.s, x.j.message])));
  r = await admin.api('GET', `/awards/${S.award.id}`); assert.equal(r.d.award.status, 'Confirmed'); assert.ok(r.d.award.booking_id); S.bookingId = r.d.award.booking_id;
  l = await admin.api('GET', `/loads/${L}`); assert.equal(l.d.load.status, 'Awarded'); assert.equal(String(l.d.load.awarded_bid_id), String(S.bidA.id));
  const bids = await q('SELECT id, status FROM marketplace_bids WHERE load_id = :l', { l: L }); const st = Object.fromEntries(bids.map((x) => [x.id, x.status])); assert.equal(st[S.bidA.id], 'Awarded'); assert.equal(st[S.bidB.id], 'Not Selected'); assert.equal(st[S.bidF.id], 'Rejected');
  const act = await q("SELECT COUNT(*) AS c FROM marketplace_awards WHERE load_id = :l AND active_flag = 1", { l: L }); assert.equal(Number(act[0].c), 1);
  r = await admin.api('POST', `/awards/${S.award.id}/approve`, {}); assert.equal(r.s, 409);
  r = await admin.api('POST', `/awards/${S.award.id}/reject`, { reason: 'x' }); assert.equal(r.s, 409);
  // available list no longer shows awarded load; no bids / negotiation on awarded
  r = await admin.api('GET', '/available-loads?q=Edited'); assert.ok(!r.d.rows.some((x) => x.id === L));
  r = await admin.api('POST', `/loads/${L}/bids`, bidBody(S.tF)); assert.equal(r.s, 409);
  r = await admin.api('POST', `/bids/${S.bidB.id}/counteroffers`, { amount: 700000 }); assert.equal(r.s, 409);
  // integration: booking
  const bk = (await q('SELECT * FROM bookings WHERE id = :i', { i: S.bookingId }))[0]; assert.equal(Number(bk.amount), 900000); assert.equal(bk.source, 'marketplace'); assert.equal(bk.customer_id, S.customer); assert.ok(JSON.parse(bk.details).marketplace.bid_id === S.bidA.id); assert.equal(bk.status, 'Submitted', 'booking approval not bypassed');
  const pr = await q('SELECT * FROM booking_pricing WHERE booking_id = :i AND is_current = :t', { i: S.bookingId, t: true }); assert.equal(Number(pr[0].total), 900000);
  r = await admin.api('GET', `/loads/${L}/bookings`); assert.equal(r.d.length, 1); r = await admin.api('GET', `/loads/${L}/shipments`); assert.equal(r.s, 200); assert.equal(r.d.length, 0, 'no shipment until booking approved');
  // notifications
  const nt = await q("SELECT data FROM partner_records WHERE transporter_id = :t AND kind = 'notification'", { t: tA.id }); const titles = nt.map((x) => (typeof x.data === 'string' ? JSON.parse(x.data) : x.data).title); for (const t of ['Counteroffer received', 'Load awarded', 'Bid shortlisted']) assert.ok(titles.includes(t), t + ' -> ' + titles.join('|'));
  const nb = await q("SELECT data FROM partner_records WHERE transporter_id = :t AND kind = 'notification'", { t: tB.id }); assert.ok(nb.map((x) => (typeof x.data === 'string' ? JSON.parse(x.data) : x.data).title).includes('Load awarded to another transporter'));
  const cn = await q("SELECT title FROM notifications WHERE customer_id = :c AND type = 'marketplace'", { c: S.customer }); assert.ok(cn.length >= 3);
  // booking approval (existing workflow) → shipment → transporter passed to dispatch
  const bk2 = async (step, body = {}) => { const x = await admin.req(`/admin/bookings-api/${S.bookingId}/${step}`, { method: 'POST', headers: { 'x-csrf-token': admin.csrf, accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(body) }); const j = await x.json(); assert.ok(x.status < 300, `${step}: ${x.status} ${JSON.stringify(j)}`); return j; };
  await bk2('review', { action: 'start' }); await bk2('send-for-approval'); await bk2('approve'); await bk2('confirm'); await bk2('shipment');
  r = await admin.api('GET', `/loads/${L}/shipments`); assert.equal(r.d.length, 1); assert.equal(String(r.d[0].transporter_id), String(tA.id)); const ld = await admin.api('GET', `/loads/${L}`); assert.equal(ld.d.operational.dispatch_ready, true); assert.ok(ld.d.load.shipment_id || ld.d.operational.shipment);
  const c = await admin.req(`/admin/marketplace-api/awards/${S.award.id}/confirmation`); assert.equal(c.status, 200); assert.match(await c.text(), /AWARD CONFIRMATION/);
  assert.equal((await admin.page(`/admin/marketplace/load-awards/${S.award.id}`)).s, 200);
  r = await S.tClient.api('GET', `/awards/${S.award.id}`); assert.equal(r.s, 200); r = await other.api('GET', `/awards/${S.award.id}`); assert.equal(r.s, 403);
});
test('award cancel / reassign keep history; reject path; invalid transitions', async () => {
  const L = S.load.id; let r;
  r = await admin.api('POST', `/awards/${S.award.id}/cancel`, { reason: 'x' }); assert.equal(r.s, 200, JSON.stringify(r.j)); // shipment not dispatched yet
  r = await admin.api('POST', `/awards/${S.award.id}/cancel`, { reason: 'again' }); assert.equal(r.s, 409);
  let l = await admin.api('GET', `/loads/${L}`); assert.equal(l.d.load.status, 'Under Evaluation');
  const bs = await q('SELECT id, status FROM marketplace_bids WHERE load_id = :l', { l: L }); const st = Object.fromEntries(bs.map((x) => [x.id, x.status])); assert.equal(st[S.bidA.id], 'Shortlisted'); assert.equal(st[S.bidB.id], 'Under Review');
  r = await ops.api('POST', `/loads/${L}/award`, { bid_id: S.bidB.id }); assert.equal(r.s, 201); S.award2 = r.d;
  r = await ops2.api('POST', `/awards/${S.award2.id}/reject`, {}); assert.equal(r.s, 422); r = await ops2.api('POST', `/awards/${S.award2.id}/reject`, { reason: 'Rating concerns' }); assert.equal(r.d.status, 'Rejected');
  l = await admin.api('GET', `/loads/${L}`); assert.equal(l.d.load.status, 'Under Evaluation');
  r = await ops.api('POST', `/loads/${L}/award`, { bid_id: S.bidA.id }); assert.equal(r.s, 201, JSON.stringify(r.j)); S.award3 = r.d;
  r = await ops2.api('POST', `/awards/${S.award3.id}/approve`, {}); assert.equal(r.s, 200); assert.equal(r.d.status, 'Confirmed');
  r = await admin.api('POST', `/awards/${S.award3.id}/reassign`, { bid_id: S.bidB.id }); assert.equal(r.s, 422); // reason missing
  r = await admin.api('POST', `/awards/${S.award3.id}/reassign`, { bid_id: S.bidB.id, reason: 'Transporter breakdown' }); assert.equal(r.s, 201, JSON.stringify(r.j)); S.award4 = r.d; assert.equal(r.d.status, 'Pending Approval');
  const old = await admin.api('GET', `/awards/${S.award3.id}`); assert.equal(old.d.award.status, 'Reassigned');
  r = await ops2.api('POST', `/awards/${S.award4.id}/approve`, {}); assert.equal(r.s, 200);
  const h = await admin.api('GET', `/loads/${L}/assignment-history`); assert.equal(h.s, 200); assert.equal(h.d.awards.length, 4); assert.ok(h.d.history.length >= 8); assert.equal(h.d.negotiations.length, 2); assert.ok(h.d.bids.length >= 3); assert.ok(h.d.comparisons.length >= 3);
  const ev = h.d.history.map((x) => x.event); for (const e of ['Award submitted', 'Award approved', 'Award cancelled', 'Award rejected', 'Award reassigned']) assert.ok(ev.includes(e), e);
  r = await admin.api('GET', `/awards/${S.award4.id}/history`); assert.equal(r.s, 200); r = await admin.api('GET', `/loads/${L}/awards`); assert.equal(r.d.length, 4);
  assert.equal((await q("SELECT COUNT(*) AS c FROM marketplace_awards WHERE load_id = :l AND active_flag = 1", { l: L }))[0].c, 1);
  // cancelling an awarded load directly is refused; cancel after award cancel
  r = await admin.api('POST', `/loads/${L}/cancel`, { reason: 'x' }); assert.equal(r.s, 409);
  r = await admin.api('GET', '/awards?status=Confirmed'); assert.ok(r.d.rows.every((a) => a.status === 'Confirmed')); r = await admin.api('GET', '/awards'); assert.ok(r.d.total >= 4);
  const dash = await admin.api('GET', '/dashboard/statistics'); assert.ok(dash.d.stats.awarded_loads >= 1); assert.ok(dash.d.stats.total_loads >= 2); assert.ok(dash.d.stats.average_quotation > 0); assert.ok(dash.d.activity.length > 5);
  r = await admin.api('GET', '/dashboard/statistics?status=Awarded&transport_mode=Road'); assert.ok(r.d.stats.total_loads >= 1); r = await admin.api('GET', '/dashboard/activities'); assert.equal(r.s, 200);
});
test('lifecycle: deadline closes bidding, expiry blocks bids, expired/ cancelled loads; scheduled publishing; shipper ownership', async () => {
  let r = await admin.api('POST', '/loads', { ...loadBody({ title: 'Scheduled', bidding_start: iso(2), closes_at: iso(30) }), action: 'publish' }); assert.equal(r.s, 201); assert.equal(r.d.status, 'Published');
  const sched = r.d; let a = await admin.api('GET', '/available-loads'); assert.ok(!a.d.rows.some((x) => x.id === sched.id), 'published-but-not-started is not open for bids');
  r = await admin.api('POST', `/loads/${sched.id}/bids`, bidBody(tA)); assert.equal(r.s, 409);
  // short-lived load: close the deadline, then expire
  r = await admin.api('POST', '/loads', { ...loadBody({ title: 'Short', closes_at: iso(1), expiry_date: iso(5) }), action: 'publish' }); assert.equal(r.s, 201); const sh = r.d;
  r = await admin.api('POST', `/loads/${sh.id}/bids`, bidBody(tA)); assert.equal(r.s, 201);
  await run("UPDATE marketplace_loads SET closes_at = :c WHERE id = :i", { c: new Date(Date.now() - 60000), i: sh.id }); await require('../../src/services/MarketplaceHub').refresh(true);
  r = await admin.api('GET', `/loads/${sh.id}`); assert.equal(r.d.load.status, 'Bidding Closed');
  r = await admin.api('POST', `/loads/${sh.id}/bids`, bidBody(tB)); assert.equal(r.s, 409);
  await run("UPDATE marketplace_loads SET expiry_date = :c WHERE id = :i", { c: new Date(Date.now() - 60000), i: sh.id }); await require('../../src/services/MarketplaceHub').refresh(true);
  r = await admin.api('GET', `/loads/${sh.id}`); assert.equal(r.d.load.status, 'Expired'); r = await admin.api('GET', `/bids?load_id=${sh.id}`); assert.equal(r.d.rows[0].status, 'Expired');
  const tn = await q("SELECT data FROM partner_records WHERE transporter_id = :t AND kind = 'notification'", { t: tA.id }); assert.ok(tn.map((x) => (typeof x.data === 'string' ? JSON.parse(x.data) : x.data).title).includes('Load expired'));
  r = await admin.api('GET', '/dashboard/statistics'); assert.ok(r.d.stats.expired_loads >= 1);
  // shipper ownership
  r = await shipper.api('POST', '/loads', { ...loadBody({ title: 'By shipper', customer_id: S.customer2 }), action: 'draft' }); assert.equal(r.s, 201); const mine = r.d; assert.equal(String(mine.customer_id), String(S.customer));
  r = await shipper.api('GET', '/loads'); assert.ok(r.d.rows.every((l) => String(l.customer_id) === String(S.customer))); assert.ok(r.d.rows.some((l) => l.id === mine.id));
  r = await shipper.api('GET', `/loads/${sh.id}`); assert.equal(r.s, 200, 'shipper owns Short too (same customer)');
  const foreign = await admin.api('POST', '/loads', { ...loadBody({ title: 'Foreign', customer_id: S.customer2 }), action: 'draft' }); r = await shipper.api('PUT', `/loads/${foreign.d.id}`, loadBody({ title: 'hack' })); assert.equal(r.s, 403); r = await shipper.api('GET', `/loads/${foreign.d.id}`); assert.equal(r.s, 403); r = await shipper.api('POST', `/loads/${foreign.d.id}/cancel`, { reason: 'x' }); assert.equal(r.s, 403);
  // submit for review state
  r = await admin.api('POST', `/loads/${foreign.d.id}/submit-review`); assert.equal(r.d.status, 'Pending Review'); r = await admin.api('POST', `/loads/${foreign.d.id}/submit-review`); assert.equal(r.s, 409);
  r = await admin.api('POST', `/loads/${foreign.d.id}/cancel`, { reason: 'cleanup' }); assert.equal(r.d.status, 'Cancelled'); r = await admin.api('POST', `/loads/${foreign.d.id}/bids`, bidBody(tA)); assert.equal(r.s, 409, 'cancelled loads reject bids');
});
test('supporting documents upload for bids / counteroffers is validated and downloadable', async () => {
  const up = async (cl, name, body, type) => { const fd = new FormData(); fd.append('file', new Blob([body], { type }), name); const r = await cl.req('/admin/marketplace-api/uploads', { method: 'POST', body: fd, headers: { 'x-csrf-token': cl.csrf, accept: 'application/json' } }); return { s: r.status, j: await r.json() }; };
  let r = await up(admin, 'bad.exe', 'MZ', 'application/octet-stream'); assert.equal(r.s, 422); r = await up(admin, 'fake.pdf', 'nope', 'application/pdf'); assert.equal(r.s, 422);
  r = await up(admin, 'terms.pdf', '%PDF-1.4 ok', 'application/pdf'); assert.equal(r.s, 201); const f = r.j.data.file;
  let d = await admin.req('/admin/marketplace-api/uploads/' + f); assert.equal(d.status, 404, 'unreferenced file is not served');
  const neg = await admin.api('GET', `/bids/${S.bidB.id}/negotiations`); assert.ok(neg.d);
  const nb = await admin.api('GET', '/bids?load_id=' + S.load.id); assert.ok(nb.d.rows.length >= 1);
  await run('UPDATE marketplace_bids SET documents = :d WHERE id = :i', { d: JSON.stringify([{ name: 'terms.pdf', file: f }]), i: S.bidB.id });
  d = await admin.req('/admin/marketplace-api/uploads/' + f); assert.equal(d.status, 200); assert.equal((await admin.req('/admin/marketplace-api/uploads/..%2F..%2Fetc')).status, 404);
});
test('unauthenticated and unauthorised access', async () => {
  const anon = new Client(); let r = await anon.req('/admin/marketplace-api/loads', { headers: { accept: 'application/json' } }); assert.ok([302, 401, 403].includes(r.status));
  const viewer = await mkUser('v', 'viewer'); const vc = await new Client().login(viewer.email, 'Pass@12345'); r = await vc.api('GET', '/loads'); assert.equal(r.s, 403, 'viewer role has no marketplace module');
  const acct = await mkUser('x', 'hr_manager'); const hc = await new Client().login(acct.email, 'Pass@12345'); r = await hc.api('GET', '/loads'); assert.equal(r.s, 403); assert.equal((await hc.page('/admin/marketplace/negotiation')).s, 403);
  r = await admin.req('/admin/marketplace-api/loads', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', accept: 'application/json' } }); assert.ok([403, 419].includes(r.status), 'CSRF enforced');
});
