'use strict';
// Admin approves/rejects transporter submissions on the Driver & Transporter review page, driven like a browser (login + 2FA + CSRF).
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');

let server; let base; let tr; let usr; const jar = {};
const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
async function req(path, opts = {}) {
  const res = await fetch(base + path, { redirect: 'manual', ...opts, headers: { cookie: cookies(), ...(opts.headers || {}) } });
  for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
  return res;
}
const token = (html) => (/name="_token" value="([^"]+)"/.exec(html) || [])[1];
const post = (path, o) => req(path, { method: 'POST', body: typeof o === 'string' ? o : new URLSearchParams(o).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
const text = async (path) => { const r = await req(path); return { status: r.status, html: await r.text() }; };

test.before(async () => {
  await models.sequelize.authenticate(); await require('../../src/middleware/session').init();
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  const stamp = Date.now().toString().slice(-6);
  usr = await models.AppUser.create({ name: 'Web Partner', phone: `+23767${stamp}1`, email: `wp${stamp}@example.com`, password: 'Passw0rd!x', role: 'transporter', account_type: 'transporter', is_active: true, partner_status: 'pending' });
  tr = await models.Transporter.create({ code: `TRW${stamp}`, name: `Web Transport ${stamp}`, status: 'Pending', user_id: usr.id });
  const mk = (kind, status, data) => models.PartnerRecord.create({ transporter_id: tr.id, kind, status, data });
  await mk('registration', 'pending_review', {}); await mk('document', 'pending_review', { type: 'insurance' });
  await mk('payout_account', 'active', { type: 'bank', account_name: 'Web', verification: 'pending' }); await mk('deactivation', 'pending', { reason: 'Closing' });
});
test.after(async () => { server.close(); await models.sequelize.close(); });

test('admin approves/rejects transporter submissions with real effects', async () => {
  const login = await text('/login'); let r = await post('/login', { _token: token(login.html), email: 'admin@ashialogistics.com', password: 'Admin@12345' }); assert.equal(r.status, 302);
  const tf = await text('/2fa'); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf.html); assert.ok(code);
  r = await post('/2fa', `_token=${token(tf.html)}&${code[1].split('').map((d) => `code[]=${d}`).join('&')}`); assert.equal(r.status, 302);
  const page = await text('/admin/drivers/driver-reviews?legacy=1'); assert.equal(page.status, 200); assert.match(page.html, /Transporter submissions/); assert.match(page.html, new RegExp(tr.name));
  const csrf = token(page.html); const P = models.PartnerRecord; const rec = (kind) => P.findOne({ where: { transporter_id: tr.id, kind } });
  const decide = (id, o) => post(`/admin/partner-reviews/${id}/decision`, { _token: csrf, ...o });

  const doc = await rec('document');
  await decide(doc.id, { decision: 'reject', reason: '' }); assert.equal((await doc.reload()).status, 'pending_review');                    // reason required
  await decide(doc.id, { decision: 'reject', reason: 'Expired policy' }); assert.equal((await doc.reload()).status, 'rejected'); assert.equal(doc.data.rejection_reason, 'Expired policy');
  await decide(doc.id, { decision: 'approve', reason: '' }); assert.equal((await doc.reload()).status, 'rejected');                          // cannot re-decide
  const reg = await rec('registration'); await tr.update({ country: null, city: null, state: null });
  await decide(reg.id, { decision: 'approve', reason: '' }); assert.equal((await reg.reload()).status, 'pending_review', 'no approval without country, city and state'); assert.notEqual((await tr.reload()).status, 'Active');
  await tr.update({ country: 'Cameroon', city: 'Douala', state: 'Littoral' }); await decide(reg.id, { decision: 'approve', reason: '' });
  assert.equal((await reg.reload()).status, 'approved'); assert.equal((await tr.reload()).status, 'Active'); assert.equal((await usr.reload()).partner_status, 'approved');
  const pa = await rec('payout_account'); await decide(pa.id, { decision: 'approve', reason: '' }); assert.equal((await pa.reload()).data.verification, 'verified');
  r = await post(`/admin/partner-reviews/${pa.id}/decision`, { decision: 'reject', reason: 'x' }); assert.ok([403, 419].includes(r.status), `csrf blocked (${r.status})`);
  const de = await rec('deactivation'); await decide(de.id, { decision: 'approve', reason: '' });
  assert.equal((await de.reload()).status, 'approved'); assert.equal((await tr.reload()).status, 'Inactive'); assert.equal((await usr.reload()).is_active, false);
  assert.ok(await P.findOne({ where: { transporter_id: tr.id, kind: 'notification' } }));
});

test('admin Create Load form saves the extended load details', async () => {
  const page = await text('/admin/marketplace/create-load'); assert.equal(page.status, 200);
  const csrf = token(page.html); const stamp = Date.now().toString().slice(-6);
  const cu = await models.Customer.create({ code: `CF${stamp}`, name: `Form Shipper ${stamp}` });
  const f = (k, v) => [`f[${k}]`, v];
  const body = new URLSearchParams([['_token', csrf], f('Customer *', cu.name), f('Cargo Description *', 'Rice 20t'), f('Pickup *', 'Douala'), f('Delivery *', 'Yaoundé'), f('Weight (t) *', '20'), f('Budget *', '900000'), f('Cargo Type', 'General'), f('Volume (m³)', '76'), f('Packaging', 'Pallets'), f('Pickup Date', '2026-12-09'), f('Delivery Date', '2026-12-12'), f('Expected Rate From', '800000'), f('Expected Rate To', '950000'), f('Required Vehicle Type', 'Truck 20-40t'), f('Special Instructions', 'Keep dry')]).toString();
  const r = await post('/admin/form/marketplace/create-load', body); assert.equal(r.status, 302);
  const l = await models.MarketplaceLoad.findOne({ where: { customer_id: cu.id } }); assert.ok(l, 'load created');
  assert.equal(l.cargo_type, 'general'); assert.equal(Number(l.volume_m3), 76); assert.equal(l.packaging, 'Pallets'); assert.equal(l.pickup_date, '2026-12-09'); assert.equal(Number(l.rate_max), 950000); assert.equal(l.vehicle_type, 'Truck 20-40t');
  const bad = new URLSearchParams([['_token', csrf], f('Customer *', cu.name), f('Cargo Description *', 'x'), f('Pickup *', 'A'), f('Delivery *', 'B'), f('Weight (t) *', '1'), f('Budget *', '1'), f('Expected Rate From', '900'), f('Expected Rate To', '100')]).toString();
  await post('/admin/form/marketplace/create-load', bad); assert.equal(await models.MarketplaceLoad.count({ where: { customer_id: cu.id } }), 1);       // min > max rejected
});
