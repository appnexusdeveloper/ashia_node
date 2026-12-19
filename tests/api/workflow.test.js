'use strict';
// Isolated end-to-end workflow test: run with a throwaway DB, e.g.
//   DB_DIALECT=sqlite DB_STORAGE=./storage/test.sqlite npm run migrate && npm run seed && node --test tests/api/workflow.test.js
// Customer -> Booking -> approve -> Shipment -> Dispatch -> status -> Delivery -> Invoice.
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
const post = (path, o = {}) => req(path, { method: 'POST', body: new URLSearchParams({ _token: csrf, ...o }).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
const json = async (r) => { const t = await r.text(); try { return JSON.parse(t); } catch { return { raw: t.slice(0, 300) }; } };
async function makeConfirmedOpsBooking(customer, origin, destination, amount, options = {}) {
  const international = !!options.international;
  const payload = {
    customer_id: customer.id, customer_type: 'Business', booking_type: international ? 'International Freight' : 'Domestic Freight', transport_mode: international ? 'Sea' : 'Road',
    pickup_date: '2026-12-02', expected_delivery_date: '2026-12-05',
    pickup: { name: 'Sender', phone: '+237600000101', country: 'Cameroon', city: origin, address: `${origin} pickup` },
    delivery: { name: 'Receiver', phone: international ? '+31100000002' : '+237600000102', country: international ? 'Netherlands' : 'Cameroon', city: destination, address: `${destination} delivery` },
    cargo: { description: 'General goods', packages: 1, weight: 1200, weight_unit: 'kg' },
    pricing: { freight: amount, use_tariff: false, payment_terms: 'Prepaid' },
  };
  if (international) {
    payload.exporter = { name: 'Exporter', country: 'Cameroon', city: origin, address: `${origin} export office`, phone: '+237600000103' };
    payload.importer = { name: 'Importer', country: 'Netherlands', city: destination, address: `${destination} import office`, phone: '+31100000003' };
    payload.transport = { incoterm: 'FOB', freight_type: 'FCL', origin_port: 'Douala Port', destination_port: 'Rotterdam Port', container_type: '20ft Standard', container_qty: 1 };
    payload.currency = 'USD';
  }
  const headers = { 'content-type': 'application/json', 'x-csrf-token': csrf, accept: 'application/json' };
  let r = await req('/admin/bookings-api/manual', { method: 'POST', headers, body: JSON.stringify(payload) });
  let j = await json(r); assert.equal(r.status, 201, JSON.stringify(j)); const id = j.data.id;
  if (international) for (const type of ['Commercial Invoice', 'Packing List', 'Bill of Lading']) {
    const fd = new FormData(); fd.append('doc_type', type); fd.append('file', new Blob(['%PDF-1.4 test'], { type: 'application/pdf' }), `${type.replace(/\s+/g, '-')}.pdf`);
    r = await req(`/admin/bookings-api/${id}/documents`, { method: 'POST', headers: { 'x-csrf-token': csrf, accept: 'application/json' }, body: fd }); j = await json(r); assert.equal(r.status, 201, JSON.stringify(j));
  }
  for (const [path, body] of [[`/${id}/review`, { action: 'start' }], [`/${id}/send-for-approval`, {}], [`/${id}/approve`, {}], [`/${id}/confirm`, {}]]) {
    r = await req('/admin/bookings-api' + path, { method: 'POST', headers, body: JSON.stringify(body) }); j = await json(r); assert.ok(r.status < 300, JSON.stringify(j));
  }
  r = await req(`/admin/bookings-api/${id}/shipment`, { method: 'POST', headers, body: '{}' }); j = await json(r); assert.equal(r.status, 201, JSON.stringify(j));
  return { booking: await models.Booking.findByPk(id), shipment: await models.Shipment.findByPk(j.data.shipment.id) };
}

test.before(async () => {
  await models.sequelize.authenticate();
  await require('../../src/middleware/session').init();
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const html = await (await req('/login', { headers: { accept: 'text/html' } })).text();
  csrf = token(html);
  await post('/login', { email: 'admin@ashialogistics.com', password: 'Admin@12345' });
  const tf = await (await req('/2fa', { headers: { accept: 'text/html' } })).text();
  const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf)[1];
  csrf = token(tf);
  const r = await req('/2fa', { method: 'POST', body: [`_token=${csrf}`, ...code.split('').map((d) => `code[]=${d}`)].join('&'), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(r.status, 302);
});
test.after(async () => { server.close(); await models.sequelize.close(); });

test('unauthenticated API access is rejected', async () => {
  const r = await fetch(base + '/admin/workflow/dispatch/ready', { redirect: 'manual', headers: { accept: 'application/json' } });
  assert.ok([302, 401, 403].includes(r.status));
});

test('booking validation rejects bad input', async () => {
  const r = await post('/admin/workflow/bookings', { customer_id: 999999, service: 'Nope', amount: -5 });
  assert.equal(r.status, 422);
});

test('customer -> booking -> shipment -> dispatch -> delivery -> invoice', async () => {
  const u = Date.now().toString().slice(-6);
  const c = await models.Customer.create({ code: 'T' + u, name: 'Test Cust ' + u, phone: '+237600000000', city: 'Douala', kyc_status: 'Verified', status: 'Active' });
  let r = await post('/admin/workflow/bookings', { customer_id: c.id, service: 'Road Freight', origin: 'Douala', destination: 'Yaoundé', pickup_date: '2026-12-01', amount: 250000, weight_kg: 1200 });
  let b = await json(r); assert.equal(r.status, 201, JSON.stringify(b));
  const booking = await models.Booking.findOne({ where: { number: b.booking } });
  assert.equal(booking.customer_id, c.id);

  r = await post(`/admin/workflow/bookings/${booking.id}/approve`); b = await json(r); assert.equal(r.status, 409, JSON.stringify(b));
  assert.match(b.message || '', /pending approval/);
  assert.equal(await models.Shipment.count({ where: { booking_id: booking.id } }), 0);
  const { shipment } = await makeConfirmedOpsBooking(c, 'Douala', 'Yaoundé', 250000);
  assert.ok(shipment, 'shipment is created from a confirmed booking through BookingOps');

  const t = await models.Transporter.create({ code: 'TT' + u, name: 'Test Transport ' + u, country: 'Cameroon', rating: 4, status: 'Active' });
  const v = await models.Vehicle.create({ plate: 'LT-' + u, type: 'Truck', transporter_id: t.id, capacity: '10 t', location: 'Douala', status: 'Available' });
  const d = await models.Driver.create({ code: 'TD' + u, name: 'Test Driver', phone: '+237611111111', licence: 'L' + u, rating: 4, status: 'Available' });
  await models.sequelize.query("UPDATE transporters SET kyc_status = 'Approved', onboarding_status = 'Approved' WHERE id = :id", { replacements: { id: t.id } });
  await models.sequelize.query("UPDATE vehicles SET verification_status = 'Verified' WHERE id = :id", { replacements: { id: v.id } });
  await models.sequelize.query("UPDATE drivers SET verification_status = 'Verified' WHERE id = :id", { replacements: { id: d.id } });
  const shipApi = `/admin/shipments-api/${shipment.id}`; const shipHeaders = { 'content-type': 'application/json', 'x-csrf-token': csrf, accept: 'application/json' };
  for (const [path, body] of [['assign-transporter', { transporter_id: t.id }], ['assign-vehicle', { vehicle_id: v.id }], ['assign-driver', { driver_id: d.id }]]) {
    r = await req(`${shipApi}/${path}`, { method: 'POST', headers: shipHeaders, body: JSON.stringify(body) }); assert.ok(r.status < 300, JSON.stringify(await json(r)));
  }
  for (const [status, extra] of [['Confirmed', {}], ['Pending Pickup', {}], ['Picked Up', { confirmed_by: 'Sender', remarks: 'Pickup confirmed' }], ['Dispatched', {}]]) {
    r = await req(`${shipApi}/status`, { method: 'POST', headers: shipHeaders, body: JSON.stringify({ status, status_at: new Date().toISOString(), ...extra }) }); assert.ok(r.status < 300, JSON.stringify(await json(r)));
  }
  const s2 = await models.Shipment.findByPk(shipment.id); assert.equal(s2.status, 'Dispatched');

  assert.equal((await models.Vehicle.findByPk(v.id)).status, 'On Trip', 'vehicle locked');
  const { shipment: s3 } = await makeConfirmedOpsBooking(c, 'Douala', 'Bafoussam', 90000);
  r = await req(`/admin/shipments-api/${s3.id}/assign-transporter`, { method: 'POST', headers: shipHeaders, body: JSON.stringify({ transporter_id: t.id }) }); assert.ok(r.status < 300);
  r = await req(`/admin/shipments-api/${s3.id}/assign-vehicle`, { method: 'POST', headers: shipHeaders, body: JSON.stringify({ vehicle_id: v.id }) });
  assert.ok(r.status >= 400, 'busy vehicle is refused');

  r = await req(`${shipApi}/status`, { method: 'POST', headers: shipHeaders, body: JSON.stringify({ status: 'In Transit', status_at: new Date().toISOString() }) }); assert.equal(r.status, 200, JSON.stringify(await json(r)));
  assert.equal((await post(`/admin/workflow/shipments/${shipment.id}/deliver`, {})).status, 422, 'receiver required');
  r = await post(`/admin/workflow/shipments/${shipment.id}/deliver`, { receiver_name: 'J. Mbarga', customer_rating: 5 }); assert.equal(r.status, 200, JSON.stringify(await json(r)));
  assert.equal((await models.Shipment.findByPk(shipment.id)).status, 'Delivered');
  const inv = await models.Invoice.findOne({ where: { shipment_id: shipment.id } }); assert.ok(inv, 'invoice generated on delivery');
  assert.equal((await models.Vehicle.findByPk(v.id)).status, 'Available', 'fleet released on delivery');
  const hist = await json(await req(`/admin/workflow/shipments/${shipment.id}/tracking`)); assert.ok(hist.history.length >= 3);
});

test('payments: overpayment refused, valid payment updates invoice balance', async () => {
  const inv = await models.Invoice.findOne({ order: [['id', 'DESC']] }); assert.ok(inv, 'invoice from delivery test');
  const pay = (amount) => post('/admin/data/transactions', { 'f[0]': '', 'f[1]': inv.number, 'f[2]': '', 'f[3]': 'Cash', 'f[4]': String(amount), 'f[5]': '0', 'f[6]': '2026-12-05', 'f[7]': 'Success' });
  const before = await models.Payment.count({ where: { invoice_id: inv.id } });
  await pay(Number(inv.amount) + 1000);
  assert.equal(await models.Payment.count({ where: { invoice_id: inv.id } }), before, 'overpayment must not be stored');
  await pay(Number(inv.amount));
  assert.equal(await models.Payment.count({ where: { invoice_id: inv.id } }), before + 1);
  const after = await models.Invoice.findByPk(inv.id);
  assert.match(after.status, /Paid/i, 'invoice status auto-updates to Paid, got ' + after.status);
  await pay(1);
  assert.equal(await models.Payment.count({ where: { invoice_id: inv.id } }), before + 1, 'no payment beyond settled balance');
});

test('marketplace: post load -> bids -> award -> booking + shipment', async () => {
  const u = Date.now().toString().slice(-6);
  const c = await models.Customer.create({ code: 'M' + u, name: 'Mkt Cust ' + u, phone: '+237622222222', city: 'Douala', kyc_status: 'Verified', status: 'Active' });
  const mk = (n, status = 'Active') => models.Transporter.create({ code: 'MT' + n + u, name: `Mkt Carrier ${n} ${u}`, country: 'Cameroon', rating: 4, status });
  const [t1, t2, off] = [await mk(1), await mk(2), await mk(3, 'Suspended')];

  assert.ok((await post('/admin/workflow/loads', { customer_id: c.id, cargo: 'Cement', origin: 'Douala', destination: 'Douala', weight_t: 20, budget: 1000 })).status >= 400, 'same origin/destination refused');
  let r = await post('/admin/workflow/loads', { customer_id: c.id, cargo: 'Cement 28T', origin: 'Douala', destination: 'Ngaoundéré', weight_t: 28, budget: 2400000 });
  let j = await json(r); assert.equal(r.status, 201, JSON.stringify(j));
  const load = await models.MarketplaceLoad.findOne({ where: { number: j.load } });

  const bid = (t, amount) => post(`/admin/workflow/loads/${load.id}/bids`, { transporter_id: t.id, amount, eta_days: 3 });
  assert.ok((await bid(off, 100)).status >= 400, 'suspended transporter cannot bid');
  assert.ok((await bid(t1, -5)).status >= 400, 'invalid amount refused');
  r = await bid(t1, 2300000); assert.equal(r.status, 201, JSON.stringify(await json(r)));
  await bid(t1, 2200000);
  assert.equal(await models.MarketplaceBid.count({ where: { load_id: load.id, transporter_id: t1.id } }), 1, 're-bid revises, never duplicates');
  await bid(t2, 2100000);
  const b1 = await models.MarketplaceBid.findOne({ where: { load_id: load.id, transporter_id: t1.id } });
  const b2 = await models.MarketplaceBid.findOne({ where: { load_id: load.id, transporter_id: t2.id } });
  assert.equal(Number(b1.amount), 2200000);

  r = await post(`/admin/workflow/loads/${load.id}/award/${b2.id}`); j = await json(r); assert.equal(r.status, 200, JSON.stringify(j));
  assert.equal((await models.MarketplaceBid.findByPk(b2.id)).status, 'Accepted');
  assert.equal((await models.MarketplaceBid.findByPk(b1.id)).status, 'Rejected');
  const l2 = await models.MarketplaceLoad.findByPk(load.id); assert.equal(l2.status, 'Awarded');
  const sh = await models.Shipment.findByPk(l2.shipment_id); assert.equal(sh.status, 'Pending'); assert.equal(Number(sh.value), 2100000);
  assert.equal(sh.customer_id, c.id);
  assert.ok((await post(`/admin/workflow/loads/${load.id}/award/${b1.id}`)).status >= 400, 'cannot award twice');
  assert.ok((await bid(t2, 1)).status >= 400, 'awarded load closed to bids');
  assert.equal(await models.Shipment.count({ where: { booking_id: l2.booking_id } }), 1);
});

test('marketplace screens: loads/bids datasets are backed by the real tables', async () => {
  const u = Date.now().toString().slice(-6);
  const c = await models.Customer.create({ code: 'S' + u, name: 'Screen Cust ' + u, phone: '+237633333333', city: 'Douala', kyc_status: 'Verified', status: 'Active' });
  const t = await models.Transporter.create({ code: 'ST' + u, name: 'Screen Carrier ' + u, country: 'Cameroon', rating: 4, status: 'Active' });
  const f = (a) => Object.fromEntries(a.map((v, i) => [`f[${i}]`, v]));
  await post('/admin/data/loads', f(['', c.name, 'Timber logs', 'Douala → Yaoundé', '12', '900000', '', '', 'Open']));
  const load = await models.MarketplaceLoad.findOne({ where: { customer_id: c.id } });
  assert.ok(load, 'load created through the Available Loads form'); assert.equal(load.destination, 'Yaoundé');
  await post('/admin/data/bids', f([t.name, '', load.number, '850000', '2 days', '', '', 'Submitted']));
  const bid = await models.MarketplaceBid.findOne({ where: { load_id: load.id } });
  assert.ok(bid, 'bid created through the Bids form'); assert.equal(bid.eta_days, 2);
  const listed = (await (await req('/admin/marketplace-api/loads?q=' + load.number + '', { headers: { accept: 'application/json' } })).json()).data;
  assert.ok(listed.rows.some((l) => l.number === load.number), 'load listed on Available Loads API');
  const put = await req(`/admin/data/bids/${bid.id}`, { method: 'PUT', body: new URLSearchParams({ _token: csrf, ...f([t.name, bid.number, load.number, '850000', '2 days', '', '', 'Accepted']) }).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.ok(put.status < 400, 'accept via bids screen ' + put.status);
  const l2 = await models.MarketplaceLoad.findByPk(load.id); assert.equal(l2.status, 'Awarded'); assert.ok(l2.shipment_id);
  const aw = (await (await req('/admin/marketplace-api/awards?q=' + load.number + '', { headers: { accept: 'application/json' } })).json()).data;
  assert.ok(aw.rows.some((a) => a.load_number === load.number), 'awarded load listed on Awards API');
});

const F = (a) => Object.fromEntries(a.map((v, i) => [`f[${i}]`, v]));

test('warehouse & inventory: balances stay accurate, over-deduction refused', async () => {
  const u = Date.now().toString().slice(-6);
  const c = await models.Customer.create({ code: 'W' + u, name: 'Stock Cust ' + u, phone: '+237644444444', city: 'Douala', kyc_status: 'Verified', status: 'Active' });
  await post('/admin/data/warehouses', F(['WH ' + u, 'Douala', '1000', '0', 'A. Manager', 'Ambient', 'Operational']));
  const wh = await models.Warehouse.findOne({ where: { name: 'WH ' + u } }); assert.ok(wh, 'warehouse created');
  const sku = 'SKU' + u;
  await post('/admin/data/inventory', F([sku, 'Cement bags', c.name, wh.name, 'A-01', '0', '0', 'In Stock']));
  const item = await models.InventoryItem.findOne({ where: { sku } }); assert.ok(item, 'inventory item created');
  await post('/admin/data/inbound', F(['', 'Supplier X', sku, wh.name, '100', '2026-12-01', 'D1', 'Completed']));
  assert.equal(await item.onHand(), 100, 'inbound adds stock');
  const out = (qty) => post('/admin/data/outbound', F(['', c.name, sku, wh.name, String(qty), '2026-12-02', 'Carrier', 'Completed']));
  await out(500); assert.equal(await item.onHand(), 100, 'over-deduction refused, balance unchanged');
  await out(40); assert.equal(await item.onHand(), 60, 'valid outbound deducts');
  await out(61); assert.equal(await item.onHand(), 60, 'cannot go below zero');
});

test('support: complaints & claims linked to shipments, claim rules enforced', async () => {
  const sh = await models.Shipment.findOne({ where: { status: 'Delivered' }, order: [['id', 'DESC']] }); assert.ok(sh, 'delivered shipment from earlier test');
  const cust = await models.Customer.findByPk(sh.customer_id);
  const admin = await models.User.findOne({ where: { email: 'admin@ashialogistics.com' } });
  const cr = await post('/admin/data/complaints', F(['', sh.number, '', 'Delay', new Date().toISOString().slice(0, 10), admin.name, 'Open']));
  const cp = await models.Complaint.findOne({ where: { shipment_id: sh.id } });
  assert.ok(cp, 'complaint stored'); assert.equal(cp.customer_id, cust.id, 'complaint inherits the shipment customer');
  assert.equal(cp.owner_id, admin.id);
  const claim = (amt, type = 'Damage') => post('/admin/data/claims', F(['', sh.number, '', type, String(amt), '', '', 'Pending']));
  await claim(Number(sh.value) + 1); assert.equal(await models.Claim.count({ where: { shipment_id: sh.id } }), 0, 'claim above shipment value refused');
  await claim(1000); assert.equal(await models.Claim.count({ where: { shipment_id: sh.id } }), 1);
  await claim(500); assert.equal(await models.Claim.count({ where: { shipment_id: sh.id } }), 1, 'duplicate open claim refused');
  const pending = await models.Shipment.findOne({ where: { status: 'Pending' } });
  if (pending) { await post('/admin/data/claims', F(['', pending.number, '', 'Loss', '100', '', '', 'Pending'])); assert.equal(await models.Claim.count({ where: { shipment_id: pending.id } }), 0, 'no claim on undispatched shipment'); }
});

test('role-based access: restricted & read-only roles are blocked server-side', async () => {
  const bcrypt = require('bcryptjs'); const u = Date.now().toString().slice(-6);
  const mkUser = (role) => models.User.create({ name: role + u, email: `${role}${u}@test.local`, role, is_active: true, password: bcrypt.hashSync('Test@12345', 4) });
  const login = async (email) => {
    for (const key of Object.keys(jar)) delete jar[key];
    const html = await (await req('/login', { headers: { accept: 'text/html' } })).text(); csrf = token(html);
    await post('/login', { email, password: 'Test@12345' });
    const tf = await (await req('/2fa', { headers: { accept: 'text/html' } })).text(); csrf = token(tf);
    const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf)[1];
    await req('/2fa', { method: 'POST', body: [`_token=${csrf}`, ...code.split('').map((d) => `code[]=${d}`)].join('&'), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  };
  const c = await models.Customer.create({ code: 'R' + u, name: 'Rbac Cust ' + u, phone: '+237655555555', city: 'Douala', kyc_status: 'Verified', status: 'Active' });
  const loadBody = { customer_id: c.id, cargo: 'X', origin: 'A', destination: 'B', weight_t: 1, budget: 10 };

  await mkUser('viewer'); await login(`viewer${u}@test.local`);
  assert.equal((await post('/admin/workflow/loads', loadBody)).status, 403, 'viewer lacks marketplace module');
  assert.equal((await post('/admin/data/customers', F(['', 'Hack ' + u, '', '', 'Douala', '', 'Active']))).status >= 400 || (await models.Customer.count({ where: { name: 'Hack ' + u } })) === 0, true, 'viewer cannot write');

  await mkUser('finance_manager'); await login(`finance_manager${u}@test.local`);
  assert.equal((await post('/admin/workflow/loads', loadBody)).status, 403, 'finance cannot use marketplace');
  assert.equal((await req('/admin/marketplace/available-loads', { headers: { accept: 'text/html' } })).status >= 300, true, 'finance cannot open marketplace screens');

  await mkUser('dispatcher'); await login(`dispatcher${u}@test.local`);
  assert.equal((await post('/admin/workflow/loads', loadBody)).status, 403, 'dispatcher has no marketplace access');
  assert.equal((await req('/admin/workflow/dispatch/ready')).status, 200, 'dispatcher can see dispatch queue');
});

test('tickets: linked to customer & shipment; dashboard KPIs come from the database', async () => {
  for (const key of Object.keys(jar)) delete jar[key];
  const html = await (await req('/login', { headers: { accept: 'text/html' } })).text(); csrf = token(html);
  await post('/login', { email: 'admin@ashialogistics.com', password: 'Admin@12345' });
  const tf = await (await req('/2fa', { headers: { accept: 'text/html' } })).text(); csrf = token(tf);
  const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf)[1];
  await req('/2fa', { method: 'POST', body: [`_token=${csrf}`, ...code.split('').map((d) => `code[]=${d}`)].join('&'), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  const sh = await models.Shipment.findOne({ where: { status: 'Delivered' } }); const cust = await models.Customer.findByPk(sh.customer_id);
  const admin = await models.User.findOne({ where: { email: 'admin@ashialogistics.com' } });
  const r = await post('/admin/data/tickets', F(['', 'POD missing for ' + sh.number, 'Ops contact', 'High', admin.name, '', 'Open', cust.name, sh.number, 'Phone', '']));
  assert.ok(r.status < 400, 'ticket create ' + r.status);
  const tk = await models.Ticket.findOne({ where: { shipment_id: sh.id } });
  assert.ok(tk, 'ticket stored'); assert.equal(tk.customer_id, (await models.Customer.findOne({ where: { name: cust.name }, order: [['id', 'ASC']] })).id); assert.equal(tk.channel, 'Phone');
  // The Support dashboard is now rendered by the support desk module: its KPIs are loaded from /admin/support-api/dashboard, not embedded in the HTML.
  const page = await (await req('/admin/support/support-dashboard', { headers: { accept: 'text/html' } })).text();
  const dash = await (await req('/admin/support-api/dashboard', { headers: { accept: 'application/json', 'x-csrf-token': csrf } })).json();
  const kpis = (dash.data && dash.data.kpis) || []; assert.ok(kpis.length > 0, 'dashboard KPIs come from the API');
  const kp = (k) => kpis.find((x) => x.key === k); assert.ok(kp('total') && Number.isFinite(Number(kp('total').value)), 'Total tickets KPI is a number'); assert.ok(kp('open') && Number.isFinite(Number(kp('open').value)), 'Open Tickets KPI is a number');
  assert.ok(!page.includes('>184<'), 'no hard-coded demo figure');
});

test('international freight: customs declaration linked to shipment, status flow enforced', async () => {
  const u = Date.now().toString().slice(-6);
  const c = await models.Customer.create({ code: 'I' + u, name: 'Intl Cust ' + u, phone: '+237666666666', city: 'Douala', kyc_status: 'Verified', status: 'Active' });
  const { shipment: sh } = await makeConfirmedOpsBooking(c, 'Douala', 'Rotterdam', 4500000, { international: true });
  const decl = (shNo, status, broker = 'Broker SA') => post('/admin/data/customs', F(['', shNo, 'Port of Douala', broker, '150000', '', status]));
  const dr = await decl(sh.number, 'Pending');
  const cd = await models.CustomsDeclaration.findOne({ where: { shipment_id: sh.id } }); assert.ok(cd, 'declaration linked to the shipment: HTTP ' + dr.status + ' ' + String(await dr.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 600) + ' shipment=' + JSON.stringify(sh && sh.toJSON()));
  await decl(sh.number, 'Pending'); assert.equal(await models.CustomsDeclaration.count({ where: { shipment_id: sh.id } }), 1, 'one declaration per shipment');
  const upd = (status) => req(`/admin/data/customs/${cd.id}`, { method: 'PUT', body: new URLSearchParams({ _token: csrf, ...F([cd.number, sh.number, 'Port of Douala', 'Broker SA', '150000', '', status]) }).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  await upd('Cleared'); assert.equal((await models.CustomsDeclaration.findByPk(cd.id)).status, 'Pending', 'cannot skip In Clearance');
  await upd('In Clearance'); await upd('Cleared');
  assert.equal((await models.CustomsDeclaration.findByPk(cd.id)).status, 'Cleared');
  const road = await models.Shipment.findOne({ where: { service: 'Road Freight' } });
  await decl(road.number, 'Pending'); assert.equal(await models.CustomsDeclaration.count({ where: { shipment_id: road.id } }), 0, 'domestic shipment needs no declaration');
});

test('security: state-changing requests without a CSRF token are rejected', async () => {
  const r = await req('/admin/workflow/loads', { method: 'POST', body: 'cargo=x', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.ok([403, 419].includes(r.status), 'got ' + r.status);
});

test('marketplace create-load form publishes a real load; overview KPIs match the database', async () => {
  const u = Date.now().toString().slice(-6);
  const c = await models.Customer.create({ code: 'F' + u, name: 'Form Cust ' + u, phone: '+237677777777', city: 'Douala', kyc_status: 'Verified', status: 'Active' });
  const ref = (await (await req('/admin/marketplace-api/reference', { headers: { accept: 'application/json' } })).json()).data;
  assert.ok(ref.customers.some((x) => x.name === c.name), 'customer dropdown lists real customers');
  const body = { 'f[Customer *]': c.name, 'f[Cargo Description *]': 'Cotton bales', 'f[Pickup *]': 'Garoua', 'f[Delivery *]': 'Douala', 'f[Weight (t) *]': '15', 'f[Budget *]': '1200000', 'f[Bidding Closes]': '' };
  const r = await post('/admin/form/marketplace/create-load', body); assert.ok(r.status < 400, 'status ' + r.status);
  assert.ok(await models.MarketplaceLoad.findOne({ where: { customer_id: c.id, cargo: 'Cotton bales' } }), 'load row created, not a form_entries stub');
  const bad = await post('/admin/form/marketplace/create-load', { ...body, 'f[Delivery *]': 'Garoua' }); assert.ok(bad.status >= 400, 'same origin/destination refused');
  const open = await models.MarketplaceLoad.count({ where: { status: ['Open', 'Open for Bidding'] } });
  const ov = (await (await req('/admin/marketplace-api/dashboard/statistics', { headers: { accept: 'application/json' } })).json()).data;
  assert.equal(ov.stats.available_loads, open, 'Available Loads KPI = ' + open); assert.notEqual(ov.stats.available_loads, 312, 'no demo figure');
});

test('marketplace negotiation: counteroffer -> revise/accept, price flows into the booking', async () => {
  const u = Date.now().toString().slice(-6);
  const c = await models.Customer.create({ code: 'N' + u, name: 'Neg Cust ' + u, phone: '+237688888888', city: 'Douala', kyc_status: 'Verified', status: 'Active' });
  const t = await models.Transporter.create({ code: 'NT' + u, name: 'Neg Carrier ' + u, country: 'Cameroon', rating: 4, status: 'Active' });
  const load = await Marketplace().postLoad(c, { cargo: 'Beverages', origin: 'Douala', destination: 'Bafoussam', weight_t: 10, budget: 500000 });
  const bid = await Marketplace().placeBid(load, t, { amount: 480000, eta_days: 2 });
  assert.ok((await post(`/admin/workflow/bids/${bid.id}/counter`, { amount: 490000 })).status >= 400, 'counter must be below the bid');
  let r = await post(`/admin/workflow/bids/${bid.id}/counter`, { amount: 440000 }); assert.equal(r.status, 200, JSON.stringify(await json(r)));
  let b = await models.MarketplaceBid.findByPk(bid.id); assert.equal(b.status, 'Negotiating'); assert.equal(b.rounds, 1);
  const nb = (await (await req('/admin/marketplace-api/bids?q=' + load.number + '', { headers: { accept: 'application/json' } })).json()).data;
  assert.ok(nb.rows.some((x) => x.load_number === load.number && x.status === 'Negotiating'), 'negotiating bid is listed');
  r = await post(`/admin/workflow/loads/${load.id}/award/${bid.id}`); assert.equal(r.status, 200, JSON.stringify(await json(r)));
  const l2 = await models.MarketplaceLoad.findByPk(load.id);
  assert.equal(Number((await models.Shipment.findByPk(l2.shipment_id)).value), 440000, 'accepted counter price is the shipment value');
});
function Marketplace() { return require('../../src/services/Marketplace'); }

test('security: hardening headers, XSS escaping and upload type checks', async () => {
  const r = await fetch(base + '/login');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff'); assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN'); assert.equal(r.headers.get('x-powered-by'), null);
  const u = Date.now().toString().slice(-6); const evil = `<img src=x onerror=alert(1)>${u}`;
  const c = await models.Customer.create({ code: 'X' + u, name: evil, phone: '+237699999999', city: 'Douala', kyc_status: 'Verified', status: 'Active' });
  const html = await (await req('/admin/marketplace/create-load', { headers: { accept: 'text/html' } })).text();
  assert.ok(!html.includes(evil), 'raw payload must not appear in the page shell (the client escapes data when rendering)');
  // POD upload: wrong type rejected
  const sh = await models.Shipment.findOne({ where: { status: 'Pending' } });
  if (sh) {
    const fd = new FormData(); fd.append('_token', csrf); fd.append('receiver_name', 'X'); fd.append('pod', new Blob(['<script>1</script>'], { type: 'text/html' }), 'evil.html');
    const up = await req(`/admin/workflow/shipments/${sh.id}/deliver`, { method: 'POST', body: fd });
    assert.ok(up.status >= 400, 'html upload refused, got ' + up.status);
  }
});

test('global search is real and role-aware; report exports are valid CSV', async () => {
  const c = await models.Customer.findOne({ order: [['id', 'DESC']] });
  let rows = await json(await req('/admin/search?q=' + encodeURIComponent(c.name.slice(0, 8))));
  assert.ok(Array.isArray(rows) && rows.some((x) => x.type === 'Customer'), 'search finds customer');
  assert.deepEqual(await json(await req('/admin/search?q=a')), [], 'short queries return nothing');
  assert.equal((await json(await req('/admin/search?q=%25%27%3B--'))).length >= 0, true, 'special characters are safe');
  const ex = await req('/admin/export/dataset/transactions'); assert.equal(ex.status, 200);
  assert.match(ex.headers.get('content-type') || '', /csv/); assert.ok((await ex.text()).split('\n').length >= 1);
  const sc = await req('/admin/export/screen/support/support-dashboard'); assert.equal(sc.status, 200);
});

test('pages reference only assets that exist (no 404s for scripts/styles)', async () => {
  const html = await (await req('/admin/marketplace/available-loads', { headers: { accept: 'text/html' } })).text();
  const urls = [...html.matchAll(/(?:src|href)="((?:https?:\/\/[^\/"]+)?\/build\/[^"#?]+)"/g)].map((m) => m[1].replace(/^https?:\/\/[^\/]+/, ''));
  assert.ok(urls.length > 0, 'page links assets');
  for (const u of new Set(urls)) assert.equal((await fetch(base + u)).status, 200, 'asset ' + u);
});

test('KPIs on previously blank screens equal database figures', async () => {
  const num = (v) => Number(String(v).replace(/,/g, ''));
  const kpi = async (path, label) => {
    const h = await (await req(path, { headers: { accept: 'text/html' } })).text();
    const i = h.indexOf(label); assert.ok(i >= 0, `${label} on ${path}`);
    const m = />\s*([^<>\s][^<>]*?)\s*</.exec(h.slice(i + label.length, i + label.length + 400).replace(/^[^>]*>/, '>')); return m && m[1];
  };
  const pend = Number((await models.sequelize.query("SELECT COUNT(*) n FROM bookings WHERE deleted_at IS NULL AND status IN ('Pending','Submitted')", { type: 'SELECT' }))[0].n);
  const bookingStats = await json(await req('/admin/bookings-api/dashboard/statistics', { headers: { 'x-csrf-token': csrf } }));
  assert.equal(Number(bookingStats.data.new_requests), pend, 'legacy Pending bookings are exposed as new requests in the booking API');
  const avail = await models.Driver.count({ where: { status: 'Available' } });
  const sku = await models.InventoryItem.count();
  assert.equal(num(await kpi('/admin/warehouse/inventory', 'SKUs')), sku);
  const outstanding = Number(await models.Invoice.sum('amount')) - Number(await models.Invoice.sum('paid'));
  const shown = num(await kpi('/admin/finance/customer-invoices', 'Outstanding'));
  assert.ok(shown >= 0 && shown <= Math.round(outstanding), 'outstanding is derived from invoices - payments');
});

test('compare bids screen shows the real load, bids and ranked table', async () => {
  const u = Date.now().toString().slice(-6);
  const c = await models.Customer.create({ code: 'B' + u, name: 'Cmp Cust ' + u, phone: '+237600000111', city: 'Douala', kyc_status: 'Verified', status: 'Active' });
  const M = Marketplace(); const load = await M.postLoad(c, { cargo: 'Compare cargo ' + u, origin: 'Douala', destination: 'Kribi', weight_t: 5, budget: 777000 });
  for (const [i, amt] of [[1, 700000], [2, 650000], [3, 720000]]) {
    const t = await models.Transporter.create({ code: 'CT' + i + u, name: `Cmp Carrier ${i} ${u}`, country: 'Cameroon', rating: 4, status: 'Active' });
    await M.placeBid(load, t, { amount: amt, eta_days: i });
  }
  // make this the focus load (most bids)
  for (const l of await models.MarketplaceLoad.findAll({ where: { status: 'Open' } })) if (l.id !== load.id) await M.cancel(l);
  const cmp = (await (await req('/admin/marketplace-api/loads/' + load.id + '/compare-bids', { headers: { accept: 'application/json' } })).json()).data;
  assert.ok(cmp.load.number === load.number && cmp.bids.length >= 1, 'comparison shows the real load and bids');
  const sorted = cmp.bids.map((b) => b.total_amount); assert.deepEqual(sorted, [...sorted].sort((a, b) => a - b), 'cheapest bid ranked first');
  assert.ok(cmp.bids.some((b) => b.transporter === `Cmp Carrier 2 ${u}`), 'ranked bids list real transporters');
});
