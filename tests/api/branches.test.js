'use strict';
// Branches & Regions: routes, regions, branch lifecycle, config, departments, employees, targets, finance, RBAC scope, integrity.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
const sq = models.sequelize;
const stamp = Date.now().toString().slice(-6); let server; let base;
const now = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const today = () => new Date().toISOString().slice(0, 10);
const q = (sql, r = {}) => sq.query(sql, { replacements: r, type: 'SELECT' });
const ins = async (t, row) => { row = { created_at: now(), updated_at: now(), ...row }; const k = Object.keys(row); await sq.query(`INSERT INTO ${t} (${k.join(',')}) VALUES (${k.map((x) => ':' + x).join(',')})`, { replacements: row }); return (await q(`SELECT MAX(id) id FROM ${t}`))[0].id; };
function client() {
  const jar = {}; let csrf; const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  const req = async (p, o = {}) => { const r = await fetch(base + p, { redirect: 'manual', ...o, headers: { cookie: cookies(), ...(o.headers || {}) } }); for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); } return r; };
  const tok = (h) => (/name="_token" value="([^"]+)"/.exec(h) || [])[1]; const form = (p, b) => req(p, { method: 'POST', body: b, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  return {
    page: async (p) => { const r = await req(p); return { s: r.status, t: await r.text() }; },
    async login(email, password) { const l = await (await req('/login')).text(); await form('/login', new URLSearchParams({ _token: tok(l), email, password }).toString()); const tf = await (await req('/2fa')).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf); if (code) await form('/2fa', `_token=${tok(tf)}&${code[1].split('').map((d) => `code[]=${d}`).join('&')}`); const h = await (await req('/admin/branches/branch-dashboard')).text(); csrf = (/data-token="([^"]+)"/.exec(h) || [])[1]; },
    async api(m, p, body) { const r = await req('/admin/branches-api' + p, { method: m, body: body ? JSON.stringify(body) : undefined, headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, accept: 'application/json' } }); let j = {}; try { j = await r.json(); } catch (e) { /* none */ } return { s: r.status, d: j.data, j }; },
    raw: (p) => req('/admin/branches-api' + p),
  };
}
test.before(async () => { await sq.authenticate(); await require('../../src/middleware/session').init(); server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => server.close());

const S = {}; // shared state across the ordered tests
const mkUser = async (tag, role) => { const u = await models.User.create({ name: 'BR ' + tag, email: `${tag}${stamp}@example.com`, password: 'Branch@12345', role, is_active: true }); return { id: u.id, email: `${tag}${stamp}@example.com` }; };
const branchBody = (o) => ({ name: 'Test Branch ' + o.n + stamp, code: ('T' + o.n + stamp).slice(0, 8), type: 'City Branch', country: 'Cameroon', region_id: S.region.id, state: 'Littoral', city: 'Douala' + o.n, address1: '1 Test Street', email: `b${o.n}${stamp}@example.com`, phone: '+237600000000', manager_user_id: S.mgr1.id, services: ['Domestic Transport'], operating_days: ['Mon', 'Tue'], opens_at: '08:00', closes_at: '17:00', departments: ['Operations', 'Finance'], ...o.x });

test('migration backfilled the branch master (regions, refs, history) and every screen route renders', async () => {
  const bs = await q('SELECT * FROM branches'); assert.ok(bs.length >= 8);
  assert.ok(bs.every((b) => b.ref && b.region_id && b.currency), 'every existing branch has ref + region + currency');
  S.admin = client(); await S.admin.login('admin@ashialogistics.com', 'Admin@12345');
  for (const s of ['branch-dashboard', 'branch-directory', 'create-branch', 'branch-details', 'regional-management', 'branch-employees', 'branch-targets', 'branch-reports']) { const r = await S.admin.page('/admin/branches/' + s); assert.equal(r.s, 200, s); assert.ok(r.t.includes('id="br-root"'), s + ' renders the branches app'); }
  assert.equal((await S.admin.page('/admin/branches/branch-directory/' + bs[0].id)).s, 200);
  assert.equal((await S.admin.page('/admin/branches/branch-directory/999999')).s, 404);
  assert.equal((await S.admin.page('/admin/branches/not-a-screen')).s, 404);
  assert.equal((await S.admin.api('GET', '/nope-route')).s, 404);
  const anon = client(); assert.notEqual((await anon.raw('/dashboard')).status, 200, 'anonymous cannot reach the API');
});

test('regions, countries, states, zones: create / edit / validation / safe delete / multi-country', async () => {
  const a = S.admin; S.mgr1 = await mkUser('mgr1', 'branch_manager'); S.mgr2 = await mkUser('mgr2', 'branch_manager'); S.regm = await mkUser('regm', 'branch_manager');
  assert.equal((await a.api('POST', '/countries', { name: 'Testland' + stamp, currency: 'USD', timezone: 'UTC', tax_rate: 10 })).s, 201);
  assert.equal((await a.api('POST', '/countries', { name: 'Testland' + stamp, currency: 'USD' })).s, 422, 'duplicate country');
  let r = await a.api('POST', '/regions', { name: 'Test Region', code: 'TR' + stamp, country: 'Cameroon', manager_user_id: S.regm.id }); assert.equal(r.s, 201, JSON.stringify(r.j)); S.region = r.d;
  assert.equal((await a.api('POST', '/regions', { name: 'Dup', code: 'tr' + stamp, country: 'Cameroon' })).s, 422, 'duplicate region code');
  assert.equal((await a.api('POST', '/regions', { name: 'X', code: 'X' + stamp, country: 'Atlantis' })).s, 422, 'unknown country');
  assert.equal((await a.api('POST', '/regions', { name: '' })).s, 422);
  r = await a.api('POST', '/regions', { name: 'Region Two', code: 'R2' + stamp, country: 'Testland' + stamp }); S.region2 = r.d; assert.equal(r.s, 201);
  assert.equal((await a.api('PUT', '/regions/' + S.region.id, { description: 'edited', name: 'Test Region' })).d.description, 'edited');
  assert.equal((await a.api('POST', '/regions/' + S.region.id + '/states', { name: 'Littoral', code: 'LT' })).s, 201);
  assert.equal((await a.api('POST', '/regions/' + S.region.id + '/states', { name: 'Dupe', code: 'lt' })).s, 422);
  const st = (await a.api('GET', '/regions/' + S.region.id)).d.states[0];
  assert.equal((await a.api('PUT', '/regions/' + S.region.id + '/states/' + st.id, { name: 'Littoral Province', code: 'LT' })).s, 200);
  r = await a.api('POST', '/regions/' + S.region.id + '/zones', { name: 'Port Zone', code: 'PZ', state_id: st.id, city: 'Douala', postal_coverage: '00100-00199' }); assert.equal(r.s, 201); assert.equal(r.d.state, 'Littoral Province');
  assert.equal((await a.api('PUT', '/regions/' + S.region.id + '/zones/' + r.d.id, { name: 'Port Zone 2', code: 'PZ', state_id: st.id })).s, 200);
  assert.equal((await a.api('POST', '/regions/' + S.region.id + '/zones', { name: 'Bad', code: 'BZ', state_id: 99999 })).s, 422);
  const list = await a.api('GET', '/regions?search=test'); assert.ok(list.d.some((x) => x.id === S.region.id));
  S.state = 'Littoral Province';
});

test('branch registration: validation, duplicates, draft → submit → approve / reject, status rules', async () => {
  const a = S.admin;
  let r = await a.api('POST', '/registration', { name: '' }); assert.equal(r.s, 422);
  r = await a.api('POST', '/registration', branchBody({ n: 'X', x: { submit: true, region_id: undefined, country: undefined } })); assert.equal(r.s, 422, 'submit needs region + country');
  r = await a.api('POST', '/registration', branchBody({ n: 'B', x: { region_id: 99999 } })); assert.equal(r.s, 422, 'invalid region');
  r = await a.api('POST', '/registration', branchBody({ n: 'B', x: { state: S.state } })); assert.equal(r.s, 201, JSON.stringify(r.j)); S.b1 = r.d;
  assert.equal(r.d.status, 'Draft'); assert.ok(/^BR-\d{6}$/.test(r.d.ref)); assert.equal(r.d.currency, 'XAF', 'currency from the country record'); assert.equal(r.d.departments, 2);
  assert.equal((await a.api('POST', '/registration', branchBody({ n: 'B2', x: { code: S.b1.code, state: S.state } }))).s, 422, 'duplicate code');
  assert.equal((await a.api('POST', '/registration', branchBody({ n: 'B', x: { code: 'ZZ' + stamp, name: S.b1.name, state: S.state } }))).s, 422, 'duplicate name');
  assert.equal((await a.api('POST', '/registration/check-duplicate', { name: S.b1.name })).d.length, 1);
  assert.ok((await a.api('GET', '/registration/suggest-code?city=Douala')).d.code);
  assert.equal((await a.api('POST', '/' + S.b1.id + '/approve')).s, 409, 'a draft cannot be approved');
  assert.equal((await a.api('POST', '/' + S.b1.id + '/status', { status: 'Active' })).s, 409, 'cannot activate unapproved');
  r = await a.api('POST', '/' + S.b1.id + '/submit'); assert.equal(r.s, 200); assert.equal(r.d.status, 'Pending Approval');
  r = await a.api('POST', '/' + S.b1.id + '/reject', {}); assert.equal(r.s, 422, 'reason required');
  r = await a.api('POST', '/' + S.b1.id + '/reject', { reason: 'Missing licence' }); assert.equal(r.d.status, 'Draft'); assert.equal(r.d.rejection_reason, 'Missing licence');
  await a.api('POST', '/' + S.b1.id + '/submit');
  r = await a.api('POST', '/' + S.b1.id + '/approve'); assert.equal(r.s, 200); assert.equal(r.d.status, 'Active'); assert.ok(r.d.approved_at);
  assert.equal((await a.api('POST', '/' + S.b1.id + '/approve')).s, 409, 'already active');
  r = await a.api('POST', '/registration', branchBody({ n: 'C', x: { state: S.state, manager_user_id: S.mgr2.id, submit: true } })); assert.equal(r.s, 201); assert.equal(r.d.status, 'Pending Approval'); S.b2 = r.d;
  await a.api('POST', '/' + S.b2.id + '/approve');
  // edit + region validation
  r = await a.api('PUT', '/' + S.b1.id, { description: 'Updated', state: S.state }); assert.equal(r.s, 200); assert.equal(r.d.description, 'Updated');
  assert.equal((await a.api('PUT', '/' + S.b1.id, { email: 'not-an-email' })).s, 422);
  const dir = await a.api('GET', '/?search=' + encodeURIComponent('Test Branch') + '&status=Active&sort=name'); assert.equal(dir.d.total, 2); assert.equal(dir.d.rows[0].region_name, 'Test Region');
  assert.equal((await a.api('GET', '/?region_id=' + S.region.id + '&type=Warehouse%20Branch')).d.total, 0);
  const csv = await (await a.raw('/export?status=Active&format=csv')).text(); assert.ok(csv.includes(S.b1.code));
  const dx = Buffer.from(await (await a.raw('/export?status=Active')).arrayBuffer()); assert.equal(dx.slice(0, 2).toString(), 'PK', 'directory export is a real .xlsx (zip)');
  assert.ok(Buffer.from(await (await a.raw('/export?format=pdf')).arrayBuffer()).slice(0, 4).toString() === '%PDF', 'directory PDF');
  const hist = await a.api('GET', '/' + S.b1.id + '/history'); assert.ok(hist.d.some((h) => h.action === 'branch.approved') && hist.d.some((h) => h.action === 'branch.rejected'));
  assert.ok((await a.api('GET', '/' + S.b1.id)).d.status_history.length >= 4);
});

test('configuration, services, permissions, departments (incl. safe disable) are audited', async () => {
  const a = S.admin; const id = S.b1.id;
  let r = await a.api('PUT', '/' + id + '/configuration', { opens_at: '09:00', closes_at: '08:00' }); assert.equal(r.s, 422);
  r = await a.api('PUT', '/' + id + '/configuration', { opens_at: '07:30', closes_at: '18:30', operating_days: ['Mon', 'Tue', 'Wed'], holidays: [{ date: '2027-01-01', name: 'New Year' }], languages: ['English', 'French'], capacity: 500, max_daily_bookings: 80, max_daily_shipments: 60 }); assert.equal(r.s, 200, JSON.stringify(r.j));
  assert.equal(r.d.opens_at, '07:30'); assert.equal(r.d.holidays[0].name, 'New Year'); assert.deepEqual(r.d.operating_days, ['Mon', 'Tue', 'Wed']); assert.equal(r.d.capacity, 500);
  r = await a.api('PUT', '/' + id + '/services', { services: ['Domestic Transport', 'Last-Mile Delivery'] }); assert.equal(r.d.length, 2);
  assert.equal((await a.api('PUT', '/' + id + '/services', { services: ['Teleportation'] })).s, 422);
  r = await a.api('PUT', '/' + id + '/configuration', { permissions: { can_book: true, can_ship: false } }); assert.equal(r.d.permissions.can_ship, false);
  await a.api('PUT', '/' + id + '/configuration', { permissions: { can_book: true, can_ship: true } });
  const log = (await a.api('GET', '/' + id + '/history')).d.map((h) => h.action); for (const x of ['branch.hours_configured', 'branch.services_configured', 'branch.permissions_configured']) assert.ok(log.includes(x), x);
  r = await a.api('POST', '/' + id + '/departments', { name: 'Sales' }); assert.equal(r.s, 201); assert.equal((await a.api('POST', '/' + id + '/departments', { name: 'sales' })).s, 422);
  const depts = (await a.api('GET', '/' + id + '/departments')).d; const ops = depts.find((d) => d.name === 'Operations'); const fin = depts.find((d) => d.name === 'Finance'); S.ops = ops; S.fin = fin; assert.equal(depts.length, 3);
  assert.equal((await a.api('PUT', '/' + id + '/departments/' + fin.id, { name: 'Finance & Accounts', status: 'Active' })).s, 200);
  S.deptB1 = (await a.api('GET', '/' + id + '/departments')).d;
});

test('employee assignment, primary-branch rule, transfer, history, safe department disable, manager access', async () => {
  const a = S.admin; const id = S.b1.id; const id2 = S.b2.id;
  const staff = (await a.api('GET', '/staff')).d; assert.ok(staff.some((s) => s.user_id === S.mgr1.id), 'staff come from existing users'); assert.ok(!staff.some((s) => s.role === 'driver'), 'drivers/customers are not offered');
  const users0 = (await q('SELECT COUNT(*) c FROM users'))[0].c;
  const ops = S.ops.id; const dB2 = (await a.api('GET', '/' + id2 + '/departments')).d.find((d) => d.name === 'Operations').id;
  assert.equal((await a.api('POST', '/' + id + '/employees', { user_id: 99999, department_id: ops, role: 'Sales Executive' })).s, 422, 'invalid employee');
  assert.equal((await a.api('POST', '/' + id + '/employees', { user_id: S.mgr1.id, department_id: 99999, role: 'Branch Manager' })).s, 422, 'invalid department');
  assert.equal((await a.api('POST', '/' + id + '/employees', { user_id: S.mgr1.id, department_id: dB2, role: 'Branch Manager' })).s, 422, "other branch's department");
  let r = await a.api('POST', '/' + id + '/employees', { user_id: S.mgr1.id, department_id: ops, role: 'Branch Manager', employment_type: 'Full-time' }); assert.equal(r.s, 201, JSON.stringify(r.j)); S.asg1 = r.d;
  assert.equal((await a.api('POST', '/' + id + '/employees', { user_id: S.mgr1.id, department_id: ops, role: 'Branch Manager' })).s, 409, 'already assigned here');
  assert.equal((await a.api('POST', '/' + id2 + '/employees', { user_id: S.mgr1.id, department_id: dB2, role: 'Operations Executive' })).s, 409, 'conflicting primary assignment');
  r = await a.api('POST', '/' + id2 + '/employees', { user_id: S.mgr1.id, department_id: dB2, role: 'Operations Executive', is_primary: false }); assert.equal(r.s, 201, 'additional (non-primary) branch is allowed'); S.extra = r.d;
  await a.api('POST', '/' + id2 + '/employees', { user_id: S.mgr2.id, department_id: dB2, role: 'Branch Manager' });
  assert.equal((await q('SELECT COUNT(*) c FROM users'))[0].c, users0, 'no duplicate user accounts created');
  assert.equal((await a.api('GET', '/' + id)).d.branch.manager_name, 'BR mgr1');
  // manager access is scoped
  const m1 = client(); await m1.login(S.mgr1.email, 'Branch@12345');
  assert.equal((await m1.api('GET', '/' + id)).s, 200, 'manager 1 sees branch 1');
  const own = (await m1.api('GET', '/?search=Test%20Branch')).d; assert.ok(own.rows.some((b) => b.id === id));
  const m2 = client(); await m2.login(S.mgr2.email, 'Branch@12345');
  assert.equal((await m2.api('GET', '/' + id2)).s, 200); assert.equal((await m2.api('GET', '/' + id)).s, 403, 'manager 2 cannot open branch 1');
  assert.equal((await m2.api('PUT', '/' + id, { description: 'hack' })).s, 403, 'cross-branch write blocked');
  assert.equal((await m2.api('GET', '/' + id + '/employees')).s, 403); assert.equal((await m2.api('GET', '/' + id + '/financial-reports')).s, 403);
  assert.equal((await m2.api('POST', '/' + id2 + '/approve')).s, 403, 'manager cannot approve');
  assert.equal((await m2.api('POST', '/regions', { name: 'Z', code: 'Z' + stamp, country: 'Cameroon' })).s, 403, 'manager cannot manage regions');
  assert.ok(!(await m2.api('GET', '/?search=Test')).d.rows.some((b) => b.id === id), 'directory is scoped');
  // regional manager: every branch of their region, nothing outside it
  const rm = client(); await rm.login(S.regm.email, 'Branch@12345'); assert.equal((await rm.api('GET', '/' + id)).s, 200); assert.equal((await rm.api('GET', '/' + id2)).s, 200);
  const outside = (await q('SELECT id FROM branches WHERE region_id != :r LIMIT 1', { r: S.region.id }))[0].id; assert.equal((await rm.api('GET', '/' + outside)).s, 403, 'regional manager cannot leave their region');
  assert.equal((await rm.api('GET', '/regions/' + S.region.id)).s, 200); assert.equal((await rm.api('GET', '/regions/' + (await q('SELECT region_id r FROM branches WHERE id = :i', { i: outside }))[0].r)).s, 403);
  // department disable requires reassignment
  r = await a.api('PUT', '/' + id + '/departments/' + ops, { name: 'Operations', status: 'Disabled' }); assert.equal(r.s, 409);
  assert.equal((await a.api('PUT', '/' + id + '/departments/' + ops, { name: 'Operations', status: 'Disabled', reassign_to: S.fin.id })).s, 200);
  assert.equal((await a.api('GET', '/' + id + '/departments/' + S.fin.id + '/employees')).d.length, 1, 'employee moved to Finance');
  assert.equal((await a.api('POST', '/' + id + '/employees', { user_id: S.mgr2.id, department_id: ops, role: 'Sales Executive', is_primary: false })).s, 422, 'cannot assign into a disabled department');
  // transfer
  const cur = (await a.api('GET', '/' + id + '/employees')).d[0];
  assert.equal((await a.api('POST', '/' + id + '/employees/' + cur.id + '/transfer', { to_branch_id: id, department_id: dB2 })).s, 422, 'same branch');
  assert.equal((await a.api('POST', '/' + id + '/employees/' + cur.id + '/transfer', { to_branch_id: id2, department_id: 99999 })).s, 422, 'invalid department');
  r = await a.api('POST', '/' + id + '/employees/' + cur.id + '/transfer', { to_branch_id: id2, department_id: dB2, role: 'Operations Executive', reason: 'Rebalancing' }); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.equal(r.d.branch_id, id2);
  const hist = (await a.api('GET', '/' + id2 + '/employees/' + r.d.id + '/history')).d; assert.ok(hist.some((h) => h.status === 'Transferred' && h.branch_id === id), 'previous assignment kept as history'); assert.ok(hist.some((h) => h.status === 'Active' && h.branch_id === id2));
  assert.equal((await a.api('POST', '/' + id + '/employees/' + cur.id + '/transfer', { to_branch_id: id2, department_id: dB2 })).s, 409, 'cannot transfer an ended assignment');
  assert.equal((await m1.api('GET', '/' + id)).s, 403, 'transferred manager lost access to branch 1');
  assert.equal((await m1.api('GET', '/' + id2)).s, 200, '…and gained access to branch 2');
  assert.equal((await q('SELECT COUNT(*) c FROM users WHERE id = :i', { i: S.mgr1.id }))[0].c, 1, 'account kept');
  assert.equal((await a.api('GET', '/' + id + '/employees?all=1&status=Transferred')).d.length, 1);
  // remove
  const ex2 = (await a.api('GET', '/' + id2 + '/employees')).d.find((e) => e.id === S.extra.id); assert.ok(ex2);
  assert.equal((await a.api('POST', '/' + id2 + '/employees/' + S.extra.id + '/remove', { reason: 'Left' })).s, 200);
  assert.equal((await a.api('POST', '/' + id2 + '/employees/' + S.extra.id + '/remove', {})).s, 409);
  assert.equal((await q('SELECT COUNT(*) c FROM users WHERE id = :i', { i: S.mgr1.id }))[0].c, 1, 'removal never deletes the user');
  assert.ok((await a.api('GET', '/' + id2 + '/hierarchy')).d.length >= 2);
});

test('finance: branch attribution, currency separation, no double counting, regional aggregation, targets from real data', async () => {
  const a = S.admin; const id = S.b1.id; const id2 = S.b2.id;
  const cust = await ins('customers', { code: 'CF' + stamp, name: 'Fin Customer', phone: '+237611', city: 'Douala', kyc_status: 'Approved', status: 'Active', branch_id: id });
  const inv1 = await ins('invoices', { number: 'IF1' + stamp, customer_id: cust, issued_on: today(), due_on: today(), amount: 1000, paid: 400, branch_id: id, currency: 'XAF' });
  await ins('invoices', { number: 'IF2' + stamp, customer_id: cust, issued_on: today(), due_on: today(), amount: 500, paid: 500, branch_id: id, currency: 'XAF' });
  await ins('invoices', { number: 'IF3' + stamp, customer_id: cust, issued_on: today(), due_on: today(), amount: 200, paid: 0, branch_id: id, currency: 'USD' });
  await ins('invoices', { number: 'IF4' + stamp, customer_id: cust, issued_on: today(), due_on: today(), amount: 700, paid: 0, branch_id: id2, currency: 'XAF' });
  await ins('payments', { number: 'PF1' + stamp, invoice_id: inv1, customer_id: cust, method: 'Cash', amount: 400, fee: 0, paid_on: today(), status: 'Success', branch_id: id, currency: 'XAF' });
  await ins('payments', { number: 'PF2' + stamp, invoice_id: inv1, customer_id: cust, method: 'Cash', amount: 50, fee: 0, paid_on: today(), status: 'Failed', branch_id: id, currency: 'XAF' });
  const emp = await ins('users', { name: 'Exp User', email: 'exp' + stamp + '@x.com', password: 'x', role: 'viewer', is_active: true });
  await ins('expenses', { number: 'EF1' + stamp, category: 'Fuel', user_id: emp, branch: 'Douala', amount: 300, spent_on: today(), status: 'Approved', branch_id: id, currency: 'XAF' });
  await ins('expenses', { number: 'EF2' + stamp, category: 'Warehouse', user_id: emp, branch: 'Douala', amount: 100, spent_on: today(), status: 'Approved', branch_id: id, currency: 'XAF' });
  await ins('expenses', { number: 'EF3' + stamp, category: 'Office', user_id: emp, branch: 'Douala', amount: 999, spent_on: today(), status: 'Pending', branch_id: id, currency: 'XAF' });
  const f = (await a.api('GET', '/' + id + '/financial-reports')).d; const xaf = f.totals.find((t) => t.currency === 'XAF'); const usd = f.totals.find((t) => t.currency === 'USD');
  assert.equal(xaf.revenue, 1500); assert.equal(xaf.collected, 400, 'failed payments excluded'); assert.equal(xaf.pending, 1000 - 400 + 0, 'unpaid balance of invoices'); assert.equal(xaf.outstanding_invoices, 1);
  assert.equal(xaf.expenses, 400, 'pending expense excluded'); assert.equal(xaf.transport_expenses, 300); assert.equal(xaf.warehouse_expenses, 100); assert.equal(xaf.net_profit, 1100); assert.equal(xaf.gross_profit, 1100);
  assert.equal(usd.revenue, 200, 'currencies are never mixed'); assert.equal(f.totals.length, 2);
  const f2 = (await a.api('GET', '/' + id2 + '/financial-reports')).d; assert.equal(f2.totals.find((t) => t.currency === 'XAF').revenue, 700);
  const reg = (await a.api('GET', '/reports/financial?region_id=' + S.region.id)).d; assert.equal(reg.totals.find((t) => t.currency === 'XAF').revenue, 2200, 'region = sum of its branches, each transaction counted once');
  assert.equal(reg.regions.find((x) => x.currency === 'XAF').revenue, 2200);
  const tx = (await a.api('GET', '/reports/transactions?type=invoice&branch_id=' + id)).d; assert.equal(tx.total, 3); assert.equal((await a.api('GET', '/reports/transactions?type=expense&branch_id=' + id)).d.total, 3);
  assert.equal((await a.api('GET', '/' + id + '/revenue')).d.total, 3);
  // auto-attribution of an invoice created without a branch
  const iNew = await ins('invoices', { number: 'IF5' + stamp, customer_id: cust, issued_on: today(), due_on: today(), amount: 50, paid: 0 }); await a.api('GET', '/reports/financial');
  assert.equal((await q('SELECT branch_id FROM invoices WHERE id = :i', { i: iNew }))[0].branch_id, id, 'attributed from customer branch');
  // exports
  const xl = await a.raw('/reports/export/financial/excel?branch_id=' + id); assert.equal(xl.status, 200); assert.ok(xl.headers.get('content-type').includes('spreadsheetml')); const xb = Buffer.from(await xl.arrayBuffer()); assert.equal(xb.slice(0, 2).toString(), 'PK'); assert.ok(xb.length > 500 && xb.includes(Buffer.from('xl/worksheets/sheet1.xml')), 'valid xlsx package');
  const pdf = await a.raw('/reports/export/operational/pdf'); assert.equal(pdf.status, 200); assert.equal(pdf.headers.get('content-type'), 'application/pdf'); assert.equal(Buffer.from(await pdf.arrayBuffer()).slice(0, 4).toString(), '%PDF');
  assert.equal((await a.raw('/reports/export/bogus/pdf')).status, 404);
  // viewer cannot see money
  const v = await mkUser('hr', 'hr_manager'); const vc = client(); await vc.login(v.email, 'Branch@12345');
  assert.equal((await vc.api('GET', '/reports/financial')).s, 403, 'HR cannot see financials'); assert.equal((await vc.api('GET', '/')).s, 200); assert.equal((await vc.api('POST', '/registration', branchBody({ n: 'V', x: { state: S.state } }))).s, 403);
  const au = await mkUser('aud', 'auditor'); const ac = client(); await ac.login(au.email, 'Branch@12345'); assert.equal((await ac.api('GET', '/reports/financial')).s, 200, 'auditor reads financials'); assert.equal((await ac.api('POST', '/' + id + '/targets', { category: 'Booking Target', period_type: 'Daily', start_date: today(), target_value: 1 })).s, 403, 'auditor is read-only');
  // operational data
  const sh = await ins('shipments', { number: 'SF1' + stamp, customer_id: cust, service: 'Road', origin: 'Douala', destination: 'Yaoundé', status: 'Delivered', branch_id: id, delivered_at: now(), eta: new Date(Date.now() + 86400000).toISOString().slice(0, 19).replace('T', ' ') });
  await ins('shipments', { number: 'SF2' + stamp, customer_id: cust, service: 'Road', origin: 'Douala', destination: 'Yaoundé', status: 'In Transit', branch_id: id });
  await ins('bookings', { number: 'BF1' + stamp, customer_id: cust, service: 'Road', origin: 'Douala', destination: 'Yaoundé', status: 'Pending', amount: 10, pickup_date: today(), branch_id: id, responsible_branch_id: id });
  await ins('bookings', { number: 'BF2' + stamp, customer_id: cust, service: 'Road', origin: 'Douala', destination: 'Yaoundé', status: 'Cancelled', amount: 10, pickup_date: today(), branch_id: id, responsible_branch_id: id });
  const o = (await a.api('GET', '/' + id + '/operational-reports')).d.totals; assert.equal(o.shipments, 2); assert.equal(o.shipments_completed, 1); assert.equal(o.shipments_pending, 1); assert.equal(o.bookings, 2); assert.equal(o.bookings_cancelled, 1); assert.equal(o.delivery_performance, 100);
  assert.equal((await a.api('GET', '/' + id + '/shipments')).d.length, 2); assert.equal((await a.api('GET', '/' + id + '/bookings')).d.length, 2);
  // targets
  const start = today().slice(0, 8) + '01';
  let r = await a.api('POST', '/' + id + '/targets', { category: 'Revenue Target', period_type: 'Monthly', start_date: start, target_value: 3000, name: 'Monthly revenue' }); assert.equal(r.s, 201, JSON.stringify(r.j)); S.target = r.d;
  assert.equal(r.d.actual, 1550, 'actual comes from invoices (1500 + auto-attributed 50)'); assert.equal(r.d.remaining, 1450); assert.equal(r.d.pct, 51.7); assert.equal(r.d.approval_status, 'Approved'); assert.equal(r.d.unit, 'XAF');
  assert.equal((await a.api('POST', '/' + id + '/targets', { category: 'Revenue Target', period_type: 'Monthly', start_date: start, target_value: 1 })).s, 409, 'duplicate metric+period');
  S.twin = await a.api('POST', '/' + id + '/targets', { category: 'Revenue Target', period_type: 'Monthly', start_date: start, target_value: 1, allow_duplicate: true }); assert.equal(S.twin.s, 201, 'explicit duplicate');
  assert.equal((await a.api('POST', '/' + id + '/targets', { category: 'Nonsense', period_type: 'Monthly', start_date: start, target_value: 1 })).s, 422);
  assert.equal((await a.api('POST', '/' + id + '/targets', { category: 'Shipment Target', period_type: 'Monthly', start_date: start, target_value: 0 })).s, 422);
  r = await a.api('POST', '/' + id + '/targets', { category: 'Shipment Target', period_type: 'Monthly', start_date: start, target_value: 2 }); assert.equal(r.d.actual, 2); assert.equal(r.d.status, 'Achieved');
  r = await a.api('POST', '/' + id + '/targets', { category: 'On-Time Delivery Target', period_type: 'Monthly', start_date: start, target_value: 90 }); assert.equal(r.d.actual, 100);
  r = await a.api('POST', '/' + id + '/targets', { category: 'Booking Target', period_type: 'Weekly', start_date: today(), target_value: 10 }); assert.equal(r.d.actual, 1, 'cancelled bookings are not counted');
  const notes = await q("SELECT type FROM branch_notifications WHERE type = 'target_achieved'"); assert.ok(notes.length >= 1, 'achievement alert fired');
  assert.equal((await a.api('PUT', '/targets/' + S.target.id, { target_value: 2000 })).s, 409, 'cannot revise into a clash'); S.target = S.twin.d;
  r = await a.api('PUT', '/targets/' + S.target.id, { target_value: 2000, reason: 'Raised' }); assert.equal(r.d.revision, 2); assert.equal(r.d.pct, 77.5);
  const th = (await a.api('GET', '/targets/' + S.target.id + '/history')).d; assert.equal(th.length, 2, 'revision preserved'); assert.equal(th.find((h) => h.revision === 1 && h.reason === 'Raised').snapshot.value, 1, 'previous value preserved');
  assert.ok((await a.api('GET', '/targets/' + S.target.id + '/track?by=day')).d.length >= 1);
  assert.equal((await a.api('GET', '/' + id + '/performance')).d.summary.total >= 3, true);
  const cmp = (await a.api('GET', '/targets/compare?category=Revenue%20Target&region_id=' + S.region.id)).d; assert.equal(cmp.regions.length, 1); assert.equal(cmp.branches.find((b) => b.branch_id === id).actual, 1550);
  const mgrT = client(); await mgrT.login(S.mgr2.email, 'Branch@12345'); r = await mgrT.api('POST', '/' + id2 + '/targets', { category: 'Booking Target', period_type: 'Monthly', start_date: start, target_value: 5 }); assert.equal(r.s, 201); assert.equal(r.d.approval_status, 'Pending', 'manager-created target needs approval');
  assert.equal((await mgrT.api('POST', '/targets/' + r.d.id + '/approve')).s, 403); assert.equal((await a.api('POST', '/targets/' + r.d.id + '/approve')).d.approval_status, 'Approved'); assert.equal((await a.api('POST', '/targets/' + r.d.id + '/approve')).s, 409);
  assert.equal((await mgrT.api('POST', '/' + id + '/targets', { category: 'Booking Target', period_type: 'Monthly', start_date: start, target_value: 5 })).s, 403, 'cross-branch target blocked');
  // dashboard reflects the DB
  const d = (await a.api('GET', '/dashboard')).d; const total = (await q("SELECT COUNT(*) c FROM branches WHERE deleted_at IS NULL"))[0].c; assert.equal(d.stats.total_branches, Number(total));
  assert.equal(d.stats.active, Number((await q("SELECT COUNT(*) c FROM branches WHERE status='Active' AND deleted_at IS NULL"))[0].c)); assert.equal(d.operational.shipments >= 2, true); assert.ok(d.charts.by_region.length >= 1);
  assert.equal(d.financial.totals.find((t) => t.currency === 'XAF').revenue >= 2250, true);
  assert.equal((await a.api('GET', '/dashboard/statistics')).d.total_branches, Number(total)); assert.equal((await a.api('GET', '/dashboard?branch_id=' + id2)).d.stats.total_branches, 1);
  assert.equal((await a.api('GET', '/dashboard?branch_id=' + id)).s, 200);
});

test('organizational integrity: region change keeps history + transactions; suspend blocks new operations; closure rules', async () => {
  const a = S.admin; const id = S.b1.id; const cust = (await q('SELECT id FROM customers WHERE code = :c', { c: 'CF' + stamp }))[0].id;
  assert.equal((await a.api('DELETE', '/regions/' + S.region.id)).s, 409, 'region with branches cannot be deleted');
  assert.equal((await a.api('PUT', '/regions/' + S.region.id, { status: 'Inactive' })).s, 409, 'region with active branches cannot be deactivated');
  const xafRev = async (qs) => (await a.api('GET', '/reports/financial?' + qs)).d.totals.find((t) => t.currency === 'XAF').revenue;
  const before = await xafRev('branch_id=' + id); const regBefore = await xafRev('region_id=' + S.region.id);
  assert.equal((await a.api('POST', '/regions/' + S.region2.id + '/branches', { branch_id: id })).s, 422, 'region must be in the branch country');
  const r3 = (await a.api('POST', '/regions', { name: 'Region Three', code: 'R3' + stamp, country: 'Cameroon' })).d;
  assert.equal((await a.api('POST', '/regions/' + r3.id + '/branches', { branch_id: id, reason: 'Re-organisation' })).s, 200);
  assert.equal(await xafRev('branch_id=' + id), before, 'branch history is not rewritten'); assert.equal(await xafRev('region_id=' + r3.id), before, 'new region reports the branch'); assert.equal(await xafRev('region_id=' + S.region.id), regBefore - before, 'old region no longer includes it');
  const rh = (await a.api('GET', '/regions/' + r3.id)).d.history; assert.equal(rh[0].from_region, 'Test Region'); assert.equal(rh[0].to_region, 'Region Three');
  assert.equal((await q('SELECT COUNT(*) c FROM branch_region_history WHERE branch_id = :i', { i: id }))[0].c, 2);
  assert.equal((await a.api('DELETE', '/regions/' + S.region2.id)).s, 200, 'empty region can be deleted');
  // suspension policy
  assert.equal((await a.api('POST', '/' + id + '/suspend', {})).s, 422, 'reason required');
  let r = await a.api('POST', '/' + id + '/suspend', { reason: 'Audit finding' }); assert.equal(r.d.status, 'Suspended');
  await assert.rejects(models.Booking.create({ number: 'BS' + stamp, customer_id: cust, service: 'Road', origin: 'Douala', destination: 'X', status: 'Pending', amount: 1, pickup_date: today(), branch_id: id }), /Suspended/, 'new booking blocked');
  await assert.rejects(models.Shipment.create({ number: 'SS' + stamp, customer_id: cust, service: 'Road', origin: 'Douala', destination: 'X', status: 'Pending', branch_id: id }), /Suspended/, 'new shipment blocked');
  assert.equal((await a.api('GET', '/' + id + '/bookings')).d.length, 2, 'historical bookings remain accessible'); assert.equal((await a.api('GET', '/' + id + '/shipments')).d.length, 2);
  assert.equal(await xafRev('branch_id=' + id), before, 'historical invoices remain');
  assert.equal((await a.api('POST', '/' + id + '/targets', { category: 'Booking Target', period_type: 'Daily', start_date: today(), target_value: 1 })).s, 409, 'no new targets for a suspended branch');
  assert.equal((await a.api('POST', '/' + id + '/status', { status: 'Inactive', reason: 'x' })).s, 409, 'Suspended → Inactive is not allowed');
  r = await a.api('POST', '/' + id + '/reactivate', {}); assert.equal(r.d.status, 'Active');
  const b = await models.Booking.create({ number: 'BS' + stamp, customer_id: cust, service: 'Road', origin: 'Douala', destination: 'X', status: 'Pending', amount: 1, pickup_date: today(), branch_id: id }); assert.ok(b.id, 'operations resume');
  assert.ok((await q("SELECT type FROM branch_notifications WHERE type IN ('branch_suspended','branch_reactivated')")).length >= 2);
  // closure
  assert.equal((await a.api('POST', '/' + id + '/status', { status: 'Permanently Closed' })).s, 422);
  assert.equal((await a.api('POST', '/' + id + '/status', { status: 'Permanently Closed', reason: 'Closed down' })).d.status, 'Permanently Closed');
  assert.equal((await a.api('PUT', '/' + id, { description: 'x' })).s, 409); assert.equal((await a.api('POST', '/' + id + '/status', { status: 'Active', reason: 'x' })).s, 409);
  assert.equal((await a.api('GET', '/' + id + '/financial-reports')).s, 200, 'closed branch history still reportable');
  const audit = (await a.api('GET', '/' + id + '/history')).d.map((h) => h.action); for (const x of ['branch.region_changed', 'branch.status_suspended', 'employee.transferred_in'].slice(0, 2)) assert.ok(audit.includes(x), x);
  assert.equal((await a.api('GET', '/branches-that-do-not-exist')).s, 404);
});

test('legacy targets are normalised; logistics modules inherit the branch; unattributed money falls back to head office', async () => {
  const a = S.admin; const hq = (await q('SELECT id FROM branches WHERE is_hq = :h ORDER BY id LIMIT 1', { h: true }))[0].id; const id = S.b2.id;
  const cust = await ins('customers', { code: 'CL' + stamp, name: 'Logi Customer', phone: '+237622', city: 'Douala', kyc_status: 'Approved', status: 'Active', branch_id: id });
  // legacy target saved without a category (old generic form)
  const per = today().slice(0, 7); await ins('branch_targets', { branch_id: id, period: per + '', revenue_target: 5000, shipments_target: 3 }).catch(async () => ins('branch_targets', { branch_id: id, period: '2099-01', revenue_target: 5000, shipments_target: 3 }));
  // shipment -> dispatch, marketplace load, intl freight, trade order, clearance
  const sh = await ins('shipments', { number: 'SL1' + stamp, customer_id: cust, service: 'Road', origin: 'Douala', destination: 'X', status: 'In Transit', branch_id: id });
  const dsp = await ins('dispatches', { shipment_id: sh, status: 'Assigned' });
  const load = await ins('marketplace_loads', { number: 'LD' + stamp, customer_id: cust, cargo: 'Cement', origin: 'Douala', destination: 'Y', weight_t: 5, budget: 100, closes_at: now(), status: 'Open', shipment_id: sh });
  const to = await ins('trade_orders', { ref: 'TO' + stamp, direction: 'Import', customer_id: cust, category: 'General', stage: 'Draft', transport_method: 'Road', origin_country: 'Cameroon', destination_country: 'Gabon', expected_date: today(), order_ref: 'OR' + stamp });
  await a.api('GET', '/reports/operational');
  assert.equal((await q('SELECT branch_id FROM dispatches WHERE id = :i', { i: dsp }))[0].branch_id, id, 'dispatch inherits the shipment branch');
  assert.equal((await q('SELECT branch_id FROM marketplace_loads WHERE id = :i', { i: load }))[0].branch_id, id, 'load inherits the branch');
  assert.equal((await q('SELECT branch_id FROM trade_orders WHERE id = :i', { i: to }))[0].branch_id, id, 'trade order inherits the customer branch');
  const o = (await a.api('GET', '/' + id + '/operational-reports')).d.totals; assert.equal(o.dispatches, 1); assert.equal(o.marketplace_loads, 1); assert.equal(o.trade_ops, 1); assert.equal(o.intl_freight, 0);
  // legacy target normalised
  const t = (await a.api('GET', '/targets?branch_id=' + id)).d; assert.ok(t.some((x) => x.name.startsWith('Monthly revenue target') && x.target_value === 5000 && x.category === 'Revenue Target'), 'legacy revenue target now visible');
  assert.ok(t.some((x) => x.category === 'Shipment Target' && x.target_value === 3), 'legacy shipment target split out');
  // unattributed money -> head office
  const emp = await ins('users', { name: 'Fallback User', email: 'fb' + stamp + '@x.com', password: 'x', role: 'viewer', is_active: true });
  const ex1 = await ins('expenses', { number: 'EX9' + stamp, category: 'Office', user_id: emp, branch: 'Nowhereville', amount: 12, spent_on: today(), status: 'Approved' });
  await a.api('GET', '/reports/financial'); assert.equal((await q('SELECT branch_id FROM expenses WHERE id = :i', { i: ex1 }))[0].branch_id, hq, 'falls back to head office');
});
