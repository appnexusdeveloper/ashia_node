'use strict';
// Starts the app on a throwaway SQLite DB with a demo transporter (active, vehicle, driver, awarded + accepted job), calls every transporter endpoint
// and writes storage/tmp_docs/partner_api.json plus docs/ASHIA_Transporter_App.postman_collection.json.
const { spawnSync } = require('node:child_process'); const os = require('node:os'); const path = require('node:path'); const fs = require('node:fs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashia-pdoc-'));
Object.assign(process.env, { DB_DIALECT: 'sqlite', DB_STORAGE: path.join(dir, 'd.sqlite'), APP_ENV: 'local', MAIL_MAILER: 'log', DISABLE_HEARTBEAT: '1', API_AUTH_THROTTLE: '50000' });
for (const a of [['database/scripts/migrate.js', 'up'], ['database/scripts/seed.js']]) if (spawnSync(process.execPath, a, { stdio: 'ignore', env: process.env }).status) throw new Error('setup failed');
const app = require('../src/app'); const models = require('../src/models'); const Marketplace = require('../src/services/Marketplace');
const md = fs.readFileSync('docs/Transporter_App_API_Endpoints.md', 'utf8'); let section = '';
const spec = [];
for (const l of md.split('\n')) {
  const h = /^## (Step \d+) — (.+)$/.exec(l); if (h) section = `${h[1]} — ${h[2]}`;
  const m = /^\| (\d+) \| (.+?) \| (GET|POST|PUT|PATCH|DELETE) \| `([^`]+)`/.exec(l);
  if (m) spec.push({ n: +m[1], name: m[2], method: m[3], path: m[4], section, pub: /^\/(app|master|legal)\b|^\/auth\/(register|login|refresh|otp|forgot|reset|social)/.test(m[4].split('?')[0]) });
}
(async () => {
  const server = app.listen(0); await new Promise((r) => server.once('listening', r)); const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  const call = async (m, p, body, tok) => { try { const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: m === 'GET' ? undefined : JSON.stringify(body || {}) }); const t = await r.text(); let j; try { j = JSON.parse(t); } catch (e) { j = t.slice(0, 100); } return { status: r.status, body: j }; } catch (e) { return { status: 0, body: String(e) }; } };
  const st = Date.now().toString().slice(-6);
  const cu = await models.Customer.create({ code: `C${st}`, name: 'Demo Shipper' });
  const load = await models.MarketplaceLoad.create({ number: `LD-${st}`, customer_id: cu.id, cargo: 'Cocoa 20t', origin: 'Douala', destination: 'Yaoundé', weight_t: 20, budget: 900000, closes_at: new Date(Date.now() + 7 * 864e5), status: 'Open' });
  const reg = await call('POST', '/auth/register', { name: `Sahel Transport ${st}`, phone: `+23767${st}1`, email: `demo${st}@example.com`, password: 'Passw0rd!x', account_type: 'transporter' });
  const tok = reg.body.data.access_token; await call('GET', '/partner/profile', null, tok);
  const tr = await models.Transporter.findOne({ where: { user_id: reg.body.data.user.id } }); await tr.update({ status: 'Active' });
  const v = await call('POST', '/partner/vehicles', { plate: `LT-${st}-KD`, type: 'rigid_truck', capacity: '30t' }, tok);
  const d = await call('POST', '/partner/drivers', { name: 'Jean Mbarga', phone: `+23766${st}5`, licence: 'CM-L-5' }, tok);
  const q = await call('POST', `/partner/opportunities/${load.id}/quotes`, { amount: 850000, eta_days: 2 }, tok);
  await Marketplace.award(await models.MarketplaceLoad.findByPk(load.id), await models.MarketplaceBid.findByPk(q.body.data.id), null);
  await call('POST', `/partner/jobs/${load.id}/accept`, {}, tok);
  const ids = { vehicle: v.body.data.id, driver: d.body.data.id, load: load.id, bid: q.body.data.id };
  const res = []; const skip = /logout|sessions\/|deactivate|devices\/|social/;
  const ord = (e) => (e.method === 'GET' ? 0 : 1);
  for (const e of [...spec].sort((a, b) => ord(a) - ord(b) || a.n - b.n)) {
    const p = e.path.replace(/\/(vehicles|trailers)\/\{id\}/, `/$1/${ids.vehicle}`).replace(/\/drivers\/\{id\}/, `/drivers/${ids.driver}`).replace(/\/quotes\/\{id\}/, `/quotes/${ids.bid}`).replace(/\/(opportunities|jobs|trips)\/\{id\}/, `/$1/${ids.load}`).replace(/\/earnings\/jobs\/\{id\}/, `/earnings/jobs/${ids.load}`).replace(/\{id\}/g, '1').replace(/\{\w+\}/g, '1');
    const r = (e.method !== 'GET' && skip.test(e.path)) ? { status: 'not called', body: null } : await call(e.method, p, {}, e.pub ? null : tok);
    res.push({ ...e, ...r });
  }
  res.sort((a, b) => a.n - b.n);
  fs.mkdirSync('storage/tmp_docs', { recursive: true }); fs.writeFileSync('storage/tmp_docs/partner_api.json', JSON.stringify(res));
  const item = (e) => ({ name: `${e.n}. ${e.name}`, request: { method: e.method, header: [{ key: 'Accept-Language', value: 'en' }, ...(e.method !== 'GET' ? [{ key: 'Content-Type', value: 'application/json' }, { key: 'Idempotency-Key', value: '{{$guid}}' }] : [])], ...(e.pub ? { auth: { type: 'noauth' } } : {}), ...(e.method !== 'GET' ? { body: { mode: 'raw', raw: '{}' } } : {}), url: { raw: '{{base_url}}/api/v1' + e.path.replace(/\{(\w+)\}/g, ':$1'), host: ['{{base_url}}'], path: ['api', 'v1', ...e.path.split('?')[0].replace(/^\//, '').split('/').map((s) => s.replace(/\{(\w+)\}/, ':$1'))] }, description: e.pub ? 'Public' : 'Requires Bearer token' } });
  const groups = {}; for (const e of spec) (groups[e.section] = groups[e.section] || []).push(item(e));
  const login = { listen: 'test', script: { type: 'text/javascript', exec: ["const j = pm.response.json(); if (j.data && j.data.access_token) { pm.collectionVariables.set('partner_token', j.data.access_token); }"] } };
  const col = { info: { name: 'ASHIA Transporter App API', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{partner_token}}', type: 'string' }] }, variable: [{ key: 'base_url', value: 'http://127.0.0.1:8000' }, { key: 'partner_token', value: '' }], item: Object.entries(groups).map(([name, items]) => ({ name, item: items })) };
  for (const g of col.item) for (const i of g.item) if (/auth\/(login|register|otp\/verify|refresh|social)/.test(i.request.url.raw)) i.event = [login];
  fs.writeFileSync('docs/ASHIA_Transporter_App.postman_collection.json', JSON.stringify(col, null, 2));
  console.log('endpoints', res.length); process.exit(0);
})();
