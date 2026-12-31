'use strict';
// Runs the whole suite against a throwaway SQLite database so tests never touch real data.
const { spawnSync } = require('node:child_process');
const os = require('node:os'); const path = require('node:path'); const fs = require('node:fs');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashia-test-'));
const env = { ...process.env, DB_DIALECT: 'sqlite', DB_STORAGE: path.join(dir, 'test.sqlite'), APP_ENV: 'local', PAYMENT_REQUIRE_TERMS: '0', ADMIN_2FA_ENABLED: 'true', OTP_STATIC: 'false', ALLOW_DEBUG_OTP: '1', SKIP_TARIFF_SEED: '1', PAYMENT_MODE: 'live', ENFORCE_PAYMENT_GATE: '0', ADMIN_2FA_BYPASS: 'false', MAIL_MAILER: 'log', DISABLE_HEARTBEAT: '1', API_AUTH_THROTTLE: '5000', SESSION_STORE: 'memory' };
const run = (args) => spawnSync(process.execPath, args, { stdio: 'inherit', env });
let r = run(['database/scripts/migrate.js', 'up']); if (r.status) process.exit(r.status);
r = run(['database/scripts/seed.js']); if (r.status) process.exit(r.status);
const testFiles = process.argv.slice(2);
r = run(['--test', '--test-concurrency=1', ...(testFiles.length ? testFiles : [process.env.TEST_FILES || 'tests/'])]);
if (process.env.KEEP_TEST_DB === '1') console.log('Test database kept at', env.DB_STORAGE); else fs.rmSync(dir, { recursive: true, force: true });
process.exit(r.status || 0);
