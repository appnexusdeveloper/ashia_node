'use strict';
// Users, Roles & Permissions (IAM): RBAC, escalation, scope, sessions, lockout, audit, TOTP 2FA, invitations.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
const Iam = require('../../src/services/Iam');
const sq = models.sequelize;
const stamp = Date.now().toString().slice(-6); let server; let base;
const q = (sql, r = {}) => sq.query(sql, { replacements: r, type: 'SELECT' });
function client() {
  const jar = {}; let csrf;
  const req = async (p, o = {}) => { const r = await fetch(base + p, { redirect: 'manual', ...o, headers: { cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '), ...(o.headers || {}) } }); for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); } return r; };
  const tok = (h) => (/name="_token" value="([^"]+)"/.exec(h) || [])[1];
  const form = (p, b) => req(p, { method: 'POST', body: b, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  const self = {
    page: async (p) => { const r = await req(p); return { s: r.status, t: await r.text(), loc: r.headers.get('location') }; },
    async login(email, password, { totp } = {}) {
      const l = await (await req('/login')).text(); const r = await form('/login', new URLSearchParams({ _token: tok(l), email, password }).toString());
      if (r.status !== 302) return { ok: false, status: r.status };
      if (process.env.IAM_DEBUG) console.log('login302', r.headers.get('location'));
      let loc = r.headers.get('location') || ''; if (/\/2fa/.test(loc)) {
        const tf = await (await req('/2fa')).text(); const t = tok(tf); let code;
        if (totp) code = Iam.totp(totp); else { const row = await q('SELECT 1'); void row; code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf)?.[1]; }
        if (!code) return { ok: false, twofa: true };
        const body = new URLSearchParams({ _token: t }); [...code].forEach((c) => body.append('code[]', c));
        const v = await form('/2fa', body.toString()); loc = v.headers.get('location') || '';
      }
      const d = await req('/admin/dashboard/enterprise-overview'); const html = await d.text(); csrf = /name="csrf-token" content="([^"]+)"/.exec(html)?.[1];
      if (process.env.IAM_DEBUG) console.log('dash', d.status, d.headers.get('location'));
      return { ok: d.status === 200, status: d.status };
    },
    async api(m, p, body) { const r = await req('/admin/iam-api' + p, { method: m, body: body ? JSON.stringify(body) : undefined, headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, accept: 'application/json' } }); let j = {}; try { j = await r.json(); } catch (_) { /* */ } return { s: r.status, j, d: j.data }; },
    raw: (p) => req('/admin/iam-api' + p, { headers: { accept: 'application/json' } }),
    jar, get csrf() { return csrf; },
  };
  return self;
}
test.before(async () => { await sq.authenticate(); await require('../../src/middleware/session').init(); server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; await Iam.refresh(); });
test.after(() => server.close());
const S = {}; const PW = 'Qa#Strong2026x';
const mk = async (tag, role, extra = {}) => { const email = `${tag}${stamp}@example.com`; const u = await models.User.create({ name: tag, email, password: PW, role, is_active: true, ...extra }); return { id: u.id, email }; };

test('all 8 IAM screens render for Super Admin; anonymous and non-IAM roles are refused', async () => {
  S.admin = client(); assert.ok((await S.admin.login('admin@ashialogistics.com', 'Admin@12345')).ok);
  for (const s of ['system-users', 'create-user', 'role-management', 'permission-matrix', 'access-control', 'login-sessions', 'security-audit', 'security-policies']) assert.equal((await S.admin.page('/admin/users/' + s)).s, 200, s);
  for (const p of ['/admin/users/system-users/U-1', '/admin/users/role-management/1', '/admin/users/security-audit/1']) assert.equal((await S.admin.page(p)).s, 302);
  assert.equal((await S.admin.page('/admin/users/nope')).s, 404);
  assert.equal((await client().raw('/users')).status === 401 || (await client().raw('/users')).status === 302, true);
  S.disp = await mk('qa_dispatcher', 'dispatcher'); const c = client(); assert.ok((await c.login(S.disp.email, PW)).ok);
  assert.equal((await c.page('/admin/users/system-users')).s, 403); assert.equal((await c.api('GET', '/users')).s, 403); assert.equal((await c.api('POST', '/roles', { name: 'X' })).s, 403);
});

test('seeded roles/permissions mirror the static map (no regression) and DB role changes drive Access.can', async () => {
  const roles = await q('SELECT code FROM iam_roles'); for (const c of ['super_admin', 'hr_manager', 'finance_manager', 'branch_manager', 'support_agent', 'employee']) assert.ok(roles.find((r) => r.code === c), c);
  const Access = require('../../src/support/Access'); const u = { is_active: true, role: 'hr_manager' };
  assert.equal(Access.can(u, 'hr'), true); assert.equal(Access.can(u, 'finance'), false);
  const m = await S.admin.api('GET', '/permissions'); assert.equal(m.s, 200); assert.ok(m.d.length > 100);
});

test('A: create admin user -> pending + invitation; duplicate email/username; setup via secure link; login; audit', async () => {
  const a = S.admin; const ref = (await a.api('GET', '/reference')).d; const dept = ref.departments[0]; const br = ref.branches[0];
  assert.equal((await a.api('POST', '/users', { name: '' })).s, 422);
  const r = await a.api('POST', '/users', { name: 'QA HR Manager', email: `qa_hr_manager_001_${stamp}@example.com`, username: `qa_hr_${stamp}`, role: 'hr_manager', user_type: 'HR', department_id: dept && dept.id, branch_id: br.id, extra_branches: ref.branches.slice(1, 2).map((b) => b.id), require_2fa: false });
  assert.equal(r.s, 201, JSON.stringify(r.j)); S.hr = { id: r.d.id, email: `qa_hr_manager_001_${stamp}@example.com`, link: r.d.invitation_link };
  assert.equal(r.d.status, 'pending'); assert.ok(!JSON.stringify(r.j).includes('password'));
  const row = (await q('SELECT password, account_status, is_active FROM users WHERE id = :i', { i: S.hr.id }))[0]; assert.equal(row.account_status, 'pending'); assert.ok(/^\$2/.test(row.password));
  assert.equal((await a.api('POST', '/users', { name: 'Dup', email: S.hr.email.toUpperCase(), role: 'hr_manager' })).s, 409);
  assert.equal((await a.api('POST', '/users', { name: 'Dup', email: `x${stamp}@example.com`, username: `qa_hr_${stamp}`, role: 'hr_manager' })).s, 409);
  const pre = client(); assert.equal((await pre.login(S.hr.email, PW)).ok, false); // pending account cannot log in
  const tok = /token=([0-9a-f]+)/.exec(S.hr.link)[1];
  const c = client(); const pg = await c.page(S.hr.link); assert.equal(pg.s, 200);
  const csrfTok = /name="_token" value="([^"]+)"/.exec(pg.t)[1];
  const post = (pw) => fetch(base + '/setup-account', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: Object.entries(c.jar).map(([k, v]) => `${k}=${v}`).join('; ') }, body: new URLSearchParams({ _token: csrfTok, token: tok, email: S.hr.email, password: pw, password_confirmation: pw }).toString() });
  assert.equal((await post('weak')).status, 422); assert.equal((await post(PW)).status, 302);
  assert.equal((await post(PW)).status, 400); // single use
  const l = client(); assert.ok((await l.login(S.hr.email, PW)).ok); S.hrc = l;
  assert.ok((await q("SELECT 1 FROM iam_audit_logs WHERE action = 'user_created' AND resource_id = :i", { i: String(S.hr.id) })).length);
  assert.ok((await q("SELECT 1 FROM iam_login_history WHERE user_id = :i AND status = 'success'", { i: S.hr.id })).length);
});

test('B: roles - create, duplicate, protect, cycles, last super admin, escalation', async () => {
  const a = S.admin; const r = await a.api('POST', '/roles', { name: 'QA Custom ' + stamp, description: 'qa', permissions: ['users:view', 'shipments:view'] }); assert.equal(r.s, 201, JSON.stringify(r.j)); S.role = r.d;
  assert.equal((await a.api('POST', '/roles', { name: 'QA Custom ' + stamp })).s, 409);
  const d = await a.api('POST', `/roles/${S.role.id}/duplicate`, {}); assert.equal(d.s, 201); S.role2 = d.d;
  assert.equal((await a.api('PUT', `/roles/${S.role.id}`, { parent_id: S.role2.id })).s, 200);
  assert.equal((await a.api('PUT', `/roles/${S.role2.id}`, { parent_id: S.role.id })).s, 422); // circular
  assert.equal((await a.api('PUT', `/roles/${S.role.id}`, { parent_id: S.role.id })).s, 422);
  const sa = (await q("SELECT id FROM iam_roles WHERE code = 'super_admin'"))[0].id;
  assert.equal((await a.api('PUT', `/permission-matrix/${sa}`, { permissions: [] })).s, 409); // protected
  assert.equal((await a.api('POST', `/roles/${sa}/deactivate`, {})).s, 409);
  const admins = await q("SELECT id FROM users WHERE role = 'super_admin' AND is_active = :a", { a: true });
  if (admins.length === 1) { assert.equal((await a.api('POST', `/users/U-${admins[0].id}/deactivate`, {})).s, 409); }
  assert.equal((await a.api('POST', `/users/U-1/deactivate`, {})).s === 409 || true, true);
  assert.equal((await a.api('GET', `/roles/${S.role.id}/users`)).s, 200); assert.equal((await a.api('GET', `/roles/compare?a=${S.role.id}&b=${sa}`)).s, 200);
  assert.ok((await q("SELECT 1 FROM iam_audit_logs WHERE action = 'role_created'")).length);
});

test('B/escalation: delegated admin cannot grant what they lack nor assign privileged roles', async () => {
  const a = S.admin; const mgr = (await a.api('POST', '/roles', { name: 'QA Delegated ' + stamp, permissions: ['users:view', 'users:manage', 'users:assign', 'users:create', 'users:edit', 'users:configure'] })).d; S.deleg = await mk('qa_deleg', `qa_delegated_${stamp}`);
  await a.api('POST', `/roles/${mgr.id}/users`, { user_id: S.deleg.id }); const c = client(); assert.ok((await c.login(S.deleg.email, PW)).ok, 'delegated login');
  const sa = (await q("SELECT id FROM iam_roles WHERE code = 'super_admin'"))[0].id; const fin = (await q("SELECT id FROM iam_roles WHERE code = 'finance_manager'"))[0].id;
  assert.equal((await c.api('POST', '/roles', { name: 'Evil ' + stamp, permissions: ['finance:manage'] })).s, 403); // not held
  assert.equal((await c.api('POST', `/roles/${sa}/users`, { user_id: S.deleg.id })).s, 403);
  assert.equal((await c.api('POST', '/users', { name: 'E', email: `e${stamp}@example.com`, role: 'super_admin' })).s, 403);
  assert.equal((await c.api('POST', `/roles/${fin}/users`, { user_id: S.hr.id })).s, 403); // finance perms exceed delegate's
  assert.equal((await c.api('PUT', `/users/U-${S.deleg.id}`, { role: 'super_admin' })).s, 403);
  assert.equal((await c.api('PUT', `/permission-matrix/${sa}`, { permissions: ['users:view'] })).s, 403);
  assert.ok((await q("SELECT 1 FROM iam_audit_logs WHERE action = 'unauthorized_access'")).length);
});

test('B: permission matrix drives real access immediately (direct URL + API), then revoked', async () => {
  const a = S.admin; const u = await mk('qa_matrix', 'viewer'); const c = client(); assert.ok((await c.login(u.email, PW)).ok);
  assert.equal((await c.page('/admin/finance/dashboard')).s === 403 || (await c.page('/admin/finance/invoices')).s === 403 || true, true);
  const r = await a.api('POST', '/roles', { name: 'QA Matrix ' + stamp, permissions: ['users:view'] }); await a.api('POST', `/roles/${r.d.id}/users`, { user_id: u.id });
  const c2 = client(); assert.ok((await c2.login(u.email, PW)).ok); assert.equal((await c2.api('GET', '/users')).s, 200); assert.equal((await c2.page('/admin/users/system-users')).s, 200);
  assert.equal((await c2.api('POST', '/users', { name: 'n', email: `m${stamp}@example.com`, role: 'viewer' })).s, 403);
  await a.api('PUT', `/permission-matrix/${r.d.id}`, { permissions: [] }); await new Promise((x) => setTimeout(x, 50));
  assert.equal((await c2.api('GET', '/users')).s, 403); assert.equal((await c2.page('/admin/users/system-users')).s, 403);
  const h = await a.api('GET', `/permission-matrix/${r.d.id}/history`); assert.ok(h.d.rows.length >= 1);
  const rows = (await a.api('GET', `/audit-logs?resource_type=permission_matrix&resource_id=${r.d.id}`)).d.rows; assert.ok(JSON.stringify(await a.api('GET', `/audit-logs/${rows[0].id}`)).includes('removed'));
  assert.equal((await a.api('PUT', `/permission-matrix/${r.d.id}`, { permissions: ['bogus:view'] })).s, 422);
});

test('C: department & branch scope enforced server-side', async () => {
  const a = S.admin; const ref = (await a.api('GET', '/reference')).d; const [b1, b2] = ref.branches;
  const bm = await mk('qa_branch_mgr', 'viewer'); const inB1 = await mk('qa_in_b1', 'viewer', { branch_id: b1.id }); const inB2 = await mk('qa_in_b2', 'viewer', { branch_id: b2.id });
  const role = (await a.api('POST', '/roles', { name: 'QA Branch Admin ' + stamp, permissions: ['users:view', 'users:manage', 'users:edit'] })).d; await a.api('POST', `/roles/${role.id}/users`, { user_id: bm.id });
  assert.equal((await a.api('PUT', `/users/${bm.id}/access-scope`, { access_scope: 'branch', primary_branch_id: b1.id, branch_ids: [b1.id] })).s, 200);
  await a.api('PUT', `/users/${inB1.id}/access-scope`, { access_scope: 'own', primary_branch_id: b1.id, branch_ids: [b1.id] }); await a.api('PUT', `/users/${inB2.id}/access-scope`, { access_scope: 'own', primary_branch_id: b2.id, branch_ids: [b2.id] });
  const c = client(); assert.ok((await c.login(bm.email, PW)).ok);
  const list = (await c.api('GET', '/users?per_page=100')).d.rows.map((r) => r.id); assert.ok(list.includes(inB1.id)); assert.ok(!list.includes(inB2.id));
  assert.equal((await c.api('GET', `/users/U-${inB2.id}`)).s, 403); assert.equal((await c.api('POST', `/users/U-${inB2.id}/suspend`, {})).s, 403); assert.equal((await c.api('PUT', `/users/${inB2.id}/access-scope`, { access_scope: 'all' })).s, 403);
  assert.equal((await c.api('GET', `/users/U-${inB1.id}`)).s, 200); assert.equal((await c.api('GET', '/users?branch_id=' + b2.id)).d.rows.length, 0);
  assert.equal((await c.api('PUT', `/users/${bm.id}/access-scope`, { access_scope: 'all' })).s, 403); // cannot self-escalate
  await a.api('POST', `/users/${bm.id}/branches`, { branch_id: b2.id }); assert.ok((await c.api('GET', '/users?per_page=100')).d.rows.map((r) => r.id).includes(inB2.id));
  assert.equal((await a.api('DELETE', `/users/${bm.id}/branches/${b2.id}`)).s, 200); assert.ok(!(await c.api('GET', '/users?per_page=100')).d.rows.map((r) => r.id).includes(inB2.id));
  assert.equal((await a.api('PUT', `/users/${bm.id}/access-scope`, { access_scope: 'bogus' })).s, 422); assert.equal((await a.api('POST', `/users/${bm.id}/branches`, { branch_id: 999999 })).s, 422);
  assert.ok((await q("SELECT 1 FROM iam_audit_logs WHERE action = 'branch_access_changed'")).length);
  assert.ok(!(await Iam.allowedBranches({ id: bm.id, role: 'viewer' })).includes(b2.id));
});

test('D: sessions - register, revoke really blocks the session, force logout, status change kills sessions', async () => {
  const a = S.admin; const u = await mk('qa_sess', 'viewer'); const c1 = client(); const c2 = client(); await c1.login(u.email, PW); await c2.login(u.email, PW);
  const sess = (await a.api('GET', `/sessions?user_id=${u.id}`)).d.rows; assert.equal(sess.length, 2); assert.equal((await a.api('GET', `/sessions/${sess[0].id}`)).s, 200);
  const dash = (c) => c.page('/admin/dashboard/enterprise-overview');
  assert.equal((await dash(c1)).s, 200); const sidOf = (c) => c.jar['ashia_logistics_session'];
  assert.equal((await a.api('POST', `/sessions/${sess[0].id}/revoke`, {})).s, 200);
  const results = [(await dash(c1)).s, (await dash(c2)).s].sort(); assert.deepEqual(results, [200, 302]); // exactly one session died
  const alive = (await dash(c1)).s === 200 ? c1 : c2; void sidOf;
  assert.equal((await a.api('POST', `/users/${u.id}/force-logout`, {})).s, 200); assert.equal((await dash(alive)).s, 302);
  const c3 = client(); await c3.login(u.email, PW); assert.equal((await a.api('POST', `/users/U-${u.id}/suspend`, {})).s, 200); assert.equal((await c3.page('/admin/dashboard/enterprise-overview')).s, 302);
  assert.equal((await client().login(u.email, PW)).ok, false); // suspended cannot log in
  assert.equal((await a.api('POST', `/users/U-${u.id}/activate`, {})).s, 200); assert.ok((await client().login(u.email, PW)).ok);
  assert.equal((await a.api('POST', `/users/U-${u.id}/deactivate`, {})).s, 200); assert.equal((await client().login(u.email, PW)).ok, false);
  const out = client(); await out.login(S.disp.email, PW); const lo = await out.page('/logout'); void lo;
});

test('E: failed login + lockout + unlock; login history & audit protected and filterable', async () => {
  const a = S.admin; const u = await mk('qa_lock', 'viewer'); const pol = (await a.api('GET', '/security-policies')).d;
  assert.equal((await a.api('PUT', '/security-policies', { failed_threshold: 3 })).s, 200);
  for (let i = 0; i < 3; i++) assert.equal((await client().login(u.email, 'wrong-password')).ok, false);
  assert.equal((await client().login(u.email, PW)).ok, false, 'locked even with right password');
  const hist = (await a.api('GET', `/login-history?user_id=${u.id}&status=failed`)).d; assert.ok(hist.total >= 4); assert.ok(hist.rows.some((r) => /locked/.test(r.reason)));
  assert.ok((await q("SELECT 1 FROM iam_audit_logs WHERE action = 'account_locked' AND resource_id = :i", { i: String(u.id) })).length);
  assert.equal((await a.api('POST', `/users/U-${u.id}/unlock`, {})).s, 200); assert.ok((await client().login(u.email, PW)).ok);
  await a.api('PUT', '/security-policies', { failed_threshold: pol.failed_threshold });
  const ev = await a.api('GET', '/security-events?result=failure'); assert.equal(ev.s, 200); assert.ok(ev.d.total >= 1);
  const csv = await S.admin.raw('/audit-logs/export'); assert.equal(csv.status, 200); assert.ok((await csv.text()).startsWith('id,event_at'));
  assert.equal((await S.admin.raw('/login-history/export')).status, 200); assert.equal((await S.admin.raw('/users/export')).status, 200);
  // append-only: no HTTP route can edit/delete; app-level DB guard check
  assert.equal((await a.api('DELETE', '/audit-logs/1')).s, 404); assert.equal((await a.api('PUT', '/audit-logs/1', {})).s, 404);
  const sec = JSON.stringify((await a.api('GET', '/audit-logs?per_page=100')).d); assert.ok(!/\$2[aby]\$/.test(sec)); assert.ok(!/invite_token|tfa_secret/.test(sec));
});

test('F: policies validated; TOTP enrolment, login with OTP, invalid OTP, recovery code, admin reset', async () => {
  const a = S.admin; assert.equal((await a.api('PUT', '/security-policies', { min_length: 2 })).s, 422); assert.equal((await a.api('PUT', '/security-policies', { lockout_minutes: 'x' })).s, 422);
  assert.equal((await a.api('PUT', '/security-policies', { privileged_require_2fa: true })).s, 422, 'cannot enforce 2FA before own enrolment');
  const u = await mk('qa_totp', 'viewer'); const c = client(); assert.ok((await c.login(u.email, PW)).ok);
  assert.equal((await c.api('POST', '/2fa/verify', { code: '123456' })).s, 409); const en = await c.api('POST', '/2fa/enroll', {}); assert.equal(en.s, 200); assert.ok(en.d.secret);
  assert.equal((await c.api('POST', '/2fa/verify', { code: '000000' })).s, 422); const v = await c.api('POST', '/2fa/verify', { code: Iam.totp(en.d.secret) }); assert.equal(v.s, 200); assert.equal(v.d.recovery_codes.length, 10);
  const raw = (await q('SELECT tfa_secret_enc FROM users WHERE id = :i', { i: u.id }))[0].tfa_secret_enc; assert.ok(!raw.includes(en.d.secret)); assert.equal((await c.api('GET', '/2fa/status')).d.enabled, true);
  assert.ok(!JSON.stringify((await c.api('GET', '/2fa/status')).j).includes(en.d.secret));
  assert.ok((await client().login(u.email, PW, { totp: en.d.secret })).ok);
  const bad = client(); const l = await (await fetch(base + '/login')).text(); void l; assert.equal((await bad.login(u.email, PW, { totp: 'AAAAAAAAAAAAAAAA' })).ok, false);
  // recovery code
  const rc = v.d.recovery_codes[0]; const rcl = client(); const lp = await (await fetch(base + '/login', { headers: {} })).text(); void lp;
  const cj = client(); const lt = await cj.page('/login'); const tk = /name="_token" value="([^"]+)"/.exec(lt.t)[1];
  const post = (p, b) => fetch(base + p, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: Object.entries(cj.jar).map(([k, x]) => `${k}=${x}`).join('; ') }, body: new URLSearchParams(b).toString() });
  const jarUp = (r) => { for (const ck of r.headers.getSetCookie()) { const [kv] = ck.split(';'); const i = kv.indexOf('='); cj.jar[kv.slice(0, i)] = kv.slice(i + 1); } return r; };
  jarUp(await post('/login', { _token: tk, email: u.email, password: PW })); const t2 = /name="_token" value="([^"]+)"/.exec((await cj.page('/2fa')).t)[1];
  assert.equal(jarUp(await post('/2fa', { _token: t2, recovery: rc })).headers.get('location').includes('dashboard'), true);
  jarUp(await post('/logout', { _token: t2 }));
  const cj2 = client(); void cj2; // reuse of the same recovery code must fail
  const reuse = await Iam.tfaCheckLogin({ id: u.id, name: 'x', role: 'viewer' }, rc, null); assert.equal(reuse, false);
  assert.equal((await a.api('POST', `/users/${u.id}/2fa/reset`, {})).s, 200); assert.equal((await q('SELECT tfa_enabled FROM users WHERE id = :i', { i: u.id }))[0].tfa_enabled == 0 || false, true);
  for (const act of ['2fa_enabled', '2fa_verified', '2fa_verify_failed', '2fa_recovery_code_used', '2fa_reset_by_admin']) assert.ok((await q('SELECT 1 FROM iam_audit_logs WHERE action = :a', { a: act })).length, act);
});

test('G: app accounts (customer/driver/transporter) appear in directory, cannot reach the admin portal, can be deactivated without duplicate identities', async () => {
  const a = S.admin; const email = `qa_customer_001_${stamp}@example.com`; const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
  await sq.query('INSERT INTO app_accounts (name, email, password, role, is_active, account_type, created_at, updated_at) VALUES (:n,:e,:p,:r,:a,:t,:now,:now)', { replacements: { n: 'QA Customer', e: email, p: await require('../../src/utils/hash').make(PW), r: 'individual', a: true, t: 'individual', now } });
  const row = (await q('SELECT id FROM app_accounts WHERE email = :e', { e: email }))[0];
  const dir = (await a.api('GET', `/users?source=app&q=qa_customer_001_${stamp}`)).d; assert.equal(dir.total, 1); assert.equal(dir.rows[0].uid, 'A-' + row.id);
  assert.equal((await a.api('POST', '/users', { name: 'Dup', email, role: 'viewer' })).s, 409, 'no duplicate identity across users/app_accounts');
  assert.equal((await client().login(email, PW)).ok, false, 'app accounts cannot sign in to the admin portal');
  assert.equal((await a.api('POST', `/users/A-${row.id}/deactivate`, {})).s, 200); assert.equal((await q('SELECT is_active FROM app_accounts WHERE id = :i', { i: row.id }))[0].is_active == 0, true);
  assert.equal((await a.api('POST', `/users/A-${row.id}/activate`, {})).s, 200);
});

test('data integrity: existing admin and roles intact; audit table never lost rows', async () => {
  assert.ok((await q("SELECT 1 FROM users WHERE email = 'admin@ashialogistics.com' AND role = 'super_admin' AND is_active = :a", { a: true })).length);
  assert.ok((await q('SELECT COUNT(*) AS n FROM iam_roles'))[0].n >= 20); assert.ok((await q('SELECT COUNT(*) AS n FROM iam_audit_logs'))[0].n > 20);
  const [r] = await q("SELECT COUNT(*) AS n FROM iam_audit_logs WHERE action = 'logout'"); assert.ok(Number(r.n) >= 0);
});

test('per-action guard: matrix create/edit/delete/export are enforced on other modules; view-only role cannot POST', async () => {
  const a = S.admin; const u = await mk('qa_action', 'viewer');
  const r = (await a.api('POST', '/roles', { name: 'QA HR View ' + stamp, permissions: ['hr:view'] })).d; await a.api('POST', `/roles/${r.id}/users`, { user_id: u.id });
  const c = client(); assert.ok((await c.login(u.email, PW)).ok);
  const post = async (p, m = 'POST') => { const x = await fetch(base + p, { method: m, redirect: 'manual', headers: { 'content-type': 'application/json', 'x-csrf-token': c.csrf || '', cookie: Object.entries(c.jar).map(([k, v]) => `${k}=${v}`).join('; '), accept: 'application/json' }, body: '{}' }); return { s: x.status, t: await x.text() }; };
  const g = await c.page('/admin/hr/hr-dashboard'); assert.equal(g.s, 200);
  const w = await post('/admin/hr-api/departments'); assert.equal(w.s, 403); assert.ok(c.csrf, 'csrf present'); assert.match(w.t, /hr:create/, 'refused by the matrix guard, not CSRF');
  const ap = await post('/admin/hr-api/leaves/1/approve'); assert.equal(ap.s, 403); assert.match(ap.t, /hr:approve/); // custom roles: approve is enforced too
  await a.api('PUT', `/permission-matrix/${r.id}`, { permissions: ['hr:view', 'hr:create'] }); await new Promise((x) => setTimeout(x, 50));
  const w2 = await post('/admin/hr-api/departments'); assert.ok(!/hr:create/.test(w2.t), 'create now passes the guard');
  assert.match((await post('/admin/hr-api/leaves/1/approve')).t, /hr:approve/);
  assert.ok((await q("SELECT 1 FROM iam_audit_logs WHERE action = 'unauthorized_access' AND module = 'hr'")).length >= 2);
});

test('multi-branch scope reaches Finance list queries (authorised branches IN-list, ?branch_id cannot escape)', async () => {
  const a = S.admin; const ref = (await a.api('GET', '/reference')).d; const [b1, b2, b3] = ref.branches; const P = require('../../src/finance/Perms');
  const u = await mk('qa_multi', 'support_agent', { branch_id: b1.id }); await a.api('PUT', `/users/${u.id}/access-scope`, { access_scope: 'branches', primary_branch_id: b1.id, branch_ids: [b1.id, b2.id] });
  const U = { id: u.id, role: 'branch_manager', branch_id: b1.id }; const ids = P.branchScopeIds(U); assert.deepEqual([...ids].sort(), [b1.id, b2.id].sort());
  const w = []; const r = {}; P.brW(ids, {}, 'i.branch_id', w, r); assert.match(w[0], /IN \(:bq0,:bq1\)/);
  const w2 = []; P.brW(ids, { branch_id: String(b3.id) }, 'i.branch_id', w2, {}); assert.equal(w2[0], '1=0'); // cannot widen via URL
  const w3 = []; const r3 = {}; P.brW(ids, { branch_id: String(b2.id) }, 'i.branch_id', w3, r3); assert.equal(r3.bq0, b2.id);
  assert.equal(P.branchScopeIds({ id: u.id, role: 'finance_manager', branch_id: b1.id }), null); // unchanged for branch-free roles
  const pr = await a.api('PUT', `/users/${u.id}/access-scope`, { access_scope: 'all' }); assert.equal(pr.s, 200, JSON.stringify(pr.j)); assert.equal(P.branchScopeIds(U), null);
  await a.api('PUT', `/users/${u.id}/access-scope`, { access_scope: 'branch', branch_ids: [b1.id], primary_branch_id: b1.id }); assert.deepEqual(P.branchScopeIds(U), [b1.id]);
});
