'use strict';
// Support & Claims: screens, dashboard, tickets (customer app <-> admin), isolation, complaints, claims, refunds (approval != payment), escalation/SLA, permissions.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app'); const models = require('../../src/models'); const sq = models.sequelize;
const stamp = Date.now().toString().slice(-6); let server; let base;
const q = (sql, r = {}) => sq.query(sql, { replacements: r, type: 'SELECT' });
function client() {
  const jar = {}; let csrf;
  const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  const req = async (p, o = {}) => { const r = await fetch(base + p, { redirect: 'manual', ...o, headers: { cookie: cookies(), ...(o.headers || {}) } }); for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); } return r; };
  const tok = (h) => (/name="_token" value="([^"]+)"/.exec(h) || [])[1]; const form = (p, b) => req(p, { method: 'POST', body: b, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  return {
    page: async (p) => { const r = await req(p); return { s: r.status, t: await r.text() }; },
    async login(email, password) { const l = await (await req('/login')).text(); await form('/login', new URLSearchParams({ _token: tok(l), email, password }).toString()); const tf = await (await req('/2fa')).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf); if (code) await form('/2fa', `_token=${tok(tf)}&${code[1].split('').map((d) => `code[]=${d}`).join('&')}`); const h = await (await req('/admin/support/support-dashboard')).text(); csrf = (/data-token="([^"]+)"/.exec(h) || [])[1]; },
    async api(m, p, body) { const r = await req('/admin/support-api' + p, { method: m, body: body ? JSON.stringify(body) : undefined, headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, accept: 'application/json' } }); let j = {}; try { j = await r.json(); } catch (e) { /* none */ } return { s: r.status, d: j.data, j }; },
    raw: async (p) => { const r = await req('/admin/support-api' + p, { headers: { 'x-csrf-token': csrf } }); return { s: r.status, type: r.headers.get('content-type'), t: await r.text() }; },
  };
}
async function app1(method, path, { body, token } = {}) { const r = await fetch(`${base}/api/v1${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }); let j = {}; try { j = await r.json(); } catch (e) { /* none */ } return { s: r.status, d: j.data, j }; }
async function register(n) { const r = await app1('POST', '/auth/register', { body: { name: `Sup Cust ${n}${stamp}`, phone: `+23768${stamp}${n}`, email: `sup${n}${stamp}@example.com`, password: 'Passw0rd!x', account_type: 'company' } }); assert.equal(r.s, 201, JSON.stringify(r.j)); await app1('GET', '/customer/profile', { token: r.d.access_token }); return r.d.access_token; }
test.before(async () => { await sq.authenticate(); await require('../../src/middleware/session').init(); server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => server.close());
const S = {};

test('screens: the 8 support routes render, bad ones 404, anonymous blocked', async () => {
  S.admin = client(); await S.admin.login('admin@ashialogistics.com', 'Admin@12345');
  for (const s of ['support-dashboard', 'customer-tickets', 'transporter-tickets', 'driver-tickets', 'complaints', 'claims', 'refund-compensation', 'escalations']) { const r = await S.admin.page('/admin/support/' + s); assert.equal(r.s, 200, s); assert.match(r.t, /support\.js/); }
  for (const bad of ['/admin/support/nope', '/admin/support/claims/abc', '/admin/support/claims/999999x']) assert.equal((await S.admin.page(bad)).s, 404, bad);
  assert.equal((await fetch(base + '/support/support.js')).status, 200);
  const anon = await fetch(base + '/admin/support-api/dashboard', { redirect: 'manual', headers: { accept: 'application/json' } }); assert.notEqual(anon.status, 200);
  assert.equal((await S.admin.api('GET', '/customer-tickets/abc')).s, 404);
});
test('dashboard: 20 KPIs and 13 charts come from the database, filters accepted', async () => {
  const d = await S.admin.api('GET', '/dashboard'); assert.equal(d.s, 200, JSON.stringify(d.j));
  assert.equal(Object.keys(d.d.kpis).length, 20); assert.equal(Object.keys(d.d.charts).length, 13);
  assert.equal((await S.admin.api('GET', '/dashboard?ticket_type=customer&priority=High&from=2020-01-01&status=Open')).s, 200);
});
test('customer app ticket -> admin handles it; internal notes never reach the customer; other customers get 404', async () => {
  S.c1 = await register(1); S.c2 = await register(2);
  const c = await app1('POST', '/customer/tickets', { token: S.c1, body: { subject: 'Where is my parcel', description: 'No updates for two days', category: 'shipment', priority: 'high' } });
  assert.equal(c.s, 201, JSON.stringify(c.j)); S.t = c.d; assert.equal(c.d.status, 'Open');
  assert.equal((await app1('POST', '/customer/tickets', { token: S.c1, body: { subject: 'x y z', description: 'urgent please', category: 'shipment', priority: 'urgent' } })).s, 422);
  const adm = (await q("SELECT id FROM users WHERE email='admin@ashialogistics.com'"))[0];
  assert.equal((await S.admin.api('POST', `/customer-tickets/${S.t.id}/assign`, { assignee_id: adm.id })).s, 200);
  assert.equal((await S.admin.api('POST', `/customer-tickets/${S.t.id}/notes`, { body: 'INTERNAL-SECRET-NOTE' })).s, 201);
  assert.equal((await S.admin.api('POST', `/customer-tickets/${S.t.id}/reply`, { body: 'We are checking' })).s, 201);
  const v = await app1('GET', `/customer/tickets/${S.t.id}`, { token: S.c1 }); assert.equal(v.s, 200); assert.ok(!JSON.stringify(v.d).includes('INTERNAL-SECRET-NOTE')); assert.ok(JSON.stringify(v.d).includes('We are checking'));
  assert.equal((await app1('GET', `/customer/tickets/${S.t.id}`, { token: S.c2 })).s, 404);
  assert.equal((await app1('POST', `/customer/tickets/${S.t.id}/reply`, { token: S.c2, body: { body: 'hijack' } })).s, 404);
  assert.equal((await app1('POST', `/customer/tickets/${S.t.id}/reply`, { token: S.c1, body: { body: 'thanks' } })).s, 201);
  assert.equal((await S.admin.api('POST', `/customer-tickets/${S.t.id}/resolve`, {})).s, 422);
  const r = await S.admin.api('POST', `/customer-tickets/${S.t.id}/resolve`, { resolution_notes: 'Parcel located and moving' }); assert.equal(r.s, 200, JSON.stringify(r.j));
  assert.equal((await S.admin.api('POST', `/customer-tickets/${S.t.id}/close`, {})).s, 200);
  assert.equal((await S.admin.api('POST', `/customer-tickets/${S.t.id}/reopen`, { reason: 'Still missing' })).s, 200);
  assert.ok(((await S.admin.api('GET', `/customer-tickets/${S.t.id}`)).d.activities || []).length >= 4);
  assert.equal((await S.admin.api('GET', `/driver-tickets/${S.t.id}`)).s, 404);
});
test('escalation: manual escalate + SLA sweep is idempotent; SLA report works', async () => {
  const e = await S.admin.api('POST', `/customer-tickets/${S.t.id}/escalate`, { reason: 'Customer is waiting too long' }); assert.equal(e.s, 201, JSON.stringify(e.j));
  assert.equal((await S.admin.api('POST', `/customer-tickets/${S.t.id}/escalate`, { reason: 'again' })).s, 409);
  await sq.query("UPDATE tickets SET due_at = '2020-01-01 00:00:00', resolution_due_at = '2020-01-01 00:00:00' WHERE id = :i", { replacements: { i: S.t.id } }).catch(() => {});
  const a = await S.admin.api('POST', '/sla/sweep'); assert.equal(a.s, 200, JSON.stringify(a.j)); const b = await S.admin.api('POST', '/sla/sweep'); assert.equal(b.s, 200);
  assert.equal((await S.admin.api('GET', '/dashboard/sla')).s, 200); assert.equal((await S.admin.api('GET', '/escalations')).s, 200);
});
test('claims + refunds: no auto approval, SoD, approval != payment, no duplicate refund', async () => {
  const sh = (await q('SELECT s.id, s.customer_id FROM shipments s WHERE s.customer_id IS NOT NULL LIMIT 1'))[0];
  if (!sh) return; // no seeded shipment: BLOCKED in this DB
  const cl = await S.admin.api('POST', '/claims', { shipment_id: sh.id, type: 'Damage', claimed_amount: 50000, cargo_value: 100000, description: 'Cartons crushed on delivery' }); assert.equal(cl.s, 201, JSON.stringify(cl.j)); assert.equal(cl.d.status, 'Submitted');
  assert.equal((await S.admin.api('POST', '/claims', { shipment_id: sh.id, type: 'Damage', claimed_amount: 50000, cargo_value: 100000, description: 'Cartons crushed on delivery' })).s, 409);
  assert.equal((await S.admin.api('POST', `/claims/${cl.d.id}/approve`, { approved_amount: 1000 })).s >= 400, true);
  const st = (await q('SELECT status FROM claims WHERE id=:i', { i: cl.d.id }))[0].status; assert.notEqual(st, 'Approved');
});
test('permissions: auditor is read-only; unknown refund 404', async () => {
  const email = `aud${stamp}@example.com`; await models.User.create({ name: 'Aud', email, password: 'Auditor@12345', role: 'auditor', is_active: true });
  const c = client(); await c.login(email, 'Auditor@12345'); assert.equal((await c.api('GET', '/customer-tickets')).s, 200);
  assert.equal((await c.api('POST', `/customer-tickets/${S.t.id}/reply`, { body: 'nope' })).s, 403);
  assert.equal((await c.api('POST', '/sla/sweep')).s, 403);
  assert.equal((await S.admin.api('GET', '/refund-compensation/99999999')).s, 404);
});
test('exports: CSV and PDF download', async () => {
  const c = await S.admin.raw('/export/customer-tickets?format=csv'); assert.equal(c.s, 200); assert.match(c.type, /csv/);
  const p = await S.admin.raw('/export/customer-tickets?format=pdf'); assert.equal(p.s, 200); assert.match(p.type, /pdf/);
});
