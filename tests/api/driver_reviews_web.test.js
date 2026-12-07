'use strict';
// Drives the admin "Driver Submissions & Reviews" page like a browser: login + 2FA, load page, submit the Approve / Reject / Mark-as-paid forms with the page's CSRF token.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');

let server; let base; let drv; const jar = {};
const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
async function req(path, opts = {}) {
  const res = await fetch(base + path, { redirect: 'manual', ...opts, headers: { cookie: cookies(), ...(opts.headers || {}) } });
  for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
  return res;
}
const token = (html) => (/name="_token" value="([^"]+)"/.exec(html) || [])[1];
const post = (path, o) => req(path, { method: 'POST', body: new URLSearchParams(o).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
const text = async (path) => { const r = await req(path); return { status: r.status, html: await r.text() }; };

test.before(async () => {
  await models.sequelize.authenticate(); await require('../../src/middleware/session').init();
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  const stamp = Date.now().toString().slice(-6);
  drv = await models.Driver.create({ code: `DRW${stamp}`, name: 'Web Test Driver', phone: `+23766${stamp}9`, status: 'Available' });
  const R = models.DriverRecord;
  await R.create({ driver_id: drv.id, kind: 'document', status: 'pending_review', data: { type: 'medical', title: 'Medical certificate' } });
  await R.create({ driver_id: drv.id, kind: 'document', status: 'pending_review', data: { type: 'national_id', title: 'ID card' } });
  await R.create({ driver_id: drv.id, kind: 'advance', status: 'pending', data: { amount: 40000, reason: 'Fuel' } });
});
test.after(async () => { server.close(); await models.sequelize.close(); });

test('admin clicks Approve / Reject / Mark as paid on the driver review page', async () => {
  const login = await text('/login');
  let r = await post('/login', { _token: token(login.html), email: 'admin@ashialogistics.com', password: 'Admin@12345' }); assert.equal(r.status, 302);
  const tf = await text('/2fa'); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf.html); assert.ok(code, '2FA dev code shown');
  r = await post('/2fa', `_token=${token(tf.html)}&${code[1].split('').map((d) => `code[]=${d}`).join('&')}`); assert.equal(r.status, 302);

  let page = await text('/admin/drivers/driver-reviews?legacy=1'); assert.equal(page.status, 200);
  assert.match(page.html, /Web Test Driver/); assert.match(page.html, /Approve/); assert.match(page.html, /Driver payouts awaiting payment/);
  const csrf = token(page.html); assert.ok(csrf, 'page carries a CSRF token');
  const R = models.DriverRecord; const rec = (kind, type) => R.findOne({ where: { driver_id: drv.id, kind }, order: [['id', type === 'last' ? 'DESC' : 'ASC']] });

  // Reject without a reason -> refused, nothing changes
  const doc1 = await rec('document', 'first');
  r = await post(`/admin/driver-reviews/${doc1.id}/decision`, { _token: csrf, decision: 'reject', reason: '' }); assert.equal(r.status, 302);
  assert.equal((await doc1.reload()).status, 'pending_review');
  // Reject with a reason
  r = await post(`/admin/driver-reviews/${doc1.id}/decision`, { _token: csrf, decision: 'reject', reason: 'Blurry scan' }); assert.equal(r.status, 302);
  assert.equal((await doc1.reload()).status, 'rejected'); assert.equal(doc1.data.rejection_reason, 'Blurry scan');
  // Approve the other document, then a second click must not re-decide it
  const doc2 = await rec('document', 'last');
  r = await post(`/admin/driver-reviews/${doc2.id}/decision`, { _token: csrf, decision: 'approve', reason: '' }); assert.equal(r.status, 302);
  assert.equal((await doc2.reload()).status, 'approved');
  await post(`/admin/driver-reviews/${doc2.id}/decision`, { _token: csrf, decision: 'reject', reason: 'late' }); assert.equal((await doc2.reload()).status, 'approved');
  // Request without a CSRF token is blocked
  r = await post(`/admin/driver-reviews/${doc2.id}/decision`, { decision: 'reject', reason: 'x' }); assert.ok([403, 419].includes(r.status), `csrf blocked (${r.status})`);

  // Approve the advance -> payout appears on the page -> approve -> mark as paid
  const adv = await rec('advance', 'first'); await post(`/admin/driver-reviews/${adv.id}/decision`, { _token: csrf, decision: 'approve', reason: '' });
  assert.equal((await adv.reload()).status, 'approved');
  const payout = await models.DriverPayout.findOne({ where: { driver_id: drv.id } }); assert.ok(payout); assert.equal(payout.status, 'Pending');
  page = await text('/admin/drivers/driver-reviews?legacy=1'); assert.match(page.html, new RegExp(payout.number)); assert.match(page.html, /Approve/);
  await post(`/admin/driver-payouts/${payout.id}`, { _token: csrf, to: 'Paid', method: 'Cash', reference: 'x' });       // cannot skip approval
  assert.equal((await payout.reload()).status, 'Pending');
  await post(`/admin/driver-payouts/${payout.id}`, { _token: csrf, to: 'Approved' }); assert.equal((await payout.reload()).status, 'Approved');
  page = await text('/admin/drivers/driver-reviews?legacy=1'); assert.match(page.html, /Mark as paid/);
  await post(`/admin/driver-payouts/${payout.id}`, { _token: csrf, to: 'Paid', method: 'Cash', reference: '' }); assert.equal((await payout.reload()).status, 'Approved');   // reference required
  await post(`/admin/driver-payouts/${payout.id}`, { _token: csrf, to: 'Paid', method: 'MTN MoMo', reference: 'MM-9001' }); assert.equal((await payout.reload()).status, 'Paid');
  assert.equal((await adv.reload()).status, 'paid'); assert.equal(adv.data.paid_reference, 'MM-9001');
  page = await text('/admin/drivers/driver-reviews?legacy=1'); assert.doesNotMatch(page.html, new RegExp(`/admin/driver-payouts/${payout.id}"`));        // no longer awaiting payment
  const note = await R.findOne({ where: { driver_id: drv.id, kind: 'notification' }, order: [['id', 'DESC']] }); assert.match(note.data.title, /paid/i);
});
