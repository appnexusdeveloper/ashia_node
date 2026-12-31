'use strict';
// Parcel & Express workflow: locked quote -> payment -> assign -> pickup -> delivery, plus the exception paths.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
const P = require('../../src/services/ParcelFlow');

let server; let base; let C; let T; let D; let transporter; let driver;
const stamp = Date.now().toString().slice(-6);
const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
const sql = (q, r = {}) => models.sequelize.query(q, { replacements: r, type: 'SELECT' });
const run = (q, r = {}) => models.sequelize.query(q, { replacements: r });
async function api(method, path, { body, token, form } = {}) {
  const headers = { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(form ? {} : { 'content-type': 'application/json' }) };
  const res = await fetch(`${base}/api/v1${path}`, { method, headers, body: form || (body === undefined ? undefined : JSON.stringify(body)) });
  return { status: res.status, body: await res.json() };
}
const PNG = Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001080600000', 'hex');
const withPhoto = (fields) => { const f = new FormData(); for (const [k, v] of Object.entries(fields)) f.append(k, String(v)); f.append('photo', new Blob([PNG], { type: 'image/png' }), 'p.png'); return f; };
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body.data; };
const register = async (suffix, account_type) => ok(await api('POST', '/auth/register', { body: { name: `Parcel ${suffix}`, phone: `+23768${stamp}${suffix}`, email: `p${suffix}${stamp}@example.com`, password: 'Passw0rd!x', account_type } }), 201).access_token;

const SHIP = { origin: 'Douala', destination: 'Kribi', pickup_address: 'Akwa', delivery_address: 'Plage', receiver_name: 'Rose', receiver_phone: '+237699000111', category: 'documents', weight_kg: 2, length_cm: 20, width_cm: 15, height_cm: 5, service_level: 'standard', declaration: true };
const quote = async (extra = {}) => ok(await api('POST', '/parcel/quote', { body: { ...SHIP, pickup_date: day(2), ...extra } })).levels[0];

/** Draft -> submit -> verified payment. */
async function book() {
  const q = await quote();
  const dr = ok(await api('POST', '/customer/bookings/drafts', { token: C, body: { service: 'express_parcel' } }), 201);
  ok(await api('PUT', `/customer/bookings/drafts/${dr.id}/parcel`, { token: C, body: { ...SHIP, pickup_date: day(2), quote_id: q.quote_id } }));
  const sub = ok(await api('POST', `/customer/bookings/drafts/${dr.id}/submit`, { token: C }), 201);
  assert.equal(sub.amount, q.total, 'the quoted price holds');
  const [p] = await sql('SELECT * FROM parcel_orders WHERE booking_id=:b', { b: sub.id });
  assert.equal(p.status, 'PAYMENT_PENDING');
  return p;
}
async function pay(p) {
  await run("UPDATE bookings SET payment_status='Paid' WHERE id=:i", { i: p.booking_id });
  await run('UPDATE invoices SET paid=amount WHERE booking_id=:b', { b: p.booking_id });
  return P.sync(await P.load(p.id));
}
const assign = async (p) => { const r = ok(await api('POST', '/partner/parcels/assign', { token: T, body: { parcel_ids: [p.id], driver_id: driver } })); assert.deepEqual(r.failed, []); };
const stop = (p, path, fields, photo = true) => api('POST', `/driver/parcels/${p.id}/${path}`, photo ? { token: D, form: withPhoto(fields) } : { token: D, body: fields });
const PICKUP = (p, extra = {}) => ({ sender_verified: true, barcode: p.number, pieces: 1, weight_kg: 2, length_cm: 20, width_cm: 15, height_cm: 5, ...extra });
const admin = { type: 'admin', id: 1 };

test.before(async () => {
  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
  const t = new Date();
  await run("INSERT INTO tariffs (route, distance_km, vehicle_class, base_rate, per_km, valid_from, status, created_at, updated_at) VALUES ('Douala → Kribi', 170, 'Light', 60000, 280, :d, 'Active', :t, :t)", { d: day(-5), t });
  C = await register('1', 'individual'); T = await register('2', 'transporter'); D = await register('3', 'driver');
  ok(await api('GET', '/partner/parcels', { token: T }));
  const [u] = await sql('SELECT id FROM app_accounts WHERE email=:e', { e: `p2${stamp}@example.com` });
  [{ id: transporter }] = await sql('SELECT id FROM transporters WHERE user_id=:u', { u: u.id });
  await run("UPDATE transporters SET status='Suspended' WHERE id<>:i", { i: transporter });
  await run("UPDATE transporters SET status='Active' WHERE id=:i", { i: transporter });
  const [du] = await sql('SELECT id FROM app_accounts WHERE email=:e', { e: `p3${stamp}@example.com` });
  const d = (await models.Driver.findOne({ where: { user_id: du.id } })) || await models.Driver.create({ code: `DRV-P${stamp}`, name: 'Parcel Rider', phone: `+23768${stamp}3`, user_id: du.id, status: 'Available' });
  await run('UPDATE drivers SET transporter_id=:t WHERE id=:i', { t: transporter, i: d.id }); driver = d.id;
  if (!(await sql('SELECT id FROM commission_settings WHERE booking_id IS NULL AND transporter_id IS NULL')).length) await run('INSERT INTO commission_settings (percent, effective_from, created_at, updated_at) VALUES (10, :f, :t, :t)', { f: new Date(Date.now() - 864e5), t });
});
test.after(() => server.close());

test('happy path: locked quote, payment, assign, pickup, OTP delivery, settle and close', async () => {
  let p = await book(); p = await pay(p); assert.equal(p.status, 'PAYMENT_CONFIRMED'); assert.equal(Number(p.offered_to), Number(transporter));
  assert.equal(ok(await api('GET', '/partner/parcels/opportunities', { token: T }))[0].id, p.id);
  await assign(p);
  assert.equal(ok(await stop(p, 'pickup', PICKUP(p))).status, 'PICKED_UP');
  assert.equal(ok(await stop(p, 'out-for-delivery', {}, false)).status, 'OUT_FOR_DELIVERY');
  const otp = ok(await stop(p, 'otp', {}, false)).debug_otp; assert.ok(otp);
  assert.equal((await stop(p, 'deliver', { receiver_name: 'Rose', otp: '000000' === otp ? '111111' : '000000' })).status, 422);
  assert.equal(ok(await stop(p, 'deliver', { receiver_name: 'Rose', otp })).status, 'CLOSED');
  const [b] = await sql('SELECT status FROM bookings WHERE id=:i', { i: p.booking_id }); assert.equal(b.status, 'Completed');
  const earn = ok(await api('GET', '/partner/parcels/earnings', { token: T })); assert.equal(Number(earn[0].net), Number(earn[0].fare) - Number(earn[0].commission));
  const mine = ok(await api('GET', `/customer/parcels/${p.id}`, { token: C })); assert.ok(mine.timeline.some((e) => e.status === 'DELIVERED')); assert.equal(mine.requires_seal, false);
});

test('a heavier parcel is held until the customer approves and pays the difference', async () => {
  let p = await book(); p = await pay(p); await assign(p);
  const held = ok(await stop(p, 'pickup', PICKUP(p, { weight_kg: 8 }))); assert.equal(held.status, 'ON_HOLD'); assert.ok(held.revised_quote.amount > held.amount);
  ok(await api('POST', `/customer/parcels/${p.id}/revised-quote`, { token: C, body: { approve: true } }));
  assert.equal((await P.load(p.id)).status, 'ON_HOLD', 'not resumed before the difference is paid');
  const after = await pay(p); assert.equal(after.status, 'ASSIGNED');
  assert.equal(ok(await stop(p, 'pickup', PICKUP(p, { weight_kg: 8 }))).status, 'PICKED_UP');
});

test('failed attempts, attempt limit, authorised return; offline replay and conflict', async () => {
  let p = await book(); p = await pay(p); await assign(p);
  const first = ok(await stop(p, 'pickup', { ...PICKUP(p), event_id: 'e1' })); assert.equal(first.status, 'PICKED_UP');
  assert.equal(ok(await stop(p, 'pickup', { ...PICKUP(p), event_id: 'e1' })).duplicate, true);
  const late = await stop(p, 'pickup-failed', { reason: 'gone', event_id: 'e2' }); assert.equal(late.status, 409); assert.equal(late.body.error.code, 'SYNC_CONFLICT', JSON.stringify(late.body));
  await P.saveSettings({ attempt_limit: 2 });
  for (let i = 0; i < 2; i += 1) { ok(await stop(p, 'out-for-delivery', {}, false)); ok(await stop(p, 'failed-attempt', { reason: 'absent' })); }
  assert.equal((await P.load(p.id)).status, 'FAILED_ATTEMPT', 'never returns automatically');
  assert.equal((await stop(p, 'out-for-delivery', {}, false)).status, 409);
  await P.authorizeReturn(await P.load(p.id), admin, '');
  ok(await stop(p, 'return/start', {}, false));
  const otp = ok(await stop(p, 'otp', {}, false)).debug_otp;
  assert.equal(ok(await stop(p, 'return/complete', { otp })).status, 'CLOSED');
});

test('OTP fallback needs operations approval; cancel after payment owes a refund before closing', async () => {
  let p = await book(); p = await pay(p); await assign(p); ok(await stop(p, 'pickup', PICKUP(p))); ok(await stop(p, 'out-for-delivery', {}, false));
  ok(await stop(p, 'otp-fallback', { reason: 'no signal', id_type: 'national_id', id_number: 'X1' }));
  assert.equal((await stop(p, 'deliver', { receiver_name: 'Rose' })).status, 422);
  await P.decideFallback(await P.load(p.id), { decision: 'approve', note: 'ID matches' }, admin);
  assert.equal(ok(await stop(p, 'deliver', { receiver_name: 'Rose' })).status, 'CLOSED');

  let c = await book(); c = await pay(c);
  const x = ok(await api('POST', `/customer/parcels/${c.id}/cancel`, { token: C, body: {} })); assert.equal(x.status, 'CANCELLED'); assert.equal(x.refund.status, 'Due');
  assert.equal((await P.markRefunded(await P.load(c.id), 'REF-1', admin)).status, 'CLOSED');
});

test('lapsed offer is released; unpaid parcel expires; hubs: arrival, manifest, missing and misrouted', async () => {
  let p = await book(); p = await pay(p);
  await run('UPDATE parcel_orders SET offer_deadline=:d WHERE id=:i', { d: new Date(Date.now() - 1000), i: p.id }); await P.sweep();
  assert.equal((await P.load(p.id)).offered_to, null);

  const u = await book();
  await run('UPDATE parcel_orders SET created_at=:d WHERE id=:i', { d: new Date(Date.now() - 3 * 864e5), i: u.id }); await P.sweep();
  assert.equal((await P.load(u.id)).status, 'EXPIRED');

  const t = new Date();
  for (const [code, city] of [['DLA', 'Douala'], ['KBI', 'Kribi'], ['YDE', 'Yaounde']]) await run('INSERT INTO parcel_hubs (code,name,city,active,created_at,updated_at) VALUES (:c,:c,:ci,:y,:t,:t)', { c: code, ci: city, y: true, t });
  await P.saveSettings({ hubs_enabled: '1' });
  const a = await book(); const b = await book(); for (const x of [a, b]) { await pay(x); await assign(x); ok(await stop(x, 'pickup', PICKUP(x))); }
  assert.equal((await stop(a, 'out-for-delivery', {}, false)).status, 409, 'hub parcels do not skip the hubs');
  const scan = (x, hub_code, type, extra = {}) => api('POST', '/partner/parcels/hub-scan', { token: T, body: { barcode: x.number, hub_code, scan: type, ...extra } });
  for (const x of [a, b]) { ok(await scan(x, 'DLA', 'arrival')); ok(await scan(x, 'DLA', 'departure', { manifest_code: 'M1' })); }
  const rec = ok(await api('POST', '/partner/parcels/manifest-arrival', { token: T, body: { manifest_code: 'M1', barcodes: [a.number] } })); assert.deepEqual(rec.missing, [b.number]);
  assert.equal(ok(await scan(a, 'YDE', 'arrival')).status, 'ON_HOLD');
  await P.saveSettings({ hubs_enabled: '0' });
});

test('an expired quote cannot be booked; same-day cut-off is enforced', async () => {
  const q = await quote(); await run('UPDATE parcel_quotes SET valid_until=:d WHERE quote_ref=:r', { d: new Date(Date.now() - 1000), r: q.quote_id });
  await assert.rejects(P.lockedPrice(q.quote_id, {}), /invalid/);
  await P.saveSettings({ same_day_cutoff: '00:00' });
  assert.ok(await P.cutoffReason('same_day', day(0), 'XAF')); assert.equal(await P.cutoffReason('same_day', day(3), 'XAF'), null);
});

test('admin page renders, saves rules with CSRF, and acts on a parcel', async () => {
  const jar = {}; const web = async (path, body) => {
    const res = await fetch(base + path, { method: body ? 'POST' : 'GET', redirect: 'manual', body, headers: { cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '), ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) } });
    for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
    return { status: res.status, location: res.headers.get('location'), text: await res.text() };
  };
  const token = (html) => (/name="_token" value="([^"]+)"/.exec(html) || [])[1];
  const login = await web('/login'); await web('/login', new URLSearchParams({ _token: token(login.text), email: 'admin@ashialogistics.com', password: 'Admin@12345' }).toString());
  const tf = await web('/2fa'); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf.text)[1];
  await web('/2fa', [`_token=${token(tf.text)}`, ...code.split('').map((d) => `code[]=${d}`)].join('&'));
  const BASE = '/admin/shipments/parcel-express';
  const [row] = await sql("SELECT id, number FROM parcel_orders WHERE status='ON_HOLD' ORDER BY id LIMIT 1");
  const page = await web(`${BASE}?id=${row.id}`); assert.equal(page.status, 200, page.text.slice(0, 2000)); assert.ok(page.text.includes(row.number)); assert.ok(page.text.includes('Resolve hold'));
  const saved = await web(`${BASE}/settings`, new URLSearchParams({ _token: token(page.text), attempt_limit: '4' }).toString()); assert.match(saved.location, /ok=/);
  assert.equal((await P.settings()).attempt_limit, '4');
  const resumed = await web(`${BASE}/${row.id}/resolve-hold`, new URLSearchParams({ _token: token(page.text), outcome: 'resume' }).toString()); assert.match(resumed.location, /ok=/, resumed.location);
});
