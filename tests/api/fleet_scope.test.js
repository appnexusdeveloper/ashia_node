'use strict';
// Fleet access scoping over real HTTP logins (branch- and transporter-scoped admins) and the vendor link on expenses.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
const sq = models.sequelize;
const stamp = Date.now().toString().slice(-6); let server; let base;
const now = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const q = (sql, r = {}) => sq.query(sql, { replacements: r, type: 'SELECT' });
const ins = async (t, row) => { row = { created_at: now(), updated_at: now(), ...row }; const k = Object.keys(row); await sq.query(`INSERT INTO ${t} (${k.join(',')}) VALUES (${k.map((x) => ':' + x).join(',')})`, { replacements: row }); return Number((await q(`SELECT MAX(id) n FROM ${t}`))[0].n); };
function client() {
  const jar = {}; let csrf; const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  const req = async (p, o = {}) => { const r = await fetch(base + p, { redirect: 'manual', ...o, headers: { cookie: cookies(), ...(o.headers || {}) } }); for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); } return r; };
  const tok = (h) => (/name="_token" value="([^"]+)"/.exec(h) || [])[1]; const form = (p, b) => req(p, { method: 'POST', body: b, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  return {
    async login(email, password) { const l = await (await req('/login')).text(); await form('/login', new URLSearchParams({ _token: tok(l), email, password }).toString()); const tf = await (await req('/2fa')).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf); if (code) await form('/2fa', `_token=${tok(tf)}&${code[1].split('').map((d) => `code[]=${d}`).join('&')}`); csrf = /data-token="([^"]+)"/.exec(await (await req('/admin/fleet/all-vehicles')).text())[1]; },
    async api(m, p, body) { const r = await req('/admin/vehicles-api' + p, { method: m, body: body ? JSON.stringify(body) : undefined, headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, accept: 'application/json' } }); let j = {}; try { j = await r.json(); } catch (e) { /* none */ } return { s: r.status, d: j.data, j }; },
  };
}

test.before(async () => { await sq.authenticate(); await require('../../src/middleware/session').init(); server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; });
const made = { v: [], u: [], t: [], ven: [] };
test.after(async () => {
  for (const id of made.v) {
    await sq.query(`DELETE FROM expenses WHERE id IN (SELECT ledger_expense_id FROM vehicle_expenses WHERE vehicle_id=${id})`).catch(() => {});
    for (const t of ['vehicle_expenses', 'vehicle_status_history', 'vehicle_documents', 'vehicle_assignments', 'vehicle_ownership_records', 'fleet_notifications']) await sq.query(`DELETE FROM ${t} WHERE vehicle_id=${id}`).catch(() => {});
  }
  for (const [t, a] of [['vehicles', made.v], ['users', made.u], ['transporters', made.t], ['vendors', made.ven]]) for (const id of a) await sq.query(`DELETE FROM ${t} WHERE id=${id}`).catch(() => {});
  server.close();
});

test('branch-scoped and transporter-scoped admins only reach their own vehicles; expenses link to vendors', async () => {
  const brs = await q('SELECT id FROM branches ORDER BY id LIMIT 2'); assert.equal(brs.length, 2);
  const t1 = await ins('transporters', { code: `FS1${stamp}`, name: `Fleet Scope One ${stamp}`, country: 'Cameroon', status: 'Active', kyc_status: 'Approved', onboarding_status: 'Approved' });
  const t2 = await ins('transporters', { code: `FS2${stamp}`, name: `Fleet Scope Two ${stamp}`, country: 'Cameroon', status: 'Active', kyc_status: 'Approved', onboarding_status: 'Approved' });
  made.t.push(t1, t2);
  const mk = async (n, br, tr) => { const id = await ins('vehicles', { code: `VS${n}${stamp}`, plate: `SC-${n}${stamp}-KD`, type: 'Flatbed 40T', category: 'Heavy Truck', status: 'Available', branch_id: br, transporter_id: tr, country: 'Cameroon' }); made.v.push(id); return id; };
  const v1 = await mk(1, brs[0].id, t1); const v2 = await mk(2, brs[1].id, t2);
  const mkUser = async (tag, col, val) => {
    const u = await models.User.create({ name: 'Scoped ' + tag, email: `${tag}${stamp}@example.com`, password: 'Scoped@12345', role: 'super_admin', is_active: true }); made.u.push(u.id);
    await sq.query(`UPDATE users SET ${col} = :v WHERE id = :i`, { replacements: { v: val, i: u.id } }); return `${tag}${stamp}@example.com`;
  };
  const ids = (r) => r.d.rows.map((x) => x.id);

  // branch-scoped admin (users.branch_id)
  const B = client(); await B.login(await mkUser('brscope', 'branch_id', brs[0].id), 'Scoped@12345');
  let r = await B.api('GET', '/?size=200'); assert.equal(r.s, 200); assert.ok(ids(r).includes(v1) && !ids(r).includes(v2), 'branch list is limited');
  assert.equal((await B.api('GET', `/${v1}`)).s, 200); assert.equal((await B.api('GET', `/${v2}`)).s, 404); assert.equal((await B.api('GET', `/${v2}/expenses`)).s, 404);
  assert.equal((await B.api('POST', `/${v2}/suspend`, { reason: 'cross-branch attempt' })).s, 404);

  // transporter-scoped admin (users.scope_transporter_id)
  const T = client(); await T.login(await mkUser('trscope', 'scope_transporter_id', t1), 'Scoped@12345');
  r = await T.api('GET', '/?size=200'); assert.ok(ids(r).includes(v1) && !ids(r).includes(v2), 'transporter list is limited');
  assert.equal((await T.api('GET', `/${v1}`)).s, 200); assert.equal((await T.api('GET', `/${v2}`)).s, 404);

  for (const c of [B, T]) for (const ep of ['overview', 'history', 'audit', 'registration', 'specifications', 'eligibility', 'ownership', 'assignments', 'documents', 'compliance', 'maintenance', 'fuel', 'fuel-summary', 'expenses', 'cost-summary', 'performance', 'utilization', 'trips', 'gps']) assert.equal((await c.api('GET', `/${v2}/${ep}`)).s, 404, ep + ' must not cross the scope boundary');
  // unscoped admin sees both; an expense can name an active vendor and refuses an unknown one
  const A = client(); await A.login('admin@ashialogistics.com', 'Admin@12345'); r = await A.api('GET', '/?size=200'); assert.ok(ids(r).includes(v1) && ids(r).includes(v2));
  const ven = await ins('vendors', { code: `VN${stamp}`, name: `Fleet Vendor ${stamp}`, category: 'Workshop', status: 'Active' }); made.ven.push(ven);
  const day = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
  r = await A.api('POST', `/${v1}/expenses`, { category: 'Tolls', amount: 7000, expense_date: day, vendor_id: 99999999 }); assert.equal(r.s, 422);
  r = await A.api('POST', `/${v1}/expenses`, { category: 'Tolls', amount: 7000, expense_date: day, vendor_id: ven }); assert.equal(r.s, 201, JSON.stringify(r.j));
  r = await A.api('GET', `/${v1}/expenses`); assert.equal(r.d.rows[0].vendor_name, `Fleet Vendor ${stamp}`); assert.ok(r.d.rows[0].ledger_number);
});
