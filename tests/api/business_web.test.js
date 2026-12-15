'use strict';
// Logged-in admin session: business categories / customers screens and the modal actions (JSON + multipart upload).
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
const X = require('../../src/services/OrderEngine');

let server; let base; let csrf; const jar = {}; const stamp = Date.now().toString().slice(-7);
const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
async function req(path, opts = {}) {
  const res = await fetch(base + path, { redirect: 'manual', ...opts, headers: { cookie: cookies(), ...(opts.headers || {}) } });
  for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
  return res;
}
const token = (h) => (/name="_token" value="([^"]+)"/.exec(h) || [])[1];
const post = (p, body) => req(p, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
const api = (p, body) => req(p, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', accept: 'application/json', 'x-csrf-token': csrf } });

test.before(async () => {
  await models.sequelize.authenticate(); await require('../../src/middleware/session').init();
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  let html = await (await req('/login')).text();
  await post('/login', new URLSearchParams({ _token: token(html), email: 'admin@ashialogistics.com', password: 'Admin@12345' }).toString());
  const tf = await (await req('/2fa')).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf);
  await post('/2fa', [`_token=${token(tf)}`, ...code[1].split('').map((d) => `code[]=${d}`)].join('&'));
  html = await (await req('/admin/business/business-categories')).text(); csrf = token(html); assert.ok(csrf, 'logged in');
});
test.after(async () => { server.close(); await models.sequelize.close(); });

test('categories screen lists rows with Add / Edit actions, and saving through the modal endpoint works', async () => {
  let res = await req('/admin/business/business-categories'); assert.equal(res.status, 200); let html = await res.text();
  assert.match(html, /Add category/); assert.match(html, /Construction (company|firm)/); assert.match(html, /Extra order-form fields/);
  res = await api('/admin/orders-api/business/categories', { label: `Mining ${stamp}`, transport_category: 'commodity_regional', order_fields: 'Mine site | text | 1', default_credit_limit: '2500' });
  assert.equal(res.status, 201, await res.clone().text()); const row = await res.json();
  res = await api(`/admin/orders-api/business/categories/${row.id}`, { label: `Mining ${stamp}`, active: '0', order_fields: '' }); assert.equal(res.status, 200);
  html = await (await req('/admin/business/business-categories')).text(); assert.match(html, new RegExp(`Mining ${stamp}`)); assert.match(html, /Inactive/);
});

test('customers screen: contact, address, document upload (multipart) and verify via the same endpoints the buttons call', async () => {
  const code = `BW-${stamp}`; await models.sequelize.query("INSERT INTO customers (code, name, kyc_status, status, created_at, updated_at) VALUES (:c,'Web Biz','Pending','Active',:t,:t)", { replacements: { c: code, t: new Date() } });
  const id = (await X.one('SELECT id FROM customers WHERE code=:c', { c: code })).id;
  let res = await api('/admin/orders-api/business/customers', { category: 'construction_company', business_name: 'Web Build', reg_no: `RC/W/${stamp}`, payment_terms: 'Net 7' }); assert.equal(res.status, 201, await res.clone().text()); const cid = (await res.json()).customer_id;
  res = await api(`/admin/orders-api/business/customers/${cid}/contacts`, { name: 'Dana', phone: '+237677123456', is_primary: '1' }); assert.equal(res.status, 200, await res.clone().text());
  res = await api(`/admin/orders-api/business/customers/${cid}/addresses`, { kind: 'billing', line1: 'Rue Akwa 5', city: 'Douala' }); assert.equal(res.status, 200, await res.clone().text());
  const fd = new FormData(); fd.append('doc_type', 'Trade licence'); fd.append('number', 'TL-9'); fd.append('file', new Blob(['%PDF-1.4'], { type: 'application/pdf' }), 'tl.pdf');
  res = await req(`/admin/orders-api/business/customers/${cid}/documents`, { method: 'POST', body: fd, headers: { 'x-csrf-token': csrf, accept: 'application/json' } }); assert.equal(res.status, 201, await res.clone().text());
  const doc = (await res.json()).items[0]; assert.equal(doc.status, 'Pending');
  let html = await (await req('/admin/business/business-customers')).text(); assert.match(html, /Verify Trade licence/); assert.match(html, /Upload document/);
  res = await req(`/admin/orders-api/business/documents/${doc.id}/file`); assert.equal(res.status, 200);
  res = await api(`/admin/orders-api/business/documents/${doc.id}/verify`, { status: 'Verified' }); assert.equal(res.status, 200); assert.equal((await res.json()).items[0].status, 'Verified');
  res = await req(`/admin/orders-api/business/customers/${cid}`, { headers: { accept: 'application/json' } }); const d = await res.json();
  assert.equal(d.contacts.length, 1); assert.equal(d.addresses.length, 1); assert.equal(d.documents[0].status, 'Verified');
  res = await req('/admin/orders-api/business/reminders', { headers: { accept: 'application/json' } }); assert.equal(res.status, 200);
  res = await req('/admin/orders-api/business/config', { headers: { accept: 'application/json' } });
});
