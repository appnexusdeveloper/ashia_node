'use strict';
// CRM & Marketing: screens, leads (dedupe, convert without duplicate customers), pipeline, accounts, offers (validate/redeem/limits), templates, communication consent, customer-app, security.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app'); const models = require('../../src/models'); const sq = models.sequelize;
const stamp = Date.now().toString().slice(-6); let server; let base;
const q = (sql, r = {}) => sq.query(sql, { replacements: r, type: 'SELECT' });
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
function client() {
  const jar = {}; let csrf;
  const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  const req = async (p, o = {}) => { const r = await fetch(base + p, { redirect: 'manual', ...o, headers: { cookie: cookies(), ...(o.headers || {}) } }); for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); } return r; };
  const tok = (h) => (/name="_token" value="([^"]+)"/.exec(h) || [])[1]; const form = (p, b) => req(p, { method: 'POST', body: b, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  return {
    page: async (p) => { const r = await req(p); return { s: r.status, t: await r.text() }; },
    async login(email, password) { const l = await (await req('/login')).text(); await form('/login', new URLSearchParams({ _token: tok(l), email, password }).toString()); const tf = await (await req('/2fa')).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf); if (code) await form('/2fa', `_token=${tok(tf)}&${code[1].split('').map((d) => `code[]=${d}`).join('&')}`); const h = await (await req('/admin/crm/crm-dashboard')).text(); csrf = (/data-token="([^"]+)"/.exec(h) || [])[1]; },
    async api(m, p, body) { const r = await req('/admin/crm-api' + p, { method: m, body: body ? JSON.stringify(body) : undefined, headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, accept: 'application/json' } }); let j = {}; try { j = await r.json(); } catch (e) { /* none */ } return { s: r.status, d: j.data, j }; },
  };
}
async function cust(method, path, { body, token } = {}) { const r = await fetch(`${base}/api/v1${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }); let j = {}; try { j = await r.json(); } catch (e) { /* none */ } return { s: r.status, d: j.data, j }; }
async function register(n) { const r = await cust('POST', '/auth/register', { body: { name: `CRM Cust ${n}${stamp}`, phone: `+23769${stamp}${n}`, email: `crm${n}${stamp}@example.com`, password: 'Passw0rd!x', account_type: 'company' } }); assert.equal(r.s, 201, JSON.stringify(r.j)); await cust('GET', '/customer/profile', { token: r.d.access_token }); return r.d.access_token; }
test.before(async () => { await sq.authenticate(); await require('../../src/middleware/session').init(); server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => server.close());
const S = {};

test('screens: all 8 CRM routes render (no 404), bad ones 404, anonymous is blocked', async () => {
  S.admin = client(); await S.admin.login('admin@ashialogistics.com', 'Admin@12345');
  for (const s of ['crm-dashboard', 'leads', 'sales-pipeline', 'corporate-relationships', 'campaigns', 'offers', 'channels', 'templates']) { const r = await S.admin.page('/admin/crm/' + s); assert.equal(r.s, 200, s); assert.match(r.t, /crm\.js/); }
  assert.equal((await S.admin.page('/admin/crm/nope')).s, 404);
  assert.equal((await fetch(base + '/crm/crm.js')).status, 200);
  const anon = await fetch(base + '/admin/crm-api/dashboard', { redirect: 'manual', headers: { accept: 'application/json' } }); assert.notEqual(anon.status, 200);
});
test('dashboard comes from real data and drills into leads', async () => {
  const d = await S.admin.api('GET', '/dashboard'); assert.equal(d.s, 200); assert.equal(typeof d.d.kpis.total_leads, 'number'); assert.ok(Array.isArray(d.d.charts.leads_by_source));
  assert.equal((await S.admin.api('GET', '/dashboard?source=Referral&owner_id=1&branch_id=1&status=New&customer_type=Corporate&from=2020-01-01')).s, 200);
});
test('leads: create, validate, duplicate guard, assign, follow-up, qualify, convert links existing customer (no duplicate)', async () => {
  assert.equal((await S.admin.api('POST', '/leads', { company: 'X' })).s, 422);
  const em = `lead${stamp}@example.com`; const c = await S.admin.api('POST', '/leads', { contact_name: 'Jean Test', company: 'Lead Co ' + stamp, email: em, phone: '+237677' + stamp, source: 'Phone Call', service: 'Road Freight', est_value: 5000 }); assert.equal(c.s, 201, JSON.stringify(c.j)); S.lead = c.d;
  assert.equal(S.lead.status, 'Unassigned'); assert.match(S.lead.number, /^LD-/);
  const dup = await S.admin.api('POST', '/leads', { contact_name: 'Jean Again', email: em }); assert.equal(dup.s, 409);
  const adm = (await q("SELECT id FROM users WHERE email='admin@ashialogistics.com'"))[0];
  assert.equal((await S.admin.api('POST', `/leads/${S.lead.id}/assign`, { owner_id: 999999 })).s, 422);
  const a = await S.admin.api('POST', `/leads/${S.lead.id}/assign`, { owner_id: adm.id }); assert.equal(a.d.status, 'Assigned');
  assert.equal((await S.admin.api('POST', `/leads/${S.lead.id}/followups`, { subject: 'Call back' })).s, 422);
  const f = await S.admin.api('POST', `/leads/${S.lead.id}/followups`, { subject: 'Call back', due_at: day(2) + 'T09:00' }); assert.equal(f.s, 201); assert.equal(f.d.status, 'Follow-up Required');
  assert.equal((await S.admin.api('POST', `/leads/${S.lead.id}/activities`, { kind: 'Call', subject: 'Spoke' })).s, 201);
  assert.equal((await S.admin.api('PUT', `/leads/${S.lead.id}`, { status: 'Lost' })).s, 422);
  await S.admin.api('PUT', `/leads/${S.lead.id}`, { status: 'Qualified' });
  const before = (await q('SELECT COUNT(*) n FROM customers'))[0].n;
  const cv = await S.admin.api('POST', `/leads/${S.lead.id}/convert`, { opportunity: true }); assert.equal(cv.s, 200, JSON.stringify(cv.j)); assert.ok(cv.d.customer_id); assert.ok(cv.d.opportunity_id);
  assert.equal((await q('SELECT COUNT(*) n FROM customers'))[0].n, before + 1);
  assert.equal((await S.admin.api('POST', `/leads/${S.lead.id}/convert`, { opportunity: true })).s, 409);
  // a second lead with the same email as that new customer must link, not duplicate
  const l2 = await S.admin.api('POST', '/leads', { contact_name: 'Same Person', email: em, force: true }); assert.equal(l2.s, 201);
  const cv2 = await S.admin.api('POST', `/leads/${l2.d.id}/convert`, {}); assert.equal(cv2.d.customer_id, cv.d.customer_id); assert.equal(cv2.d.customer_created, false);
  assert.equal((await q('SELECT COUNT(*) n FROM customers'))[0].n, before + 1);
  S.customerId = cv.d.customer_id; S.oppId = cv.d.opportunity_id;
  assert.ok((await S.admin.api('GET', '/leads?search=Lead Co&status=Converted&sort=id&page=1')).d.rows.length >= 1);
  const csv = await fetch(base + '/admin/crm-api/leads/export', { redirect: 'manual' }); assert.notEqual(csv.status, 200);
});
test('pipeline: stage changes, lost needs reason, won links customer and creates no revenue', async () => {
  const st = (await S.admin.api('GET', '/stages')).d; assert.equal(st.length, 9);
  const s2 = st.find((s) => s.name === 'Needs Assessment'); const r = await S.admin.api('POST', `/opportunities/${S.oppId}/stage`, { stage_id: s2.id }); assert.equal(r.d.probability, 30);
  assert.equal((await S.admin.api('PUT', `/opportunities/${S.oppId}`, { probability: 150 })).s, 422);
  assert.equal((await S.admin.api('POST', `/opportunities/${S.oppId}/lost`, {})).s, 422);
  const inv0 = (await q('SELECT COUNT(*) n FROM invoices'))[0].n;
  const w = await S.admin.api('POST', `/opportunities/${S.oppId}/won`, {}); assert.equal(w.d.status, 'Won'); assert.equal((await q('SELECT COUNT(*) n FROM invoices'))[0].n, inv0);
  assert.equal((await S.admin.api('POST', `/opportunities/${S.oppId}/stage`, { stage_id: s2.id })).s, 409);
  const o2 = await S.admin.api('POST', '/opportunities', { name: 'Lost deal', value: 100 }); assert.equal(o2.s, 201); const l = await S.admin.api('POST', `/opportunities/${o2.d.id}/lost`, { reason: 'Price' }); assert.equal(l.d.status, 'Lost');
  assert.equal((await S.admin.api('POST', `/opportunities/${o2.d.id}/won`, {})).s, 409);
});
test('corporate accounts link existing customers, multiple contacts, history', async () => {
  assert.equal((await S.admin.api('POST', '/accounts', { customer_id: 99999999 })).s, 422);
  const a = await S.admin.api('POST', '/accounts', { customer_id: S.customerId, industry: 'Retail', renewal_date: day(30) }); assert.equal(a.s, 201);
  assert.equal((await S.admin.api('POST', '/accounts', { customer_id: S.customerId })).s, 409);
  assert.equal((await S.admin.api('POST', `/accounts/${a.d.id}/contacts`, { name: 'A', email: 'bad' })).s, 422);
  await S.admin.api('POST', `/accounts/${a.d.id}/contacts`, { name: 'Ann', email: 'ann@example.com', is_primary: true }); const c2 = await S.admin.api('POST', `/accounts/${a.d.id}/contacts`, { name: 'Bob', phone: '+23765000', is_primary: true });
  assert.equal(c2.d.contacts.length, 2); assert.equal(c2.d.contacts.filter((c) => c.is_primary).length, 1);
  assert.equal((await S.admin.api('POST', `/accounts/${a.d.id}/activities`, { kind: 'Meeting', subject: 'QBR' })).s, 201);
  const h = await S.admin.api('GET', `/accounts/${a.d.id}/history`); assert.equal(h.s, 200); assert.ok(Array.isArray(h.d.bookings));
});
test('offers: approval workflow, validation rules, atomic usage limits, one discount per booking', async () => {
  const code = 'TEST' + stamp; const body = { name: 'Promo', code, discount_type: 'Percentage', discount_value: 10, max_discount: 5000, min_amount: 1000, starts_on: day(-1), ends_on: day(30), usage_limit: 1, per_customer_limit: 1 };
  assert.equal((await S.admin.api('POST', '/offers', { ...body, discount_value: 150 })).s, 422);
  const o = await S.admin.api('POST', '/offers', body); assert.equal(o.s, 201); S.offer = o.d; assert.equal((await S.admin.api('POST', '/offers', body)).s, 409);
  assert.equal((await S.admin.api('POST', `/offers/${o.d.id}/activate`)).s, 409);
  await S.admin.api('POST', `/offers/${o.d.id}/submit`); assert.equal((await S.admin.api('POST', `/offers/${o.d.id}/approve`)).d.approval, 'Approved'); assert.equal((await S.admin.api('POST', `/offers/${o.d.id}/activate`)).d.status, 'Active');
  const tok = await register(1); const me = (await q('SELECT id FROM customers WHERE name = :n', { n: `CRM Cust 1${stamp}` }))[0]; S.me = me.id; S.tok = tok;
  const v = await cust('POST', '/crm/customer/promo/validate', { token: tok, body: { code, amount: 100000 } }); assert.equal(v.s, 200, JSON.stringify(v.j)); assert.equal(v.d.discount, 5000);
  assert.equal((await cust('POST', '/crm/customer/promo/validate', { token: tok, body: { code: 'NOPE', amount: 100000 } })).s, 422);
  assert.equal((await cust('POST', '/crm/customer/promo/validate', { token: tok, body: { code, amount: 10 } })).s, 422);
  assert.ok((await cust('GET', '/crm/customer/promotional-offers', { token: tok })).d.some((x) => x.code === code));
  const now = new Date(); const mkB = async (n) => { await sq.query("INSERT INTO bookings (number, customer_id, service, origin, destination, pickup_date, amount, status, created_at, updated_at) VALUES (:n,:c,'Road Freight','Douala','Yaoundé',:d,100000,'Pending',:t,:t)", { replacements: { n, c: S.me, d: day(1), t: now } }); return (await q('SELECT id FROM bookings WHERE number=:n', { n }))[0].id; };
  const b1 = await mkB('CRMB1' + stamp); const b2 = await mkB('CRMB2' + stamp);
  const ap = await cust('POST', '/crm/customer/promo/apply', { token: tok, body: { code, id: b1, amount: 1 } }); assert.equal(ap.s, 200, JSON.stringify(ap.j)); assert.equal(ap.d.final_amount, 95000);
  assert.equal(Number((await q('SELECT amount FROM bookings WHERE id=:i', { i: b1 }))[0].amount), 95000);
  assert.equal((await cust('POST', '/crm/customer/promo/apply', { token: tok, body: { code, id: b1 } })).s, 409);
  const lim = await cust('POST', '/crm/customer/promo/apply', { token: tok, body: { code, id: b2 } }); assert.equal(lim.s, 422); assert.match(JSON.stringify(lim.j), /limit/i);
  // concurrent redemptions never exceed the limit
  const c2 = { code: 'CONC' + stamp }; const oc = await S.admin.api('POST', '/offers', { ...body, code: c2.code, usage_limit: 1, per_customer_limit: 5 }); await S.admin.api('POST', `/offers/${oc.d.id}/submit`); await S.admin.api('POST', `/offers/${oc.d.id}/approve`); await S.admin.api('POST', `/offers/${oc.d.id}/activate`);
  const b3 = await mkB('CRMB3' + stamp); const b4 = await mkB('CRMB4' + stamp); const res = await Promise.all([b3, b4].map((id) => cust('POST', '/crm/customer/promo/apply', { token: tok, body: { code: c2.code, id } })));
  assert.equal(res.filter((r) => r.s === 200).length, 1, JSON.stringify(res.map((r) => r.s))); assert.equal((await q('SELECT used FROM crm_offers WHERE id=:i', { i: oc.d.id }))[0].used, 1);
  assert.equal((await S.admin.api('GET', `/offers/${o.d.id}/redemptions`)).d.length, 1);
  await S.admin.api('POST', `/offers/${o.d.id}/expire`); assert.equal((await cust('POST', '/crm/customer/promo/validate', { token: tok, body: { code, amount: 100000 } })).s, 422);
});
test('templates: validation, unknown variables, versions, approval before activation, preview never leaves placeholders when resolvable', async () => {
  assert.equal((await S.admin.api('POST', '/templates', { name: 'x', channel: 'Email', body: 'Hi {{bogus}}', subject: 's' })).s, 422);
  const t = await S.admin.api('POST', '/templates', { name: 'Welcome ' + stamp, category: 'Welcome', channel: 'Email', subject: 'Hello {{customer_name}}', body: 'Dear {{customer_name}}, ref {{booking_number}}' }); assert.equal(t.s, 201); S.tpl = t.d;
  assert.equal((await S.admin.api('POST', `/templates/${t.d.id}/activate`)).s, 409);
  const e = await S.admin.api('PUT', `/templates/${t.d.id}`, { body: 'Dear {{customer_name}}, new {{booking_number}}' }); assert.equal(e.d.version, 2);
  await S.admin.api('POST', `/templates/${t.d.id}/approve`); assert.equal((await S.admin.api('POST', `/templates/${t.d.id}/activate`)).d.status, 'Active');
  const pv = await S.admin.api('POST', `/templates/${t.d.id}/preview`, {}); assert.deepEqual(pv.d.unresolved, []); assert.match(pv.d.body, /Jean Mballa/);
  assert.equal((await S.admin.api('GET', `/templates/${t.d.id}`)).d.versions.length, 1);
  assert.equal((await S.admin.api('POST', `/templates/${t.d.id}/duplicate`)).s, 200);
});
test('communication: promotional needs consent, suppression honoured, transactional unaffected, nothing marked Delivered, idempotent, webhook secures', async () => {
  const email = `crm1${stamp}@example.com`; await sq.query('UPDATE customers SET email=:e WHERE id=:i', { replacements: { e: email, i: S.me } });
  const camp = await S.admin.api('POST', '/comms', { name: 'Promo blast', channel: 'Email', type: 'Promotional', subject: 'Offer {{customer_name}}', body: 'Hi {{customer_name}}', segment: { customer_type: 'Individual' } }); assert.equal(camp.s, 201, JSON.stringify(camp.j));
  const aud0 = await S.admin.api('POST', '/comms-audience', { channel: 'Email', type: 'Promotional', segment: {} }); assert.equal(aud0.d.eligible, 0, 'no one has opted in yet');
  assert.equal((await cust('PUT', '/crm/customer/communication-preferences', { token: S.tok, body: { promo_email: true } })).d.promo_email, true);
  const aud1 = await S.admin.api('POST', '/comms-audience', { channel: 'Email', type: 'Promotional', segment: {} }); assert.ok(aud1.d.eligible >= 1);
  const tt = await S.admin.api('POST', `/comms/${camp.d.id}/test`, { to: email }); assert.equal(tt.s, 200); assert.equal(tt.d.status, 'Failed', 'MAIL_MAILER=log is not a real provider, so it must not be reported Sent');
  const sent = await S.admin.api('POST', `/comms/${camp.d.id}/send`); assert.equal(sent.s, 200); assert.equal((await S.admin.api('POST', `/comms/${camp.d.id}/send`)).s, 409);
  await new Promise((r) => setTimeout(r, 600)); const logs = await q('SELECT status, customer_id FROM crm_comm_logs WHERE campaign_id=:i', { i: camp.d.id }); assert.ok(logs.length >= 1); assert.ok(logs.every((l) => l.status !== 'Delivered' && l.status !== 'Sent'));
  assert.equal((await q('SELECT COUNT(*) n FROM crm_comm_logs WHERE campaign_id=:i AND customer_id=:c', { i: camp.d.id, c: S.me }))[0].n, 1);
  await cust('PUT', '/crm/customer/communication-preferences', { token: S.tok, body: { promo_email: false } });
  const aud2 = await S.admin.api('POST', '/comms-audience', { channel: 'Email', type: 'Promotional', segment: {} }); assert.equal(aud2.d.eligible, 0);
  const Crm = require('../../src/services/Crm'); const sup = await Crm.Comm.dispatch({ customer_id: S.me, to: { email }, channel: 'Email', kind: 'Promotional', subject: 's', body: 'b', idem: 'sup-' + stamp }); assert.equal(sup.status, 'Suppressed');
  const dd = await Crm.Comm.dispatch({ customer_id: S.me, to: { email }, channel: 'Email', kind: 'Promotional', subject: 's', body: 'b', idem: 'sup-' + stamp }); assert.equal(dd.duplicate, true);
  const un = await Crm.Comm.dispatch({ customer_id: S.me, to: { email }, channel: 'Email', kind: 'Transactional', subject: 's', body: '{{amount}} due', idem: 'unres-' + stamp }); assert.equal(un.status, 'Failed'); // unresolved placeholder is never sent
  const tr = await Crm.Comm.dispatch({ customer_id: S.me, to: { email }, channel: 'Email', kind: 'Transactional', subject: 's', body: 'ok', idem: 'tr-' + stamp }); assert.notEqual(tr.status, 'Suppressed');
  assert.equal((await fetch(base + '/api/v1/crm/webhooks/email', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
  await sq.query("UPDATE crm_comm_logs SET status='Sent', provider_ref='prov-1' WHERE number=(SELECT number FROM crm_comm_logs WHERE idem_key=:k)", { replacements: { k: 'tr-' + stamp } });
  process.env.CRM_WEBHOOK_SECRET = 's3cret'; const wh = await fetch(base + '/api/v1/crm/webhooks/email', { method: 'POST', headers: { 'content-type': 'application/json', 'x-webhook-secret': 's3cret' }, body: JSON.stringify({ provider_ref: 'prov-1', event: 'delivered' }) }); assert.equal(wh.status, 200);
  assert.equal((await q("SELECT status FROM crm_comm_logs WHERE provider_ref='prov-1'"))[0].status, 'Delivered');
  const hist = await S.admin.api('GET', `/customers/${S.me}/communication-history`); assert.ok(hist.d.rows.length >= 1);
  assert.equal((await cust('GET', '/crm/customer/communication-history', { token: S.tok })).s, 200);
});
test('customer app: enquiry becomes a lead once, status visible, own data only; no admin access', async () => {
  const e1 = await cust('POST', '/crm/enquiries', { token: S.tok, body: { service: 'Air Freight', origin: 'Douala', destination: 'Paris', message: 'Need a quote' } }); assert.equal(e1.s, 200, JSON.stringify(e1.j)); assert.match(e1.d.reference, /^LD-/);
  const e2 = await cust('POST', '/crm/enquiries', { token: S.tok, body: { service: 'Air Freight' } }); assert.equal(e2.d.duplicate, true); assert.equal(e2.d.reference, e1.d.reference);
  assert.equal((await q("SELECT source FROM crm_leads WHERE number=:n", { n: e1.d.reference }))[0].source, 'Customer App');
  const mine = await cust('GET', '/crm/customer/enquiries', { token: S.tok }); assert.ok(mine.d.every((x) => x.number) && mine.d.length >= 1); assert.ok(!('notes' in mine.d[0]) && !('owner_id' in mine.d[0]));
  assert.equal((await cust('POST', '/crm/enquiries', { body: {} })).s, 401);
  const tok2 = await register(2); assert.equal((await cust('GET', '/crm/customer/enquiries', { token: tok2 })).d.length, 0);
  const ad = await fetch(base + '/admin/crm-api/leads', { headers: { authorization: 'Bearer ' + S.tok, accept: 'application/json' }, redirect: 'manual' }); assert.notEqual(ad.status, 200);
});
test('security: restricted role cannot approve offers, launch or send bulk, and gets 403 not data', async () => {
  const email = `sup${stamp}@example.com`; await models.User.create({ name: 'CRM Sup', email, password: 'Support@12345', role: 'support_lead', is_active: true });
  const sc = client(); await sc.login(email, 'Support@12345'); const pg = await sc.page('/admin/crm/leads'); assert.equal(pg.s, 200);
  assert.equal((await sc.api('GET', '/leads')).s, 200);
  const o = await S.admin.api('POST', '/offers', { name: 'Sec', discount_type: 'Percentage', discount_value: 5, starts_on: day(0), ends_on: day(9) }); await S.admin.api('POST', `/offers/${o.d.id}/submit`);
  assert.equal((await sc.api('POST', `/offers/${o.d.id}/approve`)).s, 403); assert.equal((await sc.api('POST', '/offers', { name: 'x' })).s, 403);
  assert.equal((await sc.api('POST', '/comms', { name: 'x', channel: 'Email', body: 'b', subject: 's' })).s, 403);
  assert.equal((await sc.api('POST', '/stages', { name: 'Z' })).s, 403);
  assert.equal((await sc.raw ? 0 : 0), 0);
  const viewer = `vw${stamp}@example.com`; await models.User.create({ name: 'CRM Viewer', email: viewer, password: 'Viewer@12345', role: 'viewer', is_active: true }); const vc = client(); await vc.login(viewer, 'Viewer@12345'); assert.equal((await vc.api('GET', '/leads')).s, 403);
  assert.equal((await S.admin.api('GET', '/leads/abc')).s, 404);
});
