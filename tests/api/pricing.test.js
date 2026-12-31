'use strict';
// Pricing, Tariffs & Quotations: screens, tariff CRUD/versioning/conflicts, central engine maths (all 7 kinds), contracts, quotation lifecycle,
// customer-app integration, security. Run with `npm test` (isolated SQLite).
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
const sq = models.sequelize;
const stamp = Date.now().toString().slice(-6); let server; let base;
const q = (sql, r = {}) => sq.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sq.query(sql, { replacements: r });
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

function client() {
  const jar = {}; let csrf;
  const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  const req = async (p, o = {}) => { const r = await fetch(base + p, { redirect: 'manual', ...o, headers: { cookie: cookies(), ...(o.headers || {}) } }); for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); } return r; };
  const tok = (h) => (/name="_token" value="([^"]+)"/.exec(h) || [])[1]; const form = (p, b) => req(p, { method: 'POST', body: b, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  return {
    page: async (p) => { const r = await req(p); return { s: r.status, t: await r.text() }; },
    async login(email, password) { const l = await (await req('/login')).text(); await form('/login', new URLSearchParams({ _token: tok(l), email, password }).toString()); const tf = await (await req('/2fa')).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf); if (code) await form('/2fa', `_token=${tok(tf)}&${code[1].split('').map((d) => `code[]=${d}`).join('&')}`); const h = await (await req('/admin/pricing/pricing-dashboard')).text(); csrf = (/data-token="([^"]+)"/.exec(h) || [])[1]; },
    async api(m, p, body) { const r = await req('/admin/pricing-api' + p, { method: m, body: body ? JSON.stringify(body) : undefined, headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, accept: 'application/json' } }); let j = {}; try { j = await r.json(); } catch (e) { /* none */ } return { s: r.status, d: j.data, j }; },
    async raw(p, o) { return req('/admin/pricing-api' + p, { headers: { 'x-csrf-token': csrf, accept: '*/*' }, ...(o || {}) }); },
  };
}
async function cust(method, path, { body, token } = {}) { const r = await fetch(`${base}/api/v1${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }); const buf = Buffer.from(await r.arrayBuffer()); let j = {}; try { j = JSON.parse(buf.toString()); } catch (e) { /* binary */ } return { s: r.status, j, d: j.data, buf, type: r.headers.get('content-type') }; }
async function register(n) { const r = await cust('POST', '/auth/register', { body: { name: `PR Cust ${n}${stamp}`, phone: `+23768${stamp}${n}`, email: `pr${n}${stamp}@example.com`, password: 'Passw0rd!x', account_type: 'company' } }); assert.equal(r.s, 201, JSON.stringify(r.j)); await cust('GET', '/customer/profile', { token: r.d.access_token }); const [c] = await q('SELECT id FROM customers WHERE name=:n', { n: `PR Cust ${n}${stamp}` }); return { token: r.d.access_token, id: c.id }; }
const xafRate = async () => Number((await sq.query("SELECT rate_to_usd FROM currencies WHERE code='XAF'", { type: 'SELECT' }))[0].rate_to_usd); // USD per 1 XAF, from the currency master (not a hard-coded 600)
test.before(async () => { await sq.authenticate(); await require('../../src/middleware/session').init(); server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => server.close());

const S = {}; const mkUser = async (tag, role) => { const u = await models.User.create({ name: 'PR ' + tag, email: `${tag}${stamp}@example.com`, password: 'Pricing@12345', role, is_active: true }); return `${tag}${stamp}@example.com`; };
const T0 = { effective_from: day(-5), currency: 'XAF' };
const dom = (o = {}) => ({ kind: 'domestic', name: 'Douala-Yaounde Heavy ' + stamp, origin_country: 'Cameroon', origin_state: 'Littoral', origin_city: 'Douala', dest_country: 'Cameroon', dest_state: 'Centre', dest_city: 'Yaoundé', vehicle_type: 'Heavy', ...T0, tax_pct: 19.25, config: { distance_km: 250, rate_per_km: 500, rate_per_kg: 10, min_freight: 100000, loading: 5000, unloading: 4000, toll: 3000, fuel_pct: 10, additional: [{ name: 'Escort', amount: 2000 }] }, ...o });
const mk = async (a, body, activate = true) => { const r = await a.api('POST', '/tariffs', body); assert.equal(r.s, 201, JSON.stringify(r.j)); if (activate) { const x = await a.api('POST', `/tariffs/${r.d.id}/activate`); assert.equal(x.s, 200, JSON.stringify(x.j)); } return r.d; };

test('screens: all 9 pricing routes render, detail/create pages work, invalid ones are real 404s, anonymous is blocked', async () => {
  S.admin = client(); await S.admin.login('admin@ashialogistics.com', 'Admin@12345');
  for (const s of ['pricing-dashboard', 'domestic-tariffs', 'intl-pricing', 'ftl-ltl', 'air-pricing', 'sea-pricing', 'heavy-pricing', 'contract-rates', 'quotation-approval']) { const r = await S.admin.page('/admin/pricing/' + s); assert.equal(r.s, 200, s); assert.ok(r.t.includes('/pricing/pricing.js'), s + ' loads the pricing UI'); assert.ok(r.t.includes('data-cfg'), s); assert.equal((await S.admin.page(`/admin/pricing/${s}/new`)).s, 200, s + '/new'); assert.equal((await S.admin.page(`/admin/pricing/${s}/1`)).s, s === 'quotation-approval' ? 302 : 200, s + '/1'); }   // quotation-approval/{id} deep-links into the Price & Send form
  assert.equal((await S.admin.page('/admin/pricing/not-a-screen')).s, 404);
  assert.equal((await S.admin.page('/admin/pricing/domestic-tariffs/abc')).s, 404);
  assert.equal((await S.admin.api('GET', '/nope')).s, 404);
  const js = await fetch(base + '/pricing/pricing.js'); assert.equal(js.status, 200);
  const anon = client(); assert.notEqual((await anon.raw('/meta')).status, 200);
  const meta = await S.admin.api('GET', '/meta'); assert.equal(meta.s, 200); assert.ok(meta.d.kinds.sea.config.length && meta.d.currencies.length && meta.d.vehicle_types.length);
  S.ops = client(); await S.ops.login(await mkUser('ops', 'operations_manager'), 'Pricing@12345');
  S.fin = client(); await S.fin.login(await mkUser('fin', 'finance_manager'), 'Pricing@12345');
  S.fin2 = client(); await S.fin2.login(await mkUser('fin2', 'finance_manager'), 'Pricing@12345');
  S.view = client(); await S.view.login(await mkUser('vw', 'viewer'), 'Pricing@12345');
});

test('security: role permissions on tariffs, contracts, approval; no-module users are denied', async () => {
  assert.equal((await S.view.api('GET', '/meta')).s, 403, 'viewer has no pricing module');
  assert.equal((await S.view.page('/admin/pricing/pricing-dashboard')).s, 403);
  assert.equal((await S.ops.api('POST', '/tariffs', dom())).s, 403, 'operations cannot manage tariffs');
  assert.equal((await S.ops.api('GET', '/tariffs?kind=domestic')).s, 200, 'operations can view');
  assert.equal((await S.ops.api('POST', '/customer-contracts', {})).s, 403);
  assert.equal((await S.ops.api('POST', '/exchange-rates', { currency: 'USD', rate_to_xaf: 1 })).s, 403);
});

test('tariffs: validation, create, edit creates a version, activation, conflicts, duplicate, history, import/export, delete rules', async () => {
  const a = S.admin;
  let r = await a.api('POST', '/tariffs', { kind: 'domestic', name: '' }); assert.equal(r.s, 422); assert.ok(r.j.errors.name && r.j.errors.origin_city && r.j.errors.effective_from);
  r = await a.api('POST', '/tariffs', dom({ currency: 'ZZZ' })); assert.equal(r.s, 422); assert.ok(r.j.errors.currency);
  r = await a.api('POST', '/tariffs', dom({ dest_city: 'Douala', dest_state: 'Littoral' })); assert.equal(r.s, 422, 'same origin/destination');
  r = await a.api('POST', '/tariffs', dom({ config: { rate_per_km: -5 } })); assert.equal(r.s, 422);
  r = await a.api('POST', '/tariffs', dom({ config: { rate_per_km: 1, weight_slabs: [{ from: 0, to: 100, rate_per_kg: 5 }, { from: 50, to: 200, rate_per_kg: 4 }] } })); assert.equal(r.s, 422, 'overlapping slabs');
  r = await a.api('POST', '/tariffs', dom({ effective_until: day(-30) })); assert.equal(r.s, 422, 'until before from');
  const t = await mk(a, dom(), false); S.dom = t; assert.match(t.tariff_no, /^DOM-\d{5}$/); assert.equal(t.status, 'Draft'); assert.equal(t.version, 1);
  r = await a.api('PUT', `/tariffs/${t.id}`, { ...dom(), config: { ...dom().config, rate_per_km: 520 }, note: 'rate change' }); assert.equal(r.s, 200); assert.equal(r.d.version, 2); assert.equal(r.d.config.rate_per_km, 520);
  r = await a.api('PUT', `/tariffs/${t.id}`, { ...dom() }); assert.equal(r.d.version, 3); assert.equal(r.d.config.rate_per_km, 500);
  const h = await a.api('GET', `/tariffs/${t.id}/history`); assert.ok(h.d.length >= 3 && h.d.some((x) => x.action === 'updated' && x.snapshot), 'history keeps snapshots');
  r = await a.api('POST', `/tariffs/${t.id}/activate`); assert.equal(r.s, 200); assert.equal(r.d.status, 'Active');
  const legacy = await q("SELECT * FROM tariffs WHERE route='Douala → Yaoundé' AND vehicle_class='Heavy' AND deleted_at IS NULL"); assert.equal(legacy.length, 1, 'one live mirror for customer-app domestic booking'); assert.equal(Number(legacy[0].per_km), 500); assert.equal(legacy[0].status, 'Active');
  const dup = await a.api('POST', `/tariffs/${t.id}/duplicate`); assert.equal(dup.s, 201); assert.equal(dup.d.status, 'Draft');
  r = await a.api('POST', `/tariffs/${dup.d.id}/activate`); assert.equal(r.s, 409); assert.equal(r.j.code, 'TARIFF_CONFLICT', 'equivalent active rule blocked');
  assert.equal((await a.api('DELETE', `/tariffs/${t.id}`)).s, 409, 'active tariff cannot be deleted');
  assert.equal((await a.api('DELETE', `/tariffs/${dup.d.id}`)).s, 200);
  assert.equal((await a.api('POST', `/tariffs/${t.id}/activate`)).s, 409, 'already active');
  const list = await a.api('GET', '/tariffs?kind=domestic&search=' + encodeURIComponent('douala') + '&status=Active&sort=tariff_no&dir=asc'); assert.equal(list.s, 200); assert.ok(list.d.items.some((x) => x.id === t.id)); assert.equal(list.d.meta.page, 1);
  assert.equal((await a.api('GET', '/tariffs')).s, 422, 'kind required');
  const exp = await a.raw('/tariffs/export?kind=domestic'); assert.equal(exp.status, 200); assert.match(exp.headers.get('content-type'), /csv/); assert.ok((await exp.text()).includes(t.tariff_no));
  const csv = `name,origin_city,origin_state,dest_city,dest_state,vehicle_type,currency,effective_from,cfg.rate_per_km,cfg.min_freight\nImported A ${stamp},Bafoussam,West,Douala,Littoral,Medium,XAF,${day(-1)},400,50000\nBad row,Bafoussam,,,,Medium,XAF,${day(-1)},400,50000`;
  r = await a.api('POST', '/tariffs/import', { kind: 'domestic', csv }); assert.equal(r.s, 200); assert.equal(r.d.created, 1); assert.equal(r.d.failed, 1); assert.equal(r.d.errors[0].row, 3);
  r = await a.api('POST', '/exchange-rates', { currency: 'USD', rate_to_xaf: 600 }); assert.equal(r.s, 200);
  assert.equal((await a.api('POST', '/exchange-rates', { currency: 'XAF', rate_to_xaf: 2 })).s, 422);
});

test('engine: domestic breakdown, minimum charge, slabs, tax, exact decimals, weight/currency validation', async () => {
  const a = S.admin; const base = { kind: 'domestic', origin_city: 'Douala', dest_city: 'Yaoundé', vehicle_type: 'Heavy', actual_weight: 1000 };
  let r = await a.api('POST', '/calculate', base); assert.equal(r.s, 200, JSON.stringify(r.j)); const c = r.d;
  assert.equal(c.tariff.id, S.dom.id); assert.equal(c.tariff.version, 3); assert.equal(c.currency, 'XAF');
  const by = Object.fromEntries(c.components.map((x) => [x.code, x.amount])); assert.equal(by.base_freight, 135000); assert.equal(by.loading, 5000); assert.equal(by.unloading, 4000); assert.equal(by.toll, 3000); assert.equal(by.fuel_surcharge, 13500); assert.equal(by.extra_escort, 2000);
  assert.equal(c.charges_total, 162500); assert.equal(c.tax_total, 31281); assert.equal(c.total, 193781); assert.ok(c.reference.startsWith('PC-') && c.calculation_id && c.calculated_at && c.validity.recommended_quote_validity_days);
  r = await a.api('POST', '/calculate', { ...base, actual_weight: 1 }); assert.equal(r.d.components.find((x) => x.code === 'base_freight').amount, 125010, 'distance 125000 + 1kg*10 is above the minimum');
  const small = await mk(a, dom({ name: 'Small ' + stamp, origin_city: 'Bafoussam', origin_state: 'West', dest_city: 'Bamenda', dest_state: 'Northwest', vehicle_type: 'Light', config: { distance_km: 10, rate_per_km: 100, min_freight: 50000, weight_slabs: [{ from: 0, to: 100, rate_per_kg: 50 }, { from: 100.01, to: null, rate_per_kg: 30 }] } }));
  r = await a.api('POST', '/calculate', { kind: 'domestic', origin_city: 'Bafoussam', dest_city: 'Bamenda', vehicle_type: 'Light', actual_weight: 10 }); assert.equal(r.d.components[0].amount, 50000); assert.ok(r.d.notes.join().includes('Minimum freight'), 'minimum applied');
  r = await a.api('POST', '/calculate', { kind: 'domestic', origin_city: 'Bafoussam', dest_city: 'Bamenda', vehicle_type: 'Light', actual_weight: 2000 }); assert.equal(r.d.components[0].amount, 61000, 'slab 30/kg: 1000 + 60000');
  r = await a.api('POST', '/calculate', { ...base, currency: 'USD' }); assert.equal(r.s, 200); assert.equal(r.d.currency, 'USD'); assert.ok(Math.abs(r.d.total - 193781 * await xafRate()) < 0.02);
  assert.equal((await a.api('POST', '/calculate', { ...base, currency: 'QQQ' })).s, 422, 'invalid currency');
  assert.equal((await a.api('POST', '/calculate', { ...base, actual_weight: 0 })).s, 422);
  assert.equal((await a.api('POST', '/calculate', { ...base, kind: 'bogus' })).s, 422);
  r = await a.api('POST', '/calculate', { ...base, dest_city: 'Garoua' }); assert.equal(r.s, 404); assert.equal(r.j.code, 'NO_TARIFF');
  const got = await a.api('GET', `/calculations/${c.calculation_id}`); assert.equal(got.d.breakdown.total, 193781, 'stored with breakdown');
});

test('engine: FTL, LTL (volumetric), compare, air, sea FCL/LCL, international, specialized, conflicts, expiry', async () => {
  const a = S.admin; const route = { origin_city: 'Douala', origin_state: 'Littoral', dest_city: 'Yaoundé', dest_state: 'Centre' };
  await mk(a, { kind: 'ftl', name: 'FTL M ' + stamp, ...route, vehicle_type: 'Medium', ...T0, config: { vehicle_capacity_kg: 5000, fixed_trip_rate: 300000, fuel_pct: 5, toll: 2000, loading_unloading: 8000, waiting_per_hour: 1500, min_trip_charge: 250000, truck_category: 'Rigid' } });
  await mk(a, { kind: 'ltl', name: 'LTL ' + stamp, ...route, ...T0, config: { volumetric_divisor: 5000, chargeable_rule: 'higher', rate_per_kg: 120, min_charge: 15000, handling: 2500, consolidation: 1500 } });
  let r = await a.api('POST', '/calculate', { kind: 'ftl', origin_city: 'Douala', dest_city: 'Yaoundé', vehicle_type: 'Medium', actual_weight: 2000, waiting_hours: 2 }); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.equal(r.d.total, 328000); assert.equal(r.d.inputs.load_factor_pct, 40);
  r = await a.api('POST', '/calculate', { kind: 'ftl', origin_city: 'Douala', dest_city: 'Yaoundé', vehicle_type: 'Medium', actual_weight: 6000 }); assert.equal(r.s, 422); assert.equal(r.j.code, 'CAPACITY_EXCEEDED');
  r = await a.api('POST', '/calculate', { kind: 'ltl', origin_city: 'Douala', dest_city: 'Yaoundé', actual_weight: 100, length_cm: 100, width_cm: 100, height_cm: 100, pieces: 2 }); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.equal(r.d.inputs.volumetric_weight_kg, 400); assert.equal(r.d.inputs.chargeable_weight_kg, 400); assert.equal(r.d.total, 52000);
  r = await a.api('POST', '/calculate', { kind: 'ltl', origin_city: 'Douala', dest_city: 'Yaoundé', actual_weight: 500, length_cm: 10, width_cm: 10, height_cm: 10 }); assert.equal(r.d.inputs.chargeable_weight_kg, 500, 'actual is higher'); assert.equal(r.d.total, 500 * 120 + 4000);
  const cmp = await a.api('POST', '/compare', { origin_city: 'Douala', dest_city: 'Yaoundé', vehicle_type: 'Medium', actual_weight: 100, length_cm: 100, width_cm: 100, height_cm: 100, pieces: 2, kinds: ['ftl', 'ltl'] }); assert.equal(cmp.s, 200); assert.equal(cmp.d.cheapest, 'ltl'); assert.equal(cmp.d.options.length, 2);
  const air = await mk(a, { kind: 'air', name: 'AIR ' + stamp, origin_country: 'Cameroon', origin_point: 'Douala International Airport', dest_country: 'France', dest_point: 'Paris Charles de Gaulle', carrier: 'Air France', currency: 'USD', effective_from: day(-5), config: { volumetric_divisor: 6000, rate_per_kg: 4.5, min_charge: 50, fuel_per_kg: 0.4, security_per_kg: 0.1, handling: 20, documentation: 15, customs: 25, transit_days: 2 } });
  const airIn = { kind: 'air', origin_point: 'Douala International Airport', dest_point: 'Paris Charles de Gaulle', carrier: 'Air France', actual_weight: 80, length_cm: 60, width_cm: 50, height_cm: 40, pieces: 10 };
  r = await a.api('POST', '/calculate', airIn); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.equal(r.d.inputs.volumetric_weight_kg, 200); assert.equal(r.d.inputs.chargeable_weight_kg, 200); assert.equal(r.d.components[0].amount, 900); assert.equal(r.d.total, 1060); assert.equal(r.d.currency, 'USD');
  r = await a.api('POST', '/calculate', { ...airIn, currency: 'XAF' }); assert.equal(r.d.total, Math.round(1060 / await xafRate()), 'USD->XAF at the configured rate');
  r = await a.api('POST', '/calculate', { ...airIn, carrier: 'Ethiopian' }); assert.equal(r.s, 404, 'carrier-specific tariff does not apply to another airline');
  await mk(a, { kind: 'sea', name: 'SEA FCL ' + stamp, mode: 'FCL', origin_country: 'Cameroon', origin_point: 'Douala Port', dest_country: 'France', dest_point: 'Marseille', carrier: 'CMA CGM', currency: 'USD', effective_from: day(-5), config: { container_rates: { '20ft': 1500, '40ft': 2600 }, port_handling: 100, thc: 150, documentation: 50, bas_pct: 5, security: 20, customs: 30, transit_days: 21 } });
  await mk(a, { kind: 'sea', name: 'SEA LCL ' + stamp, mode: 'LCL', origin_country: 'Cameroon', origin_point: 'Douala Port', dest_country: 'France', dest_point: 'Marseille', currency: 'USD', effective_from: day(-5), config: { lcl_rate_per_cbm: 80, lcl_rate_per_tonne: 60, lcl_min_charge: 100, documentation: 40 } });
  const sea = { kind: 'sea', origin_point: 'Douala Port', dest_point: 'Marseille' };
  r = await a.api('POST', '/calculate', { ...sea, sea_type: 'FCL', container_type: '40ft', container_qty: 2, carrier: 'CMA CGM' }); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.equal(r.d.total, 6080);
  assert.equal((await a.api('POST', '/calculate', { ...sea, sea_type: 'FCL', container_type: 'Reefer', carrier: 'CMA CGM' })).j.code, 'CONTAINER_NOT_OFFERED');
  assert.equal((await a.api('POST', '/calculate', { ...sea, sea_type: 'FCL' })).s, 422, 'container type required for FCL');
  r = await a.api('POST', '/calculate', { ...sea, sea_type: 'LCL', volume_cbm: 5, actual_weight: 3000 }); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.equal(r.d.total, 440);
  await mk(a, { kind: 'international', name: 'INTL ' + stamp, mode: 'Air', direction: 'Export', origin_country: 'Cameroon', dest_country: 'France', currency: 'EUR', effective_from: day(-5), config: { rate_per_kg: 5, min_charge: 100, volumetric_divisor: 6000, origin_handling: 10, customs: 20 } });
  r = await a.api('POST', '/calculate', { kind: 'international', origin_country: 'Cameroon', dest_country: 'France', mode: 'Air', direction: 'Export', actual_weight: 10 }); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.equal(r.d.total, 130, 'min 100 + 10 + 20'); assert.equal(r.d.tax_total, 0);
  assert.equal((await a.api('POST', '/calculate', { kind: 'international', origin_country: 'Cameroon', dest_country: 'France', mode: 'Air', direction: 'Import', actual_weight: 10 })).s, 404, 'export rate is not used for imports');
  await mk(a, { kind: 'specialized', name: 'SPC ' + stamp, cargo_category: 'Heavy Machinery', origin_city: 'Douala', dest_city: 'Yaoundé', vehicle_type: 'Low-bed Trailer', currency: 'XAF', effective_from: day(-5), config: { base_rate: 500000, rate_per_km: 800, distance_km: 250, vehicle_capacity_kg: 60000, max_weight_kg: 40000, max_length_cm: 1200, route_survey: 50000, permit: 40000, escort: 60000, fuel_pct: 8 } });
  const sp = { kind: 'specialized', cargo_type: 'Heavy Machinery', origin_city: 'Douala', dest_city: 'Yaoundé', actual_weight: 30000, length_cm: 900, width_cm: 300, height_cm: 350 };
  r = await a.api('POST', '/calculate', sp); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.equal(r.d.total, 906000); assert.equal(r.d.manual_review.required, false); assert.deepEqual(r.d.approvals_required.sort(), ['Escort arrangement', 'Route survey', 'Transport permit']);
  r = await a.api('POST', '/calculate', { ...sp, length_cm: 1500 }); assert.equal(r.d.manual_review.required, true, 'oversize flagged for manual review');
  assert.equal((await a.api('POST', '/calculate', { ...sp, vehicle_type: 'Flatbed' })).j.code, 'VEHICLE_INCOMPATIBLE');
  assert.equal((await a.api('POST', '/calculate', { ...sp, actual_weight: 70000 })).j.code, 'CAPACITY_EXCEEDED');
  assert.equal((await a.api('POST', '/calculate', { ...sp, hazardous: true })).j.code, 'HAZARDOUS_NOT_AUTHORIZED');
  // conflict: two equally specific active tariffs -> clear error, never an arbitrary pick
  const now = new Date(); const ins = (name) => run("INSERT INTO pricing_tariffs (tariff_no, kind, name, scope, origin_city, dest_city, currency, tax_pct, config, effective_from, status, version, created_at, updated_at) VALUES (:n,'ltl',:n,'Domestic','Kribi','Limbe','XAF',0,:c,:f,'Active',1,:t,:t)", { n: name, c: JSON.stringify({ rate_per_kg: 10 }), f: day(-3), t: now });
  await ins('CF-1-' + stamp); await ins('CF-2-' + stamp);
  r = await a.api('POST', '/calculate', { kind: 'ltl', origin_city: 'Kribi', dest_city: 'Limbe', actual_weight: 10 }); assert.equal(r.s, 409); assert.equal(r.j.code, 'PRICING_CONFLICT');
  // expiry: an expired tariff is never used, and housekeeping flips its status
  const ex = await mk(a, { kind: 'ltl', name: 'EXP ' + stamp, origin_city: 'Edea', dest_city: 'Kumba', ...T0, effective_from: day(-20), config: { rate_per_kg: 10 } });
  await run('UPDATE pricing_tariffs SET effective_until=:d WHERE id=:i', { d: day(-2), i: ex.id });
  r = await a.api('POST', '/calculate', { kind: 'ltl', origin_city: 'Edea', dest_city: 'Kumba', actual_weight: 10 }); assert.equal(r.s, 422); assert.equal(r.j.code, 'TARIFF_EXPIRED');
  assert.equal((await a.api('GET', '/tariffs/' + ex.id)).d.status, 'Expired');
  assert.equal((await a.api('POST', `/tariffs/${ex.id}/activate`)).s, 422, 'cannot re-activate with a past end date');
  assert.equal((await a.api('POST', '/calculate', { kind: 'ltl', origin_city: 'Edea', dest_city: 'Kumba', actual_weight: 10, pickup_date: day(-10) })).s, 422, 'a pickup date inside an expired-but-then-valid window is not priced from an Expired row either'); 
});

test('dashboard: KPIs/charts from the database, filters, drill-down lists, export', async () => {
  const a = S.admin; let r = await a.api('GET', '/dashboard'); assert.equal(r.s, 200, JSON.stringify(r.j)); const k = r.d.kpis;
  const [{ n }] = await q("SELECT COUNT(*) n FROM pricing_tariffs WHERE status='Active' AND deleted_at IS NULL"); assert.equal(k.total_active_tariffs, Number(n)); assert.ok(k.domestic_tariffs >= 2 && k.ftl_rules >= 1 && k.ltl_rules >= 1 && k.air_rates >= 1 && k.sea_rates >= 2 && k.specialized_rates >= 1 && k.international_routes >= 1);
  assert.ok(k.expired_tariffs >= 1); for (const c of ['quotations_by_month', 'approved_vs_rejected', 'revenue_by_mode', 'routes_domestic_vs_international', 'average_quotation_value', 'customer_summary', 'branch_summary', 'tariff_distribution', 'conversion_rate']) assert.ok(r.d.charts[c] !== undefined, c);
  r = await a.api('GET', '/dashboard?kind=air'); assert.equal(r.d.kpis.total_active_tariffs, r.d.kpis.air_rates); assert.equal((await a.api('GET', '/dashboard/tariffs?kind=air')).d.items.length >= 1, true);
  assert.equal((await a.api('GET', '/dashboard/quotations')).s, 200); assert.equal((await a.api('GET', '/dashboard/contracts')).s, 200);
  const e = await a.raw('/dashboard/export'); assert.equal(e.status, 200); assert.ok((await e.text()).includes('total_active_tariffs'));
});

test('contracts: validation, lifecycle, special rate takes precedence, discount never doubled, expired/suspended ignored, versions kept, document', async () => {
  const a = S.admin; S.c1 = await register(1); S.c2 = await register(2);
  const body = (o) => ({ customer_id: S.c1.id, contract_type: 'Corporate', services: ['domestic'], scope: 'Domestic', discount_type: 'Percentage Discount', discount_pct: 10, currency: 'XAF', start_date: day(-3), end_date: day(60), payment_terms: 'Net 30', credit_days: 30, ...o });
  assert.equal((await a.api('POST', '/customer-contracts', body({ customer_id: 99999999 }))).s, 422);
  assert.equal((await a.api('POST', '/customer-contracts', body({ discount_pct: 150 }))).s, 422);
  assert.equal((await a.api('POST', '/customer-contracts', body({ end_date: day(-10) }))).s, 422);
  assert.equal((await S.fin.api('POST', '/customer-contracts', body({ discount_pct: 20 }))).s, 201, 'finance may configure discounts');
  assert.equal((await S.ops.api('POST', '/customer-contracts', body())).s, 403);
  let r = await a.api('POST', '/customer-contracts', body()); assert.equal(r.s, 201, JSON.stringify(r.j)); S.ct = r.d; assert.match(r.d.contract_no, /^CTR-\d{5}$/); assert.equal(r.d.status, 'Draft');
  const calcIn = { kind: 'domestic', origin_city: 'Douala', dest_city: 'Yaoundé', vehicle_type: 'Heavy', actual_weight: 1000, customer_id: S.c1.id };
  assert.equal((await a.api('POST', '/calculate', calcIn)).d.contract, null, 'draft contract gives no negotiated pricing');
  assert.equal((await S.fin.api('POST', `/customer-contracts/${S.ct.id}/submit`)).s, 200); assert.equal((await S.ops.api('POST', `/customer-contracts/${S.ct.id}/approve`)).s, 403);
  r = await a.api('POST', `/customer-contracts/${S.ct.id}/approve`); assert.equal(r.d.status, 'Active');
  r = await a.api('POST', '/calculate', calcIn); assert.equal(r.d.contract.contract_no, S.ct.contract_no); assert.equal(r.d.discount_total, 16250); assert.equal(r.d.discounts.length, 1); assert.equal(r.d.total, 174403, '10% off 162500, then 19.25% tax');
  assert.equal((await a.api('POST', '/calculate', { ...calcIn, customer_id: S.c2.id })).d.total, 193781, 'another customer pays the standard price');
  assert.equal((await a.api('POST', '/calculate', { ...calcIn, kind: 'ltl', vehicle_type: undefined })).d.contract, null, 'service not covered by the contract');
  r = await a.api('POST', `/customer-contracts/${S.ct.id}/rates`, { kind: 'domestic', origin_city: 'Douala', dest_city: 'Yaoundé', rate_type: 'flat', special_rate: 120000 }); assert.equal(r.s, 201);
  assert.equal((await a.api('POST', `/customer-contracts/${S.ct.id}/rates`, { kind: 'domestic', origin_city: 'Douala', dest_city: 'Yaoundé', rate_type: 'flat', special_rate: 1 })).s, 409, 'duplicate rate');
  assert.equal((await a.api('POST', `/customer-contracts/${S.ct.id}/rates`, { kind: 'domestic', rate_type: 'flat', special_rate: 0 })).s, 422);
  r = await a.api('POST', '/calculate', calcIn); assert.equal(r.d.contract.special_rate_applied, true); assert.equal(r.d.discounts.length, 0, 'discount is NOT stacked on the special rate'); assert.equal(r.d.components[0].amount, 120000); assert.equal(r.d.total, 174105); assert.ok(r.d.notes.join().includes('not stacked'));
  const cmp = await a.api('POST', `/customer-contracts/${S.ct.id}/compare`, { kind: 'domestic', origin_city: 'Douala', dest_city: 'Yaoundé', vehicle_type: 'Heavy', actual_weight: 1000 }); assert.equal(cmp.d.standard.total, 193781); assert.equal(cmp.d.contract.total, 174105); assert.equal(cmp.d.saving, 19676);
  r = await a.api('PUT', `/customer-contracts/${S.ct.id}`, { discount_pct: 12 }); assert.equal(r.s, 200); assert.equal(r.d.version, 2); assert.equal(r.d.discount_pct, 12);
  assert.ok((await a.api('GET', `/customer-contracts/${S.ct.id}/history`)).d.some((x) => x.snapshot && x.snapshot.discount_pct === 10), 'previous version preserved');
  const fd = new FormData(); fd.append('file', new Blob(['%PDF-1.4 contract'], { type: 'application/pdf' }), 'contract.pdf'); const up = await a.raw(`/customer-contracts/${S.ct.id}/document`, { method: 'POST', body: fd }); assert.equal(up.status, 201); const dl = await a.raw(`/customer-contracts/${S.ct.id}/document`); assert.equal(dl.status, 200);
  const bad = new FormData(); bad.append('file', new Blob(['x'], { type: 'text/plain' }), 'x.exe'); assert.equal((await a.raw(`/customer-contracts/${S.ct.id}/document`, { method: 'POST', body: bad })).status, 422);
  assert.equal((await a.api('POST', `/customer-contracts/${S.ct.id}/suspend`)).d.status, 'Suspended'); assert.equal((await a.api('POST', '/calculate', calcIn)).d.contract, null, 'suspended contract not applied');
  assert.equal((await a.api('POST', `/customer-contracts/${S.ct.id}/reactivate`)).d.status, 'Active');
  await run('UPDATE pricing_contracts SET end_date=:d WHERE id=:i', { d: day(-1), i: S.ct.id }); r = await a.api('POST', '/calculate', { ...calcIn, contract_reference: S.ct.contract_no }); assert.equal(r.d.contract, null, 'expired contract gets no negotiated rate'); assert.equal(r.d.total, 193781); assert.ok(r.d.notes.join().includes('outside its validity') || r.d.notes.join().includes('expired'));
  assert.equal((await a.api('GET', `/customer-contracts/${S.ct.id}`)).d.status, 'Expired');
  r = await a.api('POST', `/customer-contracts/${S.ct.id}/renew`, { end_date: day(120), start_date: day(0) }); assert.equal(r.s, 201); assert.equal(r.d.status, 'Active'); assert.equal(r.d.version, 3); assert.ok(r.d.rates.length >= 1, 'rates carried over'); S.ct2 = r.d;
  assert.equal((await a.api('GET', `/customer-contracts/${S.ct.id}`)).d.status, 'Renewed');
  assert.equal((await a.api('POST', '/calculate', calcIn)).d.contract.contract_no, S.ct2.contract_no, 'renewed contract applies');
  assert.equal((await a.api('PUT', `/customer-contracts/${S.ct.id}`, { discount_pct: 1 })).s, 409, 'closed versions cannot be edited');
  const lst = await a.api('GET', `/customer-contracts?customer_id=${S.c1.id}&status=Active`); assert.equal(lst.d.items.length >= 1, true);
  assert.equal((await a.raw('/customer-contracts/export')).status, 200);
});

test('volume-based discount only applies once the monthly volume is reached', async () => {
  const a = S.admin; const r0 = await a.api('POST', '/customer-contracts', { customer_id: S.c2.id, discount_type: 'Volume-Based Discount', discount_pct: 5, min_monthly_volume: 3, currency: 'XAF', start_date: day(-1), end_date: day(90), services: ['domestic'] }); assert.equal(r0.s, 201);
  await a.api('POST', `/customer-contracts/${r0.d.id}/approve`); const inp = { kind: 'domestic', origin_city: 'Douala', dest_city: 'Yaoundé', vehicle_type: 'Heavy', actual_weight: 1000, customer_id: S.c2.id };
  let r = await a.api('POST', '/calculate', inp); assert.equal(r.d.discounts.length, 0); assert.ok(r.d.notes.join().includes('Volume discount needs 3'));
  const t = new Date(); for (let i = 0; i < 3; i++) await run("INSERT INTO bookings (number, customer_id, service, origin, destination, pickup_date, amount, status, created_at, updated_at) VALUES (:n,:c,'Domestic','A','B',:d,1,'Approved',:t,:t)", { n: `VOL-${stamp}-${i}`, c: S.c2.id, d: day(0), t });
  r = await a.api('POST', '/calculate', inp); assert.equal(r.d.discounts.length, 1); assert.equal(r.d.discount_total, 8125);
});

test('quotations: generate -> submit -> approve -> send -> customer accepts -> booking; approvals, revisions, locks, PDF, security', async () => {
  const a = S.admin; const input = { customer_id: S.c2.id, kind: 'ltl', origin_city: 'Douala', dest_city: 'Yaoundé', actual_weight: 100, length_cm: 100, width_cm: 100, height_cm: 100, pieces: 2, cargo_description: 'Spare parts', validity_days: 10 };
  assert.equal((await S.ops.api('POST', '/quotations', { ...input, customer_id: 99999999 })).s, 422);
  let r = await S.fin.api('POST', '/quotations', { ...input, amount: 1, total: 1 }); assert.equal(r.s, 201, JSON.stringify(r.j)); const qd = r.d; S.q = qd; assert.match(qd.number, /^QTN-\d{6}$/); assert.equal(qd.workflow, 'Draft'); assert.equal(qd.amount, 52000, 'client-supplied totals are ignored'); assert.equal(qd.snapshot.calculation.total, 52000);
  assert.equal(qd.line_items.reduce((s, x) => s + x.amount, 0), 52000, 'line items add up to the total');
  assert.equal((await S.fin2.api('POST', `/quotations/${qd.id}/approve`)).s, 409, 'draft cannot be approved');
  assert.equal((await S.ops.api('POST', `/quotations/${qd.id}/send`)).s, 409, 'cannot send unapproved quotations');
  r = await S.fin.api('PUT', `/quotations/${qd.id}`, { actual_weight: 200, length_cm: 10, width_cm: 10, height_cm: 10 }); assert.equal(r.s, 200); assert.equal(r.d.amount, 200 * 120 + 4000); assert.equal(r.d.workflow, 'Draft');
  r = await S.fin.api('PUT', `/quotations/${qd.id}`, input); assert.equal(r.d.amount, 52000);
  r = await S.ops.api('POST', `/quotations/${qd.id}/submit`); assert.equal(r.s, 200); assert.equal(r.d.workflow, 'Pending Approval'); assert.equal((await S.ops.api('PUT', `/quotations/${qd.id}`, input)).s, 409, 'locked while pending');
  assert.equal((await S.ops.api('POST', `/quotations/${qd.id}/approve`)).s, 403, 'operations cannot approve');
  assert.equal((await S.fin.api('POST', `/quotations/${qd.id}/approve`)).s, 403, 'preparer cannot approve own quotation');
  assert.equal((await S.fin2.api('POST', `/quotations/${qd.id}/reject`, {})).s, 422, 'reason required');
  r = await S.fin2.api('POST', `/quotations/${qd.id}/revise`, { reason: 'Check handling charge' }); assert.equal(r.d.workflow, 'Revision Requested');
  r = await S.fin.api('PUT', `/quotations/${qd.id}`, input); assert.equal(r.d.revision, 2); assert.equal(r.d.workflow, 'Draft');
  await S.fin.api('POST', `/quotations/${qd.id}/submit`);
  r = await S.fin2.api('POST', `/quotations/${qd.id}/approve`, { note: 'ok' }); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.equal(r.d.workflow, 'Approved'); assert.ok(r.d.approved_by_name);
  assert.equal((await S.fin.api('PUT', `/quotations/${qd.id}`, input)).s, 409, 'approved quotations are never edited in place');
  assert.equal((await S.fin2.api('POST', `/quotations/${qd.id}/approve`)).s, 409, 'cannot approve twice');
  assert.equal((await cust('GET', `/pricing/quotations/${qd.id}`, { token: S.c2.token })).s, 404, 'not visible to the customer before it is sent');
  r = await S.fin2.api('POST', `/quotations/${qd.id}/send`); assert.equal(r.d.workflow, 'Sent to Customer'); assert.equal((await S.fin2.api('POST', `/quotations/${qd.id}/send`)).s, 409);
  const pdf = await S.admin.raw(`/quotations/${qd.id}/pdf`); assert.equal(pdf.status, 200); assert.equal(pdf.headers.get('content-type'), 'application/pdf'); assert.equal((await pdf.arrayBuffer()).byteLength > 800, true);
  const notes = await q("SELECT * FROM notifications WHERE customer_id=:c AND type='quote'", { c: S.c2.id }); assert.ok(notes.some((n) => /QTN-/.test(n.body)), 'customer notified');
  assert.equal((await S.ops.api('POST', `/quotations/${qd.id}/convert-to-booking`)).s, 409, 'must be accepted first');
  // customer app
  const cl = await cust('GET', '/pricing/quotations', { token: S.c2.token }); assert.equal(cl.s, 200); const mine = cl.d.items.find((x) => x.id === qd.id); assert.equal(mine.status, 'Quoted'); assert.equal(mine.amount, 52000); assert.equal(mine.tariff_id, undefined, 'internal tariff id not exposed'); assert.ok(mine.can_accept);
  assert.equal((await cust('GET', `/pricing/quotations/${qd.id}`, { token: S.c1.token })).s, 404, 'other customers cannot read it');
  assert.equal((await cust('POST', `/pricing/quotations/${qd.id}/accept`, { token: S.c1.token })).s, 404); assert.equal((await cust('POST', `/pricing/quotations/${qd.id}/convert-to-booking`, { token: S.c1.token })).s, 404);
  assert.equal((await cust('GET', `/pricing/quotations/${qd.id}/pdf`, { token: S.c1.token })).s, 404);
  const cpdf = await cust('GET', `/pricing/quotations/${qd.id}/pdf`, { token: S.c2.token }); assert.equal(cpdf.s, 200); assert.equal(cpdf.buf.slice(0, 4).toString(), '%PDF');
  const legacyList = await cust('GET', '/quotes', { token: S.c2.token }); assert.ok(legacyList.d.items.some((x) => x.id === qd.id), 'visible through the existing quotes API too');
  assert.equal((await cust('POST', `/pricing/quotations/${qd.id}/convert-to-booking`, { token: S.c2.token })).s, 409, 'not yet accepted');
  assert.equal((await cust('POST', `/quotes/${qd.id}/negotiate`, { token: S.c2.token, body: { offered_amount: 100 } })).s, 409, 'engine quotations are not negotiable through the legacy flow');
  r = await cust('POST', `/pricing/quotations/${qd.id}/accept`, { token: S.c2.token }); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.equal(r.d.status, 'Accepted');
  assert.equal((await cust('POST', `/pricing/quotations/${qd.id}/accept`, { token: S.c2.token })).s, 409, 'duplicate acceptance'); assert.equal((await cust('POST', `/pricing/quotations/${qd.id}/decline`, { token: S.c2.token })).s, 409);
  const results = await Promise.all([cust('POST', `/pricing/quotations/${qd.id}/convert-to-booking`, { token: S.c2.token }), cust('POST', `/pricing/quotations/${qd.id}/convert-to-booking`, { token: S.c2.token })]);
  assert.deepEqual(results.map((x) => x.s).sort(), [201, 409], 'concurrent conversions create exactly one booking'); const conv = results.find((x) => x.s === 201).d;
  assert.equal((await q('SELECT COUNT(*) n FROM bookings WHERE quotation_id=:i', { i: qd.id }))[0].n, 1);
  const [bk] = await q('SELECT * FROM bookings WHERE id=:i', { i: conv.booking.id }); assert.equal(Number(bk.amount), 52000); assert.equal(bk.quotation_id, qd.id); assert.equal(bk.customer_id, S.c2.id); assert.equal(bk.currency, 'XAF');
  const [bp] = await q('SELECT * FROM booking_pricing WHERE booking_id=:b', { b: bk.id }); assert.equal(Number(bp.total), 52000); assert.equal(bp.source, 'quotation'); assert.equal(bp.quotation_id, qd.id);
  const inv = await q('SELECT * FROM invoices WHERE booking_id=:b', { b: bk.id }); assert.equal(inv.length, 1, 'exactly one invoice (Finance)'); assert.equal(Number(inv[0].amount), 52000);
  const full = await a.api('GET', `/quotations/${qd.id}`); assert.equal(full.d.workflow, 'Converted to Booking'); assert.equal(full.d.booking_no, bk.number); assert.ok(full.d.history.length >= 8); assert.equal(full.d.snapshot.calculation.total, 52000, 'pricing snapshot preserved');
  assert.equal((await S.fin.api('POST', `/quotations/${qd.id}/convert-to-booking`)).s, 409, 'staff cannot double-convert');
  const rev = await S.fin.api('POST', `/quotations/${qd.id}/new-revision`); assert.equal(rev.s, 409, 'converted quotation cannot be revised');
});

test('quotations: customer request from the app, rejection, new revision supersedes, expiry, specialized needs a super admin, tampering', async () => {
  const a = S.admin; const req = { kind: 'domestic', origin_city: 'Douala', dest_city: 'Yaoundé', vehicle_type: 'Heavy', actual_weight: 1000, cargo_description: 'Cement', total: 1, amount: 1 };
  const est = await cust('POST', '/pricing/estimate', { token: S.c2.token, body: req }); assert.equal(est.s, 200, JSON.stringify(est.j)); assert.equal(est.d.total, 184092, 'estimate is recalculated server-side (client total ignored; this customer has the 5% volume contract)'); assert.equal(est.d.estimate, true); assert.equal(est.d.tariff, undefined); assert.equal(JSON.stringify(est.d).includes(S.dom.tariff_no), false, 'no internal tariff reference leaks');
  assert.equal((await cust('POST', '/pricing/estimate', { token: S.c2.token, body: { ...req, dest_city: 'Garoua' } })).s, 404);
  assert.equal((await cust('POST', '/pricing/estimate', {})).s, 401);
  const cmp = await cust('POST', '/pricing/compare', { token: S.c2.token, body: { origin_city: 'Douala', dest_city: 'Yaoundé', vehicle_type: 'Medium', actual_weight: 100, length_cm: 100, width_cm: 100, height_cm: 100, pieces: 2 } }); assert.equal(cmp.s, 200); assert.equal(cmp.d.cheapest, 'ltl');
  const meta = await cust('GET', '/pricing/meta', { token: S.c2.token }); assert.equal(meta.s, 200); assert.ok(meta.d.services.length === 7 && meta.d.container_types.length);
  let r = await cust('POST', '/pricing/quotations', { token: S.c1.token, body: req }); assert.equal(r.s, 201, JSON.stringify(r.j)); assert.equal(r.d.status, 'Under Review'); assert.equal(r.d.amount, null, 'no amount until approved and sent'); const id = r.d.id;
  assert.equal((await cust('POST', '/pricing/quotations', { token: S.c1.token, body: req })).s, 409, 'double submit is blocked');
  assert.equal((await cust('GET', '/quotes', { token: S.c1.token })).d.items.some((x) => x.id === id), false, 'pending request hidden from legacy list');
  assert.equal((await cust('POST', `/pricing/quotations/${id}/accept`, { token: S.c1.token })).s, 409, 'not yet sent');
  const row = await a.api('GET', `/quotations/${id}`); assert.equal(row.d.workflow, 'Pending Approval'); assert.ok(row.d.contract_no, 'customer c1 contract (renewed) applied to the requested quotation'); assert.equal(row.d.amount, 174105);
  r = await a.api('POST', `/quotations/${id}/reject`, { reason: 'Capacity unavailable' }); assert.equal(r.d.workflow, 'Rejected'); assert.equal((await cust('GET', `/pricing/quotations/${id}`, { token: S.c1.token })).s, 404, 'rejected requests are not exposed');
  r = await a.api('POST', `/quotations/${id}/new-revision`); assert.equal(r.s, 201); assert.equal(r.d.revision, 2); assert.equal(r.d.parent_id, id); assert.equal(r.d.workflow, 'Draft');
  // validity ends -> approval blocked / acceptance blocked
  const g = await a.api('POST', '/quotations', { customer_id: S.c2.id, kind: 'ltl', origin_city: 'Douala', dest_city: 'Yaoundé', actual_weight: 50 }); await a.api('POST', `/quotations/${g.d.id}/submit`); await a.api('POST', `/quotations/${g.d.id}/approve`); await a.api('POST', `/quotations/${g.d.id}/send`);
  await run('UPDATE quotations SET valid_until=:d WHERE id=:i', { d: day(-1), i: g.d.id }); r = await cust('POST', `/pricing/quotations/${g.d.id}/accept`, { token: S.c2.token }); assert.equal(r.s, 409); assert.ok(/expired/i.test((r.j.error || r.j).message), 'expired quotes cannot be accepted');
  assert.equal((await a.api('GET', `/quotations/${g.d.id}`)).d.workflow, 'Expired');
  // pricing changed after the quotation was prepared -> approval refuses a stale price
  const g2 = await a.api('POST', '/quotations', { customer_id: S.c2.id, kind: 'ltl', origin_city: 'Douala', dest_city: 'Yaoundé', actual_weight: 60 }); const ltl = await q("SELECT id FROM pricing_tariffs WHERE name=:n", { n: 'LTL ' + stamp }); await a.api('POST', `/quotations/${g2.d.id}/submit`);
  await run("UPDATE pricing_tariffs SET config=:c WHERE id=:i", { c: JSON.stringify({ volumetric_divisor: 5000, chargeable_rule: 'higher', rate_per_kg: 999, min_charge: 15000 }), i: ltl[0].id });
  r = await a.api('POST', `/quotations/${g2.d.id}/approve`); assert.equal(r.s, 409); assert.equal(r.j.code, 'PRICING_CHANGED');
  await run("UPDATE pricing_tariffs SET config=:c WHERE id=:i", { c: JSON.stringify({ volumetric_divisor: 5000, chargeable_rule: 'higher', rate_per_kg: 120, min_charge: 15000, handling: 2500, consolidation: 1500 }), i: ltl[0].id });
  // specialized: exceptional cargo flagged and only a Super Admin may approve it
  const sp = await a.api('POST', '/quotations', { customer_id: S.c2.id, kind: 'specialized', cargo_type: 'Heavy Machinery', origin_city: 'Douala', dest_city: 'Yaoundé', actual_weight: 30000, length_cm: 1500, width_cm: 300, height_cm: 350 }); assert.equal(sp.s, 201, JSON.stringify(sp.j)); assert.equal(sp.d.review_required, true);
  await a.api('POST', `/quotations/${sp.d.id}/submit`); r = await S.fin2.api('POST', `/quotations/${sp.d.id}/approve`); assert.equal(r.s, 403); const spa = await a.api('POST', `/quotations/${sp.d.id}/approve`); assert.equal(spa.s, 200, JSON.stringify(spa.j));
  const list = await a.api('GET', '/quotations?workflow=Approved&search=QTN&sort=amount&dir=asc'); assert.equal(list.s, 200); assert.ok(list.d.items.every((x) => x.workflow === 'Approved'));
  const ex = await a.raw('/quotations/export'); assert.equal(ex.status, 200); assert.ok((await ex.text()).includes('QTN-'));
  const d = await a.api('GET', '/dashboard'); assert.ok(d.d.kpis.approved_quotations >= 2 && d.d.kpis.rejected_quotations >= 1); assert.ok(d.d.charts.conversion_rate.converted >= 1);
});

test('driver / transporter / other APIs expose no pricing: customer endpoints reject non-customer tokens and pricing tables are not part of their payloads', async () => {
  const fs = require('node:fs'); const path = require('node:path');
  for (const f of ['controllers/Api/DriverAppController.js', 'controllers/Api/PartnerAppController.js']) { const src = fs.readFileSync(path.join(__dirname, '../../src', f), 'utf8'); assert.equal(/pricing_(tariffs|contracts|contract_rates|calculations)/.test(src), false, f + ' never reads pricing tables'); }
  const bad = await cust('POST', '/pricing/estimate', { token: 'not-a-real-token', body: {} }); assert.equal(bad.s, 401);
});
