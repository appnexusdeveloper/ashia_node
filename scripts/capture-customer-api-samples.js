'use strict';
/** Calls every NEW customer-app endpoint against the real app (throwaway DB: run with DB_DIALECT=sqlite DB_STORAGE=...), records the real responses
 *  to the JSON file given as argv[2], and FAILS if any endpoint answers "Route not found." (i.e. is not registered). */
process.env.APP_ENV = process.env.APP_ENV || 'local';
const http = require('node:http');
const fs = require('node:fs');
const out = process.argv[2];
if (process.env.DB_DIALECT !== 'sqlite') throw new Error('Run against a throwaway SQLite DB (DB_DIALECT=sqlite).');
const app = require('../src/app');
const models = require('../src/models');
const Workflow = require('../src/services/Workflow');
const X = require('../src/services/OrderEngine');

const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');
const samples = []; const routeMissing = []; let base; let tok;
const sql = (q, r = {}) => models.sequelize.query(q, { replacements: r, type: 'SELECT' });
const run = (q, r = {}) => models.sequelize.query(q, { replacements: r });

async function hit(tag, method, route, path, o = {}) {
  const headers = { ...(o.headers || {}) }; const t = o.tok === null ? null : (o.tok || tok); if (t) headers.authorization = `Bearer ${t}`;
  let body; if (o.form) body = o.form; else if (o.body !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(o.body); }
  const res = await fetch(`${base}/api/v1${path}`, { method, headers, body });
  const ct = res.headers.get('content-type') || ''; let data;
  if (ct.includes('json')) data = await res.json(); else { const buf = Buffer.from(await res.arrayBuffer()); data = `(binary file stream: ${ct || 'unknown type'}, ${buf.length} bytes)`; }
  if (res.status === 404 && data && data.error && /route not found/i.test(data.error.message)) routeMissing.push(`${method} ${route}`);
  samples.push({ tag, method, route, status: res.status, label: o.label || null, body: data, auth: o.tok !== null });
  return { status: res.status, data };
}
const upload = (fields, name = 'document.pdf') => { const fd = new FormData(); for (const [k, v] of Object.entries(fields)) fd.append(k, v); fd.append('file', new Blob([PDF], { type: 'application/pdf' }), name); return fd; };

(async () => {
  await models.sequelize.authenticate(); const server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  const stamp = Date.now().toString().slice(-6);
  const reg = await fetch(`${base}/api/v1/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Doc Company', phone: `+23767${stamp}1`, email: `doc${stamp}@example.com`, password: 'Passw0rd!x', account_type: 'company' }) }).then((r) => r.json()); tok = reg.data.access_token;
  const other = await fetch(`${base}/api/v1/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Doc Other', phone: `+23767${stamp}2`, email: `docb${stamp}@example.com`, password: 'Passw0rd!x', account_type: 'individual' }) }).then((r) => r.json());
  const admin = await models.User.findOne({ where: { email: 'admin@ashialogistics.com' } });
  await fetch(`${base}/api/v1/customer/profile`, { headers: { authorization: `Bearer ${tok}` } }); const cust = (await sql('SELECT id FROM customers WHERE user_id=:u', { u: reg.data.user.id }))[0];

  // ── lookups (public)
  await hit('FREIGHT SERVICES', 'GET', '/freight/config', '/freight/config', { tok: null });
  await hit('FREIGHT SERVICES', 'GET', '/airports', '/airports', { tok: null });
  await hit('FREIGHT SERVICES', 'GET', '/seaports', '/seaports', { tok: null });
  await hit('FREIGHT SERVICES', 'GET', '/cargo-categories', '/cargo-categories', { tok: null });

  // ── freight bookings
  const dom = { scope: 'domestic', mode: 'air', trade_type: 'none', category: 'general', origin: 'Douala', destination: 'Yaoundé', origin_airport: 'DLA', destination_airport: 'NSI', pickup_date: day(3), weight_kg: 120, packages: 4, cargo_description: 'Spare parts', pickup_address: 'Akwa, Douala', delivery_address: 'Bastos, Yaoundé' };
  await hit('FREIGHT BOOKINGS', 'POST', '/customer/freight/bookings', '/customer/freight/bookings', { body: {}, label: 'Validation error (empty body)' });
  const b1 = await hit('FREIGHT BOOKINGS', 'POST', '/customer/freight/bookings', '/customer/freight/bookings', { body: dom, label: 'Domestic air freight booking' });
  await hit('FREIGHT BOOKINGS', 'POST', '/customer/freight/bookings', '/customer/freight/bookings', { body: dom, label: 'Duplicate submission' });
  const sea = await hit('FREIGHT BOOKINGS', 'POST', '/customer/freight/bookings', '/customer/freight/bookings', { body: { scope: 'international', mode: 'sea', trade_type: 'import', category: 'electronics', origin: 'Shanghai', destination: 'Douala', load_type: 'FCL', container_size: '40HC', volume_cbm: 60, port_of_loading: 'Shanghai', port_of_discharge: 'Douala', pickup_date: day(5), weight_kg: 18000, packages: 300, cargo_description: 'Laptops', supplier_name: 'Shanghai Tech Co', origin_country: 'China', destination_country: 'Cameroon', hs_code: '8471.30' }, label: 'International sea import booking' });
  const id1 = b1.data.data.id; const id2 = sea.data.data.id;
  await hit('FREIGHT BOOKINGS', 'GET', '/customer/freight/bookings', '/customer/freight/bookings?per_page=10&status=Pending');
  await hit('FREIGHT BOOKINGS', 'GET', '/customer/freight/bookings/:id', `/customer/freight/bookings/${id1}`);
  await hit('FREIGHT BOOKINGS', 'GET', '/customer/freight/bookings/:id', '/customer/freight/bookings/999999', { label: 'Booking not found' });
  await hit('FREIGHT BOOKINGS', 'PATCH', '/customer/freight/bookings/:id', `/customer/freight/bookings/${id1}`, { body: { weight_kg: 150, packages: 5 }, label: 'Update while Pending' });
  await hit('FREIGHT BOOKINGS', 'PUT', '/customer/freight/bookings/:id', `/customer/freight/bookings/${id1}`, { body: { cargo_description: 'Spare parts and tools' } });
  await hit('FREIGHT BOOKINGS', 'POST', '/customer/freight/bookings/:id/documents', `/customer/freight/bookings/${id2}/documents`, { form: upload({ doc_type: 'commercial_invoice' }, 'invoice.pdf'), label: 'Upload a booking document (multipart/form-data: doc_type, file)' });
  await hit('FREIGHT BOOKINGS', 'POST', '/customer/freight/bookings/:id/documents', `/customer/freight/bookings/${id2}/documents`, { form: upload({ doc_type: 'nope' }), label: 'Validation error (unknown doc_type)' });
  const docId = (await sql("SELECT id FROM freight_documents WHERE owner_type='booking' AND owner_id=:i", { i: id2 }))[0].id;
  await hit('FREIGHT BOOKINGS', 'GET', '/customer/freight/files/:id', `/customer/freight/files/${docId}`, { label: 'Download an uploaded document (owner only; needs the Bearer token)' });

  // staff approves + quotes (done in-process: the admin side is a separate portal)
  for (const id of [id1, id2]) await Workflow.approveBooking(await models.Booking.findByPk(id), admin);
  await run("INSERT INTO quotations (number, customer_id, service, route, amount, valid_until, status, booking_id, lines, currency, terms, created_at, updated_at) VALUES ('QT-9001',:c,'Sea Freight','Shanghai - Douala',610000,:v,'Approved',:b,:l,'XAF','Net 14',:t,:t)", { c: cust.id, v: day(15), b: id2, l: JSON.stringify({ freight: 500000, pickup: 0, packaging: 0, handling: 20000, customs: 50000, insurance: 10000, additional: 0, taxes: 30000 }), t: new Date() });
  await hit('FREIGHT BOOKINGS', 'GET', '/customer/freight/bookings/:id', `/customer/freight/bookings/${id2}`, { label: 'Approved booking with itemised quotation and required documents' });

  // ── customs
  await hit('CUSTOMS CLEARANCE', 'POST', '/customer/customs', '/customer/customs', { body: {}, label: 'Validation error (empty body)' });
  await hit('CUSTOMS CLEARANCE', 'POST', '/customer/customs', '/customer/customs', { body: { booking_id: id1 }, label: 'Domestic booking is not eligible' });
  const cu = await hit('CUSTOMS CLEARANCE', 'POST', '/customer/customs', '/customer/customs', { body: { booking_id: id2, hs_code: '8471.30' }, label: 'Request clearance for an approved international booking' });
  const cid = cu.data.data.id;
  await run("UPDATE customs_declarations SET status='Documents Pending', missing_docs='Import permit, Packing list', charges=85000, currency='XAF', updated_at=:t WHERE id=:i", { t: new Date(), i: cid });
  await hit('CUSTOMS CLEARANCE', 'GET', '/customer/customs', '/customer/customs?status=Documents Pending'.replace(' ', '%20'));
  await hit('CUSTOMS CLEARANCE', 'GET', '/customer/customs/:id', `/customer/customs/${cid}`, { label: 'Clearance status, charges and pending documents' });
  await hit('CUSTOMS CLEARANCE', 'GET', '/customer/customs/:id', '/customer/customs/999999', { label: 'Customs request not found' });
  await hit('CUSTOMS CLEARANCE', 'POST', '/customer/customs/:id/documents', `/customer/customs/${cid}/documents`, { form: upload({ doc_type: 'import_permit' }, 'permit.pdf'), label: 'Upload a customs document (multipart/form-data: doc_type, file)' });

  // ── delivery
  const ship = (await sql('SELECT id, number FROM shipments WHERE booking_id=:b', { b: id1 }))[0];
  await hit('DELIVERY MANAGEMENT', 'POST', '/customer/shipments/:id/pickup-schedule', `/customer/shipments/${ship.id}/pickup-schedule`, { body: {}, label: 'Validation error (empty body)' });
  await hit('DELIVERY MANAGEMENT', 'POST', '/customer/shipments/:id/pickup-schedule', `/customer/shipments/${ship.id}/pickup-schedule`, { body: { pickup_date: day(2), window: 'morning' } });
  await hit('DELIVERY MANAGEMENT', 'POST', '/customer/shipments/:id/delivery-schedule', `/customer/shipments/${ship.id}/delivery-schedule`, { body: {}, label: 'Validation error (empty body)' });
  await hit('DELIVERY MANAGEMENT', 'POST', '/customer/shipments/:id/delivery-schedule', `/customer/shipments/${ship.id}/delivery-schedule`, { body: { delivery_date: day(6), window: 'afternoon', delivery_address: 'Bastos, Yaoundé', instructions: 'Call on arrival' } });
  await hit('DELIVERY MANAGEMENT', 'GET', '/customer/deliveries', '/customer/deliveries?per_page=10');
  await hit('DELIVERY MANAGEMENT', 'GET', '/customer/deliveries/:id', `/customer/deliveries/${ship.id}`, { label: 'Delivery details, schedule and assigned transporter / vehicle / driver' });
  await hit('DELIVERY MANAGEMENT', 'GET', '/customer/deliveries/:id', '/customer/deliveries/999999', { label: 'Shipment not found' });

  // ── payments + dashboard
  await run("INSERT INTO invoices (number, customer_id, issued_on, due_on, amount, paid, created_at, updated_at) VALUES ('INV-9001',:c,:d,:du,250000,50000,:t,:t)", { c: cust.id, d: day(0), du: day(14), t: new Date() });
  await hit('PAYMENTS & DASHBOARD', 'GET', '/customer/payments/outstanding', '/customer/payments/outstanding');
  await hit('PAYMENTS & DASHBOARD', 'GET', '/customer/portal-dashboard', '/customer/portal-dashboard', { label: 'Cards, recent bookings/shipments, upcoming pickups, notifications, payments' });
  await hit('PAYMENTS & DASHBOARD', 'GET', '/customer/portal-dashboard', `/customer/portal-dashboard?from=${day(-30)}&to=${day(0)}`, { label: 'With date filter (from, to)' });

  // ── import / export orders
  await hit('IMPORT / EXPORT ORDERS', 'GET', '/trade/config', '/trade/config', { tok: null });
  await hit('IMPORT / EXPORT ORDERS', 'GET', '/trade/freight-options', '/trade/freight-options?category=vehicle&direction=import', { tok: null, label: 'Transport methods and required documents for a category' });
  const imp = { direction: 'import', category: 'electronics', transport_method: 'air', origin_country: 'China', destination_country: 'Cameroon', port_loading: 'PVG', port_discharge: 'DLA', counterparty: 'Shenzhen Tech Ltd', hs_code: '8517.12', quantity: 200, weight_kg: 450, volume_cbm: 3, cargo_value: 90000, currency: 'USD', expected_date: day(20), destination_address: 'Akwa, Douala', product_category: 'Phones', description: 'Smartphones', country_of_origin: 'China' };
  await hit('IMPORT / EXPORT ORDERS', 'POST', '/customer/trade/orders', '/customer/trade/orders', { body: {}, label: 'Validation error (empty body)' });
  const t1 = await hit('IMPORT / EXPORT ORDERS', 'POST', '/customer/trade/orders', '/customer/trade/orders', { body: imp, label: 'Electronics import order' });
  await hit('IMPORT / EXPORT ORDERS', 'POST', '/customer/trade/orders', '/customer/trade/orders', { body: { ...imp, category: 'agricultural', direction: 'export', transport_method: 'sea', load_type: 'FCL', origin_country: 'Cameroon', destination_country: 'Belgium', port_loading: 'Douala', port_discharge: 'Antwerp', counterparty: 'EU Cocoa BV', hs_code: '1801', pickup_address: 'Kumba warehouse', commodity_type: 'Cocoa beans', packaging: '60kg jute bags', description: undefined, product_category: undefined, country_of_origin: undefined, destination_address: undefined }, label: 'Agricultural export order (sea, FCL)' });
  const tid = t1.data.data.id;
  await hit('IMPORT / EXPORT ORDERS', 'GET', '/customer/trade/orders', '/customer/trade/orders?direction=import&per_page=10');
  await hit('IMPORT / EXPORT ORDERS', 'GET', '/customer/trade/orders/:id', `/customer/trade/orders/${tid}`, { label: 'Order with stages, required documents and quotations' });
  await hit('IMPORT / EXPORT ORDERS', 'GET', '/customer/trade/orders/:id', '/customer/trade/orders/999999', { label: 'Order not found' });
  await hit('IMPORT / EXPORT ORDERS', 'GET', '/customer/trade/orders/:id', `/customer/trade/orders/${tid}`, { tok: other.data.access_token, label: 'Another customer cannot access the order' });
  await hit('IMPORT / EXPORT ORDERS', 'PATCH', '/customer/trade/orders/:id', `/customer/trade/orders/${tid}`, { body: { quantity: 220 }, label: 'Update before approval' });
  await hit('IMPORT / EXPORT ORDERS', 'PUT', '/customer/trade/orders/:id', `/customer/trade/orders/${tid}`, { body: { cargo_value: 95000 } });
  await hit('IMPORT / EXPORT ORDERS', 'POST', '/customer/trade/orders/:id/documents', `/customer/trade/orders/${tid}/documents`, { form: upload({ doc_type: 'commercial_invoice' }, 'invoice.pdf'), label: 'Upload a document (multipart/form-data: doc_type, file); starts as "Submitted", never auto-verified' });
  await hit('IMPORT / EXPORT ORDERS', 'GET', '/customer/trade/orders/:id/timeline', `/customer/trade/orders/${tid}/timeline`);
  await hit('IMPORT / EXPORT ORDERS', 'GET', '/customer/trade/orders/:id/tracking', `/customer/trade/orders/${tid}/tracking`, { label: 'Only recorded events and locations - nothing is simulated' });

  // ── business customers + transport
  await hit('BUSINESS CUSTOMERS', 'GET', '/business/config', '/business/config', { tok: null });
  await hit('BUSINESS CUSTOMERS', 'GET', '/customer/business/profile', '/customer/business/profile', { label: 'No profile yet' });
  await hit('BUSINESS CUSTOMERS', 'PUT', '/customer/business/profile', '/customer/business/profile', { body: { category: 'construction_company' }, label: 'Validation error' });
  await hit('BUSINESS CUSTOMERS', 'PUT', '/customer/business/profile', '/customer/business/profile', { body: { category: 'construction_company', business_name: 'BuildCo SARL', reg_no: 'RC/DLA/2018/B/55', tax_id: 'M0123456789', country: 'Cameroon', city: 'Douala', address: 'Rue Joss, Bonanjo', contact_person: 'J. Ndi', email: 'ops@buildco.example', phone: '+237677000000', payment_terms: 'Net 7', locations: [{ name: 'Yard A', city: 'Douala' }] }, label: 'Create / update the business profile' });
  await hit('BUSINESS CUSTOMERS', 'GET', '/customer/business/profile', '/customer/business/profile');
  const tr = { category: 'construction', material: 'Cement', vehicle_type: 'Heavy truck', pickup: 'Figuil plant', dropoff: 'Site Bastos, Yaoundé', quantity: 100, unit: 'bags', scheduled_date: day(4), unloading: 'Crane needed' };
  await hit('TRANSPORT ORDERS', 'POST', '/customer/transport/orders', '/customer/transport/orders', { body: {}, label: 'Validation error (empty body)' });
  await hit('TRANSPORT ORDERS', 'POST', '/customer/transport/orders', '/customer/transport/orders', { body: { ...tr, category: 'fuel_regional', fuel_type: 'Diesel', loading_location: 'Douala depot' }, label: 'Business type not allowed for this category' });
  const o1 = await hit('TRANSPORT ORDERS', 'POST', '/customer/transport/orders', '/customer/transport/orders', { body: tr, label: 'Construction material order' });
  const oid = o1.data.data.id;
  await hit('TRANSPORT ORDERS', 'GET', '/customer/transport/orders', '/customer/transport/orders?category=construction&per_page=10');
  await hit('TRANSPORT ORDERS', 'GET', '/customer/transport/orders/:id', `/customer/transport/orders/${oid}`, { label: 'Order with stages, trips, quantities and payments' });
  await hit('TRANSPORT ORDERS', 'GET', '/customer/transport/orders/:id', '/customer/transport/orders/999999', { label: 'Order not found' });
  await hit('TRANSPORT ORDERS', 'PATCH', '/customer/transport/orders/:id', `/customer/transport/orders/${oid}`, { body: { quantity: 120, dropoff: 'Site Bastos, Yaoundé (gate 2)' }, label: 'Update before approval' });
  // staff: charges + a payment (admin portal actions), so the receipt endpoint has real data
  let row = (await sql('SELECT * FROM transport_orders WHERE id=:i', { i: oid }))[0]; await X.setCharges(row, { amount: 300000, currency: 'XAF' }, admin);
  row = (await sql('SELECT * FROM transport_orders WHERE id=:i', { i: oid }))[0]; const rc = await X.recordPayment(row, { amount: 100000, method: 'cash' }, admin);
  await hit('TRANSPORT ORDERS', 'GET', '/customer/transport/orders/:id/receipts/:no', `/customer/transport/orders/${oid}/receipts/${rc.receipt_no}`, { label: 'Payment receipt (amount, remaining balance, received by)' });
  await hit('TRANSPORT ORDERS', 'GET', '/customer/transport/orders/:id/receipts/:no', `/customer/transport/orders/${oid}/receipts/RC-NOPE`, { label: 'Receipt not found' });
  await hit('TRANSPORT ORDERS', 'GET', '/customer/transport/orders/:id/timeline', `/customer/transport/orders/${oid}/timeline`);
  await hit('TRANSPORT ORDERS', 'POST', '/customer/transport/orders/:id/repeat', `/customer/transport/orders/${oid}/repeat`, { body: {}, label: 'Validation error (scheduled_date required)' });
  await hit('TRANSPORT ORDERS', 'POST', '/customer/transport/orders/:id/repeat', `/customer/transport/orders/${oid}/repeat`, { body: { scheduled_date: day(12) }, label: 'Re-order from a previous order' });
  await hit('TRANSPORT ORDERS', 'GET', '/customer/transport/orders', '/customer/transport/orders', { tok: null, label: 'Without a token', });

  // ═════ every other new customer-app endpoint (added earlier in the project, not in the original reference) ═════
  const T = 'CUSTOMER APP EXTRAS';
  const ex = async (tag, method, route, path, o) => hit(tag, method, route, path, o);
  const quoteRow = (await sql('SELECT id FROM quotations WHERE number=:n', { n: 'QT-9001' }))[0];
  const invoiceRow = (await sql("SELECT id FROM invoices WHERE number='INV-9001'"))[0];
  // lookups / catalogue / search (public)
  for (const p of ['/cargo/categories', '/handling/options', '/additional-services', '/vehicles/types', '/airports', '/ports', '/air/service-types', '/sea/container-types', '/parcel/service-levels', '/international/incoterms', '/mobile/business-sectors', '/mobile/business-types', '/mobile/legal-entity-types', '/cargo/options', '/services/more', '/services/international', '/services/road', '/routes/popular', '/mobile/app-info']) await ex('LOOKUPS & CATALOGUE', 'GET', p, p, { tok: null });
  await ex('LOOKUPS & CATALOGUE', 'GET', '/schedule/available-dates', `/schedule/available-dates?from=${day(1)}&days=7`, { tok: null });
  await ex('LOOKUPS & CATALOGUE', 'GET', '/international/required-documents', '/international/required-documents?service=international_freight', { tok: null });
  await ex('LOOKUPS & CATALOGUE', 'GET', '/services/:id/notices', '/services/international_freight/notices', { tok: null });
  await ex('LOOKUPS & CATALOGUE', 'GET', '/search', '/search?q=BKG');
  await ex('LOOKUPS & CATALOGUE', 'GET', '/search/suggestions', '/search/suggestions?q=Dou', { tok: null });
  await ex('LOOKUPS & CATALOGUE', 'POST', '/routes/unsupported/request', '/routes/unsupported/request', { body: { origin: 'Douala', destination: 'Luanda', service: 'international_freight', notes: 'Please add this lane' }, label: 'Request a route that is not yet supported' });
  await ex('LOOKUPS & CATALOGUE', 'POST', '/addresses/validate', '/addresses/validate', { body: { line1: 'Rue Joss', city: 'Douala', country: 'CM' }, tok: null });
  // recent / history / statement
  await ex('CUSTOMER', 'GET', '/customer/bookings/recent', '/customer/bookings/recent');
  await ex('CUSTOMER', 'GET', '/customer/bookings/history', '/customer/bookings/history?status=Approved');
  await ex('CUSTOMER', 'GET', '/customer/booking-drafts', '/customer/booking-drafts');
  await ex('CUSTOMER', 'GET', '/customer/routes/recent', '/customer/routes/recent');
  await ex('CUSTOMER', 'GET', '/customer/statement', '/customer/statement');
  await ex('CUSTOMER', 'GET', '/customer/quick-booking', '/customer/quick-booking');
  await ex('CUSTOMER', 'POST', '/customer/quick-booking', '/customer/quick-booking', { body: { service: 'Road Freight', origin: 'Douala', destination: 'Yaoundé', pickup_date: day(2), weight_kg: 800, cargo_description: 'Quick booking' }, label: 'Quick booking' });
  await ex('CUSTOMER', 'GET', '/customer/documents', '/customer/documents');
  await ex('CUSTOMER', 'GET', '/payments/credit', '/payments/credit');
  // shipment extras
  await ex('CUSTOMER SHIPMENTS', 'GET', '/customer/shipments/:id/milestones', `/customer/shipments/${ship.id}/milestones`);
  await ex('CUSTOMER SHIPMENTS', 'GET', '/customer/shipments/:id/eta', `/customer/shipments/${ship.id}/eta`);
  await ex('CUSTOMER SHIPMENTS', 'POST', '/customer/shipments/:id/share', `/customer/shipments/${ship.id}/share`, { body: {}, label: 'Share a tracking link' });
  await ex('CUSTOMER SHIPMENTS', 'GET', '/customer/shipments/:id/exception', `/customer/shipments/${ship.id}/exception`);
  await ex('CUSTOMER SHIPMENTS', 'POST', '/customer/shipments/:id/exception/respond', `/customer/shipments/${ship.id}/exception/respond`, { body: { action: 'reschedule', note: 'Please redeliver on Monday' } });
  await ex('CUSTOMER SHIPMENTS', 'POST', '/customer/shipments/:id/delivery-failure', `/customer/shipments/${ship.id}/delivery-failure`, { body: { reason: 'Recipient absent', note: 'Nobody at the gate', reschedule_date: day(8) } });
  // addresses extras
  const ad = await ex('CUSTOMER', 'POST', '/customer/addresses', '/customer/addresses', { body: { label: 'Warehouse', kind: 'pickup', line1: 'Zone Industrielle Bassa', city: 'Douala', country: 'CM', contact_name: 'J. Ndi', contact_phone: '+237677000000' }, label: 'Create an address' });
  const adId = ad.data.data.id;
  await ex('CUSTOMER', 'PATCH', '/customer/addresses/:id/default', `/customer/addresses/${adId}/default`, { body: {} });
  await ex('CUSTOMER', 'PUT', '/customer/addresses/:id/default', `/customer/addresses/${adId}/default`, { body: {} });
  for (const m of ['PATCH', 'PUT', 'POST']) await ex('CUSTOMER', m, '/customer/addresses/:id/geo-point', `/customer/addresses/${adId}/geo-point`, { body: { lat: 4.0511, lon: 9.7679 } });
  // generic record CRUD (contacts, data requests, service requests, corporate users/branches)
  const crudSet = async (tag, base, create, upd, label) => {
    await ex(tag, 'POST', base, base, { body: {}, label: 'Validation error (empty body)' });
    const c = await ex(tag, 'POST', base, base, { body: create, label }); const id = (c.data.data || {}).id;
    await ex(tag, 'GET', base, base); await ex(tag, 'GET', `${base}/:id`, `${base}/${id}`); await ex(tag, 'GET', `${base}/:id`, `${base}/999999`, { label: 'Not found' });
    await ex(tag, 'PATCH', `${base}/:id`, `${base}/${id}`, { body: upd }); await ex(tag, 'PUT', `${base}/:id`, `${base}/${id}`, { body: upd }); await ex(tag, 'DELETE', `${base}/:id`, `${base}/${id}`);
  };
  await crudSet('CUSTOMER CONTACTS', '/customer/contacts', { name: 'Amina Fotso', phone: '+237677111222', email: 'amina@example.com', company: 'Fotso Trading', city: 'Douala' }, { phone: '+237677333444' }, 'Create a contact');
  await crudSet('DATA REQUESTS', '/customer/data-requests', { type: 'export', reason: 'I want a copy of my data' }, { reason: 'Updated reason' }, 'Create a data request');
  await crudSet('SERVICE REQUESTS', '/service-requests', { service: 'international_freight', subject: 'Special cargo', description: 'Need a quote for oversized cargo', origin: 'Douala', destination: 'Libreville', phone: '+237677111222' }, { description: 'Need a quote for oversized cargo (updated)' }, 'Create a service request');
  await crudSet('CORPORATE ACCOUNT', '/corporate/users', { name: 'Paul Eto', email: `paul${stamp}@example.com`, phone: '+237677555666', role: 'booker' }, { role: 'viewer' }, 'Add a corporate user');
  await crudSet('CORPORATE ACCOUNT', '/corporate/branches', { name: 'Yaoundé branch', city: 'Yaoundé', country: 'CM', address: 'Bastos', contact_name: 'M. Ngo', contact_phone: '+237677777888' }, { city: 'Yaoundé' }, 'Add a corporate branch');
  // single-record profile sections
  for (const [seg, body] of [['emergency-contact', { name: 'Marie Doe', phone: '+237677999000', relationship: 'Sister' }], ['personal', { first_name: 'Doc', last_name: 'Company', date_of_birth: '1990-05-01', gender: 'female', nationality: 'Cameroonian', id_number: 'CM1234567', job_title: 'Manager' }], ['photo', { url: 'https://example.com/photo.jpg' }]]) {
    const p = `/customer/profile/${seg}`;
    await ex('CUSTOMER PROFILE', 'GET', p, p); await ex('CUSTOMER PROFILE', 'PUT', p, p, { body }); await ex('CUSTOMER PROFILE', 'PATCH', p, p, { body }); await ex('CUSTOMER PROFILE', 'POST', p, p, { body });
  }
  await ex('CUSTOMER PROFILE', 'GET', '/customer/verification/submit', '/customer/verification/submit'); for (const m of ['PUT', 'PATCH', 'POST']) await ex('CUSTOMER PROFILE', m, '/customer/verification/submit', '/customer/verification/submit', { body: { note: 'Documents uploaded' } });
  // quotes, invoices, payments
  const qid = quoteRow.id; const payId = (await sql('SELECT id FROM payments WHERE customer_id=:c ORDER BY id DESC LIMIT 1', { c: cust.id }))[0];
  await ex('QUOTES', 'GET', '/quotes/:id/submitted', `/quotes/${qid}/submitted`); await ex('QUOTES', 'GET', '/quotes/:id/negotiation', `/quotes/${qid}/negotiation`); await ex('QUOTES', 'GET', '/quotes/:id/terms', `/quotes/${qid}/terms`); await ex('QUOTES', 'GET', '/quotes/:id/download-url', `/quotes/${qid}/download-url`);
  await ex('QUOTES', 'POST', '/quotes/:id/select-option', `/quotes/${qid}/select-option`, { body: {}, label: 'Accept the quotation' });
  if (invoiceRow) await ex('PAYMENTS', 'GET', '/customer/invoices/:id/download-url', `/customer/invoices/${invoiceRow.id}/download-url`);
  if (payId) await ex('PAYMENTS', 'GET', '/payments/:id/receipt', `/payments/${payId.id}/receipt`);
  const note = (await sql('SELECT id FROM notifications WHERE customer_id=:c ORDER BY id DESC LIMIT 1', { c: cust.id }))[0];
  if (note) await ex('NOTIFICATIONS', 'DELETE', '/customer/notifications/:id', `/customer/notifications/${note.id}`);
  // auth extras
  await ex('AUTH', 'POST', '/auth/password/validate', '/auth/password/validate', { body: { password: 'Passw0rd!x' }, tok: null });
  await ex('AUTH', 'POST', '/auth/register/corporate', '/auth/register/corporate', { body: { name: 'Corp Doc', phone: `+23767${stamp}9`, email: `corp${stamp}@example.com`, password: 'Passw0rd!x' }, tok: null, label: 'Register a corporate account' });
  await ex('AUTH', 'POST', '/auth/2fa/enable', '/auth/2fa/enable', { body: { password: 'Passw0rd!x' }, label: 'Enable two-factor authentication (confirm with password)' }); await ex('AUTH', 'POST', '/auth/2fa/disable', '/auth/2fa/disable', { body: { password: 'Passw0rd!x' } });

  // ═════ Smart Warehouse - customer-scoped endpoints (/api/v1/warehouse/customer/*; Bearer customer token) ═════
  const W = 'WAREHOUSE (CUSTOMER)';
  await run("INSERT INTO warehouses (code, name, reg_status, city, country, capacity, created_at, updated_at) VALUES ('WH-DOC','Douala Central Warehouse','Active','Douala','Cameroon',5000,:t,:t)", { t: new Date() });
  const whRow = (await sql("SELECT id FROM warehouses WHERE code='WH-DOC'"))[0];
  await run("INSERT INTO wms_customers (warehouse_id, customer_id, status, created_at, updated_at) VALUES (:w,:c,'Active',:t,:t)", { w: whRow.id, c: cust.id, t: new Date() });
  await X.ensureReceipt({ bookingId: id2, userId: admin.id, warehouseId: whRow.id, containerNo: 'MSKU1234567' });
  const rcp = (await sql("SELECT r.id FROM wms_receipts r JOIN bookings b ON b.number=r.po_ref WHERE b.id=:b", { b: id2 }))[0];
  await run("INSERT INTO wms_containers (container_no, size, ctype, booking_ref, seal_no, loaded, status, customer_id, warehouse_id, created_at, updated_at) VALUES ('MSKU1234567','40','HC','BKG-DOC','SEAL-77',0,'Allocated',:c,:w,:t,:t)", { c: cust.id, w: whRow.id, t: new Date() });
  const ctn = (await sql("SELECT id FROM wms_containers WHERE container_no='MSKU1234567'"))[0];
  const wh = (route, path, o) => hit(W, 'GET', `/warehouse${route}`, `/warehouse${path}`, o);
  for (const k of ['warehouses', 'inventory', 'receipts', 'dispatches', 'containers', 'pallets', 'allocations', 'movements', 'documents', 'invoices', 'charges', 'requests']) await wh(`/customer/${k}`, `/customer/${k}`);
  await wh('/customer/capacity', '/customer/capacity', { label: 'Capacity and occupancy of the warehouses assigned to the customer' });
  await wh('/customer/receipts/:id', `/customer/receipts/${rcp.id}`, { label: 'Goods receipt with line items' });
  await wh('/customer/receipts/:id', '/customer/receipts/999999', { label: 'Receipt not found' });
  await wh('/customer/containers/:id', `/customer/containers/${ctn.id}`);
  await wh('/customer/dispatches/:id', '/customer/dispatches/999999', { label: 'Dispatch not found (none exists yet in this sample)' });
  await wh('/customer/pallets/:id', '/customer/pallets/999999', { label: 'Pallet not found (none exists yet in this sample)' });
  await wh('/customer/invoices/:id', '/customer/invoices/999999', { label: 'Warehouse invoice not found (none exists yet in this sample)' });
  await hit(W, 'POST', '/warehouse/customer/requests', '/warehouse/customer/requests', { body: {}, label: 'Validation error (empty body)' });
  await hit(W, 'POST', '/warehouse/customer/requests', '/warehouse/customer/requests', { body: { kind: 'storage', subject: 'Extra pallet space for March', details: 'Need 20 pallets of FMCG from 1 March', warehouse_id: whRow.id }, label: 'Submit a storage / service request' });
  await wh('/customer/requests', '/customer/requests', { label: 'Requests list after submitting one' });
  await wh('/customer/documents/:id/download', '/customer/documents/999999/download', { label: 'Document not found' });

  // ═════ provider callback (customs gateway -> platform; shared secret, no customer token) ═════
  process.env.CUSTOMS_WEBHOOK_SECRET = 'doc-secret-123'; const cnum = cu.data.data.number; const IT = 'INTEGRATIONS (PROVIDER CALLBACK)';
  await hit(IT, 'POST', '/webhooks/customs', '/webhooks/customs', { tok: null, body: { number: cnum, status: 'In Progress' }, label: 'Missing / wrong X-Customs-Secret header' });
  await hit(IT, 'POST', '/webhooks/customs', '/webhooks/customs', { tok: null, headers: { 'x-customs-secret': 'doc-secret-123' }, body: { number: cnum, status: 'In Progress', charges: 12000, currency: 'XAF', notes: 'Documents verified' }, label: 'Customs gateway status callback (header X-Customs-Secret)' });
  await hit(IT, 'POST', '/webhooks/customs', '/webhooks/customs', { tok: null, headers: { 'x-customs-secret': 'doc-secret-123' }, body: { number: 'CUS-NOPE', status: 'Cleared' }, label: 'Unknown declaration' });
  delete process.env.CUSTOMS_WEBHOOK_SECRET;

  // coverage: any new route not hit above is still called (so it is verified registered) - and reported
  const covered = new Set(samples.map((s) => `${s.method} ${s.route}`)); const missingList = [];
  if (process.argv[3]) for (const line of fs.readFileSync(process.argv[3], 'utf8').split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) {
    if (covered.has(line)) continue; const [m, r] = [line.split(' ')[0], line.split(' ').slice(1).join(' ')];
    await hit('OTHER', m, r, r.replace(/:\w+/g, '999999'), { body: ['GET', 'DELETE'].includes(m) ? undefined : {}, label: 'Sample with a non-existent id / empty body' }); missingList.push(line);
  }
  if (missingList.length) console.log('hit generically:', missingList.length, missingList.slice(0, 12));
  fs.writeFileSync(out, JSON.stringify({ generated: new Date().toISOString(), routeMissing, samples }, null, 1));
  console.log(`captured ${samples.length} samples, ${new Set(samples.map((s) => `${s.method} ${s.route}`)).size} unique endpoints; route-not-found: ${routeMissing.length}`);
  if (routeMissing.length) console.log('MISSING ROUTES:', routeMissing);
  server.close(); await models.sequelize.close(); process.exit(routeMissing.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
