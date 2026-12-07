'use strict';
/** Calls the Driver-app routes that are NOT in ASHIA_Driver_App_API.pdf against the real app (throwaway SQLite DB) with a demo driver + assigned trip,
 *  writes the real responses to argv[2], and FAILS if any call answers "Route not found.". Run with DB_DIALECT=sqlite DB_STORAGE=... */
process.env.APP_ENV = process.env.APP_ENV || 'local';
if (process.env.DB_DIALECT !== 'sqlite') throw new Error('Run against a throwaway SQLite DB.');
const http = require('node:http'); const fs = require('node:fs');
const app = require('../src/app'); const models = require('../src/models');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');
const samples = []; const missing = []; let base; let tok; let refresh;
const fd = (fields, name = 'bol.pdf') => { const f = new FormData(); for (const [k, v] of Object.entries(fields || {})) f.append(k, v); f.append('file', new Blob([PDF], { type: 'application/pdf' }), name); return f; };

async function hit(method, route, path, o = {}) {
  const headers = { ...(o.headers || {}) }; const t = o.tok === null ? null : (o.tok || tok); if (t) headers.authorization = `Bearer ${t}`;
  let body; if (o.form) body = o.form; else if (o.body !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(o.body); }
  const res = await fetch(`${base}/api/v1/driver${path}`, { method, headers, body });
  const ct = res.headers.get('content-type') || ''; let data;
  if (ct.includes('json')) data = await res.json(); else { const b = Buffer.from(await res.arrayBuffer()); data = `(file stream: ${ct}, ${b.length} bytes)`; }
  if (res.status === 404 && data && data.error && /route not found/i.test(data.error.message)) missing.push(`${method} ${route}`);
  samples.push({ method, route, status: res.status, label: o.label || null, request: o.reqShown !== undefined ? o.reqShown : (o.body !== undefined ? o.body : null), body: data, public: o.tok === null });
  return { status: res.status, data };
}
const raw = async (method, path, body, t) => { const r = await fetch(`${base}/api/v1/driver${path}`, { method, headers: { 'content-type': 'application/json', ...(t ? { authorization: `Bearer ${t}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); return r.json(); };

(async () => {
  await models.sequelize.authenticate(); const server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  const st = Date.now().toString().slice(-6); const phone = `+23766${st}1`;
  const cu = await models.Customer.create({ code: `C${st}`, name: 'Demo Customer' });
  const drv = await models.Driver.create({ code: `DRV${st}`, name: 'Jean Mbarga', phone, status: 'Available', rating: 4.6 });
  const veh = await models.Vehicle.create({ plate: `LT-${st}-KD`, type: 'Rigid truck', capacity: '10t', status: 'Available' });
  const sh = await models.Shipment.create({ customer_id: cu.id, number: `SHP${st}`, service: 'Domestic Road Freight', origin: 'Douala', destination: 'Yaoundé', status: 'Pending', containers: 3, receiver_name: 'Receiver', receiver_phone: '+237670000001' });
  const trip = await models.Dispatch.create({ shipment_id: sh.id, vehicle_id: veh.id, driver_id: drv.id, status: 'Assigned', dispatched_at: new Date() }); const A = `/assignments/${trip.id}`;
  const v = await raw('POST', '/auth/activate/verify-details', { driver_id: drv.code, phone });
  const o = await raw('POST', '/auth/otp/verify', { login: phone, otp: v.data.debug_otp }); tok = o.data.access_token; refresh = o.data.refresh_token;
  await raw('POST', '/auth/activate/set-credentials', { password: 'Drive#2026ok', pin: '4821' }, tok);

  // auth
  await hit('POST', '/auth/refresh', '/auth/refresh', { tok: null, body: {}, label: 'Validation error (refresh_token required)' });
  await hit('POST', '/auth/refresh', '/auth/refresh', { tok: null, body: { refresh_token: refresh }, label: 'Exchange a refresh token for a new access token' });
  await hit('POST', '/auth/2fa/verify', '/auth/2fa/verify', { tok: null, body: {}, label: 'No verification challenge supplied' });
  await hit('POST', '/auth/2fa/verify', '/auth/2fa/verify', { tok: null, body: { challenge: 'invalid-challenge', code: '123456' }, label: 'Invalid or expired verification challenge' });

  // assignment: acknowledge, crew, issues
  await hit('POST', '/assignments/:id/acknowledge', `${A}/acknowledge`, { body: {}, label: 'Acknowledge a new assignment' });
  await hit('POST', '/assignments/:id/acknowledge', `${A}/acknowledge`, { body: {}, label: 'Already acknowledged' });
  await hit('GET', '/assignments/:id/crew', `${A}/crew`, { label: 'Crew before confirmation' });
  await hit('POST', '/assignments/:id/crew/confirm', `${A}/crew/confirm`, { body: { co_driver: 'bad' }, label: 'Validation error (co_driver must be an object)' });
  await hit('POST', '/assignments/:id/crew/confirm', `${A}/crew/confirm`, { body: { co_driver: { name: 'Paul Eto', phone: '+237670000099' } }, label: 'Confirm crew with a co-driver' });
  await hit('GET', '/assignments/:id/crew', `${A}/crew`, { label: 'Crew after confirmation' });
  await hit('POST', '/assignments/:id/issues', `${A}/issues`, { body: {}, label: 'Validation error (empty body)' });
  await hit('POST', '/assignments/:id/issues', `${A}/issues`, { body: { type: 'cargo', description: 'Pallet 3 looks damaged at the depot' }, label: 'Report an assignment issue before departure' });

  // job documents + signed file link
  const up = await hit('POST', '/assignments/:id/loading/documents', `${A}/loading/documents`, { form: fd({ type: 'bill_of_lading' }), reqShown: '(multipart/form-data: type = bill_of_lading, file = bol.pdf)', label: 'context: upload a loading document', ctx: true });
  const docs = await hit('GET', '/assignments/:id/documents', `${A}/documents`, { label: 'context: list job documents', ctx: true });
  const doc = (docs.data.data || [])[0]; const docId = doc ? doc.id : 1;
  await hit('GET', '/assignments/:id/documents/:docId/download', `${A}/documents/${docId}/download`, { label: 'Download a job document (returns the file or a signed link)' });
  await hit('GET', '/assignments/:id/documents/:docId/download', `${A}/documents/999999/download`, { label: 'Document not found' });
  const link = doc && doc.download && doc.download.url; const tokenPath = link ? new URL(link).pathname.replace('/api/v1/driver', '') : null;
  if (tokenPath) await hit('GET', '/files/:token', tokenPath, { tok: null, label: 'Download through a signed link (links come from document responses, valid 15 minutes; no Bearer token needed)', reqShown: null });
  await hit('GET', '/files/:token', '/files/invalid.token', { tok: null, label: 'Invalid or expired link' });

  // inspections list (accept the trip, start a draft)
  await raw('POST', `${A}/accept`, {}, tok); await raw('POST', `${A}/inspections`, {}, tok);
  await hit('GET', '/inspections', '/inspections', { label: 'Inspection history' });

  // profile change requests
  await hit('GET', '/profile/change-requests', '/profile/change-requests', { label: 'No requests yet' });
  await hit('POST', '/profile/change-requests', '/profile/change-requests', { body: {}, label: 'Validation error (empty body)' });
  await hit('POST', '/profile/change-requests', '/profile/change-requests', { body: { field: 'phone', new_value: '+237677123456', reason: 'New SIM card' }, label: 'Request a change to a sensitive profile field (needs back-office approval)' });
  await hit('GET', '/profile/change-requests', '/profile/change-requests', { label: 'After submitting a request' });

  // money requests
  await hit('GET', '/reimbursements', '/reimbursements', { label: 'No reimbursements yet' });
  await raw('POST', '/reimbursements', { amount: 12500, assignment_id: trip.id, description: 'Toll fees Douala-Edea' }, tok);
  await hit('GET', '/reimbursements', '/reimbursements', { label: 'After submitting a reimbursement request' });
  await raw('POST', '/settlements/request', { amount: 50000 }, tok);
  await hit('GET', '/settlements', '/settlements', { label: 'Settlement history' });

  fs.writeFileSync(process.argv[2], JSON.stringify({ generated: new Date().toISOString(), routeMissing: missing, samples }, null, 1));
  console.log(`captured ${samples.length} samples; route-not-found: ${missing.length}`);
  server.close(); await models.sequelize.close(); process.exit(missing.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
