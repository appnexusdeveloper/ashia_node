'use strict';
// Business customers: editable categories, contacts, billing/delivery addresses, documents (upload + verify), reminders, routes registered.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
const X = require('../../src/services/OrderEngine');
const BX = require('../../src/services/BusinessExtras');

const stamp = Date.now().toString().slice(-7); const u = { id: null };
const run = (q, r = {}) => models.sequelize.query(q, { replacements: r });
const mk = async (n) => { const code = `BX-${stamp}${n}`; await run("INSERT INTO customers (code, name, kyc_status, status, created_at, updated_at) VALUES (:c,:n,'Pending','Active',:t,:t)", { c: code, n: `Biz ${n}`, t: new Date() }); const id = (await X.one('SELECT id FROM customers WHERE code=:c', { c: code })).id; await X.saveProfile(id, { category: 'construction_company', business_name: `Build ${n}`, reg_no: `RC/X/${stamp}${n}`, payment_terms: 'Net 30' }); return id; };
const fe = (re) => (e) => re.test(`${e.message} ${JSON.stringify(e.errors || e.fieldErrors || {})}`);
let server;
test.after(async () => { if (server) server.close(); await models.sequelize.close(); });

test('categories are seeded, editable, can be added and deactivated (inactive blocks new profiles)', async () => {
  const list = await BX.listCategories(); assert.ok(list.length >= 8);
  const row = list.find((c) => c.code === 'construction_company');
  const upd = await BX.saveCategory(row.id, { label: 'Construction firm', required_docs: 'Trade licence', pricing_rule: 'Per ton', tax_rule: 'VAT 19.25%', credit_policy: 'Net 30 max', default_credit_limit: 5000, default_credit_days: 30, transport_category: 'construction', active: 1 });
  assert.equal(upd.label, 'Construction firm'); assert.equal(X.C.BUSINESS_TYPES.construction_company, 'Construction firm');
  await assert.rejects(BX.saveCategory(row.id, { label: 'X' }), fe(/required/));
  await assert.rejects(BX.saveCategory(row.id, { label: 'Yy', parent_code: 'construction_company' }), fe(/own parent/));
  const sub = await BX.saveCategory(0, { label: 'Road contractor', parent_code: 'construction_company', transport_category: 'construction' });
  assert.equal(sub.code, 'road_contractor'); assert.deepEqual(X.C.ALLOWED.road_contractor, ['construction']);
  await assert.rejects(BX.saveCategory(0, { label: 'Road contractor' }), fe(/already exists/));
  const c = { id: await mk(9) };
  await BX.saveCategory(sub.id, { label: 'Road contractor', transport_category: 'construction', active: 0 });
  await assert.rejects(X.saveProfile(c.id, { category: 'road_contractor', business_name: 'Roads Ltd', reg_no: `RC/R/${stamp}`, payment_terms: 'Prepaid' }), fe(/inactive/));
  await BX.saveCategory(sub.id, { label: 'Road contractor', transport_category: 'construction', active: 1 });
});

test('contacts: multiple, one primary, validated, soft-deleted', async () => {
  const c = await mk(1);
  await BX.saveContact(c, 0, { name: 'Alice', phone: '+237677000001', is_primary: 1 }, u);
  const l = await BX.saveContact(c, 0, { name: 'Bob', email: 'bob@acme.cm', is_primary: '1' }, u); assert.equal(l.length, 2); assert.equal(l.filter((x) => x.is_primary).length, 1); assert.equal(l[0].name, 'Bob');
  await assert.rejects(BX.saveContact(c, 0, { name: 'Zed', email: 'bad' }, u), fe(/valid email/)); await assert.rejects(BX.saveContact(c, 0, { name: 'Zed' , phone: '12'}, u), fe(/phone/i));
  assert.equal((await BX.deleteContact(c, l[0].id, u)).length, 1);
});

test('addresses: billing and delivery, one default per type', async () => {
  const c = await mk(2);
  await BX.saveAddress(c, 0, { kind: 'billing', line1: 'Rue 1 Akwa', city: 'Douala', is_default: 1 }, u);
  await BX.saveAddress(c, 0, { kind: 'delivery', line1: 'Depot Bonaberi', city: 'Douala', is_default: 1 }, u);
  const l = await BX.saveAddress(c, 0, { kind: 'delivery', line1: 'Site Kribi', city: 'Kribi', is_default: 1 }, u);
  assert.equal(l.filter((a) => a.kind === 'delivery' && a.is_default).length, 1); assert.equal(l.filter((a) => a.kind === 'billing').length, 1);
  await assert.rejects(BX.saveAddress(c, 0, { kind: 'postal', line1: 'x1234' }, u), fe(/billing or delivery/));
});

test('documents: upload, verify, reject needs reason, expiry reminders', async () => {
  const c = await mk(3); const exp = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
  await assert.rejects(BX.addDocument(c, { doc_type: 'Nope' }, null, u), fe(/doc_type/));
  await assert.rejects(BX.addDocument(c, { doc_type: 'Insurance' }, null, u), fe(/Upload a file/));
  await assert.rejects(BX.addDocument(c, { doc_type: 'Insurance' }, { originalname: 'a.exe', buffer: Buffer.from('x') }, u), fe(/PDF/));
  const l = await BX.addDocument(c, { doc_type: 'Trade licence', number: 'TL-1', expires_on: exp }, { originalname: 'tl.pdf', buffer: Buffer.from('%PDF-1.4') }, u);
  assert.equal(l[0].status, 'Pending'); assert.equal(l[0].file_name, 'tl.pdf'); assert.ok((await BX.documentFile(l[0].id)).file_path);
  const r = await BX.reminders(14); assert.ok(r.documents.some((d) => d.id === l[0].id));
  await assert.rejects(BX.verifyDocument(l[0].id, { status: 'Rejected' }, u), fe(/reason/));
  assert.equal((await BX.verifyDocument(l[0].id, { status: 'Verified' }, u))[0].status, 'Verified');
  const d = await require('../../src/services/BusinessAccounts').detail(c); assert.equal(d.documents.length, 1); assert.ok(d.audit.some((a) => a.action === 'document_verified'));
  assert.ok((await BX.sendReminders()).documents >= 1);
});

test('new routes are registered and require login', async () => {
  server = app.listen(0); await new Promise((r) => server.once('listening', r)); const base = `http://127.0.0.1:${server.address().port}`;
  for (const p of ['/admin/orders-api/business/categories', '/admin/orders-api/business/customers/1/contacts', '/admin/orders-api/business/customers/1/addresses', '/admin/orders-api/business/customers/1/documents', '/admin/orders-api/business/reminders', '/admin/orders-api/business/reports']) {
    const res = await fetch(base + p, { redirect: 'manual', headers: { accept: 'application/json' } }); assert.notEqual(res.status, 404, p); assert.ok([302, 401, 403].includes(res.status), `${p} -> ${res.status}`);
  }
});

test('extra order-form fields per category are exposed and enforced on orders', async () => {
  const c = await mk(7); const row = (await BX.listCategories()).find((r) => r.code === 'construction_company');
  await assert.rejects(BX.saveCategory(row.id, { label: row.label, order_fields: 'Site code | bogus' }), fe(/Field type/));
  await BX.saveCategory(row.id, { label: row.label, transport_category: 'construction', order_fields: 'Site code | text | 1\nSite type | select | 0 | Road,Bridge' });
  const map = await BX.orderFieldMap(); assert.deepEqual(map.construction_company.map((f) => f.n), ['x_site_code', 'x_site_type']);
  assert.match(BX.fieldsText((await BX.listCategories()).find((r) => r.code === 'construction_company').order_fields), /Site code \| text \| 1/);
  const base = { category: 'construction', pickup: 'Douala', dropoff: 'Yaounde', scheduled_date: new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10), quantity: 5, unit: 'ton', material: 'Cement' };
  await assert.rejects(X.createTransport(c, base, null), fe(/Site code is required/));
  await assert.rejects(X.createTransport(c, { ...base, x_site_code: 'S1', x_site_type: 'Tunnel' }, null), fe(/must be one of/));
  assert.ok((await X.createTransport(c, { ...base, x_site_code: 'S1', x_site_type: 'Road' }, null)).ref);
  await BX.saveCategory(row.id, { label: row.label, order_fields: '' });
  assert.ok((await X.createTransport(c, base, null)).ref, 'clearing the extra fields removes the requirement');
});

test('daily reminders run once per day', async () => {
  await mk(8); const first = await BX.dailyReminders(); assert.ok(first && 'documents' in first); assert.equal(await BX.dailyReminders(), null);
});

test('module report totals orders, revenue and receivables by category and customer', async () => {
  const c = await mk(11); await X.saveProfile(c, { category: 'construction_company', business_name: 'Rep Build', reg_no: `RC/REP/${stamp}`, payment_terms: 'Net 30' });
  const o = await X.createTransport(c, { category: 'construction', pickup: 'Douala', dropoff: 'Yaounde', scheduled_date: new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10), quantity: 5, unit: 'ton', material: 'Cement' }, null);
  await run('UPDATE transport_orders SET amount=1000, paid_amount=250 WHERE ref=:r', { r: o.ref });
  const r = await BX.report(); const cat = r.by_category.find((x) => x.category === 'construction'); assert.ok(cat && cat.orders >= 1 && cat.outstanding >= 750);
  assert.ok(r.receivables.some((x) => x.customer_id === c && x.outstanding === 750)); assert.ok('linked_to_shipments' in r.trips);
});
