'use strict';
/**
 * express-session setup (Laravel session parity): cookie `ashia_logistics_session`, 120 min lifetime (rolling),
 * HttpOnly, SameSite=Lax. Store: PostgreSQL via connect-pg-simple (production default) or MemoryStore (SESSION_STORE=memory).
 * The Laravel `sessions` table has a different shape (id/payload), so when it already exists in that shape the
 * connect-pg-simple table is created as `node_sessions` instead (override with SESSION_TABLE).
 */
const expressSession = require('express-session');
const config = require('../config');

let handler = null;
let tableName = config.session.table;

function buildStore() {
  if (config.session.store === 'memory') return { store: new expressSession.MemoryStore(), kind: 'memory' };
  try {
    const PGStore = require('connect-pg-simple')(expressSession);
    const { Pool } = require('pg');
    const pool = config.db.url
      ? new Pool({ connectionString: config.db.url, ssl: config.db.ssl ? { rejectUnauthorized: false } : undefined })
      : new Pool({ host: config.db.host, port: config.db.port, database: config.db.database, user: config.db.username, password: config.db.password, ssl: config.db.ssl ? { rejectUnauthorized: false } : undefined, max: 5 });
    pool.on('error', (e) => console.error('[session] pg pool error:', e.message));
    return { store: new PGStore({ pool, tableName, createTableIfMissing: true, pruneSessionInterval: 60 * 15 }), kind: 'pg', pool };
  } catch (err) {
    console.warn(`[session] PostgreSQL session store unavailable (${err.message}); falling back to MemoryStore.`);
    return { store: new expressSession.MemoryStore(), kind: 'memory' };
  }
}

/** Optional async preparation (server.js): picks a non-conflicting table name when `sessions` has Laravel's shape. */
async function init() {
  if (config.session.store === 'memory' || process.env.SESSION_TABLE) return;
  try {
    const { Client } = require('pg');
    const c = new Client({ ...(config.db.url ? { connectionString: config.db.url } : { host: config.db.host, port: config.db.port, database: config.db.database, user: config.db.username, password: config.db.password }), ssl: config.db.ssl ? { rejectUnauthorized: false } : undefined });
    await c.connect();
    try {
      const r = await c.query("select column_name from information_schema.columns where table_name = $1 and table_schema = current_schema()", [config.session.table]);
      const cols = r.rows.map((x) => x.column_name);
      if (cols.length && !cols.includes('sid')) tableName = 'node_sessions';
    } finally { await c.end(); }
  } catch (err) {
    console.warn(`[session] could not inspect session table (${err.message}); using memory store.`);
    config.session.store = 'memory';
  }
}

function build() {
  const { store } = buildStore();
  return expressSession({
    name: config.session.cookie,
    secret: config.session.secret,
    store,
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: {
      path: config.session.path,
      domain: config.session.domain,
      httpOnly: config.session.http_only,
      sameSite: config.session.same_site,
      secure: config.session.secure,
      maxAge: config.session.expire_on_close ? undefined : config.session.lifetime * 60 * 1000,
    },
  });
}

module.exports = function sessionMiddleware(req, res, next) {
  if (!handler) handler = build();
  return handler(req, res, next);
};
module.exports.init = init;
