'use strict';
/**
 * Sequelize connection (port of config/database.php).
 *
 * Env: DB_DIALECT (postgres|sqlite|mysql, default postgres) DB_HOST DB_PORT DB_DATABASE DB_USERNAME DB_PASSWORD
 *      DB_STORAGE (sqlite file, default :memory:) DB_SSL=true DB_LOGGING=true DB_POOL_MAX
 * Exports: { dialect, options, sequelize, Sequelize, Op, clsNamespace }
 *
 * - Transactions are context-aware: inside `sequelize.transaction(async t => {...})` (or `db.transaction(fn)`) every
 *   Model call and every db.table() query automatically joins the transaction (AsyncLocalStorage based CLS), so ported
 *   `DB::transaction(function(){ ... })` bodies need no explicit `{transaction}` plumbing.
 * - PostgreSQL parsers: DATE -> 'YYYY-MM-DD' string (like PDO), TIMESTAMP(0) WITHOUT TZ -> Date interpreted as UTC.
 */
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
try { require('dotenv').config({ path: path.resolve(__dirname, '../../.env'), quiet: true }); } catch (e) { /* dotenv optional */ }
const { Sequelize, Op } = require('sequelize');

const env = process.env;
const dialect = (env.DB_DIALECT || env.DB_CONNECTION || 'postgres').toLowerCase().replace(/^pgsql$/, 'postgres');

const options = { dialect };
if (dialect === 'sqlite') {
  options.storage = env.DB_STORAGE || ':memory:';
  options.transactionType = 'IMMEDIATE';   // take the write lock at BEGIN so concurrent writers queue (busy_timeout) instead of failing on lock upgrade
  // Several pooled connections write concurrently (requests + background logs): wait for the lock instead of failing with SQLITE_BUSY.
  options.hooks = { afterConnect: (conn) => new Promise((resolve) => conn.exec('PRAGMA busy_timeout = 8000;' + (options.storage === ':memory:' ? '' : 'PRAGMA journal_mode = WAL;'), () => resolve())) };
} else {
  options.host = env.DB_HOST || '127.0.0.1';
  options.port = Number(env.DB_PORT || (dialect === 'mysql' ? 3306 : 5432));
  options.database = env.DB_DATABASE || 'ashia_logistics';
  options.username = env.DB_USERNAME || (dialect === 'mysql' ? 'root' : 'postgres');
  options.password = env.DB_PASSWORD !== undefined ? env.DB_PASSWORD : '';
  if (/^(1|true|yes)$/i.test(env.DB_SSL || '')) {
    options.dialectOptions = { ssl: { require: true, rejectUnauthorized: false } };
  }
}
options.logging = /^(1|true|yes)$/i.test(env.DB_LOGGING || '') ? console.log : false;
options.pool = { max: Number(env.DB_POOL_MAX || 10), min: 0, idle: 10000, acquire: 30000 };
options.timezone = '+00:00';
options.define = {
  underscored: true,
  freezeTableName: true,
  timestamps: true,
  createdAt: 'created_at',
  updatedAt: 'updated_at',
  deletedAt: 'deleted_at',
};

if (dialect === 'postgres') {
  const pgTypes = require('pg').types;
  pgTypes.setTypeParser(20, (v) => Number(v));                  // int8/bigint (ids, counts) -> number like PDO
  pgTypes.setTypeParser(1082, (v) => v);                       // date -> 'YYYY-MM-DD'
  pgTypes.setTypeParser(1114, (v) => (v === null ? null : new Date(v.replace(' ', 'T') + 'Z'))); // timestamp (no tz) -> UTC
}

// AsyncLocalStorage-backed CLS namespace so Sequelize auto-attaches the current transaction.
const als = new AsyncLocalStorage();
const clsNamespace = {
  get: (k) => { const s = als.getStore(); return s ? s.get(k) : undefined; },
  set: (k, v) => { const s = als.getStore(); if (s) s.set(k, v); return v; },
  run(fn) { const parent = als.getStore(); const ctx = new Map(parent || []); return als.run(ctx, () => fn(ctx)); },
  bind(fn) { const ctx = als.getStore(); return (...a) => (ctx ? als.run(ctx, () => fn(...a)) : fn(...a)); },
};
Sequelize.useCLS(clsNamespace);

const sequelize = new Sequelize(options);

module.exports = { dialect, options, sequelize, Sequelize, Op, clsNamespace };
