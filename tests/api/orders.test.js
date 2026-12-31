'use strict';
// Import/Export + business transport end-to-end: category forms, document verification gates, strict stage transitions, quotation, container,
// customs, dispatch, delivery; fuel compliance, trips/partial deliveries, cash receipts; role checks, isolation, duplicates.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
const X = require('../../src/services/OrderEngine');

let server; let base; let A; let B; let custA; let ADM; let OPS; let userSeq = 0;
const stamp = Date.now().toString().slice(-6); const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');
const sql = (q, r = {}) => models.sequelize.query(q, { replacements: r, type: 'SELECT' }); const run = (q, r = {}) => models.sequelize.query(q, { replacements: r });

class Session {
  constructor() { this.jar = {}; this.csrf = null; }
  cookies() { return Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; '); }
  async req(path, opts = {}) { const r = await fetch(base + path, { redirect: 'manual', ...opts, headers: { cookie: this.cookies(), accept: 'application/json', ...(opts.headers || {}) } }); for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); this.jar[kv.slice(0, i)] = kv.slice(i + 1); } return r; }
  async login(email, password) {
    const tk = (h) => (/name="_token" value="([^"]+)"/.exec(h) || [])[1];
    this.csrf = tk(await (await this.req('/login', { headers: { accept: 'text/html' } })).text());
    await this.req('/login', { method: 'POST', body: new URLSearchParams({ _token: this.csrf, email, password }).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    const tf = await (await this.req('/2fa', { headers: { accept: 'text/html' } })).text(); const m = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf); this.csrf = tk(tf);
    const r = await this.req('/2fa', { method: 'POST', body: [`_token=${this.csrf}`, ...m[1].split('').map((d) => `code[]=${d}`)].join('&'), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(r.status, 302); return this;
  }
  async call(method, path, body) { const r = await this.req(path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json', 'x-csrf-token': this.csrf } }); const t = await r.text(); let b; try { b = JSON.parse(t); } catch { b = { raw: t.slice(0, 200) }; } return { status: r.status, body: b }; }
}
async function api(method, path, { body, tok, form } = {}) {
  const headers = tok ? { authorization: `Bearer ${tok}` } : {}; if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`${base}/api/v1${path}`, { method, headers, body: method === 'GET' ? undefined : (form || (body === undefined ? undefined : JSON.stringify(body))) });
  const t = await r.text(); let b; try { b = JSON.parse(t); } catch { b = t; } return { status: r.status, body: b };
}
const upload = (path, tok, fields) => { const fd = new FormData(); for (const [k, v] of Object.entries(fields)) fd.append(k, v); fd.append('file', new Blob([PDF], { type: 'application/pdf' }), 'doc.pdf'); return api('POST', path, { tok, form: fd }); };
async function register(n, type) { const r = await api('POST', '/auth/register', { body: { name: `Ord ${n}`, phone: `+23767${stamp}${n}`, email: `or${n}${stamp}@example.com`, password: 'Passw0rd!x', account_type: type } }); assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.data.access_token; }
async function mkUser(role) { userSeq += 1; const u = await models.User.create({ name: `Staff ${role}`, email: `staff${userSeq}${stamp}@example.org`, password: 'Staff@12345', role, is_active: true, email_verified_at: new Date() }); return new Session().login(u.email, 'Staff@12345'); }

test.before(async () => {
  await models.sequelize.authenticate(); await require('../../src/middleware/session').init();
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  ADM = await new Session().login('admin@ashialogistics.com', 'Admin@12345'); OPS = await mkUser('operations_manager');
  A = await register(1, 'company'); B = await register(2, 'individual'); custA = (await sql('SELECT c.id FROM customers c JOIN app_accounts u ON u.id=c.user_id WHERE u.email=:e', { e: `or1${stamp}@example.com` }))[0];
  if (!custA) { await api('GET', '/customer/profile', { tok: A }); custA = (await sql('SELECT c.id FROM customers c JOIN app_accounts u ON u.id=c.user_id WHERE u.email=:e', { e: `or1${stamp}@example.com` }))[0]; }
});
test.after(async () => { server.close(); await models.sequelize.close(); });

const importBody = (o = {}) => ({ direction: 'import', category: 'electronics', transport_method: 'air', origin_country: 'China', destination_country: 'Cameroon', port_loading: 'PVG', port_discharge: 'DLA', counterparty: 'Shenzhen Tech Ltd', hs_code: '8517.12', quantity: 200, weight_kg: 450, volume_cbm: 3, cargo_value: 90000, currency: 'USD', expected_date: day(20), destination_address: 'Akwa, Douala', product_category: 'Phones', description: 'Smartphones', country_of_origin: 'China', ...o });
const exportBody = (o = {}) => ({ direction: 'export', category: 'agricultural', transport_method: 'sea', load_type: 'FCL', origin_country: 'Cameroon', destination_country: 'Belgium', port_loading: 'Douala', port_discharge: 'Antwerp', counterparty: 'EU Cocoa BV', hs_code: '1801', quantity: 20, weight_kg: 20000, volume_cbm: 30, cargo_value: 60000, currency: 'EUR', expected_date: day(25), pickup_address: 'Kumba warehouse', commodity_type: 'Cocoa beans', packaging: '60kg jute bags', ...o });

// walk an order through stages one by one (strict next-stage rule); `hooks[stage]` runs before entering it
async function walk(kind, id, to, payloads = {}, hooks = {}) {
  const url = `/admin/orders-api/${kind}/${id}`; let o = (await ADM.call('GET', url)).body; const st = o.stages;
  while (o.stage !== to) { const nxt = st[st.indexOf(o.stage) + 1]; if (hooks[nxt]) await hooks[nxt](o); const r = await ADM.call('POST', `${url}/stage`, { stage: nxt, ...(payloads[nxt] || {}) }); assert.equal(r.status, 200, `${nxt}: ${JSON.stringify(r.body)}`); o = r.body; }
  return o;
}
let imp; let exp;
test('category forms: relevant fields, methods per category, validation', async () => {
  const cfg = (await api('GET', '/trade/config')).body.data; assert.equal(cfg.categories.length, 8); assert.ok(cfg.categories.find((c) => c.id === 'vehicle').fields.some((f) => f.n === 'serial_no'));
  assert.ok(!cfg.categories.find((c) => c.id === 'agricultural').fields.some((f) => f.n === 'serial_no'), 'irrelevant fields not forced');
  const fo = (await api('GET', '/trade/freight-options?category=vehicle&direction=import')).body.data; assert.ok(!fo.some((m) => m.id === 'air'), 'cars cannot go by air'); assert.ok(fo.find((m) => m.id === 'sea').required_documents.some((d) => d.id === 'bill_of_lading'));
  let r = await api('POST', '/customer/trade/orders', { tok: A, body: importBody({ hs_code: '' }) }); assert.equal(r.status, 422, 'electronics need HS code'); assert.ok(r.body.error.field_errors.hs_code);
  r = await api('POST', '/customer/trade/orders', { tok: A, body: importBody({ category: 'vehicle', transport_method: 'air' }) }); assert.equal(r.status, 422); assert.ok(r.body.error.field_errors.transport_method);
  r = await api('POST', '/customer/trade/orders', { tok: A, body: importBody({ expected_date: day(-3), quantity: -1 }) }); assert.equal(r.status, 422);
  r = await api('POST', '/customer/trade/orders', { tok: A, body: importBody({ category: 'vehicle', transport_method: 'sea', load_type: 'FCL' }) }); assert.equal(r.status, 422, 'vehicle fields required'); assert.ok(r.body.error.field_errors.serial_no);
});
test('IMPORT: create FMCG/electronics/car orders, docs, verification gate, quotation, full lifecycle', async () => {
  let r = await api('POST', '/customer/trade/orders', { tok: A, body: importBody() }); assert.equal(r.status, 201, JSON.stringify(r.body)); imp = r.body.data; assert.match(imp.ref, /^IMP-/); assert.equal(imp.stage, 'Import Request Submitted'); assert.ok(imp.booking.number);
  assert.equal((await api('POST', '/customer/trade/orders', { tok: A, body: importBody() })).status, 409, 'duplicate');
  assert.equal((await api('POST', '/customer/trade/orders', { tok: A, body: importBody({ category: 'fmcg', product_category: 'Beverages', brand: 'Acme', packaging: 'Cartons', transport_method: 'sea', load_type: 'LCL', hs_code: '2202', port_loading: 'Shanghai', port_discharge: 'Douala' }) })).status, 201);
  assert.equal((await api('POST', '/customer/trade/orders', { tok: A, body: importBody({ category: 'vehicle', transport_method: 'sea', load_type: 'FCL', vehicle_type: 'SUV', manufacturer: 'Toyota', model: 'Prado', serial_no: 'JTE123456789', hs_code: '8703', port_loading: 'Yokohama', port_discharge: 'Douala' }) })).status, 201);
  assert.equal((await api('POST', '/customer/trade/orders', { tok: B, body: importBody({ category: 'individual', description: 'Household goods', item_count: 12, hs_code: '', port_loading: 'JFK', port_discharge: 'DLA' }) })).status, 201, 'individual importer');
  assert.ok(imp.missing_documents.includes('air_waybill') && imp.missing_documents.includes('import_license'));
  // data isolation
  assert.equal((await api('GET', `/customer/trade/orders/${imp.id}`, { tok: B })).status, 404); assert.equal((await api('PATCH', `/customer/trade/orders/${imp.id}`, { tok: B, body: {} })).status, 404);
  assert.equal((await upload(`/customer/trade/orders/${imp.id}/documents`, B, { doc_type: 'other' })).status, 404); assert.equal((await api('GET', '/customer/trade/orders', { tok: B })).body.data.items.every((o) => o.id !== imp.id), true);
  // documents: uploaded != verified
  r = await upload(`/customer/trade/orders/${imp.id}/documents`, A, { doc_type: 'commercial_invoice' }); assert.equal(r.status, 201); assert.equal(r.body.data.documents[0].status, 'Submitted');
  assert.equal((await upload(`/customer/trade/orders/${imp.id}/documents`, A, { doc_type: 'nope' })).status, 422);
  // authorisation
  assert.equal((await api('POST', `/admin/orders-api/trade/${imp.id}/stage`, { body: {} })).status, 404);
  const fin = await mkUser('support_lead'); assert.equal((await fin.call('POST', `/admin/orders-api/trade/${imp.id}/stage`, { stage: 'Document Verification' })).status, 403, 'unauthorised role cannot move orders');
  r = await ADM.call('POST', `/admin/orders-api/trade/${imp.id}/stage`, { stage: 'Import Order Approved' }); assert.equal(r.status, 409, 'cannot skip'); r = await ADM.call('POST', `/admin/orders-api/trade/${imp.id}/stage`, { stage: 'Document Verification' }); assert.equal(r.status, 200);
  r = await ADM.call('POST', `/admin/orders-api/trade/${imp.id}/stage`, { stage: 'Import Order Approved' }); assert.equal(r.status, 409, 'approval needs approved docs'); assert.ok(r.body.errors.documents.length >= 3);
  // upload remaining + verify
  for (const t of ['packing_list', 'air_waybill', 'import_license']) assert.equal((await upload(`/customer/trade/orders/${imp.id}/documents`, A, { doc_type: t })).status, 201);
  const docs = (await ADM.call('GET', `/admin/orders-api/trade/${imp.id}`)).body.documents; assert.equal(docs.length, 4);
  assert.equal((await ADM.call('POST', `/admin/orders-api/documents/${docs[0].id}/verify`, { status: 'Rejected' })).status, 422, 'note required');
  assert.equal((await ADM.call('POST', `/admin/orders-api/documents/${docs[0].id}/verify`, { status: 'Rejected', note: 'Illegible' })).status, 200);
  assert.ok((await api('GET', '/customer/notifications', { tok: A })).body.data.items.some((n) => /rejected/i.test(n.title)));
  assert.equal((await ADM.call('POST', `/admin/orders-api/trade/${imp.id}/stage`, { stage: 'Import Order Approved' })).status, 409, 'a rejected doc still blocks');
  assert.equal((await upload(`/customer/trade/orders/${imp.id}/documents`, A, { doc_type: 'commercial_invoice' })).status, 201);
  for (const d of (await ADM.call('GET', `/admin/orders-api/trade/${imp.id}`)).body.documents) if (d.status !== 'Rejected') await ADM.call('POST', `/admin/orders-api/documents/${d.id}/verify`, { status: 'Approved' });
  // lifecycle
  const t = await models.Transporter.create({ code: 'OT' + stamp, name: 'Orders Transport ' + stamp, country: 'Cameroon', rating: 4, status: 'Active' });
  const v = await models.Vehicle.create({ plate: 'OR-' + stamp, type: 'Truck', transporter_id: t.id, capacity: '10 t', location: 'Douala', status: 'Available' }); const d = await models.Driver.create({ code: 'OD' + stamp, name: 'Orders Driver', phone: '+237611111113', licence: 'O' + stamp, rating: 4, status: 'Available' });
  const hooks = {
    'Freight Booking': async (o) => { assert.equal((await ADM.call('POST', `/admin/orders-api/trade/${imp.id}/stage`, { stage: 'Freight Booking' })).status, 409, 'needs accepted quotation'); assert.equal((await ADM.call('POST', `/admin/workflow/bookings/${o.booking.id || (await sql('SELECT id FROM bookings WHERE number=:n', { n: o.booking.number }))[0].id}/quotation`, { lines: { freight: 500000, handling: 20000, customs: 50000, insurance: 10000, taxes: 30000 }, currency: 'USD', valid_until: day(15), terms: 'Net 14' })).status, 201);
      const q = (await ADM.call('GET', `/admin/orders-api/trade/${imp.id}`)).body.quotations[0]; assert.equal(q.amount, 610000); assert.equal((await api('POST', `/quotes/${q.id}/accept`, { tok: A, body: {} })).status, 200); },
    'Shipment Dispatched': async () => { assert.equal((await ADM.call('POST', `/admin/orders-api/trade/${imp.id}/freight`, { freight_ref: 'AWB-123', carrier: 'Air Test' })).status, 200); },
    'Customs Clearance': async () => { const c = await ADM.call('POST', `/admin/orders-api/trade/${imp.id}/customs`, { kind: 'import', border: 'Douala Airport' }); assert.equal(c.status, 201, JSON.stringify(c.body)); const row = (await sql('SELECT id FROM customs_declarations WHERE number=:n', { n: c.body.number }))[0];
      assert.equal((await ADM.call('POST', `/admin/orders-api/trade/${imp.id}/stage`, { stage: 'Customs Clearance' })).status, 409, 'customs must be cleared first'); for (const s of ['In Progress', 'Cleared']) assert.equal((await ADM.call('POST', `/admin/workflow/customs/${row.id}`, { status: s, charges: 40000 })).status, 200); },
  };
  const o = await walk('trade', imp.id, 'Delivered', { 'Shipment Dispatched': { transporter_id: t.id, vehicle_id: v.id, driver_id: d.id }, Delivered: { receiver_name: 'A. Importer' } }, hooks); assert.equal(o.stage, 'Delivered');
  assert.equal((await ADM.call('POST', `/admin/orders-api/trade/${imp.id}/stage`, { stage: 'Completed' })).status, 200);
  const trk = (await api('GET', `/customer/trade/orders/${imp.id}/tracking`, { tok: A })).body.data; assert.equal(trk.stage, 'Completed'); assert.ok(trk.timeline.length >= 17); assert.equal(trk.customs[0].status, 'Cleared'); assert.equal(trk.delivery_status, 'Delivered');
  assert.ok(trk.timeline.every((e) => e.stage)); assert.equal((await ADM.call('POST', `/admin/orders-api/trade/${imp.id}/stage`, { stage: 'Completed' })).status, 409, 'terminal');
  assert.equal((await ADM.call('POST', `/admin/orders-api/trade/${imp.id}/reject`, { reason: 'late' })).status, 409, 'cannot reject after approval');
});
test('EXPORT: agricultural sea FCL with container allocation, loading, export + destination customs', async () => {
  let r = await api('POST', '/customer/trade/orders', { tok: A, body: exportBody({ draft: true }) }); assert.equal(r.status, 201, JSON.stringify(r.body)); exp = r.body.data; assert.match(exp.ref, /^EXP-/); assert.equal(exp.stage, 'Export Order Created');
  assert.equal((await ADM.call('POST', `/admin/orders-api/trade/${exp.id}/container`, { container_no: 'bad' })).status, 422);
  r = await api('PATCH', `/customer/trade/orders/${exp.id}`, { tok: A, body: { quantity: 22 } }); assert.equal(r.status, 200); assert.equal(r.body.data.quantity, 22);
  await ADM.call('POST', `/admin/orders-api/trade/${exp.id}/stage`, { stage: 'Export Request Submitted' });
  for (const t of ['commercial_invoice', 'packing_list', 'agricultural_certificate', 'inspection_certificate', 'bill_of_lading', 'export_declaration']) await upload(`/customer/trade/orders/${exp.id}/documents`, A, { doc_type: t });
  for (const d of (await ADM.call('GET', `/admin/orders-api/trade/${exp.id}`)).body.documents) await ADM.call('POST', `/admin/orders-api/documents/${d.id}/verify`, { status: 'Approved' });
  const t = await models.Transporter.create({ code: 'XT' + stamp, name: 'Export Transport ' + stamp, country: 'Cameroon', rating: 4, status: 'Active' }); const v = await models.Vehicle.create({ plate: 'XP-' + stamp, type: 'Truck', transporter_id: t.id, capacity: '10 t', location: 'Douala', status: 'Available' }); const d = await models.Driver.create({ code: 'XD' + stamp, name: 'Export Driver', phone: '+237611111114', licence: 'X' + stamp, rating: 4, status: 'Available' });
  const cust = async (kind, id) => { const c = await ADM.call('POST', `/admin/orders-api/trade/${exp.id}/customs`, { kind }); assert.equal(c.status, 201, JSON.stringify(c.body)); const row = (await sql('SELECT id FROM customs_declarations WHERE number=:n', { n: c.body.number }))[0]; for (const s of ['In Progress', 'Cleared']) assert.equal((await ADM.call('POST', `/admin/workflow/customs/${row.id}`, { status: s })).status, 200); };
  const hooks = {
    'Freight Quotation': async (o) => { assert.equal((await ADM.call('POST', `/admin/orders-api/trade/${exp.id}/stage`, { stage: 'Freight Quotation' })).status, 409); const bid = (await sql('SELECT id FROM bookings WHERE number=:n', { n: o.booking.number }))[0].id; assert.equal((await ADM.call('POST', `/admin/workflow/bookings/${bid}/quotation`, { lines: { freight: 800000, handling: 30000 }, valid_until: day(15) })).status, 201); },
    'Quotation Accepted': async () => { const q = (await ADM.call('GET', `/admin/orders-api/trade/${exp.id}`)).body.quotations[0]; assert.equal((await ADM.call('POST', `/admin/orders-api/trade/${exp.id}/stage`, { stage: 'Quotation Accepted' })).status, 409); assert.equal((await api('POST', `/quotes/${q.id}/accept`, { tok: A, body: {} })).status, 200); },
    'Cargo Loading': async () => { assert.equal((await ADM.call('POST', `/admin/orders-api/trade/${exp.id}/stage`, { stage: 'Cargo Loading' })).status, 409, 'container first'); const c = await ADM.call('POST', `/admin/orders-api/trade/${exp.id}/container`, { container_no: 'MSKU7654321', container_type: 'GP', container_size: '20', seal_no: 'SEAL-001' }); assert.equal(c.status, 200, JSON.stringify(c.body)); assert.equal(c.body.container.number, 'MSKU7654321'); },
    'Export Customs Cleared': async () => { await cust('export'); },
    'Customs Clearance': async () => { await cust('import'); },
  };
  const o = await walk('trade', exp.id, 'Completed', { 'Shipment Dispatched': { transporter_id: t.id, vehicle_id: v.id, driver_id: d.id }, Delivered: { receiver_name: 'EU Consignee' } }, hooks); assert.equal(o.stage, 'Completed'); assert.equal(o.container.loading_status, 'Loaded');
  const wc = (await sql("SELECT * FROM wms_containers WHERE container_no='MSKU7654321'"))[0]; assert.ok(wc, 'container recorded in Container Management'); assert.equal(wc.seal_no, 'SEAL-001');
  const dup = await api('POST', '/customer/trade/orders', { tok: A, body: exportBody({ draft: true, quantity: 5 }) }); assert.equal(dup.status, 201);
  assert.equal((await ADM.call('POST', `/admin/orders-api/trade/${dup.body.data.id}/container`, { container_no: 'MSKU7654321', container_type: 'GP', container_size: '20' })).status, 200, 'completed order releases the container');
  assert.equal((await ADM.call('POST', `/admin/orders-api/trade/${dup.body.data.id}/reject`, { reason: 'Test rejection' })).status, 200);
  const dash = (await ADM.call('GET', '/admin/orders-api/trade/dashboard')).body; assert.ok(dash.total_import >= 4 && dash.total_export >= 2 && dash.delivered >= 2); assert.ok(dash.freight_revenue >= 610000);
  assert.equal((await ADM.call('GET', '/admin/orders-api/trade/dashboard?direction=export')).body.total_import, 0, 'filter');
});

let prof;
test('BUSINESS profile + fuel compliance + regional fuel lifecycle with trips', async () => {
  assert.equal((await api('POST', '/customer/transport/orders', { tok: A, body: { category: 'fuel_regional' } })).status, 422);
  assert.equal((await api('PUT', '/customer/business/profile', { tok: A, body: { category: 'fuel_company', business_name: 'PetroCam', reg_no: '' } })).status, 422, 'registration number required');
  const p = await api('PUT', '/customer/business/profile', { tok: A, body: { category: 'fuel_company', business_name: 'PetroCam SA', reg_no: 'RC/DLA/2020/B/1234', tax_id: 'M0123456789', country: 'Cameroon', city: 'Douala', contact_person: 'J. Ndi', payment_terms: 'Net 15', locations: [{ name: 'Douala depot' }] } }); assert.equal(p.status, 200, JSON.stringify(p.body)); prof = p.body.data; assert.equal(prof.locations.length, 1);
  let r = await api('POST', '/customer/transport/orders', { tok: A, body: { category: 'construction', pickup: 'x', dropoff: 'y', scheduled_date: day(3), quantity: 5, material: 'Sand' } }); assert.equal(r.status, 422, 'fuel company cannot book construction'); assert.ok(r.body.error.field_errors.category);
  const body = { category: 'fuel_regional', fuel_type: 'Diesel', loading_location: 'Douala depot', tanker_capacity: 30000, pickup: 'Douala depot', dropoff: 'Garoua station', quantity: 30000, unit: 'L', scheduled_date: day(4) };
  r = await api('POST', '/customer/transport/orders', { tok: A, body }); assert.equal(r.status, 201, JSON.stringify(r.body)); const o = r.body.data; assert.match(o.ref, /^TRN-/); assert.equal((await api('POST', '/customer/transport/orders', { tok: A, body })).status, 409, 'duplicate');
  assert.equal((await api('POST', '/customer/transport/orders', { tok: A, body: { ...body, fuel_type: 'Water', quantity: 31000 } })).status, 422);
  const mkV = (plate, o2 = {}) => models.Vehicle.create({ plate: plate + stamp, type: 'Tanker', capacity: '30000 L', location: 'Douala', status: 'Available', ...o2 }).then(async (v) => { await run('UPDATE vehicles SET fuel_approved=:a, tanker_capacity=:c, fuel_permit_expiry=:p, inspection_expiry=:i WHERE id=:id', { a: o2.fa ?? 1, c: o2.cap ?? 30000, p: o2.permit ?? day(200), i: o2.insp ?? day(100), id: v.id }); return v; });
  const good = await mkV('TK-G'); const plain = await models.Vehicle.create({ plate: 'TR-P' + stamp, type: 'Truck', capacity: '10 t', location: 'Douala', status: 'Available' }); const expired = await mkV('TK-E', { permit: day(-5) }); const unapproved = await mkV('TK-U', { fa: 0 });
  const dOk = await models.Driver.create({ code: 'FD' + stamp, name: 'Fuel Driver', phone: '+237611111115', licence: 'F' + stamp, rating: 4, status: 'Available' }); await run('UPDATE drivers SET fuel_authorized=1 WHERE id=:i', { i: dOk.id }); const dNo = await models.Driver.create({ code: 'ND' + stamp, name: 'Plain Driver', phone: '+237611111116', licence: 'N' + stamp, rating: 4, status: 'Available' });
  const S = (stage, extra = {}) => ADM.call('POST', `/admin/orders-api/transport/${o.id}/stage`, { stage, ...extra });
  assert.equal((await S('Fuel Quantity Confirmation')).status, 409, 'cannot skip approval'); assert.equal((await S('Order Approval')).status, 200); assert.equal((await S('Fuel Quantity Confirmation')).status, 200);
  for (const [veh, why] of [[plain, /not approved/], [expired, /permit/], [unapproved, /not approved/]]) { r = await S('Tanker Allocation', { vehicle_id: veh.id }); assert.equal(r.status, 409, why); assert.match(JSON.stringify(r.body), why); }
  assert.equal((await S('Tanker Allocation', { vehicle_id: good.id })).status, 200); r = await S('Driver Assignment', { driver_id: dNo.id }); assert.equal(r.status, 409); assert.match(r.body.message, /not authorised for fuel/);
  assert.equal((await S('Driver Assignment', { driver_id: dOk.id })).status, 200);
  assert.equal((await S('Depot Loading')).status, 409, 'needs a loaded trip'); assert.equal((await ADM.call('POST', `/admin/orders-api/transport/${o.id}/trips`, { qty_loaded: 40000 })).status, 409, 'over ordered quantity');
  r = await ADM.call('POST', `/admin/orders-api/transport/${o.id}/trips`, { qty_loaded: 30000 }); assert.equal(r.status, 201, JSON.stringify(r.body)); const trip = r.body.trips[0]; assert.equal((await models.Vehicle.findByPk(good.id)).status, 'On Trip');
  assert.equal((await S('Depot Loading')).status, 200); assert.equal((await S('Dispatch')).status, 409, 'trip must be dispatched');
  assert.equal((await ADM.call('POST', `/admin/orders-api/transport/${o.id}/trips/${trip.id}/status`, { status: 'Delivered', qty_delivered: 1 })).status, 409, 'cannot skip dispatch');
  assert.equal((await ADM.call('POST', `/admin/orders-api/transport/${o.id}/trips/${trip.id}/status`, { status: 'Dispatched' })).status, 200); assert.equal((await S('Dispatch')).status, 200); assert.equal((await S('Transit')).status, 200);
  assert.equal((await S('Delivery')).status, 409, 'nothing delivered yet'); assert.equal((await ADM.call('POST', `/admin/orders-api/transport/${o.id}/trips/${trip.id}/status`, { status: 'Delivered', qty_delivered: 31000 })).status, 422, 'more than loaded');
  r = await ADM.call('POST', `/admin/orders-api/transport/${o.id}/trips/${trip.id}/status`, { status: 'Delivered', qty_delivered: 29950 }); assert.equal(r.status, 200); assert.equal(r.body.delivered_qty, 29950); assert.equal((await models.Vehicle.findByPk(good.id)).status, 'Available', 'fleet released');
  assert.equal((await S('Delivery')).status, 200); assert.equal((await S('Quantity Confirmation')).status, 409, 'short delivery (50 L remaining) must be resolved'); assert.match((await S('Quantity Confirmation')).body.message, /50 L still to deliver/);
  r = await ADM.call('POST', `/admin/orders-api/transport/${o.id}/trips`, { qty_loaded: 50 }); assert.equal(r.status, 201); await ADM.call('POST', `/admin/orders-api/transport/${o.id}/trips/${r.body.trips[1].id}/status`, { status: 'Dispatched' }); await ADM.call('POST', `/admin/orders-api/transport/${o.id}/trips/${r.body.trips[1].id}/status`, { status: 'Delivered', qty_delivered: 50 });
  assert.equal((await S('Quantity Confirmation')).status, 200); assert.equal((await S('Payment')).status, 409, 'payment gate blocks');
  // payments: role + validation + duplicates
  assert.equal((await OPS.call('POST', `/admin/orders-api/transport/${o.id}/payments`, { amount: 10 })).status, 403, 'only finance may record payments'); const SUP = await mkUser('support_lead'); assert.equal((await SUP.call('POST', `/admin/orders-api/transport/${o.id}/charges`, { amount: 10 })).status, 403, 'role without business/finance cannot change charges');
  assert.equal((await ADM.call('POST', `/admin/orders-api/transport/${o.id}/payments`, { amount: 100 })).status, 409, 'no charges yet'); assert.equal((await ADM.call('POST', `/admin/orders-api/transport/${o.id}/charges`, { amount: 1200000, currency: 'XAF' })).status, 200);
  assert.equal((await ADM.call('POST', `/admin/orders-api/transport/${o.id}/payments`, { amount: 2000000 })).status, 409, 'overpayment');
  r = await ADM.call('POST', `/admin/orders-api/transport/${o.id}/payments`, { amount: 700000, method: 'cash', idempotency_key: 'k1-' + stamp }); assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.remaining, 500000); assert.equal(r.body.payment_status, 'Partial'); assert.match(r.body.receipt_no, /^RC-/);
  assert.equal((await ADM.call('POST', `/admin/orders-api/transport/${o.id}/payments`, { amount: 700000, idempotency_key: 'k1-' + stamp })).status, 409, 'duplicate transaction'); assert.equal((await S('Payment')).status, 200, 'entering Payment ok');
  assert.equal((await S('Completed')).status, 409, 'unpaid balance'); assert.equal((await ADM.call('POST', `/admin/orders-api/transport/${o.id}/payments`, { amount: 500000, method: 'bank_transfer' })).body.payment_status, 'Paid'); assert.equal((await S('Completed')).status, 200);
  const view = (await api('GET', `/customer/transport/orders/${o.id}`, { tok: A })).body.data; assert.equal(view.stage, 'Completed'); assert.equal(view.receipts.length, 2); assert.equal(view.trips.length, 2);
  assert.equal((await api('GET', `/customer/transport/orders/${o.id}/receipts/${view.receipts[0].receipt_no}`, { tok: A })).body.data.total_paid, 1200000); assert.equal((await api('GET', `/customer/transport/orders/${o.id}`, { tok: B })).status, 404); assert.equal((await api('GET', `/customer/transport/orders/${o.id}/receipts/${view.receipts[0].receipt_no}`, { tok: B })).status, 404);
  const inv = (await sql('SELECT amount, paid FROM invoices WHERE id=(SELECT invoice_id FROM transport_orders WHERE id=:i)', { i: o.id }))[0]; assert.equal(Number(inv.paid), 1200000);
  const rep = await api('POST', `/customer/transport/orders/${o.id}/repeat`, { tok: A, body: { scheduled_date: day(10) } }); assert.equal(rep.status, 201, JSON.stringify(rep.body)); assert.equal(rep.body.data.quantity, 30000); assert.equal(rep.body.data.stage, 'Customer Request');
  assert.ok((await api('GET', '/customer/transport/orders?category=fuel_regional', { tok: A })).body.data.meta.total >= 2);
  const bd = (await ADM.call('GET', '/admin/orders-api/business/dashboard')).body; assert.ok(bd.regional_fuel >= 2 && bd.completed_deliveries >= 1 && bd.business_customers >= 1);
});
test('IN-CITY fuel + commodity regional/international + construction partial deliveries', async () => {
  const mk = async (plate, fa = 1) => { const v = await models.Vehicle.create({ plate: plate + stamp, type: 'Tanker', capacity: '10000 L', location: 'Douala', status: 'Available' }); await run('UPDATE vehicles SET fuel_approved=:a, tanker_capacity=10000, fuel_permit_expiry=:p, inspection_expiry=:p WHERE id=:id', { a: fa, p: day(90), id: v.id }); return v; };
  const mkD = async (n, fa = 0) => { const d = await models.Driver.create({ code: n + stamp, name: 'D ' + n, phone: '+23761' + stamp + n.length, licence: n + stamp, rating: 4, status: 'Available' }); await run('UPDATE drivers SET fuel_authorized=:f WHERE id=:i', { f: fa, i: d.id }); return d; };
  const full = async (kind, id, stages, payloads = {}) => { for (const s of stages) { const r = await ADM.call('POST', `/admin/orders-api/transport/${id}/stage`, { stage: s, ...(payloads[s] || {}) }); assert.equal(r.status, 200, `${s}: ${JSON.stringify(r.body)}`); } };
  // in-city fuel (customer: fuel retailer)
  const city = await api('POST', '/customer/transport/orders', { tok: A, body: { category: 'fuel_city', fuel_type: 'Petrol', loading_location: 'Bonaberi depot', pickup: 'Bonaberi depot', dropoff: 'Akwa Total station', quantity: 5000, unit: 'L', scheduled_date: day(2) } }); assert.equal(city.status, 201, JSON.stringify(city.body)); const cid = city.body.data.id;
  const tk = await mk('TK-C'); const dr = await mkD('CF', 1);
  await full('t', cid, ['Order Confirmation'], {}); await full('t', cid, ['Local Tanker Allocation', 'Driver Assignment'], { 'Local Tanker Allocation': { vehicle_id: tk.id }, 'Driver Assignment': { driver_id: dr.id } });
  let r = await ADM.call('POST', `/admin/orders-api/transport/${cid}/trips`, { qty_loaded: 5000 }); const tid = r.body.trips[0].id; await full('t', cid, ['Loading']); for (const s of ['Dispatched']) await ADM.call('POST', `/admin/orders-api/transport/${cid}/trips/${tid}/status`, { status: s }); await full('t', cid, ['Dispatch', 'Local Delivery'].slice(0, 1));
  assert.equal((await ADM.call('POST', `/admin/orders-api/transport/${cid}/trips/${tid}/status`, { status: 'Delivered', qty_delivered: 5000 })).status, 200); assert.equal((await ADM.call('POST', `/admin/orders-api/transport/${cid}/stage`, { stage: 'Local Delivery' })).status, 200);
  await ADM.call('POST', `/admin/orders-api/transport/${cid}/charges`, { amount: 150000 }); await ADM.call('POST', `/admin/orders-api/transport/${cid}/payments`, { amount: 150000, method: 'bank_transfer' }); await full('t', cid, ['Delivery Confirmation', 'Payment', 'Completed']);
  assert.equal((await ADM.call('GET', `/admin/orders-api/transport/${cid}`)).body.stage, 'Completed');
  // commodity trader: regional + international
  await api('PUT', '/customer/business/profile', { tok: B, body: { category: 'commodity_trader', business_name: 'Grain Traders', reg_no: 'RC/YDE/2019/B/777', payment_terms: 'Prepaid' } });
  const com = await api('POST', '/customer/transport/orders', { tok: B, body: { category: 'commodity_regional', commodity_type: 'Food grains', pickup: 'Maroua silo', dropoff: 'Yaoundé market', quantity: 20, unit: 'ton', scheduled_date: day(3) } }); assert.equal(com.status, 201, JSON.stringify(com.body)); const mid = com.body.data.id;
  const tr1 = await models.Vehicle.create({ plate: 'TR-M' + stamp, type: 'Truck', capacity: '20 t', location: 'Maroua', status: 'Available' }); const dd = await mkD('CM');
  await full('t', mid, ['Cargo Details']); assert.equal((await ADM.call('POST', `/admin/orders-api/transport/${mid}/stage`, { stage: 'Quotation' })).status, 409, 'quotation needs amount'); await ADM.call('POST', `/admin/orders-api/transport/${mid}/charges`, { amount: 400000 });
  await full('t', mid, ['Quotation', 'Booking Approval', 'Vehicle/Container Allocation', 'Loading'], { 'Vehicle/Container Allocation': { vehicle_id: tr1.id }, Loading: { driver_id: dd.id } });
  r = await ADM.call('POST', `/admin/orders-api/transport/${mid}/trips`, { qty_loaded: 20 }); assert.equal(r.status, 201, JSON.stringify(r.body)); const t2 = r.body.trips[0].id; await ADM.call('POST', `/admin/orders-api/transport/${mid}/trips/${t2}/status`, { status: 'Dispatched' }); await full('t', mid, ['Dispatch', 'Transit']);
  await ADM.call('POST', `/admin/orders-api/transport/${mid}/trips/${t2}/status`, { status: 'Delivered', qty_delivered: 20 }); await ADM.call('POST', `/admin/orders-api/transport/${mid}/payments`, { amount: 400000 }); await full('t', mid, ['Unloading', 'Delivery Confirmation', 'Payment', 'Completed']);
  const intl = await api('POST', '/customer/transport/orders', { tok: B, body: { category: 'commodity_international', direction: 'export', commodity_type: 'Raw materials', origin_country: 'Cameroon', destination_country: 'Nigeria', method: 'road', pickup: 'Douala', dropoff: 'Lagos', quantity: 40, unit: 'ton', scheduled_date: day(9), counterparty: 'Lagos Buyer Ltd', cargo_value: 50000, currency: 'USD', hs_code: '2601' } }); assert.equal(intl.status, 201, JSON.stringify(intl.body)); assert.ok(intl.body.data.trade_order.ref.startsWith('EXP-'), 'integrated with the import/export workflow');
  const link = (await api('GET', `/customer/trade/orders/${intl.body.data.trade_order.id}`, { tok: B })); assert.equal(link.status, 200); assert.equal(link.body.data.booking.number.startsWith('BKG-'), true, 'same booking/shipment pipeline');
  const iid = intl.body.data.id; await ADM.call('POST', `/admin/orders-api/transport/${iid}/charges`, { amount: 900000 }); await full('t', iid, ['Cargo Details', 'Quotation', 'Booking Approval', 'Vehicle/Container Allocation'], {});
  const iv = await models.Vehicle.create({ plate: 'TR-I' + stamp, type: 'Truck', capacity: '40 t', location: 'Douala', status: 'Available' });
  const dd2 = await mkD('CI'); await full('t', iid, ['Loading']); const tr3 = await ADM.call('POST', `/admin/orders-api/transport/${iid}/trips`, { qty_loaded: 40, vehicle_id: iv.id, driver_id: dd2.id }); assert.equal(tr3.status, 201, JSON.stringify(tr3.body)); const t3 = tr3.body.trips[0].id; await ADM.call('POST', `/admin/orders-api/transport/${iid}/trips/${t3}/status`, { status: 'Dispatched' });
  r = await ADM.call('POST', `/admin/orders-api/transport/${iid}/stage`, { stage: 'Dispatch' }); assert.equal(r.status, 409); assert.match(r.body.message, /linked international order/);
  // construction partial delivery
  await api('PUT', '/customer/business/profile', { tok: A, body: { category: 'construction_company', business_name: 'BuildCo', reg_no: 'RC/DLA/2018/B/55', payment_terms: 'Net 7' } });
  const con = await api('POST', '/customer/transport/orders', { tok: A, body: { category: 'construction', material: 'Cement', vehicle_type: 'Heavy truck', pickup: 'Figuil plant', dropoff: 'Site Bastos', quantity: 100, unit: 'bags', scheduled_date: day(2) } }); assert.equal(con.status, 201, JSON.stringify(con.body)); const kid = con.body.data.id;
  const cv = await models.Vehicle.create({ plate: 'TR-K' + stamp, type: 'Heavy truck', capacity: '20 t', location: 'Douala', status: 'Available' }); const cd = await mkD('CK'); await ADM.call('POST', `/admin/orders-api/transport/${kid}/charges`, { amount: 300000 });
  await full('t', kid, ['Material Confirmation', 'Quotation', 'Vehicle Allocation', 'Loading'], { 'Vehicle Allocation': { vehicle_id: cv.id }, Loading: { driver_id: cd.id } });
  const a1 = (await ADM.call('POST', `/admin/orders-api/transport/${kid}/trips`, { qty_loaded: 60 })).body.trips[0].id; await ADM.call('POST', `/admin/orders-api/transport/${kid}/trips/${a1}/status`, { status: 'Dispatched' }); await full('t', kid, ['Dispatch']);
  await ADM.call('POST', `/admin/orders-api/transport/${kid}/trips/${a1}/status`, { status: 'Delivered', qty_delivered: 60 }); await full('t', kid, ['Site Delivery', 'Quantity Confirmation', 'Partial or Full Delivery']);
  assert.equal((await ADM.call('POST', `/admin/orders-api/transport/${kid}/stage`, { stage: 'Payment' })).status, 409, 'remaining 40 bags'); let kv = (await ADM.call('GET', `/admin/orders-api/transport/${kid}`)).body; assert.equal(kv.remaining_qty, 40);
  assert.equal((await ADM.call('POST', `/admin/orders-api/transport/${kid}/trips`, { qty_loaded: 50 })).status, 409, 'exceeds ordered'); const a2 = (await ADM.call('POST', `/admin/orders-api/transport/${kid}/trips`, { qty_loaded: 40 })).body.trips[1].id;
  for (const s of ['Dispatched']) await ADM.call('POST', `/admin/orders-api/transport/${kid}/trips/${a2}/status`, { status: s }); await ADM.call('POST', `/admin/orders-api/transport/${kid}/trips/${a2}/status`, { status: 'Delivered', qty_delivered: 40 });
  await full('t', kid, ['Payment']); await ADM.call('POST', `/admin/orders-api/transport/${kid}/payments`, { amount: 300000, method: 'card' }); await full('t', kid, ['Completed']); kv = (await ADM.call('GET', `/admin/orders-api/transport/${kid}`)).body; assert.equal(kv.stage, 'Completed'); assert.equal(kv.trips.length, 2); assert.equal(kv.delivered_qty, 100);
});
test('INDIVIDUAL cash transaction: walk-in, partial payment, receipt, audit', async () => {
  const body = { category: 'cash', walk_in_name: 'Walk-in Client', walk_in_phone: '+237677000111', cargo_description: 'Furniture', pickup: 'Mboppi', dropoff: 'Bonamoussadi', quantity: 3, unit: 'items', scheduled_date: day(1) };
  let r = await ADM.call('POST', '/admin/orders-api/transport', { ...body, walk_in_name: '' }); assert.equal(r.status, 422); r = await ADM.call('POST', '/admin/orders-api/transport', body); assert.equal(r.status, 201, JSON.stringify(r.body)); const id = r.body.id;
  const S = (stage, extra = {}) => ADM.call('POST', `/admin/orders-api/transport/${id}/stage`, { stage, ...extra }); assert.equal((await S('Transportation Charges')).status, 409, 'no charges yet'); await ADM.call('POST', `/admin/orders-api/transport/${id}/charges`, { amount: 25000 }); assert.equal((await S('Transportation Charges')).status, 200);
  assert.equal((await S('Payment Recording')).status, 409, 'creating the transaction is not payment'); assert.equal((await ADM.call('GET', `/admin/orders-api/transport/${id}`)).body.pay_status, 'Unpaid');
  r = await ADM.call('POST', `/admin/orders-api/transport/${id}/payments`, { amount: 10000, method: 'cash' }); assert.equal(r.status, 201); assert.equal(r.body.remaining, 15000); assert.ok(r.body.received_by); assert.equal(r.body.customer, 'Walk-in Client'); assert.equal((await S('Payment Recording')).status, 200);
  const v = await models.Vehicle.create({ plate: 'TR-C' + stamp, type: 'Pickup', capacity: '1 t', location: 'Douala', status: 'Available' }); const d = await models.Driver.create({ code: 'CD' + stamp, name: 'Cash Driver', phone: '+237611111119', licence: 'C' + stamp, rating: 4, status: 'Available' });
  assert.equal((await S('Vehicle Assignment', { vehicle_id: v.id })).status, 200); assert.equal((await S('Pickup', { driver_id: d.id })).status, 200);
  const trip = (await ADM.call('POST', `/admin/orders-api/transport/${id}/trips`, { qty_loaded: 3 })).body.trips[0].id; await ADM.call('POST', `/admin/orders-api/transport/${id}/trips/${trip}/status`, { status: 'Dispatched' }); assert.equal((await S('Transit')).status, 200); await ADM.call('POST', `/admin/orders-api/transport/${id}/trips/${trip}/status`, { status: 'Delivered', qty_delivered: 3 });
  { const [lk] = await sql('SELECT s.number, s.status ss, d.status ds FROM transport_trips t JOIN shipments s ON s.id=t.shipment_id JOIN dispatches d ON d.id=t.dispatch_id WHERE t.id=:i', { i: trip }); assert.ok(lk, 'trip is linked to a shipment and dispatch'); assert.equal(lk.ss, 'Delivered'); assert.equal(lk.ds, 'Completed'); assert.match(lk.number, /^BTS-/); }
  assert.equal((await S('Delivery')).status, 200); assert.equal((await S('Receipt')).status, 200); assert.equal((await S('Completed')).status, 409, 'balance outstanding'); await ADM.call('POST', `/admin/orders-api/transport/${id}/payments`, { amount: 15000 }); assert.equal((await S('Completed')).status, 200);
  const hist = (await ADM.call('GET', `/admin/orders-api/transport/${id}`)).body.timeline; assert.ok(hist.some((h) => /Payment RC-/.test(h.note)) && hist.every((h) => 'by_user' in h), 'payments audited with responsible user');
  const rows = await sql('SELECT received_by FROM cash_receipts WHERE order_id=:i', { i: id }); assert.ok(rows.length === 2 && rows.every((x) => x.received_by));
  assert.equal((await ADM.call('GET', '/admin/orders-api/transport?category=cash')).body.meta.total >= 1, true); assert.equal((await api('GET', '/customer/transport/orders', { tok: B })).body.data.items.every((o) => o.category !== 'cash' || o.walk_in_name == null), true);
  assert.equal((await ADM.call('POST', '/admin/orders-api/business/customers', { business_name: 'Station X', category: 'fuel_retailer', reg_no: 'RC/X/1/2', payment_terms: 'Net 30' })).status, 201); assert.equal((await ADM.call('POST', '/admin/orders-api/business/customers', { business_name: 'S', category: 'bogus' })).status, 422);
  assert.equal((await ADM.call('GET', '/admin/orders-api/business/customers')).body.items.length >= 1, true);
  const nobody = await fetch(`${base}/admin/orders-api/transport`, { redirect: 'manual', headers: { accept: 'application/json' } }); assert.ok([302, 401, 403].includes(nobody.status));
});

test('admin screens render real data with working actions for every new menu entry', async () => {
  const pages = { trade: ['import-orders', 'export-orders', 'import-documentation', 'export-documentation', 'freight-bookings', 'customs-declaration', 'customs-clearance', 'international-transit', 'ie-shipments'], business: ['business-customers', 'business-categories', 'transport-orders', 'fuel-regional', 'fuel-city', 'commodity', 'construction', 'cash-transactions'] };
  for (const [m, list] of Object.entries(pages)) for (const s of list) { const r = await ADM.req(`/admin/${m}/${s}`, { headers: { accept: 'text/html' } }); const h = await r.text(); assert.equal(r.status, 200, `${m}/${s}`); assert.ok(h.includes('class="tbl"'), `${m}/${s} table`); }
  const h = await (await ADM.req('/admin/trade/import-orders', { headers: { accept: 'text/html' } })).text(); assert.ok(h.includes('IMP-') && h.includes('data-ops'), 'real order rows with action buttons');
  const sb = h; assert.ok(sb.includes('Export Management') && sb.includes('Other Business Customers'), 'sidebar entries');
  const cat = await (await ADM.req('/admin/business/business-categories', { headers: { accept: 'text/html' } })).text(); assert.ok(cat.includes('Regional fuel transportation'));
  const sup = await mkUser('support_lead'); assert.equal((await sup.req('/admin/trade/import-orders', { headers: { accept: 'text/html' } })).status, 403, 'role without module access');
});

test('fuel compliance entry: validation, role check, and eligibility reflected in allocation', async () => {
  const v = await models.Vehicle.create({ plate: 'CMP-' + stamp, type: 'Tanker', capacity: '20000 L', location: 'Douala', status: 'Available' });
  let r = await ADM.call('POST', `/admin/orders-api/compliance/vehicle/${v.id}`, { fuel_approved: '1', tanker_capacity: 20000, fuel_permit_expiry: 'bad', inspection_expiry: day(30) }); assert.equal(r.status, 422);
  r = await ADM.call('POST', `/admin/orders-api/compliance/vehicle/${v.id}`, { fuel_approved: '1' }); assert.equal(r.status, 422, 'approval needs capacity and dates');
  assert.equal((await (await mkUser('hr_manager')).call('POST', `/admin/orders-api/compliance/vehicle/${v.id}`, { fuel_approved: '0' })).status, 403);
  r = await ADM.call('POST', `/admin/orders-api/compliance/vehicle/${v.id}`, { fuel_approved: '1', tanker_capacity: 20000, fuel_permit_expiry: day(60), inspection_expiry: day(30) }); assert.equal(r.status, 200); assert.equal(r.body.fuel_approved, true);
  const d = await models.Driver.create({ code: 'CMD' + stamp, name: 'Comp Driver', phone: '+237611111120', licence: 'CM' + stamp, rating: 4, status: 'Available' });
  assert.equal((await ADM.call('POST', `/admin/orders-api/compliance/driver/${d.id}`, { fuel_authorized: '1' })).body.fuel_authorized, true);
  assert.equal((await ADM.call('POST', '/admin/orders-api/compliance/vehicle/999999', {})).status, 404);
  const html = await (await ADM.req('/admin/business/fuel-compliance', { headers: { accept: 'text/html' } })).text(); assert.ok(html.includes('CMP-' + stamp) && html.includes('Eligible'));
});

test('integrations: customs gateway submit + webhook, email + SMS channels (local stub servers)', async () => {
  const seen = { customs: [], sms: [] }; const gw = http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { const j = JSON.parse(b || '{}'); (req.url === '/sms' ? seen.sms : seen.customs).push({ j, auth: req.headers.authorization }); res.setHeader('content-type', 'application/json'); if (req.url === '/fail') { res.statusCode = 500; return res.end('{"message":"boom"}'); } res.end(JSON.stringify({ reference: 'GW-' + (seen.customs.length || 1) })); }); });
  await new Promise((r) => gw.listen(0, '127.0.0.1', r)); const gp = gw.address().port;
  const Mail = require('../../src/utils/mailer'); const sent = []; const realSend = Mail.send; Mail.send = async (m) => { sent.push(m); return true; };
  try {
    // a declaration to work with
    const o = await api('POST', '/customer/trade/orders', { tok: A, body: importBody({ category: 'general', hs_code: '', description: 'Integration goods', quantity: 11, destination_address: 'Douala IT' }) }); assert.equal(o.status, 201, JSON.stringify(o.body));
    const oid = o.body.data.id; await ADM.call('POST', `/admin/orders-api/trade/${oid}/stage`, { stage: 'Document Verification' });
    for (const d of (await ADM.call('GET', `/admin/orders-api/trade/${oid}`)).body.required_documents) { await upload(`/customer/trade/orders/${oid}/documents`, A, { doc_type: d.id }); }
    for (const d of (await ADM.call('GET', `/admin/orders-api/trade/${oid}`)).body.documents) await ADM.call('POST', `/admin/orders-api/documents/${d.id}/verify`, { status: 'Approved' });
    assert.equal((await ADM.call('POST', `/admin/orders-api/trade/${oid}/stage`, { stage: 'Import Order Approved' })).status, 200);
    const cu = (await ADM.call('POST', `/admin/orders-api/trade/${oid}/customs`, { kind: 'import' })).body; const row = (await sql('SELECT id FROM customs_declarations WHERE number=:n', { n: cu.number }))[0];
    delete process.env.CUSTOMS_API_URL; let r = await ADM.call('POST', `/admin/orders-api/customs/${row.id}/submit`, {}); assert.equal(r.status, 409, 'unconfigured gateway is refused, not faked'); assert.match(r.body.message, /No customs gateway is configured/);
    process.env.CUSTOMS_API_URL = `http://127.0.0.1:${gp}/fail`; r = await ADM.call('POST', `/admin/orders-api/customs/${row.id}/submit`, {}); assert.equal(r.status, 502, 'gateway error surfaced'); assert.equal((await sql('SELECT external_ref FROM customs_declarations WHERE id=:i', { i: row.id }))[0].external_ref, null);
    process.env.CUSTOMS_API_URL = `http://127.0.0.1:${gp}/declare`; process.env.CUSTOMS_API_TOKEN = 'tok123'; r = await ADM.call('POST', `/admin/orders-api/customs/${row.id}/submit`, {}); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.match(r.body.external_ref, /^GW-/);
    assert.equal(seen.customs.at(-1).auth, 'Bearer tok123'); assert.equal(seen.customs.at(-1).j.number, cu.number); assert.equal((await ADM.call('POST', `/admin/orders-api/customs/${row.id}/submit`, {})).status, 409, 'no double submit');
    // webhook
    const hook = (b, secret) => fetch(`${base}/api/v1/webhooks/customs`, { method: 'POST', headers: { 'content-type': 'application/json', ...(secret ? { 'x-customs-secret': secret } : {}) }, body: JSON.stringify(b) });
    process.env.CUSTOMS_WEBHOOK_SECRET = 's3cret-' + stamp; assert.equal((await hook({ number: cu.number, status: 'In Progress' })).status, 401); assert.equal((await hook({ number: cu.number, status: 'In Progress' }, 'wrong')).status, 401);
    assert.equal((await hook({ number: cu.number, status: 'Cleared' }, process.env.CUSTOMS_WEBHOOK_SECRET)).status, 409, 'flow rules apply to callbacks'); assert.equal((await hook({ reference: r.body.external_ref, status: 'In Progress', charges: 12000, currency: 'XAF' }, process.env.CUSTOMS_WEBHOOK_SECRET)).status, 200);
    assert.equal((await hook({ number: cu.number, status: 'Cleared', notes: 'Duties paid' }, process.env.CUSTOMS_WEBHOOK_SECRET)).status, 200); assert.equal((await hook({ number: 'NOPE' }, process.env.CUSTOMS_WEBHOOK_SECRET)).status, 404);
    const c1 = (await api('GET', `/customer/customs`, { tok: A })).body.data.items.find((x) => x.number === cu.number); assert.equal(c1.status, 'Cleared'); assert.equal(c1.charges, 12000);
    // email + SMS channels
    process.env.SMS_GATEWAY_URL = `http://127.0.0.1:${gp}/sms`; sent.length = 0; seen.sms.length = 0;
    await X.notify(custA.id, 'customs', 'Channel test', 'Hello customer', {}); await new Promise((r2) => setTimeout(r2, 300));
    assert.equal(sent.length, 1, 'email sent'); assert.match(sent[0].subject, /Channel test/); assert.match(sent[0].to, /@example\.com$/); assert.equal(seen.sms.length, 1, 'SMS sent via gateway'); assert.match(seen.sms[0].j.text, /Channel test/);
    process.env.NOTIFY_EMAIL = 'off'; process.env.NOTIFY_SMS = 'off'; sent.length = 0; seen.sms.length = 0; await X.notify(custA.id, 'customs', 'Muted', 'x', {}); assert.equal(sent.length + seen.sms.length, 0, 'channels can be switched off');
    assert.ok((await api('GET', '/customer/notifications', { tok: A })).body.data.items.some((n) => n.title === 'Muted'), 'in-app always recorded');
  } finally { Mail.send = realSend; for (const k of ['CUSTOMS_API_URL', 'CUSTOMS_API_TOKEN', 'CUSTOMS_WEBHOOK_SECRET', 'SMS_GATEWAY_URL', 'NOTIFY_EMAIL', 'NOTIFY_SMS']) delete process.env[k]; gw.close(); }
});

test('Smart Warehouse: receipt created at the warehouse stage has a line item and follows the container', async () => {
  await run("INSERT INTO warehouses (code, name, reg_status, created_at, updated_at) VALUES (:c,:n,'Active',:t,:t)", { c: 'WL' + stamp, n: 'Line WH ' + stamp, t: new Date() });
  const o = await api('POST', '/customer/trade/orders', { tok: A, body: importBody({ category: 'general', hs_code: '', description: 'Line item goods', quantity: 37, transport_method: 'sea', load_type: 'LCL', port_loading: 'Shanghai', port_discharge: 'Douala', destination_address: 'Douala WH test' }) }); assert.equal(o.status, 201, JSON.stringify(o.body)); const id = o.body.data.id;
  await run("UPDATE trade_orders SET stage='Cargo Pickup' WHERE id=:i", { i: id });
  const r = await ADM.call('POST', `/admin/orders-api/trade/${id}/stage`, { stage: 'Origin Warehouse Receiving' }); assert.equal(r.status, 200, JSON.stringify(r.body));
  const [rc] = await sql('SELECT * FROM wms_receipts WHERE po_ref=:p', { p: o.body.data.booking.number }); assert.ok(rc, 'receipt created'); assert.equal(Number(rc.expected_total), 37);
  const items = await sql('SELECT i.expected_qty, p.sku, p.name, p.customer_id FROM wms_receipt_items i JOIN wms_products p ON p.id=i.product_id WHERE i.receipt_id=:r', { r: rc.id }); assert.equal(items.length, 1, 'one line item'); assert.equal(Number(items[0].expected_qty), 37); assert.equal(items[0].name, 'Line item goods'); assert.match(items[0].sku, /^FRT-IMP-/); assert.ok(items[0].customer_id);
  assert.ok((await ADM.call('GET', `/admin/orders-api/trade/${id}`)).body.timeline.some((t) => /Smart Warehouse receipt RCV/.test(t.note || '')), 'history records the receipt');
  await run("UPDATE trade_orders SET stage='Packaging and Container Handling' WHERE id=:i", { i: id }); await run("UPDATE bookings SET status='Approved' WHERE number=:n", { n: o.body.data.booking.number });
  assert.equal((await ADM.call('POST', `/admin/orders-api/trade/${id}/container`, { container_no: 'WLCU1234567', container_type: 'GP', container_size: '20' })).status, 200);
  const [rc2] = await sql('SELECT container_no, container_id FROM wms_receipts WHERE id=:i', { i: rc.id }); assert.equal(rc2.container_no, 'WLCU1234567'); assert.ok(rc2.container_id, 'receipt linked to the container record');
  assert.equal((await sql('SELECT id FROM wms_receipt_items WHERE receipt_id=:r', { r: rc.id })).length, 1, 'no duplicate items');
  await run('DELETE FROM wms_receipt_items WHERE receipt_id=:r', { r: rc.id }); await run('DELETE FROM wms_receipts WHERE id=:r', { r: rc.id }); await run("DELETE FROM wms_products WHERE sku LIKE 'FRT-%'"); await run("DELETE FROM warehouses WHERE code=:c", { c: 'WL' + stamp });
});
test('jurisdiction document rules: admin-editable require/waive, toggle, role check', async () => {
  const country = 'Rulestan' + stamp; const base = importBody({ category: 'general', hs_code: '', destination_country: country, description: 'Rule goods', quantity: 3 });
  const need = async () => { const o = await api('POST', '/customer/trade/orders', { tok: A, body: { ...base, quantity: 3 + Math.floor(Math.random() * 1000) } }); assert.equal(o.status, 201, JSON.stringify(o.body)); return o.body.data.required_documents.map((d) => d.id); };
  const before = await need(); assert.ok(!before.includes('insurance_certificate') && before.includes('packing_list'));
  assert.equal((await ADM.call('POST', '/admin/orders-api/rules', { jurisdiction: country, doc_type: 'bogus', action: 'require' })).status, 422);
  assert.equal((await (await mkUser('support_lead')).call('POST', '/admin/orders-api/rules', { jurisdiction: country, doc_type: 'insurance_certificate', action: 'require' })).status, 403);
  assert.equal((await ADM.call('POST', '/admin/orders-api/rules', { jurisdiction: country, direction: 'import', doc_type: 'insurance_certificate', action: 'require', note: 'Local rule ref 12/2026' })).status, 201);
  assert.equal((await ADM.call('POST', '/admin/orders-api/rules', { jurisdiction: country, doc_type: 'packing_list', action: 'waive' })).status, 201);
  const after = await need(); assert.ok(after.includes('insurance_certificate') && !after.includes('packing_list'), 'rules applied');
  const fo = (await api('GET', `/trade/freight-options?category=general&direction=import&destination_country=${country}`)).body.data; assert.ok(fo[0].required_documents.some((d) => d.id === 'insurance_certificate'));
  const fo2 = (await api('GET', '/trade/freight-options?category=general&direction=import&destination_country=Elsewhere')).body.data; assert.ok(!fo2[0].required_documents.some((d) => d.id === 'insurance_certificate'), 'other jurisdictions unaffected');
  const rules = await sql('SELECT id FROM document_rules WHERE jurisdiction=:j', { j: country }); for (const r of rules) assert.equal((await ADM.call('POST', `/admin/orders-api/rules/${r.id}/toggle`, {})).body.active, false);
  assert.deepEqual((await need()).sort(), before.sort(), 'disabled rules no longer apply');
  const html = await (await ADM.req('/admin/trade/document-rules', { headers: { accept: 'text/html' } })).text(); assert.ok(html.includes('Document Requirements by Jurisdiction'));
  const listed = (await ADM.call('GET', '/admin/ie-api/document-requirements?country=' + country)).body.data.rows; assert.ok(listed.some((r) => String(r.note).includes('Local rule ref')), 'rules are listed by the requirements API');
});
