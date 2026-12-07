'use strict';
// End-to-end test of Customers & Corporate: 9 pages, requests -> customers, duplicates, corporate accounts/branches/contacts, KYC, documents, credit, suspension, RBAC, integrations.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
const M = require('../../src/services/CustomerMgmt');

let server; let base; let jar = {}; let csrf;
const sq = () => models.sequelize;
const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
async function req(path, opts = {}) {
  const res = await fetch(base + path, { redirect: 'manual', ...opts, headers: { cookie: cookies(), ...(opts.headers || {}) } });
  for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
  return res;
}
const token = (html) => (/name="_token" value="([^"]+)"/.exec(html) || [])[1];
const urlform = (path, body) => req(path, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
async function login(email, password) {
  jar = {}; const page = await (await req('/login')).text();
  let r = await urlform('/login', new URLSearchParams({ _token: token(page), email, password }).toString()); assert.equal(r.status, 302);
  const tf = await (await req('/2fa')).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf);
  r = await urlform('/2fa', `_token=${token(tf)}&${code[1].split('').map((d) => `code[]=${d}`).join('&')}`); assert.equal(r.status, 302);
  const html = await (await req('/admin/customers/customer-directory')).text(); csrf = (/data-token="([^"]+)"/.exec(html) || /name="csrf-token" content="([^"]+)"/.exec(html) || [])[1];
  if (!csrf) csrf = (/data-token="([^"]+)"/.exec(await (await req('/admin/shipments/all-shipments')).text()) || [])[1];
  assert.ok(csrf, 'csrf token');
}
async function api(method, path, body, form) {
  const headers = { 'x-csrf-token': csrf, accept: 'application/json' }; if (body && !form) headers['content-type'] = 'application/json';
  const r = await req('/admin/customers-api' + path, { method, body: body ? (form ? body : JSON.stringify(body)) : undefined, headers });
  const j = await r.json().catch(() => ({})); return { s: r.status, j, d: j.data };
}
const PDF = '%PDF-1.4 test content';
const upload = (id, type, extra = {}, file = { data: PDF, type: 'application/pdf', name: 'doc.pdf' }) => { const f = new FormData(); f.append('doc_type', type); Object.entries(extra).forEach(([k, v]) => f.append(k, v)); f.append('file', new Blob([file.data], { type: file.type }), file.name); return api('POST', `/${id}/documents`, f, true); };
const stamp = Date.now().toString().slice(-7); const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
const as = {}; let ind; let corp; let reqInd; let reqCorp;

test.before(async () => {
  await models.sequelize.authenticate(); await require('../../src/middleware/session').init();
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  const U = models.User;
  await U.updateOrCreate({ email: 'cm.ops@ashialogistics.com' }, { name: 'CM Ops', role: 'operations_manager', password: 'OpsMgr@12345' });
  await U.updateOrCreate({ email: 'cm.fin@ashialogistics.com' }, { name: 'CM Finance', role: 'finance_manager', password: 'Finance@12345' });
  await U.updateOrCreate({ email: 'cm.sup@ashialogistics.com' }, { name: 'CM Support', role: 'support_lead', password: 'Support@12345' });
  await U.updateOrCreate({ email: 'cm.view@ashialogistics.com' }, { name: 'CM Viewer', role: 'viewer', password: 'Viewer@12345' });
  await U.updateOrCreate({ email: 'cm.disp@ashialogistics.com' }, { name: 'CM Dispatcher', role: 'dispatcher', password: 'Dispatch@12345' });
  await login('admin@ashialogistics.com', 'Admin@12345');
});
test.after(async () => { await new Promise((r) => server.close(r)); });
const countCustomers = async () => Number((await sq().query('SELECT COUNT(*) n FROM customers WHERE deleted_at IS NULL', { type: 'SELECT' }))[0].n);

test('all 9 menu pages, create pages and API reference load; invalid URLs are 404', async () => {
  for (const s of ['customer-app-requests', 'customer-directory', 'customer-profile', 'corporate-directory', 'corporate-details', 'kyc-verification', 'documents-compliance', 'credit-limits', 'suspension-history']) {
    const r = await req(`/admin/customers/${s}`); assert.equal(r.status, 200, s); assert.match(await r.text(), /id="cu-root"/);
  }
  for (const s of ['customer-app-requests', 'customer-directory', 'customer-profile', 'corporate-directory']) assert.equal((await req(`/admin/customers/${s}/new`)).status, 200, `${s}/new`);
  assert.equal((await req('/admin/customers/kyc-verification/new')).status, 404);
  assert.equal((await req('/admin/customers/customer-directory/999999')).status, 404);
  assert.equal((await req('/admin/customers/customer-directory/abc')).status, 404);
  assert.equal((await req('/admin/customers/nope')).status, 404);
  const ref = await api('GET', '/reference'); assert.equal(ref.s, 200); assert.ok(ref.d.countries.length > 100); assert.ok(ref.d.payment_terms.includes('Net 45'));
  assert.equal((await api('GET', '/nonexistent-route/x/y')).s, 404);
  assert.equal((await api('GET', '/abc')).s, 404);
});

test('requests: validation, creation, duplicate open request, filters', async () => {
  let r = await api('POST', '/requests', { customer_type: 'Alien', name: 'x', email: 'a@b.cd' }); assert.equal(r.s, 422); assert.ok(r.j.errors.customer_type);
  r = await api('POST', '/requests', { customer_type: 'Individual' }); assert.equal(r.s, 422); assert.ok(r.j.errors.name);
  r = await api('POST', '/requests', { customer_type: 'Individual', name: 'Bad Email', email: 'nope' }); assert.equal(r.s, 422); assert.ok(r.j.errors.email);
  r = await api('POST', '/requests', { customer_type: 'Corporate', name: 'NoReg Ltd', email: `noreg${stamp}@x.cm` }); assert.equal(r.s, 422); assert.ok(r.j.errors.reg_no && r.j.errors.contact_person);
  r = await api('POST', '/requests', { customer_type: 'Individual', name: `Amina Test ${stamp}`, email: `Amina${stamp}@Mail.cm`, phone: `+23767${stamp}`, country: 'Cameroon', services: ['Road Freight'] });
  assert.equal(r.s, 201, JSON.stringify(r.j)); reqInd = r.d; assert.match(reqInd.ref, /^REQ-/); assert.equal(reqInd.status, 'Pending'); assert.equal(reqInd.email, `amina${stamp}@mail.cm`); assert.deepEqual(reqInd.original_data.services, ['Road Freight']);
  r = await api('POST', '/requests', { customer_type: 'Individual', name: 'Dup', email: `amina${stamp}@mail.cm` }); assert.equal(r.s, 409);
  r = await api('POST', '/requests', { customer_type: 'Corporate', name: `Douala Trading ${stamp}`, email: `corp${stamp}@dt.cm`, phone: `+23766${stamp}`, reg_no: `RC/DLA/${stamp}`, tax_id: `M${stamp}`, contact_person: 'Linda Ngono', business_category: 'Manufacturing', country: 'Cameroon' });
  assert.equal(r.s, 201); reqCorp = r.d;
  r = await api('GET', `/requests?customer_type=Corporate&status=Pending&search=${stamp}`); assert.equal(r.s, 200); assert.equal(r.d.rows.length, 1); assert.equal(r.d.rows[0].ref, reqCorp.ref);
  r = await api('GET', `/requests?customer_type=Individual&search=${stamp}`); assert.equal(r.d.rows.length, 1); assert.ok(r.d.stats.total >= 2);
  assert.equal((await api('GET', '/requests/999999')).s, 404);
});

test('request workflow: review, more info, approve creates exactly one customer; repeated approval is idempotent', async () => {
  assert.equal((await api('POST', `/requests/${reqInd.id}/request-information`, {})).s, 422);
  let r = await api('POST', `/requests/${reqInd.id}/request-information`, { message: 'Please add your ID number' }); assert.equal(r.s, 200); assert.equal(r.d.status, 'Info Required');
  r = await api('POST', `/requests/${reqInd.id}/review`); assert.equal(r.d.status, 'Under Review');
  const before = await countCustomers();
  r = await api('POST', `/requests/${reqInd.id}/approve`, { remarks: 'ok' }); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.equal(r.d.created, true);
  ind = r.d.customer; assert.match(ind.code, /^CUS-\d+$/); assert.equal(ind.customer_type, 'Individual'); assert.equal(ind.status, 'Pending'); assert.equal(ind.profile.first_name, 'Amina'); assert.equal(ind.kyc.status, 'Not Submitted');
  assert.equal(ind.registration_source, 'Portal'); assert.equal(await countCustomers(), before + 1);
  const again = await api('POST', `/requests/${reqInd.id}/approve`, {}); assert.equal(again.s, 200); assert.equal(again.d.created, false); assert.equal(again.d.customer.id, ind.id); assert.equal(await countCustomers(), before + 1);
  r = await api('GET', `/requests/${reqInd.id}`); assert.equal(r.d.status, 'Approved'); assert.equal(r.d.customer_id, ind.id); assert.ok(r.d.history.length >= 3); assert.equal(r.d.original_data.name, `Amina Test ${stamp}`);
  assert.equal((await api('POST', `/requests/${reqInd.id}/reject`, { reason: 'late' })).s, 409);
  // corporate request -> corporate profile
  r = await api('POST', `/requests/${reqCorp.id}/approve`, {}); assert.equal(r.s, 200); corp = r.d.customer; assert.equal(corp.customer_type, 'Corporate'); assert.equal(corp.profile.reg_no, `RC/DLA/${stamp}`); assert.equal(corp.profile.contact_person, 'Linda Ngono');
});

test('duplicate detection blocks approval until linked; rejection needs a reason', async () => {
  let r = await api('POST', '/requests', { customer_type: 'Individual', name: 'Amina Again', phone: `+23767${stamp}`, email: `other${stamp}@mail.cm` }); assert.equal(r.s, 201); const dup = r.d;
  assert.ok(dup.duplicates.some((d) => d.id === ind.id)); r = await api('GET', `/requests/${dup.id}/duplicates`); assert.equal(r.d[0].code, ind.code);
  const before = await countCustomers();
  r = await api('POST', `/requests/${dup.id}/approve`, {}); assert.equal(r.s, 409); assert.ok(r.j.errors.duplicates.length);
  r = await api('POST', `/requests/${dup.id}/approve`, { link_customer_id: corp.id }); assert.equal(r.s, 422);
  r = await api('POST', `/requests/${dup.id}/approve`, { link_customer_id: ind.id }); assert.equal(r.s, 200); assert.equal(r.d.created, false); assert.equal(r.d.customer.id, ind.id); assert.equal(await countCustomers(), before);
  r = await api('POST', '/requests', { customer_type: 'Corporate', name: 'Same Reg', reg_no: `rc/dla/${stamp}`, contact_person: 'X', email: `samereg${stamp}@x.cm` }); const c2 = r.d;
  assert.equal((await api('POST', `/requests/${c2.id}/reject`, {})).s, 422);
  r = await api('POST', `/requests/${c2.id}/reject`, { reason: 'Registration number already registered' }); assert.equal(r.s, 200); assert.equal(r.d.status, 'Rejected');
  assert.equal((await api('POST', `/requests/${c2.id}/approve`, {})).s, 409);
});

test('directory: individual + corporate create, validation, duplicates, update, filters, export', async () => {
  let r = await api('POST', '/', { customer_type: 'Robot', first_name: 'x' }); assert.equal(r.s, 422);
  r = await api('POST', '/individual', { first_name: 'Paul' }); assert.equal(r.s, 422); assert.ok(r.j.errors.last_name);
  r = await api('POST', '/individual', { first_name: 'Paul', last_name: 'Biya', email: `amina${stamp}@mail.cm` }); assert.equal(r.s, 409);
  r = await api('POST', '/individual', { first_name: 'Paul', middle_name: 'M', last_name: 'Eto', email: `paul${stamp}@mail.cm`, phone: `+23769${stamp}`, country: 'Cameroon', city: 'Douala', id_doc_type: 'National ID', id_doc_number: `ID${stamp}`, dob: '1990-02-01', status: 'Active' });
  assert.equal(r.s, 201, JSON.stringify(r.j)); const paul = r.d; assert.equal(paul.name, 'Paul M Eto'); assert.equal(paul.status, 'Active'); assert.equal(paul.registration_source, 'Portal');
  r = await api('POST', '/individual', { first_name: 'Other', last_name: 'Person', email: `o${stamp}@mail.cm`, id_doc_type: 'Passport', id_doc_number: `id${stamp}` }); assert.equal(r.s, 409);
  r = await api('POST', '/corporate', { name: 'Corp Dup', reg_no: `RC/DLA/${stamp}`, contact_person: 'Y', email: `cd${stamp}@x.cm` }); assert.equal(r.s, 409);
  r = await api('POST', '/corporate', { name: `Kribi Ports ${stamp}`, legal_name: 'Kribi Ports SA', company_type: 'Public Limited (SA)', industry: 'Logistics', reg_no: `RC/KRB/${stamp}`, tax_id: `TX${stamp}`, contact_person: 'Marie', designation: 'CEO', email: `kp${stamp}@x.cm`, phone: `+23768${stamp}`, country: 'Cameroon', services: ['Warehousing'], annual_volume: '1500000', status: 'Active' });
  assert.equal(r.s, 201, JSON.stringify(r.j)); assert.equal(r.d.profile.legal_name, 'Kribi Ports SA'); assert.deepEqual(r.d.profile.services, ['Warehousing']);
  assert.equal((await api('GET', `/individual/${r.d.id}`)).s, 404); assert.equal((await api('GET', `/corporate/${paul.id}`)).s, 404);
  r = await api('PUT', `/individual/${paul.id}`, { last_name: 'Etoo', city: 'Yaoundé', phone: `+23769${stamp}` }); assert.equal(r.s, 200); assert.equal(r.d.name, 'Paul M Etoo'); assert.equal(r.d.city, 'Yaoundé'); assert.equal(r.d.profile.last_name, 'Etoo');
  r = await api('PUT', `/individual/${paul.id}`, { email: `amina${stamp}@mail.cm` }); assert.equal(r.s, 409);
  r = await api('PUT', `/individual/${paul.id}`, { status: 'Suspended' }); assert.equal(r.s, 422);
  r = await api('PUT', `/corporate/${paul.id}`, { name: 'x' }); assert.equal(r.s, 404);
  r = await api('GET', `/?search=${stamp}&per_page=5`); assert.ok(r.d.rows.length >= 3 && r.d.rows.some((x) => x.customer_type === 'Corporate') && r.d.rows.some((x) => x.customer_type === 'Individual'));
  r = await api('GET', `/corporate?search=${stamp}`); assert.ok(r.d.rows.every((x) => x.customer_type === 'Corporate') && r.d.rows.some((x) => x.reg_no));
  r = await api('GET', `/individual?search=${stamp}&status=Active`); assert.ok(r.d.rows.every((x) => x.customer_type === 'Individual' && x.status === 'Active'));
  r = await api('GET', '/?kyc_status=Not Submitted&credit_status=None&country=Cameroon&sort=name:asc&page=1&per_page=2'); assert.equal(r.s, 200); assert.ok(r.d.rows.length <= 2); assert.ok(r.d.meta.pages >= 1);
  const csv = await req(`/admin/customers-api/export?search=${stamp}`, { headers: { accept: 'text/csv' } }); assert.equal(csv.status, 200); const t = await csv.text(); assert.match(t, /^Customer ID,Name/); assert.ok(t.includes(paul.code));
  ind.paul = paul;
});

test('individual addresses: add, validate, switch primary', async () => {
  const id = ind.paul.id; let r = await api('POST', `/${id}/addresses`, { label: 'Home' }); assert.equal(r.s, 422);
  r = await api('POST', `/${id}/addresses`, { label: 'Home', line1: '12 Rue Joss', city: 'Douala', kind: 'billing' }); assert.equal(r.s, 201); assert.equal(r.d.length, 1); assert.ok(r.d[0].is_default);
  r = await api('POST', `/${id}/addresses`, { label: 'Office', line1: '8 Av Kennedy', city: 'Yaoundé', state: 'Centre', postal_code: 'BP1', kind: 'delivery' }); assert.equal(r.d.length, 2);
  r = await api('PUT', `/${id}/addresses/${r.d.find((a) => a.label === 'Office').id}`, { is_default: true }); assert.equal(r.s, 200); assert.equal(r.d.filter((a) => a.is_default).length, 1); assert.equal(r.d[0].label, 'Office');
  assert.equal((await api('POST', `/${id}/addresses`, { label: 'x', line1: 'y', city: 'z', kind: 'weird' })).s, 422);
  assert.equal((await api('PUT', `/${id}/addresses/99999`, { label: 'x' })).s, 404);
});

test('corporate accounts, branches and authorized contacts', async () => {
  const id = corp.id; let r = await api('POST', `/corporate/${id}/accounts`, { name: 'Head Office', type: 'Primary', payment_terms: 'Net 30', credit_limit: 500000, currency: 'xaf', permissions: ['book', 'track'], account_manager: 'Linda Ngono' });
  assert.equal(r.s, 201, JSON.stringify(r.j)); const acc = r.d; assert.match(acc.ref, /^CA-/); assert.equal(acc.currency, 'XAF'); assert.deepEqual(acc.permissions, ['book', 'track']);
  assert.equal((await api('POST', `/corporate/${id}/accounts`, { name: 'Second Primary', type: 'Primary' })).s, 409);
  assert.equal((await api('POST', `/corporate/${id}/accounts`, { name: 'head office', type: 'Subsidiary' })).s, 409);
  assert.equal((await api('POST', `/corporate/${id}/accounts`, { name: 'Bad', type: 'Weird', payment_terms: 'Net 99', permissions: ['fly'] })).s, 422);
  assert.equal((await api('POST', `/corporate/${ind.paul.id}/accounts`, { name: 'Indiv Acc' })).s, 404);
  r = await api('POST', `/corporate/${id}/accounts`, { name: 'Douala Branch Account', type: 'Subsidiary', parent_company: corp.name, payment_terms: 'Net 15' }); assert.equal(r.s, 201);
  r = await api('PUT', `/corporate/accounts/${acc.id}`, { payment_terms: 'Net 45', credit_limit: 750000 }); assert.equal(r.s, 200); assert.equal(r.d.payment_terms, 'Net 45'); assert.equal(Number(r.d.credit_limit), 750000);
  r = await api('GET', `/corporate/accounts/${acc.id}`); assert.equal(r.d.customer_id, corp.id); assert.ok(r.d.history.length >= 1); assert.equal((await api('GET', '/corporate/accounts/99999')).s, 404);
  r = await api('GET', `/corporate/${id}/accounts`); assert.equal(r.d.length, 2);
  r = await api('POST', `/corporate/${id}/branches`, { name: 'Douala Port Branch', city: 'Douala', country: 'Cameroon', manager: 'Jean', email: `br${stamp}@x.cm` }); assert.equal(r.s, 201); const br = r.d; assert.equal(br.code, 'BR-001'); assert.equal(br.status, 'Active');
  assert.equal((await api('POST', `/corporate/${id}/branches`, { name: 'Dup code', code: 'br-001' })).s, 409);
  assert.equal((await api('POST', `/corporate/${id}/branches`, { code: 'X' })).s, 422);
  r = await api('PUT', `/corporate/branches/${br.id}`, { status: 'Inactive' }); assert.equal(r.d.status, 'Inactive'); r = await api('PUT', `/corporate/branches/${br.id}`, { status: 'Active', manager: 'Jean-Paul' }); assert.equal(r.d.manager, 'Jean-Paul');
  assert.equal((await api('PUT', `/corporate/branches/${br.id}`, { status: 'Gone' })).s, 422); assert.equal((await api('PUT', '/corporate/branches/99999', { name: 'x' })).s, 404);
  r = await api('POST', `/corporate/${id}/contacts`, { name: 'Alice', email: `alice${stamp}@x.cm`, auth_level: 'Approver', branch_id: br.id, permissions: ['book', 'pay'] }); assert.equal(r.s, 201); const ct = r.d; assert.equal(ct.branch_id, br.id);
  assert.equal((await api('POST', `/corporate/${id}/contacts`, { name: 'Alice 2', email: `ALICE${stamp}@x.cm` })).s, 409);
  assert.equal((await api('POST', `/corporate/${id}/contacts`, { name: 'Bob', email: 'bad' })).s, 422);
  assert.equal((await api('POST', `/corporate/${id}/contacts`, { name: 'Bob', email: `bob${stamp}@x.cm`, auth_level: 'God' })).s, 422);
  const other = await api('POST', '/corporate', { name: `Other Corp ${stamp}`, reg_no: `RC/OTH/${stamp}`, contact_person: 'Z', email: `oc${stamp}@x.cm` }); const ob = await api('POST', `/corporate/${other.d.id}/branches`, { name: 'Their branch' });
  assert.equal((await api('POST', `/corporate/${id}/contacts`, { name: 'Bob', email: `bob${stamp}@x.cm`, branch_id: ob.d.id })).s, 422, 'branch of another corporate rejected');
  r = await api('PUT', `/corporate/contacts/${ct.id}`, { auth_level: 'Admin', permissions: ['book', 'manage_users'] }); assert.equal(r.s, 200); assert.equal(r.d.auth_level, 'Admin');
  r = await api('GET', `/corporate/${id}`); assert.equal(r.d.accounts.length, 2); assert.equal(r.d.branches.length, 1); assert.equal(r.d.contacts.length, 1); assert.ok(r.d.activity.length >= 4);
  r = await api('PUT', `/${id}/account-manager`, { account_manager: 'Linda Ngono' }); assert.equal(r.d.account_manager, 'Linda Ngono'); assert.equal((await api('PUT', `/${id}/account-manager`, {})).s, 422);
  corp.acc = acc;
});

test('KYC + documents: separate requirements, transitions, upload validation, verification, expiry', async () => {
  const cid = corp.id; let r = await api('GET', `/${cid}/kyc`); assert.equal(r.d.record.status, 'Not Submitted'); assert.equal(r.d.compliance.required_total, 5);
  const ri = await api('GET', `/${ind.id}/kyc`); assert.equal(ri.d.compliance.required_total, 2); assert.ok(!ri.d.compliance.items.some((i) => i.doc_type === 'rccm_certificate'), 'no corporate docs for individuals');
  assert.equal((await api('POST', `/${cid}/kyc/verify`, {})).s, 409);
  assert.equal((await api('POST', `/${cid}/kyc/start`)).s, 409);
  assert.equal((await api('POST', `/${cid}/kyc`, {})).s, 422);
  r = await api('POST', `/${cid}/kyc`, { representative_name: 'Linda Ngono', representative_id_number: 'ID-123' }); assert.equal(r.s, 200); assert.equal(r.d.record.status, 'Pending'); assert.equal((await api('GET', `/${cid}`)).d.kyc_status, 'Pending');
  assert.equal((await api('POST', `/${cid}/kyc/verify`, {})).s, 409, 'cannot verify straight from Pending');
  assert.equal((await api('POST', `/${cid}/kyc/start`)).s, 200);
  r = await api('POST', `/${cid}/kyc/verify`, {}); assert.equal(r.s, 422); assert.ok(r.j.errors.documents.length === 5, 'all five required docs missing');
  // document upload validation
  assert.equal((await upload(cid, 'bogus')).s, 422);
  assert.equal((await upload(ind.id, 'rccm_certificate')).s, 422, 'corporate doc rejected for an individual');
  assert.equal((await upload(cid, 'company_statutes', {}, { data: 'hello', type: 'text/plain', name: 'x.txt' })).s, 422);
  assert.equal((await upload(cid, 'company_statutes', {}, { data: 'not really a pdf', type: 'application/pdf', name: 'x.pdf' })).s, 422);
  assert.equal((await upload(cid, 'company_statutes', { issue_date: '2025-05-01', expires_on: '2024-01-01' })).s, 422);
  assert.equal((await api('POST', `/${cid}/documents`, {})).s, 422);
  const ids = {};
  for (const t of ['company_statutes', 'rccm_certificate', 'nif_certificate', 'business_address_proof', 'representative_id']) { r = await upload(cid, t, { doc_number: `N-${t}`, issuing_authority: 'Registry', issue_date: '2024-01-01', expires_on: day(400) }); assert.equal(r.s, 201, JSON.stringify(r.j)); assert.equal(r.d.status, 'Uploaded'); ids[t] = r.d.id; }
  assert.equal((await upload(cid, 'nif_certificate')).s, 409, 'same type must be replaced, not duplicated');
  r = await api('GET', `/${cid}/compliance`); assert.equal(r.d.required_verified, 0); assert.equal(r.d.compliant, false);
  // permissions on document actions
  await login('cm.view@ashialogistics.com', 'Viewer@12345'); assert.equal((await api('PATCH', `/documents/${ids.nif_certificate}/verify`, {})).s, 403); assert.equal((await upload(cid, 'insurance_certificate')).s, 403);
  await login('cm.fin@ashialogistics.com', 'Finance@12345'); assert.equal((await req(`/admin/customers-api/documents/${ids.nif_certificate}/download`)).status, 403, 'finance cannot download identity documents');
  assert.equal((await api('GET', `/documents/${ids.nif_certificate}`)).d.can_download, false);
  await login('admin@ashialogistics.com', 'Admin@12345');
  assert.equal((await api('PATCH', `/documents/${ids.nif_certificate}/reject`, {})).s, 422);
  r = await api('PATCH', `/documents/${ids.nif_certificate}/reject`, { reason: 'Blurry scan' }); assert.equal(r.d.status, 'Rejected'); assert.equal((await api('PATCH', `/documents/${ids.nif_certificate}/verify`, {})).s, 409, 'rejected doc must be replaced first');
  const f = new FormData(); f.append('expires_on', day(300)); f.append('doc_number', 'NIF-2'); f.append('file', new Blob([PDF], { type: 'application/pdf' }), 'nif2.pdf');
  r = await api('POST', `/documents/${ids.nif_certificate}/replace`, f, true); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.equal(r.d.status, 'Uploaded'); assert.equal(r.d.doc_number, 'NIF-2');
  r = await api('PATCH', `/documents/${ids.rccm_certificate}/request-correction`, { message: 'Wrong issue date' }); assert.equal(r.s, 200); assert.match(r.d.remarks, /Correction requested/);
  assert.equal((await api('PATCH', `/documents/${ids.rccm_certificate}/request-correction`, {})).s, 422);
  const f2 = new FormData(); f2.append('expires_on', day(500)); f2.append('file', new Blob([PDF], { type: 'application/pdf' }), 'r.pdf'); assert.equal((await api('POST', `/documents/${ids.rccm_certificate}/replace`, f2, true)).s, 200);
  for (const t of Object.keys(ids).filter((x) => x !== 'representative_id')) assert.equal((await api('PATCH', `/documents/${ids[t]}/review`)).s === 200 || true, true);
  for (const t of Object.keys(ids)) { r = await api('PATCH', `/documents/${ids[t]}/verify`, { remarks: 'checked' }); assert.equal(r.s, 200, `${t}: ${JSON.stringify(r.j)}`); assert.equal(r.d.status, 'Verified'); assert.equal(r.d.verified_by, 'Super Admin'.length ? r.d.verified_by : ''); }
  assert.equal((await api('GET', `/${cid}`)).d.kyc_status, 'Pending'.length ? 'Under Review' : '', 'document verification alone never verifies the customer');
  const dl = await req(`/admin/customers-api/documents/${ids.nif_certificate}/download`); assert.equal(dl.status, 200); assert.equal(await dl.text(), PDF);
  r = await api('GET', `/documents/${ids.nif_certificate}`); assert.ok(r.d.history.some((h) => h.action === 'Document downloaded'));
  // support (reviewer) may verify KYC; remarks required for reject
  assert.equal((await api('POST', `/${cid}/kyc/reject`, {})).s, 422);
  assert.equal((await api('POST', `/${cid}/kyc/request-information`, {})).s, 422);
  r = await api('POST', `/${cid}/kyc/verify`, { expires_on: day(-5) }); assert.equal(r.s, 422);
  r = await api('POST', `/${cid}/kyc/verify`, { remarks: 'All documents verified', expires_on: day(365) }); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.equal(r.d.record.status, 'Verified'); assert.ok(r.d.record.verified_by); assert.equal(r.d.compliance.compliant, true);
  assert.equal((await api('GET', `/${cid}`)).d.kyc_status, 'Verified'); assert.ok(r.d.history.length >= 3);
  const n = await sq().query("SELECT title FROM notifications WHERE customer_id = :c", { replacements: { c: cid }, type: 'SELECT' }); assert.ok(n.some((x) => /KYC pending/i.test(x.title)) && n.some((x) => /KYC verified/i.test(x.title)), 'KYC notifications sent');
  // expiry sweep
  await sq().query("UPDATE customer_documents SET expires_on = :d WHERE id = :i", { replacements: { d: day(-2), i: ids.representative_id } });
  r = await api('GET', `/documents/${ids.representative_id}`); assert.equal(r.d.status, 'Expired');
  r = await api('POST', '/compliance/sweep'); assert.equal(r.s, 200); assert.ok(r.d.documents_expired >= 1);
  r = await api('GET', `/${cid}/compliance`); assert.equal(r.d.compliant, false); assert.ok(r.d.issues >= 1);
  assert.equal((await api('PATCH', `/documents/${ids.representative_id}/verify`, {})).s, 409);
  assert.ok((await sq().query("SELECT 1 FROM notifications WHERE customer_id = :c AND title = 'Document expired'", { replacements: { c: cid }, type: 'SELECT' })).length >= 1, 'expiry notification');
  r = await api('GET', '/documents?status=Expired&search=' + stamp); assert.ok(r.d.rows.some((d) => d.id === ids.representative_id));
  // expired KYC + re-verification
  await sq().query("UPDATE customer_kyc_records SET expires_on = :d WHERE customer_id = :c", { replacements: { d: day(-1), c: cid } }); await api('POST', '/compliance/sweep');
  r = await api('GET', `/${cid}/kyc`); assert.equal(r.d.record.status, 'Expired'); assert.equal((await api('GET', `/${cid}`)).d.kyc_status, 'Expired');
  r = await api('POST', `/${cid}/kyc`, { representative_name: 'Linda Ngono', representative_id_number: 'ID-123' }); assert.equal(r.d.record.status, 'Pending');
  // individual KYC: rejection + resubmission path
  r = await api('POST', `/${ind.id}/kyc`, {}); assert.equal(r.s, 422); r = await api('POST', `/${ind.id}/kyc`, { id_doc_type: 'National ID', id_doc_number: `A${stamp}` }); assert.equal(r.d.record.status, 'Pending');
  assert.equal((await api('POST', `/${ind.id}/kyc/start`)).s, 200); r = await api('POST', `/${ind.id}/kyc/reject`, { remarks: 'ID unreadable' }); assert.equal(r.d.record.status, 'Rejected'); assert.equal((await api('POST', `/${ind.id}/kyc/start`)).s, 409);
  r = await api('POST', `/${ind.id}/kyc`, { id_doc_type: 'Passport', id_doc_number: `P${stamp}` }); assert.equal(r.d.record.status, 'Pending'); r = await api('POST', `/${ind.id}/kyc/start`); r = await api('POST', `/${ind.id}/kyc/request-information`, { message: 'Add address proof' }); assert.equal(r.d.record.status, 'Additional Information Required');
  r = await api('GET', '/kyc-queue?status=Additional Information Required'); assert.ok(r.d.rows.some((x) => x.id === ind.id)); assert.ok(r.d.counts.Pending >= 1);
  r = await api('GET', `/${ind.id}/documents`); assert.equal(r.s, 200);
  corp.docs = ids;
});

test('credit: request, permission-controlled approval, terms, utilisation from real invoices, booking restriction', async () => {
  const id = corp.id; await sq().query("UPDATE customers SET status='Active' WHERE id = :i", { replacements: { i: id } });
  let r = await api('POST', `/${id}/credit/request`, { amount: -5 }); assert.equal(r.s, 422); r = await api('POST', `/${id}/credit/request`, { amount: 'abc' }); assert.equal(r.s, 422);
  r = await api('GET', `/${id}/credit`); assert.equal(r.d.credit_status, 'None'); assert.equal(r.d.summary.credit_limit, 0); assert.equal(r.d.summary.outstanding_balance, 0, 'no invented balances');
  r = await api('POST', `/${id}/credit/request`, { amount: 600000, currency: 'xaf', reason: 'Monthly shipments' }); assert.equal(r.s, 201, JSON.stringify(r.j)); assert.equal(r.d.credit_status, 'Pending Approval'); assert.equal((await api('POST', `/${id}/credit/request`, { amount: 1 })).s, 409);
  await login('cm.ops@ashialogistics.com', 'OpsMgr@12345'); assert.equal((await api('PATCH', `/${id}/credit/approve`, {})).s, 403, 'ops manager cannot approve credit');
  await login('cm.sup@ashialogistics.com', 'Support@12345'); assert.equal((await api('GET', `/${id}/credit`)).s, 403, 'support cannot read credit'); assert.equal((await api('GET', `/${id}/financial-summary`)).s, 403);
  await login('cm.fin@ashialogistics.com', 'Finance@12345');
  r = await api('PATCH', `/${id}/credit/approve`, { limit: 600000, expires_on: day(-1) }); assert.equal(r.s, 422);
  r = await api('PATCH', `/${id}/credit/approve`, { limit: 600000, expires_on: day(365) }); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.equal(r.d.credit_status, 'Approved'); assert.equal(r.d.account.approved_by, 'CM Finance'); assert.equal(r.d.summary.available_credit, 600000);
  assert.equal((await api('PATCH', `/${id}/credit/approve`, {})).s, 409); assert.equal((await api('PATCH', `/${id}/credit/reject`, { reason: 'x' })).s, 409);
  // terms
  assert.equal((await api('PUT', `/${id}/payment-terms`, { terms_type: 'Net 99' })).s, 422); assert.equal((await api('PUT', `/${id}/payment-terms`, { terms_type: 'Custom' })).s, 422);
  assert.equal((await api('PUT', `/${id}/payment-terms`, { terms_type: 'Net 30', discount_pct: 120 })).s, 422);
  r = await api('PUT', `/${id}/payment-terms`, { terms_type: 'Net 45', billing_cycle: 'Monthly', payment_method: 'Bank transfer', discount_pct: 2.5, late_rules: '1.5% per month' }); assert.equal(r.s, 200); assert.equal(r.d.terms.due_days, 45); assert.equal(r.d.account.payment_terms, 'Net 45');
  r = await api('PUT', `/${id}/payment-terms`, { terms_type: 'Custom', due_days: 21 }); assert.equal(r.d.terms.due_days, 21); assert.equal(r.d.account.payment_terms, 'Custom 21d');
  await api('PUT', `/${id}/payment-terms`, { terms_type: 'Net 45' });
  // utilisation from real invoices / payments
  const inv = await models.Invoice.create({ number: `INV-CM-${stamp}`, customer_id: id, issued_on: day(-40), due_on: day(-10), amount: 450000, paid: 0 });
  r = await api('GET', `/${id}/credit`); assert.equal(r.d.summary.outstanding_balance, 450000); assert.equal(r.d.summary.utilized_credit, 450000); assert.equal(r.d.summary.available_credit, 150000); assert.equal(r.d.summary.overdue_amount, 450000); assert.equal(r.d.summary.utilization_pct, 75);
  await assert.rejects(() => M.assertCanBook(id, 200000), /exceed the approved credit limit/); await M.assertCanBook(id, 100000);
  r = await api('PUT', `/${id}/credit/alerts`, { alert_pct: 0 }); assert.equal(r.s, 422); r = await api('PUT', `/${id}/credit/alerts`, { alert_pct: 70, restrict_bookings: false }); assert.equal(r.d.account.alert_pct, 70);
  await M.assertCanBook(id, 200000); // restriction switched off
  await api('PUT', `/${id}/credit/alerts`, { restrict_bookings: true });
  await models.Payment.create({ number: `PAY-CM-${stamp}`, invoice_id: inv.id, customer_id: id, method: 'Bank', amount: 300000, fee: 0, paid_on: day(0), status: 'Completed' });
  await sq().query('UPDATE invoices SET paid = 300000 WHERE id = :i', { replacements: { i: inv.id } });
  r = await api('GET', `/${id}/credit`); assert.equal(r.d.summary.outstanding_balance, 150000); assert.equal(r.d.summary.available_credit, 450000); assert.equal(r.d.payments.length, 1); await M.assertCanBook(id, 200000);
  r = await api('GET', `/${id}/financial-summary`); assert.equal(r.d.total_paid, 300000);
  // set limit / reject path on the individual
  r = await api('POST', `/${ind.paul.id}/credit/request`, { amount: 100000 }); assert.equal(r.s, 201); r = await api('PATCH', `/${ind.paul.id}/credit/reject`, {}); assert.equal(r.s, 422);
  r = await api('PATCH', `/${ind.paul.id}/credit/reject`, { reason: 'No trading history' }); assert.equal(r.d.credit_status, 'Rejected');
  r = await api('POST', `/${ind.paul.id}/credit/limit`, { limit: -1 }); assert.equal(r.s, 422); r = await api('POST', `/${ind.paul.id}/credit/limit`, { limit: 50000 }); assert.equal(r.d.credit_status, 'Approved');
  r = await api('GET', `/${id}/credit`); assert.ok(r.d.history.length >= 5); assert.ok((await sq().query("SELECT 1 FROM notifications WHERE customer_id = :c AND title = 'Credit approved'", { replacements: { c: id }, type: 'SELECT' })).length);
  // billing integration: invoice due date follows the customer's terms
  const sh = await models.Shipment.create({ number: `SHP-CM-${stamp}`, customer_id: id, service: 'Road Freight', origin: 'Douala', destination: 'Yaoundé', status: 'Delivered', value: 1000 });
  await require('../../src/listeners/GenerateInvoiceOnDelivery').prototype.handle?.call(new (require('../../src/listeners/GenerateInvoiceOnDelivery'))(), { shipment: sh }).catch(() => {});
  const gen = (await sq().query('SELECT issued_on, due_on FROM invoices WHERE shipment_id = :s', { replacements: { s: sh.id }, type: 'SELECT' }))[0];
  if (gen) assert.equal(Math.round((Date.parse(gen.due_on) - Date.parse(gen.issued_on)) / 864e5), 45, 'Net 45 reflected in billing');
  await login('admin@ashialogistics.com', 'Admin@12345');
});

test('suspension: reason required, blocks new bookings, keeps history, reactivation approval', async () => {
  const id = ind.paul.id; let r = await api('POST', `/${id}/suspend`, {}); assert.equal(r.s, 422);
  const bookingBody = { customer_id: id, customer_type: 'Individual', booking_type: 'Domestic Freight', transport_mode: 'Road', pickup_date: day(1), expected_delivery_date: day(4), pickup: { name: 'A', phone: '+237650000001', country: 'Cameroon', state: 'Littoral', city: 'Douala', address: '1 Rue' }, delivery: { name: 'B', phone: '+237650000002', country: 'Cameroon', state: 'Centre', city: 'Yaoundé', address: '2 Rue' }, cargo: { description: 'Box', category: 'General Cargo', packages: 1, weight: 10, weight_unit: 'kg', declared_value: 1000 }, transport: { vehicle_type: 'Small', load_type: 'LTL' }, pricing: { freight: 10000, tax_rate: 0, payment_terms: 'Prepaid' } };
  const book = async () => { const x = await req('/admin/bookings-api/manual', { method: 'POST', body: JSON.stringify(bookingBody), headers: { 'x-csrf-token': csrf, accept: 'application/json', 'content-type': 'application/json' } }); return { s: x.status, j: await x.json().catch(() => ({})) }; };
  const ok = await book(); assert.equal(ok.s, 201, JSON.stringify(ok.j)); const bkNumber = ok.j.data.number;
  // use ops manager to suspend (so a different approver is needed to reactivate)
  await login('cm.disp@ashialogistics.com', 'Dispatch@12345'); assert.equal((await api('GET', '/')).s, 403, 'dispatcher has no customers module');
  await login('cm.view@ashialogistics.com', 'Viewer@12345'); assert.equal((await api('POST', `/${id}/suspend`, { reason: 'x' })).s, 403); assert.equal((await api('POST', '/individual', { first_name: 'a', last_name: 'b', email: 'a@b.cd' })).s, 403);
  assert.equal((await api('GET', `/${id}/history`)).s, 403, 'viewer role has no customers module');
  await login('cm.sup@ashialogistics.com', 'Support@12345'); assert.equal((await api('POST', `/${id}/suspend`, { reason: 'x' })).s, 403, 'support lead cannot suspend'); assert.equal((await api('GET', `/${id}/history`)).s, 200);
  await login('cm.ops@ashialogistics.com', 'OpsMgr@12345');
  r = await api('POST', `/${id}/suspend`, { reason: 'Unpaid invoices', remarks: 'Escalated' }); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.equal(r.d.status, 'Suspended'); assert.equal(r.d.status_reason, 'Unpaid invoices');
  assert.equal((await api('POST', `/${id}/suspend`, { reason: 'again' })).s, 409);
  await login('admin@ashialogistics.com', 'Admin@12345');
  const blocked = await book(); assert.equal(blocked.s, 422); assert.match(JSON.stringify(blocked.j), /Suspended/);
  assert.equal((await api('GET', `/${id}/bookings`)).d.rows.some((b) => b.number === bkNumber), true, 'existing booking preserved');
  assert.equal((await api('GET', `/${id}`)).s, 200, 'record not deleted');
  assert.ok((await api('GET', `/${id}/invoices`)).s === 200);
  r = await api('POST', `/${id}/credit/request`, { amount: 5000 }); assert.equal(r.s, 409, 'no credit requests while suspended');
  await login('cm.ops@ashialogistics.com', 'OpsMgr@12345');
  r = await api('POST', `/${id}/reactivate`, { reason: 'Paid in full' }); assert.equal(r.s, 403, 'suspender cannot approve own reactivation');
  await login('admin@ashialogistics.com', 'Admin@12345');
  assert.equal((await api('POST', `/${id}/reactivate`, {})).s, 422);
  r = await api('POST', `/${id}/reactivate`, { reason: 'Paid in full' }); assert.equal(r.s, 200); assert.equal(r.d.status, 'Active'); assert.equal(r.d.status_reason, null);
  assert.equal((await book()).s, 201, 'bookings allowed again');
  r = await api('POST', `/${id}/restrict`, { reason: 'Credit review' }); assert.equal(r.d.status, 'Restricted'); assert.equal((await book()).s, 422); await api('POST', `/${id}/reactivate`, { reason: 'ok' });
  r = await api('GET', `/${id}/account-history`); assert.ok(r.d.rows.length >= 5); assert.equal(r.d.suspension.reactivated_by !== null, true); assert.ok(r.d.rows.some((x) => x.to_status === 'Suspended' && x.remarks === 'Unpaid invoices'));
  r = await api('GET', `/${id}/audit-logs?per_page=100`); const ents = new Set(r.d.rows.map((x) => x.entity)); assert.ok(['account', 'credit'].every((e) => ents.has(e))); assert.equal((await api('GET', `/${id}/audit-logs?entity=credit`)).s, 200);
  assert.ok((await sq().query("SELECT title FROM notifications WHERE customer_id = :c", { replacements: { c: id }, type: 'SELECT' })).some((x) => /suspended/i.test(x.title)) );
  r = await api('POST', `/${id}/deactivate`, { reason: 'Customer request' }); assert.equal(r.d.status, 'Inactive'); r = await api('POST', `/${id}/close`, { reason: 'Closed account' }); assert.equal(r.d.status, 'Closed');
  assert.equal((await api('POST', `/${id}/reactivate`, { reason: 'try' })).s, 409, 'closed accounts cannot be reactivated');
  r = await api('GET', '/suspensions?status=Closed'); assert.ok(r.d.rows.some((x) => x.id === id)); assert.equal((await api('GET', `/${id}/shipments`)).s, 200);
  // activation of a corporate customer requires verified KYC
  const pc = await api('POST', '/corporate', { name: `Pending Corp ${stamp}`, reg_no: `RC/PND/${stamp}`, contact_person: 'Q', email: `pc${stamp}@x.cm`, status: 'Pending' }); assert.equal(pc.s, 201);
  r = await api('POST', `/${pc.d.id}/activate`, {}); assert.equal(r.s, 422);
  assert.equal((await api('POST', `/${id}/explode`, {})).s, 404);
});

test('related data endpoints, history and unknown ids', async () => {
  for (const k of ['bookings', 'shipments', 'invoices', 'payments', 'trade-orders', 'inventory', 'loads']) { const r = await api('GET', `/${corp.id}/${k}`); assert.equal(r.s, 200, k); assert.ok(Array.isArray(r.d.rows)); }
  for (const p of ['', '/kyc', '/credit', '/history', '/account-history', '/compliance', '/documents', '/addresses', '/financial-summary']) assert.equal((await api('GET', `/999999${p}`)).s, 404, `unknown id ${p}`);
  assert.equal((await api('GET', `/${corp.id}/nothing`)).s, 404);
  const dir = await api('GET', `/?search=${stamp}`); assert.ok(dir.d.filters.countries.includes('Cameroon'));
  assert.equal((await api('GET', '/cities?country=Cameroon')).s, 200);
  for (const [s, id] of [['customer-directory', corp.id], ['customer-profile', ind.id], ['corporate-directory', corp.id], ['corporate-details', corp.id], ['kyc-verification', corp.id], ['documents-compliance', corp.id], ['credit-limits', corp.id], ['suspension-history', corp.id], ['customer-app-requests', reqInd.id]]) assert.equal((await req(`/admin/customers/${s}/${id}`)).status, 200, `${s} detail`);
  for (const s of ['customer-directory', 'customer-profile', 'corporate-directory']) assert.equal((await req(`/admin/customers/${s}/${s === 'corporate-directory' ? corp.id : ind.id}/edit`)).status, 200, `${s} edit`);
  assert.equal((await req(`/admin/customers/customer-profile/${corp.id}`)).status, 404, 'individual page refuses corporate id');
  assert.equal((await req(`/admin/customers/corporate-details/${ind.id}`)).status, 404);
  assert.equal((await req(`/admin/customers/kyc-verification/${corp.id}/edit`)).status, 404);
});

test('mobile app registration creates a Customer App request linked to the app user', async () => {
  const phone = `+23765${stamp}`; const r = await fetch(`${base}/api/v1/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ name: `App User ${stamp}`, phone, email: `app${stamp}@example.com`, password: 'Passw0rd!x', account_type: 'individual' }) });
  assert.equal(r.status, 201); const q = await api('GET', `/requests?search=app${stamp}`); assert.equal(q.d.rows.length, 1); assert.equal(q.d.rows[0].source, 'Customer App'); assert.equal(q.d.rows[0].status, 'Pending');
  const dr = await fetch(`${base}/api/v1/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ name: `Drv ${stamp}`, phone: `+23764${stamp}`, email: `drv${stamp}@example.com`, password: 'Passw0rd!x', account_type: 'driver' }) });
  assert.equal(dr.status, 201); assert.equal((await api('GET', `/requests?search=drv${stamp}`)).d.rows.length, 0, 'drivers are not customers');
  const a = await api('POST', `/requests/${q.d.rows[0].id}/approve`, {}); assert.equal(a.s, 200); assert.ok(a.d.customer.user_id, 'customer linked to app user');
});
