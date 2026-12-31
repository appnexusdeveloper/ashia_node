'use strict';
/** Smart WMS core: raw-SQL helpers (portable across PostgreSQL/SQLite), generic CRUD, permissions, audit. */
const { sequelize, QueryTypes } = require('../../models');
const S = require('./spec');

class WmsError extends Error { constructor(status, message, fields) { super(message); this.status = status; this.fields = fields || {}; } }
const bad = (m, f) => new WmsError(422, m, f);
const conflict = (m) => new WmsError(409, m);
const notFound = (m = 'Not found.') => new WmsError(404, m);
const forbid = (m = 'You do not have permission to do this.') => new WmsError(403, m);

const pg = () => sequelize.getDialect() === 'postgres';
const pad = (n) => String(n).padStart(2, '0');
const ts = (d = new Date()) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
const today = () => ts().slice(0, 10);
const rep = (r) => { const o = {}; for (const k of Object.keys(r || {})) o[k] = r[k] === undefined ? null : r[k]; return o; };
const q = (sql, r, t) => sequelize.query(sql, { replacements: rep(r), type: QueryTypes.SELECT, transaction: t });
const one = async (sql, r, t) => (await q(sql, r, t))[0] || null;
const val = async (sql, r, t) => { const o = await one(sql, r, t); return o ? Object.values(o)[0] : null; };
const run = (sql, r, t) => sequelize.query(sql, { replacements: rep(r), transaction: t });
const tx = (fn) => sequelize.transaction(fn);

const fieldMap = (T) => Object.fromEntries(T.fields.map((f) => [f.name, f]));
const SYS = new Set(['id', 'created_at', 'updated_at', 'deleted_at']);
const tbl = (name) => { const t = S.T[name]; if (!t) throw notFound('Unknown resource.'); return t; };

/** Coerce + validate an input object against a table spec. Returns only known columns. */
function coerce(T, body, { partial = false } = {}) {
  const out = {}; const errs = {}; const fm = fieldMap(T);
  for (const f of T.fields) {
    let v = body[f.name];
    if (v === undefined) { if (!partial && f.required) errs[f.name] = 'Required.'; continue; }
    if (v === '' || v === null) { if (f.required) errs[f.name] = 'Required.'; out[f.name] = null; continue; }
    switch (f.type === 'da' || f.type === 'dt' ? 's' : f.type[0]) {   // 'da'/'dt' are dates, not decimals
      case 'i': case '@': { const n = Number(v); if (!Number.isFinite(n) || (f.type === 'i' && !Number.isInteger(n))) errs[f.name] = 'Must be a whole number.'; else out[f.name] = n; break; }
      case 'd': case 'f': { const n = Number(v); if (!Number.isFinite(n)) errs[f.name] = 'Must be a number.'; else out[f.name] = n; break; }
      case 'b': out[f.name] = (v === true || v === 1 || v === '1' || v === 'true' || v === 'on') ? 1 : 0; break;
      case 'j': out[f.name] = typeof v === 'string' ? v : JSON.stringify(v); break;
      default: out[f.name] = String(v).slice(0, f.type === 't' ? 5000 : 255);
    }
    if (['da'].includes(f.type) && out[f.name] && !/^\d{4}-\d{2}-\d{2}/.test(out[f.name])) errs[f.name] = 'Invalid date.';
    if (f.type === 'dt' && out[f.name]) { const d = new Date(String(out[f.name]).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(out[f.name]) ? '' : 'Z')); if (isNaN(d)) errs[f.name] = 'Invalid date/time.'; else out[f.name] = ts(d); }
    if (f.type === 'da' && out[f.name]) out[f.name] = String(out[f.name]).slice(0, 10);
    for (const nn of ['quantity', 'capacity', 'occupied', 'reserved_qty', 'expected_qty', 'received_qty', 'damaged_qty', 'rate']) if (f.name === nn && out[nn] < 0) errs[nn] = 'Cannot be negative.';
  }
  if (Object.keys(errs).length) throw bad('Validation failed.', errs);
  void fm; return out;
}

/** PostgreSQL boolean columns reject 1/0: cast flagged columns to true/false there (SQLite keeps 1/0). */
function boolify(table, data) {
  const T = S.T[table]; if (!T || !pg()) return data; const o = { ...data };
  for (const f of T.fields) if (f.type === 'b' && o[f.name] !== undefined && o[f.name] !== null) o[f.name] = o[f.name] === true || Number(o[f.name]) === 1;
  return o;
}
async function insert(table, data, t) {
  const d = { ...boolify(table, data), created_at: ts(), updated_at: ts() };
  const keys = Object.keys(d);
  const sql = `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map((k) => ':' + k).join(',')})${pg() ? ' RETURNING id' : ''}`;
  const [res, meta] = await sequelize.query(sql, { replacements: rep(d), transaction: t });
  return pg() ? res[0].id : (meta && meta.lastID) || res;
}
async function update(table, id, data, t) {
  const d = { ...boolify(table, data), updated_at: ts() }; const keys = Object.keys(d);
  await run(`UPDATE ${table} SET ${keys.map((k) => `${k} = :${k}`).join(', ')} WHERE id = :__id`, { ...d, __id: id }, t);
}

// ───────────── permissions
let permCache = null; let permAt = 0;
async function perms() {
  if (permCache && Date.now() - permAt < 3000) return permCache;
  let rows = await q('SELECT role, grp, level FROM wms_role_perms WHERE deleted_at IS NULL');
  if (!rows.length) { await seedPerms(); rows = await q('SELECT role, grp, level FROM wms_role_perms WHERE deleted_at IS NULL'); }
  const m = {}; for (const r of rows) (m[r.role] = m[r.role] || {})[r.grp] = r.level;
  permCache = m; permAt = Date.now(); return m;
}
async function seedPerms() {
  for (const [role, spec] of Object.entries(S.ROLES)) {
    for (const g of S.GROUPS) {
      const lvl = typeof spec === 'string' ? (spec.endsWith('*') ? spec[0] : null) : spec[g];
      if (lvl) { try { await run('INSERT INTO wms_role_perms (role, grp, level, created_at, updated_at) VALUES (:role,:g,:l,:n,:n)', { role, g, l: lvl, n: ts() }); } catch (e) { if (!(e && e.name === 'SequelizeUniqueConstraintError') && !/unique|duplicate/i.test(String(e && (e.message || (e.original && e.original.message))))) throw e; } /* concurrent first requests may seed at once */ }
    }
  }
}
const RANK = { r: 1, w: 2, a: 3 };
async function can(user, group, level = 'r') {
  if (!user || user.is_active === false || user.is_active === 0) return false;
  if (user.role === 'super_admin') return true;
  const m = await perms();
  return (RANK[(m[user.role] || {})[group]] || 0) >= RANK[level];
}
async function need(user, group, level = 'r') { if (!(await can(user, group, level))) throw forbid(); }
const resetPerms = () => { permCache = null; };

/** Per-field permissions: wms_settings key "fieldperm:<role>:<table>" = {"hidden":[...],"readonly":[...]} (super_admin exempt). */
async function fieldRules(user, name) {
  if (!user || user.role === 'super_admin') return { hidden: [], readonly: [] };
  const v = await val('SELECT svalue FROM wms_settings WHERE skey=:k AND deleted_at IS NULL', { k: `fieldperm:${user.role}:${name}` });
  const o = jget(v, {}) || {}; return { hidden: o.hidden || [], readonly: o.readonly || [] };
}
async function stripHidden(user, name, data) {
  const { hidden } = await fieldRules(user, name); if (!hidden.length || !data) return data;
  const cut = (r) => { const c = { ...r }; for (const k of hidden) delete c[k]; return c; };
  return Array.isArray(data.rows) ? { ...data, rows: data.rows.map(cut) } : cut(data);
}
async function guardWrite(user, name, body) {
  const { hidden, readonly } = await fieldRules(user, name); const bad_ = [...hidden, ...readonly].filter((k) => body && body[k] !== undefined);
  if (bad_.length) throw forbid(`You may not change: ${bad_.join(', ')}.`);
}

async function audit(user, action, entity, entityId, detail) {
  await run('INSERT INTO wms_audit (user_id, role, action, entity, entity_id, detail, created_at, updated_at) VALUES (:u,:r,:a,:e,:i,:d,:n,:n)',
    { u: user?.id || null, r: user?.role || null, a: action, e: entity || null, i: entityId || null, d: typeof detail === 'string' ? detail : JSON.stringify(detail || {}), n: ts() });
}

// ───────────── generic CRUD
const PER_PAGE = 25;
async function list(name, query = {}, scope = {}) {
  const T = tbl(name); const where = ['deleted_at IS NULL']; const r = {};
  for (const f of T.fields) if (query[f.name] !== undefined && query[f.name] !== '' && !['j', 't'].includes(f.type)) { where.push(`${f.name} = :f_${f.name}`); r['f_' + f.name] = query[f.name]; }
  if (query.q && T.search) { where.push('(' + T.search.map((c) => `LOWER(CAST(${c} AS CHAR(255))) LIKE :q`).join(' OR ') + ')'); r.q = `%${String(query.q).toLowerCase()}%`; }
  if (query.from) { where.push('created_at >= :from'); r.from = query.from; }
  if (query.to) { where.push('created_at <= :to'); r.to = query.to + ' 23:59:59'; }
  if (T.cust && scope.customerId) { where.push(`${T.cust} = :__cust`); r.__cust = scope.customerId; }
  const page = Math.max(1, parseInt(query.page, 10) || 1); const per = Math.min(200, parseInt(query.per_page, 10) || PER_PAGE);
  const sortOk = new Set(['id', 'created_at', 'updated_at', ...T.fields.map((f) => f.name)]);
  const sort = sortOk.has(query.sort) ? query.sort : 'id'; const dir = String(query.dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const total = Number(await val(`SELECT COUNT(*) FROM ${name} WHERE ${where.join(' AND ')}`, r));
  const rows = await q(`SELECT * FROM ${name} WHERE ${where.join(' AND ')} ORDER BY ${sort} ${dir} LIMIT ${per} OFFSET ${(page - 1) * per}`, r);
  return { rows: rows.map(parseJson(T)), meta: { page, per_page: per, total, pages: Math.max(1, Math.ceil(total / per)) } };
}
const parseJson = (T) => (row) => { delete row.token_hash; delete row.release_code_hash; for (const f of T.fields) if (f.type === 'j' && typeof row[f.name] === 'string') { try { row[f.name] = JSON.parse(row[f.name]); } catch (_) { /* keep */ } } return row; };
async function get(name, id, scope = {}, t) {
  const T = tbl(name);
  const row = await one(`SELECT * FROM ${name} WHERE id = :id AND deleted_at IS NULL${T.cust && scope.customerId ? ` AND ${T.cust} = :c` : ''}`, { id, c: scope.customerId }, t);
  if (!row) throw notFound(); return parseJson(T)(row);
}

/** Per-resource hooks (validation + side effects) for create/update/delete. */
const hooks = {};
async function create(name, body, user) {
  const T = tbl(name); if (T.noCreate) throw forbid();
  let data = coerce(T, body);
  if (hooks[name]?.before) data = await hooks[name].before(data, null, user, body);
  let id;
  await tx(async (t) => {
    id = await insert(name, data, t);
    if (hooks[name]?.after) await hooks[name].after(id, data, user, t);
  });
  await audit(user, 'create', name, id, data);
  return get(name, id);
}
async function edit(name, id, body, user) {
  const T = tbl(name); if (T.locked) throw forbid(LOCKED); const cur = await get(name, id);
  let data = coerce(T, body, { partial: true });
  if (hooks[name]?.before) data = await hooks[name].before(data, cur, user, body);
  await tx(async (t) => { await update(name, id, data, t); if (hooks[name]?.afterUpdate) await hooks[name].afterUpdate(id, data, cur, user, t); });
  await audit(user, 'update', name, id, data);
  return get(name, id);
}
const LOCKED = 'This record is part of the audited ledger or a workflow; it cannot be edited or archived directly. Use the workflow actions or a compensating movement.';
async function archive(name, id, user) {
  if (tbl(name).locked) throw forbid(LOCKED);
  await get(name, id);
  if (hooks[name]?.beforeDelete) await hooks[name].beforeDelete(id);
  await run(`UPDATE ${name} SET deleted_at = :n, updated_at = :n WHERE id = :id`, { n: ts(), id });
  await audit(user, 'archive', name, id, {});
  return { id };
}

const seq = async (prefix, table, col = 'ref_no') => {
  const n = Number(await val(`SELECT COUNT(*) FROM ${table}`)) + 1;
  return `${prefix}-${today().replace(/-/g, '')}-${String(n).padStart(4, '0')}`;
};
const jget = (v, d) => { try { return typeof v === 'string' ? JSON.parse(v) : (v ?? d); } catch (_) { return d; } };

module.exports = { WmsError, bad, conflict, notFound, forbid, pg, ts, today, q, one, val, run, tx, insert, update, coerce, tbl, list, get, create, edit, archive, hooks, fieldRules, stripHidden, guardWrite, can, need, perms, resetPerms, seqNo: seq, audit, jget, SYS, PER_PAGE };
