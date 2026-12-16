'use strict';
/**
 * Central configuration (config/app.php, database.php, session.php, mail.php equivalents) read from the environment.
 * `.env` is loaded from .env (falls back to the process environment). Never hard-code secrets here.
 */
const path = require('node:path');
const crypto = require('node:crypto');
try { require('dotenv').config({ path: path.resolve(__dirname, '../../.env'), quiet: true }); } catch (_) { /* dotenv optional */ }

const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);
// Laravel app timezone (config/app.php 'timezone' => 'UTC'): now()/today()/dayjs() must run in it.
process.env.TZ = env('APP_TIMEZONE', 'UTC');
const bool = (v, d = false) => (v === undefined || v === null ? d : ['1', 'true', 'on', 'yes'].includes(String(v).toLowerCase()));
const int = (v, d) => { const n = parseInt(v, 10); return Number.isNaN(n) ? d : n; };

const root = path.resolve(__dirname, '../..');          // project root
const repoRoot = root;
const appEnv = env('APP_ENV', env('NODE_ENV') === 'production' ? 'production' : 'local');

let secret = env('SESSION_SECRET', env('APP_KEY'));
if (!secret) {
  secret = crypto.randomBytes(32).toString('hex');       // dev fallback: sessions reset on every restart
  if (appEnv === 'production') console.warn('[config] APP_KEY / SESSION_SECRET not set - using a random secret (sessions will not survive a restart).');
}

const dialect = env('DB_DIALECT', env('DB_CONNECTION') === 'mysql' ? 'mysql' : (env('DB_CONNECTION') === 'sqlite' ? 'sqlite' : 'postgres')).trim().toLowerCase().replace(/^pgsql$/, 'postgres');
const preferLocalDb = ['local', 'dev', 'development', 'testing'].includes(String(appEnv).toLowerCase()) && !!env('DB_HOST') && !process.env.RENDER;   // never ignore DATABASE_URL on Render (a copied local .env with DB_HOST must not win)
const databaseUrl = preferLocalDb ? '' : env('DATABASE_URL_POOLED', env('DATABASE_URL'));
let databaseUrlRequiresSsl = false;
// Hosted Postgres (Render etc.) needs TLS: enable it for any non-local URL host unless DB_SSL=false is set explicitly.
try {
  const u = new URL(databaseUrl);
  databaseUrlRequiresSsl = ['require', 'verify-ca', 'verify-full', 'prefer'].includes(u.searchParams.get('sslmode')) || !/^(localhost|127\.0\.0\.1|::1|\[::1\])$/.test(u.hostname);
} catch (_) { /* absent or invalid URL is handled by the database client */ }

const config = {
  paths: {
    root,
    repoRoot,
    src: path.join(root, 'src'),
    views: path.join(root, 'src', 'views'),
    public: env('PUBLIC_DIR', path.join(repoRoot, 'public')),
    storage: path.join(root, 'storage'),
    logs: path.join(root, 'storage', 'logs'),
  },
  app: {
    name: env('APP_NAME', 'ASHIA Logistics'),
    env: appEnv,
    debug: bool(env('APP_DEBUG'), appEnv !== 'production'),
    url: env('APP_URL', 'http://localhost'),
    key: secret,
    locale: env('APP_LOCALE', 'en'),
    fallback_locale: env('APP_FALLBACK_LOCALE', 'en'),
    timezone: env('APP_TIMEZONE', 'UTC'),
    host: env('HOST', '0.0.0.0'),
    port: int(env('PORT', env('APP_PORT')), 8000),
    trust_proxy: env('TRUST_PROXY', '') === '' ? (process.env.RENDER || appEnv === 'production' ? 1 : false) : (/^\d+$/.test(env('TRUST_PROXY')) ? int(env('TRUST_PROXY'), 1) : (['true', 'false'].includes(env('TRUST_PROXY')) ? bool(env('TRUST_PROXY')) : env('TRUST_PROXY'))),
    bcrypt_rounds: int(env('BCRYPT_ROUNDS'), 12),
  },
  db: {
    dialect,
    url: databaseUrl,
    host: env('DB_HOST', '127.0.0.1'),
    port: int(env('DB_PORT'), dialect === 'mysql' ? 3306 : 5432),
    database: env('DB_DATABASE', 'ashia_logistics'),
    username: env('DB_USERNAME', dialect === 'mysql' ? 'root' : 'postgres'),
    password: env('DB_PASSWORD', ''),
    storage: env('DB_STORAGE', path.join(root, 'storage', 'database.sqlite')), // sqlite only
    ssl: bool(env('DB_SSL'), databaseUrlRequiresSsl),
    logging: bool(env('DB_LOGGING'), false),
    pool: { max: int(env('DB_POOL_MAX'), 10), min: 0, idle: 10000 },
    // source MySQL (scripts/copy-mysql-to-postgres.js)
    mysql: {
      host: env('MYSQL_HOST', '127.0.0.1'), port: int(env('MYSQL_PORT'), 3306), database: env('MYSQL_DATABASE', 'ashia_logistics'),
      username: env('MYSQL_USERNAME', 'root'), password: env('MYSQL_PASSWORD', ''),
    },
  },
  session: {
    store: env('SESSION_STORE', appEnv === 'production' ? 'pg' : (dialect === 'postgres' ? 'pg' : 'memory')), // 'pg' | 'memory'
    lifetime: int(env('SESSION_LIFETIME'), 120),            // minutes
    cookie: env('SESSION_COOKIE', 'ashia_logistics_session'),
    table: env('SESSION_TABLE', 'sessions'),
    path: env('SESSION_PATH', '/'),
    domain: env('SESSION_DOMAIN', undefined) === 'null' ? undefined : env('SESSION_DOMAIN', undefined),
    secure: env('SESSION_SECURE_COOKIE') === undefined ? 'auto' : bool(env('SESSION_SECURE_COOKIE')),
    http_only: bool(env('SESSION_HTTP_ONLY'), true),
    same_site: env('SESSION_SAME_SITE', 'lax'),
    expire_on_close: bool(env('SESSION_EXPIRE_ON_CLOSE'), false),
    secret,
  },
  mail: {
    default: env('MAIL_MAILER', 'log'),
    host: env('MAIL_HOST', '127.0.0.1'),
    port: int(env('MAIL_PORT'), 2525),
    username: env('MAIL_USERNAME') === 'null' ? undefined : env('MAIL_USERNAME'),
    password: env('MAIL_PASSWORD') === 'null' ? undefined : env('MAIL_PASSWORD'),
    scheme: env('MAIL_SCHEME') === 'null' ? undefined : env('MAIL_SCHEME'),   // 'smtps' => implicit TLS
    sendmail_path: env('MAIL_SENDMAIL_PATH', '/usr/sbin/sendmail'),
    from: { address: env('MAIL_FROM_ADDRESS', 'hello@example.com'), name: env('MAIL_FROM_NAME', env('APP_NAME', 'ASHIA Logistics')) },
  },
  auth: {
    passwords: { expire: 60, throttle: 60, table: env('AUTH_PASSWORD_RESET_TOKEN_TABLE', 'password_reset_tokens') },
  },
};

/** config('a.b.c', default) dot lookup (Laravel config() helper). */
config.get = function get(key, def = null) {
  let cur = config;
  for (const part of String(key).split('.')) {
    if (cur && typeof cur === 'object' && part in cur) cur = cur[part]; else return def;
  }
  return cur === undefined ? def : cur;
};

module.exports = config;
