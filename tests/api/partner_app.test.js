'use strict';
// Transporter app: spec coverage, onboarding/KYC, fleet & drivers, marketplace bidding, awarded-job lifecycle with state guards, earnings & settlements, support, security.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
const Marketplace = require('../../src/services/Marketplace');

let server; let base; let T; let T2; let partner; let cust; let load; let bid; let veh; let drv;
const stamp = Date.now().toString().slice(-6);
async function api(method, path, { body, token = T, form, headers } = {}) {
  const init = { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(headers || {}) } };
  if (form) init.body = form; else if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await fetch(`${base}/api/v1${path}`, init); const t = await res.text(); let b; try { b = JSON.parse(t); } catch (e) { b = t; }
  if (process.env.CAPTURE_API && res.status < 300) fs.appendFileSync(process.env.CAPTURE_API, `${JSON.stringify({ method, path: path.split('?')[0], status: res.status, request: form ? '(multipart/form-data)' : body, response: b })}\n`);
  return { status: res.status, body: b };
}
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(32)]); const PDF = Buffer.from('%PDF-1.4\n%%EOF');
const up = (path, fields = {}, buf = PNG, name = 'a.png', field = 'file', token = T, method = 'POST') => { const fd = new FormData(); for (const [k, v] of Object.entries(fields)) fd.append(k, v); fd.append(field, new Blob([buf]), name); return api(method, path, { form: fd, token }); };
const ok = (r, s = 200) => assert.equal(r.status, s, JSON.stringify(r.body));
const reg = async (n, type = 'transporter') => { const r = await api('POST', '/auth/register', { body: { name: `Partner ${n} ${stamp}`, phone: `+23767${stamp}${n}`, email: `p${n}${stamp}@example.com`, password: 'Passw0rd!x', account_type: type }, token: null }); ok(r, 201); await models.sequelize.query('UPDATE app_accounts SET phone_verified_at=CURRENT_TIMESTAMP WHERE id=:i', { replacements: { i: r.body.data.user.id } }); return r.body.data.access_token; };

test.before(async () => {
  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
  cust = await models.Customer.create({ code: `CP${stamp}`, name: 'Load Owner' });
  load = await models.MarketplaceLoad.create({ number: `LD-${stamp}`, customer_id: cust.id, cargo: 'Cocoa 20t', origin: 'Douala', destination: 'Yaoundé', weight_t: 20, budget: 900000, closes_at: new Date(Date.now() + 7 * 86400000), status: 'Open', cargo_type: 'general', volume_m3: 76, packaging: 'Pallets / Cartons', pickup_date: '2026-12-09', delivery_date: '2026-12-12', rate_min: 800000, rate_max: 950000, insurance_premium: 50000, other_deductions: 15000 });
  T = await reg(1); T2 = await reg(2);
});
test.after(() => server.close());

test('every endpoint in the transporter spec is registered', () => {
  const md = fs.readFileSync('docs/Transporter_App_API_Endpoints.md', 'utf8'); const spec = [...md.matchAll(/^\| \d+ \| .+? \| (GET|POST|PUT|PATCH|DELETE) \| `([^`?]+)/gm)].map((m) => [m[1], m[2]]);
  assert.ok(spec.length >= 255, `spec rows: ${spec.length}`);
  const apiRouter = require('../../src/routes/api'); const v1 = apiRouter.stack.find((l) => l.handle && l.handle.stack && l.handle.stack.some((x) => x.route));
  const routes = (stack) => stack.filter((l) => l.route).flatMap((l) => Object.keys(l.route.methods).map((m) => `${m.toUpperCase()} ${l.route.path.replace(/:\w+/g, ':x')}`));
  const have = new Set([...routes(v1.handle.stack), ...routes(require('../../src/routes/partner')((q, s, n) => n(), (q, s, n) => n()).stack)]);
  const missing = spec.filter(([m, p]) => !have.has(`${m} ${p.replace(/\{\w+\}/g, ':x')}`)); assert.deepEqual(missing, []);
});

test('auth rules, onboarding, KYC, payout accounts', async () => {
  assert.equal((await api('GET', '/partner/profile', { token: null })).status, 401);
  const cu = await reg(9, 'individual'); assert.equal((await api('GET', '/partner/profile', { token: cu })).status, 403);
  ok(await api('GET', '/partner/profile')); partner = await models.Transporter.findOne({ where: { name: `Partner 1 ${stamp}` } }); assert.equal(partner.status, 'Pending');
  assert.equal((await api('PUT', '/partner/onboarding/type', { body: { partner_type: 'bogus' } })).status, 422); ok(await api('PUT', '/partner/onboarding/type', { body: { partner_type: 'transport_company' } }));
  assert.equal((await api('PUT', '/partner/onboarding/company', { body: { name: 'X' } })).status, 422); ok(await api('PUT', '/partner/onboarding/company', { body: { name: `Sahel Fleet ${stamp}`, business_type: 'sarl', registration_number: 'RC/DLA/2020/B/1234' } }));
  assert.equal((await api('POST', '/partner/onboarding/submit')).status, 422);                                   // address/services missing
  ok(await api('PUT', '/partner/onboarding/address', { body: { city: 'Douala', state: 'Test State', country: 'CM', phone: '+237670000001' } })); ok(await api('PUT', '/partner/onboarding/services', { body: { services: ['general_cargo'], coverage: 'domestic' } }));
  assert.equal((await api('PUT', '/partner/onboarding/services', { body: { services: ['teleport'] } })).status, 422);
  ok(await api('POST', '/partner/onboarding/submit'), 201); assert.equal((await api('POST', '/partner/onboarding/submit')).status, 409);
  assert.equal((await api('GET', '/partner/onboarding/progress')).body.data.review_status, 'pending_review');
  // /partner/branches is locked until the partner is Active + KYC/onboarding Approved (PARTNER_NOT_ACTIVE): activate for these two lines only, then restore the pending state
  await partner.reload(); const was = { s: partner.status, o: partner.onboarding_status, k: partner.kyc_status }; const setState = (v) => models.sequelize.query('UPDATE transporters SET status=:s, onboarding_status=:o, kyc_status=:k WHERE id=:i', { replacements: { ...v, i: partner.id } }); await setState({ s: 'Active', o: 'Approved', k: 'Approved' });
  ok(await api('POST', '/partner/branches', { body: { name: 'Yaoundé depot', city: 'Yaoundé' } }), 201); const br = (await api('GET', '/partner/branches')).body.data; assert.equal(br.length, 1);
  ok(await api('PUT', `/partner/branches/${br[0].id}`, { body: { phone: '+237670000010' } })); ok(await api('DELETE', `/partner/branches/${br[0].id}`)); assert.equal((await api('PUT', `/partner/branches/${br[0].id}`, { body: {} })).status, 404);
  await setState(was); await partner.reload();
  assert.equal((await api('PUT', '/partner/coverage/routes', { body: { routes: [{ origin: 'Douala' }] } })).status, 422); ok(await api('PUT', '/partner/coverage/routes', { body: { routes: [{ origin: 'Douala', destination: 'Yaoundé' }] } }));
  // media upload flow + documents
  const slot = await api('POST', '/media/uploads', { body: { purpose: 'document', filename: 'rccm.pdf' } }); ok(slot, 201);
  assert.equal((await api('POST', `/media/uploads/${slot.body.data.id}/complete`)).status, 409); ok(await up(`/media/uploads/${slot.body.data.id}/content`, {}, PDF, 'rccm.pdf')); ok(await api('POST', `/media/uploads/${slot.body.data.id}/complete`));
  const d1 = await api('POST', '/partner/documents', { body: { type: 'business_registration', media_id: slot.body.data.id, expiry_date: '2030-01-01' } }); ok(d1, 201);
  assert.equal((await up('/partner/documents', { type: 'nonsense' }, PDF, 'x.pdf')).status, 422); assert.equal((await up('/partner/documents', { type: 'tax_certificate' }, Buffer.from('junk'), 'x.pdf')).status, 422);
  for (const t of ['tax_certificate', 'transport_licence', 'insurance', 'id_representative']) ok(await up('/partner/documents', { type: t, expiry_date: '2031-05-01' }, PDF, `${t}.pdf`), 201);
  const dl = await fetch(d1.body.data.download.url); assert.equal(dl.status, 200); ok(await api('GET', `/partner/documents/${d1.body.data.id}`));
  assert.equal((await api('POST', '/partner/kyc/submit')).status, 422);                                        // representative missing
  assert.equal((await api('PUT', '/partner/kyc/representative', { body: { name: 'A B', id_type: 'visa', id_number: '1' } })).status, 422); ok(await api('PUT', '/partner/kyc/representative', { body: { name: 'Amadou B', id_type: 'national_id', id_number: '1042773190' } }));
  ok(await api('POST', '/partner/kyc/submit'), 201); const again = await api('POST', '/partner/kyc/submit'); assert.equal(again.status, 200); assert.equal(again.body.data.changed, false); assert.equal(again.body.data.kyc_status, 'Pending Verification');
  const hist = await models.sequelize.query("SELECT action,from_status,to_status FROM kyc_events WHERE action='submitted'", { type: 'SELECT' }); assert.ok(hist.length >= 1 && hist.every((h) => h.to_status === 'Pending Verification'));
  await models.sequelize.query("UPDATE transporters SET kyc_status='Under Review' WHERE kyc_status='Pending Verification'"); const keep = await api('POST', '/partner/kyc/submit'); assert.equal(keep.status, 200); assert.equal(keep.body.data.kyc_status, 'Under Review'); assert.equal(keep.body.data.changed, false);
  await models.sequelize.query("UPDATE transporters SET kyc_status='Pending Verification' WHERE kyc_status='Under Review'");
  const extra = await up('/partner/documents', { type: 'other' }, PDF, 'o.pdf'); ok(await api('DELETE', `/partner/documents/${extra.body.data.id}`)); assert.equal((await api('DELETE', `/partner/documents/${d1.body.data.id}`)).status, 409);   // submitted docs cannot be deleted
  const c = await api('GET', '/partner/compliance'); ok(c); assert.equal(c.body.data.compliant, false);
  assert.equal((await api('POST', '/partner/payout-accounts/bank', { body: { bank: 'afriland', account_name: 'Sahel', account_number: '12' } })).status, 422);
  // country-aware banks, "Other bank" free text, and the payout currency defaults to the partner's country currency
  const bIN = (await (await fetch(`${base}/api/v1/master/banks?country=IN`)).json()).data.map((x) => x.code); assert.ok(bIN.includes('sbi') && bIN.includes('other') && !bIN.includes('cbc'));
  const bTD = (await (await fetch(`${base}/api/v1/master/banks?country=TD`)).json()).data.map((x) => x.code); assert.ok(bTD.includes('cbc') && bTD.includes('other') && !bTD.includes('sbi'));
  assert.equal((await api('POST', '/partner/payout-accounts/bank', { body: { bank: 'other', account_name: 'Sahel Fleet', account_number: '30000111222333' } })).status, 422);   // free-text name required
  const ownCountry = partner.country; await partner.update({ country: 'IN' }); const inb = await api('POST', '/partner/payout-accounts/bank', { body: { bank: 'other', bank_name: 'Local Co-op Bank', ifsc: 'HDFC0001234', account_name: 'Sahel Fleet', account_number: '30000111222333' } }); ok(inb, 201); assert.equal(inb.body.data.currency, 'INR'); assert.equal(inb.body.data.bank_name, 'Local Co-op Bank');
  await partner.update({ country: ownCountry }); const xb = await api('POST', '/partner/payout-accounts/bank', { body: { bank: 'afriland', account_name: 'Sahel Fleet', account_number: '30000111222444' } }); ok(xb, 201); assert.equal(xb.body.data.currency, require('../../src/support/CountryCurrency').currency(ownCountry) || 'XAF');
  const ba = await api('POST', '/partner/payout-accounts/bank', { body: { bank: 'afriland', account_name: 'Sahel Fleet', account_number: '10005000123456' } }); ok(ba, 201); assert.equal(ba.body.data.account_number, '****3456');
  assert.equal((await api('POST', '/partner/payout-accounts/bank', { body: { bank: 'afriland', account_name: 'Sahel Fleet', account_number: '10005000123456' } })).status, 409);
  ok(await api('POST', '/partner/payout-accounts/mobile-money', { body: { provider: 'mtn_momo', phone: '+237670000011', account_name: 'Sahel' } }), 201); assert.equal((await api('GET', '/partner/payout-accounts')).body.data.length, 4);   // bank + 2 added above + mobile money
  ok(await api('PUT', `/partner/payout-accounts/${ba.body.data.id}`, { body: { account_name: 'Sahel Fleet SARL' } })); ok(await api('GET', `/partner/payout-accounts/${ba.body.data.id}/verification`));
  assert.equal((await api('PUT', '/partner/payment-preferences', { body: { bogus: 1 } })).status, 422); ok(await api('PUT', '/partner/payment-preferences', { body: { min_settlement_amount: 1000 } }));
  for (const p of ['/master/partner-types', '/master/banks', '/master/vehicle-types', '/master/cargo-types', '/master/delay-reasons', '/master/countries/CM/cities', '/master/countries/CM/regions']) ok(await api('GET', p, { token: null }));
  assert.equal((await api('GET', '/master/countries/ZZ/cities', { token: null })).status, 404);
  await partner.update({ status: 'Active', onboarding_status: 'Approved', kyc_status: 'Approved' });                                                                     // admin approval (done in the back-office)
});

// item 72: /partner fleet and job endpoints are locked until the transporter is Active with KYC + onboarding approved. T2 needs that to prove ownership isolation (404).
const setT2 = async (active) => { ok(await api('GET', '/partner/profile', { token: T2 })); await models.sequelize.query('UPDATE transporters SET status=:s, onboarding_status=:o, kyc_status=:k WHERE name=:n', { replacements: { s: active ? 'Active' : 'Pending', o: active ? 'Approved' : 'Pending', k: active ? 'Approved' : 'Not Submitted', n: `Partner 2 ${stamp}` } }); };

test('fleet and drivers', async () => {
  await setT2(true);
  assert.equal((await api('POST', '/partner/vehicles', { body: { plate: 'x', type: 'Rigid truck' } })).status, 422); assert.equal((await api('POST', '/partner/vehicles', { body: { plate: `LT-${stamp}-AB`, type: 'Hoverboard' } })).status, 422);
  const v = await api('POST', '/partner/vehicles', { body: { plate: `lt-${stamp}-ab`, type: 'rigid_truck', capacity: '30t', make: 'Mercedes', year: 2019 } }); ok(v, 201); veh = v.body.data; assert.equal(veh.make, 'Mercedes');
  assert.equal((await api('POST', '/partner/vehicles', { body: { plate: `LT-${stamp}-AB`, type: 'Rigid truck' } })).status, 422);          // duplicate plate
  ok(await api('POST', '/partner/vehicles', { body: { plate: `LT-${stamp}-CD`, type: 'Van', capacity: '2t' } }), 201); assert.equal((await api('GET', '/partner/vehicles?q=AB')).body.data.items.length, 1);
  assert.equal((await api('GET', `/partner/vehicles/${veh.id}`, { token: T2 })).status, 404); ok(await api('PUT', `/partner/vehicles/${veh.id}`, { body: { location: 'Douala' } }));
  ok(await up(`/partner/vehicles/${veh.id}/photos`), 201); ok(await up(`/partner/vehicles/${veh.id}/documents`, { type: 'insurance', expiry_date: '2027-01-01' }, PDF, 'i.pdf'), 201);
  assert.equal((await up(`/partner/vehicles/${veh.id}/documents`, { type: 'bogus' }, PDF, 'i.pdf')).status, 422); const vd = (await api('GET', `/partner/vehicles/${veh.id}/documents`)).body.data; assert.equal(vd.length, 1); ok(await api('DELETE', `/partner/vehicles/${veh.id}/documents/${vd[0].id}`));
  assert.equal((await api('POST', `/partner/vehicles/${veh.id}/availability`, { body: { from: '2026-12-10', to: '2026-12-01', available: false } })).status, 422); ok(await api('POST', `/partner/vehicles/${veh.id}/availability`, { body: { from: '2026-12-01', to: '2026-12-03', available: false } }), 201);
  ok(await api('POST', `/partner/vehicles/${veh.id}/maintenance`, { body: { type: 'service', date: '2026-11-01', cost: 45000 } }), 201); assert.equal((await api('PUT', `/partner/vehicles/${veh.id}/status`, { body: { status: 'Flying' } })).status, 422);
  ok(await api('POST', '/partner/trailers', { body: { plate: 'TR-001', type: 'flatbed' } }), 201); ok(await api('GET', '/partner/fleet/summary'));
  assert.equal((await api('POST', '/partner/drivers', { body: { name: 'Jean', phone: '123', licence: 'L1' } })).status, 422);
  const d = await api('POST', '/partner/drivers', { body: { name: 'Jean Mbarga', phone: `+23766${stamp}5`, licence_category: 'C', licence: 'CM-L-5', licence_expiry: '2031-01-01' } }); ok(d, 201); drv = d.body.data; assert.equal(drv.status, 'Under Review'); assert.equal(drv.verification_status, 'Pending', 'a driver added from the app starts unverified'); await models.sequelize.query("UPDATE drivers SET compliance_required = :f, verification_status = 'Verified', status = 'Available' WHERE id = :i", { replacements: { f: false, i: drv.id } }); drv.status = 'Available';
  assert.equal((await api('POST', '/partner/drivers', { body: { name: 'Dup', phone: `+23766${stamp}5`, licence: 'L' } })).status, 422); assert.equal((await api('GET', `/partner/drivers/${drv.id}`, { token: T2 })).status, 404);
  ok(await up(`/partner/drivers/${drv.id}/documents`, { type: 'licence', expiry_date: '2031-01-01' }, PDF, 'l.pdf'), 201); await approveFleet(); ok(await api('PUT', `/partner/drivers/${drv.id}/vehicle`, { body: { vehicle_id: veh.id } })); assert.equal((await api('PUT', `/partner/drivers/${drv.id}/vehicle`, { body: { vehicle_id: 99999 } })).status, 422);
  ok(await api('PUT', `/partner/drivers/${drv.id}/availability`, { body: { from: '2026-12-01', to: '2026-12-02', type: 'leave' } })); const inv = await api('POST', `/partner/drivers/${drv.id}/invite`); ok(inv, 201); assert.equal(inv.body.data.driver_code, drv.code);
  assert.equal((await api('DELETE', `/partner/drivers/${drv.id}/access`)).status, 409); ok(await api('GET', '/partner/drivers/summary')); ok(await api('GET', `/partner/drivers/${drv.id}/performance`)); ok(await api('GET', '/partner/dashboard/drivers'));
  const dr = await api('GET', '/partner/dashboard/readiness'); ok(dr); assert.equal(dr.body.data.can_bid, true);
});

test('marketplace: browse, watch, bid, negotiate, award', async () => {
  const lst = await api('GET', '/partner/opportunities'); ok(lst); assert.equal(lst.body.data.items.length, 1); assert.equal((await api('GET', '/partner/opportunities?scope=international')).body.data.items.length, 0);
  ok(await api('GET', '/partner/opportunities/summary')); ok(await api('GET', '/partner/opportunities/recommended')); ok(await api('GET', '/partner/opportunities/map')); const ld = await api('GET', `/partner/opportunities/${load.id}`); ok(ld); assert.equal(ld.body.data.volume_m3, 76); assert.equal(ld.body.data.packaging, 'Pallets / Cartons'); assert.deepEqual(ld.body.data.expected_rate, { min: 800000, max: 950000 }); assert.equal(ld.body.data.shipper.name, 'Load Owner'); assert.equal(ld.body.data.pickup_date, '2026-12-09'); assert.equal((await api('GET', '/partner/opportunities/99999')).status, 404);
  const el = await api('GET', `/partner/opportunities/${load.id}/eligible-vehicles`); ok(el); assert.equal(el.body.data.length, 1);                  // only the 30t truck fits 20t
  ok(await api('POST', `/partner/opportunities/${load.id}/watch`), 201); assert.equal((await api('POST', `/partner/opportunities/${load.id}/watch`)).status, 409); assert.equal((await api('GET', '/partner/watchlist')).body.data.length, 1); ok(await api('DELETE', `/partner/opportunities/${load.id}/watch`));
  ok(await api('POST', '/partner/saved-searches', { body: { name: 'Douala-Yaoundé', filters: { origin: 'Douala' } } }), 201); assert.equal((await api('POST', '/partner/saved-searches', { body: { name: 'x' } })).status, 422);
  ok(await api('PUT', '/partner/load-preferences', { body: { origins: ['Douala'] } })); ok(await api('POST', `/partner/opportunities/${load.id}/clarifications`, { body: { question: 'Is loading at the port?' } }), 201);
  assert.equal((await api('POST', `/partner/opportunities/${load.id}/quotes`, { body: {} })).status, 422); assert.equal((await api('POST', `/partner/opportunities/${load.id}/quotes`, { body: { amount: 800000, vehicle_id: 99999 } })).status, 422);
  assert.equal((await api('POST', `/partner/opportunities/${load.id}/quotes`, { body: { amount: 850000, validity_days: 100 } })).status, 422);
  const q = await api('POST', `/partner/opportunities/${load.id}/quotes`, { body: { amount: 850000, eta_days: 2, vehicle_id: veh.id, note: 'Reefer not needed', validity_days: 30 } }); ok(q, 201); bid = q.body.data; assert.ok(bid.valid_until); assert.ok(Date.parse(bid.valid_until) > Date.now() + 29 * 86400000);
  assert.equal((await api('POST', `/partner/opportunities/${load.id}/quotes`, { body: { amount: 800000 } })).status, 409);
  ok(await api('PUT', `/partner/quotes/${bid.id}/revision`, { body: { amount: 820000 } })); assert.equal((await api('GET', `/partner/quotes/${bid.id}`, { token: T2 })).status, 404);
  await setT2(false); assert.equal((await api('POST', `/partner/opportunities/${load.id}/quotes`, { body: { amount: 700000 }, token: T2 })).status, 403); await setT2(true);   // second partner is not approved yet
  await models.MarketplaceBid.findByPk(bid.id).then((b) => Marketplace.counter(b, 800000));                                    // customer side counters
  const neg = await api('GET', `/partner/quotes/${bid.id}`); assert.equal(neg.body.data.status, 'Negotiating'); assert.equal(neg.body.data.counter_amount, 800000);
  ok(await api('POST', `/partner/quotes/${bid.id}/messages`, { body: { body: 'Can do 810k' } }), 201); assert.equal((await api('POST', `/partner/quotes/${bid.id}/messages`, { body: { body: '' } })).status, 422);
  ok(await api('POST', `/partner/quotes/${bid.id}/accept-offer`)); assert.equal((await api('POST', `/partner/quotes/${bid.id}/accept-offer`)).status, 409);
  assert.equal((await api('GET', `/partner/quotes/${bid.id}/result`)).body.data.result, 'pending'); assert.equal((await api('GET', '/partner/awards')).body.data.items.length, 0);
  assert.equal((await api('POST', `/partner/jobs/${load.id}/accept`)).status, 404);                                       // not awarded yet
  { const bb = await models.MarketplaceBid.findByPk(bid.id); await bb.update({ valid_until: new Date(Date.now() - 1000) }); assert.equal((await api('GET', `/partner/quotes/${bid.id}`)).body.data.expired, true); assert.equal((await api('GET', `/partner/quotes/${bid.id}/result`)).body.data.result, 'expired'); await assert.rejects(Marketplace.award(await models.MarketplaceLoad.findByPk(load.id), bb, null), /expired/); await bb.update({ valid_until: new Date(Date.now() + 86400000) }); }
  const b = await models.MarketplaceBid.findByPk(bid.id); await Marketplace.award(await models.MarketplaceLoad.findByPk(load.id), b, null);
  assert.equal((await api('GET', `/partner/quotes/${bid.id}/result`)).body.data.result, 'awarded'); assert.equal((await api('POST', `/partner/quotes/${bid.id}/withdraw`)).status, 409);
  assert.equal((await api('GET', `/partner/opportunities/${load.id}`)).status, 200); assert.equal((await api('GET', `/partner/jobs/${load.id}`, { token: T2 })).status, 404);
});

let bookingId;
test('awarded job lifecycle with state guards', async () => {
  await load.reload(); const J = `/partner/jobs/${load.id}`;
  const aw = await api('GET', '/partner/awards'); ok(aw); assert.equal(aw.body.data.items[0].agreed_price, 800000); const jd = await api('GET', J); ok(jd); assert.equal(jd.body.data.contract.commission_percent, 5);
  assert.equal((await api('POST', `${J}/resources`, { body: { vehicle_id: veh.id, driver_id: drv.id } })).status, 409);       // must accept first
  // a job that belongs to a booking is moved by the driver only
  for (const step of ['start-trip', 'arrive-pickup', 'pickup', 'arrive-delivery', 'pod', 'deliver']) { const x = await api('POST', `${J}/${step}`, { body: {} }); assert.equal(x.status, 403, step); assert.equal(x.body.error.code, 'DRIVER_ONLY', JSON.stringify(x.body)); }
  // the remaining lifecycle guards apply to jobs without a booking, so detach it for this walk-through
  const [linked] = await models.sequelize.query('SELECT booking_id FROM shipments WHERE id = :i', { replacements: { i: load.shipment_id }, type: 'SELECT' }); bookingId = linked.booking_id;
  await models.sequelize.query('UPDATE shipments SET booking_id = NULL WHERE id = :i', { replacements: { i: load.shipment_id } }); await load.update({ booking_id: null });
  assert.equal((await api('POST', `${J}/start-trip`, { body: { location_consent: true } })).status, 409); assert.equal((await api('POST', `${J}/reject`, { body: {} })).status, 422);
  ok(await api('POST', `${J}/accept`)); assert.equal((await api('POST', `${J}/accept`)).status, 409);
  const ar = await api('GET', `${J}/available-resources`); ok(ar); assert.equal(ar.body.data.vehicles.length, 1);
  assert.equal((await api('POST', `${J}/resources`, { body: { vehicle_id: 99999, driver_id: drv.id } })).status, 422); assert.equal((await api('POST', `${J}/resources`, { body: { vehicle_id: veh.id } })).status, 422);
  const res = await api('POST', `${J}/resources`, { body: { vehicle_id: veh.id, driver_id: drv.id } }); ok(res, 201); assert.equal((await models.Dispatch.findByPk(res.body.data.dispatch_id)).transporter_id, partner.id);
  assert.equal((await models.Vehicle.findByPk(veh.id)).status, 'On Trip'); assert.equal((await api('PUT', `/partner/vehicles/${veh.id}/status`, { body: { status: 'Inactive' } })).status, 409); assert.equal((await api('DELETE', `/partner/drivers/${drv.id}`)).status, 409);
  const rd = await api('GET', `${J}/readiness`); ok(rd); assert.equal(rd.body.data.ready, false); assert.ok(rd.body.data.blockers.includes('pre_trip_checklist'));
  assert.equal((await api('POST', `${J}/pre-trip-checklist`, { body: { items: [{ item: 'Brakes', result: 'fail' }], declaration: true } })).status, 422);
  const blocked = await api('POST', `${J}/pre-trip-checklist`, { body: { items: [{ item: 'Brakes', result: 'fail', comment: 'Pads worn' }], declaration: true } }); ok(blocked, 201); assert.equal(blocked.body.data.blocked, true);
  ok(await api('POST', `${J}/pre-trip-checklist`, { body: { items: [{ item: 'Brakes', result: 'pass' }, { item: 'Tyres', result: 'pass' }], declaration: true } }), 201);
  ok(await api('POST', `${J}/acknowledge-instructions`), 201); assert.equal((await api('GET', `${J}/readiness`)).body.data.ready, true);
  assert.equal((await api('POST', `${J}/start-trip`, { body: {} })).status, 422); ok(await api('POST', `${J}/start-trip`, { body: { location_consent: true } }), 201);
  assert.equal((await api('POST', `${J}/depart`, { body: {} })).status, 409); assert.equal((await api('POST', `${J}/pod`, { body: { receiver_name: 'R' } })).status, 409);
  ok(await api('POST', `${J}/locations`, { body: { lat: 4.05, lng: 9.7 } }), 201); assert.equal((await api('POST', `${J}/locations`, { body: { lat: 999, lng: 9 } })).status, 422);
  ok(await api('POST', `${J}/arrive-pickup`, { body: { lat: 4.05, lng: 9.7 } }), 201); assert.equal((await api('POST', `${J}/depart`, { body: {} })).status, 422);                // loading details missing
  assert.equal((await api('POST', `${J}/loading-details`, { body: { package_count: 5, seal_number: 'S1' } })).status, 409);                        // pickup not confirmed
  ok(await api('POST', `${J}/pickup`, { body: { notes: 'Loaded at quay' } }), 201); assert.equal((await api('POST', `${J}/loading-details`, { body: { package_count: 0, seal_number: 'S1' } })).status, 422);
  ok(await api('POST', `${J}/loading-details`, { body: { package_count: 5, seal_number: 'S-100' } }), 201); assert.equal((await api('POST', `${J}/depart`, { body: {} })).status, 422);       // evidence missing
  ok(await up(`${J}/loading-evidence`), 201); const dep = await api('POST', `${J}/depart`, { body: { lat: 4.05, lng: 9.7 } }); ok(dep, 201); assert.equal(dep.body.data.job_state, 'in_transit');
  const key = { 'Idempotency-Key': `e${stamp}` }; const ev = { event_type: 'fuel', occurred_at: new Date().toISOString() }; const e1 = await api('POST', `${J}/events`, { body: ev, headers: key }); ok(e1, 201); assert.equal((await api('POST', `${J}/events`, { body: ev, headers: key })).body.data.id, e1.body.data.id);
  assert.equal((await api('POST', `${J}/events`, { body: { event_type: 'teleport', occurred_at: ev.occurred_at } })).status, 422); ok(await api('POST', `${J}/checkpoints`, { body: { name: 'Edéa weighbridge', type: 'weighbridge' } }), 201);
  assert.equal((await api('POST', `${J}/delays`, { body: { reason: 'traffic', minutes: 0 } })).status, 422); ok(await api('POST', `${J}/delays`, { body: { reason: 'traffic', minutes: 45 } }), 201);
  const bt = await api('POST', `${J}/locations/batch`, { body: { locations: [{ lat: 4.1, lng: 9.6, client_id: 'a' }, { lat: 4.1, lng: 9.6, client_id: 'a' }, { lat: 'x', lng: 1 }] } }); assert.equal(bt.body.data.saved, 1); assert.equal(bt.body.data.skipped, 2);
  ok(await api('GET', `/partner/trips/${load.id}`)); ok(await api('GET', `/partner/trips/${load.id}/live-location`)); ok(await api('GET', `/partner/trips/${load.id}/eta`)); const dc = await api('GET', `/partner/trips/${load.id}/driver-contact`); assert.equal(dc.body.data.name, 'Jean Mbarga');
  ok(await api('POST', `/partner/trips/${load.id}/share-location`), 201); assert.equal((await api('GET', '/partner/trips')).body.data.summary.in_transit, 1);
  const bd = await api('POST', `${J}/breakdown`, { body: { description: 'Gearbox failure', lat: 4.2, lng: 9.8 } }); ok(bd, 201); ok(await up(`/partner/exceptions/${bd.body.data.id}/evidence`)); ok(await api('GET', `/partner/exceptions/${bd.body.data.id}`)); assert.equal((await api('GET', `/partner/exceptions/${bd.body.data.id}`, { token: T2 })).status, 404);
  assert.equal((await up(`${J}/delivery-evidence`)).status, 409); ok(await api('POST', `${J}/arrive-delivery`, { body: { lat: 3.86, lng: 11.5 } }), 201);
  assert.equal((await api('POST', `${J}/pod`, { body: {} })).status, 422); assert.equal((await api('POST', `${J}/pod`, { body: { receiver_name: 'Mr R' } })).status, 422);                  // needs evidence
  ok(await up(`${J}/delivery-evidence`), 201); ok(await api('POST', `${J}/delivery-exception`, { body: { type: 'partial', description: '2 bags torn' } }), 201);
  assert.equal((await api('POST', `${J}/deliver`)).status, 409); const pod = await up(`${J}/pod`, { receiver_name: 'Mr Receiver', condition: 'good' }, PNG, 's.png', 'signature'); ok(pod, 201);
  assert.equal((await api('POST', `${J}/pod`, { body: { receiver_name: 'x' } })).status, 409); ok(await api('GET', `${J}/pod`)); ok(await api('POST', `${J}/deliver`));
  assert.equal((await models.Shipment.findByPk(load.shipment_id)).status, 'Delivered'); assert.equal((await models.Vehicle.findByPk(veh.id)).status, 'Available'); assert.equal((await models.Driver.findByPk(drv.id)).status, 'Available');
  ok(await api('GET', `${J}/completion`)); ok(await api('GET', `${J}/report`)); const tl = await api('GET', `${J}/timeline`); assert.ok(tl.body.data.length > 10); assert.equal((await api('GET', `/partner/jobs?tab=completed`)).body.data.items.length, 1);
});

test('earnings, settlements, invoices, reports', async () => {
  const es = await api('GET', '/partner/earnings/summary'); ok(es); assert.equal(es.body.data.gross_delivered, 800000); assert.equal(es.body.data.commission, 40000); assert.equal(es.body.data.other_deductions, 65000); assert.equal(es.body.data.available, 695000);
  ok(await api('GET', '/partner/earnings/trend')); ok(await api('GET', '/partner/earnings/jobs')); ok(await api('GET', `/partner/earnings/jobs/${load.id}`)); const ded = await api('GET', `/partner/earnings/jobs/${load.id}/deductions`); assert.equal(ded.body.data.net, 695000); assert.equal(ded.body.data.deductions.length, 3); ok(await api('GET', '/partner/earnings/report')); ok(await api('GET', '/partner/commission-policy'));
  const inv = await api('POST', '/partner/invoices', { body: { job_ids: [load.id] } }); ok(inv, 201); assert.equal(inv.body.data.amount, 800000); assert.equal((await api('POST', '/partner/invoices', { body: { job_ids: [load.id] } })).status, 409); assert.equal((await api('POST', '/partner/invoices', { body: { job_ids: [99999] } })).status, 422);
  ok(await api('GET', `/partner/invoices/${inv.body.data.id}`)); ok(await api('GET', '/partner/invoices'));
  const bal = await api('GET', '/partner/settlements/balance'); assert.equal(bal.body.data.available, 695000);
  assert.equal((await api('POST', '/partner/settlements/requests', { body: { amount: 100 } })).status, 422); const st = await api('POST', '/partner/settlements/requests', { body: { amount: 695000, payout_method: 'bank_transfer' } }); ok(st, 201); assert.equal(st.body.data.net, 695000); assert.equal((await api('POST', '/partner/settlements/requests', { body: {} })).status, 409);       // nothing left
  assert.equal((await api('GET', '/partner/settlements/balance')).body.data.available, 0); const pay = await models.TransporterPayout.findByPk(st.body.data.id); assert.equal(pay.status, 'Pending'); assert.equal(Number(pay.commission), 105000);
  assert.equal((await api('GET', `/partner/settlements/${pay.id}`, { token: T2 })).status, 404); assert.equal((await api('POST', `/partner/settlements/${pay.id}/disputes`, { body: { reason: 'short' } })).status, 422);
  ok(await api('POST', `/partner/settlements/${pay.id}/disputes`, { body: { reason: 'Commission looks too high on this job' } }), 201); ok(await api('GET', `/partner/settlements/${pay.id}`)); assert.equal((await api('GET', `/partner/settlements/${pay.id}/remittance`)).status, 409);
  await pay.update({ status: 'Paid' }); ok(await api('GET', `/partner/settlements/${pay.id}/remittance`)); ok(await api('GET', '/partner/transactions')); const csv = await fetch(`${base}/api/v1/partner/transactions/export`, { headers: { authorization: `Bearer ${T}` } }); assert.match(await csv.text(), /number,amount/);
  for (const p of ['/partner/reports/summary', '/partner/reports/trips', '/partner/reports/vehicle-utilisation', '/partner/reports/driver-performance', '/partner/reports/earnings', '/partner/reports/download?type=trips&format=pdf', '/partner/performance', '/partner/performance/jobs', '/partner/dashboard', '/partner/dashboard/active-jobs', '/partner/dashboard/fleet', '/partner/dashboard/opportunities', '/partner/alerts']) ok(await api('GET', p));
  assert.equal((await api('GET', '/partner/reports/download?type=bogus')).status, 422); assert.equal((await api('GET', '/partner/reports/download?format=docx')).status, 422);
});

test('support, messaging, team, settings, security, sync, audit', async () => {
  const tk = await api('POST', '/partner/support-tickets', { body: { category: 'payment', subject: 'Settlement', description: 'Where is my money' } }); ok(tk, 201); assert.equal((await api('POST', '/partner/support-tickets', { body: { category: 'zzz', subject: 's', description: 'd' } })).status, 422);
  ok(await api('POST', `/partner/support-tickets/${tk.body.data.id}/replies`, { body: { body: 'Any update?' } }), 201); assert.equal((await api('GET', `/partner/support-tickets/${tk.body.data.id}`, { token: T2 })).status, 404); assert.equal((await api('GET', `/partner/support-tickets/${tk.body.data.id}`)).body.data.replies.length, 1);
  const cv = await api('GET', '/partner/conversations'); ok(cv); const cid = cv.body.data[0].id; ok(await api('POST', `/partner/conversations/${cid}/messages`, { body: { body: 'Hello' } }), 201); assert.equal((await api('POST', `/partner/conversations/${cid}/messages`, { body: {} })).status, 422); assert.equal((await api('GET', `/partner/conversations/${cid}/messages`, { token: T2 })).status, 404);
  const nt = await api('GET', '/partner/notifications'); ok(nt); assert.ok(nt.body.data.items.length > 0); ok(await api('PUT', `/partner/notifications/${nt.body.data.items[0].id}/read`)); ok(await api('PUT', '/partner/notifications/read-all')); ok(await api('POST', '/partner/devices', { body: { token: 'fcm-token-1', platform: 'android' } }), 201);
  const dv = await api('GET', '/partner/notifications?type=jobs'); ok(dv); ok(await api('GET', '/partner/knowledge-base?q=bid')); ok(await api('GET', '/partner/document-centre')); ok(await api('GET', '/partner/support/contact')); ok(await api('GET', '/partner/announcements')); ok(await api('GET', '/partner/emergency-contacts'));
  const tm = await api('POST', '/partner/team/invitations', { body: { name: 'Fatou', email: `f${stamp}@example.com`, role: 'dispatcher' } }); ok(tm, 201); assert.equal((await api('POST', '/partner/team/invitations', { body: { name: 'Fatou', email: `f${stamp}@example.com`, role: 'dispatcher' } })).status, 409); assert.equal((await api('POST', '/partner/team/invitations', { body: { name: 'X', email: 'bad', role: 'dispatcher' } })).status, 422);
  ok(await api('PUT', `/partner/team/${tm.body.data.id}/role`, { body: { role: 'finance' } })); assert.equal((await api('PUT', `/partner/team/${tm.body.data.id}/role`, { body: { role: 'god' } })).status, 422); ok(await api('PUT', `/partner/team/${tm.body.data.id}`, { body: { phone: '+237670000020' } })); ok(await api('DELETE', `/partner/team/${tm.body.data.id}`)); ok(await api('GET', '/partner/roles'));
  ok(await api('PUT', '/partner/preferences', { body: { currency: 'USD' } })); assert.equal((await api('PUT', '/partner/preferences', { body: { nope: 1 } })).status, 422); assert.equal((await api('GET', '/partner/preferences')).body.data.currency, 'USD'); ok(await api('PUT', '/partner/notification-preferences', { body: { sms: true } })); ok(await api('PUT', '/partner/privacy', { body: { marketing: true } }));
  assert.equal((await api('PUT', '/auth/password', { body: { current_password: 'bad', password: 'NewPassw0rd!y' } })).status, 422); ok(await api('PUT', '/auth/password', { body: { current_password: 'Passw0rd!x', password: 'NewPassw0rd!y' } }));
  assert.equal((await api('PUT', '/auth/pin', { body: { pin: '12' } })).status, 422); ok(await api('PUT', '/auth/pin', { body: { pin: '4821', biometric: true } })); assert.equal((await api('PUT', '/auth/2fa', { body: { enabled: true } })).status, 422); ok(await api('PUT', '/auth/2fa', { body: { enabled: true, password: 'NewPassw0rd!y' } }));
  ok(await api('POST', '/auth/accept-terms', { body: { types: ['terms', 'conduct'] } }), 201); assert.equal((await api('POST', '/auth/accept-terms', { body: { types: ['nope'] } })).status, 422); ok(await api('GET', '/auth/sessions')); assert.equal((await api('POST', '/auth/social/apple', { body: { id_token: 'x' } })).status, 501);
  const sy = await api('POST', '/partner/sync', { body: { events: [{ client_id: 'c1', type: 'fuel', job_id: load.id, payload: {} }, { client_id: 'c1', type: 'fuel', job_id: load.id }, { client_id: 'c2', type: 'fuel', job_id: 99999 }] } }); ok(sy); assert.equal(sy.body.data.saved, 0 + 1); assert.equal(sy.body.data.errors.length, 1);
  const au = await api('GET', '/partner/audit-logs'); ok(au); assert.ok(au.body.data.meta.total > 20); ok(await api('GET', '/partner/audit-logs?scope=job&ref_id=' + load.id));
  assert.equal((await api('POST', '/partner/account/deactivate', { body: { reason: 'x', password: 'bad' } })).status, 422); ok(await api('POST', '/partner/account/deactivate', { body: { reason: 'Closing', password: 'NewPassw0rd!y' } }), 201); assert.equal((await api('POST', '/partner/account/deactivate', { body: { reason: 'Closing', password: 'NewPassw0rd!y' } })).status, 409);
  ok(await api('POST', '/auth/logout-all'));
});

test('Apple sign-in verifies the identity token signature, issuer, audience and expiry', async () => {
  const crypto = require('node:crypto'); const httpm = require('node:http');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }); const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  const keys = httpm.createServer((q, s) => { s.setHeader('content-type', 'application/json'); s.end(JSON.stringify({ keys: [jwk] })); }); await new Promise((r) => keys.listen(0, '127.0.0.1', r));
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const mint = (claims, key = privateKey) => { const h = b64({ alg: 'RS256', kid: 'k1' }); const p = b64(claims); return `${h}.${p}.${crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key).toString('base64url')}`; };
  const good = { iss: 'https://appleid.apple.com', aud: 'com.ashia.partner', sub: 'apple-sub-1', email: `apple${stamp}@example.com`, email_verified: 'true', exp: Math.floor(Date.now() / 1000) + 600 };
  try {
    delete process.env.APPLE_CLIENT_ID; assert.equal((await api('POST', '/auth/social/apple', { body: { id_token: 'x' }, token: null })).status, 501);
    process.env.APPLE_CLIENT_ID = 'com.ashia.partner'; process.env.APPLE_KEYS_URL = `http://127.0.0.1:${keys.address().port}`;
    assert.equal((await api('POST', '/auth/social/apple', { body: {}, token: null })).status, 422);
    assert.equal((await api('POST', '/auth/social/apple', { body: { id_token: 'a.b' }, token: null })).status, 401);
    assert.equal((await api('POST', '/auth/social/apple', { body: { id_token: mint({ ...good, aud: 'other.app' }) }, token: null })).status, 401);
    assert.equal((await api('POST', '/auth/social/apple', { body: { id_token: mint({ ...good, exp: 1 }) }, token: null })).status, 401);
    assert.equal((await api('POST', '/auth/social/apple', { body: { id_token: mint(good, crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey) }, token: null })).status, 401);   // wrong signature
    const r = await api('POST', '/auth/social/apple', { body: { id_token: mint(good), account_type: 'transporter' }, token: null }); ok(r); assert.ok(r.body.data.access_token);
    ok(await api('GET', '/partner/profile', { token: r.body.data.access_token }));                                    // the new account works as a transporter
  } finally { delete process.env.APPLE_CLIENT_ID; delete process.env.APPLE_KEYS_URL; keys.close(); }
});

// Assignment now needs an approved partner and a vehicle with back-office-verified documents.
async function approveFleet() {
  await models.sequelize.query("UPDATE transporters SET status='Active', onboarding_status='Approved', kyc_status='Approved' WHERE id=:i", { replacements: { i: partner.id } });
  await models.sequelize.query("UPDATE vehicles SET verification_status='Verified', status='Available' WHERE id=:i", { replacements: { i: veh.id } });
  await models.PartnerRecord.create({ transporter_id: partner.id, kind: 'vehicle_document', scope: 'vehicle', ref_id: veh.id, ref: String(veh.id), status: 'approved', data: JSON.stringify({ type: 'insurance', expiry_date: '2027-01-01' }) });
}
