'use strict';
// Starts the app on a throwaway SQLite DB with a demo driver + trip, calls every driver endpoint, writes storage/tmp_docs/driver_api.json and a Postman collection.
const { spawnSync } = require('node:child_process'); const os = require('node:os'); const path = require('node:path'); const fs = require('node:fs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashia-ddoc-'));
Object.assign(process.env, { DB_DIALECT: 'sqlite', DB_STORAGE: path.join(dir, 'd.sqlite'), APP_ENV: 'local', MAIL_MAILER: 'log', DISABLE_HEARTBEAT: '1', API_AUTH_THROTTLE: '50000' });
for (const a of [['database/scripts/migrate.js', 'up'], ['database/scripts/seed.js']]) if (spawnSync(process.execPath, a, { stdio: 'ignore', env: process.env }).status) throw new Error('setup failed');
const app = require('../src/app'); const models = require('../src/models');
const md = fs.readFileSync('docs/DRIVER_APP_API_ENDPOINTS.md', 'utf8'); let section = '';
const spec = []; for (const l of md.split('\n')) { const h = /^## \d+\. (.+?)( \(|$)/.exec(l); if (h) section = h[1]; const m = /^\| (\d+) \| (GET|POST|PUT|PATCH|DELETE) \| `([^`]+)` \| ([^|]+)\|/.exec(l); if (m) spec.push({ n: +m[1], method: m[2], path: m[3], name: m[4].replace(/\*\*Public\*\*/, '').trim(), pub: /\*\*Public\*\*/.test(m[4]), section }); }
(async () => {
  const server = app.listen(0); await new Promise((r) => server.once('listening', r)); const base = `http://127.0.0.1:${server.address().port}/api/v1/driver`;
  const call = async (m, p, body, tok) => { try { const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: m === 'GET' ? undefined : JSON.stringify(body || {}) }); const t = await r.text(); let j; try { j = JSON.parse(t); } catch (e) { j = t.slice(0, 100); } return { status: r.status, body: j }; } catch (e) { return { status: 0, body: String(e) }; } };
  const st = Date.now().toString().slice(-6); const phone = `+23766${st}1`;
  const cu = await models.Customer.create({ code: `C${st}`, name: 'Demo Customer' });
  const drv = await models.Driver.create({ code: `DRV${st}`, name: 'Jean Mbarga', phone, status: 'Available', rating: 4.6 });
  const veh = await models.Vehicle.create({ plate: `LT-${st}-KD`, type: 'Rigid truck', capacity: '10t', status: 'Available' });
  const sh = await models.Shipment.create({ customer_id: cu.id, number: `SHP${st}`, service: 'Domestic Road Freight', origin: 'Douala', destination: 'Yaoundé', status: 'Pending', containers: 3, receiver_name: 'Receiver', receiver_phone: '+237670000001' });
  const trip = await models.Dispatch.create({ shipment_id: sh.id, vehicle_id: veh.id, driver_id: drv.id, status: 'Assigned', dispatched_at: new Date() });
  const v = await call('POST', '/auth/activate/verify-details', { driver_id: drv.code, phone });
  const o = await call('POST', '/auth/otp/verify', { login: phone, otp: v.body.data.debug_otp }); const tok = o.body.data.access_token;
  await call('POST', '/auth/activate/set-credentials', { password: 'Drive#2026ok', pin: '4821' }, tok);
  const res = []; const skip = /logout|sessions\/|deactivation|devices\/|\/pod\b.*POST/;
  const ord = (e) => (e.method === 'GET' ? 0 : 1);
  for (const e of [...spec].sort((a, b) => ord(a) - ord(b) || a.n - b.n)) {
    const url = e.path.replace(/\{id\}/g, trip.id).replace(/\{vehicle\}|\/vehicles\/\{id\}/g, `/vehicles/${veh.id}`).replace(/\{\w+\}/g, '1');
    const r = (e.method !== 'GET' && skip.test(e.method + ' ' + e.path)) ? { status: 'not called', body: null } : await call(e.method, url.replace('/assignments/' + trip.id, '/assignments/' + trip.id), {}, e.pub ? null : tok);
    res.push({ ...e, ...r });
  }
  res.sort((a, b) => a.n - b.n);
  fs.mkdirSync('storage/tmp_docs', { recursive: true }); fs.writeFileSync('storage/tmp_docs/driver_api.json', JSON.stringify(res));
  const item = (e) => ({ name: `${e.n}. ${e.name}`, request: { method: e.method, header: [{ key: 'Accept-Language', value: 'en' }, { key: 'X-Device-Id', value: '{{device_id}}' }, ...(e.method !== 'GET' ? [{ key: 'Content-Type', value: 'application/json' }, { key: 'Idempotency-Key', value: '{{$guid}}' }] : [])], ...(e.pub ? { auth: { type: 'noauth' } } : {}), ...(e.method !== 'GET' ? { body: { mode: 'raw', raw: '{}' } } : {}), url: { raw: '{{base_url}}/api/v1/driver' + e.path.replace(/\{(\w+)\}/g, ':$1'), host: ['{{base_url}}'], path: ['api', 'v1', 'driver', ...e.path.replace(/^\//, '').split('/').map((s) => s.replace(/\{(\w+)\}/, ':$1'))] }, description: `${e.section}${e.pub ? ' (public)' : ' - requires Bearer token'}` } });
  const groups = {}; for (const e of spec) (groups[e.section] = groups[e.section] || []).push(item(e));
  const login = { listen: 'test', script: { type: 'text/javascript', exec: ["const j = pm.response.json(); if (j.data && j.data.access_token) { pm.collectionVariables.set('driver_token', j.data.access_token); }"] } };
  const col = { info: { name: 'ASHIA Driver App API', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{driver_token}}', type: 'string' }] }, variable: [{ key: 'base_url', value: 'http://127.0.0.1:8000' }, { key: 'driver_token', value: '' }, { key: 'device_id', value: 'postman-device-1' }], item: Object.entries(groups).map(([name, item]) => ({ name, item })) };
  for (const g of col.item) for (const i of g.item) if (/auth\/(login|otp\/verify|refresh|pin\/login)/.test(i.request.url.raw)) i.event = [login];
  fs.writeFileSync('docs/ASHIA_Driver_App.postman_collection.json', JSON.stringify(col, null, 2));
  console.log('endpoints', res.length); process.exit(0);
})();
