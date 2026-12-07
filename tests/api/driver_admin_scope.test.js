'use strict';
// Transporter-scoped admin accounts only see their own transporter's drivers; legacy partner driver creation no longer bypasses compliance.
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
    async login(email, password) { const l = await (await req('/login')).text(); await form('/login', new URLSearchParams({ _token: tok(l), email, password }).toString()); const tf = await (await req('/2fa')).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf); if (code) await form('/2fa', `_token=${tok(tf)}&${code[1].split('').map((d) => `code[]=${d}`).join('&')}`); csrf = /data-token="([^"]+)"/.exec(await (await req('/admin/drivers/driver-list')).text())[1]; },
    async api(m, p, body) { const r = await req('/admin/driver-api' + p, { method: m, body: body ? JSON.stringify(body) : undefined, headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, accept: 'application/json' } }); let j = {}; try { j = await r.json(); } catch (e) { /* none */ } return { s: r.status, d: j.data, j }; },
  };
}
test.before(async () => { await sq.authenticate(); await require('../../src/middleware/session').init(); server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => server.close());

test('a transporter-scoped admin only reaches its own drivers', async () => {
  const t1 = await ins('transporters', { code: `SC1${stamp}`, name: `Scope One ${stamp}`, country: 'Cameroon', status: 'Active', kyc_status: 'Approved', onboarding_status: 'Approved' });
  const t2 = await ins('transporters', { code: `SC2${stamp}`, name: `Scope Two ${stamp}`, country: 'Cameroon', status: 'Active', kyc_status: 'Approved', onboarding_status: 'Approved' });
  const d1 = await ins('drivers', { code: `DS1${stamp}`, name: 'Own Driver', phone: `+23761${stamp}1`, licence: 'L1', status: 'Available', transporter_id: t1 });
  const d2 = await ins('drivers', { code: `DS2${stamp}`, name: 'Other Driver', phone: `+23761${stamp}2`, licence: 'L2', status: 'Available', transporter_id: t2 });
  const u = await models.User.create({ name: 'Scoped', email: `scope${stamp}@example.com`, password: 'Scoped@12345', role: 'super_admin', is_active: true });
  await sq.query('UPDATE users SET scope_transporter_id = :t WHERE id = :i', { replacements: { t: t1, i: u.id } });
  const S = client(); await S.login(`scope${stamp}@example.com`, 'Scoped@12345');
  let r = await S.api('GET', '/drivers'); assert.equal(r.s, 200); const ids = r.d.rows.map((x) => x.id); assert.ok(ids.includes(d1) && !ids.includes(d2), 'list is limited to the own transporter');
  r = await S.api('GET', '/drivers?transporter_id=' + t2); assert.ok(!r.d.rows.map((x) => x.id).includes(d2), 'a transporter filter cannot widen the scope');
  assert.equal((await S.api('GET', `/drivers/${d1}`)).s, 200);
  assert.equal((await S.api('GET', `/drivers/${d2}`)).s, 404);
  assert.equal((await S.api('GET', `/drivers/${d2}/licences`)).s, 404);
  assert.equal((await S.api('POST', `/drivers/${d2}/suspend`, { category: 'Other', reason: 'cross-transporter attempt' })).s, 404);
  assert.equal((await S.api('GET', '/licences')).s, 403, 'portal-wide pages are closed');
  assert.equal((await S.api('GET', `/licences?driver_id=${d2}`)).s, 403);
  r = await S.api('GET', '/reference'); assert.equal(r.s, 200); assert.deepEqual(r.d.transporters.map((x) => x.id), [t1]); assert.ok(!r.d.drivers.some((x) => x.id === d2));
  // an unscoped admin still sees both
  const A = client(); await A.login('admin@ashialogistics.com', 'Admin@12345'); r = await A.api('GET', '/drivers?size=100'); const all = r.d.rows.map((x) => x.id); assert.ok(all.includes(d1) && all.includes(d2));
});
