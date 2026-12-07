'use strict';
/** Calls the Transporter-app routes that are NOT in ASHIA_Transporter_App_API.pdf against the real app (throwaway SQLite DB) and writes the real
 *  responses to argv[2]. Fails if any call answers "Route not found.". Run with DB_DIALECT=sqlite DB_STORAGE=... */
process.env.APP_ENV = process.env.APP_ENV || 'local';
if (process.env.DB_DIALECT !== 'sqlite') throw new Error('Run against a throwaway SQLite DB.');
const http = require('node:http'); const fs = require('node:fs');
const app = require('../src/app'); const models = require('../src/models');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');
const samples = []; const missing = []; let base; let tok;

async function hit(method, route, path, o = {}) {
  const headers = { ...(o.headers || {}) }; const t = o.tok === null ? null : (o.tok || tok); if (t) headers.authorization = `Bearer ${t}`;
  let body; if (o.form) body = o.form; else if (o.body !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(o.body); }
  const res = await fetch(`${base}/api/v1${path}`, { method, headers, body });
  const ct = res.headers.get('content-type') || ''; let data;
  if (ct.includes('json')) data = await res.json(); else { const b = Buffer.from(await res.arrayBuffer()); data = `(file stream: ${ct}, ${b.length} bytes)`; }
  if (res.status === 404 && data && data.error && /route not found/i.test(data.error.message)) missing.push(`${method} ${route}`);
  samples.push({ method, route, status: res.status, label: o.label || null, request: o.reqShown !== undefined ? o.reqShown : (o.body !== undefined ? o.body : null), body: data, public: o.tok === null });
  return { status: res.status, data };
}
const fd = (fields, name = 'rccm.pdf') => { const f = new FormData(); for (const [k, v] of Object.entries(fields || {})) f.append(k, v); f.append('file', new Blob([PDF], { type: 'application/pdf' }), name); return f; };

(async () => {
  await models.sequelize.authenticate(); const server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  const st = Date.now().toString().slice(-6);
  const reg = await fetch(`${base}/api/v1/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: `Sahel Transport ${st}`, phone: `+23767${st}1`, email: `tr${st}@example.com`, password: 'Passw0rd!x', account_type: 'transporter' }) }).then((r) => r.json()); tok = reg.data.access_token;
  await fetch(`${base}/api/v1/partner/profile`, { headers: { authorization: `Bearer ${tok}` } });
  const tr = await models.Transporter.findOne({ where: { user_id: reg.data.user.id } }); await tr.update({ status: 'Active' });

  // media upload: slot -> content -> complete -> document (the flow behind DocumentUploadScreen)
  const slot = await hit('POST', '/media/uploads', '/media/uploads', { body: { purpose: 'document', filename: 'rccm.pdf' }, label: 'Step 1: get an upload slot (existing endpoint, shown for context)', ctx: true });
  const uid = slot.data.data.id;
  await hit('POST', '/media/uploads/:id/content', `/media/uploads/${uid}/content`, { form: new FormData(), label: 'Validation error (no file sent)', reqShown: '(multipart/form-data, field "file" missing)' });
  await hit('POST', '/media/uploads/:id/content', `/media/uploads/${uid}/content`, { form: fd({}, 'rccm.pdf'), label: 'Upload the file bytes to the slot (multipart/form-data, field "file": PDF/JPG/PNG)', reqShown: '(multipart/form-data: file = rccm.pdf)' });
  await hit('POST', '/media/uploads/:id/content', '/media/uploads/999999/content', { form: fd({}), label: 'Upload slot not found', reqShown: '(multipart/form-data: file)' });
  const bad = new FormData(); bad.append('file', new Blob(['MZ-not-a-document'], { type: 'application/octet-stream' }), 'x.exe');
  const slot2 = await fetch(`${base}/api/v1/media/uploads`, { method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, body: JSON.stringify({ purpose: 'document', filename: 'x.exe' }) }).then((r) => r.json());
  await hit('POST', '/media/uploads/:id/content', `/media/uploads/${slot2.data.id}/content`, { form: bad, label: 'Rejected file type', reqShown: '(multipart/form-data: file = x.exe)' });
  await hit('POST', '/media/uploads/:id/content', `/media/uploads/${uid}/content`, { form: fd({}), tok: null, label: 'Without a token', reqShown: '(multipart/form-data: file)' });

  // signed document download link
  const docUp = await fetch(`${base}/api/v1/partner/documents`, { method: 'POST', headers: { authorization: `Bearer ${tok}` }, body: fd({ type: 'business_registration', expiry_date: '2030-01-01' }) }).then((r) => r.json());
  const doc = await fetch(`${base}/api/v1/partner/documents/${docUp.data.id}`, { headers: { authorization: `Bearer ${tok}` } }).then((r) => r.json());
  const url = new URL(doc.data.download.url); const tokenPath = url.pathname.replace('/api/v1', '');
  await hit('GET', '/partner/files/:token', tokenPath, { tok: null, label: 'Download a document through its signed link (links come from document / invoice / report responses and expire after 15 minutes; no Bearer token needed)', reqShown: null });
  await hit('GET', '/partner/files/:token', tokenPath, { label: 'Same signed link, token also sent (still works)' });
  await hit('GET', '/partner/files/:token', '/partner/files/invalid.token', { tok: null, label: 'Invalid or expired link' });

  // privacy
  await hit('GET', '/partner/privacy', '/partner/privacy', { label: 'Read the privacy & location permission settings (the PUT is already documented)' });
  await hit('GET', '/partner/privacy', '/partner/privacy', { tok: null, label: 'Without a token' });

  const out = process.argv[2]; fs.writeFileSync(out, JSON.stringify({ generated: new Date().toISOString(), routeMissing: missing, samples }, null, 1));
  console.log(`captured ${samples.length} samples; route-not-found: ${missing.length}`);
  server.close(); await models.sequelize.close(); process.exit(missing.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
