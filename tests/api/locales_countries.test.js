'use strict';
// Languages and country order must agree across the customer, driver and transporter APIs.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
let server; let base;
const get = async (p) => { const r = await fetch(`${base}${p}`); return { status: r.status, body: await r.json().catch(() => ({})) }; };
test.before(async () => {
  await models.sequelize.authenticate();
  await require('../../src/services/IntlFreight').ensureReference();
  await models.sequelize.query('UPDATE countries SET operating_registration = 0');
  await models.sequelize.query("UPDATE countries SET operating_registration = 1 WHERE iso2 IN ('TD','CM','CF','GA','CG','NE','NG','IN')");
  await require('../../src/services/OperatingCountries').refresh(true);
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => { server.close(); await models.sequelize.close(); });

test('every language endpoint offers the same list as app config (en, fr; no Arabic)', async () => {
  const cfg = (await get('/api/v1/app/config')).body.data.supported_locales; assert.deepEqual(cfg, ['en', 'fr']);
  assert.deepEqual((await get('/api/v1/app/languages')).body.data.map((x) => x.code), cfg);
  assert.deepEqual((await get('/api/v1/languages')).body.data.map((x) => x.code), cfg);
  assert.deepEqual((await get('/api/v1/mobile/app-info')).body.supported_languages || (await get('/api/v1/mobile/app-info')).body.data.supported_languages, cfg);
  assert.equal((await get('/api/v1/app/translations/ar')).status, 404); assert.equal((await get('/api/v1/app/translations/fr')).status, 200);
});
test('/master/countries lists Chad and the operating countries first with operating:true', async () => {
  const d = (await get('/api/v1/master/countries')).body.data;
  assert.deepEqual(d.slice(0, 8).map((c) => c.code), ['TD', 'CM', 'CF', 'GA', 'CG', 'NE', 'NG', 'IN']); assert.ok(d.slice(0, 8).every((c) => c.operating === true));
  assert.ok(d.slice(8).every((c) => c.operating === false)); assert.ok(d.length > 50);
  const c2 = (await get('/api/v1/countries')).body.data; if (Array.isArray(c2)) assert.equal(c2[0].code, 'TD');
});
