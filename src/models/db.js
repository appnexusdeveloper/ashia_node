'use strict';
/**
 * db - Laravel `DB::` facade equivalent on top of Sequelize (works for postgres / sqlite / mysql).
 *
 *   const { db } = require('../models');
 *
 * TOP LEVEL
 *   db.table(name)                    -> Builder (name may be 'employees' or 'employees as e')
 *   db.raw(sql, bindings = [])        -> raw expression usable inside select/where/orderBy/sum/..., e.g. sum(db.raw('gross - commission'))
 *   db.select(sql, bindings = [])     -> async rows (array of plain objects)         [DB::select]
 *   db.statement(sql, bindings = [])  -> async, runs any SQL, resolves affected rows / driver result [DB::statement]
 *   db.insert(table, rowOrRows)       -> async true                    (shortcut of table(t).insert)
 *   db.insertGetId(table, row)        -> async id
 *   db.upsert(table, rows, uniqueBy, updateCols?) -> async              (shortcut of table(t).upsert)
 *   db.transaction(async (tx) => {...}, opts?) -> runs fn in a transaction. fn receives `db` itself. EVERY db.table() query AND every
 *                                      Sequelize Model call made (even in nested awaited functions) inside fn joins the transaction
 *                                      automatically (CLS/AsyncLocalStorage). Rollback on throw, commit on resolve, returns fn's value.
 *   db.hasTable(name), db.hasColumn(table, col), db.getColumnListing(table) -> async  [Schema::hasTable / hasColumn / getColumnListing]
 *   db.driver                         -> 'postgres' | 'sqlite' | 'mysql'   (DB::connection()->getDriverName(), 'postgres' replaces 'pgsql')
 *   db.sequelize, db.quote(identifier)
 *
 * BUILDER (chainable unless noted; terminal methods are async)
 *   select(...cols) / selectRaw(sql, bindings) / addSelect(...cols) / distinct()
 *   join(table, a, op, b) / leftJoin(...) / rightJoin(...)
 *   where(col, val) | where(col, op, val) | where({col: val, ...}) | where([[col, op, val], ...]) | where(fn(q))  (fn = nested group)
 *   orWhere(...same...)  whereNot? (not provided)  whereIn(col, arr) / whereNotIn / orWhereIn
 *   whereNull(col) / whereNotNull / orWhereNull / orWhereNotNull
 *   whereBetween(col, [a, b]) / whereNotBetween
 *   whereDate(col, [op,] value)      -> DATE(col) op value   (Date -> local YYYY-MM-DD; dayjs ok)
 *   whereColumn(a, [op,] b)  whereRaw(sql, bindings) orWhereRaw
 *   orderBy(col, dir = 'asc') / orderByDesc(col) / orderByRaw(sql, bindings) / latest(col='created_at') / oldest(col)
 *   groupBy(...cols) / having(col, op, val) / havingRaw(sql, bindings)
 *   limit(n) / take(n) / offset(n) / skip(n) / forPage(page, perPage)
 *   lockForUpdate()                  -> FOR UPDATE (ignored on sqlite, only meaningful in transaction)
 *   get()          -> Promise<object[]>   (plain rows, like stdClass; json columns of the portal tables - dataset_records.data,
 *                      form_entries.data, block_overrides.data - are always returned parsed on every dialect)
 *   first()        -> Promise<object|null>        find(id) -> where id = ? first()
 *   value(col)     -> Promise<any|null>           pluck(col) -> Promise<any[]>   pluck(col, keyCol) -> Promise<Map(keyCol value -> col value)>
 *   exists() / doesntExist() -> Promise<boolean>
 *   count(col = '*') -> Promise<number>  (with .distinct() => COUNT(DISTINCT col))   sum(col) -> number (0 when empty)
 *   max(col) / min(col) -> raw value | null        avg(col) -> number | null
 *   insert(rowOrRows) -> true (no-op for [])       insertGetId(row) -> id
 *   upsert(rowOrRows, uniqueBy: string[], updateCols?: string[]) -> ON CONFLICT (...) DO UPDATE (ON DUPLICATE KEY on mysql)
 *   update(obj) -> affected rows                   increment(col, by = 1, extra = {}) / decrement(...)
 *   delete() -> affected rows                      toSql() -> { sql, bindings }
 *   Values: arrays / plain objects are JSON.stringified (for json columns); dayjs -> Date; undefined -> NULL.
 *   Date columns come back as 'YYYY-MM-DD' strings on postgres; timestamps as Date (UTC). Decimal columns come back as strings (PDO-like).
 */
const { QueryTypes } = require('sequelize');
const { sequelize, dialect } = require('../config/database');

const JSON_COLUMNS = { dataset_records: ['data'], form_entries: ['data'], block_overrides: ['data'] };

class Raw { constructor(sql, bindings = []) { this.__raw = true; this.sql = sql; this.bindings = bindings; } }
const isRaw = (v) => v instanceof Raw;

const qid = (s) => sequelize.getQueryInterface().quoteIdentifier(s);

function ident(c) {
  if (isRaw(c)) return c.sql;
  c = String(c).trim();
  if (c === '*') return c;
  const m = /^(.+?)\s+as\s+([\w$]+)$/i.exec(c);
  if (m) return `${ident(m[1])} AS ${qid(m[2])}`;
  if (/[()\s,+\-*\/|']/.test(c)) return c; // looks like an expression -> raw
  return c.split('.').map((p) => (p === '*' ? p : qid(p))).join('.');
}

function prep(v) {
  if (v === undefined) return null;
  if (v && v.$isDayjsObject) return v.toDate();
  if (v instanceof Date || v === null) return v;
  if (Buffer.isBuffer(v)) return v;
  if (typeof v === 'object') return JSON.stringify(v);
  return v;
}

function localDate(v) {
  if (v && v.$isDayjsObject) v = v.toDate();
  if (v instanceof Date) {
    const p = (n) => String(n).padStart(2, '0');
    return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`;
  }
  return v;
}

class Builder {
  constructor(tableSpec) {
    this._table = tableSpec;
    this._base = String(tableSpec).split(/\s+as\s+/i)[0].trim();
    this._cols = [];
    this._joins = [];
    this._wheres = [];
    this._orders = [];
    this._groups = [];
    this._havings = [];
    this._limit = null;
    this._offset = null;
    this._distinct = false;
    this._lock = false;
  }

  // ---- select / join
  select(...cols) { this._cols = cols.flat(); return this; }
  addSelect(...cols) { this._cols.push(...cols.flat()); return this; }
  selectRaw(sql, bindings = []) { this._cols.push(new Raw(sql, bindings)); return this; }
  distinct() { this._distinct = true; return this; }
  _join(type, table, a, op, b) {
    if (b === undefined) { b = op; op = '='; }
    this._joins.push({ sql: `${type} JOIN ${ident(table)} ON ${ident(a)} ${op} ${ident(b)}`, bindings: [] });
    return this;
  }
  join(...a) { return this._join('INNER', ...a); }
  leftJoin(...a) { return this._join('LEFT', ...a); }
  rightJoin(...a) { return this._join('RIGHT', ...a); }

  // ---- where
  _push(bool, sql, bindings = []) { this._wheres.push({ bool, sql, bindings }); return this; }
  _where(bool, col, op, val, argc) {
    if (typeof col === 'function') {
      const sub = new Builder(this._table);
      col(sub);
      const c = sub._compileWheres();
      return c.sql ? this._push(bool, `(${c.sql})`, c.bindings) : this;
    }
    if (col && typeof col === 'object' && !isRaw(col)) {
      const items = Array.isArray(col) ? col : Object.entries(col).map(([k, v]) => [k, '=', v]);
      if (!items.length) return this;
      const sub = new Builder(this._table);
      for (const it of items) sub._where('AND', ...(Array.isArray(it) && it.length === 2 ? [it[0], '=', it[1], 3] : [it[0], it[1], it[2], 3]));
      const c = sub._compileWheres();
      return this._push(bool, `(${c.sql})`, c.bindings);
    }
    if (argc === 2) { val = op; op = '='; }
    op = String(op).toLowerCase();
    if (val === null || val === undefined) {
      if (op === '=' || op === 'is') return this._push(bool, `${ident(col)} IS NULL`);
      if (op === '!=' || op === '<>' || op === 'is not') return this._push(bool, `${ident(col)} IS NOT NULL`);
    }
    if (isRaw(val)) return this._push(bool, `${ident(col)} ${op} ${val.sql}`, val.bindings);
    return this._push(bool, `${ident(col)} ${op === 'like' || op === 'not like' ? op.toUpperCase() : op} ?`, [prep(val)]);
  }
  where(col, op, val) { return this._where('AND', col, op, val, arguments.length); }
  orWhere(col, op, val) { return this._where('OR', col, op, val, arguments.length); }
  _in(bool, col, arr, not) {
    arr = Array.from(arr || []);
    if (!arr.length) return this._push(bool, not ? '1 = 1' : '0 = 1');
    return this._push(bool, `${ident(col)} ${not ? 'NOT IN' : 'IN'} (${arr.map(() => '?').join(', ')})`, arr.map(prep));
  }
  whereIn(col, arr) { return this._in('AND', col, arr, false); }
  whereNotIn(col, arr) { return this._in('AND', col, arr, true); }
  orWhereIn(col, arr) { return this._in('OR', col, arr, false); }
  whereNull(col) { return this._push('AND', `${ident(col)} IS NULL`); }
  whereNotNull(col) { return this._push('AND', `${ident(col)} IS NOT NULL`); }
  orWhereNull(col) { return this._push('OR', `${ident(col)} IS NULL`); }
  orWhereNotNull(col) { return this._push('OR', `${ident(col)} IS NOT NULL`); }
  whereBetween(col, [a, b]) { return this._push('AND', `${ident(col)} BETWEEN ? AND ?`, [prep(a), prep(b)]); }
  whereNotBetween(col, [a, b]) { return this._push('AND', `${ident(col)} NOT BETWEEN ? AND ?`, [prep(a), prep(b)]); }
  whereDate(col, op, val) {
    if (arguments.length === 2) { val = op; op = '='; }
    return this._push('AND', `DATE(${ident(col)}) ${op} ?`, [localDate(val)]);
  }
  whereColumn(a, op, b) {
    if (arguments.length === 2) { b = op; op = '='; }
    return this._push('AND', `${ident(a)} ${op} ${ident(b)}`);
  }
  whereRaw(sql, bindings = []) { return this._push('AND', `(${sql})`, bindings.map(prep)); }
  orWhereRaw(sql, bindings = []) { return this._push('OR', `(${sql})`, bindings.map(prep)); }

  // ---- order / group / limit
  orderBy(col, dir = 'asc') { this._orders.push({ sql: `${ident(col)} ${String(dir).toLowerCase() === 'desc' ? 'DESC' : 'ASC'}`, bindings: [] }); return this; }
  orderByDesc(col) { return this.orderBy(col, 'desc'); }
  orderByRaw(sql, bindings = []) { this._orders.push({ sql, bindings }); return this; }
  latest(col = 'created_at') { return this.orderBy(col, 'desc'); }
  oldest(col = 'created_at') { return this.orderBy(col, 'asc'); }
  groupBy(...cols) { this._groups.push(...cols.flat().map(ident)); return this; }
  having(col, op, val) { this._havings.push({ sql: `${ident(col)} ${op} ?`, bindings: [prep(val)] }); return this; }
  havingRaw(sql, bindings = []) { this._havings.push({ sql, bindings }); return this; }
  limit(n) { this._limit = n === null || n === undefined ? null : Number(n); return this; }
  take(n) { return this.limit(n); }
  offset(n) { this._offset = Number(n); return this; }
  skip(n) { return this.offset(n); }
  forPage(page, perPage = 15) { return this.offset((page - 1) * perPage).limit(perPage); }
  lockForUpdate() { this._lock = true; return this; }

  // ---- compile
  _compileWheres() {
    let sql = ''; const bindings = [];
    this._wheres.forEach((w, i) => { sql += (i ? ` ${w.bool} ` : '') + w.sql; bindings.push(...w.bindings); });
    return { sql, bindings };
  }
  _compileSelect(selectSql) {
    const bindings = [];
    let cols;
    if (selectSql) cols = selectSql.sql; else if (!this._cols.length) cols = '*'; else {
      cols = this._cols.map((c) => { if (isRaw(c)) { bindings.push(...c.bindings.map(prep)); return c.sql; } return ident(c); }).join(', ');
    }
    if (selectSql) bindings.push(...selectSql.bindings);
    let sql = `SELECT ${this._distinct && !selectSql ? 'DISTINCT ' : ''}${cols} FROM ${ident(this._table)}`;
    for (const j of this._joins) { sql += ' ' + j.sql; bindings.push(...j.bindings); }
    const w = this._compileWheres();
    if (w.sql) { sql += ' WHERE ' + w.sql; bindings.push(...w.bindings); }
    if (this._groups.length) sql += ' GROUP BY ' + this._groups.join(', ');
    if (this._havings.length) { sql += ' HAVING ' + this._havings.map((h) => h.sql).join(' AND '); this._havings.forEach((h) => bindings.push(...h.bindings)); }
    if (this._orders.length) { sql += ' ORDER BY ' + this._orders.map((o) => o.sql).join(', '); this._orders.forEach((o) => bindings.push(...o.bindings)); }
    if (this._limit !== null) sql += ` LIMIT ${this._limit}`;
    if (this._offset !== null) { if (this._limit === null && dialect !== 'postgres') sql += ' LIMIT -1'; sql += ` OFFSET ${this._offset}`; }
    if (this._lock && dialect !== 'sqlite') sql += ' FOR UPDATE';
    return { sql, bindings };
  }
  toSql() { return this._compileSelect(); }

  _normalize(rows) {
    const jc = JSON_COLUMNS[this._base];
    if (!jc) return rows;
    for (const r of rows) for (const c of jc) if (typeof r[c] === 'string') { try { r[c] = JSON.parse(r[c]); } catch (e) { /* keep raw */ } }
    return rows;
  }

  // ---- reading
  async get() {
    const q = this._compileSelect();
    const rows = await sequelize.query(q.sql, { type: QueryTypes.SELECT, replacements: q.bindings });
    return this._normalize(rows);
  }
  async first() { const r = await this.limit(1).get(); return r.length ? r[0] : null; }
  async find(id) { return this.where('id', id).first(); }
  async value(col) { const r = await this.first(); if (!r) return null; const k = String(col).split('.').pop(); return r[k] === undefined ? null : r[k]; }
  async pluck(col, keyCol) {
    const kc = (c) => String(c).split(/\s+as\s+/i).pop().split('.').pop();
    const rows = await this.select(...(keyCol ? [col, keyCol] : [col])).get();
    if (keyCol) return new Map(rows.map((r) => [r[kc(keyCol)], r[kc(col)]]));
    return rows.map((r) => r[kc(col)]);
  }
  async exists() {
    const keep = this._limit; this._limit = 1;
    const q = this._compileSelect({ sql: '1 AS x', bindings: [] });
    this._limit = keep;
    return (await sequelize.query(q.sql, { type: QueryTypes.SELECT, replacements: q.bindings })).length > 0;
  }
  async doesntExist() { return !(await this.exists()); }
  async _agg(fn, col) {
    const c = isRaw(col) ? col.sql : ident(col);
    const bindings = isRaw(col) ? col.bindings : [];
    const keep = [this._orders, this._limit, this._offset];
    this._orders = []; this._limit = null; this._offset = null;
    const q = this._compileSelect({ sql: `${fn}(${this._distinct && col !== '*' ? 'DISTINCT ' : ''}${c}) AS aggregate`, bindings });
    [this._orders, this._limit, this._offset] = keep;
    const rows = await sequelize.query(q.sql, { type: QueryTypes.SELECT, replacements: q.bindings });
    return rows.length ? rows[0].aggregate : null;
  }
  async count(col = '*') { return Number(await this._agg('COUNT', col)) || 0; }
  async sum(col) { const v = await this._agg('SUM', col); return v === null ? 0 : Number(v); }
  async avg(col) { const v = await this._agg('AVG', col); return v === null ? null : Number(v); }
  async max(col) { return this._agg('MAX', col); }
  async min(col) { return this._agg('MIN', col); }

  // ---- writing
  _rows(rowOrRows) { return (Array.isArray(rowOrRows) ? rowOrRows : [rowOrRows]).filter((r) => r && Object.keys(r).length); }
  _insertSql(rows, suffix = '') {
    const cols = Array.from(new Set(rows.flatMap((r) => Object.keys(r))));
    const bindings = [];
    const values = rows.map((r) => `(${cols.map((c) => { const v = r[c]; if (isRaw(v)) { bindings.push(...v.bindings); return v.sql; } bindings.push(prep(v)); return '?'; }).join(', ')})`).join(', ');
    return { sql: `INSERT INTO ${ident(this._table)} (${cols.map(ident).join(', ')}) VALUES ${values}${suffix}`, bindings, cols };
  }
  async insert(rowOrRows) {
    const rows = this._rows(rowOrRows);
    if (!rows.length) return true;
    const q = this._insertSql(rows);
    await sequelize.query(q.sql, { type: QueryTypes.INSERT, replacements: q.bindings });
    return true;
  }
  async insertGetId(row) {
    const q = this._insertSql([row], dialect === 'postgres' ? ' RETURNING "id"' : '');
    if (dialect === 'postgres') {
      const rows = await sequelize.query(q.sql, { type: QueryTypes.SELECT, replacements: q.bindings });
      return Number(rows[0].id);
    }
    const res = await sequelize.query(q.sql, { type: QueryTypes.INSERT, replacements: q.bindings });
    if (dialect === 'sqlite') {
      const r = await sequelize.query('SELECT last_insert_rowid() AS id', { type: QueryTypes.SELECT });
      return Number(r[0].id);
    }
    return Number(Array.isArray(res) ? res[0] : res);
  }
  async upsert(rowOrRows, uniqueBy, updateCols) {
    const rows = this._rows(rowOrRows);
    if (!rows.length) return 0;
    uniqueBy = [].concat(uniqueBy);
    const probe = this._insertSql(rows);
    const upd = updateCols ? [].concat(updateCols) : probe.cols.filter((c) => !uniqueBy.includes(c));
    let suffix;
    if (dialect === 'mysql') suffix = ` ON DUPLICATE KEY UPDATE ${upd.map((c) => `${ident(c)} = VALUES(${ident(c)})`).join(', ')}`;
    else suffix = ` ON CONFLICT (${uniqueBy.map(ident).join(', ')}) ` + (upd.length ? `DO UPDATE SET ${upd.map((c) => `${ident(c)} = EXCLUDED.${ident(c)}`).join(', ')}` : 'DO NOTHING');
    const q = this._insertSql(rows, suffix);
    await sequelize.query(q.sql, { type: QueryTypes.INSERT, replacements: q.bindings });
    return rows.length;
  }
  async update(obj) {
    const keys = Object.keys(obj);
    if (!keys.length) return 0;
    const bindings = [];
    const sets = keys.map((k) => { const v = obj[k]; if (isRaw(v)) { bindings.push(...v.bindings); return `${ident(k)} = ${v.sql}`; } bindings.push(prep(v)); return `${ident(k)} = ?`; });
    const w = this._compileWheres();
    const sql = `UPDATE ${ident(this._table)} SET ${sets.join(', ')}${w.sql ? ' WHERE ' + w.sql : ''}`;
    return sequelize.query(sql, { type: QueryTypes.BULKUPDATE, replacements: bindings.concat(w.bindings) });
  }
  increment(col, by = 1, extra = {}) { return this.update({ ...extra, [col]: new Raw(`${ident(col)} + ?`, [by]) }); }
  decrement(col, by = 1, extra = {}) { return this.update({ ...extra, [col]: new Raw(`${ident(col)} - ?`, [by]) }); }
  async delete() {
    const w = this._compileWheres();
    return sequelize.query(`DELETE FROM ${ident(this._table)}${w.sql ? ' WHERE ' + w.sql : ''}`, { type: QueryTypes.BULKDELETE, replacements: w.bindings });
  }
}

const db = {
  sequelize,
  driver: dialect,
  Builder,
  Raw,
  quote: qid,
  table: (name) => new Builder(name),
  raw: (sql, bindings = []) => new Raw(sql, bindings),
  async select(sql, bindings = []) { return sequelize.query(sql, { type: QueryTypes.SELECT, replacements: bindings.map(prep) }); },
  async statement(sql, bindings = []) { return sequelize.query(sql, { replacements: bindings.map(prep) }); },
  insert: (table, rows) => new Builder(table).insert(rows),
  insertGetId: (table, row) => new Builder(table).insertGetId(row),
  upsert: (table, rows, uniqueBy, updateCols) => new Builder(table).upsert(rows, uniqueBy, updateCols),
  transaction(fn, options = {}) { return sequelize.transaction(options, async (t) => fn(db, t)); },
  async hasTable(name) {
    const t = await sequelize.getQueryInterface().showAllTables();
    return t.map((x) => (typeof x === 'string' ? x : x.tableName || x.name)).includes(name);
  },
  async getColumnListing(table) { return Object.keys(await sequelize.getQueryInterface().describeTable(table)); },
  async hasColumn(table, col) { try { return (await db.getColumnListing(table)).includes(col); } catch (e) { return false; } },
};

module.exports = db;
