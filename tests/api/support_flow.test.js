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


const step = async (name, p, ok = [200, 201]) => { const r = await p; if (!ok.includes(r.s)) assert.fail(name + ' -> ' + r.s + ' ' + JSON.stringify(r.j).slice(0, 600)); return r; };
const idOf = (r, k) => (r.d && (r.d[k] ? r.d[k].id : r.d.id));
test('flow: complaint -> claim -> refund -> payment status, escalation, dashboard', async () => {
  S.admin = client(); await S.admin.login('admin@ashialogistics.com', 'Admin@12345'); const fx = await fixture(); const A = S.admin.api;
  const adm = (await q("SELECT id FROM users WHERE email='admin@ashialogistics.com'"))[0];
  const cp = await step('complaint create', A('POST', '/shipment-complaints', { shipment_id: fx.sh, category: 'Missing Package', description: 'Two cartons missing on delivery', priority: 'High', owner_id: adm.id })); const cid = idOf(cp, 'complaint');
  const cd = await step('complaint get', A('GET', '/shipment-complaints/' + cid)); const comp = cd.d.complaint || cd.d; assert.equal(Number(comp.customer_id), fx.customer_id); assert.equal(Number(comp.shipment_id), fx.sh);
  await step('investigate', A('POST', '/shipment-complaints/' + cid + '/investigate', { notes: 'Checked POD with driver', root_cause: 'Handling' }));
  await step('propose', A('POST', '/shipment-complaints/' + cid + '/propose', { proposed_resolution: 'Compensate missing cartons' }));
  const cl = await step('claim create from complaint', A('POST', '/claims', { shipment_id: fx.sh, complaint_id: cid, type: 'Loss', claimed_amount: 80000, cargo_value: 200000, incident_date: new Date().toISOString().slice(0, 10), description: 'Two cartons lost' })); const kid = idOf(cl, 'claim');
  assert.equal(Number((await q('SELECT complaint_id FROM claims WHERE id=:i', { i: kid }))[0].complaint_id), Number(cid));
  await step('claim assign', A('POST', '/claims/' + kid + '/assign', { investigator_id: adm.id }));
  await step('claim investigate', A('POST', '/claims/' + kid + '/investigate', { notes: 'Evidence reviewed' }));
  await sq.query("INSERT INTO support_attachments (entity, entity_id, kind, filename, path, mime, size, visibility, created_at, updated_at) VALUES ('claim', :i, 'proof_of_value', 'proof.pdf', 'x/proof.pdf', 'application/pdf', 10, 'internal', :t, :t)", { replacements: { i: kid, t: new Date() } });
  await step('claim verify', A('POST', '/claims/' + kid + '/verify', { verified_shipment: true, verified_cargo: true }));
  await step('claim assess', A('POST', '/claims/' + kid + '/assess', { estimated_damage: 80000, assessment_notes: 'Liability: transporter' }));
  await step('claim submit', A('POST', '/claims/' + kid + '/submit-approval', {}));
  assert.equal((await A('POST', '/claims/' + kid + '/reject', {})).s >= 400, true, 'reject needs a reason');
  assert.equal((await A('POST', '/claims/' + kid + '/approve', { approved_amount: 70000 })).s, 403, 'submitter cannot approve');
  const em = 'appr' + stamp + '@example.com'; await models.User.create({ name: 'Approver', email: em, password: 'Approver@12345', role: 'super_admin', is_active: true }); const B = client(); await B.login(em, 'Approver@12345');
  await step('claim approve', B.api('POST', '/claims/' + kid + '/approve', { approved_amount: 70000, decision_note: 'OK' }));
  let rid = (await q('SELECT id FROM support_refund_requests WHERE claim_id=:i', { i: kid }))[0]; if (!rid) { const rf = await step('refund from claim', B.api('POST', '/claims/' + kid + '/refund', { requested_amount: 70000, reason: 'Approved loss claim', type: 'Cargo Loss Compensation' })); rid = idOf(rf, 'refund'); } else rid = rid.id;
  assert.equal((await B.api('POST', '/claims/' + kid + '/refund', { requested_amount: 70000, reason: 'dup', type: 'Cargo Loss Compensation' })).s >= 400, true, 'duplicate refund blocked');
  for (const p of ['submit', 'verify', 'approve']) await step('refund ' + p, B.api('POST', '/refund-compensation/' + rid + '/' + p, { approved_amount: 70000, remarks: 'ok' }), p === 'submit' ? [200, 201, 409] : [200, 201]);
  const rr = (await q('SELECT status, payment_status FROM support_refund_requests WHERE id=:i', { i: rid }))[0]; assert.notEqual(rr.payment_status, 'Paid', 'approval must not mark paid');
  const pr = await step('refund process', B.api('POST', '/refund-compensation/' + rid + '/process', { payment_method: 'Bank Transfer', settlement_ref: 'MAN-' + stamp }));
  await step('refund confirm', B.api('POST', '/refund-compensation/' + rid + '/confirm-payment', { payment_reference: 'BANK-' + stamp })); assert.equal((await q('SELECT payment_status FROM support_refund_requests WHERE id=:i', { i: rid }))[0].payment_status, 'Paid');
  const es = await step('escalate complaint', A('POST', '/shipment-complaints/' + cid + '/escalate', { reason: 'Unresolved after SLA', level: 2 })); const eid = idOf(es, 'escalation');
  await step('esc assign', A('POST', '/escalations/' + eid + '/assign', { to_user_id: adm.id })); await step('esc resolve', A('POST', '/escalations/' + eid + '/resolve', { resolution: 'Compensation agreed', root_cause: 'Handling error at hub' })); await step('esc close', A('POST', '/escalations/' + eid + '/close', {}));
  assert.ok((await step('esc history', A('GET', '/escalations/' + eid + '/history'))).d.length >= 2);
  const d = await step('dashboard', A('GET', '/dashboard')); assert.ok(d.d.kpis);
});
