'use strict';
// Standalone scripts load this file without src/config: keep the process in the app timezone (UTC) so Date values are never written as local time.
if (!process.env.TZ) process.env.TZ = process.env.APP_TIMEZONE || 'UTC';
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
const dialect = (env.DB_DIALECT || env.DB_CONNECTION || 'postgres').trim().toLowerCase().replace(/^pgsql$/, 'postgres');
// Prefer the provider's pooled URL for app traffic (serverless/hosted Postgres).
// Fall back to the direct URL, then the individual DB_* settings used locally.
// In local/dev with DB_HOST set, ignore any DATABASE_URL leaked from the shell/system env so the local DB is used.
const preferLocalDb = /^(local|dev|development|testing)$/i.test(env.APP_ENV || '') && !!env.DB_HOST && !env.RENDER;   // never ignore DATABASE_URL on Render
const databaseUrl = preferLocalDb ? '' : (env.DATABASE_URL_POOLED || env.DATABASE_URL || '');

// Item 100: automated tests insert shipments, dispatches, drivers... They must never run against a shared (Postgres/MySQL) database,
// or their rows (e.g. SHP-TEST-0001) show up in the Driver/Transporter apps and Admin. `npm test` forces a throwaway SQLite file;
// a bare `node --test` on a real DB is refused unless ALLOW_TESTS_ON_SHARED_DB=1 is set deliberately.
if (dialect !== 'sqlite' && (process.execArgv.includes('--test') || env.NODE_TEST_CONTEXT) && !/^(1|true|yes)$/i.test(env.ALLOW_TESTS_ON_SHARED_DB || '')) {
  throw new Error('Refusing to run tests against a shared ' + dialect + ' database. Use `npm test` (throwaway SQLite) or set ALLOW_TESTS_ON_SHARED_DB=1.');
}
const options = { dialect };
if (dialect === 'sqlite') {
  options.storage = env.DB_STORAGE || ':memory:';
  options.transactionType = 'IMMEDIATE';   // take the write lock at BEGIN so concurrent writers queue (busy_timeout) instead of failing on lock upgrade
  // Several pooled connections write concurrently (requests + background logs): wait for the lock instead of failing with SQLITE_BUSY.
  options.hooks = { afterConnect: (conn) => new Promise((resolve) => conn.exec('PRAGMA busy_timeout = 8000;' + (options.storage === ':memory:' ? '' : 'PRAGMA journal_mode = WAL;'), () => resolve())) };
} else {
  if (databaseUrl && dialect === 'postgres') {
    // Sequelize/pg parse sslmode=require from the connection string. Setting an
    // explicit SSL object also handles providers that omit it from the URL.
    options.url = databaseUrl;
    let urlRequiresSsl = false;
    try {
      const u = new URL(databaseUrl);
      urlRequiresSsl = ['require', 'verify-ca', 'verify-full', 'prefer'].includes(u.searchParams.get('sslmode')) || !/^(localhost|127\.0\.0\.1|::1|\[::1\])$/.test(u.hostname);
    } catch (_) { /* invalid URL is reported by Sequelize */ }
    if (/^(0|false|no)$/i.test(env.DB_SSL || '')) urlRequiresSsl = false;
    if (urlRequiresSsl || /^(1|true|yes)$/i.test(env.DB_SSL || '')) {
      options.dialectOptions = { ssl: { require: true, rejectUnauthorized: false } };
    }
  } else {
    options.host = env.DB_HOST || '127.0.0.1';
    options.port = Number(env.DB_PORT || (dialect === 'mysql' ? 3306 : 5432));
    options.database = env.DB_DATABASE || 'ashia_logistics';
    options.username = env.DB_USERNAME || (dialect === 'mysql' ? 'root' : 'postgres');
    options.password = env.DB_PASSWORD !== undefined ? env.DB_PASSWORD : '';
  }
  if (!databaseUrl && /^(1|true|yes)$/i.test(env.DB_SSL || '')) {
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

const sequelize = options.url
  ? new Sequelize(options.url, { ...options, url: undefined })
  : new Sequelize(options);

// Sequelize formats a Date given in raw-query replacements with the PROCESS offset, so a server or script running outside UTC stored local time as UTC.
// Write such values explicitly as UTC (same text Sequelize uses for models: 'YYYY-MM-DD HH:mm:ss.SSS +00:00').
const utcText = (d) => d.toISOString().replace('T', ' ').replace('Z', ' +00:00');
const fixDates = (v) => (v instanceof Date ? (Number.isNaN(v.getTime()) ? v : utcText(v)) : Array.isArray(v) ? v.map(fixDates) : v);
const rawQuery = sequelize.query.bind(sequelize);
sequelize.query = function query(sql, opts) {
  if (opts && opts.replacements) { const r = opts.replacements; opts = { ...opts, replacements: Array.isArray(r) ? r.map(fixDates) : Object.fromEntries(Object.entries(r).map(([k, v]) => [k, fixDates(v)])) }; }
  return rawQuery(sql, opts);
};

module.exports = { dialect, options, sequelize, Sequelize, Op, clsNamespace };
