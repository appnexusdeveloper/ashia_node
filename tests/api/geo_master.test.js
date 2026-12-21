'use strict';
// Master Data geography: custom states/cities, cascade API, backend validation, duplicates, disable.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test`.');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app'); const G = require('../../src/services/GeoMaster');
let server; let base;
test.before(async () => { server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(async () => { server.close(); });
const get = async (p) => { const r = await fetch(base + p); return { status: r.status, body: await r.json() }; };

test('custom state + city flow through the cascade API; validation; duplicates; disable', async () => {
  await G.saveState({ country: 'CM', name: 'Test Region Z', code: 'ZZ1' });
  let s = await get('/api/locations/states?country_code=CM'); assert.ok(s.body.data.some((x) => x.code === 'ZZ1'));
  await assert.rejects(() => G.saveState({ country: 'CM', name: 'Test Region Z', code: 'ZZ2' }), /already exists/);
  await assert.rejects(() => G.saveState({ country: 'XX', name: 'A', code: 'A' }), /Unknown country/);
  await G.saveCity({ country: 'CM', state: 'ZZ1', name: 'Testville', postal_code: '1234' });
  let c = await get('/api/locations/cities?country_code=CM&state_code=ZZ1'); assert.deepEqual(c.body.data.map((x) => x.name), ['Testville']);
  await assert.rejects(() => G.saveCity({ country: 'CM', state: 'ZZ1', name: 'testville' }), /already exists/);
  await assert.rejects(() => G.saveCity({ country: 'CM', state: 'NOPE', name: 'X' }), /does not belong/);
  assert.equal(await G.validate({ country: 'CM', state: 'ZZ1', city: 'Testville' }), true);
  await assert.rejects(() => G.validate({ country: 'IN', state: 'ZZ1' }), /does not belong/);
  await assert.rejects(() => G.validate({ country: 'CM', state: 'ZZ1', city: 'Elsewhere' }), /does not belong/);
  const st = (await G.list('state', { search: 'test region', country: 'CM' })).rows[0]; assert.equal((await G.toggle('state', st.id)).status, 'Disabled');
  s = await get('/api/locations/states?country_code=CM'); assert.ok(!s.body.data.some((x) => x.code === 'ZZ1'));
  await assert.rejects(() => G.toggle('state', 999999), /not found/);
});
