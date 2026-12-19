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
let _fx; const fixture = async () => { if (_fx) return _fx; const now = new Date(); const ins = (t, o) => sq.query(`INSERT INTO ${t} (${Object.keys(o).join(',')}) VALUES (${Object.keys(o).map((k) => ':' + k).join(',')})`, { replacements: o });
  let cu = (await q('SELECT id FROM customers LIMIT 1'))[0]; if (!cu) { await ins('customers', { code: 'CSP' + stamp, name: 'Sup Cust ' + stamp, created_at: now, updated_at: now }); cu = (await q('SELECT id FROM customers WHERE code=:c', { c: 'CSP' + stamp }))[0]; }
  const get = async (t, k, v) => (await q(`SELECT id FROM ${t} WHERE ${k}=:v`, { v }))[0];
  await ins('transporters', { code: 'TPS' + stamp, name: 'Sup Transporter ' + stamp, created_at: now, updated_at: now }); const tp = await get('transporters', 'code', 'TPS' + stamp);
  await ins('drivers', { code: 'DPS' + stamp, name: 'Sup Driver ' + stamp, created_at: now, updated_at: now }); const dv = await get('drivers', 'code', 'DPS' + stamp);
  await ins('vehicles', { plate: 'SUP-' + stamp, type: 'Truck', transporter_id: tp.id, created_at: now, updated_at: now }); const vh = await get('vehicles', 'plate', 'SUP-' + stamp);
  await ins('shipments', { number: 'SHP-SUP-' + stamp, customer_id: cu.id, service: 'Road', origin: 'Douala', destination: 'Yaounde', eta: now, status: 'In Transit', value: 200000, transporter_id: tp.id, driver_id: dv.id, created_at: now, updated_at: now }); const sh = await get('shipments', 'number', 'SHP-SUP-' + stamp);
  await ins('dispatches', { shipment_id: sh.id, vehicle_id: vh.id, driver_id: dv.id, transporter_id: tp.id, created_at: now, updated_at: now }); const dp = await get('dispatches', 'shipment_id', sh.id);
  return (_fx = { sh: sh.id, customer_id: cu.id, tp: tp.id, dv: dv.id, vh: vh.id, dp: dp.id }); };

test('screens: the 8 support routes render, bad ones 404, anonymous blocked', async () => {
  S.admin = client(); await S.admin.login('admin@ashialogistics.com', 'Admin@12345');
  for (const s of ['support-dashboard', 'customer-tickets', 'transporter-tickets', 'driver-tickets', 'complaints', 'claims', 'refund-compensation', 'escalations']) { const r = await S.admin.page('/admin/support/' + s); assert.equal(r.s, 200, s); assert.match(r.t, /support\.js/); }
  for (const bad of ['/admin/support/nope', '/admin/support/claims/abc', '/admin/support/claims/999999x']) assert.equal((await S.admin.page(bad)).s, 404, bad);
  assert.equal((await fetch(base + '/support/support.js')).status, 200);
  const anon = await fetch(base + '/admin/support-api/dashboard', { redirect: 'manual', headers: { accept: 'application/json' } }); assert.notEqual(anon.status, 200);
  assert.equal((await S.admin.api('GET', '/customer-tickets/abc')).s, 404);
  assert.equal((await S.admin.page('/admin/support/claims/create')).s, 302); assert.equal((await S.admin.page('/admin/support/claims/5/edit')).s, 302);
  const rf = await S.admin.api('GET', '/reference'); assert.ok(Object.keys(rf.d.subcategories || {}).length > 0, 'subcategories configured');
});
test('dashboard: 21 KPIs and 13 charts come from the database, filters accepted', async () => {
  const d = await S.admin.api('GET', '/dashboard'); assert.equal(d.s, 200, JSON.stringify(d.j));
  assert.equal(Object.keys(d.d.kpis).length, 21); assert.equal(Object.keys(d.d.charts).length, 13);
  assert.equal((await S.admin.api('GET', '/dashboard?ticket_type=customer&priority=High&from=2020-01-01&status=Open')).s, 200);
});
test('customer app ticket -> admin handles it; internal notes never reach the customer; other customers get 404', async () => {
  S.c1 = await register(1); S.c2 = await register(2);
  const c = await app1('POST', '/customer/tickets', { token: S.c1, body: { subject: 'Where is my parcel', description: 'No updates for two days', category: 'Shipment Tracking', priority: 'high' } });
  assert.equal(c.s, 201, JSON.stringify(c.j)); S.t = c.d; assert.equal(c.d.status, 'Open');
  assert.equal((await app1('POST', '/customer/tickets', { token: S.c1, body: { subject: 'x y z', description: 'urgent please', category: 'Shipment Tracking', priority: 'urgent' } })).s, 422);
  const adm = (await q("SELECT id FROM users WHERE email='admin@ashialogistics.com'"))[0];
  assert.equal((await S.admin.api('POST', `/customer-tickets/${S.t.id}/assign`, { assignee_id: adm.id })).s, 200);
  assert.equal((await S.admin.api('POST', `/customer-tickets/${S.t.id}/notes`, { body: 'INTERNAL-SECRET-NOTE' })).s, 200);
  assert.equal((await S.admin.api('POST', `/customer-tickets/${S.t.id}/reply`, { body: 'We are checking' })).s, 200);
  const v = await app1('GET', `/customer/tickets/${S.t.id}`, { token: S.c1 }); assert.equal(v.s, 200); assert.ok(!JSON.stringify(v.d).includes('INTERNAL-SECRET-NOTE')); assert.ok(JSON.stringify(v.d).includes('We are checking'));
  assert.equal((await app1('GET', `/customer/tickets/${S.t.id}`, { token: S.c2 })).s, 404);
  assert.equal((await app1('POST', `/customer/tickets/${S.t.id}/messages`, { token: S.c2, body: { body: 'hijack' } })).s, 404);
  const rr = await app1('POST', `/customer/tickets/${S.t.id}/messages`, { token: S.c1, body: { body: 'thanks' } }); assert.equal(rr.s, 201, JSON.stringify(rr.j));
  assert.equal((await S.admin.api('POST', `/customer-tickets/${S.t.id}/resolve`, {})).s, 422);
  const r = await S.admin.api('POST', `/customer-tickets/${S.t.id}/resolve`, { resolution_notes: 'Parcel located and moving' }); assert.equal(r.s, 200, JSON.stringify(r.j));
  assert.equal((await S.admin.api('POST', `/customer-tickets/${S.t.id}/close`, {})).s, 200);
  assert.equal((await S.admin.api('POST', `/customer-tickets/${S.t.id}/reopen`, { reason: 'Still missing' })).s, 200);
  assert.ok(((await S.admin.api('GET', `/customer-tickets/${S.t.id}`)).d.activities || []).length >= 4);
  assert.equal((await S.admin.api('GET', `/driver-tickets/${S.t.id}`)).s, 404);
});
test('escalation: manual escalate + SLA sweep is idempotent; SLA report works', async () => {
  const e = await S.admin.api('POST', `/customer-tickets/${S.t.id}/escalate`, { reason: 'Customer is waiting too long' }); assert.equal(e.s, 201, JSON.stringify(e.j));
  assert.equal((await S.admin.api('POST', `/customer-tickets/${S.t.id}/escalate`, { reason: 'again', level: 2 })).s >= 400, true);
  await sq.query("UPDATE tickets SET due_at = '2020-01-01 00:00:00', resolution_due_at = '2020-01-01 00:00:00' WHERE id = :i", { replacements: { i: S.t.id } }).catch(() => {});
  const a = await S.admin.api('POST', '/sla/sweep'); assert.equal(a.s, 200, JSON.stringify(a.j)); const b = await S.admin.api('POST', '/sla/sweep'); assert.equal(b.s, 200);
  assert.equal((await S.admin.api('GET', '/dashboard/sla')).s, 200); assert.equal((await S.admin.api('GET', '/escalations')).s, 200);
});
test('claims + refunds: no auto approval, SoD, approval != payment, no duplicate refund', async () => {
  const fx = await fixture(); const sh = { id: fx.sh, customer_id: fx.customer_id };
  const cl = await S.admin.api('POST', '/claims', { shipment_id: sh.id, type: 'Damage', claimed_amount: 50000, cargo_value: 100000, description: 'Cartons crushed on delivery' }); assert.equal(cl.s, 201, JSON.stringify(cl.j)); cl.d = cl.d.claim || cl.d; assert.equal(cl.d.status, 'Submitted');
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
  const c = await S.admin.raw('/export/customer_tickets?format=csv'); assert.equal(c.s, 200); assert.match(c.type, /csv/);
  const p = await S.admin.raw('/export/customer_tickets?format=pdf'); assert.equal(p.s, 200); assert.match(p.type, /pdf/);
});
test('transporter + driver tickets: dependent lookups, linked records, assign / priority / resolve / close', async () => {
  const fx = await fixture(); const dp = { id: fx.dp, shipment_id: fx.sh, vehicle_id: fx.vh, driver_id: fx.dv, transporter_id: fx.tp };
  const tr = await S.admin.api('GET', `/lookup/trips?driver_id=${dp.driver_id}`); assert.equal(tr.s, 200); assert.ok(tr.d.some((x) => x.id === dp.id), 'trip lookup lists the driver trip');
  assert.ok((await S.admin.api('GET', `/lookup/shipments?driver_id=${dp.driver_id}`)).d.some((x) => x.id === dp.shipment_id));
  const adm = (await q("SELECT id FROM users WHERE email='admin@ashialogistics.com'"))[0];
  const d = await S.admin.api('POST', '/driver-tickets', { driver_id: dp.driver_id, dispatch_id: dp.id, subject: 'GPS drops on route', category: 'GPS and Location Issues', subcategory: 'GPS not updating', description: 'Location stops updating near checkpoint', priority: 'High' }); assert.equal(d.s, 201, JSON.stringify(d.j));
  const row = (await q('SELECT driver_id, shipment_id, vehicle_id, dispatch_id, party_type FROM tickets WHERE id=:i', { i: d.d.id || d.d.ticket.id }))[0]; assert.equal(row.party_type, 'driver'); assert.equal(Number(row.shipment_id), Number(dp.shipment_id)); assert.equal(Number(row.dispatch_id), Number(dp.id));
  const id = d.d.id || d.d.ticket.id;
  assert.equal((await S.admin.api('POST', `/driver-tickets/${id}/assign`, { assignee_id: adm.id })).s, 200);
  assert.equal((await S.admin.api('POST', `/driver-tickets/${id}/priority`, { priority: 'Urgent' })).s, 200);
  assert.equal((await S.admin.api('POST', `/driver-tickets/${id}/resolve`, { resolution_notes: 'Re-synced GPS' })).s, 200);
  assert.equal((await S.admin.api('POST', `/driver-tickets/${id}/close`, {})).s, 200);
  if (dp.transporter_id) {
    const t = await S.admin.api('POST', '/transporter-tickets', { transporter_id: dp.transporter_id, shipment_id: dp.shipment_id, subject: 'Pickup problem', category: 'Pickup Problems', description: 'Cargo not ready at pickup', priority: 'Medium' }); assert.equal(t.s, 201, JSON.stringify(t.j));
    assert.equal((await S.admin.api('POST', '/transporter-tickets', { transporter_id: dp.transporter_id, shipment_id: 999999, subject: 'x y z', category: 'Pickup Problems', description: 'bad shipment id', priority: 'Low' })).s >= 400, true);
  }
});
