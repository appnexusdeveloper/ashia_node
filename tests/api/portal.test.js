'use strict';
// End-to-end smoke test: boots the real Express app against the configured PostgreSQL database,
// signs in (password + 2FA) as the demo admin and requests every portal screen.
// Read-only: it only issues GET requests after login.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
const Portal = require('../../src/support/Portal');

let server; let base; const jar = {};
const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
async function req(path, opts = {}) {
  const res = await fetch(base + path, { redirect: 'manual', ...opts, headers: { cookie: cookies(), ...(opts.headers || {}) } });
  for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
  return res;
}
const token = (html) => (/name="_token" value="([^"]+)"/.exec(html) || [])[1];
const form = (o) => new URLSearchParams(o).toString();
const post = (path, body) => req(path, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });

test.before(async () => {
  await models.sequelize.authenticate();
  await require('../../src/middleware/session').init();
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => { server.close(); await models.sequelize.close(); });

test('public pages and guards', async () => {
  assert.equal((await req('/up')).status, 200);
  for (const p of ['/login', '/forgot-password', '/session-expired', '/access-denied']) assert.equal((await req(p)).status, 200, p);
  assert.equal((await req('/admin/dashboard')).status, 302);
  assert.equal((await req('/no-such-page')).status, 404);
});

test('login + 2FA + every portal screen renders', async () => {
  const html = await (await req('/login')).text();
  let r = await post('/login', form({ _token: token(html), email: 'admin@ashialogistics.com', password: 'Admin@12345' }));
  assert.equal(r.status, 302);
  const tf = await (await req('/2fa')).text();
  const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf);
  assert.ok(code, '2FA dev code displayed (requires APP_ENV=local, MAIL_MAILER=log)');
  const body = [`_token=${token(tf)}`, ...code[1].split('').map((d) => `code[]=${d}`)].join('&');
  r = await post('/2fa', body);
  assert.equal(r.status, 302);

  const failures = []; let n = 0;
  for (const [mk, m] of Object.entries(Portal.modules())) {
    for (const slug of Object.keys(m.screens)) {
      n++;
      const res = await req(`/admin/${mk}/${slug}`);
      const text = await res.text();
      if (!(res.status === 302 && `${mk}/${slug}` === 'payments/wallet-admin') && res.status !== 200 || /Error:|TypeError|ReferenceError/.test(text.slice(0, 4000))) failures.push(`${mk}/${slug} -> ${res.status}`);
    }
  }
  console.log(`rendered ${n} screens, ${failures.length} failures`);
  assert.deepEqual(failures, []);
  r = await req('/admin/dashboard');
  assert.equal(r.status, 302);
  assert.match(r.headers.get('location'), /dashboard\/enterprise-overview$/);
});
