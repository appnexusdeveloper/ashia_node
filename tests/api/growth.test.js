'use strict';
// Campaign tracking (open rate, conversions), push notifications, maps lookups and the Disputed payout flow.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') {
  throw new Error('These tests create records. Run them with `npm test` (isolated SQLite) - refusing to write to the configured database.');
}
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');

let server; let base; const jar = {}; let csrf;
const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
async function req(path, opts = {}) {
  const res = await fetch(base + path, { redirect: 'manual', ...opts, headers: { cookie: cookies(), accept: 'application/json', ...(opts.headers || {}) } });
  for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
  return res;
}
const token = (h) => (/name="_token" value="([^"]+)"/.exec(h) || [])[1];
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const post = (path, o = {}) => req(path, { method: 'POST', body: new URLSearchParams({ _token: csrf, ...o }).toString(), headers: FORM });
const put = (path, o = {}) => req(path, { method: 'PUT', body: new URLSearchParams({ _token: csrf, ...o }).toString(), headers: FORM });
const html = async (path) => (await req(path, { headers: { accept: 'text/html' } })).text();
const F = (a) => Object.fromEntries(a.map((v, i) => [`f[${i}]`, v]));
const off = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const sql = (q, r = {}) => models.sequelize.query(q, { replacements: r, type: 'SELECT' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = () => Date.now().toString().slice(-6) + Math.floor(Math.random() * 90 + 10);
const mkCust = (u) => models.Customer.create({ code: 'G' + u, name: 'Grow Cust ' + u, phone: '+2376' + u.slice(-8), city: 'Douala', kyc_status: 'Verified', status: 'Active' });
const kpi = (page, label) => {
  const i = page.indexOf(label); assert.ok(i >= 0, `KPI "${label}" present`);
  const m = />\s*([^<>\s][^<>]*?)\s*</.exec(page.slice(i + label.length, i + label.length + 500).replace(/^[^>]*>/, '>'));
  return m && m[1];
};
const capture = (arr) => http.createServer((rq, rs) => { let b = ''; rq.on('data', (x) => { b += x; }); rq.on('end', () => { arr.push(JSON.parse(b)); rs.end('ok'); }); });

test.before(async () => {
  await models.sequelize.authenticate();
  await require('../../src/middleware/session').init();
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  csrf = token(await html('/login'));
  await post('/login', { email: 'admin@ashialogistics.com', password: 'Admin@12345' });
  const tf = await html('/2fa'); csrf = token(tf);
  const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf)[1];
  await req('/2fa', { method: 'POST', body: [`_token=${csrf}`, ...code.split('').map((d) => `code[]=${d}`)].join('&'), headers: FORM });
});
test.after(async () => { server.close(); await models.sequelize.close(); });

test('tracking links give open rate and conversions; push goes through its gateway', async () => {
  const smsGot = []; const pushGot = [];
  const sms = capture(smsGot); const push = capture(pushGot);
  await Promise.all([sms, push].map((s) => new Promise((r) => s.listen(0, '127.0.0.1', r))));
  process.env.SMS_GATEWAY_URL = `http://127.0.0.1:${sms.address().port}`; process.env.PUSH_GATEWAY_URL = `http://127.0.0.1:${push.address().port}`;
  process.env.CAMPAIGN_LANDING_URL = 'http://127.0.0.1:1/landing';
  const u = uid(); const c1 = await mkCust(u); const name = 'Track ' + u; const start = off(0);
  const parked = (await sql("SELECT id FROM customers WHERE id <> :c AND status = 'Active'", { c: c1.id })).map((x) => x.id);
  if (parked.length) await models.sequelize.query(`UPDATE customers SET status = 'Suspended' WHERE id IN (${parked.join(',')})`);   // only c1 is eligible
  const f = (ch, st) => F([name + ch, ch, '1', '', '', start, st, 'Track me']);
  const run = async (ch) => {
    await post('/admin/data/campaigns', f(ch, 'Draft')); const [cp] = await sql('SELECT * FROM campaigns WHERE name = :n', { n: name + ch });
    await put(`/admin/data/campaigns/${cp.id}`, f(ch, 'Scheduled')); await put(`/admin/data/campaigns/${cp.id}`, f(ch, 'Live')); return cp;
  };
  const cp = await run('SMS');
  for (let i = 0; i < 40 && !(await sql('SELECT 1 FROM campaign_recipients WHERE campaign_id = :c', { c: cp.id })).length; i++) await sleep(100);
  const [rcp] = await sql('SELECT * FROM campaign_recipients WHERE campaign_id = :c', { c: cp.id }); assert.ok(rcp, 'recipient stored with a tracking code');
  assert.equal(/\/t\/([a-f0-9]+)/.exec(smsGot[0].text)[1], rcp.code, 'the SMS carries the recipient link');
  assert.equal((await fetch(base + '/t/unknowncode', { redirect: 'manual' })).status, 404);
  const hit = await fetch(base + '/t/' + rcp.code, { redirect: 'manual' }); assert.equal(hit.status, 302); assert.equal(hit.headers.get('location'), 'http://127.0.0.1:1/landing');
  const first = (await sql('SELECT clicked_at FROM campaign_recipients WHERE id = :i', { i: rcp.id }))[0].clicked_at; assert.ok(first);
  await sleep(1100); await fetch(base + '/t/' + rcp.code, { redirect: 'manual' });
  assert.equal((await sql('SELECT clicked_at FROM campaign_recipients WHERE id = :i', { i: rcp.id }))[0].clicked_at, first, 'only the first click is stamped');
  await post('/admin/workflow/bookings', { customer_id: c1.id, service: 'Road Freight', origin: 'Douala', destination: 'Kribi', pickup_date: off(2), amount: 1000 });
  const camp = require('../../src/support/DatasetMetrics').KPI['crm/campaigns'];
  const [open] = await sql('SELECT COUNT(sent_at) AS s, COUNT(clicked_at) AS k FROM campaign_recipients WHERE campaign_id = :c', { c: cp.id });   // this campaign only: earlier test files send campaigns too
  assert.deepEqual([Number(open.s), Number(open.k)], [1, 1], 'open rate 1 of 1'); assert.match(String(await camp['Avg. Open Rate']()), /%$/); assert.equal(Number(await camp.Conversions()), 1, 'the clicker went on to book');

  assert.equal((await post('/admin/workflow/devices', { customer_id: c1.id, token: 'tok-' + u + '-abcdef', platform: 'android' })).status, 201);
  assert.equal((await post('/admin/workflow/devices', { customer_id: c1.id, token: 'x' })).status, 422, 'short token refused');
  await run('Push');
  for (let i = 0; i < 40 && !pushGot.length; i++) await sleep(100);
  assert.equal(pushGot.length, 1); assert.equal(pushGot[0].token, 'tok-' + u + '-abcdef'); assert.equal(pushGot[0].title, name + 'Push');
  assert.ok(Number(await require('../../src/support/DatasetMetrics').KPI['crm/channels']['Push Sent']()) >= 1);
  sms.close(); push.close(); for (const k of ['SMS_GATEWAY_URL', 'PUSH_GATEWAY_URL', 'CAMPAIGN_LANDING_URL']) delete process.env[k];
  if (parked.length) await models.sequelize.query(`UPDATE customers SET status = 'Active' WHERE id IN (${parked.join(',')})`);   // restore the other customers
});

test('maps: a blank tariff distance is looked up and every call is logged', async () => {
  const calls = [];
  const srv = http.createServer((rq, rs) => { calls.push(rq.url); rs.end(rq.url.startsWith('/search') ? JSON.stringify([{ lat: '4.05', lon: '9.7' }]) : JSON.stringify({ routes: [{ distance: 236400 }] })); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  process.env.MAPS_GEOCODE_URL = `http://127.0.0.1:${srv.address().port}`; process.env.MAPS_ROUTE_URL = process.env.MAPS_GEOCODE_URL;
  const u = uid(); const since = new Date(Date.now() - 60000).toISOString().slice(0, 19).replace('T', ' ');
  await post('/admin/data/tariffs', F([`Douala → Yaoundé ${u}`, '', 'Heavy', '350000', '780', off(-1), 'Draft']));
  const [t] = await sql('SELECT * FROM tariffs WHERE route LIKE :r', { r: '%' + u }); assert.ok(t); assert.equal(Number(t.distance_km), 236, 'distance filled from the route service');
  await post('/admin/data/tariffs', F([`Kribi → Limbe ${u}`, '90', 'Heavy', '100000', '500', off(-1), 'Draft']));
  assert.equal(Number((await sql('SELECT distance_km FROM tariffs WHERE route LIKE :r', { r: 'Kribi%' + u }))[0].distance_km), 90, 'a typed distance is kept');
  assert.equal(calls.length, 3, 'two geocodes + one route call, none for the typed distance');
  await sleep(400);
  assert.equal(Number((await sql('SELECT COUNT(*) AS c FROM maps_requests WHERE created_at >= :d', { d: since }))[0].c), 3, 'each call logged');
  process.env.MAPS_GEOCODE_URL = 'http://127.0.0.1:9';   // dead service must not block the save
  await post('/admin/data/tariffs', F([`Garoua → Maroua ${u}`, '', 'Heavy', '100000', '500', off(-1), 'Draft']));
  assert.equal((await sql('SELECT 1 FROM tariffs WHERE route LIKE :r', { r: 'Garoua%' + u })).length, 1, 'saved without a distance');
  srv.close(); delete process.env.MAPS_GEOCODE_URL; delete process.env.MAPS_ROUTE_URL;
  assert.equal((await req('/admin/integrations/maps-gps', { headers: { accept: 'text/html' } })).status, 200);
});

test('payouts: Disputed status flow', async () => {
  const u = uid(); const P = require('../../src/services/Payouts');
  const t = await models.Transporter.create({ code: 'PT' + u, name: 'Payout Carrier ' + u, country: 'Cameroon', rating: 4, status: 'Active' });
  const now = new Date().toISOString();
  await models.sequelize.query("INSERT INTO transporter_payouts (number, transporter_id, gross, commission, method, status, created_at, updated_at) VALUES (:n, :t, 100000, 10000, :m, 'Pending', :d, :d)", { replacements: { n: 'PAY-' + u, t: t.id, m: P.METHODS[0], d: now } });
  const [p] = await sql('SELECT * FROM transporter_payouts WHERE number = :n', { n: 'PAY-' + u });
  const to = (status) => put(`/admin/data/transporter_pay/${p.id}`, F([p.number, t.name, '0', '100000', '10000', '90000', P.METHODS[0], status]));
  const st = async () => (await sql('SELECT status FROM transporter_payouts WHERE id = :i', { i: p.id }))[0].status;
  await to('Disputed'); assert.equal(await st(), 'Disputed', 'pending -> disputed');
  assert.ok(Number(kpi(await html('/admin/finance/transporter-payments'), 'Disputed').replace(/,/g, '')) >= 90000, 'disputed net amount shown');
  await to('Paid'); assert.equal(await st(), 'Disputed', 'a disputed payout cannot be paid directly');
  await to('Pending'); assert.equal(await st(), 'Pending', 'dispute resolved -> pending');
  await to('Approved'); await to('Disputed'); assert.equal(await st(), 'Disputed', 'approved -> disputed');
  await to('Cancelled'); assert.equal(await st(), 'Cancelled'); await to('Pending'); assert.equal(await st(), 'Cancelled', 'cancelled is final');
});
