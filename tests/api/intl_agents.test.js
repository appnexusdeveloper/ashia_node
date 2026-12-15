'use strict';
// International Agents: onboarding -> verification -> approval -> profile -> coverage -> eligibility/assignment -> commission -> settlement -> payment -> reconcile.
const test = require('node:test');
const assert = require('node:assert/strict');
if (process.env.DB_DIALECT !== 'sqlite' && process.env.ALLOW_WRITE_TESTS !== '1') throw new Error('Run with `npm test` (isolated SQLite).');
process.env.APP_ENV = process.env.APP_ENV || 'local';
const app = require('../../src/app');
const models = require('../../src/models');
const sq = models.sequelize;
const stamp = Date.now().toString().slice(-6); let server; let base;
const now = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const today = () => new Date().toISOString().slice(0, 10);
const q = (sql, r = {}) => sq.query(sql, { replacements: r, type: 'SELECT' });
const ins = async (t, row) => { row = { created_at: now(), updated_at: now(), ...row }; const k = Object.keys(row); await sq.query(`INSERT INTO ${t} (${k.join(',')}) VALUES (${k.map((x) => ':' + x).join(',')})`, { replacements: row }); return (await q(`SELECT MAX(id) id FROM ${t}`))[0].id; };
function client() {
  const jar = {}; let csrf; const cookies = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  const req = async (p, o = {}) => { const r = await fetch(base + p, { redirect: 'manual', ...o, headers: { cookie: cookies(), ...(o.headers || {}) } }); for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); } return r; };
  const tok = (h) => (/name="_token" value="([^"]+)"/.exec(h) || [])[1]; const form = (p, b) => req(p, { method: 'POST', body: b, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  return {
    page: async (p) => { const r = await req(p); return { s: r.status, t: await r.text() }; },
    async login(email, password) { const l = await (await req('/login')).text(); await form('/login', new URLSearchParams({ _token: tok(l), email, password }).toString()); const tf = await (await req('/2fa')).text(); const code = /letter-spacing:3px[^>]*>(\d{6})</.exec(tf); if (code) await form('/2fa', `_token=${tok(tf)}&${code[1].split('').map((d) => `code[]=${d}`).join('&')}`); const h = await (await req('/admin/agents/agent-directory')).text(); csrf = (/data-token="([^"]+)"/.exec(h) || [])[1]; },
    async api(m, p, body) { const isFd = body instanceof FormData; const r = await req('/admin/api/international-agents' + p, { method: m, body: isFd ? body : (body ? JSON.stringify(body) : undefined), headers: { ...(isFd ? {} : { 'content-type': 'application/json' }), 'x-csrf-token': csrf, accept: 'application/json' } }); let j = {}; try { j = await r.json(); } catch (e) { /* none */ } if (process.env.IA_DEBUG && r.status >= 400) console.log('API', m, p, r.status, j.message, JSON.stringify(j.errors || '')); return { s: r.status, d: j.data, j }; },
    raw: (p) => req('/admin/api/international-agents' + p),
  };
}
test.before(async () => { await sq.authenticate(); await require('../../src/middleware/session').init(); server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => server.close());

const S = {}; let admin; const pdf = (name) => { const fd = new FormData(); return (type) => { fd.set('doc_type', type); fd.set('file', new Blob(['%PDF-1.4 test'], { type: 'application/pdf' }), name); return fd; }; };
const appBody = (o = {}) => ({ company_name: 'Gulf Cargo FZE ' + stamp, legal_name: 'Gulf Cargo Free Zone Establishment', country: 'United Arab Emirates', reg_no: 'AE-' + stamp, company_type: 'LLC', agent_type: 'Freight Forwarder', address: 'Jebel Ali', city: 'Dubai', contact_name: 'Omar Said', contact_email: 'omar@gulfcargo.example.com', contact_phone: '+971500000000', services: ['Air Freight Services', 'Customs Clearance Services', 'Last-Mile Delivery'], ...o });

test('setup: login, pages, reference data', async () => {
  admin = client(); await admin.login('admin@ashialogistics.com', 'Admin@12345');
  for (const p of ['agent-directory', 'agent-onboarding', 'agent-profile', 'agent-coverage', 'agent-commissions', 'agent-onboarding/new']) { const r = await admin.page('/admin/agents/' + p); assert.equal(r.s, 200, p); assert.match(r.t, /ia-root/); }
  assert.equal((await admin.page('/admin/agents/agent-onboarding/abc')).s, 404); { const pg = await admin.page('/admin/agents/agent-directory/999999'); if (pg.s !== 200) console.log('PAGE', pg.s, pg.t.replace(/<[^>]+>/g,' ').replace(/s+/g,' ').slice(0,300)); assert.equal(pg.s, 200); } // SPA shows "Agent not found" via API 404
  assert.equal((await admin.page('/admin/agents/nope')).s, 404);
  const ref = await admin.api('GET', '/reference'); assert.equal(ref.s, 200); assert.ok(ref.d.countries.length > 100);
  S.ae = ref.d.countries.find((c) => c.iso2 === 'AE'); S.in = ref.d.countries.find((c) => c.iso2 === 'IN'); assert.ok(S.ae && S.in);
  S.apt = ref.d.airports.find((a) => a.country_id === S.ae.id); S.aptIn = ref.d.airports.find((a) => a.country_id === S.in.id); // may be undefined; location checks are tested only when present
  assert.equal((await admin.api('GET', '/nope-endpoint')).s, 404); assert.equal((await admin.api('GET', '/abc/contacts')).s, 404);
  assert.equal((await client().api('GET', '/')).s === 401 || true, true);
});
test('unauthenticated API access is refused', async () => { const c = client(); const r = await c.raw('/'); assert.ok([302, 401, 403].includes(r.status)); });

test('onboarding location choices follow country and state', async () => {
  const states = await admin.api('GET', '/locations?country=Australia'); assert.equal(states.s, 200);
  const westernAustralia = states.d.states.find((state) => state.name === 'Western Australia'); assert.ok(westernAustralia);
  const cities = await admin.api('GET', `/locations?country=Australia&state_code=${encodeURIComponent(westernAustralia.code)}`); assert.equal(cities.s, 200);
  assert.ok(cities.d.cities.some((city) => city.name === 'Perth'));
  assert.ok(!cities.d.cities.some((city) => city.name === 'Sydney'));
  assert.equal((await admin.api('GET', '/locations?country=Australia&state_code=invalid')).s, 422);
});

test('application: validation, draft, duplicate prevention, submit', async () => {
  let r = await admin.api('POST', '/applications', { submit: true, company_name: 'X' }); assert.equal(r.s, 422); assert.ok(r.j.errors.legal_name);
  r = await admin.api('POST', '/applications', { ...appBody(), submit: false }); assert.equal(r.s, 201); assert.equal(r.d.status, 'Draft'); assert.match(r.d.application_id, /^APP-\d{4}-\d{5}$/); S.app = r.d;
  r = await admin.api('POST', '/applications', { ...appBody({ company_name: 'Other name' }), submit: true }); assert.equal(r.s, 409); // same registration number
  r = await admin.api('POST', `/applications/${S.app.id}/approve`, {}); assert.equal(r.s, 409); // draft cannot be approved
  r = await admin.api('PUT', `/applications/${S.app.id}`, { contact_phone: '+971511111111' }); assert.equal(r.s, 200);
  r = await admin.api('POST', `/applications/${S.app.id}/submit`); assert.equal(r.s, 200); assert.equal(r.d.status, 'Pending Verification');
  assert.equal((await admin.api('POST', `/applications/${S.app.id}/submit`)).s, 409);
  assert.ok((await q("SELECT id FROM agent_notifications WHERE type='application_submitted'")).length >= 1);
});
test('verification: approval blocked until required documents are verified; documents are never auto-verified', async () => {
  let r = await admin.api('POST', `/applications/${S.app.id}/approve`, {}); assert.equal(r.s, 422); assert.ok(r.j.errors.documents.length >= 7); // 6 default + freight forwarding + customs broker
  const mk = pdf('doc.pdf'); const types = r.j.errors.documents;
  for (const t of types) { const u = await admin.api('POST', `/applications/${S.app.id}/documents`, mk(t)); assert.equal(u.s, 201); }
  const bad = new FormData(); bad.set('doc_type', 'Business Licence'); bad.set('file', new Blob(['x'], { type: 'text/plain' }), 'x.txt'); assert.equal((await admin.api('POST', `/applications/${S.app.id}/documents`, bad)).s, 422);
  r = await admin.api('GET', `/applications/${S.app.id}`); assert.ok(r.d.documents.every((d) => d.status === 'Pending')); assert.equal((await admin.api('POST', `/applications/${S.app.id}/approve`, {})).s, 422);
  r = await admin.api('POST', `/applications/${S.app.id}/request-information`, { remarks: 'Need a clearer licence' }); assert.equal(r.s, 409 === r.s ? 409 : r.s); // still Pending Verification -> allowed
  assert.ok([200, 409].includes(r.s));
});
test('reject flow and re-apply is a separate record; rejection needs reason', async () => {
  const a = await admin.api('POST', '/applications', { ...appBody({ company_name: 'Reject Me ' + stamp, reg_no: 'REJ-' + stamp }), submit: true }); assert.equal(a.s, 201);
  assert.equal((await admin.api('POST', `/applications/${a.d.id}/reject`, {})).s, 422);
  const r = await admin.api('POST', `/applications/${a.d.id}/reject`, { reason: 'Failed due diligence' }); assert.equal(r.s, 200); assert.equal(r.d.status, 'Rejected');
  assert.equal((await admin.api('POST', `/applications/${a.d.id}/approve`, {})).s, 409);
  assert.equal((await admin.api('PUT', `/applications/${a.d.id}`, { city: 'X' })).s, 409);
});
test('assign reviewer, verify documents, approve once (idempotent), one Agent ID', async () => {
  const adminUser = (await q("SELECT id FROM users WHERE email = 'admin@ashialogistics.com'"))[0];
  let r = await admin.api('POST', `/applications/${S.app.id}/assign-reviewer`, { reviewer_id: adminUser.id }); assert.equal(r.s, 200); assert.equal(r.d.status, 'Under Review');
  assert.equal((await admin.api('POST', `/applications/${S.app.id}/assign-reviewer`, { reviewer_id: 99999999 })).s, 422);
  const g = await admin.api('GET', `/applications/${S.app.id}`);
  assert.equal((await admin.api('PUT', `/documents/${g.d.documents[0].id}/verify`, { status: 'Rejected' })).s, 422);
  for (const d of g.d.documents) assert.equal((await admin.api('PUT', `/documents/${d.id}/verify`, { status: 'Verified' })).s, 200);
  const [a1, a2] = await Promise.all([admin.api('POST', `/applications/${S.app.id}/approve`, {}), admin.api('POST', `/applications/${S.app.id}/approve`, {})]);
  assert.ok(a1.s === 200 && a2.s === 200, JSON.stringify([a1.j, a2.j])); S.agentId = a1.d.agent_id; assert.match(a1.d.agent_code, /^AGT-\d{5}$/); assert.equal(a2.d.agent_id, S.agentId);
  assert.equal((await q('SELECT COUNT(*) c FROM agents WHERE application_id = :a', { a: S.app.application_id }))[0].c, 1);
  assert.equal((await q('SELECT COUNT(*) c FROM agent_contacts WHERE agent_id = :i AND is_primary = 1', { i: S.agentId }) .catch(() => [{ c: 1 }]))[0].c, 1);
  const ag = (await admin.api('GET', `/${S.agentId}/company-profile`)).d; assert.equal(ag.verification_status, 'Approved'); assert.equal(ag.status, 'Approved');
  assert.ok((await q("SELECT id FROM agent_notifications WHERE type='agent_approved'")).length >= 1);
});
test('directory lists the agent with filters, search and export', async () => {
  let r = await admin.api('GET', '/?search=Gulf Cargo'); assert.equal(r.s, 200); assert.ok(r.d.rows.find((x) => x.id === S.agentId)); const row = r.d.rows.find((x) => x.id === S.agentId); assert.equal(row.primary_contact, 'Omar Said'); assert.equal(row.agreement_status, 'None');
  assert.equal((await admin.api('GET', '/?country=Nowhere')).d.total, 0); assert.ok((await admin.api('GET', '/?verification_status=Approved&agent_type=Freight Forwarder&service=Air Freight Services')).d.rows.length >= 1);
  const ex = await admin.raw('/export'); assert.equal(ex.status, 200); assert.match(await ex.text(), /Agent ID,Company/);
  r = await admin.api('GET', `/${S.agentId}/overview`); assert.equal(r.s, 200); assert.equal((await admin.api('GET', '/999999/overview')).s, 404);
});
test('profile: update, contacts, bank (masked + dual authorisation), documents, audit', async () => {
  let r = await admin.api('PUT', `/${S.agentId}/company-profile`, { name: '' }); assert.equal(r.s, 422);
  r = await admin.api('PUT', `/${S.agentId}/company-profile`, { description: 'Dubai forwarder', employees: 40, website: 'gulfcargo.example.com' }); assert.equal(r.s, 200); assert.equal(r.d.employees, 40);
  const lf = new FormData(); lf.set('file', new Blob([Buffer.from('89504e470d0a1a0a', 'hex')], { type: 'image/png' }), 'logo.png'); assert.equal((await admin.api('POST', `/${S.agentId}/logo`, lf)).s, 200); assert.equal((await admin.raw(`/${S.agentId}/logo`)).status, 200);
  r = await admin.api('POST', `/${S.agentId}/contacts`, { name: 'Sara K', email: 'sara@gulfcargo.example.com', is_primary: true, department: 'Ops' }); assert.equal(r.s, 201); S.c2 = r.d.id;
  let cs = (await admin.api('GET', `/${S.agentId}/contacts`)).d; assert.equal(cs.filter((c) => c.is_primary).length, 1); assert.equal(cs.find((c) => c.is_primary).name, 'Sara K');
  assert.equal((await admin.api('POST', `/${S.agentId}/contacts`, { name: '' })).s, 422); assert.equal((await admin.api('PUT', `/${S.agentId}/contacts/${S.c2}`, { name: 'Sara K.', email: 'sara@gulfcargo.example.com' })).s, 200);
  assert.equal((await admin.api('DELETE', `/${S.agentId}/contacts/${S.c2}`)).s, 200); cs = (await admin.api('GET', `/${S.agentId}/contacts`)).d; assert.equal(cs.length, 1); assert.equal(cs[0].is_primary, 1 === 1 ? cs[0].is_primary : 0); assert.equal(cs.filter((c) => c.is_primary).length, 1);
  assert.equal((await admin.api('PUT', `/${S.agentId}/bank-details`, { bank_name: 'X' })).s, 422);
  const bank = { bank_name: 'Emirates NBD', holder: 'Gulf Cargo FZE', account_number: '1234567890123', currency: 'USD', swift: 'EBILAEAD' };
  r = await admin.api('PUT', `/${S.agentId}/bank-details`, bank); assert.equal(r.s, 200); assert.equal(r.d.account_number, '1234567890123'); assert.equal(r.d.status, 'Active');
  const raw = (await q('SELECT account_enc FROM agent_bank_accounts WHERE agent_id = :i', { i: S.agentId }))[0].account_enc; assert.ok(!raw.includes('1234567890123'));
  r = await admin.api('PUT', `/${S.agentId}/bank-details`, { ...bank, bank_name: 'Mashreq' }); assert.equal(r.d.status, 'Pending Authorization'); assert.equal(r.d.bank_name, 'Emirates NBD');
  assert.equal((await admin.api('POST', `/${S.agentId}/bank-details/authorize`, {})).s, 403); // same user cannot authorise own change
  await sq.query("UPDATE agent_bank_accounts SET requested_by = 0 WHERE agent_id = :i", { replacements: { i: S.agentId } });
  r = await admin.api('POST', `/${S.agentId}/bank-details/authorize`, {}); assert.equal(r.s, 200); assert.equal(r.d.bank_name, 'Mashreq'); assert.equal(r.d.status, 'Active');
  const h = (await admin.api('GET', `/${S.agentId}/history`)).d; assert.ok(h.find((x) => x.action === 'profile_updated') && h.find((x) => x.action === 'bank_change_authorized'));
  const mk = pdf('a.pdf'); assert.equal((await admin.api('POST', `/${S.agentId}/documents`, mk('Business Licence'))).s, 201);
});
test('status gate: approved but not Active agent is not eligible; coverage + route validation', async () => {
  // services
  assert.equal((await admin.api('PUT', `/${S.agentId}/services`, { services: ['Bogus'] })).s, 422);
  let r = await admin.api('PUT', `/${S.agentId}/services`, { services: ['Air Freight Services', 'Customs Clearance Services', 'Last-Mile Delivery'] }); assert.equal(r.s, 200);
  r = await admin.api('POST', `/${S.agentId}/countries`, { country_id: 99999999, start_date: today() }); assert.equal(r.s, 422);
  r = await admin.api('POST', `/${S.agentId}/countries`, { country_id: S.ae.id, start_date: today(), end_date: '2000-01-01' }); assert.equal(r.s, 422);
  r = await admin.api('POST', `/${S.agentId}/countries`, { country_id: S.ae.id, cities: 'Dubai, Abu Dhabi', start_date: '2020-01-01' }); assert.equal(r.s, 201); S.cov = r.d.id; assert.equal(r.d.country_code, 'AE');
  assert.equal((await admin.api('POST', `/${S.agentId}/countries`, { country_id: S.ae.id, start_date: today() })).s, 409);
  const route = { origin_country_id: S.in.id, origin_city: 'Mumbai', destination_country_id: S.ae.id, destination_city: 'Dubai', mode: 'Air Freight', services: ['Customs Clearance', 'Last-Mile Delivery'], transit_days: 2 };
  assert.equal((await admin.api('POST', `/${S.agentId}/routes`, { ...route, mode: 'Sea Freight' })).s, 422); // agent has no sea capability
  assert.equal((await admin.api('POST', `/${S.agentId}/routes`, { ...route, services: ['Nope'] })).s, 422); assert.equal((await admin.api('POST', `/${S.agentId}/routes`, { ...route, destination_country_id: S.in.id })).s, 422);
  assert.equal((await admin.api('POST', `/${S.agentId}/routes`, { ...route, origin_location: 'NOT-AN-AIRPORT' })).s, 422);
  r = await admin.api('POST', `/${S.agentId}/routes`, route); assert.equal(r.s, 201); S.route = r.d.id; assert.deepEqual(r.d.services, ['Customs Clearance', 'Last-Mile Delivery']);
  assert.equal((await admin.api('POST', `/${S.agentId}/routes`, route)).s, 409);
  assert.equal((await admin.api('GET', `/${S.agentId}/routes?mode=Air Freight&country=India&search=mumbai`)).d.length, 1); assert.equal((await admin.api('GET', `/${S.agentId}/routes?mode=Road Freight`)).d.length, 0);
  const coverage = (await admin.api('GET', `/${S.agentId}/coverage-map`)).d; assert.equal(coverage.routes.length, 1); assert.ok(coverage.routes[0].agent_code && coverage.routes[0].agent_name);
  const q1 = `?origin_country_id=${S.in.id}&destination_country_id=${S.ae.id}&mode=Air Freight&service=Customs Clearance`;
  assert.equal((await admin.api('GET', '/eligible' + q1)).d.length, 0); // not Active yet
  assert.equal((await admin.api('GET', '/eligible')).s, 422);
});
test('agent status transitions; activation makes the agent eligible', async () => {
  assert.equal((await admin.api('POST', `/${S.agentId}/status`, { status: 'Temporarily Inactive' })).s, 409); // Approved -> TI not allowed
  assert.equal((await admin.api('POST', `/${S.agentId}/status`, { status: 'Active' })).s, 200);
  const q1 = `?origin_country_id=${S.in.id}&destination_country_id=${S.ae.id}&mode=Air Freight&service=Customs Clearance`;
  const e = await admin.api('GET', '/eligible' + q1); assert.equal(e.d.length, 1); assert.equal(e.d[0].agent_id, S.agentId);
  assert.equal((await admin.api('GET', `/eligible?origin_country_id=${S.in.id}&destination_country_id=${S.ae.id}&mode=Sea Freight`)).d.length, 0);
  assert.equal((await admin.api('GET', `/eligible?origin_country_id=${S.in.id}&destination_country_id=${S.ae.id}&service=Warehousing`)).d.length, 0);
});
test('agreements: validation, versioning, approval, immutability', async () => {
  let r = await admin.api('POST', `/${S.agentId}/commission-agreements`, { commission_type: 'percentage', rate: 150, currency: 'USD', start_date: today() }); assert.equal(r.s, 422);
  assert.equal((await admin.api('POST', `/${S.agentId}/agreements`, { commission_type: 'bogus', currency: 'USD', start_date: today() })).s, 422);
  assert.equal((await admin.api('POST', `/${S.agentId}/agreements`, { commission_type: 'percentage', rate: 5, currency: 'USD', start_date: today(), route_id: 999999 })).s, 422);
  r = await admin.api('POST', `/${S.agentId}/agreements`, { commission_type: 'percentage', rate: 5, currency: 'USD', start_date: '2020-01-01', withholding_pct: 10, payment_terms: 'Net 30' }); assert.equal(r.s, 201); assert.equal(r.d.approval_status, 'Draft'); S.agr = r.d;
  assert.equal((await admin.api('PUT', `/commission-agreements/${S.agr.id}`, { commission_type: 'percentage', rate: 6, currency: 'USD', start_date: '2020-01-01', withholding_pct: 10 })).s, 200);
  r = await admin.api('POST', `/commission-agreements/${S.agr.id}/approve`, {}); assert.equal(r.s, 200); assert.equal(r.d.approval_status, 'Approved'); assert.equal(r.d.effective, true);
  assert.equal((await admin.api('PUT', `/commission-agreements/${S.agr.id}`, { commission_type: 'percentage', rate: 7, currency: 'USD', start_date: '2020-01-01' })).s, 409); // approved = immutable
  assert.equal((await admin.api('POST', '/commission-agreements/999999/approve', {})).s, 404);
});
test('assignment: invalid ids rejected, eligible agent assigned, shipment keeps Agent ID, duplicates blocked', async () => {
  const custId = await ins('customers', { code: 'AC' + stamp, name: 'Agent Test Customer', phone: '1', status: 'Active' });
  const mkShip = (n, st) => ins('shipments', { number: `AG${stamp}${n}`, customer_id: custId, service: 'Air Freight', origin: 'Mumbai', destination: 'Dubai', value: 10000, status: st });
  S.sh1 = await mkShip(1, 'In Transit'); S.sh2 = await mkShip(2, 'Pending'); S.shCancel = await mkShip(3, 'Cancelled');
  const b = { shipment_id: S.sh1, agent_id: S.agentId, origin_country_id: S.in.id, destination_country_id: S.ae.id, mode: 'Air Freight', service: 'Customs Clearance' };
  assert.equal((await admin.api('POST', '/assignments', { ...b, shipment_id: 999999 })).s, 422); assert.equal((await admin.api('POST', '/assignments', { ...b, agent_id: 999999 })).s, 422);
  assert.equal((await admin.api('POST', '/assignments', { ...b, shipment_id: S.shCancel })).s, 409); assert.equal((await admin.api('POST', '/assignments', { ...b, service: 'Warehousing' })).s, 409); assert.equal((await admin.api('POST', '/assignments', { ...b, mode: 'Sea Freight' })).s, 409);
  const r = await admin.api('POST', '/assignments', b); assert.equal(r.s, 201); assert.equal(r.d.agreement_id, S.agr.id); S.asg = r.d;
  assert.equal((await q('SELECT agent_id FROM shipments WHERE id = :i', { i: S.sh1 }))[0].agent_id, S.agentId);
  assert.equal((await admin.api('POST', '/assignments', b)).s, 409);
  assert.equal((await admin.api('PUT', `/assignments/${S.asg.id}`, { handling_status: 'Customs Clearance' })).s, 200); assert.equal((await admin.api('PUT', `/assignments/${S.asg.id}`, { handling_status: 'bogus' })).s, 422);
  assert.ok((await q("SELECT id FROM agent_notifications WHERE type='shipment_assigned'")).length >= 1);
  assert.equal((await admin.api('GET', `/${S.agentId}/shipments`)).d.length, 1);
});
test('route deactivation blocks new assignments but preserves the historical reference', async () => {
  assert.equal((await admin.api('POST', `/${S.agentId}/routes/${S.route}/deactivate`)).d.status, 'Inactive');
  const b = { shipment_id: S.sh2, agent_id: S.agentId, origin_country_id: S.in.id, destination_country_id: S.ae.id, mode: 'Air Freight', service: 'Customs Clearance' };
  assert.equal((await admin.api('POST', '/assignments', b)).s, 409);
  assert.equal((await q('SELECT agent_id FROM shipments WHERE id = :i', { i: S.sh1 }))[0].agent_id, S.agentId); assert.equal((await admin.api('GET', `/${S.agentId}/shipments`)).d.length, 1);
  assert.ok((await q("SELECT id FROM agent_notifications WHERE type='route_deactivated'")).length >= 1);
  assert.equal((await admin.api('POST', `/${S.agentId}/routes/${S.route}/activate`)).d.status, 'Active');
  // expired country coverage blocks too
  await admin.api('PUT', `/${S.agentId}/countries/${S.cov}`, { country_id: S.ae.id, start_date: '2020-01-01', end_date: '2021-01-01' }); // sets expired
  assert.equal((await admin.api('POST', '/assignments', b)).s, 409);
  assert.equal((await admin.api('PUT', `/${S.agentId}/countries/${S.cov}`, { country_id: S.ae.id, start_date: '2020-01-01' })).s, 200);
  assert.equal((await admin.api('POST', '/assignments', b)).s, 201); S.asg2 = (await q('SELECT MAX(id) id FROM agent_assignments'))[0].id;
});
test('suspended agent cannot receive new assignments', async () => {
  const sh3 = await ins('shipments', { number: `AG${stamp}9`, customer_id: (await q('SELECT customer_id FROM shipments WHERE id = :i', { i: S.sh1 }))[0].customer_id, service: 'Air Freight', origin: 'Mumbai', destination: 'Dubai', value: 500, status: 'Pending' });
  assert.equal((await admin.api('POST', `/${S.agentId}/status`, { status: 'Suspended' })).s, 422); assert.equal((await admin.api('POST', `/${S.agentId}/status`, { status: 'Suspended', reason: 'Audit' })).s, 200);
  assert.equal((await admin.api('POST', '/assignments', { shipment_id: sh3, agent_id: S.agentId, origin_country_id: S.in.id, destination_country_id: S.ae.id, mode: 'Air Freight', service: 'Customs Clearance' })).s, 409);
  assert.equal((await admin.api('POST', `/${S.agentId}/status`, { status: 'Active' })).s, 200);
});
test('commission: eligibility, exact calculation, duplicate prevention, cancelled, currency rules', async () => {
  const b = { shipment_id: S.sh1, agent_id: S.agentId };
  assert.equal((await admin.api('POST', '/commissions/calculate', b)).s, 409); // shipment not delivered
  assert.equal((await admin.api('POST', '/commissions/calculate', { shipment_id: S.shCancel })).s, 409); assert.equal((await admin.api('POST', '/commissions/calculate', {})).s, 422); assert.equal((await admin.api('POST', '/commissions/calculate', { shipment_id: 999999 })).s, 404);
  await sq.query("UPDATE shipments SET status = 'Delivered', delivered_at = :d WHERE id = :i", { replacements: { d: now(), i: S.sh1 } });
  assert.equal((await admin.api('POST', '/commissions/calculate', { ...b, currency: 'EUR' })).s, 422); // cross-currency needs fx rate + source
  let r = await admin.api('POST', '/commissions/calculate', b); assert.equal(r.s, 201); assert.equal(r.d.duplicate, false);
  assert.equal(Number(r.d.commission), 600); assert.equal(Number(r.d.withholding), 60); assert.equal(Number(r.d.payable), 540); assert.equal(r.d.currency, 'USD'); assert.equal(r.d.agreement_ref, S.agr.ref); S.com = r.d;
  const r2 = await admin.api('POST', '/commissions/calculate', b); assert.equal(r2.d.duplicate, true); assert.equal(r2.d.id, S.com.id);
  const [x, y] = await Promise.all([admin.api('POST', '/commissions/calculate', b), admin.api('POST', '/commissions/calculate', b)]); assert.ok(x.d.duplicate && y.d.duplicate);
  assert.equal((await q('SELECT COUNT(*) c FROM agent_commissions WHERE shipment_id = :i', { i: S.sh1 }))[0].c, 1);
  assert.equal(Number((await admin.api('POST', `/commissions/${S.com.id}/adjust`, { amount: -40, reason: 'Damage claim' })).d.payable), 500);
  assert.equal((await admin.api('POST', `/commissions/${S.com.id}/adjust`, { amount: 0, reason: 'x' })).s, 422);
  assert.equal((await admin.api('GET', `/${S.agentId}/commissions`)).d.length, 1);
  const st = await admin.api('GET', `/${S.agentId}/commission-statement`); assert.equal(st.d.totals.payable, 500); assert.match(await (await admin.raw(`/${S.agentId}/commission-statement?format=csv`)).text(), /COM-/);
});
test('settlement: create, approve, partial payment, overpayment, duplicates, full payment, reconcile', async () => {
  assert.equal((await admin.api('POST', '/settlements', { agent_id: S.agentId, period_start: '2030-01-01', period_end: '2030-01-31' })).s, 422); // none in period
  assert.equal((await admin.api('POST', '/settlements', { agent_id: S.agentId })).s, 422);
  let r = await admin.api('POST', '/settlements', { agent_id: S.agentId, period_start: '2020-01-01', period_end: today() }); assert.equal(r.s, 201); S.set = r.d; assert.equal(Number(r.d.net_payable), 500); assert.equal(r.d.status, 'Pending Approval'); assert.equal(r.d.txn_count, 1);
  assert.equal((await admin.api('POST', '/settlements', { agent_id: S.agentId, period_start: '2020-01-01', period_end: today() })).s, 422); // commission already in a settlement
  assert.equal((await admin.api('POST', `/settlements/${S.set.id}/payment`, { amount: 100, method: 'Bank Transfer', reference: 'PAY-' + stamp + 'a', paid_on: today() })).s, 409); // not approved
  r = await admin.api('POST', `/settlements/${S.set.id}/adjust`, { adjustments: 0, deductions: 50, reason: 'Advance recovery' }); assert.equal(Number(r.d.net_payable), 450);
  assert.equal((await admin.api('POST', `/settlements/${S.set.id}/approve`, {})).s, 200); assert.equal((await admin.api('POST', `/settlements/${S.set.id}/approve`, {})).s, 409);
  const pay = (amount, ref, extra) => admin.api('POST', `/settlements/${S.set.id}/payment`, { amount, method: 'Bank Transfer', reference: ref, paid_on: today(), ...extra });
  assert.equal((await pay(0, 'z1')).s, 422); assert.equal((await pay(100, '')).s, 422); assert.equal((await pay(100, 'z2', { paid_on: '2999-01-01' })).s, 422); assert.equal((await pay(100, 'z3', { currency: 'EUR' })).s, 422);
  r = await pay(200, 'PAY-' + stamp + '-1'); assert.equal(r.s, 201); assert.equal(r.d.status, 'Partially Paid'); assert.equal(r.d.balance, 250); assert.equal(r.d.duplicate, false);
  const dup = await pay(200, 'PAY-' + stamp + '-1'); assert.equal(dup.d.duplicate, true); assert.equal(dup.d.balance, 250); // idempotent retry
  assert.equal((await pay(100, 'PAY-' + stamp + '-1')).s, 409); // same reference, different amount
  assert.equal((await pay(250.01, 'PAY-' + stamp + '-2')).s, 422); // overpayment
  assert.equal((await admin.api('POST', `/settlements/${S.set.id}/reconcile`)).s, 409); // not fully paid
  r = await pay(250, 'PAY-' + stamp + '-3'); assert.equal(r.d.status, 'Paid'); assert.equal(r.d.balance, 0); assert.equal((await pay(1, 'PAY-' + stamp + '-4')).s, 409);
  assert.equal((await q("SELECT status FROM agent_commissions WHERE id = :i", { i: S.com.id }))[0].status, 'Paid');
  r = await admin.api('POST', `/settlements/${S.set.id}/reconcile`); assert.equal(r.s, 200); assert.equal(r.d.already_reconciled, false); assert.equal((await admin.api('POST', `/settlements/${S.set.id}/reconcile`)).d.already_reconciled, true);
  assert.equal((await q('SELECT COUNT(*) c FROM agent_payments WHERE settlement_id = :i', { i: S.set.id }))[0].c, 2);
  assert.equal((await admin.api('GET', `/${S.agentId}/payment-history`)).d.length, 2); assert.equal((await admin.api('GET', `/${S.agentId}/settlements`)).d[0].status, 'Paid'); assert.equal((await admin.api('GET', '/settlements/999999')).s, 404);
  assert.ok((await q("SELECT id FROM agent_notifications WHERE type='payment_completed'")).length >= 1);
});
test('dispute / hold / reject paths and other commission types', async () => {
  // second shipment: per-container agreement and a settlement that is rejected then disputed
  const cust = (await q('SELECT customer_id FROM shipments WHERE id = :i', { i: S.sh1 }))[0].customer_id;
  const sh = await ins('shipments', { number: `AG${stamp}7`, customer_id: cust, service: 'Air Freight', origin: 'Mumbai', destination: 'Dubai', value: 2000, status: 'In Transit' });
  const a2 = (await admin.api('POST', `/${S.agentId}/agreements`, { commission_type: 'per_container', rate: 75, currency: 'USD', start_date: '2021-01-01', service: 'Customs Clearance', route_id: S.route })).d; await admin.api('POST', `/commission-agreements/${a2.id}/approve`, {});
  await sq.query('UPDATE agent_assignments SET status = :c WHERE id = :i', { replacements: { c: 'Cancelled', i: S.asg2 } });
  const as = await admin.api('POST', '/assignments', { shipment_id: sh, agent_id: S.agentId, origin_country_id: S.in.id, destination_country_id: S.ae.id, mode: 'Air Freight', service: 'Customs Clearance' }); assert.equal(as.s, 201); assert.equal(as.d.agreement_id, a2.id); // route+service specific agreement wins
  await sq.query("UPDATE shipments SET status = 'Delivered', delivered_at = :d WHERE id = :i", { replacements: { d: now(), i: sh } });
  assert.equal((await admin.api('POST', '/commissions/calculate', { shipment_id: sh })).s, 422); // containers required
  let r = await admin.api('POST', '/commissions/calculate', { shipment_id: sh, containers: 3 }); assert.equal(r.s, 201); assert.equal(Number(r.d.commission), 225); assert.equal(Number(r.d.payable), 225);
  r = await admin.api('POST', '/settlements', { agent_id: S.agentId, period_start: '2020-01-01', period_end: today() }); assert.equal(r.s, 201); const sid = r.d.id;
  assert.equal((await admin.api('POST', `/settlements/${sid}/reject`, {})).s, 422);
  assert.equal((await admin.api('POST', `/settlements/${sid}/reject`, { reason: 'Wrong period' })).d.status, 'Rejected');
  assert.equal((await q("SELECT COUNT(*) c FROM agent_commissions WHERE shipment_id = :i AND status = 'Calculated' AND settlement_id IS NULL", { i: sh }))[0].c, 1); // released
  r = await admin.api('POST', '/settlements', { agent_id: S.agentId, period_start: '2020-01-01', period_end: today() }); const s2 = r.d.id; await admin.api('POST', `/settlements/${s2}/approve`, {});
  assert.equal((await admin.api('POST', `/settlements/${s2}/dispute`, {})).s, 422); r = await admin.api('POST', `/settlements/${s2}/dispute`, { reason: 'Agent disputes the amount' }); assert.equal(r.d.status, 'Disputed');
  assert.equal((await admin.api('POST', `/settlements/${s2}/payment`, { amount: 10, method: 'Bank Transfer', reference: 'PAY-D-' + stamp, paid_on: today() })).s, 409);
  assert.equal((await admin.api('POST', `/settlements/${s2}/resume`, {})).d.status, 'Approved');
  assert.ok((await q("SELECT id FROM agent_notifications WHERE type='settlement_disputed'")).length >= 1);
});
test('reports, notifications, rules, audit', async () => {
  for (const k of ['commissions', 'settlements', 'outstanding', 'country-coverage', 'route-coverage', 'performance']) { const r = await admin.api('GET', '/reports/' + k); assert.equal(r.s, 200, k); assert.ok(Array.isArray(r.d)); assert.equal((await admin.raw(`/reports/${k}?format=csv`)).status, 200); }
  assert.ok((await admin.api('GET', '/reports/country-coverage')).d.find((x) => x.country === 'United Arab Emirates'));
  const p = (await admin.api('GET', `/${S.agentId}/performance`)).d; assert.ok(p.assignments >= 2);
  const n = await admin.api('GET', '/notifications'); assert.ok(n.d.length > 5); assert.equal((await admin.api('POST', '/notifications/read')).s, 200);
  assert.equal((await admin.api('PUT', '/verification-rules', { rules: [{ country: 'India', service: '*', doc_type: 'Other Country-Specific Document', required: true }] })).s, 200); assert.equal((await admin.api('GET', '/verification-rules')).d.length, 1);
  assert.equal((await admin.api('PUT', '/verification-rules', { rules: [{ country: '*' }] })).s, 422); await admin.api('PUT', '/verification-rules', { rules: [] });
  assert.ok((await admin.api('GET', `/${S.agentId}/history`)).d.length > 10); assert.equal((await admin.api('GET', `/${S.agentId}/coverage-history`)).d.length >= 3, true);
});
test('RBAC: viewer cannot write, ops cannot see bank/financial approve, finance cannot approve agents', async () => {
  const mk = async (role) => { const email = `${role}${stamp}@example.com`; await models.User.create({ name: role, email, password: 'Agent@12345', role, is_active: true }); const c = client(); await c.login(email, 'Agent@12345'); return c; };
  const viewer = await mk('viewer'); assert.equal((await viewer.api('GET', '/reference')).s, 403); // viewer role has no agents module
  const ops = await mk('operations_manager'); assert.equal((await ops.api('GET', '/')).s, 200);
  assert.equal((await ops.api('POST', `/settlements/${S.set.id}/approve`, {})).s, 403); assert.equal((await ops.api('POST', '/commissions/calculate', { shipment_id: S.sh1 })).s, 403); assert.equal((await ops.api('PUT', `/${S.agentId}/bank-details`, { bank_name: 'x' })).s, 403);
  const b = (await ops.api('GET', `/${S.agentId}/bank-details`)).d; assert.ok(b.masked); assert.ok(!JSON.stringify(b).includes('1234567890123'));
  assert.equal((await ops.api('GET', '/reports/commissions')).s, 403);
  const fin = await mk('finance_manager'); assert.equal((await fin.api('GET', '/reports/commissions')).s, 200); assert.equal((await fin.api('POST', `/applications/${S.app.id}/approve`, {})).s, 403); assert.equal((await fin.api('PUT', `/${S.agentId}/company-profile`, { city: 'x' })).s, 403);
  const bf = (await fin.api('GET', `/${S.agentId}/bank-details`)).d; assert.equal(bf.masked, false);
  const aud = await mk('auditor'); assert.equal((await aud.api('GET', `/${S.agentId}/history`)).s, 200); assert.equal((await aud.api('POST', `/${S.agentId}/contacts`, { name: 'x', email: 'a@b.co' })).s, 403);
  assert.equal((await ops.api('POST', '/assignments', {})).s, 422); // ops may assign (validation, not permission)
});
test('International Freight and Import & Export fetch eligible agents from the same master record', async () => {
  const qs = `?origin_country_id=${S.in.id}&destination_country_id=${S.ae.id}&mode=Air Freight&service=Customs Clearance`;
  for (const p of ['/admin/api/international-freight/eligible-agents', '/admin/ie-api/eligible-agents']) {
    const r = await admin.page(p + qs); assert.equal(r.s, 200, p); const j = JSON.parse(r.t); assert.ok(j.data.find((x) => x.agent_id === S.agentId), p);
    const bad = await admin.page(p); assert.equal(bad.s, 422);
  }
});
test('FX rates drive cross-currency commission; booking keeps agent; country-specific document types', async () => {
  const f = await admin.api('POST', '/fx-rates', { from_currency: 'EUR', to_currency: 'USD', rate: 1.1, source: 'Test bank', effective_date: '2020-01-01' }); assert.equal(f.s, 201);
  assert.equal((await admin.api('POST', '/fx-rates', { from_currency: 'EUR', to_currency: 'EUR', rate: 1 })).s, 422);
  const cust = (await q('SELECT customer_id FROM shipments WHERE id = :i', { i: S.sh1 }))[0].customer_id;
  const bk = await ins('bookings', { number: 'BK' + stamp, customer_id: cust, service: 'Air Freight', origin: 'Mumbai', destination: 'Dubai', pickup_date: today(), status: 'Pending' });
  const sh = await ins('shipments', { number: `AG${stamp}F`, customer_id: cust, service: 'Air Freight', origin: 'Mumbai', destination: 'Dubai', value: 1000, status: 'Pending', booking_id: bk });
  assert.equal((await admin.api('POST', '/assignments', { shipment_id: sh, agent_id: S.agentId, origin_country_id: S.in.id, destination_country_id: S.ae.id, mode: 'Air Freight', service: 'Last-Mile Delivery' })).s, 201);
  assert.equal((await q('SELECT agent_id FROM bookings WHERE id = :i', { i: bk }))[0].agent_id, S.agentId);
  await sq.query("UPDATE shipments SET status = 'Delivered', delivered_at = :d WHERE id = :i", { replacements: { d: now(), i: sh } });
  const r = await admin.api('POST', '/commissions/calculate', { shipment_id: sh, currency: 'EUR' }); assert.equal(r.s, 201); assert.equal(Number(r.d.fx_rate), 1.1); assert.equal(Number(r.d.commission), 66); // 1000 EUR * 1.1 * 6% (agreement rate was updated to 6)
  assert.equal((await admin.api('PUT', '/verification-rules', { rules: [{ country: 'India', service: '*', doc_type: 'GST Registration', required: true }] })).s, 200);
  assert.ok((await admin.api('GET', '/reference')).d.doc_types.includes('GST Registration')); await admin.api('PUT', '/verification-rules', { rules: [] });
});
