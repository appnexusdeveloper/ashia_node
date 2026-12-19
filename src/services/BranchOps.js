'use strict';
/**
 * Branches & Regions: branch master, regions / states / zones, departments, employee assignments, targets,
 * financial + operational reports and the dashboard. Everything reads the live tables; nothing is fabricated.
 * Access: permission by role (P) + data scope by branch / region (scopeOf). Every important change is audited.
 */
const { sequelize: db } = require('../models');
const Access = require('../support/Access');
const { State } = require('country-state-city');
const HttpError = require('../utils/HttpError').HttpError;

const S = {};
const fail = (status, message, errors) => { const e = new HttpError(status, message); e.errors = errors; return e; };
const q = (sql, rep = {}, tx) => db.query(sql, { replacements: rep, type: 'SELECT', transaction: tx });
const ex = (sql, rep = {}, tx) => db.query(sql, { replacements: rep, transaction: tx });
const one = async (sql, rep, tx) => (await q(sql, rep, tx))[0] || null;
const num = (v) => (v === null || v === undefined || v === '' ? 0 : Number(v));
const js = (v) => { if (v === null || v === undefined || v === '') return null; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch (e) { return null; } };
const str = (v, n = 255) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim().slice(0, n));
const now = () => new Date();
const ymd = (d) => new Date(d).toISOString().slice(0, 10);
const inList = (ids) => (ids.length ? ids.map(Number).filter(Number.isFinite).join(',') || '0' : '0');
const tx = (fn) => db.transaction(fn);

S.TYPES = ['Head Office', 'Regional Office', 'City Branch', 'Area Office', 'Warehouse Branch', 'Logistics Hub', 'Distribution Centre', 'International Branch'];
S.STATUSES = ['Draft', 'Pending Approval', 'Active', 'Under Review', 'Temporarily Closed', 'Inactive', 'Suspended', 'Permanently Closed'];
/** Allowed status transitions (activation only via approval). */
S.TRANSITIONS = {
  Draft: ['Pending Approval'], 'Pending Approval': ['Active', 'Draft'], Active: ['Under Review', 'Temporarily Closed', 'Inactive', 'Suspended', 'Permanently Closed'],
  'Under Review': ['Active', 'Suspended', 'Inactive'], 'Temporarily Closed': ['Active', 'Inactive', 'Permanently Closed'], Inactive: ['Active', 'Permanently Closed'],
  Suspended: ['Active', 'Permanently Closed'], 'Permanently Closed': [],
};
S.OPERATIONAL = ['Active', 'Under Review'];
S.DEPARTMENTS = ['Administration', 'Operations', 'Finance', 'Sales', 'Customer Support', 'Transport', 'Warehouse', 'Human Resources', 'Compliance'];
S.SERVICES = ['Domestic Transport', 'International Freight', 'Import & Export', 'Warehouse Management', 'Last-Mile Delivery', 'Freight Forwarding', 'Distribution Services'];
S.ROLES = ['Branch Manager', 'Regional Manager', 'Operations Manager', 'Finance Manager', 'HR Manager', 'Sales Executive', 'Operations Executive', 'Warehouse Manager', 'Customer Support Executive', 'Compliance Officer'];
S.EMP_TYPES = ['Full-time', 'Part-time', 'Contract', 'Temporary', 'Intern'];
S.DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
S.PERIODS = ['Daily', 'Weekly', 'Monthly', 'Quarterly', 'Half-Yearly', 'Annual'];
S.CATEGORIES = { 'Revenue Target': 'currency', 'Booking Target': 'bookings', 'Shipment Target': 'shipments', 'Customer Acquisition Target': 'customers', 'Transport Operations Target': 'trips', 'Warehouse Operations Target': 'movements', 'On-Time Delivery Target': '%', 'Cost Reduction Target': '%', 'Customer Satisfaction Target': 'rating' };
S.PERMISSIONS = ['can_book', 'can_ship', 'can_dispatch', 'can_invoice', 'cash_payments'];
const COST_TRANSPORT = ['Fuel', 'Maintenance', 'Tolls', 'Port fees', 'Permits'];

// ── permissions ────────────────────────────────────────────────────────────────
const ALL = ['view_dashboard', 'view_directory', 'create_branch', 'edit_branch', 'approve_branch', 'manage_regions', 'manage_zones', 'manage_config', 'manage_departments', 'assign_employees', 'transfer_employees', 'manage_targets', 'approve_targets', 'view_financial', 'view_operational', 'suspend_branch', 'reactivate_branch', 'view_audit'];
const READ = ['view_dashboard', 'view_directory', 'view_operational'];
const P = {
  super_admin: ALL,
  operations_manager: ALL.filter((p) => !['approve_branch', 'approve_targets'].includes(p)),
  finance_manager: [...READ, 'view_financial'],
  branch_manager: [...READ, 'edit_branch', 'manage_config', 'manage_departments', 'assign_employees', 'manage_targets', 'view_financial', 'view_audit'],
  hr_manager: ['view_directory', 'assign_employees', 'transfer_employees'],
  auditor: [...READ, 'view_financial', 'view_audit'],
  viewer: READ,
};
S.permsOf = (u) => (u && u.is_active ? (P[u.role] || []) : []);
S.can = (u, p) => S.permsOf(u).includes(p);
const need = (u, p) => { if (!Access.can(u, 'branches') && !S.can(u, p)) throw fail(403, 'You do not have access to Branches & Regions.'); if (!S.can(u, p)) throw fail(403, 'You do not have permission to do this (' + p.replace(/_/g, ' ') + ').'); };
S.need = need;

const GLOBAL_ROLES = ['super_admin', 'operations_manager', 'finance_manager', 'hr_manager', 'auditor', 'viewer'];
/** {all:true} or {ids:[branch ids]} - branch managers: own branches, regional managers: every branch in their regions. */
S.scopeOf = async (u) => {
  if (GLOBAL_ROLES.includes(u.role)) return { all: true };
  const rows = await q(`SELECT b.id FROM branches b WHERE b.deleted_at IS NULL AND (b.id = (SELECT branch_id FROM users WHERE id = :u) OR b.manager_user_id = :u OR b.regional_manager_user_id = :u
    OR b.id IN (SELECT branch_id FROM branch_employee_assignments WHERE user_id = :u AND status = 'Active')
    OR b.region_id IN (SELECT id FROM regions WHERE manager_user_id = :u AND deleted_at IS NULL))`, { u: u.id });
  return { all: false, ids: rows.map((r) => Number(r.id)) };
};
const scopeSql = (sc, col = 'b.id') => (sc.all ? '1=1' : `${col} IN (${inList(sc.ids)})`);
S.canSeeBranch = async (u, id) => { const sc = await S.scopeOf(u); if (!sc.all && !sc.ids.includes(Number(id))) throw fail(403, 'You are not authorised to access this branch.'); };
S.canSeeRegion = async (u, id) => { const sc = await S.scopeOf(u); if (sc.all) return; const r = await one('SELECT 1 x FROM regions WHERE id = :i AND manager_user_id = :u', { i: id, u: u.id }); const b = await one(`SELECT 1 x FROM branches WHERE region_id = :i AND id IN (${inList(sc.ids)})`, { i: id }); if (!r && !b) throw fail(403, 'You are not authorised to access this region.'); };

// ── audit / notifications / history ─────────────────────────────────────────────
const audit = (u, action, entity, entityId, branchId, detail, regionId, t) => ex('INSERT INTO branch_audit_logs (branch_id, region_id, user_id, action, entity, entity_id, detail, created_at, updated_at) VALUES (:b,:r,:u,:a,:e,:ei,:d,:n,:n)', { b: branchId || null, r: regionId || null, u: u ? u.id : null, a: action, e: entity, ei: entityId || null, d: JSON.stringify(detail || {}), n: now() }, t);
const notify = (type, severity, title, body, branchId, t) => ex('INSERT INTO branch_notifications (type, severity, title, body, branch_id, created_at, updated_at) VALUES (:t,:s,:ti,:b,:br,:n,:n)', { t: type, s: severity, ti: title, b: body || null, br: branchId || null, n: now() }, t);
const setStatus = async (u, id, from, to, reason, t) => { await ex('UPDATE branches SET status = :s, updated_at = :n WHERE id = :i', { s: to, n: now(), i: id }, t); await ex('INSERT INTO branch_status_history (branch_id, from_status, to_status, reason, changed_by, created_at, updated_at) VALUES (:b,:f,:t,:r,:u,:n,:n)', { b: id, f: from, t: to, r: reason || null, u: u.id, n: now() }, t); };

// ── reference ────────────────────────────────────────────────────────────────
S.reference = async (u) => {
  const sc = await S.scopeOf(u);
  return {
    permissions: S.permsOf(u), scope: sc.all ? 'all' : 'limited', types: S.TYPES, statuses: S.STATUSES, departments: S.DEPARTMENTS, services: S.SERVICES, roles: S.ROLES, employment_types: S.EMP_TYPES, days: S.DAYS, periods: S.PERIODS, branch_permissions: S.PERMISSIONS,
    categories: Object.entries(S.CATEGORIES).map(([name, unit]) => ({ name, unit })),
    countries: await q('SELECT * FROM regional_countries ORDER BY name'),
    regions: await q(`SELECT r.id, r.ref, r.name, r.code, r.country, r.status FROM regions r WHERE r.deleted_at IS NULL ${sc.all ? '' : `AND r.id IN (SELECT region_id FROM branches WHERE id IN (${inList(sc.ids)}))`} ORDER BY r.name`),
    states: await q('SELECT id, name, code, region_id, country FROM region_states ORDER BY name'),
    zones: await q('SELECT id, name, code, region_id, state_id, state, city, postal_coverage FROM operational_zones ORDER BY name'),
    branches: await q(`SELECT b.id, b.ref, b.code, b.name, b.status, b.region_id, b.country, b.currency FROM branches b WHERE b.deleted_at IS NULL AND ${scopeSql(sc)} ORDER BY b.name`),
    staff: await S.staff({}),
  };
};
/** Existing portal users (staff roles) + HR employees; assignments point at these, never at copies. */
S.staff = async ({ search } = {}) => {
  const roles = Object.keys(Access.ROLES).filter((r) => !['shipper', 'transporter'].includes(r));
  const users = await q(`SELECT id, name, email, phone, role FROM users WHERE is_active = :a AND role IN (${roles.map((r) => `'${r}'`).join(',')}) ${search ? 'AND (LOWER(name) LIKE :s OR LOWER(email) LIKE :s)' : ''} ORDER BY name`, { a: true, s: `%${String(search || '').toLowerCase()}%` });
  const emps = await q(`SELECT id, code, name, designation FROM employees WHERE deleted_at IS NULL AND (left_on IS NULL) ${search ? 'AND LOWER(name) LIKE :s' : ''} ORDER BY name`, { s: `%${String(search || '').toLowerCase()}%` });
  return [...users.map((x) => ({ key: 'u' + x.id, user_id: Number(x.id), name: x.name, email: x.email, phone: x.phone, role: x.role, source: 'user' })), ...emps.map((x) => ({ key: 'e' + x.id, employee_id: Number(x.id), name: x.name, email: null, designation: x.designation, source: 'employee' }))];
};

// ── regional management ──────────────────────────────────────────────────────
S.countryCreate = async (b, u) => {
  need(u, 'manage_regions'); const name = str(b.name, 80); if (!name) throw fail(422, 'Country name is required.', { name: 'Required' });
  if (await one('SELECT id FROM regional_countries WHERE LOWER(name) = LOWER(:n)', { n: name })) throw fail(422, 'This country already exists.', { name: 'Duplicate' });
  const cur = str(b.currency, 8); if (!cur) throw fail(422, 'Currency is required.', { currency: 'Required' });
  await ex('INSERT INTO regional_countries (name, iso2, currency, timezone, tax_name, tax_rate, status, created_at, updated_at) VALUES (:n,:i,:c,:z,:t,:r,\'Active\',:d,:d)', { n: name, i: str(b.iso2, 3), c: cur.toUpperCase(), z: str(b.timezone, 60) || 'UTC', t: str(b.tax_name, 30) || 'VAT', r: num(b.tax_rate), d: now() });
  await audit(u, 'country.created', 'country', null, null, { name }); return one('SELECT * FROM regional_countries WHERE LOWER(name) = LOWER(:n)', { n: name });
};
const regionRow = async (id) => { const r = await one('SELECT r.*, (SELECT name FROM users WHERE id = r.manager_user_id) manager_name FROM regions r WHERE r.id = :i AND r.deleted_at IS NULL', { i: id }); if (!r) throw fail(404, 'Region not found.'); return r; };
S.regionList = async (qs, u) => {
  const sc = await S.scopeOf(u); const s = `%${String(qs.search || '').toLowerCase()}%`;
  const rows = await q(`SELECT r.*, (SELECT name FROM users WHERE id = r.manager_user_id) manager_name,
      (SELECT COUNT(*) FROM branches b WHERE b.region_id = r.id AND b.deleted_at IS NULL) branches,
      (SELECT COUNT(*) FROM branches b WHERE b.region_id = r.id AND b.deleted_at IS NULL AND b.status = 'Active') active_branches,
      (SELECT COUNT(*) FROM region_states WHERE region_id = r.id) states, (SELECT COUNT(*) FROM operational_zones WHERE region_id = r.id) zones
    FROM regions r WHERE r.deleted_at IS NULL AND (LOWER(r.name) LIKE :s OR LOWER(r.code) LIKE :s) ${qs.country ? 'AND r.country = :c' : ''} ${qs.status ? 'AND r.status = :st' : ''}
    ${sc.all ? '' : `AND (r.manager_user_id = ${Number(u.id)} OR r.id IN (SELECT region_id FROM branches WHERE id IN (${inList(sc.ids)})))`} ORDER BY r.country, r.name`, { s, c: qs.country, st: qs.status });
  return rows.map((r) => ({ ...r, branches: num(r.branches), active_branches: num(r.active_branches), states: num(r.states), zones: num(r.zones) }));
};
const regionInput = async (b, id) => {
  const e = {}; const name = str(b.name, 120); const code = str(b.code, 20); const country = str(b.country, 80);
  if (!name) e.name = 'Required'; if (!code) e.code = 'Required'; if (!country) e.country = 'Required';
  if (country && !(await one('SELECT id FROM regional_countries WHERE name = :c', { c: country }))) e.country = 'Unknown country - create it first';
  if (code && (await one('SELECT id FROM regions WHERE LOWER(code) = LOWER(:c) AND id != :i', { c: code, i: id || 0 }))) e.code = 'Region code already exists';
  if (b.manager_user_id && !(await one('SELECT id FROM users WHERE id = :i AND is_active = :a', { i: b.manager_user_id, a: true }))) e.manager_user_id = 'Unknown user';
  if (Object.keys(e).length) throw fail(422, 'Please correct the highlighted fields.', e);
  return { name, code: code.toUpperCase(), country, manager: b.manager_user_id ? Number(b.manager_user_id) : null, description: str(b.description, 2000), status: ['Active', 'Inactive'].includes(b.status) ? b.status : 'Active' };
};
S.regionCreate = async (b, u) => {
  need(u, 'manage_regions'); const d = await regionInput(b);
  return tx(async (t) => {
    await ex('INSERT INTO regions (ref, name, code, country, manager_user_id, description, status, created_at, updated_at) VALUES (:ref,:n,:c,:co,:m,:d,:s,:t,:t)', { ref: 'REG-' + d.code, n: d.name, c: d.code, co: d.country, m: d.manager, d: d.description, s: d.status, t: now() }, t);
    const r = await one('SELECT id FROM regions WHERE code = :c', { c: d.code }, t); await audit(u, 'region.created', 'region', r.id, null, d, r.id, t); return regionRow(r.id);
  });
};
S.regionUpdate = async (id, b, u) => {
  need(u, 'manage_regions'); const old = await regionRow(id); const d = await regionInput({ ...old, ...b }, id);
  if (d.status === 'Inactive' && num((await one("SELECT COUNT(*) c FROM branches WHERE region_id = :i AND status = 'Active' AND deleted_at IS NULL", { i: id })).c)) throw fail(409, 'This region has active branches. Reassign them before deactivating the region.');
  await ex('UPDATE regions SET name=:n, code=:c, country=:co, manager_user_id=:m, description=:d, status=:s, updated_at=:t WHERE id=:i', { n: d.name, c: d.code, co: d.country, m: d.manager, d: d.description, s: d.status, t: now(), i: id });
  if (num(old.manager_user_id) !== num(d.manager)) await audit(u, 'region.manager_assigned', 'region', id, null, { from: old.manager_user_id, to: d.manager }, id);
  await audit(u, 'region.updated', 'region', id, null, d, id); return regionRow(id);
};
S.regionDelete = async (id, u) => {
  need(u, 'manage_regions'); await regionRow(id);
  const c = num((await one('SELECT COUNT(*) c FROM branches WHERE region_id = :i AND deleted_at IS NULL', { i: id })).c);
  if (c) throw fail(409, `This region still contains ${c} branch(es). Reassign them before deleting the region.`);
  await ex('UPDATE regions SET deleted_at = :n WHERE id = :i', { n: now(), i: id }); await audit(u, 'region.deleted', 'region', id, null, {}, id); return { deleted: true };
};
S.regionGet = async (id, u) => {
  await S.canSeeRegion(u, id); const r = await regionRow(id); const sc = await S.scopeOf(u);
  const branches = await q(`SELECT b.id, b.ref, b.code, b.name, b.type, b.city, b.status FROM branches b WHERE b.region_id = :i AND b.deleted_at IS NULL AND ${scopeSql(sc)} ORDER BY b.name`, { i: id });
  const states = await q('SELECT s.*, (SELECT name FROM users WHERE id = s.manager_user_id) manager_name FROM region_states s WHERE region_id = :i ORDER BY name', { i: id });
  const zones = await q('SELECT z.*, (SELECT name FROM users WHERE id = z.manager_user_id) manager_name FROM operational_zones z WHERE region_id = :i ORDER BY name', { i: id });
  const employees = await q(`SELECT a.id, a.branch_id, b.name branch, COALESCE(u.name, e.name) name, a.role, a.designation FROM branch_employee_assignments a JOIN branches b ON b.id = a.branch_id LEFT JOIN users u ON u.id = a.user_id LEFT JOIN employees e ON e.id = a.employee_id WHERE b.region_id = :i AND a.status = 'Active' AND ${scopeSql(sc)} ORDER BY b.name, name`, { i: id });
  const history = await q('SELECT h.*, b.name branch, fr.name from_region, tr.name to_region, (SELECT name FROM users WHERE id = h.changed_by) by_name FROM branch_region_history h JOIN branches b ON b.id = h.branch_id LEFT JOIN regions fr ON fr.id = h.from_region_id LEFT JOIN regions tr ON tr.id = h.to_region_id WHERE h.from_region_id = :i OR h.to_region_id = :i ORDER BY h.id DESC LIMIT 100', { i: id });
  return { region: r, branches, states, zones, employees, history, audit: S.can(u, 'view_audit') ? await q("SELECT l.*, (SELECT name FROM users WHERE id = l.user_id) user_name FROM branch_audit_logs l WHERE l.region_id = :i ORDER BY l.id DESC LIMIT 50", { i: id }) : [] };
};
S.stateSave = async (regionId, b, u, stateId) => {
  need(u, 'manage_zones'); const r = await regionRow(regionId); const name = str(b.name, 120); const code = str(b.code, 20); const e = {};
  if (!name) e.name = 'Required'; if (!code) e.code = 'Required'; if (Object.keys(e).length) throw fail(422, 'Please correct the highlighted fields.', e);
  if (await one('SELECT id FROM region_states WHERE region_id = :r AND LOWER(code) = LOWER(:c) AND id != :i', { r: regionId, c: code, i: stateId || 0 })) throw fail(422, 'State code already exists in this region.', { code: 'Duplicate' });
  if (stateId) { if (!(await one('SELECT id FROM region_states WHERE id = :i AND region_id = :r', { i: stateId, r: regionId }))) throw fail(404, 'State not found.'); await ex('UPDATE region_states SET name=:n, code=:c, manager_user_id=:m, status=:s, updated_at=:t WHERE id=:i', { n: name, c: code.toUpperCase(), m: b.manager_user_id || null, s: b.status === 'Inactive' ? 'Inactive' : 'Active', t: now(), i: stateId }); }
  else await ex('INSERT INTO region_states (name, code, region_id, country, manager_user_id, status, created_at, updated_at) VALUES (:n,:c,:r,:co,:m,\'Active\',:t,:t)', { n: name, c: code.toUpperCase(), r: regionId, co: r.country, m: b.manager_user_id || null, t: now() });
  await audit(u, stateId ? 'state.updated' : 'state.created', 'state', stateId, null, { name, code }, regionId);
  return one('SELECT * FROM region_states WHERE region_id = :r AND LOWER(code) = LOWER(:c)', { r: regionId, c: code });
};
S.zoneSave = async (regionId, b, u, zoneId) => {
  need(u, 'manage_zones'); await regionRow(regionId); const name = str(b.name, 120); const code = str(b.code, 20); const e = {};
  if (!name) e.name = 'Required'; if (!code) e.code = 'Required'; if (Object.keys(e).length) throw fail(422, 'Please correct the highlighted fields.', e);
  let st = null; if (b.state_id) { st = await one('SELECT * FROM region_states WHERE id = :i AND region_id = :r', { i: b.state_id, r: regionId }); if (!st) throw fail(422, 'State does not belong to this region.', { state_id: 'Invalid' }); }
  if (await one('SELECT id FROM operational_zones WHERE region_id = :r AND LOWER(code) = LOWER(:c) AND id != :i', { r: regionId, c: code, i: zoneId || 0 })) throw fail(422, 'Zone code already exists in this region.', { code: 'Duplicate' });
  const v = { n: name, c: code.toUpperCase(), r: regionId, si: st ? st.id : null, s: st ? st.name : null, ci: str(b.city, 1000), p: str(b.postal_coverage), m: b.manager_user_id || null, st: b.status === 'Inactive' ? 'Inactive' : 'Active', t: now() };
  if (zoneId) { if (!(await one('SELECT id FROM operational_zones WHERE id = :i AND region_id = :r', { i: zoneId, r: regionId }))) throw fail(404, 'Zone not found.'); await ex('UPDATE operational_zones SET name=:n, code=:c, state_id=:si, state=:s, city=:ci, postal_coverage=:p, manager_user_id=:m, status=:st, updated_at=:t WHERE id=:i', { ...v, i: zoneId }); }
  else await ex('INSERT INTO operational_zones (name, code, region_id, state_id, state, city, postal_coverage, manager_user_id, status, created_at, updated_at) VALUES (:n,:c,:r,:si,:s,:ci,:p,:m,:st,:t,:t)', v);
  await audit(u, zoneId ? 'zone.updated' : 'zone.created', 'zone', zoneId, null, { name, code }, regionId);
  return one('SELECT * FROM operational_zones WHERE region_id = :r AND LOWER(code) = LOWER(:c)', { r: regionId, c: code });
};
/** Move a branch to another region; history is kept, past transactions keep their branch_id so they are not rewritten. */
S.assignRegion = async (branchId, regionId, reason, u, t) => {
  const b = await one('SELECT id, region_id, country, name FROM branches WHERE id = :i AND deleted_at IS NULL', { i: branchId }, t); if (!b) throw fail(404, 'Branch not found.');
  const r = await one("SELECT * FROM regions WHERE id = :i AND deleted_at IS NULL AND status = 'Active'", { i: regionId }, t); if (!r) throw fail(422, 'Region is invalid or inactive.', { region_id: 'Invalid region' });
  if (r.country !== b.country) throw fail(422, `Region ${r.name} belongs to ${r.country}; the branch is in ${b.country}.`, { region_id: 'Region is in another country' });
  if (num(b.region_id) === Number(regionId)) return false;
  await ex('UPDATE branches SET region_id = :r, zone_id = NULL, updated_at = :n WHERE id = :i', { r: regionId, n: now(), i: branchId }, t);
  await ex('INSERT INTO branch_region_history (branch_id, from_region_id, to_region_id, changed_by, reason, created_at, updated_at) VALUES (:b,:f,:to,:u,:r,:n,:n)', { b: branchId, f: b.region_id, to: regionId, u: u.id, r: reason || null, n: now() }, t);
  await audit(u, 'branch.region_changed', 'branch', branchId, branchId, { from: b.region_id, to: regionId, reason }, regionId, t); return true;
};
S.regionAssignBranch = async (regionId, b, u) => { need(u, 'manage_regions'); await regionRow(regionId); await S.canSeeBranch(u, b.branch_id); await S.assignRegion(b.branch_id, regionId, str(b.reason), u); return S.regionGet(regionId, u); };

// ── branch master ────────────────────────────────────────────────────────────────
const BR_COLS = `b.*, r.name region_name, r.code region_code, (SELECT name FROM users WHERE id = b.manager_user_id) manager_name, (SELECT name FROM users WHERE id = b.regional_manager_user_id) regional_manager_name,
  (SELECT name FROM users WHERE id = b.ops_manager_user_id) ops_manager_name, (SELECT COUNT(*) FROM branch_employee_assignments a WHERE a.branch_id = b.id AND a.status = 'Active') employees,
  (SELECT COUNT(*) FROM branch_departments d WHERE d.branch_id = b.id AND d.status = 'Active') departments`;
const norm = (b) => ({ ...b, id: Number(b.id), employees: num(b.employees), departments: num(b.departments), services: js(b.services) || [], operating_days: js(b.operating_days) || [], holidays: js(b.holidays) || [], languages: js(b.languages) || [], permissions: js(b.permissions) || {}, lat: b.lat === null ? null : Number(b.lat), lng: b.lng === null ? null : Number(b.lng) });
const branchRow = async (id, t) => { if (!/^\d+$/.test(String(id))) throw fail(404, 'Branch not found.'); const b = await one(`SELECT ${BR_COLS} FROM branches b LEFT JOIN regions r ON r.id = b.region_id WHERE b.id = :i AND b.deleted_at IS NULL`, { i: id }, t); if (!b) throw fail(404, 'Branch not found.'); return norm(b); };
S.branchRow = branchRow;
S.codeSuggest = async (b) => {
  const base = String(b.city || b.name || 'BR').normalize('NFD').replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase().padEnd(3, 'X');
  for (let i = 0; i < 100; i++) { const c = i ? base + i : base; if (!(await one('SELECT id FROM branches WHERE LOWER(code) = LOWER(:c)', { c }))) return c; } return base + Date.now().toString().slice(-4);
};
S.duplicateCheck = async (b, id) => {
  const hits = [];
  const name = str(b.name), code = str(b.code);
  if (code) hits.push(...(await q('SELECT id, ref, code, name FROM branches WHERE LOWER(code) = LOWER(:c) AND id != :i AND deleted_at IS NULL', { c: code, i: id || 0 })).map((x) => ({ ...x, reason: 'Same branch code' })));
  if (name) hits.push(...(await q('SELECT id, ref, code, name FROM branches WHERE LOWER(name) = LOWER(:n) AND id != :i AND deleted_at IS NULL', { n: name, i: id || 0 })).map((x) => ({ ...x, reason: 'Same branch name' })));
  if (b.city && b.type && b.country) hits.push(...(await q("SELECT id, ref, code, name FROM branches WHERE LOWER(city) = LOWER(:c) AND type = :t AND country = :co AND id != :i AND deleted_at IS NULL AND status NOT IN ('Permanently Closed')", { c: b.city, t: b.type, co: b.country, i: id || 0 })).map((x) => ({ ...x, reason: 'Same type already exists in this city' })));
  return hits.filter((h, i, a) => a.findIndex((x) => x.id === h.id && x.reason === h.reason) === i);
};
const clean = (b) => ({
  name: str(b.name, 80), code: str(b.code, 10), type: str(b.type, 30), parent_id: b.parent_id ? Number(b.parent_id) : null, description: str(b.description, 2000), established_on: str(b.established_on, 10),
  country: str(b.country, 60), region_id: b.region_id ? Number(b.region_id) : null, state: str(b.state, 120), city: str(b.city, 80), district: str(b.district, 120), postal_code: str(b.postal_code, 20), zone_id: b.zone_id ? Number(b.zone_id) : null,
  timezone: str(b.timezone, 60), currency: str(b.currency, 8), tax_jurisdiction: str(b.tax_jurisdiction, 80), address1: str(b.address1), address2: str(b.address2), landmark: str(b.landmark),
  lat: b.lat === '' || b.lat === undefined || b.lat === null ? null : Number(b.lat), lng: b.lng === '' || b.lng === undefined || b.lng === null ? null : Number(b.lng),
  email: str(b.email, 190), phone: str(b.phone, 40), alt_phone: str(b.alt_phone, 40), emergency_contact: str(b.emergency_contact, 80), website: str(b.website, 190),
  manager_user_id: b.manager_user_id ? Number(b.manager_user_id) : null, regional_manager_user_id: b.regional_manager_user_id ? Number(b.regional_manager_user_id) : null, ops_manager_user_id: b.ops_manager_user_id ? Number(b.ops_manager_user_id) : null, admin_contact: str(b.admin_contact, 120),
  opens_at: str(b.opens_at, 5), closes_at: str(b.closes_at, 5), capacity: b.capacity === '' || b.capacity == null ? null : parseInt(b.capacity, 10), max_daily_bookings: b.max_daily_bookings === '' || b.max_daily_bookings == null ? null : parseInt(b.max_daily_bookings, 10), max_daily_shipments: b.max_daily_shipments === '' || b.max_daily_shipments == null ? null : parseInt(b.max_daily_shipments, 10),
});
const validate = async (d, id, strict) => {
  const e = {};
  if (!d.name) e.name = 'Required'; if (!d.code) e.code = 'Required';
  // country and city are NOT NULL columns on branches, so they are required even for a draft (otherwise the DB rejects the insert with a 500).
  if (!d.country) e.country = 'Required'; if (!d.city) e.city = 'Required';
  if (d.type &&!S.TYPES.includes(d.type)) e.type = 'Invalid branch type';
  if (strict) { for (const k of ['type', 'country', 'region_id', 'city', 'address1', 'email', 'phone']) if (!d[k]) e[k] = 'Required'; if (!d.manager_user_id) e.manager_user_id = 'A branch manager is required'; }
  if (d.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(d.email)) e.email = 'Invalid email';
  if (d.lat !== null && (!Number.isFinite(d.lat) || Math.abs(d.lat) > 90)) e.lat = 'Latitude must be -90..90';
  if (d.lng !== null && (!Number.isFinite(d.lng) || Math.abs(d.lng) > 180)) e.lng = 'Longitude must be -180..180';
  if (d.opens_at && d.closes_at && d.opens_at >= d.closes_at) e.closes_at = 'Closing time must be after opening time';
  for (const k of ['capacity', 'max_daily_bookings', 'max_daily_shipments']) if (d[k] !== null && (!Number.isFinite(d[k]) || d[k] < 0)) e[k] = 'Must be a positive number';
  if (d.code && (await one('SELECT id FROM branches WHERE LOWER(code) = LOWER(:c) AND id != :i AND deleted_at IS NULL', { c: d.code, i: id || 0 }))) e.code = 'Branch code already in use';
  if (d.name && (await one('SELECT id FROM branches WHERE LOWER(name) = LOWER(:c) AND id != :i AND deleted_at IS NULL', { c: d.name, i: id || 0 }))) e.name = 'A branch with this name already exists';
  if (d.region_id) { const r = await one("SELECT id, country FROM regions WHERE id = :i AND deleted_at IS NULL AND status = 'Active'", { i: d.region_id }); if (!r) e.region_id = 'Region is invalid or inactive'; else if (d.country && r.country !== d.country) e.region_id = 'Region does not belong to the selected country'; }
  if (d.country && !(await one('SELECT id FROM regional_countries WHERE name = :c', { c: d.country }))) e.country = 'Unknown country';
  if (d.parent_id && (Number(d.parent_id) === Number(id) || !(await one('SELECT id FROM branches WHERE id = :i AND deleted_at IS NULL', { i: d.parent_id })))) e.parent_id = 'Invalid parent branch';
  for (const k of ['manager_user_id', 'regional_manager_user_id', 'ops_manager_user_id']) if (d[k] && !(await one('SELECT id FROM users WHERE id = :i AND is_active = :a', { i: d[k], a: true }))) e[k] = 'Unknown user';
  if (d.state && d.region_id && !e.region_id && !(await one('SELECT id FROM region_states WHERE region_id = :r AND LOWER(name) = LOWER(:s)', { r: d.region_id, s: d.state }))) {
    // States come from the country dataset: accept a real state of the country and register it under the region.
    const cr = await one('SELECT iso2 FROM regional_countries WHERE name = :c', { c: d.country || '' }); const strip = (x) => String(x).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/(province|region|prefecture|department|state|district|county)/g, '').replace(/[^a-z0-9]/g, '');
    const hit = cr && cr.iso2 ? State.getStatesOfCountry(String(cr.iso2).toUpperCase()).find((x) => strip(x.name) === strip(d.state)) : null;
    if (!hit) e.state = 'State is not valid for this country';
    else { const code = String(hit.isoCode).slice(0, 20); if (!(await one('SELECT id FROM region_states WHERE region_id = :r AND LOWER(code) = LOWER(:c)', { r: d.region_id, c: code }))) await ex('INSERT INTO region_states (name, code, region_id, country, status, created_at, updated_at) VALUES (:n,:c,:r,:co,\'Active\',:t,:t)', { n: d.state, c: code, r: d.region_id, co: d.country, t: now() }); }
  }
  if (d.zone_id && !(await one('SELECT id FROM operational_zones WHERE id = :z AND region_id = :r', { z: d.zone_id, r: d.region_id || 0 }))) e.zone_id = 'Zone does not belong to the region';
  if (Object.keys(e).length) throw fail(422, 'Please correct the highlighted fields.', e);
};
/** Jurisdiction defaults come from the country record (never hardcoded). */
const jurisdiction = async (d) => { if (!d.country) return; const c = await one('SELECT * FROM regional_countries WHERE name = :c', { c: d.country }); if (!c) return; d.currency = d.currency || c.currency; d.timezone = d.timezone || c.timezone; d.tax_jurisdiction = d.tax_jurisdiction || `${c.country || d.country} ${c.tax_name} ${num(c.tax_rate)}%`; };
const FIELDS = ['name', 'code', 'type', 'parent_id', 'description', 'established_on', 'country', 'region_id', 'zone_id', 'state', 'city', 'district', 'postal_code', 'timezone', 'currency', 'tax_jurisdiction', 'address1', 'address2', 'landmark', 'lat', 'lng', 'email', 'phone', 'alt_phone', 'emergency_contact', 'website', 'manager_user_id', 'regional_manager_user_id', 'ops_manager_user_id', 'admin_contact', 'opens_at', 'closes_at', 'capacity', 'max_daily_bookings', 'max_daily_shipments'];
const arr = (v) => (Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? v.split(',').map((x) => x.trim()) : []);

/** Create (draft / pending) - b.submit=true submits for approval; the branch is never active until approved. */
S.branchCreate = async (b, u, files = []) => {
  need(u, 'create_branch'); const d = clean(b); if (!d.code && d.name) d.code = await S.codeSuggest({ name: d.name, city: d.city }); await jurisdiction(d);
  const submit = b.submit === true || b.submit === 'true' || b.submit === '1'; await validate(d, null, submit);
  if (!submit && !d.region_id) d.region_id = null;
  const dups = await S.duplicateCheck(d); const hard = dups.filter((x) => x.reason !== 'Same type already exists in this city');
  if (hard.length) throw fail(409, 'Duplicate branch: ' + hard[0].reason + ' (' + hard[0].name + ').');
  if (dups.length && !(b.confirm_duplicate === true || b.confirm_duplicate === 'true')) throw fail(409, 'A ' + d.type + ' already exists in ' + d.city + ' (' + dups[0].name + '). Tick "confirm" to register it anyway.');
  const services = arr(b.services).filter((x) => S.SERVICES.includes(x)); const days = arr(b.operating_days).filter((x) => S.DAYS.includes(x)); let depts = arr(b.departments).map((x) => x.trim()).filter(Boolean); if (!depts.length) depts = ['Administration', 'Operations'];
  const id = await tx(async (t) => {
    const status = submit ? 'Pending Approval' : 'Draft';
    const cols = FIELDS.join(', '); const vals = FIELDS.map((f) => ':' + f).join(', ');
    await ex(`INSERT INTO branches (${cols}, services, operating_days, languages, permissions, status, is_hq, submitted_at, created_by, created_at, updated_at) VALUES (${vals}, :services, :days, :langs, :perms, :status, :hq, :sub, :u, :n, :n)`, { ...d, services: JSON.stringify(services), days: JSON.stringify(days.length ? days : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']), langs: JSON.stringify(arr(b.languages)), perms: JSON.stringify(Object.fromEntries(S.PERMISSIONS.map((p) => [p, true]))), status, hq: d.type === 'Head Office', sub: submit ? now() : null, u: u.id, n: now() }, t);
    const row = await one('SELECT id FROM branches WHERE LOWER(code) = LOWER(:c)', { c: d.code }, t);
    await ex('UPDATE branches SET ref = :r WHERE id = :i', { r: 'BR-' + String(row.id).padStart(6, '0'), i: row.id }, t);
    for (const n of depts) await ex('INSERT INTO branch_departments (branch_id, name, status, created_at, updated_at) VALUES (:b,:n,\'Active\',:t,:t)', { b: row.id, n, t: now() }, t);
    await ex('INSERT INTO branch_status_history (branch_id, to_status, reason, changed_by, created_at, updated_at) VALUES (:b,:s,:r,:u,:n,:n)', { b: row.id, s: status, r: 'Registered', u: u.id, n: now() }, t);
    if (d.region_id) await ex('INSERT INTO branch_region_history (branch_id, to_region_id, changed_by, reason, created_at, updated_at) VALUES (:b,:r,:u,\'Initial assignment\',:n,:n)', { b: row.id, r: d.region_id, u: u.id, n: now() }, t);
    await audit(u, submit ? 'branch.submitted' : 'branch.created', 'branch', row.id, row.id, { code: d.code, status }, d.region_id, t);
    await notify('branch_created', 'info', 'Branch created: ' + d.name, 'Registered as ' + status + '.', row.id, t);
    if (submit) await notify('branch_approval_required', 'warning', 'Approval required: ' + d.name, 'Branch ' + d.code + ' is waiting for approval.', row.id, t);
    for (const f of files) await S.saveDocument(row.id, f, u, t);
    return row.id;
  });
  return branchRow(id);
};
S.branchUpdate = async (id, b, u) => {
  need(u, 'edit_branch'); await S.canSeeBranch(u, id); const old = await branchRow(id);
  if (old.status === 'Permanently Closed') throw fail(409, 'A permanently closed branch cannot be edited.');
  const d = clean({ ...old, ...b, lat: b.lat !== undefined ? b.lat : old.lat, lng: b.lng !== undefined ? b.lng : old.lng }); await jurisdiction(d);
  await validate(d, id, old.status !== 'Draft' ? true : false);
  const dups = (await S.duplicateCheck(d, id)).filter((x) => x.reason !== 'Same type already exists in this city'); if (dups.length) throw fail(409, 'Duplicate branch: ' + dups[0].reason);
  await tx(async (t) => {
    const set = FIELDS.filter((f) => f !== 'region_id').map((f) => `${f} = :${f}`).join(', ');
    await ex(`UPDATE branches SET ${set}, is_hq = :hq, updated_at = :n WHERE id = :id`, { ...d, hq: d.type === 'Head Office', n: now(), id }, t);
    if (d.region_id && num(d.region_id) !== num(old.region_id)) { if (!S.can(u, 'manage_regions')) throw fail(403, 'Not allowed to change region (requires region management permission).'); await S.assignRegion(id, d.region_id, str(b.region_reason), u, t); }
    if (d.manager_user_id && num(d.manager_user_id) !== num(old.manager_user_id)) await audit(u, 'branch.manager_assigned', 'branch', id, id, { from: old.manager_user_id, to: d.manager_user_id }, null, t);
    const changed = {}; for (const f of FIELDS) if (String(old[f] ?? '') !== String(d[f] ?? '')) changed[f] = [old[f] ?? null, d[f] ?? null];
    await audit(u, 'branch.updated', 'branch', id, id, changed, null, t);
    if (Object.keys(changed).length) await notify('branch_config_updated', 'info', 'Configuration updated: ' + d.name, Object.keys(changed).join(', '), id, t);
  });
  return branchRow(id);
};
S.submit = async (id, u) => {
  need(u, 'create_branch'); await S.canSeeBranch(u, id); const b = await branchRow(id);
  if (b.status !== 'Draft') throw fail(409, 'Only a draft branch can be submitted for approval (current status: ' + b.status + ').');
  await validate(clean(b), id, true);
  await tx(async (t) => { await setStatus(u, id, 'Draft', 'Pending Approval', 'Submitted for approval', t); await ex('UPDATE branches SET submitted_at = :n, rejection_reason = NULL WHERE id = :i', { n: now(), i: id }, t); await audit(u, 'branch.submitted', 'branch', id, id, {}, null, t); await notify('branch_approval_required', 'warning', 'Approval required: ' + b.name, 'Branch ' + b.code + ' is waiting for approval.', id, t); });
  return branchRow(id);
};
S.approve = async (id, u) => {
  need(u, 'approve_branch'); const b = await branchRow(id);
  if (b.status !== 'Pending Approval') throw fail(409, 'Only branches pending approval can be approved (current status: ' + b.status + ').');
  if (!b.region_id || !(await one("SELECT id FROM regions WHERE id = :i AND status = 'Active' AND deleted_at IS NULL", { i: b.region_id }))) throw fail(409, 'The branch has no valid active region.');
  if (u.id && b.created_by && Number(b.created_by) === Number(u.id) && u.role !== 'super_admin') throw fail(403, 'You cannot approve a branch you registered.');
  await tx(async (t) => { await setStatus(u, id, b.status, 'Active', 'Approved', t); await ex('UPDATE branches SET approved_by = :u, approved_at = :n, rejection_reason = NULL WHERE id = :i', { u: u.id, n: now(), i: id }, t); await audit(u, 'branch.approved', 'branch', id, id, {}, b.region_id, t); await notify('branch_approved', 'success', 'Branch approved: ' + b.name, 'Branch ' + b.code + ' is now active.', id, t); });
  return branchRow(id);
};
S.reject = async (id, reason, u) => {
  need(u, 'approve_branch'); const b = await branchRow(id); if (b.status !== 'Pending Approval') throw fail(409, 'Only branches pending approval can be rejected.');
  if (!str(reason)) throw fail(422, 'A rejection reason is required.', { reason: 'Required' });
  await tx(async (t) => { await setStatus(u, id, b.status, 'Draft', 'Rejected: ' + reason, t); await ex('UPDATE branches SET rejection_reason = :r WHERE id = :i', { r: reason, i: id }, t); await audit(u, 'branch.rejected', 'branch', id, id, { reason }, null, t); await notify('branch_rejected', 'danger', 'Branch rejected: ' + b.name, reason, id, t); });
  return branchRow(id);
};
S.changeStatus = async (id, to, reason, u) => {
  const b = await branchRow(id); if (!S.STATUSES.includes(to)) throw fail(422, 'Invalid status.');
  if (to === 'Active' && b.status === 'Pending Approval') return S.approve(id, u);
  if (to === 'Suspended') need(u, 'suspend_branch'); else if (b.status === 'Suspended' && to === 'Active') need(u, 'reactivate_branch'); else need(u, 'edit_branch');
  await S.canSeeBranch(u, id);
  if (!S.TRANSITIONS[b.status].includes(to)) throw fail(409, `A branch cannot move from ${b.status} to ${to}.`);
  if (to === 'Active' && !b.approved_at) throw fail(409, 'This branch has never been approved and cannot be activated.');
  if (!str(reason) && ['Suspended', 'Permanently Closed', 'Inactive', 'Temporarily Closed'].includes(to)) throw fail(422, 'A reason is required.', { reason: 'Required' });
  await tx(async (t) => { await setStatus(u, id, b.status, to, reason, t); await audit(u, 'branch.status_' + to.toLowerCase().replace(/ /g, '_'), 'branch', id, id, { from: b.status, to, reason }, null, t); if (to === 'Suspended') await notify('branch_suspended', 'danger', 'Branch suspended: ' + b.name, reason, id, t); if (to === 'Active' && b.status === 'Suspended') await notify('branch_reactivated', 'success', 'Branch reactivated: ' + b.name, reason, id, t); });
  return branchRow(id);
};
/** Policy guard for other modules: new bookings / shipments need an operational branch whose permissions allow them. */
S.assertOperational = async (branchId, action = 'can_book') => {
  if (!branchId) return; const b = await one('SELECT name, status, permissions FROM branches WHERE id = :i', { i: branchId }); if (!b) return;
  if (!S.OPERATIONAL.includes(b.status)) throw fail(409, `Branch ${b.name} is ${b.status}; new operations are not allowed.`);
  const p = js(b.permissions) || {}; if (p[action] === false) throw fail(409, `Branch ${b.name} is not permitted to perform this operation (${action}).`);
};
S.saveDocument = async (branchId, f, u, t) => {
  // Only business documents / images, max 10 MB, never empty (executables and scripts used to be accepted).
  if (!f || !f.buffer) throw fail(422, 'Choose a file to upload.', { file: 'Required' });
  const ext = (String(f.originalname || '').match(/\.[A-Za-z0-9]+$/) || [''])[0].toLowerCase();
  if (!['.pdf', '.png', '.jpg', '.jpeg', '.doc', '.docx', '.xls', '.xlsx', '.csv', '.txt'].includes(ext)) throw fail(422, 'File type not allowed. Upload a PDF, image, Word, Excel, CSV or text file.', { file: 'Invalid type' });
  if (!f.size) throw fail(422, 'The file is empty.', { file: 'Empty' });
  if (f.size > 10 * 1024 * 1024) throw fail(413, 'The file is larger than 10 MB.', { file: 'Too large' });
  const fs = require('node:fs'); const path = require('node:path'); const dir = path.join(__dirname, '../../storage/branch-docs'); fs.mkdirSync(dir, { recursive: true });
  const name = Date.now() + '-' + String(f.originalname).replace(/[^\w.\-]/g, '_'); fs.writeFileSync(path.join(dir, name), f.buffer);
  await ex('INSERT INTO branch_documents (branch_id, name, path, mime, size, uploaded_by, created_at, updated_at) VALUES (:b,:n,:p,:m,:s,:u,:t,:t)', { b: branchId, n: f.originalname, p: name, m: f.mimetype, s: f.size, u: u.id, t: now() }, t);
  await audit(u, 'branch.document_uploaded', 'branch', branchId, branchId, { name: f.originalname }, null, t);
};
S.documents = async (id, u) => { await S.canSeeBranch(u, id); return q('SELECT id, name, mime, size, created_at, (SELECT name FROM users WHERE id = uploaded_by) by_name FROM branch_documents WHERE branch_id = :i ORDER BY id DESC', { i: id }); };
S.documentFile = async (id, docId, u) => { await S.canSeeBranch(u, id); const d = await one('SELECT * FROM branch_documents WHERE id = :d AND branch_id = :b', { d: docId, b: id }); if (!d) throw fail(404, 'Document not found.'); return { file: require('node:path').join(__dirname, '../../storage/branch-docs', d.path), name: d.name, mime: d.mime }; };
S.uploadDocument = async (id, f, u) => { need(u, 'edit_branch'); await S.canSeeBranch(u, id); if (!f) throw fail(422, 'Choose a file to upload.'); await branchRow(id); await S.saveDocument(id, f, u); return S.documents(id, u); };

S.list = async (qs, u) => {
  need(u, 'view_directory'); const sc = await S.scopeOf(u); const page = Math.max(1, parseInt(qs.page, 10) || 1); const per = Math.min(100, parseInt(qs.per, 10) || 10);
  const where = [`b.deleted_at IS NULL`, scopeSql(sc)]; const rep = {};
  if (qs.search) { where.push('(LOWER(b.name) LIKE :s OR LOWER(b.code) LIKE :s OR LOWER(b.ref) LIKE :s OR LOWER(b.city) LIKE :s)'); rep.s = `%${String(qs.search).toLowerCase()}%`; }
  for (const [k, c] of [['country', 'b.country'], ['region_id', 'b.region_id'], ['state', 'b.state'], ['type', 'b.type'], ['status', 'b.status']]) if (qs[k]) { where.push(`${c} = :${k}`); rep[k] = qs[k]; }
  const sorts = { name: 'b.name', code: 'b.code', city: 'b.city', status: 'b.status', created_at: 'b.created_at', country: 'b.country', type: 'b.type', id: 'b.id' };
  const order = `${sorts[qs.sort] || 'b.name'} ${qs.dir === 'desc' ? 'DESC' : 'ASC'}`;
  const total = num((await one(`SELECT COUNT(*) c FROM branches b WHERE ${where.join(' AND ')}`, rep)).c);
  const rows = await q(`SELECT ${BR_COLS} FROM branches b LEFT JOIN regions r ON r.id = b.region_id WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ${per} OFFSET ${(page - 1) * per}`, rep);
  return { rows: rows.map(norm), total, page, per, pages: Math.max(1, Math.ceil(total / per)) };
};
S.exportDirectoryRows = async (qs, u) => { const r = await S.list({ ...qs, per: 100000, page: 1 }, u); return [['Branch ID', 'Name', 'Code', 'Type', 'Country', 'Region', 'State', 'City', 'Manager', 'Phone', 'Email', 'Employees', 'Departments', 'Status', 'Created']].concat(r.rows.map((b) => [b.ref, b.name, b.code, b.type, b.country, b.region_name, b.state, b.city, b.manager_name, b.phone, b.email, b.employees, b.departments, b.status, ymd(b.created_at)])); };
const csv = (rows) => '﻿' + rows.map((r) => r.map((c) => { const s = c === null || c === undefined ? '' : String(c); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(',')).join('\r\n');
S.csv = csv;

S.detail = async (id, u) => {
  need(u, 'view_directory'); await S.canSeeBranch(u, id); const b = await branchRow(id);
  const [departments, employees, history, status, regionHistory, docs] = await Promise.all([S.departments(id, u), S.employees(id, {}, u), S.can(u, 'view_audit') ? S.history(id, u) : [], q('SELECT h.*, (SELECT name FROM users WHERE id = h.changed_by) by_name FROM branch_status_history h WHERE branch_id = :i ORDER BY id DESC', { i: id }), q('SELECT h.*, fr.name from_region, tr.name to_region FROM branch_region_history h LEFT JOIN regions fr ON fr.id = h.from_region_id LEFT JOIN regions tr ON tr.id = h.to_region_id WHERE branch_id = :i ORDER BY h.id DESC', { i: id }), S.documents(id, u)]);
  return { branch: b, departments, employees, history, status_history: status, region_history: regionHistory, documents: docs, managers: { branch: b.manager_name, regional: b.regional_manager_name, operations: b.ops_manager_name, admin: b.admin_contact }, perms: S.permsOf(u) };
};
S.history = async (id, u) => { need(u, 'view_audit'); await S.canSeeBranch(u, id); return q('SELECT l.id, l.action, l.entity, l.entity_id, l.detail, l.created_at, (SELECT name FROM users WHERE id = l.user_id) user_name FROM branch_audit_logs l WHERE l.branch_id = :i ORDER BY l.id DESC LIMIT 200', { i: id }).then((r) => r.map((x) => ({ ...x, detail: js(x.detail) }))); };

// ── configuration ───────────────────────────────────────────────────────────────
S.config = async (id, u) => { await S.canSeeBranch(u, id); const b = await branchRow(id); return { general: b, departments: await S.departments(id, u), perms: S.permsOf(u), history: S.can(u, 'view_audit') ? (await S.history(id, u)).filter((x) => /config|updated|department|service|hours|holiday|capacity|permission/.test(x.action)) : [] }; };
S.configUpdate = async (id, b, u) => {
  need(u, 'manage_config'); await S.canSeeBranch(u, id); const old = await branchRow(id); if (old.status === 'Permanently Closed') throw fail(409, 'A permanently closed branch cannot be configured.');
  const e = {}; const set = []; const rep = { i: id, n: now() }; const changes = {};
  const put = (k, col, v, json) => { set.push(`${col} = :${k}`); rep[k] = json ? JSON.stringify(v) : v; changes[col] = [json ? old[col] : old[col] ?? null, v]; };
  if (b.operating_days !== undefined) { const d = arr(b.operating_days); if (d.some((x) => !S.DAYS.includes(x))) e.operating_days = 'Invalid day'; put('days', 'operating_days', d, true); }
  const opens = b.opens_at !== undefined ? str(b.opens_at, 5) : old.opens_at; const closes = b.closes_at !== undefined ? str(b.closes_at, 5) : old.closes_at;
  if (b.opens_at !== undefined || b.closes_at !== undefined) { if (opens && closes && opens >= closes) e.closes_at = 'Closing time must be after opening time'; put('o', 'opens_at', opens); put('c', 'closes_at', closes); }
  if (b.holidays !== undefined) { const h = (Array.isArray(b.holidays) ? b.holidays : []).map((x) => ({ date: str(x.date, 10), name: str(x.name, 80) })).filter((x) => x.date && /^\d{4}-\d{2}-\d{2}$/.test(x.date)); put('h', 'holidays', h, true); }
  if (b.languages !== undefined) put('l', 'languages', arr(b.languages), true);
  if (b.services !== undefined) { const s = arr(b.services); if (s.some((x) => !S.SERVICES.includes(x))) e.services = 'Invalid service'; put('s', 'services', s, true); }
  if (b.permissions !== undefined) { const p = {}; for (const k of S.PERMISSIONS) p[k] = !(b.permissions[k] === false || b.permissions[k] === 'false'); put('p', 'permissions', p, true); }
  for (const k of ['capacity', 'max_daily_bookings', 'max_daily_shipments']) if (b[k] !== undefined) { const v = b[k] === '' ? null : parseInt(b[k], 10); if (v !== null && (!Number.isFinite(v) || v < 0)) e[k] = 'Must be a positive number'; put(k, k, v); }
  for (const k of ['timezone', 'currency', 'description']) if (b[k] !== undefined) put(k, k, str(b[k], k === 'description' ? 2000 : 60));
  if (b.manager_user_id !== undefined || b.regional_manager_user_id !== undefined) { for (const k of ['manager_user_id', 'regional_manager_user_id']) if (b[k] !== undefined) { const v = b[k] ? Number(b[k]) : null; if (v && !(await one('SELECT id FROM users WHERE id = :i AND is_active = :a', { i: v, a: true }))) e[k] = 'Unknown user'; put(k, k, v); } }
  if (Object.keys(e).length) throw fail(422, 'Please correct the highlighted fields.', e);
  if (!set.length) throw fail(422, 'Nothing to update.');
  await tx(async (t) => {
    await ex(`UPDATE branches SET ${set.join(', ')}, updated_at = :n WHERE id = :i`, rep, t);
    // Only record fields that actually changed (the form posts every field, so unchanged ones used to pollute the history).
    for (const c of Object.keys(changes)) if (JSON.stringify(changes[c][0] ?? null) === JSON.stringify(changes[c][1] ?? null)) delete changes[c];
    if (!Object.keys(changes).length) return;
    const act =Object.keys(changes).some((c) => ['opens_at', 'closes_at', 'operating_days', 'holidays'].includes(c)) ? 'branch.hours_configured' : Object.keys(changes).includes('services') ? 'branch.services_configured' : Object.keys(changes).includes('permissions') ? 'branch.permissions_configured' : 'branch.config_updated';
    await audit(u, act, 'branch', id, id, changes, null, t); await notify('branch_config_updated', 'info', 'Configuration updated: ' + old.name, Object.keys(changes).join(', '), id, t);
  });
  return branchRow(id);
};

// ── departments ───────────────────────────────────────────────────────────────
S.departments = async (id, u) => { await S.canSeeBranch(u, id); await branchRow(id);
  if (!(await one('SELECT id FROM branch_departments WHERE branch_id = :b', { b: id }))) for (const n of ['Administration', 'Operations', 'Finance', 'Customer Support']) await ex('INSERT INTO branch_departments (branch_id, name, status, created_at, updated_at) VALUES (:b,:n,:s,:t,:t)', { b: id, n, s: 'Active', t: now() });
  return (await q("SELECT d.*, (SELECT name FROM users WHERE id = d.head_user_id) head_name, (SELECT COUNT(*) FROM branch_employee_assignments a WHERE a.department_id = d.id AND a.status = 'Active') employees FROM branch_departments d WHERE d.branch_id = :i ORDER BY d.name", { i: id })).map((d) => ({ ...d, employees: num(d.employees) })); };
S.departmentSave = async (id, b, u, deptId) => {
  need(u, 'manage_departments'); await S.canSeeBranch(u, id); await branchRow(id); const name = str(b.name, 120); if (!name) throw fail(422, 'Department name is required.', { name: 'Required' });
  if (await one('SELECT id FROM branch_departments WHERE branch_id = :b AND LOWER(name) = LOWER(:n) AND id != :i', { b: id, n: name, i: deptId || 0 })) throw fail(422, 'This branch already has a department with that name.', { name: 'Duplicate' });
  if (b.head_user_id && !(await one('SELECT id FROM users WHERE id = :i AND is_active = :a', { i: b.head_user_id, a: true }))) throw fail(422, 'Unknown department head.', { head_user_id: 'Unknown user' });
  const status = ['Active', 'Disabled'].includes(b.status) ? b.status : 'Active';
  if (deptId) {
    const old = await one('SELECT * FROM branch_departments WHERE id = :d AND branch_id = :b', { d: deptId, b: id }); if (!old) throw fail(404, 'Department not found.');
    if (status === 'Disabled' && old.status !== 'Disabled') await S.guardDisable(id, deptId, b.reassign_to);
    await tx(async (t) => { await ex('UPDATE branch_departments SET name=:n, head_user_id=:h, description=:d, status=:s, updated_at=:t WHERE id=:i', { n: name, h: b.head_user_id || null, d: str(b.description, 1000), s: status, t: now(), i: deptId }, t); await audit(u, status !== old.status ? (status === 'Disabled' ? 'department.disabled' : 'department.enabled') : 'department.updated', 'department', deptId, id, { name, status }, null, t); await notify('branch_config_updated', 'info', 'Department updated: ' + name, null, id, t); });
  } else await tx(async (t) => { await ex('INSERT INTO branch_departments (branch_id, name, head_user_id, description, status, created_at, updated_at) VALUES (:b,:n,:h,:d,\'Active\',:t,:t)', { b: id, n: name, h: b.head_user_id || null, d: str(b.description, 1000), t: now() }, t); await audit(u, 'department.created', 'department', null, id, { name }, null, t); });
  return S.departments(id, u);
};
/** A department with active employees can only be disabled when they are reassigned to another active department of the branch. */
S.guardDisable = async (branchId, deptId, reassignTo) => {
  const active = await q("SELECT id FROM branch_employee_assignments WHERE department_id = :d AND status = 'Active'", { d: deptId }); if (!active.length) return;
  if (!reassignTo) throw fail(409, `This department has ${active.length} active employee(s). Choose a department to reassign them to before disabling it.`, { reassign_to: 'Required' });
  const t = await one("SELECT id FROM branch_departments WHERE id = :t AND branch_id = :b AND status = 'Active' AND id != :d", { t: reassignTo, b: branchId, d: deptId }); if (!t) throw fail(422, 'Reassignment department is invalid.', { reassign_to: 'Invalid' });
  await ex('UPDATE branch_employee_assignments SET department_id = :t, updated_at = :n WHERE department_id = :d AND status = \'Active\'', { t: reassignTo, d: deptId, n: now() });
};

// ── employee assignments ─────────────────────────────────────────────────────
const EMP_SQL = `SELECT a.*, COALESCE(u.name, e.name) employee_name, u.email employee_email, u.phone employee_phone, u.role user_role, d.name department, b.name branch, b.ref branch_ref, (SELECT name FROM users WHERE id = a.reporting_manager_user_id) manager_name
  FROM branch_employee_assignments a JOIN branches b ON b.id = a.branch_id LEFT JOIN users u ON u.id = a.user_id LEFT JOIN employees e ON e.id = a.employee_id LEFT JOIN branch_departments d ON d.id = a.department_id`;
S.employees = async (id, qs, u) => {
  await S.canSeeBranch(u, id); const w = ['a.branch_id = :b']; const rep = { b: id };
  if (qs.status) { w.push('a.status = :s'); rep.s = qs.status; } else if (!qs.all) w.push("a.status = 'Active'"); if (qs.department_id) { w.push('a.department_id = :d'); rep.d = qs.department_id; }
  if (qs.search) { w.push('(LOWER(COALESCE(u.name, e.name)) LIKE :q)'); rep.q = `%${String(qs.search).toLowerCase()}%`; }
  return q(`${EMP_SQL} WHERE ${w.join(' AND ')} ORDER BY a.id DESC`, rep);
};
S.assignmentList = async (qs, u) => { need(u, 'view_directory'); const sc = await S.scopeOf(u); const w = [scopeSql(sc, 'a.branch_id')]; const rep = {}; if (qs.branch_id) { w.push('a.branch_id = :b'); rep.b = qs.branch_id; } if (qs.region_id) { w.push('b.region_id = :r'); rep.r = qs.region_id; } if (qs.status) { w.push('a.status = :s'); rep.s = qs.status; } else w.push("a.status = 'Active'"); if (qs.department_id) { w.push('a.department_id = :d'); rep.d = qs.department_id; } if (qs.search) { w.push('LOWER(COALESCE(u.name, e.name)) LIKE :q'); rep.q = `%${String(qs.search).toLowerCase()}%`; } return q(`${EMP_SQL} WHERE ${w.join(' AND ')} ORDER BY b.name, employee_name LIMIT 500`, rep); };
const assignInput = async (id, b, edit) => {
  const e = {}; let user = null; let emp = null;
  if (!edit) {
    if (b.user_id) { user = await one('SELECT id, name, role FROM users WHERE id = :i AND is_active = :a', { i: b.user_id, a: true }); if (!user || !Access.ROLES[user.role] || ['shipper', 'transporter'].includes(user.role)) e.user_id = 'Select an existing staff user'; }
    else if (b.employee_id) { emp = await one('SELECT id, name FROM employees WHERE id = :i AND deleted_at IS NULL', { i: b.employee_id }); if (!emp) e.employee_id = 'Unknown employee'; }
    else e.user_id = 'Select an employee';
  }
  if (!str(b.role) || !S.ROLES.includes(b.role)) e.role = 'Select a valid role';
  if (b.department_id && !(await one("SELECT id FROM branch_departments WHERE id = :d AND branch_id = :b AND status = 'Active'", { d: b.department_id, b: id }))) e.department_id = 'Department is not an active department of this branch';
  if (!b.department_id) e.department_id = 'Required';
  if (b.reporting_manager_user_id && !(await one('SELECT id FROM users WHERE id = :i', { i: b.reporting_manager_user_id }))) e.reporting_manager_user_id = 'Unknown user';
  if (b.employment_type && !S.EMP_TYPES.includes(b.employment_type)) e.employment_type = 'Invalid';
  const start = str(b.start_date, 10) || ymd(now()); const end = str(b.end_date, 10); if (end && end < start) e.end_date = 'End date is before start date';
  if (Object.keys(e).length) throw fail(422, 'Please correct the highlighted fields.', e);
  return { user, emp, start, end };
};
/** Keep manager columns + the user's portal access in step with the active assignments. */
const syncAccess = async (userId, t) => {
  if (!userId) return; const u = await one('SELECT id, role FROM users WHERE id = :i', { i: userId }, t); if (!u) return;
  const p = await one("SELECT branch_id FROM branch_employee_assignments WHERE user_id = :u AND status = 'Active' AND is_primary = :p ORDER BY id DESC", { u: userId, p: true }, t);
  if (u.role === 'branch_manager' || p) await ex('UPDATE users SET branch_id = :b WHERE id = :i', { b: p ? p.branch_id : null, i: userId }, t);
};
S.assign = async (id, b, u) => {
  need(u, 'assign_employees'); await S.canSeeBranch(u, id); const br = await branchRow(id); if (['Permanently Closed', 'Suspended'].includes(br.status)) throw fail(409, `Employees cannot be assigned to a ${br.status.toLowerCase()} branch.`);
  const { user, emp, start, end } = await assignInput(id, b);
  const primary = b.is_primary === undefined ? true : (b.is_primary === true || b.is_primary === 'true');
  const dupe = await one("SELECT id FROM branch_employee_assignments WHERE branch_id = :b AND status = 'Active' AND (user_id = :u OR employee_id = :e)", { b: id, u: user ? user.id : 0, e: emp ? emp.id : 0 }); if (dupe) throw fail(409, 'This employee is already assigned to this branch. Use change department or transfer instead.');
  if (primary) { const p = await one("SELECT a.id, b.name FROM branch_employee_assignments a JOIN branches b ON b.id = a.branch_id WHERE a.status = 'Active' AND a.is_primary = :p AND (a.user_id = :u OR a.employee_id = :e)", { p: true, u: user ? user.id : 0, e: emp ? emp.id : 0 }); if (p) throw fail(409, `This employee already has a primary assignment at ${p.name}. Transfer them, or assign this branch as an additional (non-primary) branch.`); }
  const aid = await tx(async (t) => {
    await ex('INSERT INTO branch_employee_assignments (branch_id, department_id, user_id, employee_id, designation, role, reporting_manager_user_id, employment_type, joined_on, start_date, end_date, status, is_primary, created_by, created_at, updated_at) VALUES (:b,:d,:u,:e,:des,:r,:m,:et,:j,:s,:en,\'Active\',:p,:c,:n,:n)', { b: id, d: b.department_id, u: user ? user.id : null, e: emp ? emp.id : null, des: str(b.designation, 80) || b.role, r: b.role, m: b.reporting_manager_user_id || null, et: b.employment_type || 'Full-time', j: str(b.joined_on, 10), s: start, en: end, p: primary, c: u.id, n: now() }, t);
    const row = await one('SELECT id FROM branch_employee_assignments WHERE branch_id = :b ORDER BY id DESC', { b: id }, t); await ex('UPDATE branch_employee_assignments SET ref = :r WHERE id = :i', { r: 'ASG-' + String(row.id).padStart(6, '0'), i: row.id }, t);
    if (user) await roleEffects(id, user, b.role, u, t);
    await syncAccess(user ? user.id : null, t); await audit(u, 'employee.assigned', 'assignment', row.id, id, { employee: user ? user.name : emp.name, role: b.role, department_id: b.department_id, primary }, null, t); await notify('employee_assigned', 'info', 'Employee assigned: ' + (user ? user.name : emp.name), b.role + ' at ' + br.name, id, t); return row.id;
  });
  return one(`${EMP_SQL} WHERE a.id = :i`, { i: aid });
};
/** Branch / Regional Manager roles update the branch's manager columns and grant the branch_manager portal role when needed. */
const roleEffects = async (branchId, user, role, u, t) => {
  if (role === 'Branch Manager') { await ex('UPDATE branches SET manager_user_id = :m WHERE id = :b', { m: user.id, b: branchId }, t); await audit(u, 'branch.manager_assigned', 'branch', branchId, branchId, { user_id: user.id }, null, t); }
  if (role === 'Regional Manager') await ex('UPDATE branches SET regional_manager_user_id = :m WHERE id = :b', { m: user.id, b: branchId }, t);
  if (role === 'Operations Manager') await ex('UPDATE branches SET ops_manager_user_id = :m WHERE id = :b', { m: user.id, b: branchId }, t);
  if (['Branch Manager', 'Regional Manager'].includes(role) && !GLOBAL_ROLES.includes(user.role) && user.role !== 'branch_manager') { await ex("UPDATE users SET role = 'branch_manager' WHERE id = :i", { i: user.id }, t); await audit(u, 'user.role_granted', 'user', user.id, branchId, { from: user.role, to: 'branch_manager' }, null, t); }
};
const getAssignment = async (id, aid) => { const a = await one(`${EMP_SQL} WHERE a.id = :a AND a.branch_id = :b`, { a: aid, b: id }); if (!a) throw fail(404, 'Assignment not found.'); return a; };
S.assignmentUpdate = async (id, aid, b, u) => {
  need(u, 'assign_employees'); await S.canSeeBranch(u, id); const old = await getAssignment(id, aid); if (old.status !== 'Active') throw fail(409, 'Only active assignments can be changed.');
  await assignInput(id, { ...b, role: b.role || old.role, department_id: b.department_id || old.department_id }, true);
  const role = b.role || old.role; const dept = b.department_id || old.department_id;
  await tx(async (t) => {
    await ex('UPDATE branch_employee_assignments SET department_id=:d, role=:r, designation=:des, reporting_manager_user_id=:m, employment_type=:et, end_date=:en, updated_at=:n WHERE id=:i', { d: dept, r: role, des: str(b.designation, 80) || old.designation, m: b.reporting_manager_user_id === undefined ? old.reporting_manager_user_id : b.reporting_manager_user_id || null, et: b.employment_type || old.employment_type, en: b.end_date === undefined ? old.end_date : str(b.end_date, 10), n: now(), i: aid }, t);
    if (old.user_id && role !== old.role) await roleEffects(id, { id: old.user_id, role: old.user_role }, role, u, t);
    await audit(u, String(dept) !== String(old.department_id) ? 'employee.department_changed' : 'employee.updated', 'assignment', aid, id, { from_department: old.department_id, to_department: dept, role }, null, t);
  });
  return getAssignment(id, aid);
};
S.transfer = async (id, aid, b, u) => {
  need(u, 'transfer_employees'); await S.canSeeBranch(u, id); const old = await getAssignment(id, aid); if (old.status !== 'Active') throw fail(409, 'Only an active assignment can be transferred.');
  const to = Number(b.to_branch_id); if (!to || to === Number(id)) throw fail(422, 'Choose a different destination branch.', { to_branch_id: 'Invalid' });
  await S.canSeeBranch(u, to).catch(() => { throw fail(403, 'You are not authorised for the destination branch.'); });
  const dest = await branchRow(to).catch(() => { throw fail(422, 'Destination branch not found.', { to_branch_id: 'Invalid' }); }); if (!S.OPERATIONAL.includes(dest.status) && dest.status !== 'Pending Approval') throw fail(409, `Destination branch is ${dest.status}.`);
  if (!b.department_id || !(await one("SELECT id FROM branch_departments WHERE id = :d AND branch_id = :b AND status = 'Active'", { d: b.department_id, b: to }))) throw fail(422, 'Choose an active department of the destination branch.', { department_id: 'Invalid' });
  const eff = str(b.effective_date, 10) || ymd(now());
  const nid = await tx(async (t) => {
    await ex("UPDATE branch_employee_assignments SET status = 'Transferred', end_date = :e, end_reason = :r, updated_at = :n WHERE id = :i", { e: eff, r: 'Transferred to ' + dest.name + (b.reason ? ': ' + b.reason : ''), n: now(), i: aid }, t);
    if (old.role === 'Branch Manager') await ex('UPDATE branches SET manager_user_id = NULL WHERE id = :b AND manager_user_id = :u', { b: id, u: old.user_id || 0 }, t);
    await ex('INSERT INTO branch_employee_assignments (branch_id, department_id, user_id, employee_id, designation, role, reporting_manager_user_id, employment_type, joined_on, start_date, status, is_primary, created_by, created_at, updated_at) VALUES (:b,:d,:u,:e,:des,:r,:m,:et,:j,:s,\'Active\',:p,:c,:n,:n)', { b: to, d: b.department_id, u: old.user_id, e: old.employee_id, des: old.designation, r: b.role && S.ROLES.includes(b.role) ? b.role : old.role, m: b.reporting_manager_user_id || null, et: old.employment_type, j: old.joined_on, s: eff, p: old.is_primary, c: u.id, n: now() }, t);
    const row = await one('SELECT id FROM branch_employee_assignments WHERE branch_id = :b ORDER BY id DESC', { b: to }, t); await ex('UPDATE branch_employee_assignments SET ref = :r WHERE id = :i', { r: 'ASG-' + String(row.id).padStart(6, '0'), i: row.id }, t);
    if (old.user_id) await roleEffects(to, { id: old.user_id, role: old.user_role }, b.role && S.ROLES.includes(b.role) ? b.role : old.role, u, t);
    await syncAccess(old.user_id, t);
    await audit(u, 'employee.transferred', 'assignment', row.id, id, { from_branch: id, to_branch: to, employee: old.employee_name, from_assignment: aid }, null, t); await audit(u, 'employee.transferred_in', 'assignment', row.id, to, { from_branch: id, employee: old.employee_name }, null, t);
    await notify('employee_transferred', 'info', 'Employee transferred: ' + old.employee_name, old.branch + ' → ' + dest.name, to, t); return row.id;
  });
  return one(`${EMP_SQL} WHERE a.id = :i`, { i: nid });
};
S.removeAssignment = async (id, aid, b, u) => {
  need(u, 'assign_employees'); await S.canSeeBranch(u, id); const old = await getAssignment(id, aid); if (old.status !== 'Active') throw fail(409, 'This assignment is already ended.');
  await tx(async (t) => { await ex("UPDATE branch_employee_assignments SET status = 'Ended', end_date = :e, end_reason = :r, updated_at = :n WHERE id = :i", { e: ymd(now()), r: str(b.reason) || 'Removed', n: now(), i: aid }, t);
    if (old.role === 'Branch Manager') await ex('UPDATE branches SET manager_user_id = NULL WHERE id = :b AND manager_user_id = :u', { b: id, u: old.user_id || 0 }, t);
    await syncAccess(old.user_id, t); await audit(u, 'employee.removed', 'assignment', aid, id, { employee: old.employee_name, reason: b.reason }, null, t); });
  return { removed: true };
};
S.employeeHistory = async (id, aid, u) => { await S.canSeeBranch(u, id); const a = await getAssignment(id, aid); return q(`${EMP_SQL} WHERE ((a.user_id IS NOT NULL AND a.user_id = :u) OR (a.employee_id IS NOT NULL AND a.employee_id = :e)) ORDER BY a.id DESC`, { u: a.user_id || 0, e: a.employee_id || 0 }); };
S.hierarchy = async (id, u) => { await S.canSeeBranch(u, id); const rows = await S.employees(id, {}, u); const byUser = new Map(rows.filter((r) => r.user_id).map((r) => [Number(r.user_id), r])); return rows.map((r) => ({ ...r, reports_to: r.manager_name, level: r.reporting_manager_user_id && byUser.has(Number(r.reporting_manager_user_id)) ? 1 : 0 })); };
S.deptEmployees = async (id, did, u) => { await S.canSeeBranch(u, id); return S.employees(id, { department_id: did }, u); };

// ── targets & performance ───────────────────────────────────────────────────────
const periodDates = (type, start) => {
  const s = new Date(start + 'T00:00:00Z'); const e = new Date(s);
  if (type === 'Daily') e.setUTCDate(e.getUTCDate()); else if (type === 'Weekly') e.setUTCDate(e.getUTCDate() + 6); else { const m = { Monthly: 1, Quarterly: 3, 'Half-Yearly': 6, Annual: 12 }[type]; e.setUTCMonth(e.getUTCMonth() + m); e.setUTCDate(e.getUTCDate() - 1); }
  return ymd(e);
};
/** Actual result of a category for a branch over [from, to] computed from live operational + financial rows. */
S.actual = async (cat, branchId, from, to) => {
  const rep = { b: branchId, f: from, t: to + ' 23:59:59' }; const d = { f: from, t: to };
  switch (cat) {
    case 'Revenue Target': return num((await one('SELECT COALESCE(SUM(x.amount),0) v FROM invoices x JOIN branches b ON b.id = x.branch_id WHERE x.branch_id = :b AND x.deleted_at IS NULL AND COALESCE(x.currency, b.currency) = b.currency AND x.issued_on >= :f AND x.issued_on <= :t', { b: branchId, ...d })).v);
    case 'Booking Target': return num((await one("SELECT COUNT(*) v FROM bookings WHERE COALESCE(responsible_branch_id, branch_id) = :b AND deleted_at IS NULL AND status != 'Cancelled' AND created_at >= :f AND created_at <= :t", rep)).v);
    case 'Shipment Target': return num((await one("SELECT COUNT(*) v FROM shipments WHERE branch_id = :b AND deleted_at IS NULL AND status != 'Cancelled' AND created_at >= :f AND created_at <= :t", rep)).v);
    case 'Customer Acquisition Target': return num((await one('SELECT COUNT(*) v FROM customers WHERE branch_id = :b AND deleted_at IS NULL AND created_at >= :f AND created_at <= :t', rep)).v);
    case 'Transport Operations Target': return num((await one("SELECT COUNT(*) v FROM dispatches d JOIN shipments s ON s.id = d.shipment_id WHERE s.branch_id = :b AND d.completed_at IS NOT NULL AND d.completed_at >= :f AND d.completed_at <= :t", rep)).v);
    case 'Warehouse Operations Target': return num((await one('SELECT COUNT(*) v FROM wms_movements m JOIN warehouses w ON w.id = m.warehouse_id WHERE w.branch_id = :b AND m.deleted_at IS NULL AND m.created_at >= :f AND m.created_at <= :t', rep)).v);
    case 'On-Time Delivery Target': { const r = await one("SELECT COUNT(*) n, SUM(CASE WHEN eta IS NULL OR delivered_at <= eta THEN 1 ELSE 0 END) ok FROM shipments WHERE branch_id = :b AND deleted_at IS NULL AND status = 'Delivered' AND delivered_at >= :f AND delivered_at <= :t", rep); return num(r.n) ? Math.round((num(r.ok) / num(r.n)) * 1000) / 10 : 0; }
    case 'Customer Satisfaction Target': return Math.round(num((await one("SELECT AVG(customer_rating) v FROM shipments WHERE branch_id = :b AND deleted_at IS NULL AND customer_rating IS NOT NULL AND created_at >= :f AND created_at <= :t", rep)).v) * 100) / 100;
    case 'Cost Reduction Target': {
      const days = Math.round((new Date(to) - new Date(from)) / 86400000) + 1; const pf = ymd(new Date(new Date(from) - days * 86400000)); const pt = ymd(new Date(new Date(from) - 86400000));
      const cur = await S.expenseTotal(branchId, from, to); const prev = await S.expenseTotal(branchId, pf, pt); return prev > 0 ? Math.round(((prev - cur) / prev) * 1000) / 10 : 0;
    }
    default: return 0;
  }
};
S.expenseTotal = async (branchId, from, to) => num((await one("SELECT COALESCE(SUM(x.amount),0) v FROM expenses x JOIN branches b ON b.id = x.branch_id WHERE x.branch_id = :b AND x.deleted_at IS NULL AND COALESCE(x.currency, b.currency) = b.currency AND x.status IN ('Approved','Paid') AND x.spent_on >= :f AND x.spent_on <= :t", { b: branchId, f: from, t: to })).v);
const targetStatus = (t, actual) => {
  const today = ymd(now()); const tv = num(t.target_value); const pct = tv > 0 ? (actual / tv) * 100 : 0;
  if (t.approval_status !== 'Approved') return t.approval_status; if (today < ymd(t.start_date)) return 'Not Started'; if (pct >= 100) return 'Achieved';
  if (today > ymd(t.end_date)) return 'Missed'; const total = (new Date(ymd(t.end_date)) - new Date(ymd(t.start_date))) / 86400000 + 1; const el = ((new Date(today) - new Date(ymd(t.start_date))) / 86400000 + 1) / total * 100;
  return pct >= el * 0.9 ? 'On Track' : pct >= el * 0.6 ? 'At Risk' : 'Behind';
};
const TSQL = 'SELECT t.*, b.name branch, b.ref branch_ref, b.region_id b_region_id, r.name region, d.name department, (SELECT name FROM users WHERE id = t.manager_user_id) manager_name FROM branch_targets t JOIN branches b ON b.id = t.branch_id LEFT JOIN regions r ON r.id = b.region_id LEFT JOIN branch_departments d ON d.id = t.department_id WHERE t.deleted_at IS NULL AND t.category IS NOT NULL';
/** Adds achievement, previous period, growth, status; fires a one-off achievement alert for approved targets. */
S.measure = async (t, alert = true) => {
  const from = ymd(t.start_date); const to = ymd(t.end_date); const actual = await S.actual(t.category, t.branch_id, from, to); const tv = num(t.target_value);
  const days = Math.round((new Date(to) - new Date(from)) / 86400000) + 1; const pf = ymd(new Date(new Date(from) - days * 86400000)); const pt = ymd(new Date(new Date(from) - 86400000));
  const prev = await S.actual(t.category, t.branch_id, pf, pt); const status = targetStatus(t, actual);
  if (alert && status === 'Achieved' && !t.alerted && t.approval_status === 'Approved') { await ex('UPDATE branch_targets SET alerted = :a WHERE id = :i', { a: true, i: t.id }); await notify('target_achieved', 'success', 'Target achieved: ' + t.name, `${t.branch} reached ${actual} / ${tv} ${t.unit}`, t.branch_id); }
  return { ...t, id: Number(t.id), target_value: tv, actual, remaining: Math.max(0, Math.round((tv - actual) * 100) / 100), pct: tv > 0 ? Math.round((actual / tv) * 1000) / 10 : 0, previous: prev, growth: prev > 0 ? Math.round(((actual - prev) / prev) * 1000) / 10 : null, status };
};
S.targetList = async (qs, u, branchId) => {
  need(u, 'view_operational'); const sc = await S.scopeOf(u); const w = [scopeSql(sc, 't.branch_id')]; const rep = {};
  if (branchId || qs.branch_id) { const bid = branchId || qs.branch_id; await S.canSeeBranch(u, bid); w.push('t.branch_id = :b'); rep.b = bid; }
  if (qs.region_id) { w.push('b.region_id = :r'); rep.r = qs.region_id; } if (qs.category) { w.push('t.category = :c'); rep.c = qs.category; } if (qs.period_type) { w.push('t.period_type = :p'); rep.p = qs.period_type; } if (qs.approval_status) { w.push('t.approval_status = :a'); rep.a = qs.approval_status; }
  const rows = await q(`${TSQL} AND ${w.join(' AND ')} ORDER BY t.start_date DESC, t.id DESC LIMIT 300`, rep);
  const out = []; for (const t of rows) out.push(await S.measure(t)); return out;
};
const targetInput = async (id, b, old) => {
  const e = {}; const category = b.category || old?.category; if (!S.CATEGORIES[category]) e.category = 'Select a valid category';
  const ptype = b.period_type || old?.period_type; if (!S.PERIODS.includes(ptype)) e.period_type = 'Select a valid period';
  const start = str(b.start_date, 10) || (old && ymd(old.start_date)); if (!start || !/^\d{4}-\d{2}-\d{2}$/.test(start)) e.start_date = 'Valid start date required';
  const tv = Number(b.target_value ?? old?.target_value); if (!Number.isFinite(tv) || tv <= 0) e.target_value = 'Target value must be greater than zero';
  if (category === 'On-Time Delivery Target' && tv > 100) e.target_value = 'A percentage cannot exceed 100';
  const name = str(b.name, 190) || old?.name || (category ? category : null); if (!name) e.name = 'Required';
  if (b.department_id && !(await one('SELECT id FROM branch_departments WHERE id = :d AND branch_id = :b', { d: b.department_id, b: id }))) e.department_id = 'Department does not belong to this branch';
  if (b.manager_user_id && !(await one('SELECT id FROM users WHERE id = :i AND is_active = :a', { i: b.manager_user_id, a: true }))) e.manager_user_id = 'Unknown user';
  if (Object.keys(e).length) throw fail(422, 'Please correct the highlighted fields.', e);
  const end = str(b.end_date, 10) || periodDates(ptype, start); if (end < start) throw fail(422, 'End date is before the start date.', { end_date: 'Invalid' });
  return { category, ptype, start, end, tv, name, unit: S.CATEGORIES[category] === 'currency' ? (await one('SELECT currency FROM branches WHERE id = :i', { i: id })).currency || 'XAF' : S.CATEGORIES[category] };
};
S.targetCreate = async (id, b, u) => {
  need(u, 'manage_targets'); await S.canSeeBranch(u, id); const br = await branchRow(id); if (!S.OPERATIONAL.includes(br.status)) throw fail(409, `Targets can only be set for operational branches (this branch is ${br.status}).`);
  const d = await targetInput(id, b); const allow = b.allow_duplicate === true || b.allow_duplicate === 'true';
  const dup = await one('SELECT id, ref FROM branch_targets WHERE branch_id = :b AND category = :c AND period_type = :p AND start_date = :s AND deleted_at IS NULL', { b: id, c: d.category, p: d.ptype, s: d.start });
  if (dup && !allow) throw fail(409, `A target for this metric and period already exists for this branch${dup.ref ? ' (' + dup.ref + ')' : ''}. Edit it, pick a different start date, or tick "Allow duplicate target".`);
  const status = S.can(u, 'approve_targets') ? 'Approved' : 'Pending';
  const rev = status === 'Approved' && d.category === 'Revenue Target' ? d.tv : 0; const shp = status === 'Approved' && d.category === 'Shipment Target' ? Math.round(d.tv) : 0;
  const tid = await tx(async (t) => {
    await ex('INSERT INTO branch_targets (branch_id, region_id, period, revenue_target, shipments_target, name, category, period_type, start_date, end_date, target_value, unit, department_id, manager_user_id, approval_status, revision, approved_by, approved_at, allow_duplicate, created_by, created_at, updated_at) VALUES (:b,:r,:per,:rev,:shp,:n,:c,:pt,:s,:e,:tv,:un,:d,:m,:st,1,:ab,:aa,:al,:u,:now,:now)', { b: id, r: br.region_id, per: d.start.slice(0, 7), rev, shp, n: d.name, c: d.category, pt: d.ptype, s: d.start, e: d.end, tv: d.tv, un: d.unit, d: b.department_id || null, m: b.manager_user_id || null, st: status, ab: status === 'Approved' ? u.id : null, aa: status === 'Approved' ? now() : null, al: allow, u: u.id, now: now() }, t);
    const row = await one('SELECT id FROM branch_targets WHERE branch_id = :b ORDER BY id DESC', { b: id }, t); await ex('UPDATE branch_targets SET ref = :r WHERE id = :i', { r: 'TGT-' + String(row.id).padStart(6, '0'), i: row.id }, t);
    await ex('INSERT INTO branch_target_history (target_id, revision, snapshot, reason, changed_by, created_at, updated_at) VALUES (:t,1,:s,\'Created\',:u,:n,:n)', { t: row.id, s: JSON.stringify({ ...d, department_id: b.department_id, manager_user_id: b.manager_user_id, status }), u: u.id, n: now() }, t);
    await audit(u, 'target.created', 'target', row.id, id, { name: d.name, value: d.tv, status }, null, t);
    if (b.manager_user_id) await notify('target_assigned', 'info', 'Target assigned: ' + d.name, `${d.tv} ${d.unit} for ${br.name}`, id, t);
    return row.id;
  });
  return S.measure(await one(`${TSQL} AND t.id = :i`, { i: tid }), true);
};
const targetRow = async (tid, u) => { if (!/^\d+$/.test(String(tid))) throw fail(404, 'Target not found.'); const t = await one(`${TSQL} AND t.id = :i`, { i: tid }); if (!t) throw fail(404, 'Target not found.'); await S.canSeeBranch(u, t.branch_id); return t; };
S.targetUpdate = async (tid, b, u) => {
  need(u, 'manage_targets'); const old = await targetRow(tid, u); const d = await targetInput(old.branch_id, b, old);
  const dup = await one('SELECT id FROM branch_targets WHERE branch_id = :b AND category = :c AND period_type = :p AND start_date = :s AND deleted_at IS NULL AND id != :i', { b: old.branch_id, c: d.category, p: d.ptype, s: d.start, i: tid }); if (dup && !old.allow_duplicate) throw fail(409, 'Another target for this metric and period already exists.');
  const rev = old.revision + 1; const status = S.can(u, 'approve_targets') ? old.approval_status : 'Pending';
  await tx(async (t) => {
    await ex('INSERT INTO branch_target_history (target_id, revision, snapshot, reason, changed_by, created_at, updated_at) VALUES (:t,:r,:s,:re,:u,:n,:n)', { t: tid, r: old.revision, s: JSON.stringify({ name: old.name, category: old.category, period_type: old.period_type, start: ymd(old.start_date), end: ymd(old.end_date), value: num(old.target_value), unit: old.unit, status: old.approval_status }), re: str(b.reason) || 'Revised', u: u.id, n: now() }, t);
    await ex('UPDATE branch_targets SET name=:n, category=:c, period_type=:pt, start_date=:s, end_date=:e, target_value=:tv, unit=:un, period=:per, revenue_target=:rev, shipments_target=:shp, department_id=:d, manager_user_id=:m, revision=:r, approval_status=:st, alerted=:al, updated_at=:now WHERE id=:i', { n: d.name, c: d.category, pt: d.ptype, s: d.start, e: d.end, tv: d.tv, un: d.unit, per: d.start.slice(0, 7), rev: status === 'Approved' && d.category === 'Revenue Target' ? d.tv : 0, shp: status === 'Approved' && d.category === 'Shipment Target' ? Math.round(d.tv) : 0, d: b.department_id === undefined ? old.department_id : b.department_id || null, m: b.manager_user_id === undefined ? old.manager_user_id : b.manager_user_id || null, r: rev, st: status, al: false, now: now(), i: tid }, t);
    await audit(u, 'target.revised', 'target', tid, old.branch_id, { revision: rev, value: d.tv }, null, t);
    if (b.manager_user_id && String(b.manager_user_id) !== String(old.manager_user_id)) await notify('target_assigned', 'info', 'Target assigned: ' + d.name, old.branch, old.branch_id, t);
  });
  return S.measure(await targetRow(tid, u), false);
};
S.targetApprove = async (tid, b, u) => {
  need(u, 'approve_targets'); const t = await targetRow(tid, u); if (t.approval_status === 'Approved') throw fail(409, 'This target is already approved.');
  const reject = b && (b.reject === true || b.reject === 'true'); if (reject && !str(b.reason)) throw fail(422, 'A rejection reason is required.', { reason: 'Required' });
  await ex('UPDATE branch_targets SET approval_status = :s, approved_by = :u, approved_at = :n, revenue_target = :rev, shipments_target = :shp WHERE id = :i', { s: reject ? 'Rejected' : 'Approved', u: u.id, n: now(), i: tid, rev: !reject && t.category === 'Revenue Target' ? num(t.target_value) : 0, shp: !reject && t.category === 'Shipment Target' ? Math.round(num(t.target_value)) : 0 }); await audit(u, reject ? 'target.rejected' : 'target.approved', 'target', tid, t.branch_id, { reason: b && b.reason }, null);
  return S.measure(await targetRow(tid, u));
};
S.targetHistory = async (tid, u) => { await targetRow(tid, u); return (await q('SELECT h.*, (SELECT name FROM users WHERE id = h.changed_by) by_name FROM branch_target_history h WHERE target_id = :i ORDER BY id DESC', { i: tid })).map((h) => ({ ...h, snapshot: js(h.snapshot) })); };
/** Daily / monthly series of one target's measure inside its period. */
S.trackTarget = async (tid, qs, u) => {
  const t = await targetRow(tid, u); const mode = qs.by === 'month' ? 'month' : 'day'; const from = ymd(t.start_date); const to = ymd(t.end_date) < ymd(now()) ? ymd(t.end_date) : ymd(now()); const out = [];
  if (to < from) return out; const cur = new Date(from + 'T00:00:00Z'); const end = new Date(to + 'T00:00:00Z'); let n = 0;
  while (cur <= end && n++ < 400) { let a = ymd(cur); let z = a; if (mode === 'month') { const m = new Date(cur); m.setUTCMonth(m.getUTCMonth() + 1); m.setUTCDate(0); z = ymd(m) > to ? to : ymd(m); cur.setUTCMonth(cur.getUTCMonth() + 1, 1); } else cur.setUTCDate(cur.getUTCDate() + 1); out.push({ label: mode === 'month' ? a.slice(0, 7) : a, value: await S.actual(t.category, t.branch_id, a, z) }); }
  return out;
};
S.compare = async (qs, u) => {
  need(u, 'view_operational'); const from = qs.from || ymd(new Date(now().getFullYear(), now().getMonth(), 1)); const to = qs.to || ymd(now()); const sc = await S.scopeOf(u);
  const branches = await q(`SELECT b.id, b.name, b.region_id, r.name region, b.currency FROM branches b LEFT JOIN regions r ON r.id = b.region_id WHERE b.deleted_at IS NULL AND b.status = 'Active' AND ${scopeSql(sc)} ${qs.region_id ? 'AND b.region_id = :r' : ''} ORDER BY b.name`, { r: qs.region_id });
  const cat = S.CATEGORIES[qs.category] ? qs.category : 'Revenue Target'; const rows = [];
  for (const b of branches) { const actual = await S.actual(cat, b.id, from, to); const t = await q("SELECT SUM(target_value) v FROM branch_targets WHERE branch_id = :b AND category = :c AND approval_status = 'Approved' AND deleted_at IS NULL AND start_date <= :to AND end_date >= :f", { b: b.id, c: cat, f: from, to }); rows.push({ branch_id: Number(b.id), branch: b.name, region_id: b.region_id, region: b.region, currency: b.currency, actual, target: num(t[0].v), pct: num(t[0].v) > 0 ? Math.round((actual / num(t[0].v)) * 1000) / 10 : null }); }
  const regions = {}; for (const r of rows) { const k = r.region || 'Unassigned'; const g = regions[k] = regions[k] || { region: k, actual: 0, target: 0, branches: 0, currencies: new Set() }; g.actual += r.actual; g.target += r.target; g.branches++; g.currencies.add(r.currency); }
  return { category: cat, from, to, branches: rows, regions: Object.values(regions).map((g) => ({ region: g.region, actual: Math.round(g.actual * 100) / 100, target: g.target, branches: g.branches, mixed_currency: cat === 'Revenue Target' && g.currencies.size > 1, pct: g.target > 0 ? Math.round((g.actual / g.target) * 1000) / 10 : null })) };
};
S.performance = async (id, qs, u) => { need(u, 'view_operational'); await S.canSeeBranch(u, id); const targets = await S.targetList(qs, u, id); const approved = targets.filter((t) => t.approval_status === 'Approved'); return { targets, summary: { total: approved.length, achieved: approved.filter((t) => t.status === 'Achieved').length, at_risk: approved.filter((t) => ['At Risk', 'Behind', 'Missed'].includes(t.status)).length, avg_pct: approved.length ? Math.round(approved.reduce((s, t) => s + t.pct, 0) / approved.length * 10) / 10 : 0 } }; };
S.performanceHistory = async (id, u) => { need(u, 'view_operational'); await S.canSeeBranch(u, id); const rows = await q('SELECT t.*, b.name branch, NULL region, NULL department, NULL manager_name FROM branch_targets t JOIN branches b ON b.id = t.branch_id WHERE t.branch_id = :b AND t.deleted_at IS NULL AND t.category IS NOT NULL AND t.end_date < :d ORDER BY t.end_date DESC LIMIT 60', { b: id, d: ymd(now()) }); const out = []; for (const t of rows) out.push(await S.measure(t, false)); return out; };
S.regionPerformance = async (id, qs, u) => {
  need(u, 'view_operational'); await S.canSeeRegion(u, id); const from = qs.from || ymd(new Date(now().getFullYear(), now().getMonth(), 1)); const to = qs.to || ymd(now()); const sc = await S.scopeOf(u);
  const brs = await q(`SELECT b.id, b.name, b.currency FROM branches b WHERE b.region_id = :r AND b.deleted_at IS NULL AND ${scopeSql(sc)}`, { r: id }); const cats = {};
  for (const c of Object.keys(S.CATEGORIES)) { if (['On-Time Delivery Target', 'Customer Satisfaction Target', 'Cost Reduction Target'].includes(c)) continue; let a = 0; let tg = 0; const cur = new Set(); for (const b of brs) { a += await S.actual(c, b.id, from, to); tg += num((await one("SELECT SUM(target_value) v FROM branch_targets WHERE branch_id = :b AND category = :c AND approval_status = 'Approved' AND deleted_at IS NULL AND start_date <= :to AND end_date >= :f", { b: b.id, c, f: from, to })).v); cur.add(b.currency); } cats[c] = { actual: Math.round(a * 100) / 100, target: tg, pct: tg > 0 ? Math.round(a / tg * 1000) / 10 : null, mixed_currency: c === 'Revenue Target' && cur.size > 1 }; }
  return { from, to, branches: brs.length, categories: cats, financial: await S.financial({ region_id: id, from, to }, u) };
};

// ── financial + operational reports ─────────────────────────────────────────────
/** Fills branch_id / currency on rows created by modules that don't set them (idempotent). */
S.attribute = async (t) => {
  const run = (sql) => ex(sql, {}, t).catch((e) => { if (!/no such (table|column)|does not exist/i.test(String(e.message))) throw e; });
  await run('UPDATE invoices SET branch_id = COALESCE((SELECT branch_id FROM bookings WHERE bookings.id = invoices.booking_id), (SELECT branch_id FROM shipments WHERE shipments.id = invoices.shipment_id), (SELECT branch_id FROM customers WHERE customers.id = invoices.customer_id)) WHERE branch_id IS NULL');
  await run('UPDATE payments SET branch_id = COALESCE((SELECT branch_id FROM invoices WHERE invoices.id = payments.invoice_id), (SELECT branch_id FROM customers WHERE customers.id = payments.customer_id)) WHERE branch_id IS NULL');
  await run("UPDATE expenses SET branch_id = (SELECT id FROM branches WHERE LOWER(expenses.branch) LIKE LOWER(branches.city) || '%' ORDER BY id LIMIT 1) WHERE branch_id IS NULL AND branch IS NOT NULL");
  await run('UPDATE bookings SET responsible_branch_id = branch_id WHERE responsible_branch_id IS NULL AND branch_id IS NOT NULL');
  // logistics modules inherit the branch of the shipment / booking / order they belong to
  await run('UPDATE dispatches SET branch_id = (SELECT branch_id FROM shipments WHERE shipments.id = dispatches.shipment_id) WHERE branch_id IS NULL');
  await run("UPDATE marketplace_loads SET branch_id = COALESCE((SELECT branch_id FROM bookings WHERE bookings.id = marketplace_loads.booking_id), (SELECT branch_id FROM shipments WHERE shipments.id = marketplace_loads.shipment_id), (SELECT branch_id FROM customers WHERE customers.id = marketplace_loads.customer_id), (SELECT id FROM branches WHERE LOWER(marketplace_loads.origin) LIKE LOWER(branches.city) || '%' ORDER BY id LIMIT 1)) WHERE branch_id IS NULL");
  await run('UPDATE marketplace_awards SET branch_id = COALESCE((SELECT branch_id FROM marketplace_loads WHERE marketplace_loads.id = marketplace_awards.load_id), (SELECT branch_id FROM bookings WHERE bookings.id = marketplace_awards.booking_id)) WHERE branch_id IS NULL');
  for (const tb of ['air_freight_bookings', 'sea_freight_bookings']) await run(`UPDATE ${tb} SET branch_id = COALESCE((SELECT branch_id FROM shipments WHERE shipments.id = ${tb}.shipment_id), (SELECT branch_id FROM bookings WHERE bookings.id = ${tb}.booking_id)) WHERE branch_id IS NULL`);
  await run('UPDATE trade_orders SET branch_id = COALESCE((SELECT branch_id FROM bookings WHERE bookings.id = trade_orders.booking_id), (SELECT branch_id FROM customers WHERE customers.id = trade_orders.customer_id)) WHERE branch_id IS NULL');
  await run('UPDATE ie_freight_bookings SET branch_id = COALESCE((SELECT branch_id FROM shipments WHERE shipments.id = ie_freight_bookings.shipment_id), (SELECT branch_id FROM trade_orders WHERE trade_orders.id = ie_freight_bookings.order_id)) WHERE branch_id IS NULL');
  await run('UPDATE ie_clearances SET branch_id = COALESCE((SELECT branch_id FROM shipments WHERE shipments.id = ie_clearances.shipment_id), (SELECT branch_id FROM trade_orders WHERE trade_orders.id = ie_clearances.order_id)) WHERE branch_id IS NULL');
  // money rows that still have no branch fall back to the head-office branch so they are never invisible
  const hq = await one('SELECT id FROM branches WHERE is_hq = :h AND deleted_at IS NULL ORDER BY id LIMIT 1', { h: true }, t);
  if (hq) {
    for (const tb of ['invoices', 'expenses']) await ex(`UPDATE ${tb} SET branch_id = :h WHERE branch_id IS NULL`, { h: hq.id }, t);
    await ex('UPDATE payments SET branch_id = COALESCE((SELECT branch_id FROM invoices WHERE invoices.id = payments.invoice_id), :h) WHERE branch_id IS NULL', { h: hq.id }, t);
  }
  for (const tb of ['invoices', 'payments', 'expenses']) await run(`UPDATE ${tb} SET currency = (SELECT currency FROM branches WHERE branches.id = ${tb}.branch_id) WHERE currency IS NULL AND branch_id IS NOT NULL`);
  await S.normalizeLegacyTargets(t);
};
/** Targets saved through the old generic form (no category) become monthly Revenue / Shipment targets so they show on the Targets page. */
S.normalizeLegacyTargets = async (t) => {
  const rows = await q('SELECT t.id, t.branch_id, t.period, t.revenue_target, t.shipments_target, b.currency FROM branch_targets t JOIN branches b ON b.id = t.branch_id WHERE t.category IS NULL AND t.deleted_at IS NULL', {}, t);
  for (const r of rows) {
    const start = r.period + '-01'; const e = new Date(start + 'T00:00:00Z'); e.setUTCMonth(e.getUTCMonth() + 1); e.setUTCDate(0); const end = ymd(e);
    const rev = num(r.revenue_target); const shp = num(r.shipments_target); const cat = rev > 0 || shp === 0 ? 'Revenue Target' : 'Shipment Target';
    await ex("UPDATE branch_targets SET category = :c, period_type = 'Monthly', start_date = :s, end_date = :e, target_value = :v, unit = :u, name = :n, approval_status = 'Approved', ref = :ref WHERE id = :i", { c: cat, s: start, e: end, v: cat === 'Revenue Target' ? rev : shp, u: cat === 'Revenue Target' ? r.currency || 'XAF' : 'shipments', n: 'Monthly ' + (cat === 'Revenue Target' ? 'revenue' : 'shipment') + ' target ' + r.period, ref: 'TGT-' + String(r.id).padStart(6, '0'), i: r.id }, t);
    if (rev > 0 && shp > 0) {
      await ex("INSERT INTO branch_targets (branch_id, region_id, period, revenue_target, shipments_target, name, category, period_type, start_date, end_date, target_value, unit, approval_status, revision, allow_duplicate, created_at, updated_at) VALUES (:b, (SELECT region_id FROM branches WHERE id = :b), :p, 0, :v, :n, 'Shipment Target', 'Monthly', :s, :e, :v, 'shipments', 'Approved', 1, :al, :now, :now)", { b: r.branch_id, p: r.period, v: shp, n: 'Monthly shipment target ' + r.period, s: start, e: end, al: true, now: now() }, t);
      await ex('UPDATE branch_targets SET shipments_target = 0 WHERE id = :i', { i: r.id }, t);
    }
  }
};
const range = (qs) => { let from = str(qs.from, 10); let to = str(qs.to, 10); if (qs.fy && /^\d{4}$/.test(String(qs.fy))) { from = qs.fy + '-01-01'; to = qs.fy + '-12-31'; } if (!from) from = ymd(new Date(now().getFullYear(), 0, 1)); if (!to) to = ymd(now()); return { from, to }; };
const branchFilter = async (qs, u, col = 'b.id') => {
  const sc = await S.scopeOf(u); const w = [scopeSql(sc, col)]; const rep = {};
  if (qs.branch_id) { await S.canSeeBranch(u, qs.branch_id); w.push(`${col} = :fb`); rep.fb = qs.branch_id; } if (qs.region_id) { w.push(`${col} IN (SELECT id FROM branches WHERE region_id = :fr)`); rep.fr = qs.region_id; } if (qs.country) { w.push(`${col} IN (SELECT id FROM branches WHERE country = :fc)`); rep.fc = qs.country; }
  return { sql: w.join(' AND '), rep };
};
const BQ = 'b.id IS NOT NULL';
S.financial = async (qs, u) => {
  need(u, 'view_financial'); await S.attribute(); const { from, to } = range(qs); const f = await branchFilter(qs, u, 'x.branch_id'); const rep = { ...f.rep, from, to };
  const inv = await q(`SELECT x.id, x.branch_id, x.amount, x.paid, x.issued_on, x.due_on, COALESCE(x.currency, b.currency) cur FROM invoices x JOIN branches b ON b.id = x.branch_id WHERE x.deleted_at IS NULL AND ${f.sql} AND x.issued_on >= :from AND x.issued_on <= :to`, rep);
  const pay = await q(`SELECT x.id, x.branch_id, x.amount, x.fee, x.paid_on, x.status, COALESCE(x.currency, b.currency) cur FROM payments x JOIN branches b ON b.id = x.branch_id WHERE x.deleted_at IS NULL AND ${f.sql} AND x.paid_on >= :from AND x.paid_on <= :to`, rep);
  const exp = await q(`SELECT x.id, x.branch_id, x.amount, x.category, x.status, x.spent_on, COALESCE(x.currency, b.currency) cur FROM expenses x JOIN branches b ON b.id = x.branch_id WHERE x.deleted_at IS NULL AND ${f.sql} AND x.spent_on >= :from AND x.spent_on <= :to`, rep);
  const vexp = await q(`SELECT x.id, v.branch_id, x.amount, x.expense_date, COALESCE(x.currency, b.currency) cur FROM vehicle_expenses x JOIN vehicles v ON v.id = x.vehicle_id JOIN branches b ON b.id = v.branch_id WHERE x.ledger_expense_id IS NULL AND ${f.sql.replace(/x\.branch_id/g, 'v.branch_id')} AND x.expense_date >= :from AND x.expense_date <= :to`, rep);
  const by = {}; const cur = (c) => (by[c || 'N/A'] = by[c || 'N/A'] || { currency: c || 'N/A', revenue: 0, collected: 0, pending: 0, outstanding_invoices: 0, outstanding_amount: 0, expenses: 0, transport_expenses: 0, warehouse_expenses: 0, employee_expenses: 0, fees: 0, monthly: {}, categories: {} });
  const mo = (g, d, k, v) => { const m = String(d).slice(0, 7); g.monthly[m] = g.monthly[m] || { month: m, revenue: 0, expenses: 0 }; g.monthly[m][k] += v; };
  const today = ymd(now());
  for (const i of inv) { const g = cur(i.cur); const a = num(i.amount); const p = Math.min(num(i.paid), a); g.revenue += a; g.pending += a - p; if (a - p > 0) { g.outstanding_invoices++; g.outstanding_amount += a - p; } mo(g, i.issued_on, 'revenue', a); }
  for (const p of pay) { if (p.status !== 'Success') continue; const g = cur(p.cur); g.collected += num(p.amount); g.fees += num(p.fee); }
  for (const e of exp) { if (!['Approved', 'Paid'].includes(e.status)) continue; const g = cur(e.cur); const a = num(e.amount); g.expenses += a; g.categories[e.category] = (g.categories[e.category] || 0) + a; mo(g, e.spent_on, 'expenses', a); if (COST_TRANSPORT.includes(e.category)) g.transport_expenses += a; if (e.category === 'Warehouse') g.warehouse_expenses += a; if (['Payroll', 'Travel'].includes(e.category)) g.employee_expenses += a; }
  for (const v of vexp) { const g = cur(v.cur); const a = num(v.amount); g.expenses += a; g.transport_expenses += a; g.categories['Vehicle'] = (g.categories['Vehicle'] || 0) + a; mo(g, v.expense_date, 'expenses', a); }
  const totals = Object.values(by).map((g) => { const r = (x) => Math.round(x * 100) / 100; return { currency: g.currency, revenue: r(g.revenue), collected: r(g.collected), pending: r(g.pending), outstanding_invoices: g.outstanding_invoices, outstanding_amount: r(g.outstanding_amount), expenses: r(g.expenses), transport_expenses: r(g.transport_expenses), warehouse_expenses: r(g.warehouse_expenses), employee_expenses: r(g.employee_expenses), operating_costs: r(g.expenses), gross_profit: r(g.revenue - g.transport_expenses - g.warehouse_expenses), net_profit: r(g.revenue - g.expenses), monthly: Object.values(g.monthly).sort((a, b) => a.month.localeCompare(b.month)), categories: Object.entries(g.categories).map(([name, value]) => ({ name, value: r(value) })) }; });
  const bmap = {}; const bb = (id, c) => { const k = id + '|' + c; return (bmap[k] = bmap[k] || { branch_id: Number(id), currency: c, revenue: 0, collected: 0, expenses: 0 }); };
  for (const i of inv) bb(i.branch_id, i.cur).revenue += num(i.amount); for (const p of pay) if (p.status === 'Success') bb(p.branch_id, p.cur).collected += num(p.amount);
  for (const e of exp) if (['Approved', 'Paid'].includes(e.status)) bb(e.branch_id, e.cur).expenses += num(e.amount); for (const v of vexp) bb(v.branch_id, v.cur).expenses += num(v.amount);
  const names = Object.fromEntries((await q('SELECT b.id, b.name, r.name region FROM branches b LEFT JOIN regions r ON r.id = b.region_id')).map((b) => [Number(b.id), b]));
  const branches = Object.values(bmap).map((x) => ({ ...x, branch: names[x.branch_id]?.name, region: names[x.branch_id]?.region, revenue: Math.round(x.revenue * 100) / 100, expenses: Math.round(x.expenses * 100) / 100, profit: Math.round((x.revenue - x.expenses) * 100) / 100 })).sort((a, b) => b.revenue - a.revenue);
  const rm = {}; for (const x of branches) { const k = (x.region || 'Unassigned') + '|' + x.currency; const g = rm[k] = rm[k] || { region: x.region || 'Unassigned', currency: x.currency, revenue: 0, expenses: 0, collected: 0 }; g.revenue += x.revenue; g.expenses += x.expenses; g.collected += x.collected; }
  return { from, to, totals, branches, regions: Object.values(rm).map((g) => ({ ...g, profit: Math.round((g.revenue - g.expenses) * 100) / 100 })), note: 'Amounts are never mixed across currencies; each currency is reported separately.' };
};
S.operational = async (qs, u) => {
  need(u, 'view_operational'); await S.attribute(); const { from, to } = range(qs); const f = await branchFilter(qs, u, 'b.id'); const rep = { ...f.rep, from, to: to + ' 23:59:59' };
  const rows = await q(`SELECT b.id branch_id, b.name branch, r.name region, b.country,
    (SELECT COUNT(*) FROM bookings x WHERE COALESCE(x.responsible_branch_id, x.branch_id) = b.id AND x.deleted_at IS NULL AND x.created_at >= :from AND x.created_at <= :to ${qs.status ? 'AND x.status = :st' : ''}) bookings,
    (SELECT COUNT(*) FROM bookings x WHERE COALESCE(x.responsible_branch_id, x.branch_id) = b.id AND x.deleted_at IS NULL AND x.status IN ('Completed','Delivered','Approved','Confirmed') AND x.created_at >= :from AND x.created_at <= :to) bookings_completed,
    (SELECT COUNT(*) FROM bookings x WHERE COALESCE(x.responsible_branch_id, x.branch_id) = b.id AND x.deleted_at IS NULL AND x.status = 'Cancelled' AND x.created_at >= :from AND x.created_at <= :to) bookings_cancelled,
    (SELECT COUNT(*) FROM shipments x WHERE x.branch_id = b.id AND x.deleted_at IS NULL AND x.created_at >= :from AND x.created_at <= :to ${qs.status ? 'AND x.status = :st' : ''}) shipments,
    (SELECT COUNT(*) FROM shipments x WHERE x.branch_id = b.id AND x.deleted_at IS NULL AND x.status = 'Delivered' AND x.created_at >= :from AND x.created_at <= :to) shipments_completed,
    (SELECT COUNT(*) FROM shipments x WHERE x.branch_id = b.id AND x.deleted_at IS NULL AND x.status NOT IN ('Delivered','Cancelled','Returned','Failed') AND x.created_at >= :from AND x.created_at <= :to) shipments_pending,
    (SELECT COUNT(*) FROM shipments x WHERE x.branch_id = b.id AND x.deleted_at IS NULL AND x.status = 'Delivered' AND (x.eta IS NULL OR x.delivered_at <= x.eta) AND x.created_at >= :from AND x.created_at <= :to) shipments_on_time,
    (SELECT COUNT(*) FROM transporters x WHERE x.branch_id = b.id AND x.deleted_at IS NULL AND x.status = 'Active') transporters,
    (SELECT COUNT(*) FROM vehicles x WHERE x.branch_id = b.id AND x.deleted_at IS NULL) vehicles,
    (SELECT COUNT(*) FROM vehicles x WHERE x.branch_id = b.id AND x.deleted_at IS NULL AND x.status IN ('Available','Active','Assigned','On Trip','In Use')) vehicles_active,
    (SELECT COUNT(*) FROM drivers x WHERE x.branch_id = b.id AND x.deleted_at IS NULL AND x.status IN ('Available','Active','On Trip','Assigned')) drivers,
    (SELECT COUNT(*) FROM customers x WHERE x.branch_id = b.id AND x.deleted_at IS NULL) customers,
    (SELECT COUNT(*) FROM wms_movements m JOIN warehouses w ON w.id = m.warehouse_id WHERE w.branch_id = b.id AND m.deleted_at IS NULL AND m.created_at >= :from AND m.created_at <= :to) warehouse_ops,
    (SELECT COUNT(*) FROM dispatches x WHERE x.branch_id = b.id AND x.created_at >= :from AND x.created_at <= :to) dispatches,
    (SELECT COUNT(*) FROM marketplace_loads x WHERE x.branch_id = b.id AND x.created_at >= :from AND x.created_at <= :to) marketplace_loads,
    (SELECT COUNT(*) FROM air_freight_bookings x WHERE x.branch_id = b.id AND x.created_at >= :from AND x.created_at <= :to) + (SELECT COUNT(*) FROM sea_freight_bookings x WHERE x.branch_id = b.id AND x.created_at >= :from AND x.created_at <= :to) intl_freight,
    (SELECT COUNT(*) FROM trade_orders x WHERE x.branch_id = b.id AND x.deleted_at IS NULL AND x.created_at >= :from AND x.created_at <= :to) + (SELECT COUNT(*) FROM ie_freight_bookings x WHERE x.branch_id = b.id AND x.created_at >= :from AND x.created_at <= :to) trade_ops
    FROM branches b LEFT JOIN regions r ON r.id = b.region_id WHERE b.deleted_at IS NULL AND ${f.sql} ORDER BY b.name`, { ...rep, st: qs.status });
  const out = rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, ['branch', 'region', 'country'].includes(k) ? v : num(v)])));
  const sum = (k) => out.reduce((s, r) => s + r[k], 0); const keys = ['bookings', 'bookings_completed', 'bookings_cancelled', 'shipments', 'shipments_completed', 'shipments_pending', 'shipments_on_time', 'transporters', 'vehicles', 'vehicles_active', 'drivers', 'customers', 'warehouse_ops', 'dispatches', 'marketplace_loads', 'intl_freight', 'trade_ops'];
  const totals = Object.fromEntries(keys.map((k) => [k, sum(k)])); totals.delivery_performance = totals.shipments_completed ? Math.round(totals.shipments_on_time / totals.shipments_completed * 1000) / 10 : null;
  const rg = {}; for (const r of out) { const g = rg[r.region || 'Unassigned'] = rg[r.region || 'Unassigned'] || { region: r.region || 'Unassigned', branches: 0, bookings: 0, shipments: 0, shipments_completed: 0, warehouse_ops: 0 }; g.branches++; g.bookings += r.bookings; g.shipments += r.shipments; g.shipments_completed += r.shipments_completed; g.warehouse_ops += r.warehouse_ops; }
  return { from, to: to, totals, branches: out, regions: Object.values(rg) };
};
S.transactions = async (qs, u) => {
  need(u, 'view_financial'); await S.attribute(); const { from, to } = range(qs); const f = await branchFilter(qs, u, 'x.branch_id'); const rep = { ...f.rep, from, to }; const type = ['invoice', 'payment', 'expense'].includes(qs.type) ? qs.type : 'invoice'; const page = Math.max(1, parseInt(qs.page, 10) || 1); const per = 25;
  const cfg = { invoice: ['invoices', 'x.number ref, x.issued_on date, x.amount, x.paid, NULL category, NULL status', 'x.issued_on'], payment: ['payments', 'x.number ref, x.paid_on date, x.amount, x.fee paid, x.method category, x.status', 'x.paid_on'], expense: ['expenses', 'x.number ref, x.spent_on date, x.amount, NULL paid, x.category, x.status', 'x.spent_on'] }[type];
  const base = `FROM ${cfg[0]} x JOIN branches b ON b.id = x.branch_id WHERE x.deleted_at IS NULL AND ${f.sql} AND ${cfg[2]} >= :from AND ${cfg[2]} <= :to`;
  const total = num((await one(`SELECT COUNT(*) c ${base}`, rep)).c); const rows = await q(`SELECT x.id, ${cfg[1]}, b.name branch, COALESCE(x.currency, b.currency) currency ${base} ORDER BY ${cfg[2]} DESC, x.id DESC LIMIT ${per} OFFSET ${(page - 1) * per}`, rep);
  return { type, rows: rows.map((r) => ({ ...r, amount: num(r.amount), paid: r.paid === null ? null : num(r.paid) })), total, page, pages: Math.max(1, Math.ceil(total / per)) };
};
S.exportReport = async (qs, u, kind) => {
  if (kind === 'operational') { const r = await S.operational(qs, u); return [['Branch', 'Region', 'Bookings', 'Completed', 'Cancelled', 'Shipments', 'Delivered', 'Pending', 'Transporters', 'Vehicles', 'Drivers', 'Warehouse ops']].concat(r.branches.map((b) => [b.branch, b.region, b.bookings, b.bookings_completed, b.bookings_cancelled, b.shipments, b.shipments_completed, b.shipments_pending, b.transporters, b.vehicles, b.drivers, b.warehouse_ops])); }
  const r = await S.financial(qs, u); return [['Branch', 'Region', 'Currency', 'Revenue', 'Collected', 'Expenses', 'Profit']].concat(r.branches.map((b) => [b.branch, b.region, b.currency, b.revenue, b.collected, b.expenses, b.profit]));
};

// ── dashboard ─────────────────────────────────────────────────────────────────
S.dashboard = async (qs, u) => {
  need(u, 'view_dashboard'); await S.attribute(); const sc = await S.scopeOf(u); const { from, to } = range(qs.from || qs.to || qs.fy ? qs : { from: ymd(new Date(now().getFullYear(), 0, 1)), to: ymd(now()) }); const fq = { ...qs, from, to };
  const bw = [`b.deleted_at IS NULL`, scopeSql(sc)]; const brep = {};
  if (qs.country) { bw.push('b.country = :c'); brep.c = qs.country; } if (qs.region_id) { bw.push('b.region_id = :r'); brep.r = qs.region_id; } if (qs.branch_id) { await S.canSeeBranch(u, qs.branch_id); bw.push('b.id = :b'); brep.b = qs.branch_id; }
  const branches = await q(`SELECT b.id, b.name, b.status, b.country, b.region_id, r.name region FROM branches b LEFT JOIN regions r ON r.id = b.region_id WHERE ${bw.join(' AND ')}`, brep); const ids = branches.map((b) => Number(b.id));
  const cnt = (k, v) => branches.filter((b) => b[k] === v).length; const group = (k) => Object.entries(branches.reduce((a, b) => { const x = b[k] || 'Unassigned'; a[x] = (a[x] || 0) + 1; return a; }, {})).map(([label, value]) => ({ label, value }));
  const fin = S.can(u, 'view_financial') ? await S.financial({ ...fq, branch_id: qs.branch_id, region_id: qs.region_id, country: qs.country }, u) : null;
  const ops = await S.operational({ ...fq, branch_id: qs.branch_id, region_id: qs.region_id, country: qs.country }, u);
  const emp = await q(`SELECT b.name label, COUNT(*) value FROM branch_employee_assignments a JOIN branches b ON b.id = a.branch_id WHERE a.status = 'Active' AND a.branch_id IN (${inList(ids)}) ${qs.department_id ? 'AND a.department_id = :d' : ''} GROUP BY b.name ORDER BY value DESC`, { d: qs.department_id });
  const deptCount = num((await one(`SELECT COUNT(*) c FROM branch_departments WHERE status = 'Active' AND branch_id IN (${inList(ids)})`)).c);
  const mgrs = num((await one(`SELECT COUNT(DISTINCT manager_user_id) c FROM branches WHERE id IN (${inList(ids)}) AND manager_user_id IS NOT NULL`)).c);
  const regionCount = num((await one(`SELECT COUNT(*) c FROM regions WHERE deleted_at IS NULL ${sc.all ? '' : `AND id IN (SELECT region_id FROM branches WHERE id IN (${inList(sc.ids)}))`}`)).c);
  const tgt = []; for (const t of (await S.targetList({ approval_status: 'Approved', branch_id: qs.branch_id, region_id: qs.region_id }, u)).filter((t) => ymd(t.end_date) >= from && ymd(t.start_date) <= to && ids.includes(Number(t.branch_id)) && t.category === 'Revenue Target').slice(0, 12)) tgt.push({ label: t.branch, target: t.target_value, actual: t.actual });
  const pending = await q(`SELECT b.id, b.ref, b.name, b.code, b.submitted_at, b.city FROM branches b WHERE b.status = 'Pending Approval' AND b.deleted_at IS NULL AND ${scopeSql(sc)} ORDER BY b.submitted_at`);
  const recent = S.can(u, 'view_audit') ? (await q(`SELECT l.id, l.action, l.detail, l.created_at, b.name branch, (SELECT name FROM users WHERE id = l.user_id) user_name FROM branch_audit_logs l LEFT JOIN branches b ON b.id = l.branch_id WHERE (l.branch_id IS NULL OR l.branch_id IN (${inList(sc.all ? (await q('SELECT id FROM branches')).map((x) => Number(x.id)) : sc.ids)})) ORDER BY l.id DESC LIMIT 10`)).map((x) => ({ ...x, detail: js(x.detail) })) : [];
  const monthly = {}; if (fin) for (const t of fin.totals) monthly[t.currency] = t.monthly;
  return {
    from, to, perms: S.permsOf(u),
    stats: { total_branches: branches.length, active: cnt('status', 'Active'), inactive: cnt('status', 'Inactive'), pending: cnt('status', 'Pending Approval'), under_review: cnt('status', 'Under Review'), suspended: cnt('status', 'Suspended'), operational: branches.filter((b) => S.OPERATIONAL.includes(b.status)).length, regions: regionCount, employees: emp.reduce((s, x) => s + num(x.value), 0), managers: mgrs, departments: deptCount },
    financial: fin ? { totals: fin.totals, branches: fin.branches, monthly } : null, operational: ops.totals, operational_branches: ops.branches,
    charts: { by_region: group('region'), by_country: group('country'), by_status: group('status'), employees: emp.map((x) => ({ label: x.label, value: num(x.value) })), target_vs_actual: tgt, branch_bookings: ops.branches.map((b) => ({ label: b.branch, value: b.bookings })), branch_shipments: ops.branches.map((b) => ({ label: b.branch, value: b.shipments })), branch_performance: ops.branches.map((b) => ({ label: b.branch, value: b.shipments_completed ? Math.round(b.shipments_on_time / b.shipments_completed * 1000) / 10 : 0 })) },
    pending_approvals: pending, recent_activity: recent, notifications: await q(`SELECT * FROM branch_notifications WHERE (branch_id IS NULL OR branch_id IN (${inList(sc.all ? (await q('SELECT id FROM branches')).map((x) => Number(x.id)) : sc.ids)})) ORDER BY id DESC LIMIT 15`),
  };
};
S.markNotificationsRead = async (u) => { await ex('UPDATE branch_notifications SET read_at = :n WHERE read_at IS NULL', { n: now() }); return { ok: true }; };

module.exports = S;
