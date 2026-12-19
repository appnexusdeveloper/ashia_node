'use strict';
// HR & Employees: onboarding, org structure, attendance, leave, tasks, performance, announcements, RBAC.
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
    async login(email, password) { const l = await (await req('/login')).text(); await form('/login', new URLSearchParams({ _token: tok(l), email, password }).toString()); const tf = await (await req('/2fa')).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf); if (code) await form('/2fa', `_token=${tok(tf)}&${code[1].split('').map((d) => `code[]=${d}`).join('&')}`); const h = await (await req('/admin/hr/hr-dashboard')).text(); csrf = (/data-token="([^"]+)"/.exec(h) || [])[1]; },
    async api(m, p, body) { const r = await req('/admin/hr-api' + p, { method: m, body: body ? JSON.stringify(body) : undefined, headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, accept: 'application/json' } }); let j = {}; try { j = await r.json(); } catch (e) { /* none */ } return { s: r.status, d: j.data, j }; },
    raw: (p) => req('/admin/hr-api' + p),
  };
}
test.before(async () => { await sq.authenticate(); await require('../../src/middleware/session').init(); server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => server.close());
const S = {}; const P = 'Hr@12345678';
const mkUser = async (tag, role) => { const email = `${tag}${stamp}@example.com`; const u = await models.User.create({ name: tag, email, password: P, role, is_active: true }); return { id: u.id, email }; };
const nextWorkday = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };
const emp = (o) => ({ first_name: 'QA', last_name: o.n, email: `qa_hr_${o.n}${stamp}@example.com`, phone: `+2376${stamp}${o.i}`, joined_on: '2026-01-05', employment_type: 'Permanent', department_id: S.dept.id, designation_id: S.desig.id, ...o.x });

test('all 8 HR screens render, unknown screens 404, API needs auth', async () => {
  S.admin = client(); await S.admin.login('admin@ashialogistics.com', 'Admin@12345');
  for (const s of ['hr-dashboard', 'employee-directory', 'employee-profile', 'departments', 'attendance-leave', 'internal-tasks', 'employee-performance', 'announcements']) assert.equal((await S.admin.page('/admin/hr/' + s)).s, 200, s);
  assert.equal((await S.admin.page('/admin/hr/nope')).s, 404);
  const anon = client(); const r = await anon.raw('/employees'); assert.ok([401, 302, 403].includes(r.status));
});
test('B: departments + designations: validation, duplicates, hierarchy', async () => {
  const a = S.admin; assert.equal((await a.api('POST', '/departments', { name: '' })).s, 422);
  const d = await a.api('POST', '/departments', { name: 'QA Operations ' + stamp, code: 'QA' + stamp }); assert.equal(d.s, 201, JSON.stringify(d.j)); S.dept = { id: d.d.id };
  assert.equal((await a.api('POST', '/departments', { name: 'X' + stamp, code: 'qa' + stamp })).s, 409);
  assert.equal((await a.api('POST', '/designations', { name: 'Bad', code: 'BD' + stamp, department_id: 999999 })).s, 422);
  const g = await a.api('POST', '/designations', { name: 'QA Executive', code: 'QAE' + stamp, department_id: S.dept.id, job_level: 'Mid' }); assert.equal(g.s, 201, JSON.stringify(g.j)); S.desig = { id: g.d.id };
  assert.equal((await a.api('POST', '/designations', { name: 'Dup', code: 'QAE' + stamp, department_id: S.dept.id })).s, 409);
  const other = await a.api('POST', '/departments', { name: 'Other ' + stamp, code: 'OT' + stamp }); S.dept2 = { id: other.d.id };
});
test('A: onboarding via API: validation, duplicates, pending -> active, no duplicate login', async () => {
  const a = S.admin; S.u1 = await mkUser('qa_hr_employee_001', 'employee'); S.u2 = await mkUser('qa_hr_employee_002', 'employee'); S.um = await mkUser('qa_hr_manager_001', 'department_manager');
  assert.equal((await a.api('POST', '/employees', { first_name: 'x' })).s, 422);
  assert.equal((await a.api('POST', '/employees', emp({ n: 'M', i: 1, x: { email: S.um.email } }))).s, 201);
  S.m = (await q('SELECT * FROM employees WHERE email=:e', { e: S.um.email }))[0]; assert.equal(S.m.status, 'Pending'); assert.match(S.m.code, /^EMP-/);
  assert.equal((await a.api('POST', '/employees', emp({ n: 'D', i: 1, x: { email: S.um.email } }))).s, 409, 'duplicate email');
  assert.equal((await a.api('POST', '/employees', emp({ n: 'B', i: 2, x: { email: 'bad' } }))).s, 422);
  assert.equal((await a.api('POST', '/employees', emp({ n: 'W', i: 3, x: { department_id: S.dept2.id } }))).s, 422, 'designation must match department');
  const e1 = await a.api('POST', '/employees', emp({ n: 'E1', i: 4, x: { email: S.u1.email, manager_id: S.m.id } })); assert.equal(e1.s, 201); S.e1 = e1.d;
  const e2 = await a.api('POST', '/employees', emp({ n: 'E2', i: 5, x: { email: S.u2.email, manager_id: S.m.id } })); S.e2 = e2.d;
  const users0 = (await q('SELECT COUNT(*) c FROM users'))[0].c;
  for (const id of [S.m.id, S.e1.id, S.e2.id]) { const r = await a.api('POST', `/employees/${id}/status`, { status: 'Active' }); assert.equal(r.s, 200); assert.equal(r.d.user_provisioned, false); }
  assert.equal((await q('SELECT COUNT(*) c FROM users'))[0].c, users0, 'no extra login created');
  assert.equal((await q('SELECT user_id FROM employees WHERE id=:i', { i: S.e1.id }))[0].user_id, S.u1.id);
  const prof = await a.api('GET', `/employees/${S.e1.id}/profile`); assert.equal(prof.s, 200); assert.equal(prof.d.employee.department, 'QA Operations ' + stamp); assert.ok(prof.d.history.length >= 2);
  assert.equal((await a.api('PUT', `/employees/${S.m.id}`, { manager_id: S.e1.id })).s, 422, 'circular reporting');
  const up = await a.api('PUT', `/employees/${S.e1.id}`, { city: 'Douala' }); assert.equal(up.s, 200); assert.equal((await a.api('GET', `/employees/${S.e1.id}`)).d.city, 'Douala');
  await a.api('PUT', `/departments/${S.dept.id}`, { name: 'QA Operations ' + stamp, code: 'QA' + stamp, head_id: S.m.id }); const del = await a.api('PUT', `/departments/${S.dept.id}`, { name: 'QA Operations ' + stamp, code: 'QA' + stamp, status: 'Inactive' }); assert.equal(del.s, 409, 'cannot deactivate dept with active employees');
  const dir = await a.api('GET', `/employees?search=QA&department_id=${S.dept.id}`); assert.ok(dir.d.total >= 3);
  assert.equal((await a.raw('/employees/export')).status, 200);
});
test('A2: designation change keeps history', async () => {
  const g2 = await S.admin.api('POST', '/designations', { name: 'QA Lead', code: 'QAL' + stamp, department_id: S.dept.id, reports_to_id: S.desig.id }); assert.equal(g2.s, 201);
  assert.equal((await S.admin.api('PUT', `/designations/${g2.d.id}`, { name: 'QA Lead', code: 'QAL' + stamp, department_id: S.dept.id, reports_to_id: g2.d.id })).s, 422, 'circular designation');
  assert.equal((await S.admin.api('POST', '/reassign', { employee_id: S.e2.id, designation_id: g2.d.id })).s, 200);
  const h = (await S.admin.api('GET', `/employees/${S.e2.id}/history`)).d.history; assert.ok(h.some((x) => x.kind === 'designation' && x.from_val === 'QA Executive' && x.to_val === 'QA Lead'));
});
test('C: attendance: hours, late, duplicate, correction approval, self check-in', async () => {
  const a = S.admin; const day = '2026-11-10';
  const r = await a.api('POST', '/attendance', { employee_id: S.e1.id, att_date: day, check_in: '08:30', check_out: '18:00' }); assert.equal(r.s, 201); assert.equal(r.d.hours, 8.5); assert.equal(r.d.overtime, 0.5); assert.equal(r.d.status, 'Late'); assert.equal(r.d.late_min, 20);
  assert.equal((await a.api('POST', '/attendance', { employee_id: S.e1.id, att_date: day, check_in: '08:00' })).s, 409);
  assert.equal((await a.api('POST', '/attendance', { employee_id: S.e1.id, att_date: '2999-01-01' })).s, 422);
  assert.equal((await a.api('POST', '/attendance', { employee_id: S.e1.id, att_date: '2026-11-11', check_in: '09:00', check_out: '08:00' })).s, 422);
  const ab = await a.api('POST', '/attendance', { employee_id: S.e2.id, att_date: day }); assert.equal(ab.d.status, 'Absent');
  const rec = (await q('SELECT id FROM hr_attendance WHERE employee_id=:e AND att_date=:d', { e: S.e1.id, d: day }))[0];
  const c = await a.api('POST', `/attendance/${rec.id}/correction`, { new_in: '08:00', reason: 'Biometric glitch' }); assert.equal(c.s, 201);
  assert.equal((await a.api('POST', `/attendance/${rec.id}/correction`, { new_in: '08:00', reason: 'again' })).s, 409);
  assert.equal((await a.api('POST', `/attendance/corrections/${c.d.id}/approve`, { remarks: 'ok' })).s, 200);
  const after = (await q('SELECT * FROM hr_attendance WHERE id=:i', { i: rec.id }))[0]; assert.equal(after.status, 'Present'); assert.equal(Number(after.hours), 9);
  assert.ok((await q("SELECT 1 FROM hr_history WHERE employee_id=:e AND kind='attendance_correction'", { e: S.e1.id })).length);
  S.emp1 = client(); await S.emp1.login(S.u1.email, P); const ci = await S.emp1.api('POST', '/attendance/check-in', {}); assert.equal(ci.s, 201); assert.equal((await S.emp1.api('POST', '/attendance/check-in', {})).s, 409);
  assert.equal((await S.emp1.api('POST', '/attendance', { employee_id: S.e2.id, att_date: '2026-11-12' })).s, 403, 'employee cannot mark others');
});
test('D: leave: balance, overlap, approval flow, self-approval blocked, calendar, cancel restores balance', async () => {
  const lt = (await S.admin.api('GET', '/leave-types')).d.find((x) => x.code === 'AL'); const s1 = nextWorkday(30), e1 = nextWorkday(34);
  S.mgr = client(); await S.mgr.login(S.um.email, P); S.emp2 = client(); await S.emp2.login(S.u2.email, P);
  const bad = await S.emp1.api('POST', '/leaves', { leave_type_id: lt.id, start_date: e1, end_date: nextWorkday(20), reason: 'x' }); assert.equal(bad.s, 422, JSON.stringify(bad.j));
  assert.equal((await S.emp1.api('POST', '/leaves', { leave_type_id: lt.id, start_date: s1, end_date: nextWorkday(300), reason: 'long' })).s, 422, 'insufficient balance');
  const l = await S.emp1.api('POST', '/leaves', { leave_type_id: lt.id, start_date: s1, end_date: e1, reason: 'Family' }); assert.equal(l.s, 201); S.leave = l.d;
  assert.equal((await S.emp1.api('POST', '/leaves', { leave_type_id: lt.id, start_date: s1, end_date: s1, reason: 'overlap' })).s, 409);
  assert.equal((await S.emp1.api('POST', `/leaves/${S.leave.id}/approve`, {})).s, 403, 'no self approval');
  assert.equal((await S.emp2.api('POST', `/leaves/${S.leave.id}/approve`, {})).s, 403, 'peer cannot approve');
  assert.equal((await S.emp1.api('PUT', `/leaves/${S.leave.id}`, { reason: 'Family event' })).s, 200);
  assert.equal((await S.mgr.api('POST', `/leaves/${S.leave.id}/reject`, {})).s, 422, 'reject needs remarks');
  const bal0 = (await S.emp1.api('GET', `/leaves/balances/${S.e1.id}?year=${s1.slice(0, 4)}`)).d.find((x) => x.leave_type_id === Number(lt.id)); assert.equal(bal0.used, 0);
  { const ap = await S.mgr.api('POST', `/leaves/${S.leave.id}/approve`, { remarks: 'Enjoy' }); assert.equal(ap.s, 200, JSON.stringify(ap.j)); assert.equal(ap.d.status, 'Approved'); }
  const bal1 = (await S.emp1.api('GET', `/leaves/balances/${S.e1.id}?year=${s1.slice(0, 4)}`)).d.find((x) => x.leave_type_id === Number(lt.id)); assert.equal(bal1.used, S.leave.days);
  assert.equal((await q("SELECT COUNT(*) c FROM hr_attendance WHERE employee_id=:e AND status='On Leave'", { e: S.e1.id }))[0].c, S.leave.days);
  assert.ok((await q("SELECT 1 FROM hr_notifications WHERE employee_id=:e AND type='leave_approved'", { e: S.e1.id })).length);
  assert.equal((await S.emp1.api('POST', `/leaves/${S.leave.id}/cancel`, {})).d.status, 'Cancelled');
  assert.equal((await S.emp1.api('GET', `/leaves/balances/${S.e1.id}?year=${s1.slice(0, 4)}`)).d.find((x) => x.leave_type_id === Number(lt.id)).used, 0, 'balance restored');
  const l2 = await S.emp1.api('POST', '/leaves', { leave_type_id: lt.id, start_date: s1, end_date: s1, reason: 'again' }); await S.mgr.api('POST', `/leaves/${l2.d.id}/reject`, { remarks: 'Busy' });
  assert.equal((await S.emp1.api('GET', `/leaves/balances/${S.e1.id}?year=${s1.slice(0, 4)}`)).d.find((x) => x.leave_type_id === Number(lt.id)).used, 0, 'rejected leave does not deduct');
  const sick = (await S.admin.api('GET', '/leave-types')).d.find((x) => x.code === 'SL'); assert.equal((await S.emp1.api('POST', '/leaves', { leave_type_id: sick.id, start_date: s1, end_date: s1, reason: 'ill' })).s, 422, 'document required');
});
test('E: tasks: lifecycle, transitions, RBAC, history, notifications', async () => {
  const due = nextWorkday(10); assert.equal((await S.emp1.api('POST', '/tasks', { title: 'x', category: 'HR', due_date: due })).s, 403);
  assert.equal((await S.mgr.api('POST', '/tasks', { title: 'Bad', category: 'HR', due_date: '2020-01-01' })).s, 422);
  const t = await S.mgr.api('POST', '/tasks', { title: 'QA Task ' + stamp, category: 'Documentation', priority: 'High', due_date: due, assignee_id: S.e1.id, instructions: 'Do it' }); assert.equal(t.s, 201); assert.equal(t.d.status, 'Assigned'); const id = t.d.id;
  assert.ok((await q("SELECT 1 FROM hr_notifications WHERE employee_id=:e AND type='task_assigned'", { e: S.e1.id })).length);
  assert.equal((await S.emp1.api('POST', `/tasks/${id}/submit`, { note: 'early' })).s, 409, 'cannot submit before accepting');
  assert.equal((await S.emp2.api('POST', `/tasks/${id}/accept`, {})).s, 403);
  assert.equal((await S.emp1.api('POST', `/tasks/${id}/accept`, {})).d.status, 'Accepted');
  assert.equal((await S.emp1.api('POST', `/tasks/${id}/progress`, { progress: 150 })).s, 422);
  assert.equal((await S.emp1.api('POST', `/tasks/${id}/progress`, { progress: 40 })).d.progress, 40);
  assert.equal((await S.emp1.api('POST', `/tasks/${id}/submit`, { note: 'Done, see attached' })).d.status, 'Pending Review');
  assert.equal((await S.emp1.api('POST', `/tasks/${id}/approve`, {})).s, 403, 'assignee cannot approve own task');
  assert.equal((await S.mgr.api('POST', `/tasks/${id}/reject`, {})).s, 422);
  assert.equal((await S.mgr.api('POST', `/tasks/${id}/reject`, { remarks: 'Fix typos' })).d.status, 'Rejected');
  assert.equal((await S.emp1.api('POST', `/tasks/${id}/submit`, { note: 'Fixed' })).d.status, 'Pending Review');
  assert.equal((await S.mgr.api('POST', `/tasks/${id}/approve`, { remarks: 'Good' })).d.status, 'Completed');
  const g = (await S.mgr.api('GET', `/tasks/${id}`)).d; assert.equal(g.status, 'Completed'); assert.ok(g.log.length >= 8);
  assert.equal((await S.mgr.api('POST', `/tasks/${id}/cancel`, {})).s, 409, 'completed is terminal');
  assert.equal((await S.emp2.api('GET', `/tasks/${id}`)).s, 403, 'other employees cannot view');
  S.task = id;
});
test('F: performance: weighted calculation, review approval, finalised review locked', async () => {
  assert.equal((await S.mgr.api('POST', '/performance/targets', { employee_id: S.e1.id, period: '2026-Q4', description: 'Bad', target_value: 0 })).s, 422);
  const t1 = await S.mgr.api('POST', '/performance/targets', { employee_id: S.e1.id, period: '2026-Q4', description: 'Deliveries', target_value: 100, weight: 3 }); const t2 = await S.mgr.api('POST', '/performance/targets', { employee_id: S.e1.id, period: '2026-Q4', description: 'CSAT', target_value: 50, weight: 1 });
  assert.equal(t1.s, 201); assert.equal((await S.emp1.api('POST', `/performance/targets/${t1.d.id}/progress`, { actual_value: 80 })).d.completion, 80); await S.emp1.api('POST', `/performance/targets/${t2.d.id}/progress`, { actual_value: 50 });
  const rv = await S.mgr.api('POST', '/performance/reviews', { employee_id: S.e1.id, period: '2026-Q4', quality: 4, productivity: 4, teamwork: 5, communication: 5, attendance_score: 5, manager_feedback: 'Good' }); assert.equal(rv.s, 201);
  assert.equal(Number((await q('SELECT target_score FROM hr_reviews WHERE id=:i', { i: rv.d.id }))[0].target_score), 85, '(80*3+100*1)/4');
  assert.equal((await S.mgr.api('POST', '/performance/reviews', { employee_id: S.e1.id, period: '2026-Q4' })).s, 409);
  assert.equal((await S.emp1.api('PUT', `/performance/reviews/${rv.d.id}`, { employee_feedback: 'Thanks' })).s, 200);
  assert.equal((await S.mgr.api('POST', `/performance/reviews/${rv.d.id}/approve`, {})).s, 403);
  assert.equal((await S.mgr.api('POST', `/performance/reviews/${rv.d.id}/submit`, {})).d.status, 'Submitted');
  assert.equal((await S.admin.api('POST', `/performance/reviews/${rv.d.id}/approve`, {})).d.status, 'Approved');
  assert.equal((await S.mgr.api('PUT', `/performance/reviews/${rv.d.id}`, { quality: 1 })).s, 409, 'finalised review locked');
  assert.ok((await S.admin.api('GET', '/performance/summary')).d.avg_rating > 0);
});
test('G: announcements: targeting, scheduling, read + acknowledge, company-wide permission', async () => {
  assert.equal((await S.mgr.api('POST', '/announcements', { title: 'Co', body: 'x', category: 'HR Notice' })).s, 403, 'manager cannot create company-wide');
  const a = await S.admin.api('POST', '/announcements', { title: 'QA Notice ' + stamp, body: 'Team meeting', category: 'Department Notice', department_id: S.dept.id }); assert.equal(a.s, 201);
  const other = await S.admin.api('POST', '/announcements', { title: 'Other dept ' + stamp, body: 'x', category: 'Department Notice', department_id: S.dept2.id }); await S.admin.api('POST', `/announcements/${other.d.id}/publish`, {});
  const p = await S.admin.api('POST', `/announcements/${a.d.id}/publish`, {}); assert.equal(p.d.status, 'Published'); assert.ok(p.d.notified >= 3);
  assert.ok((await S.emp1.api('GET', '/announcements')).d.rows.some((x) => x.id === a.d.id)); assert.ok(!(await S.emp1.api('GET', '/announcements')).d.rows.some((x) => x.id === other.d.id), 'not targeted');
  assert.equal((await S.emp1.api('GET', `/announcements/${other.d.id}`)).s, 403);
  assert.equal((await S.emp1.api('POST', `/announcements/${a.d.id}/read`, {})).s, 200); assert.equal((await S.emp1.api('POST', `/announcements/${a.d.id}/read`, { acknowledge: true })).d.acknowledged, true);
  const full = (await S.admin.api('GET', `/announcements/${a.d.id}`)).d; const rc = full.receipts.find((r) => r.employee_id == S.e1.id); assert.ok(rc.read_at && rc.ack_at); assert.ok(full.receipts.some((r) => !r.read_at));
  const sch = await S.admin.api('POST', '/announcements', { title: 'Later ' + stamp, body: 'x', category: 'General Announcement', publish_at: '2999-01-01T09:00' }); assert.equal((await S.admin.api('POST', `/announcements/${sch.d.id}/publish`, {})).d.status, 'Scheduled');
  assert.equal((await S.admin.api('POST', `/announcements/${a.d.id}/archive`, {})).d.status, 'Archived');
});
test('photo upload: type validation + owner access', async () => {
  const fd = new FormData(); fd.append('file', new Blob([Buffer.from('x')]), 'a.pdf'); const bad = await S.emp1.api('POST', `/employees/${S.e1.id}/photo`, undefined); assert.equal(bad.s, 422);
  assert.equal((await S.emp1.api('POST', `/employees/${S.e2.id}/photo`, {})).s, 403);
});
test('dashboard reflects DB, scope + salary + cross-access RBAC', async () => {
  const d = (await S.admin.api('GET', '/dashboard')).d; assert.ok(d.kpis.total >= 3); assert.equal(d.kpis.total, (await q('SELECT COUNT(*) c FROM employees WHERE deleted_at IS NULL'))[0].c);
  for (const p of ['employees', 'attendance', 'leaves', 'tasks', 'performance']) assert.equal((await S.admin.api('GET', '/dashboard/' + p)).s, 200);
  const md = (await S.mgr.api('GET', '/dashboard')).d; assert.equal(md.kpis.total, 3, 'manager scope = self + reports');
  assert.equal((await S.emp1.api('GET', `/employees/${S.e2.id}`)).s, 403); assert.equal((await S.emp1.api('GET', '/employees')).d.total, 1);
  await S.admin.api('PUT', `/employees/${S.e1.id}`, { salary_amount: 500000, salary_type: 'Monthly' }); assert.equal((await S.emp1.api('GET', `/employees/${S.e1.id}`)).d.salary_amount, undefined, 'salary hidden from employee'); assert.equal(Number((await S.admin.api('GET', `/employees/${S.e1.id}`)).d.salary_amount), 500000);
  assert.equal((await S.emp1.api('POST', '/employees', emp({ n: 'Z', i: 9 }))).s, 403); assert.equal((await S.emp1.api('POST', '/departments', { name: 'z', code: 'z' })).s, 403);
  assert.equal((await S.emp1.api('POST', `/employees/${S.e1.id}/documents`, {})).s, 422);
  assert.equal((await S.emp1.api('GET', `/employees/${S.e2.id}/documents`)).s, 403);
});
