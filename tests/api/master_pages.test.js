'use strict';
// Authenticated render + route tests for the Master Data pages (geography, service categories, cargo types, vehicle types).
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test`.');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
let server; let base; let jar = {}; let csrf;
const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
async function req(path, opts = {}) {
  const res = await fetch(base + path, { redirect: 'manual', ...opts, headers: { cookie: cookies(), ...(opts.headers || {}) } });
  for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
  return res;
}
const token = (h) => (/name="_token" value="([^"]+)"/.exec(h) || [])[1];
const form = (path, body) => req(path, { method: 'POST', body: new URLSearchParams(body).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' } });
async function login(email, password) {
  jar = {}; const page = await (await req('/login')).text();
  let r = await req('/login', { method: 'POST', body: new URLSearchParams({ _token: token(page), email, password }).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } }); assert.equal(r.status, 302);
  const tf = await (await req('/2fa')).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf);
  r = await req('/2fa', { method: 'POST', body: `_token=${token(tf)}&${code[1].split('').map((d) => `code[]=${d}`).join('&')}`, headers: { 'content-type': 'application/x-www-form-urlencoded' } }); assert.equal(r.status, 302);
  csrf = token(await (await req('/admin/master/cargo-types')).text());
}
test.before(async () => { server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(async () => { server.close(); });

test('master data pages render and routes work end-to-end', async () => {
  await login('admin@ashialogistics.com', 'Admin@12345');
  for (const p of ['geography', 'geography?tab=countries', 'geography?tab=cities', 'service-categories', 'cargo-types', 'vehicle-types?view=1', 'service-categories?search=dom&status=Active']) {
    const r = await req('/admin/master/' + p); const t = await r.text(); assert.equal(r.status, 200, p + ' ' + t.slice(0, 300)); assert.ok(t.includes('<table'), p);
  }
  let r = await form('/admin/master/items/cargo-types/save', { _token: csrf, name: 'Page Test Cargo', classification: 'general' }); const j = await r.json(); assert.equal(r.status, 200, JSON.stringify(j));
  r = await req('/admin/master/items/cargo-types/' + j.id, { headers: { accept: 'application/json' } }); assert.equal((await r.json()).item.name, 'Page Test Cargo');
  r = await req('/admin/master/items/cargo-types/999999', { headers: { accept: 'application/json' } }); assert.equal(r.status, 404);
  r = await req('/admin/master/items/nope/data', { headers: { accept: 'application/json' } }); assert.equal(r.status, 404);
  r = await form('/admin/master/items/cargo-types/save', { _token: csrf, name: '', classification: 'general' }); assert.equal(r.status, 422);
  r = await form('/admin/master/items/cargo-types/' + j.id + '/toggle', { _token: csrf }); assert.equal((await r.json()).status, 'Disabled');
  r = await form('/admin/master/geography/states/save', { _token: csrf, country: 'CM', name: 'Page Test State', code: 'PT9' }); assert.equal(r.status, 200);
  r = await form('/admin/master/geography/cities/save', { _token: csrf, country: 'CM', state: 'PT9', name: 'Page Test City' }); assert.equal(r.status, 200);
  r = await form('/admin/master/geography/cities/save', { _token: csrf, country: 'IN', state: 'PT9', name: 'Bad' }); assert.equal(r.status, 422);
  const t = await (await req('/admin/master/geography?tab=cities&search=page%20test')).text(); assert.ok(t.includes('Page Test City'));
  jar = {}; r = await req('/admin/master/cargo-types'); assert.ok([302, 401, 403].includes(r.status));
  r = await form('/admin/master/items/cargo-types/save', { name: 'x' }); assert.ok([302, 401, 403, 419].includes(r.status));
});

test('lookup endpoints for forms', async () => {
  await login('admin@ashialogistics.com', 'Admin@12345'); const j = async (p) => { const r = await req('/admin/master/lookup/' + p, { headers: { accept: 'application/json' } }); return { s: r.status, b: await r.json() }; };
  assert.equal((await j('partners?country=CM')).s, 200); assert.equal((await j('tax?country=CM&date=2099-01-01')).b.data, null);
  assert.equal((await j('documents?country=CM&mode=Road')).s, 200); assert.equal((await j('nope')).s, 404); assert.ok((await j('vehicle-capacity?type=Nothing')).b.data.capacity_kg === null);
  assert.equal((await j('cargo?name=General%20Cargo')).b.data.attrs.classification, 'general');
});
