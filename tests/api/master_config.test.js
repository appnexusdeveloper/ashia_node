'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test`.');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app'); const N = require('../../src/services/NotificationEvents'); const T = require('../../src/services/Translations'); const SS = require('../../src/services/SystemSettings');
const { sequelize } = require('../../src/models');
let server; let base; let jar = {}; let csrf;
const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
async function req(path, opts = {}) { const res = await fetch(base + path, { redirect: 'manual', ...opts, headers: { cookie: cookies(), ...(opts.headers || {}) } }); for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); } return res; }
const token = (h) => (/name="_token" value="([^"]+)"/.exec(h) || [])[1];
const form = (path, body) => req(path, { method: 'POST', body: new URLSearchParams(body).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' } });
async function login(email, password) {
  jar = {}; const page = await (await req('/login')).text(); const ct = { 'content-type': 'application/x-www-form-urlencoded' };
  await req('/login', { method: 'POST', body: new URLSearchParams({ _token: token(page), email, password }).toString(), headers: ct });
  const tf = await (await req('/2fa')).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf);
  await req('/2fa', { method: 'POST', body: `_token=${token(tf)}&${code[1].split('').map((d) => `code[]=${d}`).join('&')}`, headers: ct }); csrf = token(await (await req('/admin/master/system-settings')).text());
}
test.before(async () => { server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(async () => { server.close(); });

test('notification events: validation, preview, disabled/enabled, dedupe, log, test send', async () => {
  await assert.rejects(() => N.save('booking_created', { subject: 'Hi {{bogus}}', body: 'x' }), /Unknown variable/);
  await assert.rejects(() => N.get('nope'), /Unknown/);
  assert.equal((await N.trigger('booking_created', { to: 'a@b.co' })).handled, false);
  await N.save('booking_created', { subject: 'Booking {{booking_number}}', body: 'Hi {{name}}', enabled: true });
  assert.equal((await N.preview('booking_created')).subject, 'Booking BK-0001');
  const r1 = await N.trigger('booking_created', { to: 'a@b.co', vars: { booking_number: 'B9', name: 'Z' }, dedupeKey: 'b9' }); assert.equal(r1.handled, true); assert.equal(r1.sent, true);
  assert.equal((await N.trigger('booking_created', { to: 'a@b.co', dedupeKey: 'b9' })).duplicate, true);
  assert.equal((await N.logs({ status: 'Sent' })).filter((l) => l.dedupe_key === 'b9').length, 1);
  await assert.rejects(() => N.test('booking_created', 'not-an-email'), /valid test email/);
  assert.equal(N.eventFor('delivery', 'Shipment delivered'), 'shipment_delivered'); assert.ok(!JSON.stringify(N.provider()).includes(process.env.MAIL_PASSWORD || '@@none@@'));
});
test('languages: default, fallback, missing detection, import/export, rtl', async () => {
  await T.saveLanguage({ code: 'ar', name: 'Arabic', locale: 'ar-SA', direction: 'rtl' });
  await assert.rejects(() => T.saveLanguage({ code: 'x!', name: 'Bad' }), /Language code/);
  await T.saveTranslation({ lang: 'en', key: 'ship.status', value: 'In Transit', module: 'shipments' }); await T.saveTranslation({ lang: 'en', key: 'ship.done', value: 'Delivered' });
  await T.saveTranslation({ lang: 'ar', key: 'ship.status', value: 'قيد النقل' });
  const d = await T.dictionary('ar'); assert.equal(d.direction, 'rtl'); assert.equal(d.strings['ship.status'], 'قيد النقل'); assert.equal(d.strings['ship.done'], 'Delivered');
  assert.equal(await T.t('nothing.here', 'ar'), 'nothing.here'); assert.equal((await T.list({ lang: 'ar', missing: '1' })).rows.some((r) => r.key === 'ship.done'), true);
  assert.deepEqual((await T.importLang('ar', { 'ship.done': 'تم', 'bad key!': 'x' })), { imported: 1, skipped: ['bad key!'] }); assert.equal((await T.exportLang('ar'))['ship.done'], 'تم');
  await assert.rejects(() => T.saveTranslation({ lang: 'zz', key: 'a', value: 'b' }), /Unknown language/);
  await T.saveLanguage({ code: 'fr', name: 'French', locale: 'fr-FR', is_default: 'true' }); assert.equal(await T.defaultLang(), 'fr');
  await assert.rejects(() => T.saveLanguage({ code: 'fr', name: 'French', status: 'Disabled' }), /default language/); await T.saveLanguage({ code: 'en', name: 'English', locale: 'en-US', is_default: 'true' });
  assert.equal((await T.dictionary('xx')), null);
});
test('system settings: validation, audit, reset, sensitive, enforced booking rule via HTTP', async () => {
  await assert.rejects(() => SS.save({ 'booking.min_weight_kg': '-1' }, 1, true), /valid number/); await assert.rejects(() => SS.save({ 'units.weight': 'stone' }, 1, true), /invalid choice/);
  await assert.rejects(() => SS.save({ 'security.session_minutes': '60' }, 1, false), /cannot change/); await assert.rejects(() => SS.save({ 'regional.default_currency': 'QQQ' }, 1, true), /active currency/);
  assert.equal((await SS.save({ 'booking.min_weight_kg': '50', 'regional.default_country': 'gh' }, 1, true)).changed, 2); assert.equal(await SS.get('booking.min_weight_kg'), 50); assert.equal(await SS.get('regional.default_country'), 'GH');
  assert.equal((await SS.history()).length, 2); await SS.reset('booking.min_weight_kg', 1); assert.equal(await SS.get('booking.min_weight_kg'), 0); assert.equal(Object.values(await SS.view(false)).flat().some((s) => s.sensitive), false);
  await login('admin@ashialogistics.com', 'Admin@12345');
  for (const p of ['notification-config', 'language-translation?lang=ar', 'system-settings']) { const r = await req('/admin/master/' + p); const t = await r.text(); assert.equal(r.status, 200, p + t.slice(0, 200)); }
  let r = await form('/admin/master/settings/save', { _token: csrf, 'units.distance': 'mi' }); assert.equal(r.status, 200); r = await form('/admin/master/settings/save', { _token: csrf, 'units.distance': 'parsec' }); assert.equal(r.status, 422);
  r = await form('/admin/master/notifications/booking_created/test', { _token: csrf, to: 'qa@example.com' }); assert.equal(r.status, 200); assert.equal((await r.json()).sent, true);
  r = await form('/admin/master/translations/import', { _token: csrf, lang: 'en', json: '{bad' }); assert.equal(r.status, 422);
  r = await req('/api/translations/ar'); assert.equal(r.status, 200); assert.equal((await r.json()).data.direction, 'rtl'); r = await req('/api/translations/qq'); assert.equal(r.status, 404);
  jar = {}; r = await req('/api/translations/en'); assert.equal(r.status, 200);
});

test('admin UI uses translations, fallback and RTL direction', async () => {
  await T.saveLanguage({ code: 'ar', name: 'Arabic', locale: 'ar-SA', direction: 'rtl' }); await T.saveTranslation({ lang: 'ar', key: 'common.save', value: 'حفظ' });
  await login('admin@ashialogistics.com', 'Admin@12345');
  let r = await req('/admin/master/cargo-types?lang=ar'); let h = await r.text(); assert.equal(r.status, 200); assert.ok(h.includes('dir="rtl"') && h.includes('lang="ar"')); assert.ok(h.includes('>حفظ</button>'), h.slice(h.indexOf('mi-save') - 80, h.indexOf('mi-save') + 120)); assert.ok(h.includes('+ Add'));   // missing key falls back to built-in text
  assert.ok(jar.ui_lang === 'ar'); r = await req('/admin/master/cargo-types?lang=en'); h = await r.text(); assert.ok(h.includes('dir="ltr"') && h.includes('>Save</button>'));
});
