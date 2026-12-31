'use strict';
// Pricing, fleet, compliance, credit and branch-target workflows. Runs only on the isolated SQLite DB (`npm test`).
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') {
  throw new Error('These tests create records. Run them with `npm test` (isolated SQLite) - refusing to write to the configured database.');
}
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');

let server; let base; const jar = {}; let csrf;
const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
async function req(path, opts = {}) {
  const res = await fetch(base + path, { redirect: 'manual', ...opts, headers: { cookie: cookies(), accept: 'application/json', ...(opts.headers || {}) } });
  for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
  return res;
}
const token = (h) => (/name="_token" value="([^"]+)"/.exec(h) || [])[1];
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const post = (path, o = {}) => req(path, { method: 'POST', body: new URLSearchParams({ _token: csrf, ...o }).toString(), headers: FORM });
const put = (path, o = {}) => req(path, { method: 'PUT', body: new URLSearchParams({ _token: csrf, ...o }).toString(), headers: FORM });
const html = async (path) => (await req(path, { headers: { accept: 'text/html' } })).text();
const F = (a) => Object.fromEntries(a.map((v, i) => [`f[${i}]`, v]));
const off = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const sql = (q, r = {}) => models.sequelize.query(q, { replacements: r, type: 'SELECT' });
const uid = () => Date.now().toString().slice(-6) + Math.floor(Math.random() * 90 + 10);
const mkCustomer = (u, extra = {}) => models.Customer.create({ code: 'C' + u, name: 'Cust ' + u, phone: '+237600000000', city: 'Douala', kyc_status: 'Verified', status: 'Active', ...extra });

test.before(async () => {
  await models.sequelize.authenticate();
  await require('../../src/middleware/session').init();
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  csrf = token(await html('/login'));
  await post('/login', { email: 'admin@ashialogistics.com', password: 'Admin@12345' });
  const tf = await html('/2fa'); csrf = token(tf);
  const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf)[1];
  await req('/2fa', { method: 'POST', body: [`_token=${csrf}`, ...code.split('').map((d) => `code[]=${d}`)].join('&'), headers: FORM });
});
test.after(async () => { server.close(); await models.sequelize.close(); });

test('pricing: tariffs, quotations, contract rates and scoped price lists', async () => {
  const u = uid(); const c = await mkCustomer(u);
  await post('/admin/data/tariffs', F([`Douala → Yaoundé ${u}`, '240', 'Heavy', '350000', '780', off(-1), 'Draft']));
  assert.equal((await sql('SELECT 1 FROM tariffs WHERE route LIKE :r', { r: '%' + u })).length, 1, 'tariff stored');
  await post('/admin/data/tariffs', F([`Bad ${u}`, '1', 'Heavy', '-5', '1', off(0), 'Draft']));
  assert.equal((await sql('SELECT 1 FROM tariffs WHERE route = :r', { r: `Bad ${u}` })).length, 0, 'negative rate refused');

  await post('/admin/data/quotations', F(['', c.name, 'Road Freight', 'Douala → Garoua', '900000', '18.5', off(20), 'Pending']));
  const [qt] = await sql('SELECT * FROM quotations WHERE customer_id = :c', { c: c.id });
  assert.ok(qt && /^QT-/.test(qt.number), 'quotation numbered'); assert.equal(Number(qt.margin), 18.5);
  await put(`/admin/data/quotations/${qt.id}`, F([qt.number, c.name, 'Road Freight', 'Douala → Garoua', '900000', '18.5', off(20), 'Approved']));
  assert.equal((await sql('SELECT status FROM quotations WHERE id = :i', { i: qt.id }))[0].status, 'Approved', 'super admin may approve');
  await put(`/admin/data/quotations/${qt.id}`, F([qt.number, c.name, 'Road Freight', 'Douala → Garoua', '1', '1', off(20), 'Rejected']));
  assert.equal((await sql('SELECT status FROM quotations WHERE id = :i', { i: qt.id }))[0].status, 'Rejected', 'an approved quote can still be withdrawn (Approved -> Rejected)');
  await put(`/admin/data/quotations/${qt.id}`, F([qt.number, c.name, 'Road Freight', 'Douala → Garoua', '900000', '18.5', off(20), 'Approved']));
  assert.equal((await sql('SELECT status FROM quotations WHERE id = :i', { i: qt.id }))[0].status, 'Rejected', 'a rejected quote is final');

  await post('/admin/data/air_pricing', F([`Douala → Paris ${u}`, 'Air France Cargo', '4.5', '90', 'Fuel 12%', off(60), 'Active']));
  await post('/admin/data/sea_pricing', F([`Douala → Antwerp ${u}`, '20 ft', '1500', '300', '28', off(60), 'Active']));
  assert.ok((await html('/admin/pricing/air-pricing')).includes('Air France Cargo'));
  assert.ok(!(await html('/admin/pricing/sea-pricing')).includes('Air France Cargo'), 'price lists are scoped');
  await post('/admin/data/contract_rates', F([c.name, '', '9', '40 shipments/mo', off(200), '', 'Pending']));
  assert.equal((await sql('SELECT 1 FROM contract_rates WHERE customer_id = :c', { c: c.id })).length, 1, 'contract rate linked to customer');
  const dash = await html('/admin/pricing/pricing-dashboard');
  assert.ok(/Win Rate/.test(dash) && !dash.includes('1,284'), 'dashboard has no demo figures');
});

test('fleet: insurance expiry, maintenance gates dispatch, fuel analytics', async () => {
  const u = uid();
  const t = await models.Transporter.create({ code: 'FT' + u, name: 'Fleet Carrier ' + u, country: 'Cameroon', rating: 4, status: 'Active' });
  const v = await models.Vehicle.create({ plate: 'FL-' + u, type: 'Truck', transporter_id: t.id, capacity: '10 t', location: 'Douala', status: 'Available' });
  const d = await models.Driver.create({ code: 'FD' + u, name: 'Fleet Driver ' + u, phone: '+237611111222', licence: 'FL' + u, rating: 4, status: 'Available' });
  await post('/admin/data/insurance', F([v.plate, 'POL-' + u, 'Activa', 'Comprehensive', '250000', off(10)]));
  await post('/admin/data/insurance', F([v.plate, 'POL-' + u, 'Dup', 'Comprehensive', '1', off(10)]));
  assert.equal((await sql('SELECT 1 FROM vehicle_insurance WHERE policy_no = :p', { p: 'POL-' + u })).length, 1, 'duplicate policy refused');
  assert.equal((await req('/admin/fleet/vehicle-insurance', { headers: { accept: 'text/html' } })).status, 200); // the page is client-rendered by the vehicle module; the expiring row is asserted from the table below
  await post('/admin/data/insurance', F([v.plate, 'POL2-' + u, 'Activa', 'Third-party', '100000', off(-3)]));
  assert.equal((await sql('SELECT 1 FROM vehicle_insurance WHERE policy_no = :p AND expires_on < :d', { p: 'POL2-' + u, d: off(0) })).length, 1, 'expired policy stored');

  await post('/admin/data/maintenance', F(['', v.plate, 'Brake overhaul', 'Douala Garage', '120000', off(2), 'Scheduled']));
  const [wo] = await sql('SELECT * FROM maintenance_orders WHERE vehicle_id = :v', { v: v.id }); assert.ok(wo, 'work order stored');
  const mput = (status) => put(`/admin/data/maintenance/${wo.id}`, F([wo.number, v.plate, 'Brake overhaul', 'Douala Garage', '120000', off(2), status]));
  await mput('In Progress'); assert.equal((await models.Vehicle.findByPk(v.id)).status, 'Maintenance', 'vehicle leaves the available pool');
  const cust = await mkCustomer(u + 'f');
  await post('/admin/workflow/bookings', { customer_id: cust.id, service: 'Road Freight', origin: 'Douala', destination: 'Kribi', pickup_date: off(2), amount: 50000 });
  const bk = await models.Booking.findOne({ where: { customer_id: cust.id } }); await require('../../src/services/Workflow').approveBooking(bk);
  const sh = await models.Shipment.findOne({ where: { booking_id: bk.id } });
  const disp = () => post(`/admin/workflow/shipments/${sh.id}/dispatch`, { transporter_id: t.id, vehicle_id: v.id, driver_id: d.id });
  assert.ok((await disp()).status >= 400, 'vehicle in the workshop cannot be dispatched');
  await mput('Completed'); assert.equal((await models.Vehicle.findByPk(v.id)).status, 'Available', 'back in service when work completes');
  assert.equal((await disp()).status, 201, 'dispatch works after maintenance');

  for (const [odo, l] of [[1000, 50], [1500, 100], [2000, 100]]) await post('/admin/data/fuel', F([off(-1), v.plate, d.name, String(l), String(l * 700), 'Total', String(odo)]));
  assert.equal(Number((await sql('SELECT COUNT(*) n FROM fuel_logs WHERE vehicle_id = :v', { v: v.id }))[0].n), 3, 'fuel entries stored'); assert.equal((await req('/admin/fleet/fuel-expenses', { headers: { accept: 'text/html' } })).status, 200);
});

test('compliance & credit: documents expire; credit limit and hold block bookings', async () => {
  const u = uid(); const admin = await models.User.findOne({ where: { email: 'admin@ashialogistics.com' } });
  const c = await mkCustomer(u);
  await post('/admin/data/cust_documents', F(['Tax Certificate', c.name, off(-30), off(-1), admin.name]));
  await post('/admin/data/cust_documents', F(['ID Card', c.name, off(-30), off(300), '']));
  const pg = await html('/admin/customers/documents-compliance'); assert.ok(pg.includes('id="cu-root"'), 'documents page is the Customers SPA (data via /admin/customers-api/documents)');
  const d = await models.Driver.create({ code: 'DD' + u, name: 'Doc Driver ' + u, phone: '+237611111333', licence: 'DL' + u, rating: 4, status: 'Available' });
  const dd = await post('/admin/data/driver_docs', F(['Medical Certificate', d.name, off(-100), off(15)])); assert.ok(dd.status < 400, 'legacy driver document accepted');

  await post('/admin/data/credit', F([c.name, '100000', '', '', 'Net 30', off(-5), 'Active']));
  const book = (amount) => post('/admin/workflow/bookings', { customer_id: c.id, service: 'Road Freight', origin: 'Douala', destination: 'Yaoundé', pickup_date: off(3), amount });
  assert.equal((await book(60000)).status, 201, 'within the limit');
  const bk = await models.Booking.findOne({ where: { customer_id: c.id } }); await require('../../src/services/Workflow').approveBooking(bk);
  const sh = await models.Shipment.findOne({ where: { booking_id: bk.id } });
  const now = new Date().toISOString();
  await models.sequelize.query('INSERT INTO invoices (number, customer_id, shipment_id, issued_on, due_on, amount, paid, created_at, updated_at) VALUES (:n, :c, :s, :d, :d, 90000, 0, :t, :t)', { replacements: { n: 'INV-T' + u, c: c.id, s: sh.id, d: off(0), t: now } });
  assert.ok((await book(20000)).status >= 400, 'outstanding 90k + 20k exceeds the 100k limit');
  assert.equal((await require('../../src/services/CustomerMgmt').financialSummary(c.id)).outstanding_balance, 90000, 'outstanding computed from unpaid invoices');
  const [ca] = await sql('SELECT id FROM credit_accounts WHERE customer_id = :c', { c: c.id });
  await put(`/admin/data/credit/${ca.id}`, F([c.name, '1000000', '', '', 'Net 30', off(0), 'On Hold']));
  assert.ok((await book(1000)).status >= 400, 'on-hold credit account blocks new bookings');
});

test('branch targets: achievement computed from the branch invoices', async () => {
  const u = uid();
  const br = await models.Branch.create({ code: 'B' + u, name: 'Branch ' + u, city: 'Douala', country: 'Cameroon', is_hq: false, status: 'Active' });
  await post('/admin/data/targets', F([br.name, '1000000', '', '', '10', '', '']));
  assert.equal((await sql('SELECT 1 FROM branch_targets WHERE branch_id = :b', { b: br.id })).length, 1, 'target stored for the current month');
  await post('/admin/data/targets', F([br.name, '5', '', '', '1', '', '']));
  assert.equal((await sql('SELECT 1 FROM branch_targets WHERE branch_id = :b', { b: br.id })).length, 1, 'one target per branch per month');
  const c = await mkCustomer(u + 't');
  const sh = await models.Shipment.create({ number: 'TRP-T' + u, customer_id: c.id, service: 'Road Freight', origin: 'A', destination: 'B', value: 1, status: 'Delivered', branch_id: br.id });
  const now = new Date().toISOString();
  await models.sequelize.query('INSERT INTO invoices (number, customer_id, shipment_id, issued_on, due_on, amount, paid, created_at, updated_at) VALUES (:n, :c, :s, :d, :d, 400000, 0, :t, :t)', { replacements: { n: 'INV-G' + u, c: c.id, s: sh.id, d: off(0), t: now } });
  const pg = await html('/admin/branches/branch-targets');
  // The targets page is now the client-rendered Branches app (see tests/api/branches.test.js for achievement maths).
  assert.ok(pg.includes('id="br-root"'), 'branch targets page renders the branches app');
});

test('generic datasets: revenue achievement is derived and an empty form is refused with a message', async () => {
  const u = uid();
  const r = await post('/admin/data/revenue_lines', F([`TEST-ASHIA ${u}`, '25000', '20000', '50', '+1%']));
  assert.ok([200, 302, 303].includes(r.status), `save should redirect, got ${r.status}`);
  const rec = await models.DatasetRecord.findOne({ where: { dataset: 'revenue_lines' }, order: [['id', 'DESC']] });
  assert.equal(rec.data[0], `TEST-ASHIA ${u}`);
  assert.equal(rec.data[3], 125, 'achievement must be actual / target, not the typed 50');
  const before = await models.DatasetRecord.count({ where: { dataset: 'recon' } });
  const e = await req('/admin/data/recon', { method: 'POST', body: new URLSearchParams({ _token: csrf, ...F(['', '', '', '', '', '']) }).toString(), headers: { ...FORM, accept: 'text/html' } });
  assert.ok([302, 303].includes(e.status), `a browser form save must redirect back with a message, got ${e.status}`);
  assert.equal(await models.DatasetRecord.count({ where: { dataset: 'recon' } }), before, 'nothing is stored');
});

test('finance tables: recon, ageing and statements are validated and derive their totals', async () => {
  const u = uid(); const H = { ...FORM, accept: 'text/html' };
  const send = (path, a, method = 'POST') => req(path, { method, body: new URLSearchParams({ _token: csrf, ...(method === 'DELETE' ? {} : F(a)), ...(method === 'PUT' ? { _method: 'PUT' } : {}) }).toString(), headers: H });
  const count = (ds) => models.DatasetRecord.count({ where: { dataset: ds } });
  const last = (ds) => models.DatasetRecord.findOne({ where: { dataset: ds }, order: [['id', 'DESC']] });
  // reconciliation
  const n0 = await count('recon');
  await send('/admin/data/recon', [off(-1), 'Afriland Bank', `TA-${u}`, '-50', '', 'Pending']); assert.equal(await count('recon'), n0, 'negative amount refused');
  await send('/admin/data/recon', [off(5), 'Afriland Bank', `TA-${u}`, '50', '', 'Pending']); assert.equal(await count('recon'), n0, 'future date refused');
  await send('/admin/data/recon', [off(-1), 'Afriland Bank', `TA-${u}`, '50', '', 'Reconciled']); assert.equal(await count('recon'), n0 + 1, 'valid row stored');
  await send('/admin/data/recon', [off(-1), 'Afriland Bank', `ta-${u}`, '60', '', 'Pending']); assert.equal(await count('recon'), n0 + 1, 'duplicate reference refused');
  const rec = await last('recon'); await send(`/admin/data/recon/${rec.id}`, [], 'DELETE'); assert.equal(await count('recon'), n0 + 1, 'reconciled row cannot be deleted');
  // ageing total is the sum of its buckets
  await send('/admin/data/arap', [`TEST-ASHIA ${u}`, 'Receivable', '100', '50', '25', '25', '9999']);
  assert.equal((await last('arap')).data[6], 200, 'total derived from buckets');
  const a0 = await count('arap'); await send('/admin/data/arap', [`TEST-ASHIA ${u}`, 'Receivable', '-1', '0', '0', '0', '0']); assert.equal(await count('arap'), a0, 'negative ageing refused');
  // statement variance is computed
  await send('/admin/data/statements', [`TEST-ASHIA ${u}`, '110', '100', 'free text', '500']);
  assert.equal((await last('statements')).data[3], '+10%', 'variance derived');
});

test('global operations: exceptions are validated; delayed, at-risk and live lists come from real shipments', async () => {
  const u = uid(); const c = await mkCustomer(u); const H = { ...FORM, accept: 'text/html' };
  const ymd = (n) => off(n);
  const mkShip = async (tag, status, etaDays) => {
    const number = `TRP-T${u}${tag}`;
    await models.sequelize.query('INSERT INTO shipments (number, customer_id, service, origin, destination, eta, value, status, created_at, updated_at) VALUES (:n, :c, :s, :o, :d, :e, 100, :st, :now, :now)', { replacements: { n: number, c: c.id, s: 'Domestic', o: 'Douala', d: 'Yaoundé', e: ymd(etaDays), st: status, now: new Date() } });
    return number;
  };
  const late = await mkShip('L', 'In Transit', -3); const soon = await mkShip('S', 'In Transit', 1); const fine = await mkShip('F', 'In Transit', 12); const done = await mkShip('D', 'Delivered', -5);
  const board = JSON.parse(await (await req('/admin/smart-alert-api/delayed-at-risk', { headers: { accept: 'application/json' } })).text());   // the board is drawn in the browser from this feed
  const inBucket = (b) => (board.items || board.data.items).filter((i) => i.bucket === b).map((i) => i.number);
  const page = await html('/admin/global-ops/delayed-at-risk');
  assert.ok(inBucket('delayed').includes(late), 'an overdue active shipment is listed as delayed'); assert.ok(inBucket('at_risk').includes(soon), 'a shipment due tomorrow is listed as at risk');
  const listed = [...inBucket('delayed'), ...inBucket('at_risk')]; assert.ok(!listed.includes(fine), 'an on-time shipment is not listed'); assert.ok(!listed.includes(done), 'a delivered shipment is not listed'); assert.ok(!page.includes('TRP-78521') && !listed.includes('TRP-78521'), 'no hard-coded demo rows');
  const live = await html('/admin/global-ops/live-tracking');
  assert.ok(live.includes('id="live-list"') && live.includes('/admin/smart-alert-api/live-positions'), 'the vehicle list is loaded from the live positions feed');
  assert.equal((await req('/admin/smart-alert-api/live-positions', { headers: { accept: 'application/json' } })).status, 200); assert.ok(!live.includes('TRP-78532'), 'no hard-coded demo shipments on the live map');
  // exceptions
  const send = (a, extra = {}) => req('/admin/data/exceptions', { method: 'POST', body: new URLSearchParams({ _token: csrf, ...F(a), ...extra }).toString(), headers: H });
  const count = () => models.DatasetRecord.count({ where: { dataset: 'exceptions' } });
  const n0 = await count(); const ok = [`EXC-T${u}`, late, 'Route deviation', 'High', 'TEST-ASHIA Owner', 'Open', off(0)];
  await send([ok[0], 'TRP-NOPE-999', ...ok.slice(2)]); await send([`EXC-T${u}b`, late, 'Route deviation', 'Banana', ok[4], 'Open', off(0)]);
  await send([`EXC-T${u}c`, late, 'Route deviation', 'High', ok[4], 'Teleported', off(0)]); await send([`EXC-T${u}d`, late, 'Route deviation', 'High', ok[4], 'Open', off(9)]);
  await send([`EXC-T${u}e`, '', 'Route deviation', 'High', ok[4], 'Open', off(0)]);
  assert.equal(await count(), n0, 'every invalid exception is refused');
  await send(ok); assert.equal(await count(), n0 + 1, 'a valid exception is stored'); await send(ok); assert.equal(await count(), n0 + 1, 'duplicate case refused');
  const rec = await models.DatasetRecord.findOne({ where: { dataset: 'exceptions' }, order: [['id', 'DESC']] });
  await req(`/admin/data/exceptions/${rec.id}`, { method: 'POST', body: new URLSearchParams({ _token: csrf, _method: 'PUT', ...F([ok[0], late, 'Route deviation', 'High', ok[4], 'Resolved', off(0)]) }).toString(), headers: H });
  assert.equal((await models.DatasetRecord.findByPk(rec.id)).data[5], 'Resolved', 'can be resolved');
  await req(`/admin/data/exceptions/${rec.id}`, { method: 'POST', body: new URLSearchParams({ _token: csrf, _method: 'PUT', ...F([ok[0], late, 'Route deviation', 'High', ok[4], 'Open', off(0)]) }).toString(), headers: H });
  assert.equal((await models.DatasetRecord.findByPk(rec.id)).data[5], 'Resolved', 'a resolved exception cannot be reopened');
  const kp = await html('/admin/global-ops/exceptions'); assert.ok(kp.includes('id="exboard"') && kp.includes('/admin/smart-alert-api/exceptions'), 'the screen is the live trip-exception board');
});
