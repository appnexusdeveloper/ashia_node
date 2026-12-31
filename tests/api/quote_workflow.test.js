'use strict';
// Pricing-first quotation workflow: request -> draft -> validation -> finalize & send -> customer accept / reject -> revision -> expiry.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
const QM = require('../../public/shared/quote-math');

let server; let base; const jar = {}; let csrf; let A; let B; let custA;
const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
async function req(path, opts = {}) {
  const res = await fetch(base + path, { redirect: 'manual', ...opts, headers: { cookie: cookies(), accept: 'application/json', ...(opts.headers || {}) } });
  for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
  return res;
}
const token = (h) => (/name="_token" value="([^"]+)"/.exec(h) || [])[1];
const adminForm = (path, o = {}) => req(path, { method: 'POST', body: new URLSearchParams({ _token: csrf, ...o }).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
const j = async (r) => { const t = await r.text(); try { return JSON.parse(t); } catch { return { raw: t.slice(0, 300) }; } };
const QR = '/admin/pricing-api/quote-requests';
const adm = async (method, path, body) => { const r = await req(QR + path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'x-csrf-token': csrf, ...(body === undefined ? {} : { 'content-type': 'application/json' }) } }); const t = await j(r); return { s: r.status, j: t, d: t.data, e: t.errors || {} }; };
async function api(method, path, { body, tok } = {}) {
  const headers = tok ? { authorization: `Bearer ${tok}` } : {}; if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`${base}/api/v1${path}`, { method, headers, body: method === 'GET' ? undefined : (body === undefined ? undefined : JSON.stringify(body)) });
  const t = await r.text(); let b; try { b = JSON.parse(t); } catch { b = t; } return { status: r.status, body: b };
}
const sql = (q, r = {}) => models.sequelize.query(q, { replacements: r, type: 'SELECT' });
const stamp = Date.now().toString().slice(-6); const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
async function register(n) {
  const r = await api('POST', '/auth/register', { body: { name: `Quote WF ${n}`, phone: `+23765${stamp}${n}`, email: `qw${n}${stamp}@example.com`, password: 'Passw0rd!x', account_type: 'individual' } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.data.access_token;
}
let seq = 0;
/** A customer booking + its quote request (Under Review, amount 0) exactly as a submitted booking leaves them. */
async function makeRequest({ service = 'Road Freight', scope = 'domestic', mode = 'road', origin = 'Douala', destination = 'Yaoundé', currency = 'XAF', customer = custA } = {}) {
  const k = ++seq; const t = new Date(); const n = `BKG-QW${stamp}${k}`;
  await models.sequelize.query('INSERT INTO bookings (number, customer_id, pickup_date, service, origin, destination, status, amount, currency, scope, mode, cargo_description, weight_kg, created_at, updated_at) VALUES (:n,:c,:p,:s,:o,:d,\'Pending\',0,:cu,:sc,:m,\'Spare parts\',120,:t,:t)', { replacements: { n, c: customer, p: day(3), s: service, o: origin, d: destination, cu: currency, sc: scope, m: mode, t } });
  const [b] = await sql('SELECT id FROM bookings WHERE number=:n', { n });
  const qn = `QT-QW${stamp}${k}`;
  await models.sequelize.query('INSERT INTO quotations (number, customer_id, service, route, amount, margin, valid_until, status, booking_id, currency, lines, created_at, updated_at) VALUES (:n,:c,:s,:r,0,0,:v,\'Under Review\',:b,:cu,:l,:t,:t)', { replacements: { n: qn, c: customer, s: service, r: `${origin} → ${destination}`, v: day(14), b: b.id, cu: currency, l: JSON.stringify({ cargo: { description: 'Spare parts', weight_kg: 120 } }), t } });
  const [qt] = await sql('SELECT id FROM quotations WHERE number=:n', { n: qn }); return { bookingId: b.id, id: qt.id, number: n };
}
const comp = (code, amount, over = {}) => ({ code, applicable: amount === null ? false : true, amount: amount === null ? '' : String(amount), taxable: true, ...over });
const roadForm = (over = {}) => ({ currency: 'XAF', rounding: 'none', validity_days: 7, taxes: [{ code: 'VAT', label: 'VAT', rate: 19.25 }], terms: 'Standard terms.',
  components: [comp('base_freight', 100000), comp('fuel_adjustment', 5000), comp('toll', 2000), comp('packing', null), comp('gps_tracking', 3000), comp('sms_alerts', 500), comp('cargo_insurance', 4500)], ...over });

test.before(async () => {
  await models.sequelize.authenticate(); await require('../../src/middleware/session').init();
  server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  csrf = token(await (await req('/login', { headers: { accept: 'text/html' } })).text());
  await adminForm('/login', { email: 'admin@ashialogistics.com', password: 'Admin@12345' });
  const tf = await (await req('/2fa', { headers: { accept: 'text/html' } })).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf)[1]; csrf = token(tf);
  await req('/2fa', { method: 'POST', body: [`_token=${csrf}`, ...code.split('').map((d) => `code[]=${d}`)].join('&'), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  const html = await (await req('/admin/pricing/quotation-approval', { headers: { accept: 'text/html' } })).text(); csrf = (/data-token="([^"]+)"/.exec(html) || [])[1] || csrf;
  A = await register(1); await api('GET', '/quotes', { tok: A }); custA = (await sql('SELECT id FROM customers ORDER BY id DESC LIMIT 1'))[0].id;   // the customer record is created on the first authenticated call
  B = await register(2); await api('GET', '/quotes', { tok: B });
});
test.after(async () => { server.close(); await models.sequelize.close(); });

test('shared maths is decimal-safe: no float drift, no negatives, GST split and rounding', () => {
  const c = QM.calc({ currency: 'INR', components: [comp('base_freight', '100.10'), comp('fuel_adjustment', '200.20')], taxes: [{ code: 'GST', label: 'GST', rate: 18 }], rounding: 'unit' });
  assert.ok(c.ok, JSON.stringify(c.errors)); assert.equal(c.subtotal, '300.30'); assert.equal(c.tax_total, '54.05'); assert.equal(c.rounding, '-0.35'); assert.equal(c.total, '354.00');
  assert.equal(QM.calc({ currency: 'INR', components: [comp('a', '0.1'), comp('b', '0.2')], taxes: [] }).subtotal, '0.30');
  assert.ok(QM.calc({ currency: 'XAF', components: [comp('base_freight', '-5')], taxes: [] }).errors['components.base_freight']);
  assert.ok(QM.calc({ currency: 'XAF', components: [comp('base_freight', '10.5')], taxes: [] }).errors['components.base_freight'], 'XAF has no decimals');
  assert.ok(QM.calc({ currency: 'XAF', components: [{ code: 'x', label: 'X', applicable: null, amount: '' }], taxes: [] }).errors['components.x'], 'undecided is not zero');
  assert.ok(QM.calc({ currency: 'XAF', components: [], taxes: [{ code: 'T', rate: 150 }] }).errors['taxes.T']);
  const two = QM.calc({ currency: 'XAF', components: [comp('base_freight', 100)], taxes: [{ code: 'CGST', label: 'CGST', rate: 9 }, { code: 'SGST', label: 'SGST', rate: 9 }] }); assert.equal(two.total, '118');
});

test('1-2 customer request: nothing priced is visible, admin sees it as PENDING_PRICING', async () => {
  const r = await makeRequest();
  const cq = await api('GET', `/quotes/${r.id}`, { tok: A }); assert.equal(cq.status, 200, JSON.stringify(cq.body));
  const v = cq.body.data; assert.equal(v.amount, 0); assert.equal(v.quotation_number, null); assert.deepEqual(v.line_items, []); assert.equal(v.pricing_under_review, true); assert.match(v.pricing_message, /under review/i); assert.equal(v.subtotal, null);
  const terms = await api('GET', `/quotes/${r.id}/terms`, { tok: A }); assert.equal(terms.body.data.priced, false); assert.equal(terms.body.data.currency, null);
  const ctx = await adm('GET', `/${r.id}`); assert.equal(ctx.s, 200, JSON.stringify(ctx.j)); assert.equal(ctx.d.pricing_status, 'PENDING_PRICING'); assert.ok(ctx.d.actions.includes('price_send')); assert.ok(!ctx.d.actions.includes('revise'));
  const codes = ctx.d.form.components.map((c) => c.code);
  assert.deepEqual(codes, ['base_freight', 'fuel_adjustment', 'toll', 'packing', 'gps_tracking', 'sms_alerts', 'cargo_insurance'], 'ARTO and escort are not forced on a domestic road booking');
  assert.ok(ctx.d.form.components.slice(1).every((c) => c.applicable === null), 'blank is undecided, not zero');
  assert.deepEqual(ctx.d.currency_rule.allowed, ['XAF']);
  const list = await adm('GET', ''); assert.equal(list.s, 200); const row = list.d.find((x) => x.id === r.id); assert.equal(row.pricing_status, 'PENDING_PRICING'); assert.equal(row.amount, 0);
  const page = await (await req(`/admin/pricing/quote-request/${r.id}`, { headers: { accept: 'text/html' } })).text(); assert.match(page, /Price &amp; Send Quotation/); assert.match(page, /quote-form\.js/);
  const lp = await (await req('/admin/pricing/quotation-approval', { headers: { accept: 'text/html' } })).text(); assert.match(lp, /Customer Booking Quote Requests/); assert.match(lp, new RegExp(`/admin/pricing/quote-request/${r.id}`));
});

test('3-5 incomplete quotations are blocked with field-level errors', async () => {
  const r = await makeRequest();
  const empty = await adm('POST', `/${r.id}/finalize`, { currency: 'XAF', components: [comp('base_freight', 100000)], taxes: [], validity_days: '' });
  assert.equal(empty.s, 422); assert.ok(empty.e['components.toll'] && empty.e['components.cargo_insurance'], JSON.stringify(empty.e)); assert.ok(empty.e.taxes); assert.ok(empty.e.validity_days);
  const noBase = await adm('POST', `/${r.id}/finalize`, roadForm({ components: roadForm().components.map((c) => (c.code === 'base_freight' ? comp('base_freight', 0) : c)) })); assert.equal(noBase.s, 422); assert.ok(noBase.e['components.base_freight']);
  const blankAmt = await adm('POST', `/${r.id}/finalize`, roadForm({ components: roadForm().components.map((c) => (c.code === 'toll' ? { ...c, amount: '' } : c)) })); assert.equal(blankAmt.s, 422); assert.match(blankAmt.e['components.toll'][0], /Enter an amount/);
  const neg = await adm('POST', `/${r.id}/finalize`, roadForm({ components: roadForm().components.map((c) => (c.code === 'toll' ? { ...c, amount: '-10' } : c)) })); assert.equal(neg.s, 422);
  const badCur = await adm('POST', `/${r.id}/finalize`, roadForm({ currency: 'INR' })); assert.equal(badCur.s, 422); assert.ok(badCur.e.currency, 'domestic Cameroon must stay XAF - no silent switch');
  const tampered = await adm('POST', `/${r.id}/finalize`, { ...roadForm(), expected_total: '999' }); assert.equal(tampered.s, 422); assert.ok(tampered.e.total, 'an inconsistent grand total is refused');
  const cq = (await api('GET', `/quotes/${r.id}`, { tok: A })).body.data; assert.equal(cq.amount, 0, 'nothing leaked');
});

test('6-12 draft is invisible; finalize sends one numbered quotation; customer sees the full breakdown and accepts', async () => {
  const r = await makeRequest();
  const dr = await adm('POST', `/${r.id}/draft`, roadForm({ components: roadForm().components.map((c) => (c.code === 'toll' ? { ...c, amount: '' } : c)) })); assert.equal(dr.s, 200, JSON.stringify(dr.j)); assert.equal(dr.d.validation.ok, false);
  assert.equal(dr.d.context.pricing_status, 'DRAFT');
  let cq = (await api('GET', `/quotes/${r.id}`, { tok: A })).body.data; assert.equal(cq.amount, 0); assert.equal(cq.quotation_number, null); assert.deepEqual(cq.line_items, []);
  const bk = (await api('GET', `/customer/freight/bookings/${r.bookingId}`, { tok: A })).body.data; if (bk) { assert.ok(!bk.quotation_number); assert.equal(bk.quoted_amount ?? null, null); }
  assert.equal((await sql('SELECT amount FROM quotations WHERE id=:i', { i: r.id }))[0].amount, 0);
  const pv = await adm('POST', `/${r.id}/preview`, roadForm()); assert.equal(pv.s, 200); assert.ok(pv.d.ok, JSON.stringify(pv.d.errors)); assert.equal(pv.d.preview.subtotal, '115000'); assert.equal(pv.d.preview.tax_total, '22138'); assert.equal(pv.d.preview.total, '137138'); assert.equal(pv.d.preview.quotation_number, null);
  assert.equal(pv.d.preview.lines.length, 6); assert.equal((await sql('SELECT status FROM quotations WHERE id=:i', { i: r.id }))[0].status, 'Under Review', 'preview sends nothing');
  const fin = await adm('POST', `/${r.id}/finalize`, { ...roadForm(), expected_total: '137138' }); assert.equal(fin.s, 200, JSON.stringify(fin.j));
  assert.match(fin.d.quotation_number, /^QTN-\d{4}-\d{6}$/); assert.equal(fin.d.revision, 1); assert.equal(fin.d.total, '137138'); assert.equal(fin.d.context.pricing_status, 'SENT');
  const dup = await adm('POST', `/${r.id}/finalize`, roadForm()); assert.equal(dup.s, 409, 'double click / repeat is rejected'); assert.equal(dup.j.code, 'DUPLICATE');
  cq = (await api('GET', `/quotes/${r.id}`, { tok: A })).body.data;
  assert.equal(cq.amount, 137138); assert.equal(cq.currency, 'XAF'); assert.equal(cq.quotation_number, fin.d.quotation_number); assert.equal(cq.revision, 1); assert.equal(cq.status, 'Quoted'); assert.equal(cq.subtotal, 115000); assert.equal(cq.tax_total, 22138); assert.equal(cq.rounding, 0);
  assert.equal(cq.line_items.reduce((s, x) => s + x.amount, 0) + cq.tax_total + cq.rounding, cq.amount, 'itemised lines plus tax add up to the quoted total'); assert.ok(!cq.line_items.some((x) => x.code === 'tax'), 'tax is returned once, in taxes[]'); assert.equal(cq.pricing_under_review, false); assert.ok(cq.line_items.some((x) => x.label === 'Toll Charges')); assert.ok(!cq.line_items.some((x) => /packing/i.test(x.label)), 'not-applicable charges are not shown');
  assert.equal((await api('GET', `/quotes/${r.id}/terms`, { tok: A })).body.data.currency, 'XAF');
  assert.equal((await api('GET', `/quotes/${r.id}`, { tok: B })).status, 404, 'another customer cannot read it');
  assert.equal((await api('POST', `/quotes/${r.id}/accept`, { tok: B })).status, 404);
  assert.equal((await api('GET', `/quotes/${r.id}`)).status, 401);
  // customer accepts: an outdated revision number is refused, the current one is recorded once
  assert.equal((await api('POST', `/quotes/${r.id}/accept`, { tok: A, body: { revision: 7 } })).status, 409);
  const acc = await api('POST', `/quotes/${r.id}/accept`, { tok: A, body: { revision: 1 } }); assert.equal(acc.status, 200, JSON.stringify(acc.body)); assert.equal(acc.body.data.accepted_revision, 1); assert.ok(acc.body.data.accepted_at);
  assert.equal((await api('POST', `/quotes/${r.id}/accept`, { tok: A })).status, 409, 'accepted only once');
  const rv = (await sql('SELECT status, responded_at, quote_number FROM quotation_revisions WHERE quotation_id=:i', { i: r.id }))[0]; assert.equal(rv.status, 'ACCEPTED'); assert.ok(rv.responded_at);
  const hist = await sql("SELECT kind FROM quote_events WHERE quotation_id=:i ORDER BY id", { i: r.id }); assert.ok(hist.some((h) => h.kind === 'accept') && hist.some((h) => h.kind === 'quote'));
  const bh = await sql("SELECT action FROM booking_status_history WHERE booking_id=:b", { b: r.bookingId }); assert.ok(bh.some((h) => /Quote accepted/.test(h.action)), 'booking timeline updated ' + JSON.stringify(bh));
  const after = await adm('GET', `/${r.id}`); assert.equal(after.d.pricing_status, 'ACCEPTED'); assert.equal((await adm('POST', `/${r.id}/revise`)).s, 409, 'an accepted quotation cannot be revised'); assert.equal((await adm('POST', `/${r.id}/draft`, roadForm())).s, 409);
  const note = await sql("SELECT title FROM notifications WHERE customer_id=:c AND data LIKE :d", { c: custA, d: `%${fin.d.quotation_number}%` }); assert.equal(note.filter((n) => /Quotation received/.test(n.title)).length, 1, 'exactly one "quotation sent" notification');
});

test('13-16 reject, revise: the old revision is preserved, only the latest can be accepted', async () => {
  const r = await makeRequest();
  const f1 = await adm('POST', `/${r.id}/finalize`, roadForm()); assert.equal(f1.s, 200, JSON.stringify(f1.j)); const n1 = f1.d.quotation_number;
  const dec = await api('POST', `/quotes/${r.id}/decline`, { tok: A, body: { reason: 'Too expensive' } }); assert.equal(dec.status, 200, JSON.stringify(dec.body));
  let ctx = (await adm('GET', `/${r.id}`)).d; assert.equal(ctx.pricing_status, 'REJECTED'); assert.equal(ctx.request.response_reason, 'Too expensive'); assert.ok(ctx.actions.includes('revise'));
  const rv = await adm('POST', `/${r.id}/revise`); assert.equal(rv.s, 200, JSON.stringify(rv.j)); assert.equal(rv.d.pricing_status, 'REVISION_DRAFT'); assert.equal(rv.d.next_revision, 2);
  assert.equal((await adm('POST', `/${r.id}/revise`)).d.next_revision, 2, 'a second Revise click reuses the open draft');
  assert.equal((await sql('SELECT amount FROM quotations WHERE id=:i', { i: r.id }))[0].amount, 137138, 'the sent amount is untouched while the revision is a draft');
  const cheaper = roadForm({ components: roadForm().components.map((c) => (c.code === 'base_freight' ? comp('base_freight', 90000) : c)) });
  const [x, y] = await Promise.all([adm('POST', `/${r.id}/finalize`, cheaper), adm('POST', `/${r.id}/finalize`, cheaper)]);
  assert.deepEqual([x.s, y.s].sort(), [200, 409], `concurrent finalize: exactly one wins ${JSON.stringify([x.j, y.j])}`);
  const ok = x.s === 200 ? x : y; assert.equal(ok.d.quotation_number, `${n1}-R2`); assert.equal(ok.d.revision, 2);
  const revs = await sql('SELECT revision, status, total, quote_number FROM quotation_revisions WHERE quotation_id=:i ORDER BY revision', { i: r.id });
  assert.equal(revs.length, 2); assert.equal(revs[0].status, 'SUPERSEDED'); assert.equal(Number(revs[0].total), 137138, 'old revision keeps its original amounts'); assert.equal(revs[0].quote_number, n1); assert.equal(revs[1].status, 'SENT'); assert.equal(Number(revs[1].total), 125213);
  const cq = (await api('GET', `/quotes/${r.id}`, { tok: A })).body.data; assert.equal(cq.amount, 125213); assert.equal(cq.quotation_number, `${n1}-R2`); assert.equal(cq.revision, 2); assert.equal(cq.status, 'Quoted');
  assert.equal((await api('POST', `/quotes/${r.id}/accept`, { tok: A, body: { revision: 1 } })).status, 409, 'outdated revision cannot be accepted');
  assert.equal((await api('POST', `/quotes/${r.id}/accept`, { tok: A, body: { revision: 2 } })).status, 200);
  const snap = (await sql("SELECT snapshot, sent_by_name FROM quotation_revisions WHERE quotation_id=:i AND revision=1", { i: r.id }))[0]; assert.ok(JSON.parse(snap.snapshot).preview, 'sent snapshot stored'); assert.ok(snap.sent_by_name, 'who sent it is recorded');
  const ph = await sql("SELECT action FROM pricing_history WHERE entity_type='quotation' AND entity_id=:i", { i: r.id }); assert.ok(ph.some((h) => h.action === 'revision sent') && ph.some((h) => h.action === 'rejected'));
});

test('17 expiry: an expired quotation cannot be accepted, is marked EXPIRED and can be re-issued', async () => {
  const r = await makeRequest();
  const f1 = await adm('POST', `/${r.id}/finalize`, roadForm()); assert.equal(f1.s, 200);
  await models.sequelize.query('UPDATE quotations SET valid_until=:d WHERE id=:i', { replacements: { d: day(-1), i: r.id } });
  const acc = await api('POST', `/quotes/${r.id}/accept`, { tok: A }); assert.equal(acc.status, 409, JSON.stringify(acc.body));
  assert.equal((await sql('SELECT status FROM quotations WHERE id=:i', { i: r.id }))[0].status, 'Expired'); assert.equal((await sql('SELECT status FROM quotation_revisions WHERE quotation_id=:i', { i: r.id }))[0].status, 'EXPIRED');
  assert.equal((await sql("SELECT COUNT(*) n FROM notifications WHERE customer_id=:c AND title='Quotation expired' AND data LIKE :d", { c: custA, d: `%${f1.d.quotation_number}%` }))[0].n, 1, 'expiry is notified once');
  await api('GET', `/quotes/${r.id}`, { tok: A }); assert.equal((await sql("SELECT COUNT(*) n FROM notifications WHERE customer_id=:c AND title='Quotation expired' AND data LIKE :d", { c: custA, d: `%${f1.d.quotation_number}%` }))[0].n, 1);
  const ctx = (await adm('GET', `/${r.id}`)).d; assert.equal(ctx.pricing_status, 'EXPIRED'); assert.ok(ctx.actions.includes('revise'));
  assert.equal((await adm('POST', `/${r.id}/revise`)).s, 200); const f2 = await adm('POST', `/${r.id}/finalize`, roadForm({ validity_days: 10 })); assert.equal(f2.s, 200, JSON.stringify(f2.j)); assert.equal(f2.d.revision, 2);
  assert.equal((await api('POST', `/quotes/${r.id}/accept`, { tok: A, body: { revision: 2 } })).status, 200);
});

test('18-19 currency rule and freight-type components: INR domestic, USD international air, no silent switch', async () => {
  const inr = await makeRequest({ origin: 'Mumbai', destination: 'Delhi', currency: 'INR' });
  const ci = (await adm('GET', `/${inr.id}`)).d; assert.deepEqual(ci.currency_rule.allowed, ['INR']); assert.equal(ci.form.currency, 'INR'); assert.equal(ci.form.taxes[0].code, 'GST'); assert.equal(ci.form.taxes[0].suggested, true);
  const body = { currency: 'INR', rounding: 'none', validity_days: 5, taxes: [{ code: 'CGST', label: 'CGST', rate: 9 }, { code: 'SGST', label: 'SGST', rate: 9 }], terms: '', components: ci.form.components.map((c) => (c.code === 'base_freight' ? comp('base_freight', '17490.55') : comp(c.code, null))) };
  assert.equal((await adm('POST', `/${inr.id}/finalize`, { ...body, currency: 'XAF' })).s, 422, 'XAF is refused on an INR booking');
  const fin = await adm('POST', `/${inr.id}/finalize`, body); assert.equal(fin.s, 200, JSON.stringify(fin.j)); assert.equal(fin.d.currency, 'INR'); assert.equal(fin.d.total, '20638.85');   // 17490.55 + 2 x 1574.15 (9%)
  const cq = (await api('GET', `/quotes/${inr.id}`, { tok: A })).body.data; assert.equal(cq.currency, 'INR'); assert.equal(cq.subtotal, 17490.55); assert.equal(cq.taxes.length, 2); assert.equal(cq.currency_symbol, '₹');
  assert.equal(Math.round((cq.line_items.reduce((s, x) => s + x.amount, 0) + cq.tax_total + cq.rounding) * 100), 2063885);
  const air = await makeRequest({ service: 'Air Freight', scope: 'international', mode: 'air', origin: 'Douala', destination: 'Paris', currency: 'USD' });
  const ca = (await adm('GET', `/${air.id}`)).d; assert.deepEqual(ca.currency_rule.allowed, ['USD', 'EUR', 'CNY']); assert.deepEqual(ca.form.components.map((c) => c.code), ['base_freight', 'fuel_adjustment', 'packing', 'sms_alerts', 'cargo_insurance'], 'road-only charges are not forced on air freight');
  assert.ok(ca.components_catalogue.find((c) => c.code === 'toll' && !c.relevant), 'toll stays available as an optional component');
  const abody = { currency: 'USD', rounding: 'unit', validity_days: 3, taxes: [{ code: 'VAT', label: 'VAT', rate: 0 }], terms: '', components: [comp('base_freight', '1200.40'), comp('fuel_adjustment', '99.30'), comp('packing', null), comp('sms_alerts', null), comp('cargo_insurance', '30.10'), comp('toll', '10', { optional: true }), { code: 'custom_1', custom: true, label: 'Airport screening', applicable: true, amount: '15.25', taxable: true }] };
  assert.equal((await adm('POST', `/${air.id}/finalize`, { ...abody, currency: 'INR' })).s, 422, 'international must be USD/EUR/CNY');
  const af = await adm('POST', `/${air.id}/finalize`, abody); assert.equal(af.s, 200, JSON.stringify(af.j)); assert.equal(af.d.total, '1355.00'); const prev = (await sql('SELECT subtotal, rounding, conversion FROM quotation_revisions WHERE quotation_id=:i', { i: air.id }))[0]; assert.equal(Number(prev.subtotal), 1355.05); assert.equal(Number(prev.rounding), -0.05);
  const eur = await makeRequest({ service: 'Air Freight', scope: 'international', mode: 'air', origin: 'Douala', destination: 'Paris', currency: 'USD' });
  const ef = await adm('POST', `/${eur.id}/finalize`, { ...abody, currency: 'EUR' }); assert.equal(ef.s, 200, JSON.stringify(ef.j));
  const conv = JSON.parse((await sql('SELECT conversion FROM quotation_revisions WHERE quotation_id=:i', { i: eur.id }))[0].conversion); assert.equal(conv.from, 'USD'); assert.equal(conv.to, 'EUR'); assert.ok(conv.rate > 0 && conv.source === 'pricing_exchange_rates', 'a currency change is recorded with its rate, never silent');
});

test('20-22 permissions and many requests at once', async () => {
  const P = require('../../src/services/Pricing'); const QW = require('../../src/services/QuoteWorkflow');
  const r = await makeRequest(); const nobody = { id: 999999, role: 'driver', is_active: true, name: 'X' };
  await assert.rejects(QW.context(r.id, nobody), (e) => e.status === 403); await assert.rejects(QW.finalize(r.id, roadForm(), nobody), (e) => e.status === 403); assert.equal(P.can(nobody, 'quote'), false);
  const noSend = { id: 999998, role: 'sales_executive', is_active: true, name: 'S' }; assert.ok(P.can(noSend, 'send'));
  assert.equal((await req(`${QR}/${r.id}`, { headers: { cookie: '' } })).status === 200, false, 'no session, no access');
  const many = await Promise.all([1, 2, 3, 4, 5].map(() => makeRequest()));
  const out = await Promise.all(many.map((m, i) => adm('POST', `/${m.id}/finalize`, roadForm({ components: roadForm().components.map((c) => (c.code === 'base_freight' ? comp('base_freight', 100000 + i * 1000) : c)) }))));
  assert.ok(out.every((o) => o.s === 200), JSON.stringify(out.map((o) => o.s))); const nums = out.map((o) => o.d.quotation_number); assert.equal(new Set(nums).size, 5, 'official numbers are unique');
  for (const [i, m] of many.entries()) assert.equal((await api('GET', `/quotes/${m.id}`, { tok: A })).body.data.amount, (100000 + i * 1000 + 15000) + Math.floor(((100000 + i * 1000 + 15000) * 19250 + 50000) / 100000), 'each customer quote carries its own pricing');
});
