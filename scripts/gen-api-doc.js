'use strict';
// Boots the app on a throwaway SQLite DB, calls every /api/v1 route as a registered customer, writes storage/tmp_docs/api.json
const { spawnSync } = require('node:child_process'); const os = require('node:os'); const path = require('node:path'); const fs = require('node:fs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashia-doc-'));
Object.assign(process.env, { DB_DIALECT: 'sqlite', DB_STORAGE: path.join(dir, 'd.sqlite'), APP_ENV: 'local', MAIL_MAILER: 'log', DISABLE_HEARTBEAT: '1', API_AUTH_THROTTLE: '50000' });
for (const a of [['database/scripts/migrate.js', 'up'], ['database/scripts/seed.js']]) if (spawnSync(process.execPath, a, { stdio: 'ignore', env: process.env }).status) throw new Error('setup failed');
const app = require('../src/app');
const segOf = (l) => { const m = String(l.regexp.source).match(/^\^((?:\\\/[A-Za-z0-9_-]+)+)/); return m ? m[1].split(String.fromCharCode(92)).join("") : ""; };
const walk = (stack, prefix, out) => { for (const l of stack) {
  if (l.route) { const p = prefix + l.route.path; for (const m of Object.keys(l.route.methods)) out.push([m.toUpperCase(), p]); }
  else if (l.name === 'router' && l.handle.stack) { const seg = segOf(l); walk(l.handle.stack, prefix + seg, out); } } };
(async () => {
  const server = app.listen(0); await new Promise((r) => server.once('listening', r)); const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (m, p, body, tok) => { try { const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: m === 'GET' ? undefined : JSON.stringify(body || {}) }); const t = await r.text(); let j; try { j = JSON.parse(t); } catch (e) { j = t.slice(0, 120); } return { status: r.status, body: j }; } catch (e) { return { status: 0, body: String(e) }; } };
  const ph = '+2376' + Date.now().toString().slice(-8);
  const reg = await call('POST', '/api/v1/auth/register', { name: 'Doc User', phone: ph, email: 'doc@example.com', password: 'Passw0rd!x', account_type: 'individual' });
  const tok = reg.body.data.access_token;
  const routes = []; const apiRouter = require('../src/routes/api'); const v1 = apiRouter.stack.find((l) => l.handle && l.handle.stack && l.handle.stack.some((x) => x.route)); walk(v1.handle.stack, '/api/v1', routes);
  const api = routes.filter(([, p]) => p.startsWith('/api/v1')).map(([m, p]) => [m, p.replace(/\/\//g, '/')]);
  const seen = new Set(); const uniq = api.filter(([m, p]) => !seen.has(m + p) && seen.add(m + p) && m !== 'OPTIONS' && m !== 'HEAD');
  const skip = /logout|close|delete-account|sessions/;
  const order = (a) => (a[0] === 'GET' ? 0 : a[0] === 'POST' ? 1 : 2);
  uniq.sort((a, b) => order(a) - order(b));
  const res = [];
  for (const [m, p] of uniq) { const url = p.replace(/:\w+/g, '1'); const r = skip.test(p) && m !== 'GET' ? { status: 'not called', body: null } : await call(m, url, {}, tok); res.push({ method: m, path: p, ...r }); }
  res.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  fs.writeFileSync('storage/tmp_docs/api.json', JSON.stringify(res)); console.log('routes', res.length); server.close(); process.exit(0);
})();
