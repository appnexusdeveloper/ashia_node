'use strict';
/** HR & Employees service: employees, org structure, attendance, leave, tasks, performance, announcements. Raw SQL on the portal DB; RBAC + scope enforced here. */
const fs = require('node:fs'); const path = require('node:path'); const crypto = require('node:crypto');
const { sequelize, User } = require('../models');

const q = (sql, r, t) => sequelize.query(sql, { replacements: r || {}, type: 'SELECT', transaction: t });
const run = (sql, r, t) => sequelize.query(sql, { replacements: r || {}, transaction: t });
const one = async (sql, r, t) => (await q(sql, r, t))[0] || null;
const err = (status, message, errors) => Object.assign(new Error(message), { status, errors });
const now = () => new Date(); const today = () => new Date().toISOString().slice(0, 10);
const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !Number.isNaN(Date.parse(v));
const isTime = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || ''));
const s = (v, n = 255) => (v == null || v === '' ? null : String(v).trim().slice(0, n));
const num = (v, d = 0) => { const x = Number(v); return Number.isFinite(x) ? x : d; };
const d10 = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v || '').slice(0, 10));
const ins = async (table, row, t) => {
  const r = { ...row, created_at: now(), updated_at: now() }; const k = Object.keys(r);
  const sql = `INSERT INTO ${table} (${k.join(',')}) VALUES (${k.map((c) => ':' + c).join(',')})` + (sequelize.getDialect() === 'postgres' ? ' RETURNING id' : '');
  const [res, meta] = await sequelize.query(sql, { replacements: r, transaction: t });
  if (Array.isArray(res) && res[0] && res[0].id != null) return res[0].id;
  return (meta && (meta.lastID || meta.insertId)) || res;
};
const upd = (table, id, row, t) => { const r = { ...row, updated_at: now() }; const k = Object.keys(r); return run(`UPDATE ${table} SET ${k.map((c) => `${c}=:${c}`).join(',')} WHERE id=:__id`, { ...r, __id: id }, t); };
const tx = (fn) => sequelize.transaction(fn);

// ---------- roles / scope ----------
const HR_ROLES = ['super_admin', 'hr_manager', 'hr_executive'];
const roleOf = (u) => (u && HR_ROLES.includes(u.role || 'super_admin') ? 'hr' : (u && u.role === 'department_manager' ? 'manager' : 'employee'));
const isHr = (u) => roleOf(u) === 'hr';
const canSalary = (u) => !!u && ['super_admin', 'hr_manager', 'finance_manager'].includes(u.role || 'super_admin');
const need = (u, ok, msg) => { if (!ok) throw err(403, msg || 'You are not permitted to do this.'); };
async function me(u) { if (!u) return null; return one('SELECT * FROM employees WHERE deleted_at IS NULL AND (user_id=:i OR (email IS NOT NULL AND LOWER(email)=LOWER(:e))) LIMIT 1', { i: u.id, e: u.email || '' }); }
async function teamIds(emp) { const out = new Set([emp.id]); let f = [emp.id]; for (let i = 0; i < 6 && f.length; i++) { const r = await q('SELECT id FROM employees WHERE deleted_at IS NULL AND manager_id IN (:f)', { f }); f = r.map((x) => Number(x.id)).filter((x) => !out.has(x)); f.forEach((x) => out.add(x)); } return [...out]; }
/** null = unrestricted (HR); otherwise the employee ids the user may see. */
async function scope(u) { if (isHr(u)) return null; const e = await me(u); if (!e) return []; return roleOf(u) === 'manager' ? teamIds(e) : [Number(e.id)]; }
const inScope = (sc, id) => sc === null || sc.includes(Number(id));
const sqlScope = (sc, col) => (sc === null ? '' : (sc.length ? ` AND ${col} IN (${sc.map(Number).join(',')})` : ' AND 1=0'));

async function log(emp, kind, from, to, note, actor, t) { return ins('hr_history', { employee_id: emp, kind, from_val: s(from), to_val: s(to), note: s(note, 1000), actor: s(actor, 120) }, t); }
async function notify(emp, type, title, body, link, t) { if (!emp) return; try { await ins('hr_notifications', { employee_id: emp, type, title: s(title, 200), body: s(body), link: s(link) }, t); } catch (_) { /* best effort */ } }
const approval = (entity, id, level, action, actor, remarks, t) => ins('hr_approvals', { entity, entity_id: id, level, action, actor: s(actor, 120), remarks: s(remarks) }, t);
const who = (u) => (u && (u.name || u.email)) || 'system';
const page = (qy) => { const per = Math.min(100, Math.max(1, parseInt(qy.per_page, 10) || 15)); const p = Math.max(1, parseInt(qy.page, 10) || 1); return { per, p, off: (p - 1) * per }; };
const paged = (rows, total, pg) => ({ rows, total, page: pg.p, per_page: pg.per, pages: Math.max(1, Math.ceil(total / pg.per)) });
const csv = (head, rows) => [head, ...rows].map((r) => r.map((c) => { const v = c == null ? '' : String(c); return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v; }).join(',')).join('\n');
const flag = (v, d) => (v === undefined || v === null || v === '' ? d : (v === true || v === 'true' || v === '1' || v === 1 || v === 'on'));

// ---------- reference ----------
async function reference(u) {
  await ensureShift();
  const [departments, designations, employees, branches, leaveTypes, shifts] = await Promise.all([
    q('SELECT id,name,code,head_id,status FROM departments WHERE deleted_at IS NULL ORDER BY name'), q('SELECT id,name,code,department_id,job_level,reports_to_id,status FROM hr_designations ORDER BY name'),
    q('SELECT id,code,name,department_id,designation_id,manager_id,status FROM employees WHERE deleted_at IS NULL ORDER BY name'),
    q('SELECT id,name FROM branches WHERE deleted_at IS NULL ORDER BY name').catch(() => []), q("SELECT * FROM hr_leave_types WHERE status='Active' ORDER BY name"), q('SELECT * FROM hr_shifts ORDER BY id'),
  ]);
  return { role: roleOf(u), me: await me(u), can_salary: canSalary(u), departments, designations, employees, branches, leave_types: leaveTypes, shifts,
    employment_types: ['Permanent', 'Contract', 'Part-time', 'Intern', 'Casual'], statuses: ['Pending', 'Active', 'Inactive', 'On Leave', 'Terminated'], genders: ['Male', 'Female', 'Other'],
    doc_types: ['Identity', 'Address Proof', 'Education Certificate', 'Experience Certificate', 'Employment Agreement', 'Other'], att_statuses: ['Present', 'Absent', 'Half Day', 'Late', 'On Leave', 'Weekly Off', 'Holiday', 'Work From Home'],
    task_categories: ['Operational', 'Administrative', 'Documentation', 'Finance', 'HR', 'Customer Support', 'Logistics Operations', 'Management', 'Other'],
    ann_categories: ['General Announcement', 'HR Notice', 'Policy Update', 'Holiday Announcement', 'Company Event', 'Department Notice', 'Training Announcement', 'Emergency Announcement', 'Other'],
    target_categories: ['Sales', 'Operations', 'Quality', 'Delivery', 'Finance', 'Customer', 'Other'] };
}

// ---------- employees ----------
const EMP_SEL = 'SELECT e.*, d.name AS department, g.name AS designation_name, m.name AS manager_name, m.code AS manager_code FROM employees e LEFT JOIN departments d ON d.id=e.department_id LEFT JOIN hr_designations g ON g.id=e.designation_id LEFT JOIN employees m ON m.id=e.manager_id';
const strip = (r, u) => { if (!r) return r; if (!canSalary(u)) { delete r.salary_amount; delete r.salary_type; delete r.pay_frequency; delete r.salary_ref; } return r; };
async function empList(qy, u) {
  const sc = await scope(u); const pg = page(qy); const r = {}; let w = ' WHERE e.deleted_at IS NULL' + sqlScope(sc, 'e.id');
  if (qy.search) { w += " AND (LOWER(e.name) LIKE :s OR LOWER(e.code) LIKE :s OR LOWER(COALESCE(e.email,'')) LIKE :s OR COALESCE(e.phone,'') LIKE :s)"; r.s = `%${String(qy.search).toLowerCase()}%`; }
  for (const [k, c] of [['department_id', 'e.department_id'], ['designation_id', 'e.designation_id'], ['manager_id', 'e.manager_id'], ['employment_type', 'e.employment_type'], ['status', 'e.status'], ['branch', 'e.branch']]) if (qy[k]) { w += ` AND ${c}=:${k}`; r[k] = qy[k]; }
  if (qy.joined_from) { w += ' AND e.joined_on>= :jf'; r.jf = qy.joined_from; } if (qy.joined_to) { w += ' AND e.joined_on<= :jt'; r.jt = qy.joined_to; }
  if (qy.new_joiners) { w += ' AND e.joined_on>= :nj'; r.nj = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10); }
  if (qy.on_leave) { w += " AND e.id IN (SELECT employee_id FROM hr_leaves WHERE status='Approved' AND start_date<= :td AND end_date>= :td)"; r.td = today(); }
  const sort = { name: 'e.name', code: 'e.code', joined: 'e.joined_on', status: 'e.status' }[qy.sort] || 'e.name'; const dir = qy.dir === 'desc' ? 'DESC' : 'ASC';
  const total = num((await one(`SELECT COUNT(*) c FROM employees e${w}`, r)).c);
  const rows = (await q(`${EMP_SEL}${w} ORDER BY ${sort} ${dir} LIMIT ${pg.per} OFFSET ${pg.off}`, r)).map((x) => strip(x, u));
  return paged(rows, total, pg);
}
async function empCsv(qy, u) { need(u, isHr(u), 'Only HR can export the directory.'); const d = await empList({ ...qy, per_page: 100, page: 1 }, u); return csv(['Code', 'Name', 'Email', 'Phone', 'Department', 'Designation', 'Manager', 'Branch', 'Type', 'Status', 'Joined'], d.rows.map((e) => [e.code, e.name, e.email, e.phone, e.department, e.designation_name, e.manager_name, e.branch, e.employment_type, e.status, d10(e.joined_on)])); }
async function checkManager(empId, mgrId) {
  if (!mgrId) return; const m = await one('SELECT id FROM employees WHERE id=:i AND deleted_at IS NULL', { i: mgrId }); if (!m) throw err(422, 'Reporting manager is not a valid employee.', { manager_id: 'Invalid.' });
  if (empId) { let c = Number(mgrId); for (let i = 0; i < 20 && c; i++) { if (c === Number(empId)) throw err(422, 'Circular reporting relationship is not allowed.', { manager_id: 'Circular.' }); const r = await one('SELECT manager_id FROM employees WHERE id=:i', { i: c }); c = r ? Number(r.manager_id) || 0 : 0; } }
}
async function validateEmp(b, id) {
  const e = {}; ['first_name', 'last_name', 'email', 'phone', 'joined_on', 'department_id', 'designation_id', 'employment_type'].forEach((k) => { if (!s(b[k])) e[k] = 'Required.'; });
  if (b.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.email)) e.email = 'Invalid email.'; if (b.phone && !/^\+?[0-9 ()-]{7,20}$/.test(b.phone)) e.phone = 'Invalid phone number.';
  if (b.emergency_phone && !/^\+?[0-9 ()-]{7,20}$/.test(b.emergency_phone)) e.emergency_phone = 'Invalid phone number.';
  if (b.joined_on && !isDay(b.joined_on)) e.joined_on = 'Invalid date.'; if (b.dob && (!isDay(b.dob) || b.dob > today())) e.dob = 'Invalid date of birth.'; else if (b.dob && b.dob > new Date(new Date().getFullYear() - 16, new Date().getMonth(), new Date().getDate()).toISOString().slice(0, 10)) e.dob = 'Employee must be at least 16 years old.'; if (b.end_date && (!isDay(b.end_date) || (b.joined_on && b.end_date < b.joined_on))) e.end_date = 'End date must be after joining date.';
  const oneOf = (k, list) => { if (s(b[k]) && !list.includes(b[k])) e[k] = 'Invalid value.'; };
  oneOf('employment_type', ['Permanent', 'Contract', 'Part-time', 'Intern', 'Casual']); oneOf('gender', ['Male', 'Female', 'Other']); oneOf('salary_type', ['Monthly', 'Hourly', 'Daily', 'Contract']); oneOf('pay_frequency', ['Monthly', 'Bi-weekly', 'Weekly']);
  if (s(b.salary_amount) && !(Number(b.salary_amount) >= 0)) e.salary_amount = 'Must be a number, zero or more.';
  if (Object.keys(e).length) throw err(422, 'Please correct the highlighted fields.', e);
  if (!(await one('SELECT id FROM departments WHERE id=:i AND deleted_at IS NULL', { i: b.department_id }))) throw err(422, 'Department not found.', { department_id: 'Invalid.' });
  const g = await one('SELECT department_id FROM hr_designations WHERE id=:i', { i: b.designation_id }); if (!g) throw err(422, 'Designation not found.', { designation_id: 'Invalid.' });
  if (Number(g.department_id) !== Number(b.department_id)) throw err(422, 'Designation does not belong to the selected department.', { designation_id: 'Wrong department.' });
  const dup = await one('SELECT id,code FROM employees WHERE deleted_at IS NULL AND (LOWER(email)=LOWER(:e) OR phone=:p) AND id<> :id', { e: b.email, p: b.phone, id: id || 0 });
  if (dup) throw err(409, `Duplicate employee: ${dup.code} already uses this email or phone.`, { email: 'Duplicate.' });
  await checkManager(id, b.manager_id);
}
const F = ['first_name', 'last_name', 'email', 'phone', 'dob', 'gender', 'address', 'country', 'state', 'city', 'postal_code', 'emergency_name', 'emergency_phone', 'employment_type', 'department_id', 'designation_id', 'manager_id', 'branch', 'work_location', 'probation_months', 'joined_on', 'end_date'];
const SAL = ['salary_type', 'pay_frequency', 'salary_amount', 'salary_ref'];
async function empCreate(b, u, files) {
  need(u, isHr(u), 'Only HR can add employees.'); await validateEmp(b);
  return tx(async (t) => {
    const row = {}; F.forEach((k) => { row[k] = s(b[k]); }); row.name = `${row.first_name} ${row.last_name}`.trim(); row.status = 'Pending'; row.approval_status = 'Pending';
    if (canSalary(u)) SAL.forEach((k) => { row[k] = s(b[k]); });
    row.code = `TMP${crypto.randomBytes(4).toString('hex')}`; const id = await ins('employees', row, t); const code = `EMP-${String(10000 + Number(id))}`; await run('UPDATE employees SET code=:c WHERE id=:i', { c: code, i: id }, t);
    await log(id, 'created', null, code, 'Employee record created (pending activation)', who(u), t); await approval('employee', id, 1, 'Submitted', who(u), 'Onboarding submitted', t);
    for (const f of files || []) await docSave(id, f, b.doc_type, u, t);
    return { id, code };
  });
}
async function empGet(id, u) {
  const sc = await scope(u); if (!inScope(sc, id)) throw err(403, 'You may only view your own team.'); const e = await one(`${EMP_SEL} WHERE e.id=:i AND e.deleted_at IS NULL`, { i: id }); if (!e) throw err(404, 'Employee not found.'); return strip(e, u);
}
async function empUpdate(id, b, u) {
  const cur = await one('SELECT * FROM employees WHERE id=:i AND deleted_at IS NULL', { i: id }); if (!cur) throw err(404, 'Employee not found.');
  const self = !isHr(u) && ((await me(u)) || {}).id === Number(id); need(u, isHr(u) || self, 'You cannot edit this record.');
  const merged = { ...cur }; ['dob', 'joined_on', 'end_date'].forEach((k) => { merged[k] = cur[k] ? d10(cur[k]) : null; });
  const allow = self ? ['phone', 'address', 'emergency_name', 'emergency_phone', 'city', 'state', 'country', 'postal_code'] : [...F, 'note'];
  allow.forEach((k) => { if (b[k] !== undefined) merged[k] = b[k] === '' ? null : b[k]; });
  await validateEmp(merged, id);
  return tx(async (t) => {
    const row = {}; F.forEach((k) => { if (merged[k] !== undefined) row[k] = s(merged[k]); }); row.name = `${row.first_name} ${row.last_name}`.trim(); if (!self && canSalary(u)) SAL.forEach((k) => { if (b[k] !== undefined) row[k] = s(b[k]); });
    const nm = async (tbl, i) => (i ? ((await one(`SELECT name FROM ${tbl} WHERE id=:i`, { i }, t)) || {}).name : null);
    if (String(cur.department_id) !== String(row.department_id)) { await log(id, 'department', await nm('departments', cur.department_id), await nm('departments', row.department_id), b.note || 'Department changed', who(u), t); await notify(id, 'department_changed', 'Department changed', 'Your department was updated.', `/admin/hr/employee-profile?id=${id}`, t); }
    if (String(cur.designation_id) !== String(row.designation_id)) { await log(id, 'designation', await nm('hr_designations', cur.designation_id), await nm('hr_designations', row.designation_id), b.note || 'Designation changed', who(u), t); await notify(id, 'designation_changed', 'Designation changed', 'Your designation was updated.', `/admin/hr/employee-profile?id=${id}`, t); }
    if (String(cur.manager_id || '') !== String(row.manager_id || '')) await log(id, 'manager', await nm('employees', cur.manager_id), await nm('employees', row.manager_id), 'Reporting manager changed', who(u), t);
    if ((cur.branch || '') !== (row.branch || '')) await log(id, 'branch', cur.branch, row.branch, 'Branch transfer', who(u), t);
    await log(id, 'updated', null, null, 'Profile updated', who(u), t); await upd('employees', id, row, t); await notify(id, 'profile_updated', 'Profile updated', 'Your employee profile was updated.', `/admin/hr/employee-profile?id=${id}`, t); return { id };
  });
}
async function empStatus(id, b, u) {
  need(u, isHr(u), 'Only HR can change employee status.'); const e = await one('SELECT * FROM employees WHERE id=:i AND deleted_at IS NULL', { i: id }); if (!e) throw err(404, 'Employee not found.');
  const st = String(b.status || ''); if (!['Active', 'Inactive', 'Terminated', 'On Leave'].includes(st)) throw err(422, 'Invalid status.', { status: 'Invalid.' });
  if (st === 'Active' && !(e.department_id && e.designation_id)) throw err(422, 'Department and designation are required before activation.');
  if ((st === 'Terminated' || st === 'Inactive') && !s(b.remarks)) throw err(422, `Give a reason for setting the employee ${st === 'Terminated' ? 'to Terminated' : 'Inactive'}.`, { remarks: 'Required.' });
  return tx(async (t) => {
    const row = { status: st }; if (st === 'Active') row.approval_status = 'Approved'; if (st === 'Terminated' || st === 'Inactive') row.left_on = today();
    let provisioned = false;
    if (st === 'Active' && !e.user_id && e.email) { // never create a second login when a user already exists for this email
      let usr = await User.findOne({ where: { email: e.email.toLowerCase() } });
      if (!usr) { usr = await User.create({ name: e.name, email: e.email.toLowerCase(), password: crypto.randomBytes(9).toString('base64url') + 'A1!', role: 'employee', is_active: true }); provisioned = true; }
      row.user_id = usr.id;
    }
    await upd('employees', id, row, t);
    { const uid = row.user_id || e.user_id; if (uid) await User.update({ is_active: st === 'Active' || st === 'On Leave' }, { where: { id: uid, role: 'employee' }, transaction: t }); }
    await log(id, 'status', e.status, st, b.remarks || null, who(u), t); await approval('employee', id, 1, st === 'Active' ? 'Approved' : st, who(u), b.remarks, t);
    await notify(id, st === 'Active' ? 'employee_activated' : 'status_changed', st === 'Active' ? 'Welcome to ASHIA Logistics' : `Status: ${st}`, st === 'Active' ? 'Your employee record is active. Use "Forgot password" to set up portal access.' : 'Your employment status was updated.', null, t);
    return { id, status: st, user_provisioned: provisioned };
  });
}
async function empHistory(id, u) { await empGet(id, u); return { history: await q('SELECT * FROM hr_history WHERE employee_id=:i ORDER BY id DESC', { i: id }), approvals: await q("SELECT * FROM hr_approvals WHERE entity='employee' AND entity_id=:i ORDER BY id DESC", { i: id }) }; }
const EXTS = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
const ROOT = () => path.resolve(process.env.HR_STORAGE || path.join(process.cwd(), 'storage', 'hr'));
async function saveFile(f, folder) {
  const ext = path.extname(f.originalname || '').slice(1).toLowerCase(); if (!EXTS[ext]) throw err(422, `File type .${ext || '?'} not accepted (allowed: ${Object.keys(EXTS).join(', ')}).`, { file: 'Unsupported type.' });
  if (!f.size) throw err(422, 'The file is empty.', { file: 'Empty.' }); const rel = path.join(folder, `${crypto.randomBytes(10).toString('hex')}.${ext}`); const abs = path.join(ROOT(), rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, f.buffer); return { rel: rel.replace(/\\/g, '/'), mime: EXTS[ext], size: f.size, name: path.basename(f.originalname).slice(0, 200) };
}
async function docSave(id, f, type, u, t) { const x = await saveFile(f, `emp/${id}`); return ins('hr_documents', { employee_id: id, doc_type: s(type, 40) || 'Other', filename: x.name, path: x.rel, mime: x.mime, size: x.size, uploaded_by: who(u) }, t); }
async function docUpload(id, b, u, files) { const self = ((await me(u)) || {}).id === Number(id); need(u, isHr(u) || self, 'You cannot upload documents for this employee.'); if (!(files || []).length) throw err(422, 'Choose a file to upload.', { file: 'Required.' }); await empGet(id, u); const ids = []; for (const f of files) ids.push(await docSave(id, f, b.doc_type, u)); await log(id, 'document', null, b.doc_type, 'Document uploaded', who(u)); return { ids }; }
async function empPhoto(id, u, files) {
  need(u, isHr(u) || ((await me(u)) || {}).id === Number(id), 'Not permitted.'); const f = (files || [])[0]; if (!f) throw err(422, 'Choose an image.', { file: 'Required.' });
  if (!/\.(png|jpe?g)$/i.test(f.originalname || '')) throw err(422, 'Photo must be a PNG or JPG image.', { file: 'Unsupported type.' }); await empGet(id, u);
  const x = await saveFile(f, `photo/${id}`); await upd('employees', id, { photo: x.rel }); await log(id, 'photo', null, null, 'Profile photo updated', who(u)); return { id };
}
async function photoFile(id, u) { const e = await empGet(id, u); if (!e.photo) throw err(404, 'No photo.'); const abs = path.join(ROOT(), e.photo); if (!abs.startsWith(ROOT()) || !fs.existsSync(abs)) throw err(404, 'File missing.'); return { name: path.basename(abs), mime: EXTS[path.extname(abs).slice(1)], body: fs.readFileSync(abs) }; }
async function docList(id, u) { need(u, isHr(u) || ((await me(u)) || {}).id === Number(id), 'Documents are restricted to HR and the employee.'); return q('SELECT id,doc_type,filename,mime,size,uploaded_by,created_at FROM hr_documents WHERE employee_id=:i ORDER BY id DESC', { i: id }); }
async function docFile(did, u) { const d = await one('SELECT * FROM hr_documents WHERE id=:i', { i: did }); if (!d) throw err(404, 'Document not found.'); need(u, isHr(u) || ((await me(u)) || {}).id === Number(d.employee_id), 'Not permitted.'); const abs = path.join(ROOT(), d.path); if (!abs.startsWith(ROOT()) || !fs.existsSync(abs)) throw err(404, 'File missing.'); return { name: d.filename, mime: d.mime, body: fs.readFileSync(abs) }; }

// ---------- departments & designations ----------
async function deptList(qy) {
  const r = {}; let w = ' WHERE d.deleted_at IS NULL'; if (qy.search) { w += " AND (LOWER(d.name) LIKE :s OR LOWER(COALESCE(d.code,'')) LIKE :s)"; r.s = `%${String(qy.search).toLowerCase()}%`; } if (qy.status) { w += ' AND d.status=:st'; r.st = qy.status; }
  return q(`SELECT d.id,d.name,d.code,d.head_id,d.branch,d.description,d.status,d.created_at,h.name AS head_name,(SELECT COUNT(*) FROM employees e WHERE e.department_id=d.id AND e.deleted_at IS NULL) AS employees,(SELECT COUNT(*) FROM hr_designations g WHERE g.department_id=d.id) AS designations FROM departments d LEFT JOIN employees h ON h.id=d.head_id${w} ORDER BY d.name`, r);
}
async function deptSave(b, u, id) {
  need(u, isHr(u), 'Only HR can manage departments.'); const e = {}; if (!s(b.name)) e.name = 'Required.'; if (!s(b.code)) e.code = 'Required.'; if (Object.keys(e).length) throw err(422, 'Please correct the highlighted fields.', e);
  const code = s(b.code, 20).toUpperCase(); if (await one('SELECT id FROM departments WHERE code=:c AND id<> :i', { c: code, i: id || 0 })) throw err(409, 'Department code already exists.', { code: 'Duplicate.' });
  if (await one('SELECT id FROM departments WHERE LOWER(name)=LOWER(:n) AND deleted_at IS NULL AND id<> :i', { n: b.name, i: id || 0 })) throw err(409, 'Department name already exists.', { name: 'Duplicate.' });
  if (b.head_id && !(await one('SELECT id FROM employees WHERE id=:i AND deleted_at IS NULL', { i: b.head_id }))) throw err(422, 'Department head must be a valid employee.', { head_id: 'Invalid.' });
  if (id && b.status === 'Inactive') { const c = await one("SELECT COUNT(*) c FROM employees WHERE department_id=:i AND deleted_at IS NULL AND status='Active'", { i: id }); if (num(c.c)) throw err(409, `Reassign the ${c.c} active employee(s) before deactivating this department.`); }
  const row = { name: s(b.name, 120), code, head_id: b.head_id || null, branch: s(b.branch, 80), description: s(b.description, 2000), status: b.status === 'Inactive' ? 'Inactive' : 'Active' };
  if (id) { if (!(await one('SELECT id FROM departments WHERE id=:i AND deleted_at IS NULL', { i: id }))) throw err(404, 'Department not found.'); await upd('departments', id, row); return { id }; }
  return { id: await ins('departments', { ...row, budget: 0 }) };
}
async function desigList(qy) {
  const r = {}; let w = ' WHERE 1=1'; if (qy.department_id) { w += ' AND g.department_id=:d'; r.d = qy.department_id; } if (qy.search) { w += ' AND (LOWER(g.name) LIKE :s OR LOWER(g.code) LIKE :s)'; r.s = `%${String(qy.search).toLowerCase()}%`; } if (qy.status) { w += ' AND g.status=:st'; r.st = qy.status; }
  return q(`SELECT g.*, d.name AS department, p.name AS reports_to, (SELECT COUNT(*) FROM employees e WHERE e.designation_id=g.id AND e.deleted_at IS NULL) AS employees FROM hr_designations g JOIN departments d ON d.id=g.department_id LEFT JOIN hr_designations p ON p.id=g.reports_to_id${w} ORDER BY d.name,g.name`, r);
}
async function desigSave(b, u, id) {
  need(u, isHr(u), 'Only HR can manage designations.'); const e = {}; ['name', 'code', 'department_id'].forEach((k) => { if (!s(b[k])) e[k] = 'Required.'; }); if (Object.keys(e).length) throw err(422, 'Please correct the highlighted fields.', e);
  if (!(await one('SELECT id FROM departments WHERE id=:i AND deleted_at IS NULL', { i: b.department_id }))) throw err(422, 'Designations must belong to a valid department.', { department_id: 'Invalid.' });
  const code = s(b.code, 20).toUpperCase(); if (await one('SELECT id FROM hr_designations WHERE code=:c AND id<> :i', { c: code, i: id || 0 })) throw err(409, 'Designation code already exists.', { code: 'Duplicate.' });
  if (b.reports_to_id) { let c = Number(b.reports_to_id); if (!(await one('SELECT id FROM hr_designations WHERE id=:i', { i: c }))) throw err(422, 'Reporting designation is invalid.', { reports_to_id: 'Invalid.' }); for (let i = 0; i < 20 && c; i++) { if (id && c === Number(id)) throw err(422, 'Circular designation reporting is not allowed.', { reports_to_id: 'Circular.' }); c = num(((await one('SELECT reports_to_id r FROM hr_designations WHERE id=:i', { i: c })) || {}).r); } }
  const row = { name: s(b.name, 120), code, department_id: b.department_id, job_level: s(b.job_level, 30), reports_to_id: b.reports_to_id || null, description: s(b.description, 2000), status: b.status === 'Inactive' ? 'Inactive' : 'Active' };
  if (id) { if (!(await one('SELECT id FROM hr_designations WHERE id=:i', { i: id }))) throw err(404, 'Designation not found.'); await upd('hr_designations', id, row); return { id }; }
  return { id: await ins('hr_designations', row) };
}
const deptEmployees = (id) => q(`${EMP_SEL} WHERE e.department_id=:i AND e.deleted_at IS NULL ORDER BY e.name`, { i: id });
const desigEmployees = (id) => q(`${EMP_SEL} WHERE e.designation_id=:i AND e.deleted_at IS NULL ORDER BY e.name`, { i: id });
async function hierarchy() { return { departments: await deptList({}), employees: await q('SELECT e.id,e.code,e.name,e.manager_id,e.department_id,g.name AS designation FROM employees e LEFT JOIN hr_designations g ON g.id=e.designation_id WHERE e.deleted_at IS NULL') }; }
async function reassign(b, u) { need(u, isHr(u), 'Only HR can reassign employees.'); if (!b.employee_id) throw err(422, 'Employee is required.', { employee_id: 'Required.' }); const c = await one('SELECT * FROM employees WHERE id=:i AND deleted_at IS NULL', { i: b.employee_id }); if (!c) throw err(404, 'Employee not found.'); return empUpdate(b.employee_id, { department_id: b.department_id || c.department_id, designation_id: b.designation_id || c.designation_id, manager_id: b.manager_id === undefined ? undefined : b.manager_id, note: 'Reassigned from department management' }, u); }

// ---------- attendance ----------
async function ensureShift() {
  if (!(await one('SELECT id FROM hr_leave_types LIMIT 1'))) for (const [n, c, d, p, doc] of [['Casual Leave', 'CL', 12, true, false], ['Sick Leave', 'SL', 10, true, true], ['Annual Leave', 'AL', 21, true, false], ['Earned Leave', 'EL', 15, true, false], ['Unpaid Leave', 'UL', 30, false, false], ['Maternity/Paternity Leave', 'MPL', 90, true, true]]) await ins('hr_leave_types', { name: n, code: c, days_per_year: d, paid: p, needs_doc: doc, hr_approval: false, status: 'Active' });
  if (!(await one('SELECT id FROM hr_shifts LIMIT 1'))) await ins('hr_shifts', { name: 'General Shift', start_time: '08:00', end_time: '17:00', grace_min: 10, break_min: 60 }); return one('SELECT * FROM hr_shifts ORDER BY id LIMIT 1'); }
async function shiftOf(id) { return (id ? await one('SELECT * FROM hr_shifts WHERE id=:i', { i: id }) : null) || ensureShift(); }
const mins = (t) => { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; };
function calc(shift, inT, outT, breakMin) {
  const o = { hours: 0, overtime: 0, late_min: 0, early_min: 0 }; if (inT) o.late_min = Math.max(0, mins(inT) - mins(shift.start_time) - num(shift.grace_min));
  if (inT && outT) { if (mins(outT) <= mins(inT)) throw err(422, 'Check-out must be after check-in.', { check_out: 'Invalid.' }); const br = breakMin == null || breakMin === '' ? num(shift.break_min) : num(breakMin); const work = Math.max(0, mins(outT) - mins(inT) - br); o.hours = Math.round(work / 6) / 10; const std = (mins(shift.end_time) - mins(shift.start_time) - num(shift.break_min)) / 60; o.overtime = Math.max(0, Math.round((o.hours - std) * 10) / 10); o.early_min = Math.max(0, mins(shift.end_time) - mins(outT)); }
  return o;
}
const autoStatus = (o, inT, outT, requested) => { if (requested) return requested; if (!inT) return 'Absent'; if (outT && o.hours < 4) return 'Half Day'; return o.late_min > 0 ? 'Late' : 'Present'; };
async function attList(qy, u) {
  const sc = await scope(u); const pg = page(qy); const r = {}; let w = ' WHERE 1=1' + sqlScope(sc, 'a.employee_id');
  if (qy.employee_id) { w += ' AND a.employee_id=:e'; r.e = qy.employee_id; } if (qy.date) { w += ' AND a.att_date=:d'; r.d = qy.date; } if (qy.from) { w += ' AND a.att_date>= :f'; r.f = qy.from; } if (qy.to) { w += ' AND a.att_date<= :t'; r.t = qy.to; }
  if (qy.status) { w += ' AND a.status=:st'; r.st = qy.status; } if (qy.department_id) { w += ' AND e.department_id=:dp'; r.dp = qy.department_id; } if (qy.branch) { w += ' AND e.branch=:br'; r.br = qy.branch; }
  if (qy.search) { w += ' AND (LOWER(e.name) LIKE :s OR LOWER(e.code) LIKE :s)'; r.s = `%${String(qy.search).toLowerCase()}%`; }
  const from = ' FROM hr_attendance a JOIN employees e ON e.id=a.employee_id LEFT JOIN departments d ON d.id=e.department_id';
  const total = num((await one(`SELECT COUNT(*) c${from}${w}`, r)).c);
  return paged(await q(`SELECT a.*, e.name AS employee, e.code AS employee_code, d.name AS department${from}${w} ORDER BY a.att_date DESC, a.id DESC LIMIT ${pg.per} OFFSET ${pg.off}`, r), total, pg);
}
async function attMark(b, u) {
  const empId = b.employee_id || ((await me(u)) || {}).id; if (!empId) throw err(422, 'Employee is required.', { employee_id: 'Required.' });
  const sc = await scope(u); need(u, isHr(u) || (roleOf(u) === 'manager' && inScope(sc, empId)), 'Only HR or the reporting manager can mark attendance.'); const e = {};
  if (!isDay(b.att_date)) e.att_date = 'Valid date required.'; else if (b.att_date > today()) e.att_date = 'Future dates are not allowed.'; if (b.check_in && !isTime(b.check_in)) e.check_in = 'Use HH:MM.'; if (b.check_out && !isTime(b.check_out)) e.check_out = 'Use HH:MM.';
  if (Object.keys(e).length) throw err(422, 'Please correct the highlighted fields.', e);
  const emp0 = await one('SELECT id, status, joined_on FROM employees WHERE id=:i AND deleted_at IS NULL', { i: empId }); if (!emp0) throw err(404, 'Employee not found.');
  if (!['Active', 'On Leave'].includes(emp0.status)) throw err(422, `Attendance cannot be recorded for a ${emp0.status} employee.`, { employee_id: 'Not active.' });
  if (emp0.joined_on && b.att_date < d10(emp0.joined_on)) throw err(422, 'Attendance date is before the employee\'s joining date.', { att_date: 'Before joining date.' });
  const reqSt = s(b.status, 20); if (reqSt && reqSt !== 'Auto' && !['Present', 'Absent', 'Half Day', 'Late', 'On Leave', 'Weekly Off', 'Holiday', 'Work From Home'].includes(reqSt)) throw err(422, 'Invalid attendance status.', { status: 'Invalid.' });
  if (await one('SELECT id FROM hr_attendance WHERE employee_id=:e AND att_date=:d', { e: empId, d: b.att_date })) throw err(409, 'Attendance already exists for this employee and date. Submit a correction instead.');
  const shift = await shiftOf(b.shift_id); const c = calc(shift, b.check_in, b.check_out, b.break_min); const status = autoStatus(c, b.check_in, b.check_out, reqSt === 'Auto' ? '' : reqSt);
  const id = await ins('hr_attendance', { employee_id: empId, att_date: b.att_date, shift_id: shift.id, check_in: s(b.check_in), check_out: s(b.check_out), hours: c.hours, overtime: c.overtime, status, late_min: c.late_min, early_min: c.early_min, break_min: b.break_min == null || b.break_min === '' ? shift.break_min : num(b.break_min), source: s(b.source, 20) || 'Manual', remarks: s(b.remarks) });
  return { id, status, hours: c.hours, overtime: c.overtime, late_min: c.late_min };
}
async function checkIn(b, u) {
  const emp = await me(u); if (!emp) throw err(403, 'No employee record is linked to your login.'); const d = today(); if (await one('SELECT id FROM hr_attendance WHERE employee_id=:e AND att_date=:d', { e: emp.id, d })) throw err(409, 'You have already checked in today.');
  const shift = await shiftOf(); const tm = now().toTimeString().slice(0, 5); const c = calc(shift, tm, null);
  return { id: await ins('hr_attendance', { employee_id: emp.id, att_date: d, shift_id: shift.id, check_in: tm, status: c.late_min > 0 ? 'Late' : 'Present', late_min: c.late_min, break_min: shift.break_min, source: 'Self Check-in' }), check_in: tm };
}
async function checkOut(b, u) {
  const emp = await me(u); if (!emp) throw err(403, 'No employee record is linked to your login.'); const a = await one('SELECT * FROM hr_attendance WHERE employee_id=:e AND att_date=:d', { e: emp.id, d: today() });
  if (!a || !a.check_in) throw err(409, 'Check in first.'); if (a.check_out) throw err(409, 'You have already checked out today.'); const tm = now().toTimeString().slice(0, 5); const shift = await shiftOf(a.shift_id); const c = calc(shift, a.check_in, tm, a.break_min);
  await upd('hr_attendance', a.id, { check_out: tm, hours: c.hours, overtime: c.overtime, early_min: c.early_min, status: c.hours < 4 ? 'Half Day' : a.status }); return { id: a.id, check_out: tm, hours: c.hours, overtime: c.overtime };
}
async function corrRequest(id, b, u) {
  const a = await one('SELECT * FROM hr_attendance WHERE id=:i', { i: id }); if (!a) throw err(404, 'Attendance record not found.'); const sc = await scope(u); need(u, inScope(sc, a.employee_id), 'Not permitted.');
  if (!s(b.reason)) throw err(422, 'A reason is required.', { reason: 'Required.' }); if (b.new_in && !isTime(b.new_in)) throw err(422, 'Invalid check-in time.', { new_in: 'Use HH:MM.' }); if (b.new_out && !isTime(b.new_out)) throw err(422, 'Invalid check-out time.', { new_out: 'Use HH:MM.' });
  if (await one("SELECT id FROM hr_att_corrections WHERE attendance_id=:i AND status='Pending'", { i: id })) throw err(409, 'A correction is already pending for this record.');
  const cid = await ins('hr_att_corrections', { attendance_id: id, employee_id: a.employee_id, new_in: s(b.new_in), new_out: s(b.new_out), new_status: s(b.new_status, 20), reason: s(b.reason), requested_by: who(u) }); await approval('attendance_correction', cid, 1, 'Requested', who(u), b.reason);
  const hr = await q("SELECT e.id FROM employees e JOIN users x ON x.id=e.user_id WHERE x.role IN ('hr_manager','hr_executive','super_admin') LIMIT 5"); for (const h of hr) await notify(h.id, 'correction_requested', 'Attendance correction requested', `Record #${id}`, '/admin/hr/attendance-leave'); return { id: cid };
}
async function corrDecide(cid, approve, b, u) {
  need(u, isHr(u), 'Only HR can decide attendance corrections.'); const c = await one('SELECT * FROM hr_att_corrections WHERE id=:i', { i: cid }); if (!c) throw err(404, 'Correction not found.'); if (c.status !== 'Pending') throw err(409, 'Already decided.');
  return tx(async (t) => {
    if (approve) {
      const a = await one('SELECT * FROM hr_attendance WHERE id=:i', { i: c.attendance_id }, t); const inT = c.new_in || a.check_in; const outT = c.new_out || a.check_out; const shift = await shiftOf(a.shift_id); const k = calc(shift, inT, outT, a.break_min);
      const status = c.new_status || autoStatus(k, inT, outT); await upd('hr_attendance', a.id, { check_in: inT, check_out: outT, hours: k.hours, overtime: k.overtime, late_min: k.late_min, early_min: k.early_min, status, remarks: `Corrected: ${c.reason}`.slice(0, 255) }, t);
      await log(a.employee_id, 'attendance_correction', `${a.check_in || '-'}>${a.check_out || '-'} ${a.status}`, `${inT || '-'}>${outT || '-'} ${status}`, c.reason, who(u), t);
    }
    await upd('hr_att_corrections', cid, { status: approve ? 'Approved' : 'Rejected', decided_by: who(u), remarks: s(b.remarks) }, t); await approval('attendance_correction', cid, 1, approve ? 'Approved' : 'Rejected', who(u), b.remarks, t);
    await notify(c.employee_id, approve ? 'correction_approved' : 'correction_rejected', `Attendance correction ${approve ? 'approved' : 'rejected'}`, s(b.remarks) || '', null, t); return { id: cid, status: approve ? 'Approved' : 'Rejected' };
  });
}
const corrList = async (qy, u) => { const sc = await scope(u); return q(`SELECT c.*, e.name AS employee, a.att_date FROM hr_att_corrections c JOIN employees e ON e.id=c.employee_id JOIN hr_attendance a ON a.id=c.attendance_id WHERE 1=1${sqlScope(sc, 'c.employee_id')}${qy.status ? ' AND c.status=:s' : ''} ORDER BY c.id DESC LIMIT 100`, { s: qy.status }); };
async function attCalendar(empId, month, u) { const sc = await scope(u); need(u, inScope(sc, empId), 'Not permitted.'); const m = /^\d{4}-\d{2}$/.test(month || '') ? month : today().slice(0, 7); return { month: m, days: await q('SELECT att_date,status,check_in,check_out,hours FROM hr_attendance WHERE employee_id=:e AND att_date>= :a AND att_date<= :b ORDER BY att_date', { e: empId, a: `${m}-01`, b: `${m}-31` }) }; }
async function attCsv(qy, u) { const d = await attList({ ...qy, per_page: 100 }, u); return csv(['Date', 'Employee', 'Dept', 'In', 'Out', 'Hours', 'Overtime', 'Status', 'Late min', 'Source'], d.rows.map((a) => [d10(a.att_date), a.employee, a.department, a.check_in, a.check_out, a.hours, a.overtime, a.status, a.late_min, a.source])); }
async function attSummary(qy, u) { const sc = await scope(u); const g = qy.group === 'branch' ? 'e.branch' : 'd.name'; return q(`SELECT COALESCE(${g},'-') AS grp, COUNT(*) AS records, SUM(CASE WHEN a.status IN ('Present','Late','Work From Home') THEN 1 ELSE 0 END) AS present, SUM(CASE WHEN a.status='Absent' THEN 1 ELSE 0 END) AS absent, SUM(CASE WHEN a.status='Late' THEN 1 ELSE 0 END) AS late, SUM(a.hours) AS hours FROM hr_attendance a JOIN employees e ON e.id=a.employee_id LEFT JOIN departments d ON d.id=e.department_id WHERE a.att_date>= :f AND a.att_date<= :t${sqlScope(sc, 'a.employee_id')} GROUP BY ${g}`, { f: qy.from || `${today().slice(0, 8)}01`, t: qy.to || today() }); }

// ---------- leave ----------
const leaveTypes = () => q('SELECT * FROM hr_leave_types ORDER BY name');
async function leaveTypeSave(b, u, id) {
  need(u, isHr(u), 'Only HR can configure leave policies.'); if (!s(b.name) || !s(b.code)) throw err(422, 'Name and code are required.', { name: 'Required.' }); if (num(b.days_per_year, -1) < 0) throw err(422, 'Days per year must be 0 or more.', { days_per_year: 'Invalid.' });
  const row = { name: s(b.name, 60), code: s(b.code, 10).toUpperCase(), days_per_year: num(b.days_per_year), paid: flag(b.paid, true), needs_doc: flag(b.needs_doc, false), hr_approval: flag(b.hr_approval, false), status: b.status === 'Inactive' ? 'Inactive' : 'Active' };
  if (await one('SELECT id FROM hr_leave_types WHERE (code=:c OR LOWER(name)=LOWER(:n)) AND id<> :i', { c: row.code, n: row.name, i: id || 0 })) throw err(409, 'Leave type name or code already exists.');
  if (id) { await upd('hr_leave_types', id, row); return { id }; } return { id: await ins('hr_leave_types', row) };
}
const holidays = () => q('SELECT * FROM hr_holidays ORDER BY hol_date');
async function holidaySave(b, u) { need(u, isHr(u), 'Only HR can manage holidays.'); if (!s(b.name) || !isDay(b.hol_date)) throw err(422, 'Holiday name and a valid date are required.'); if (await one('SELECT id FROM hr_holidays WHERE hol_date=:d', { d: b.hol_date })) throw err(409, 'A holiday already exists on this date.'); return { id: await ins('hr_holidays', { name: s(b.name, 120), hol_date: b.hol_date }) }; }
/** working days between two dates excluding Sat/Sun and configured holidays */
async function workDays(a, z) { const hol = new Set((await q('SELECT hol_date FROM hr_holidays WHERE hol_date>= :a AND hol_date<= :z', { a, z })).map((h) => d10(h.hol_date))); let n = 0; for (let d = new Date(`${a}T00:00:00Z`); d <= new Date(`${z}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) { const wd = d.getUTCDay(); if (wd !== 0 && wd !== 6 && !hol.has(d.toISOString().slice(0, 10))) n++; } return n; }
async function balance(empId, year, t) {
  const y = year || new Date().getFullYear(); const types = await q("SELECT * FROM hr_leave_types WHERE status='Active'", {}, t); const out = [];
  for (const lt of types) { let b = await one('SELECT * FROM hr_leave_balances WHERE employee_id=:e AND leave_type_id=:l AND year=:y', { e: empId, l: lt.id, y }, t); if (!b) { await ins('hr_leave_balances', { employee_id: empId, leave_type_id: lt.id, year: y, entitled: lt.days_per_year, used: 0 }, t); b = { entitled: lt.days_per_year, used: 0 }; } out.push({ leave_type_id: Number(lt.id), leave_type: lt.name, entitled: num(b.entitled), used: num(b.used), available: num(b.entitled) - num(b.used) }); }
  return out;
}
async function balanceFor(empId, u, year) { const sc = await scope(u); need(u, inScope(sc, empId), 'Not permitted.'); return balance(empId, /^\d{4}$/.test(String(year || '')) ? Number(year) : undefined); }
async function leaveList(qy, u) {
  const sc = await scope(u); const pg = page(qy); const r = {}; let w = ' WHERE 1=1' + sqlScope(sc, 'l.employee_id'); if (qy.status) { w += ' AND l.status=:st'; r.st = qy.status; } if (qy.employee_id) { w += ' AND l.employee_id=:e'; r.e = qy.employee_id; } if (qy.leave_type_id) { w += ' AND l.leave_type_id=:lt'; r.lt = qy.leave_type_id; }
  if (qy.pending) w += " AND l.status IN ('Pending','Manager Approved','Info Requested')"; if (qy.department_id) { w += ' AND e.department_id=:dp'; r.dp = qy.department_id; } if (qy.from) { w += ' AND l.end_date>= :f'; r.f = qy.from; } if (qy.to) { w += ' AND l.start_date<= :t'; r.t = qy.to; } if (qy.search) { w += ' AND LOWER(e.name) LIKE :s'; r.s = `%${String(qy.search).toLowerCase()}%`; }
  const from = ' FROM hr_leaves l JOIN employees e ON e.id=l.employee_id JOIN hr_leave_types t ON t.id=l.leave_type_id LEFT JOIN departments d ON d.id=e.department_id';
  const total = num((await one(`SELECT COUNT(*) c${from}${w}`, r)).c); return paged(await q(`SELECT l.*, e.name AS employee, e.code AS employee_code, d.name AS department, t.name AS leave_type${from}${w} ORDER BY l.id DESC LIMIT ${pg.per} OFFSET ${pg.off}`, r), total, pg);
}
async function leaveApply(b, u, files) {
  const emp = (isHr(u) && b.employee_id) ? await one('SELECT * FROM employees WHERE id=:i AND deleted_at IS NULL', { i: b.employee_id }) : await me(u); if (!emp) throw err(403, 'No employee record is linked to your login.');
  const e = {}; if (!b.leave_type_id) e.leave_type_id = 'Required.'; if (!isDay(b.start_date)) e.start_date = 'Valid date required.'; if (!isDay(b.end_date)) e.end_date = 'Valid date required.'; if (!s(b.reason)) e.reason = 'Required.'; if (!e.start_date && !e.end_date && b.end_date < b.start_date) e.end_date = 'End date is before start date.';
  if (Object.keys(e).length) throw err(422, 'Please correct the highlighted fields.', e);
  if (!['Active', 'On Leave'].includes(emp.status)) throw err(422, `A leave request cannot be raised for a ${emp.status} employee.`, { employee_id: 'Not active.' });
  if (emp.joined_on && b.start_date < d10(emp.joined_on)) throw err(422, 'Leave cannot start before the employee\'s joining date.', { start_date: 'Before joining date.' });
  const lt = await one("SELECT * FROM hr_leave_types WHERE id=:i AND status='Active'", { i: b.leave_type_id }); if (!lt) throw err(422, 'Leave type is invalid.', { leave_type_id: 'Invalid.' });
  if (lt.needs_doc && !(files || []).length) throw err(422, `${lt.name} requires a supporting document.`, { file: 'Required.' });
  if (await one("SELECT id FROM hr_leaves WHERE employee_id=:e AND status IN ('Pending','Manager Approved','Approved','Info Requested') AND start_date<= :z AND end_date>= :a", { e: emp.id, a: b.start_date, z: b.end_date })) throw err(409, 'These dates overlap an existing leave request.', { start_date: 'Overlap.' });
  const days = await workDays(b.start_date, b.end_date); if (days <= 0) throw err(422, 'The selected range contains no working days.', { start_date: 'No working days.' });
  const y = Number(b.start_date.slice(0, 4)); const bal = (await balance(emp.id, y)).find((x) => x.leave_type_id === Number(lt.id)); const pending = num((await one("SELECT COALESCE(SUM(days),0) d FROM hr_leaves WHERE employee_id=:e AND leave_type_id=:l AND status IN ('Pending','Manager Approved','Info Requested') AND start_date>= :y", { e: emp.id, l: lt.id, y: `${y}-01-01` })).d);
  if (lt.paid && days > bal.available - pending) throw err(422, `Insufficient ${lt.name} balance: ${bal.available - pending} day(s) available, ${days} requested.`, { leave_type_id: 'Insufficient balance.' });
  return tx(async (t) => {
    const doc = (files || []).length ? (await saveFile(files[0], `leave/${emp.id}`)).rel : null;
    const id = await ins('hr_leaves', { employee_id: emp.id, leave_type_id: lt.id, start_date: b.start_date, end_date: b.end_date, days, reason: s(b.reason, 500), contact: s(b.contact, 120), doc_path: doc, approver_id: emp.manager_id || null, status: 'Pending' }, t);
    await approval('leave', id, 1, 'Applied', who(u), b.reason, t); await notify(emp.manager_id, 'leave_applied', 'Leave request', `${emp.name} applied for ${days} day(s) of ${lt.name}`, '/admin/hr/attendance-leave', t); return { id, days };
  });
}
async function leaveGet(id, u) { const l = await one('SELECT l.*, e.name AS employee, t.name AS leave_type FROM hr_leaves l JOIN employees e ON e.id=l.employee_id JOIN hr_leave_types t ON t.id=l.leave_type_id WHERE l.id=:i', { i: id }); if (!l) throw err(404, 'Leave not found.'); const sc = await scope(u); need(u, inScope(sc, l.employee_id), 'Not permitted.'); l.history = await q("SELECT * FROM hr_approvals WHERE entity='leave' AND entity_id=:i ORDER BY id", { i: id }); return l; }
async function leaveEdit(id, b, u) {
  const l = await leaveGet(id, u); const emp = await me(u); need(u, isHr(u) || (emp && Number(emp.id) === Number(l.employee_id)), 'Not permitted.'); if (l.status !== 'Pending') throw err(409, 'Only pending applications can be edited.');
  const a = b.start_date || d10(l.start_date); const z = b.end_date || d10(l.end_date); if (!isDay(a) || !isDay(z) || z < a) throw err(422, 'Invalid date range.', { end_date: 'Invalid.' });
  if (await one("SELECT id FROM hr_leaves WHERE employee_id=:e AND id<> :i AND status IN ('Pending','Manager Approved','Approved','Info Requested') AND start_date<= :z AND end_date>= :a", { e: l.employee_id, i: id, a, z })) throw err(409, 'These dates overlap an existing leave request.');
  const days = await workDays(a, z); if (days <= 0) throw err(422, 'No working days in range.'); await upd('hr_leaves', id, { start_date: a, end_date: z, days, reason: s(b.reason, 500) || l.reason, contact: b.contact !== undefined ? s(b.contact, 120) : l.contact }); await approval('leave', id, 1, 'Edited', who(u)); return { id, days };
}
async function leaveDecide(id, action, b, u) {
  const l = await leaveGet(id, u); const emp = await me(u); const own = emp && Number(emp.id) === Number(l.employee_id); const lt = await one('SELECT * FROM hr_leave_types WHERE id=:i', { i: l.leave_type_id });
  if (action === 'cancel') { need(u, isHr(u) || own, 'Not permitted.'); if (!['Pending', 'Manager Approved', 'Approved', 'Info Requested'].includes(l.status)) throw err(409, 'This request cannot be cancelled.'); }
  else { if (own) throw err(403, 'You cannot approve or reject your own leave.'); need(u, isHr(u) || (roleOf(u) === 'manager' && emp && (await teamIds(emp)).includes(Number(l.employee_id))), 'Only the reporting manager or HR can decide leave.'); if (!['Pending', 'Info Requested', 'Manager Approved'].includes(l.status)) throw err(409, `Leave is already ${l.status}.`); }
  if ((action === 'reject' || action === 'info') && !s(b.remarks)) throw err(422, 'Remarks are required.', { remarks: 'Required.' });
  return tx(async (t) => {
    let status; if (action === 'approve') status = (flag(lt.hr_approval, false) && !isHr(u)) ? 'Manager Approved' : 'Approved'; else status = { reject: 'Rejected', cancel: 'Cancelled', info: 'Info Requested' }[action];
    const wasApproved = l.status === 'Approved'; const y = Number(d10(l.start_date).slice(0, 4));
    if (status === 'Approved') {
      await balance(l.employee_id, y, t); const bal = await one('SELECT * FROM hr_leave_balances WHERE employee_id=:e AND leave_type_id=:l AND year=:y', { e: l.employee_id, l: l.leave_type_id, y }, t);
      if (flag(lt.paid, true) && num(bal.entitled) - num(bal.used) < num(l.days)) throw err(422, 'Insufficient leave balance at approval time.');
      await upd('hr_leave_balances', bal.id, { used: num(bal.used) + num(l.days) }, t);
      for (let d = new Date(`${d10(l.start_date)}T00:00:00Z`); d <= new Date(`${d10(l.end_date)}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
        const day = d.toISOString().slice(0, 10); const wd = d.getUTCDay(); if (wd === 0 || wd === 6) continue; if (await one('SELECT 1 AS x FROM hr_holidays WHERE hol_date=:d', { d: day }, t)) continue;
        const ex = await one('SELECT id FROM hr_attendance WHERE employee_id=:e AND att_date=:d', { e: l.employee_id, d: day }, t);
        if (ex) await upd('hr_attendance', ex.id, { status: 'On Leave', remarks: `Leave #${id}` }, t); else await ins('hr_attendance', { employee_id: l.employee_id, att_date: day, status: 'On Leave', source: 'Leave', remarks: `Leave #${id}` }, t);
      }
    }
    if (status === 'Cancelled' && wasApproved) { { const cb = await one('SELECT id,used FROM hr_leave_balances WHERE employee_id=:e AND leave_type_id=:l AND year=:y', { e: l.employee_id, l: l.leave_type_id, y }, t); if (cb) await upd('hr_leave_balances', cb.id, { used: Math.max(0, num(cb.used) - num(l.days)) }, t); } await run("DELETE FROM hr_attendance WHERE employee_id=:e AND source='Leave' AND remarks=:r", { e: l.employee_id, r: `Leave #${id}` }, t); }
    await upd('hr_leaves', id, { status, remarks: s(b.remarks) }, t); await approval('leave', id, status === 'Manager Approved' ? 1 : 2, { approve: status === 'Approved' ? 'Approved' : 'Manager Approved', reject: 'Rejected', cancel: 'Cancelled', info: 'Info Requested' }[action], who(u), b.remarks, t);
    await notify(l.employee_id, `leave_${status.toLowerCase().replace(/ /g, '_')}`, `Leave ${status}`, s(b.remarks) || `${l.leave_type} ${d10(l.start_date)}`, '/admin/hr/attendance-leave', t); return { id, status };
  });
}
async function leaveCsv(qy, u) { const d = await leaveList({ ...qy, per_page: 100 }, u); return csv(['ID', 'Employee', 'Type', 'Start', 'End', 'Days', 'Status', 'Reason'], d.rows.map((l) => [l.id, l.employee, l.leave_type, d10(l.start_date), d10(l.end_date), l.days, l.status, l.reason])); }

// ---------- tasks ----------
const TASK_FLOW = { Draft: ['Assigned', 'Cancelled'], 'Pending Assignment': ['Assigned', 'Cancelled'], Assigned: ['Accepted', 'Cancelled'], Accepted: ['In Progress', 'Cancelled'], 'In Progress': ['Pending Review', 'Completed', 'Cancelled'], 'Pending Review': ['Approved', 'Rejected', 'In Progress'], Rejected: ['In Progress', 'Cancelled'], Approved: ['Completed'], Completed: [], Cancelled: [] };
const tlog = (id, kind, body, from, to, u, file, t) => ins('hr_task_log', { task_id: id, kind, body: s(body, 2000), from_status: from || null, to_status: to || null, actor: who(u), file_path: file || null }, t);
async function taskList(qy, u) {
  const sc = await scope(u); const pg = page(qy); const r = {}; let w = ' WHERE 1=1'; if (sc !== null) w += sc.length ? ` AND (k.assignee_id IN (${sc.join(',')}) OR k.manager_id IN (${sc.join(',')}))` : ' AND 1=0';
  if (qy.mine) { const e = await me(u); w += ' AND k.assignee_id=:me'; r.me = e ? e.id : 0; } if (qy.status && qy.status !== 'Overdue') { w += ' AND k.status=:st'; r.st = qy.status; }
  if (qy.status === 'Overdue' || qy.overdue) { w += " AND k.due_date< :td AND k.status NOT IN ('Completed','Cancelled','Approved')"; r.td = today(); } if (qy.pending_review) w += " AND k.status='Pending Review'";
  for (const [a, c] of [['priority', 'k.priority'], ['category', 'k.category'], ['assignee_id', 'k.assignee_id'], ['department_id', 'k.department_id']]) if (qy[a]) { w += ` AND ${c}=:${a}`; r[a] = qy[a]; } if (qy.search) { w += ' AND LOWER(k.title) LIKE :s'; r.s = `%${String(qy.search).toLowerCase()}%`; }
  const from = ' FROM hr_tasks k LEFT JOIN employees e ON e.id=k.assignee_id LEFT JOIN departments d ON d.id=k.department_id'; const total = num((await one(`SELECT COUNT(*) c${from}${w}`, r)).c);
  const rows = (await q(`SELECT k.*, e.name AS assignee, d.name AS department${from}${w} ORDER BY k.id DESC LIMIT ${pg.per} OFFSET ${pg.off}`, r)).map((k) => ({ ...k, overdue: !!(k.due_date && d10(k.due_date) < today() && !['Completed', 'Cancelled', 'Approved'].includes(k.status)) })); return paged(rows, total, pg);
}
async function taskCreate(b, u) {
  need(u, roleOf(u) !== 'employee', 'Only managers and HR can create tasks.'); const e = {}; if (!s(b.title)) e.title = 'Required.'; if (!b.category) e.category = 'Required.'; if (!isDay(b.due_date)) e.due_date = 'Valid due date required.'; else if (b.due_date < today()) e.due_date = 'Due date cannot be in the past.'; if (b.start_date && (!isDay(b.start_date) || b.start_date > b.due_date)) e.start_date = 'Start must be on/before due date.';
  if (s(b.priority) && !['Low', 'Medium', 'High', 'Critical'].includes(b.priority)) e.priority = 'Invalid value.';
  if (Object.keys(e).length) throw err(422, 'Please correct the highlighted fields.', e);
  let mgr = null; let dept = b.department_id || null; if (b.assignee_id) { const a = await one('SELECT id,manager_id,department_id,status FROM employees WHERE id=:i AND deleted_at IS NULL', { i: b.assignee_id }); if (!a) throw err(422, 'Assignee is not a valid employee.', { assignee_id: 'Invalid.' }); if (!['Active', 'On Leave'].includes(a.status)) throw err(422, `Tasks cannot be assigned to a ${a.status} employee.`, { assignee_id: 'Not active.' }); const sc = await scope(u); if (!inScope(sc, a.id)) throw err(403, 'You can only assign tasks within your team.'); mgr = a.manager_id; dept = dept || a.department_id; }
  const myEmp = await me(u);
  return tx(async (t) => {
    const status = b.assignee_id ? 'Assigned' : (b.status === 'Draft' ? 'Draft' : 'Pending Assignment');
    const id = await ins('hr_tasks', { title: s(b.title, 200), description: s(b.description, 4000), department_id: dept, assignee_id: b.assignee_id || null, assigned_by: who(u), manager_id: b.manager_id || (myEmp && myEmp.id) || mgr, category: s(b.category, 40), priority: ['Low', 'Medium', 'High', 'Critical'].includes(b.priority) ? b.priority : 'Medium', start_date: b.start_date || null, due_date: b.due_date, expected_date: isDay(b.expected_date) ? b.expected_date : null, instructions: s(b.instructions, 4000), needs_approval: flag(b.needs_approval, true), status }, t);
    await tlog(id, 'status', 'Task created', null, status, u, null, t); if (b.assignee_id) await notify(b.assignee_id, 'task_assigned', 'New task assigned', s(b.title, 120), `/admin/hr/internal-tasks?id=${id}`, t); return { id, status };
  });
}
async function taskGet(id, u) { const k = await one('SELECT k.*, e.name AS assignee, d.name AS department FROM hr_tasks k LEFT JOIN employees e ON e.id=k.assignee_id LEFT JOIN departments d ON d.id=k.department_id WHERE k.id=:i', { i: id }); if (!k) throw err(404, 'Task not found.'); const sc = await scope(u); need(u, sc === null || inScope(sc, k.assignee_id) || inScope(sc, k.manager_id), 'Not permitted.'); k.log = await q('SELECT * FROM hr_task_log WHERE task_id=:i ORDER BY id DESC', { i: id }); return k; }
async function taskEdit(id, b, u) { const k = await taskGet(id, u); need(u, roleOf(u) !== 'employee', 'Not permitted.'); if (['Completed', 'Cancelled'].includes(k.status)) throw err(409, `A ${k.status} task cannot be edited.`); if (b.due_date && !isDay(b.due_date)) throw err(422, 'Invalid due date.', { due_date: 'Invalid.' }); const row = {}; for (const f of ['title', 'description', 'category', 'priority', 'due_date', 'start_date', 'expected_date', 'instructions']) if (b[f] !== undefined) row[f] = s(b[f], 4000); await upd('hr_tasks', id, row); await tlog(id, 'edit', 'Task details updated', null, null, u); return { id }; }
async function taskMove(id, to, u, body, extra, file) {
  const k = await taskGet(id, u); if (!(TASK_FLOW[k.status] || []).includes(to)) throw err(409, `Invalid transition: ${k.status} to ${to}.`);
  return tx(async (t) => { await upd('hr_tasks', id, { status: to, ...(extra || {}) }, t); await tlog(id, 'status', body, k.status, to, u, file, t); if (k.assignee_id && ['Approved', 'Rejected', 'Completed', 'Cancelled'].includes(to)) await notify(k.assignee_id, `task_${to.toLowerCase()}`, `Task ${to}`, k.title, `/admin/hr/internal-tasks?id=${id}`, t); if (to === 'Pending Review') await notify(k.manager_id, 'task_review', 'Task submitted for review', k.title, `/admin/hr/internal-tasks?id=${id}`, t); return { id, status: to }; });
}
async function taskAssign(id, b, u) {
  need(u, roleOf(u) !== 'employee', 'Not permitted.'); const k = await taskGet(id, u); const a = await one('SELECT id,status FROM employees WHERE id=:i AND deleted_at IS NULL', { i: b.assignee_id }); if (!a) throw err(422, 'Assignee is not a valid employee.', { assignee_id: 'Invalid.' });
  if (!['Active', 'On Leave'].includes(a.status)) throw err(422, `Tasks cannot be assigned to a ${a.status} employee.`, { assignee_id: 'Not active.' });
  const sc = await scope(u); if (!inScope(sc, a.id)) throw err(403, 'You can only assign within your team.'); if (['Completed', 'Cancelled', 'Approved', 'Pending Review'].includes(k.status)) throw err(409, `A ${k.status} task cannot be reassigned.`);
  await upd('hr_tasks', id, { assignee_id: a.id, status: 'Assigned', progress: 0 }); await tlog(id, 'assign', `Assigned to employee #${a.id}`, k.status, 'Assigned', u); await notify(a.id, 'task_assigned', 'New task assigned', k.title, `/admin/hr/internal-tasks?id=${id}`); return { id, status: 'Assigned' };
}
async function taskAct(id, act, b, u, files) {
  const k = await taskGet(id, u); const emp = await me(u); const mine = emp && Number(emp.id) === Number(k.assignee_id); const reviewer = isHr(u) || (roleOf(u) === 'manager' && !mine);
  if (act === 'accept') { need(u, mine, 'Only the assignee can accept.'); return taskMove(id, 'Accepted', u, 'Accepted'); }
  if (act === 'progress') { need(u, mine || isHr(u), 'Only the assignee can update progress.'); const p = num(b.progress, -1); if (p < 0 || p > 100) throw err(422, 'Progress must be 0-100.', { progress: 'Invalid.' }); if (k.status === 'Accepted') await taskMove(id, 'In Progress', u, 'Started'); else if (k.status !== 'In Progress') throw err(409, 'Task must be accepted first.'); await upd('hr_tasks', id, { progress: p }); await tlog(id, 'progress', `${p}% ${b.note || ''}`.trim(), null, null, u); return { id, progress: p }; }
  if (act === 'comment') { if (!s(b.body)) throw err(422, 'Comment text is required.', { body: 'Required.' }); const fp = (files || []).length ? (await saveFile(files[0], `task/${id}`)).rel : null; await tlog(id, 'comment', b.body, null, null, u, fp); return { id }; }
  if (act === 'submit') { need(u, mine, 'Only the assignee can submit.'); const fp = (files || []).length ? (await saveFile(files[0], `task/${id}`)).rel : null; if (!fp && !s(b.note)) throw err(422, 'Add a note or deliverable file.', { note: 'Required.' }); if (k.status === 'Accepted') await taskMove(id, 'In Progress', u, 'Started'); if (k.status === 'Rejected') await taskMove(id, 'In Progress', u, 'Reworking after rejection'); if (!flag(k.needs_approval, true)) return taskMove(id, 'Completed', u, b.note || 'Completed', { progress: 100 }, fp); return taskMove(id, 'Pending Review', u, b.note || 'Submitted for review', { progress: 100 }, fp); }
  if (act === 'approve') { need(u, reviewer, 'Only the manager/HR can approve.'); await taskMove(id, 'Approved', u, b.remarks || 'Approved'); return taskMove(id, 'Completed', u, 'Marked completed'); }
  if (act === 'reject' || act === 'changes') { need(u, reviewer, 'Only the manager/HR can review.'); if (!s(b.remarks)) throw err(422, 'Remarks are required.', { remarks: 'Required.' }); return taskMove(id, act === 'reject' ? 'Rejected' : 'In Progress', u, b.remarks); }
  if (act === 'cancel') { need(u, roleOf(u) !== 'employee', 'Not permitted.'); return taskMove(id, 'Cancelled', u, b.remarks || 'Cancelled'); }
  if (act === 'complete') { need(u, reviewer, 'Not permitted.'); return taskMove(id, 'Completed', u, 'Marked completed'); }
  throw err(404, 'Unknown action.');
}
async function taskFile(tid, lid, u) { await taskGet(tid, u); const l = await one('SELECT file_path FROM hr_task_log WHERE id=:i AND task_id=:t', { i: lid, t: tid }); if (!l || !l.file_path) throw err(404, 'File not found.'); const abs = path.join(ROOT(), l.file_path); if (!abs.startsWith(ROOT()) || !fs.existsSync(abs)) throw err(404, 'File missing.'); return { name: path.basename(abs), mime: EXTS[path.extname(abs).slice(1)] || 'application/octet-stream', body: fs.readFileSync(abs) }; }
async function taskCsv(qy, u) { const d = await taskList({ ...qy, per_page: 100 }, u); return csv(['ID', 'Title', 'Assignee', 'Category', 'Priority', 'Due', 'Status', 'Progress'], d.rows.map((k) => [k.id, k.title, k.assignee, k.category, k.priority, d10(k.due_date), k.status, k.progress])); }
async function dueSoonSweep() { const lim = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10); const rows = await q("SELECT id,assignee_id,title FROM hr_tasks WHERE due_date>= :t AND due_date<= :l AND assignee_id IS NOT NULL AND status NOT IN ('Completed','Cancelled','Approved','Pending Review') AND id NOT IN (SELECT task_id FROM hr_task_log WHERE kind='reminder')", { t: today(), l: lim }); for (const k of rows) { await tlog(k.id, 'reminder', 'Deadline approaching', null, null, null); await notify(k.assignee_id, 'task_deadline', 'Task deadline approaching', k.title, `/admin/hr/internal-tasks?id=${k.id}`); } return rows.length; }
async function overdueSweep() { await dueSoonSweep().catch(() => {}); const rows = await q("SELECT id,assignee_id,title FROM hr_tasks WHERE due_date< :t AND status NOT IN ('Completed','Cancelled','Approved') AND id NOT IN (SELECT task_id FROM hr_task_log WHERE kind='overdue')", { t: today() }); for (const k of rows) { await tlog(k.id, 'overdue', 'Task is overdue', null, null, null); await notify(k.assignee_id, 'task_overdue', 'Task overdue', k.title, `/admin/hr/internal-tasks?id=${k.id}`); } return rows.length; }

// ---------- performance ----------
const pct = (t) => (num(t.target_value) > 0 ? Math.min(999, Math.round((num(t.actual_value) / num(t.target_value)) * 1000) / 10) : 0);
async function targetList(qy, u) {
  const sc = await scope(u); const r = {}; let w = ' WHERE 1=1' + sqlScope(sc, 't.employee_id'); for (const [a, c] of [['employee_id', 't.employee_id'], ['period', 't.period'], ['status', 't.status'], ['category', 't.category']]) if (qy[a]) { w += ` AND ${c}=:${a}`; r[a] = qy[a]; } if (qy.department_id) { w += ' AND e.department_id=:dp'; r.dp = qy.department_id; }
  return (await q(`SELECT t.*, e.name AS employee, d.name AS department, g.name AS designation FROM hr_targets t JOIN employees e ON e.id=t.employee_id LEFT JOIN departments d ON d.id=e.department_id LEFT JOIN hr_designations g ON g.id=e.designation_id${w} ORDER BY t.id DESC LIMIT 200`, r)).map((t) => ({ ...t, completion: pct(t) }));
}
async function targetSave(b, u, id) {
  need(u, roleOf(u) !== 'employee', 'Only managers and HR can define targets.'); const e = {}; if (!b.employee_id) e.employee_id = 'Required.'; if (!s(b.period)) e.period = 'Required.'; if (!s(b.description)) e.description = 'Required.'; if (!(num(b.target_value) > 0)) e.target_value = 'Must be greater than 0.'; if (num(b.weight, 1) <= 0) e.weight = 'Must be greater than 0.'; if (b.due_date && !isDay(b.due_date)) e.due_date = 'Invalid date.'; else if (b.due_date && !id && b.due_date < today()) e.due_date = 'Due date cannot be in the past.';
  if (s(b.period) && !/^\d{4}(-(0[1-9]|1[0-2]|Q[1-4]|H[12]))?$/i.test(s(b.period))) e.period = 'Use 2026, 2026-12, 2026-Q4 or 2026-H2.';
  if (s(b.category) && !['Sales', 'Operations', 'Quality', 'Delivery', 'Finance', 'Customer', 'Other'].includes(b.category)) e.category = 'Invalid value.';
  if (s(b.measure) && !['Number', 'Percentage', 'Amount (XAF)', 'Count'].includes(b.measure)) e.measure = 'Invalid value.';
  if (num(b.weight, 1) > 100) e.weight = 'Must be 100 or less.'; if (b.measure === 'Percentage' && num(b.target_value) > 100) e.target_value = 'A percentage target cannot exceed 100.';
  if (Object.keys(e).length) throw err(422, 'Please correct the highlighted fields.', e);
  const sc = await scope(u); if (!inScope(sc, b.employee_id)) throw err(403, 'You can only set targets within your team.'); const te = await one('SELECT id, status FROM employees WHERE id=:i AND deleted_at IS NULL', { i: b.employee_id }); if (!te) throw err(422, 'Employee not found.', { employee_id: 'Invalid.' });
  if (!['Active', 'On Leave'].includes(te.status)) throw err(422, `Targets cannot be set for a ${te.status} employee.`, { employee_id: 'Not active.' });
  const row = { employee_id: b.employee_id, period: s(b.period, 20), category: s(b.category, 40) || 'Other', description: s(b.description), measure: s(b.measure, 30) || 'Number', target_value: num(b.target_value), weight: num(b.weight, 1), due_date: b.due_date || null };
  if (id) { await upd('hr_targets', id, row); return { id }; } const nid = await ins('hr_targets', { ...row, assigned_by: who(u) }); await notify(b.employee_id, 'target_assigned', 'New performance target', row.description.slice(0, 120), '/admin/hr/employee-performance'); return { id: nid };
}
async function targetProgress(id, b, u) {
  const t = await one('SELECT * FROM hr_targets WHERE id=:i', { i: id }); if (!t) throw err(404, 'Target not found.'); const emp = await me(u); const sc = await scope(u); need(u, (emp && Number(emp.id) === Number(t.employee_id)) || (roleOf(u) !== 'employee' && inScope(sc, t.employee_id)), 'Not permitted.');
  const a = num(b.actual_value, -1); if (a < 0) throw err(422, 'Actual value must be 0 or more.', { actual_value: 'Invalid.' }); const c = pct({ ...t, actual_value: a }); await upd('hr_targets', id, { actual_value: a, status: c >= 100 ? 'Achieved' : 'In Progress' }); return { id, completion: c };
}
async function weighted(empId, period) { const ts = await q('SELECT * FROM hr_targets WHERE employee_id=:e AND period=:p', { e: empId, p: period }); const w = ts.reduce((a, t) => a + num(t.weight), 0); if (!w) return null; return Math.round(ts.reduce((a, t) => a + Math.min(100, pct(t)) * num(t.weight), 0) / w * 10) / 10; }
async function reviewList(qy, u) {
  const sc = await scope(u); const r = {}; let w = ' WHERE 1=1' + sqlScope(sc, 'v.employee_id'); for (const [a, c] of [['employee_id', 'v.employee_id'], ['period', 'v.period'], ['status', 'v.status']]) if (qy[a]) { w += ` AND ${c}=:${a}`; r[a] = qy[a]; } if (qy.department_id) { w += ' AND e.department_id=:dp'; r.dp = qy.department_id; }
  return q(`SELECT v.*, e.name AS employee, d.name AS department FROM hr_reviews v JOIN employees e ON e.id=v.employee_id LEFT JOIN departments d ON d.id=e.department_id${w} ORDER BY v.id DESC LIMIT 200`, r);
}
async function reviewSave(b, u, id) {
  const cur = id ? await one('SELECT * FROM hr_reviews WHERE id=:i', { i: id }) : null; if (id && !cur) throw err(404, 'Review not found.'); const emp = await me(u); const empId = id ? cur.employee_id : b.employee_id; const sc = await scope(u);
  if (cur && cur.status === 'Approved') throw err(409, 'A finalised review cannot be modified.');
  const isEmp = emp && Number(emp.id) === Number(empId) && roleOf(u) === 'employee'; if (!isEmp) need(u, roleOf(u) !== 'employee' && inScope(sc, empId), 'Only the manager/HR can evaluate.');
  if (isEmp) { if (!cur) throw err(403, 'Employees cannot initiate reviews.'); await upd('hr_reviews', id, { employee_feedback: s(b.employee_feedback, 3000) }); return { id }; }
  const e = {}; if (!empId) e.employee_id = 'Required.'; if (!s(b.period)) e.period = 'Required.'; else if (!/^\d{4}(-(0[1-9]|1[0-2]|Q[1-4]|H[12]))?$/i.test(s(b.period))) e.period = 'Use 2026, 2026-12, 2026-Q4 or 2026-H2.'; for (const k of ['quality', 'productivity', 'teamwork', 'communication', 'attendance_score']) if (b[k] != null && b[k] !== '' && !(num(b[k], 0) >= 1 && num(b[k], 0) <= 5)) e[k] = 'Rating must be 1-5.'; if (Object.keys(e).length) throw err(422, 'Please correct the highlighted fields.', e);
  if (!id && await one('SELECT id FROM hr_reviews WHERE employee_id=:e AND period=:p', { e: empId, p: b.period })) throw err(409, 'A review already exists for this employee and period.');
  const period = s(b.period, 20) || cur.period; const sc5 = ['quality', 'productivity', 'teamwork', 'communication', 'attendance_score'].map((k) => (b[k] != null && b[k] !== '' ? num(b[k]) : null)).filter((x) => x != null); const ach = await weighted(empId, period);
  const parts = [...sc5]; if (ach != null) parts.push(Math.round(ach / 20 * 10) / 10); const overall = parts.length ? Math.round(parts.reduce((a, x) => a + x, 0) / parts.length * 100) / 100 : null;
  const row = { employee_id: empId, reviewer: who(u), period, goals: s(b.goals, 3000), quality: b.quality || null, productivity: b.productivity || null, teamwork: b.teamwork || null, communication: b.communication || null, attendance_score: b.attendance_score || null, target_score: ach, overall, manager_feedback: s(b.manager_feedback, 3000), improvement_plan: s(b.improvement_plan, 3000), review_date: isDay(b.review_date) ? b.review_date : today(), next_review: isDay(b.next_review) ? b.next_review : null };
  if (id) { await upd('hr_reviews', id, row); return { id, overall }; } const nid = await ins('hr_reviews', { ...row, status: 'Draft' }); await notify(empId, 'review_initiated', 'Performance review initiated', `Period ${row.period}`, '/admin/hr/employee-performance'); return { id: nid, overall };
}
async function reviewAct(id, act, b, u) {
  const v = await one('SELECT * FROM hr_reviews WHERE id=:i', { i: id }); if (!v) throw err(404, 'Review not found.'); const emp = await me(u); const sc = await scope(u);
  if (act === 'submit') { need(u, roleOf(u) !== 'employee' && inScope(sc, v.employee_id), 'Not permitted.'); if (!['Draft', 'Rejected'].includes(v.status)) throw err(409, `Review is ${v.status}.`); if (v.overall == null) throw err(422, 'Add ratings before submitting.'); await upd('hr_reviews', id, { status: 'Submitted' }); await approval('review', id, 1, 'Submitted', who(u)); await notify(v.employee_id, 'feedback_required', 'Performance feedback required', `Period ${v.period}`, '/admin/hr/employee-performance'); return { id, status: 'Submitted' }; }
  need(u, isHr(u), 'Only HR can approve or reject reviews.'); if (emp && Number(emp.id) === Number(v.employee_id)) throw err(403, 'You cannot approve your own review.'); if (v.status !== 'Submitted') throw err(409, `Review is ${v.status}.`);
  if (act === 'reject' && !s(b.remarks)) throw err(422, 'Remarks are required.', { remarks: 'Required.' }); const st = act === 'approve' ? 'Approved' : 'Rejected'; await upd('hr_reviews', id, { status: st }); await approval('review', id, 2, st, who(u), b.remarks); await notify(v.employee_id, st === 'Approved' ? 'review_completed' : 'review_rejected', `Performance review ${st}`, `Period ${v.period}`, '/admin/hr/employee-performance'); return { id, status: st };
}
async function perfSummary(qy, u) {
  const sc = await scope(u); const per = qy.period; const p = per ? { p: per } : {}; const ts = (await q(`SELECT t.* FROM hr_targets t WHERE 1=1${per ? ' AND t.period=:p' : ''}${sqlScope(sc, 't.employee_id')}`, p)).map((t) => ({ ...t, c: pct(t) })); const rv = await q(`SELECT overall,status,period FROM hr_reviews v WHERE 1=1${per ? ' AND v.period=:p' : ''}${sqlScope(sc, 'v.employee_id')}`, p);
  const done = rv.filter((x) => x.overall != null && x.status === 'Approved'); const bands = { 'Outstanding (4.5+)': 0, 'Good (3.5-4.4)': 0, 'Average (2.5-3.4)': 0, 'Needs Improvement (<2.5)': 0 }; done.forEach((x) => { const o = num(x.overall); bands[o >= 4.5 ? 'Outstanding (4.5+)' : o >= 3.5 ? 'Good (3.5-4.4)' : o >= 2.5 ? 'Average (2.5-3.4)' : 'Needs Improvement (<2.5)']++; });
  const periods = (await q('SELECT period, COUNT(*) AS n, AVG(overall) AS av FROM hr_reviews WHERE status=\'Approved\' GROUP BY period ORDER BY period')).map((x) => ({ period: x.period, reviews: num(x.n), avg: Math.round(num(x.av) * 100) / 100 }));
  return { targets: ts.length, targets_met: ts.filter((t) => t.c >= 100).length, avg_completion: ts.length ? Math.round(ts.reduce((a, t) => a + Math.min(100, t.c), 0) / ts.length * 10) / 10 : 0, reviews: rv.length, reviews_pending: rv.filter((x) => ['Draft', 'Submitted'].includes(x.status)).length, avg_rating: done.length ? Math.round(done.reduce((a, x) => a + num(x.overall), 0) / done.length * 100) / 100 : 0, distribution: bands, periods };
}
async function perfCsv(qy, u) { const d = await targetList(qy, u); return csv(['Employee', 'Dept', 'Period', 'Category', 'Description', 'Target', 'Actual', 'Weight', 'Completion %', 'Status'], d.map((t) => [t.employee, t.department, t.period, t.category, t.description, t.target_value, t.actual_value, t.weight, t.completion, t.status])); }

// ---------- announcements ----------
async function audience(a) { const ids = a.target_ids ? JSON.parse(a.target_ids) : []; let w = " WHERE e.deleted_at IS NULL AND e.status='Active'"; const r = {}; if (ids.length) w += ` AND e.id IN (${ids.map(Number).join(',')})`; else if (a.department_id) { w += ' AND e.department_id=:d'; r.d = a.department_id; } if (a.branch) { w += ' AND e.branch=:b'; r.b = a.branch; } return q(`SELECT e.id FROM employees e${w}`, r); }
async function audienceIds(emp) { const all = await q("SELECT id,target_ids,department_id,branch FROM hr_announcements WHERE status='Published'"); return all.filter((a) => { const ids = a.target_ids ? JSON.parse(a.target_ids) : []; if (ids.length) return ids.map(Number).includes(Number(emp.id)); if (a.department_id && Number(a.department_id) !== Number(emp.department_id)) return false; if (a.branch && a.branch !== emp.branch) return false; return true; }).map((a) => Number(a.id)); }
async function annList(qy, u) {
  const pg = page(qy); const r = {}; let w = ' WHERE 1=1'; const emp = await me(u);
  if (!isHr(u)) { const ids = emp ? await audienceIds(emp) : []; w += ` AND a.status='Published' AND (a.expires_at IS NULL OR a.expires_at>= :td) AND ${ids.length ? `a.id IN (${ids.join(',')})` : '1=0'}`; r.td = today(); }
  if (qy.status) { w += ' AND a.status=:st'; r.st = qy.status; } if (qy.category) { w += ' AND a.category=:c'; r.c = qy.category; } if (qy.search) { w += ' AND LOWER(a.title) LIKE :s'; r.s = `%${String(qy.search).toLowerCase()}%`; }
  const total = num((await one(`SELECT COUNT(*) c FROM hr_announcements a${w}`, r)).c);
  const rows = await q(`SELECT a.*, (SELECT COUNT(*) FROM hr_reads x WHERE x.announcement_id=a.id AND x.read_at IS NOT NULL) AS reads, (SELECT COUNT(*) FROM hr_reads x WHERE x.announcement_id=a.id AND x.ack_at IS NOT NULL) AS acks, (SELECT COUNT(*) FROM hr_reads x WHERE x.announcement_id=a.id) AS audience FROM hr_announcements a${w} ORDER BY a.id DESC LIMIT ${pg.per} OFFSET ${pg.off}`, r); return paged(rows, total, pg);
}
async function annSave(b, u, id) {
  need(u, isHr(u) || roleOf(u) === 'manager', 'You cannot create announcements.'); const e = {}; if (!s(b.title)) e.title = 'Required.'; if (!s(b.body)) e.body = 'Required.'; if (!b.category) e.category = 'Required.'; if (b.expires_at && !isDay(b.expires_at)) e.expires_at = 'Invalid date.'; if (b.expires_at && b.publish_at && b.expires_at < String(b.publish_at).slice(0, 10)) e.expires_at = 'Expiry is before publish date.';
  if (String(b.title || '').trim().length > 200) e.title = 'Title must be 200 characters or fewer.'; if (s(b.priority) && !['Low', 'Normal', 'High', 'Urgent'].includes(b.priority)) e.priority = 'Invalid value.';
  if (b.category && !['General Announcement', 'HR Notice', 'Policy Update', 'Holiday Announcement', 'Company Event', 'Department Notice', 'Training Announcement', 'Emergency Announcement', 'Other'].includes(b.category)) e.category = 'Invalid value.';
  if (Object.keys(e).length) throw err(422, 'Please correct the highlighted fields.', e);
  const ids = [].concat(b.target_ids || []).map(Number).filter(Boolean); const company = !ids.length && !b.department_id && !b.branch; if (company) need(u, isHr(u), 'Only HR can create company-wide announcements.');
  if (b.department_id && !(await one('SELECT id FROM departments WHERE id=:i', { i: b.department_id }))) throw err(422, 'Department not found.', { department_id: 'Invalid.' });
  const row = { title: s(b.title, 200), body: s(b.body, 8000), category: s(b.category, 40), department_id: b.department_id || null, branch: s(b.branch, 80), target_ids: ids.length ? JSON.stringify(ids) : null, priority: ['Low', 'Normal', 'High', 'Urgent'].includes(b.priority) ? b.priority : 'Normal', publish_at: b.publish_at ? new Date(b.publish_at) : null, expires_at: b.expires_at || null, company_wide: company };
  if (id) { const cur = await one('SELECT status FROM hr_announcements WHERE id=:i', { i: id }); if (!cur) throw err(404, 'Announcement not found.'); if (cur.status === 'Archived') throw err(409, 'Archived announcements cannot be edited.'); await upd('hr_announcements', id, row); return { id }; }
  return { id: await ins('hr_announcements', { ...row, published_by: who(u), status: 'Draft' }) };
}
async function annPublish(id, b, u) {
  const a = await one('SELECT * FROM hr_announcements WHERE id=:i', { i: id }); if (!a) throw err(404, 'Announcement not found.'); need(u, isHr(u) || (!flag(a.company_wide, false) && roleOf(u) === 'manager'), 'Only HR can publish company-wide announcements.'); if (a.status === 'Archived') throw err(409, 'Archived announcements cannot be published.');
  if (a.status === 'Published') throw err(409, 'This announcement is already published.');
  const future = a.publish_at && new Date(a.publish_at) > now(); if (future && b.immediate !== true) { await upd('hr_announcements', id, { status: 'Scheduled' }); return { id, status: 'Scheduled' }; }
  return tx(async (t) => {
    await upd('hr_announcements', id, { status: 'Published', publish_at: a.publish_at && !future ? a.publish_at : now(), published_by: who(u) }, t); const aud = await audience(a);
    for (const e of aud) { if (!(await one('SELECT id FROM hr_reads WHERE announcement_id=:a AND employee_id=:e', { a: id, e: e.id }, t))) await ins('hr_reads', { announcement_id: id, employee_id: e.id }, t); await notify(e.id, 'announcement', a.title.slice(0, 120), a.category, `/admin/hr/announcements?id=${id}`, t); }
    return { id, status: 'Published', notified: aud.length };
  });
}
async function annAct(id, act, u) { need(u, isHr(u), 'Not permitted.'); const a = await one('SELECT * FROM hr_announcements WHERE id=:i', { i: id }); if (!a) throw err(404, 'Announcement not found.'); if (act === 'unpublish' && !['Published', 'Scheduled'].includes(a.status)) throw err(409, 'Only published or scheduled announcements can be unpublished.'); const st = act === 'archive' ? 'Archived' : 'Draft'; await upd('hr_announcements', id, { status: st }); return { id, status: st }; }
async function annGet(id, u) {
  const a = await one('SELECT * FROM hr_announcements WHERE id=:i', { i: id }); if (!a) throw err(404, 'Announcement not found.'); const emp = await me(u);
  if (!isHr(u)) { if (a.status !== 'Published' || !emp || !(await audienceIds(emp)).includes(Number(a.id))) throw err(403, 'Not permitted.'); } else a.receipts = await q('SELECT r.*, e.name AS employee, e.code FROM hr_reads r JOIN employees e ON e.id=r.employee_id WHERE r.announcement_id=:i ORDER BY e.name', { i: id });
  if (emp) a.mine = await one('SELECT read_at, ack_at FROM hr_reads WHERE announcement_id=:a AND employee_id=:e', { a: id, e: emp.id }); return a;
}
async function annRead(id, b, u) {
  const emp = await me(u); if (!emp) throw err(403, 'No employee record is linked to your login.'); await annGet(id, u); let r = await one('SELECT * FROM hr_reads WHERE announcement_id=:a AND employee_id=:e', { a: id, e: emp.id });
  if (!r) { r = { id: await ins('hr_reads', { announcement_id: id, employee_id: emp.id }) }; } const row = {}; if (!r.read_at) row.read_at = now(); if (flag(b.acknowledge, false) && !r.ack_at) row.ack_at = now(); if (Object.keys(row).length) await upd('hr_reads', r.id, row); return { id, read: true, acknowledged: !!(flag(b.acknowledge, false) || r.ack_at) };
}
async function annCsv(u) { need(u, isHr(u), 'Not permitted.'); const d = await annList({ per_page: 100 }, u); return csv(['ID', 'Title', 'Category', 'Status', 'Audience', 'Read', 'Acknowledged'], d.rows.map((a) => [a.id, a.title, a.category, a.status, a.audience, a.reads, a.acks])); }
async function annSweep() { const due = await q("SELECT id FROM hr_announcements WHERE status='Scheduled' AND publish_at<= :n", { n: now() }); for (const a of due) await annPublish(a.id, { immediate: true }, { role: 'super_admin', name: 'scheduler' }); await run("UPDATE hr_announcements SET status='Archived' WHERE status='Published' AND expires_at IS NOT NULL AND expires_at< :t", { t: today() }); return due.length; }

// ---------- notifications ----------
async function myNotifs(u) { const e = await me(u); return e ? q('SELECT * FROM hr_notifications WHERE employee_id=:e ORDER BY id DESC LIMIT 50', { e: e.id }) : []; }
async function readNotifs(u) { const e = await me(u); if (e) await run('UPDATE hr_notifications SET read_at=:n WHERE employee_id=:e AND read_at IS NULL', { n: now(), e: e.id }); return { ok: true }; }

// ---------- dashboard ----------
async function dashboard(qy, u) {
  const sc = await scope(u); await ensureShift(); await overdueSweep().catch(() => {}); await annSweep().catch(() => {});
  const r = {}; let w = ' WHERE e.deleted_at IS NULL' + sqlScope(sc, 'e.id'); for (const [k, c] of [['department_id', 'e.department_id'], ['designation_id', 'e.designation_id'], ['branch', 'e.branch'], ['status', 'e.status'], ['employment_type', 'e.employment_type'], ['manager_id', 'e.manager_id']]) if (qy[k]) { w += ` AND ${c}=:${k}`; r[k] = qy[k]; }
  const td = today(); const from = qy.from || new Date(Date.now() - 29 * 864e5).toISOString().slice(0, 10); const to = qy.to || td; const ids = `(SELECT e.id FROM employees e${w})`; const c = async (sql, p) => num((await one(sql, { ...r, ...p })).c);
  const m30 = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
  const k = {
    total: await c(`SELECT COUNT(*) c FROM employees e${w}`), active: await c(`SELECT COUNT(*) c FROM employees e${w} AND e.status='Active'`), inactive: await c(`SELECT COUNT(*) c FROM employees e${w} AND e.status IN ('Inactive','Terminated')`), new_joiners: await c(`SELECT COUNT(*) c FROM employees e${w} AND e.joined_on>= :m`, { m: m30 }),
    on_leave: await c(`SELECT COUNT(DISTINCT employee_id) c FROM hr_leaves WHERE status='Approved' AND start_date<= :t AND end_date>= :t AND employee_id IN ${ids}`, { t: td }),
    present: await c(`SELECT COUNT(*) c FROM hr_attendance WHERE att_date=:t AND status IN ('Present','Late','Half Day','Work From Home') AND employee_id IN ${ids}`, { t: td }), absent: await c(`SELECT COUNT(*) c FROM hr_attendance WHERE att_date=:t AND status='Absent' AND employee_id IN ${ids}`, { t: td }), late: await c(`SELECT COUNT(*) c FROM hr_attendance WHERE att_date=:t AND late_min>0 AND employee_id IN ${ids}`, { t: td }),
    pending_leaves: await c(`SELECT COUNT(*) c FROM hr_leaves WHERE status IN ('Pending','Manager Approved') AND employee_id IN ${ids}`), pending_tasks: await c(`SELECT COUNT(*) c FROM hr_tasks WHERE status='Pending Review' AND assignee_id IN ${ids}`),
    departments: num((await one('SELECT COUNT(*) c FROM departments WHERE deleted_at IS NULL')).c), designations: num((await one('SELECT COUNT(*) c FROM hr_designations')).c), overdue_tasks: await c(`SELECT COUNT(*) c FROM hr_tasks WHERE due_date< :t AND status NOT IN ('Completed','Cancelled','Approved') AND assignee_id IN ${ids}`, { t: td }),
  };
  const att = await one(`SELECT COUNT(*) n, SUM(CASE WHEN status IN ('Present','Late','Half Day','Work From Home') THEN 1 ELSE 0 END) p FROM hr_attendance WHERE att_date>= :a AND att_date<= :b AND status NOT IN ('On Leave','Weekly Off','Holiday') AND employee_id IN ${ids}`, { ...r, a: from, b: to }); k.avg_attendance = num(att.n) ? Math.round(num(att.p) / num(att.n) * 1000) / 10 : 0;
  const pf = await perfSummary({}, u); k.avg_rating = pf.avg_rating; k.targets_met = pf.targets_met;
  const emps = await q(`SELECT e.id,e.dob,e.joined_on FROM employees e${w}`, r); const md = (d) => d10(d).slice(5, 10); const upcoming = []; for (let i = 0; i < 30; i++) upcoming.push(md(new Date(Date.now() + i * 864e5)));
  k.birthdays = emps.filter((e) => e.dob && upcoming.includes(md(e.dob))).length; k.anniversaries = emps.filter((e) => e.joined_on && d10(e.joined_on).slice(0, 4) < td.slice(0, 4) && upcoming.includes(md(e.joined_on))).length;
  const grp = (join, label) => q(`SELECT COALESCE(${label},'Unassigned') AS label, COUNT(*) AS value FROM employees e ${join}${w} GROUP BY ${label} ORDER BY value DESC`, r);
  const monthly = (rows, key, val) => Object.entries(rows.reduce((m, x) => { const kk = d10(x[key]).slice(0, 7); m[kk] = (m[kk] || 0) + (val ? num(x[val]) : 1); return m; }, {})).sort().map(([label, value]) => ({ label, value }));
  const charts = {
    by_department: await grp('LEFT JOIN departments d ON d.id=e.department_id', 'd.name'), by_designation: await grp('LEFT JOIN hr_designations g ON g.id=e.designation_id', 'g.name'), by_branch: await grp('', 'e.branch'), by_status: await grp('', 'e.status'),
    attendance_trend: (await q(`SELECT att_date, SUM(CASE WHEN status IN ('Present','Late','Half Day','Work From Home') THEN 1 ELSE 0 END) AS present, SUM(CASE WHEN status='Absent' THEN 1 ELSE 0 END) AS absent FROM hr_attendance WHERE att_date>= :a AND att_date<= :b AND employee_id IN ${ids} GROUP BY att_date ORDER BY att_date`, { ...r, a: from, b: to })).map((x) => ({ label: d10(x.att_date), present: num(x.present), absent: num(x.absent) })),
    leave_monthly: monthly(await q(`SELECT start_date, days FROM hr_leaves WHERE status='Approved' AND employee_id IN ${ids}`, r), 'start_date', 'days'), joining_trend: monthly(await q(`SELECT e.joined_on FROM employees e${w} AND e.joined_on IS NOT NULL`, r), 'joined_on'),
    performance: Object.entries(pf.distribution).map(([label, value]) => ({ label, value })), task_status: await q(`SELECT status AS label, COUNT(*) AS value FROM hr_tasks WHERE assignee_id IN ${ids} GROUP BY status`, r),
  };
  return { role: roleOf(u), kpis: k, charts, filters: { from, to } };
}
async function dashboardPart(part, qy, u) { const d = await dashboard(qy, u); return { employees: { total: d.kpis.total, by_department: d.charts.by_department, by_branch: d.charts.by_branch }, attendance: { trend: d.charts.attendance_trend, avg: d.kpis.avg_attendance }, leaves: { monthly: d.charts.leave_monthly, pending: d.kpis.pending_leaves }, tasks: { status: d.charts.task_status, overdue: d.kpis.overdue_tasks }, performance: { distribution: d.charts.performance, avg_rating: d.kpis.avg_rating } }[part]; }
async function myProfile(u) { const e = await me(u); return e ? empProfile(e.id, u) : null; }
async function empProfile(id, u) {
  const e = await empGet(id, u);
  const [att, leaves, tasks, targets, reviews, docs] = await Promise.all([q('SELECT * FROM hr_attendance WHERE employee_id=:i ORDER BY att_date DESC LIMIT 30', { i: id }), q('SELECT l.*, t.name AS leave_type FROM hr_leaves l JOIN hr_leave_types t ON t.id=l.leave_type_id WHERE l.employee_id=:i ORDER BY l.id DESC LIMIT 30', { i: id }), q('SELECT * FROM hr_tasks WHERE assignee_id=:i ORDER BY id DESC LIMIT 30', { i: id }), targetList({ employee_id: id }, u), reviewList({ employee_id: id }, u), docList(id, u).catch(() => [])]);
  const approvals = await q("SELECT a.* FROM hr_approvals a WHERE (a.entity='leave' AND a.entity_id IN (SELECT id FROM hr_leaves WHERE employee_id=:i)) OR (a.entity='employee' AND a.entity_id=:i) ORDER BY a.id DESC LIMIT 50", { i: id });
  return { employee: e, attendance: att, leaves, tasks, targets, reviews, documents: docs, approvals, history: await q('SELECT * FROM hr_history WHERE employee_id=:i ORDER BY id DESC', { i: id }), balances: await balanceFor(id, u), team: await q('SELECT id,code,name FROM employees WHERE manager_id=:i AND deleted_at IS NULL', { i: id }) };
}

module.exports = { reference, roleOf, isHr, me, dashboard, dashboardPart, empList, empCsv, empCreate, empGet, empUpdate, empStatus, empHistory, empProfile, myProfile, docUpload, empPhoto, photoFile, docList, docFile, deptList, deptSave, desigList, desigSave, deptEmployees, desigEmployees, hierarchy, reassign,
  attList, attMark, checkIn, checkOut, corrRequest, corrDecide, corrList, attCalendar, attCsv, attSummary, leaveTypes, leaveTypeSave, holidays, holidaySave, balanceFor, leaveList, leaveApply, leaveGet, leaveEdit, leaveDecide, leaveCsv,
  taskList, taskCreate, taskGet, taskEdit, taskAssign, taskAct, taskFile, taskCsv, targetList, targetSave, targetProgress, reviewList, reviewSave, reviewAct, perfSummary, perfCsv, annList, annSave, annPublish, annAct, annGet, annRead, annCsv, myNotifs, readNotifs, ensureShift, overdueSweep, annSweep };
