'use strict';
/** Customer app files: KYC documents + verification, cargo photos / booking documents on drafts, shipment documents, signed download links, PDFs. */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const config = require('../../config');
const { sequelize } = require('../../models');
const { ApiError, ok } = require('../../utils/apiResponse');
const { customerOf } = require('./CustomerAppController');
const R = require('../../support/MobileReference');
const Pdf = require('../../support/SimplePdf');
const { CATALOGUE } = require('./ServiceCatalogueController');

const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const one = async (sql, r) => (await q(sql, r))[0];
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
const str = (v) => (v == null ? '' : String(v).trim());
const num = (v) => Number(v || 0);
const E = (field, msg) => new ApiError(422, 'The given data was invalid.', { [field]: [msg] });
const conflict = (m) => new ApiError(409, m, {}, 'CONFLICT');
const wrap = (fn) => async (req, res) => fn(req, res, await customerOf(req.apiUser));
const idOf = (req) => { const i = parseInt(req.params.id, 10); if (!i) throw new ApiError(404, 'Record not found.'); return i; };
const today = () => new Date().toISOString().slice(0, 10);
const parse = (v) => { if (!v) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return {}; } };

// ── file validation / storage ─────────────────────────────────────────────────────────
const TYPES = { pdf: ['application/pdf', (b) => b.slice(0, 4).toString() === '%PDF'], png: ['image/png', (b) => b.slice(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))], jpg: ['image/jpeg', (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff], webp: ['image/webp', (b) => b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP'] };
const EXT = { pdf: 'pdf', png: 'png', jpg: 'jpg', jpeg: 'jpg', webp: 'webp' };
const ROOT = () => path.join(config.paths.storage, 'app', 'private', 'customer');

const FIELD_ALIASES = { photos: ['photo', 'photos', 'image', 'images', 'file', 'files'] };   // draft photos: any of these multipart field names (with or without [])
function takeFiles(req, allowed, field = 'file') {
  const names = new Set([field, 'files', ...(FIELD_ALIASES[field] || [])].flatMap((n) => [n, `${n}[]`]));
  const files = (Array.isArray(req.files) ? req.files : []).filter((f) => !field || names.has(f.fieldname));
  if (!files.length) throw E(field, `The ${field} field is required (send multipart/form-data).`);
  return files.map((f) => {
    const ext = EXT[path.extname(f.originalname || '').slice(1).toLowerCase()];
    if (!ext || !allowed.includes(ext)) throw E(field, `Only ${allowed.join(', ')} files are accepted.`);
    if (!TYPES[ext][1](f.buffer)) throw E(field, 'The file content does not match its type.');
    if (!f.size) throw E(field, 'The file is empty.');
    return { buffer: f.buffer, ext, mime: TYPES[ext][0], size: f.size, name: path.basename(f.originalname).slice(0, 190) };
  });
}
function store(dir, f) {
  const rel = path.join(dir, `${crypto.randomBytes(12).toString('hex')}.${f.ext}`); const abs = path.join(ROOT(), rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, f.buffer); return rel;
}
const unlink = (rel) => { try { if (rel) fs.unlinkSync(path.join(ROOT(), rel)); } catch (e) { /* already gone */ } };

// ── signed links ──────────────────────────────────────────────────────────────────────
const secret = () => String(config.session.secret || config.session.key || config.app.key || 'dev');
const b64 = (s) => Buffer.from(s).toString('base64url');
const sign = (data) => crypto.createHmac('sha256', secret()).update(data).digest('base64url');
function link(req, docId, ttlSec = 900) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec; const body = b64(`${docId}|${exp}`);
  return { url: `${req.protocol}://${req.get('host')}/api/v1/files/${body}.${sign(body)}`, expires_at: new Date(exp * 1000).toISOString() };
}

// ── document registry: every downloadable thing has an id like kyc-3, file-7, pod-12, booking-5, invoice-9 ──
async function resolve(c, docId) {
  const [kind, raw] = String(docId).split('-'); const id = parseInt(raw, 10); if (!id) return null;
  if (kind === 'kyc') { const d = await one('SELECT * FROM customer_documents WHERE id=:i AND customer_id=:c AND deleted_at IS NULL AND file_path IS NOT NULL', { i: id, c: c.id }); return d && { file: d.file_path, name: d.original_name, mime: d.mime, title: d.doc_type }; }
  if (kind === 'file') { const d = await one('SELECT f.* FROM draft_files f JOIN booking_drafts d ON d.id=f.draft_id WHERE f.id=:i AND d.customer_id=:c', { i: id, c: c.id }); return d && { file: d.path, name: d.original_name, mime: d.mime, title: d.doc_type || d.kind }; }
  if (kind === 'pod') { const s = await one('SELECT number, pod_path FROM shipments WHERE id=:i AND customer_id=:c AND deleted_at IS NULL AND pod_path IS NOT NULL', { i: id, c: c.id }); return s && { podPath: s.pod_path, name: `POD-${s.number}${path.extname(s.pod_path)}`, title: 'Proof of delivery' }; }
  if (kind === 'booking') { const b = await one('SELECT * FROM bookings WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: id, c: c.id }); return b && { pdf: () => bookingPdf(b, c), name: `${b.number}.pdf`, mime: 'application/pdf', title: `Booking ${b.number}` }; }
  if (kind === 'quote') { const x = await one('SELECT * FROM quotations WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: id, c: c.id }); return x && { pdf: () => quotePdf(x, c), name: `${x.number}.pdf`, mime: 'application/pdf', title: `Quote ${x.number}` }; }
  if (kind === 'invoice') { const v = await one('SELECT * FROM invoices WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: id, c: c.id }); return v && { pdf: () => invoicePdf(v, c), name: `${v.number}.pdf`, mime: 'application/pdf', title: `Invoice ${v.number}` }; }
  return null;
}
const bookingPdf = (b, c) => Pdf.render(`Booking ${b.number}`, [`Customer: ${c.name} (${c.code})`, `Service: ${b.service}`, `Route: ${b.origin} -> ${b.destination}`, `Pickup date: ${String(b.pickup_date).slice(0, 10)}`, `Cargo: ${b.cargo_description || '-'}`, `Weight: ${b.weight_kg ? `${num(b.weight_kg)} kg` : '-'}`, `Amount: ${num(b.amount).toLocaleString('en-US')} XAF`, `Status: ${b.status}`, '', `Generated ${new Date().toISOString().slice(0, 10)}`]);
const quotePdf = (x, c) => Pdf.render(`Quote ${x.number}`, [`Customer: ${c.name} (${c.code})`, `Service: ${x.service}`, `Route: ${x.route}`, `Amount: ${num(x.amount).toLocaleString('en-US')} XAF`, `Valid until: ${String(x.valid_until).slice(0, 10)}`, `Status: ${x.status}`]);
const invoicePdf = (v, c) => Pdf.render(`Invoice ${v.number}`, [`Customer: ${c.name} (${c.code})`, `Issued: ${String(v.issued_on).slice(0, 10)}`, `Due: ${String(v.due_on).slice(0, 10)}`, `Amount: ${num(v.amount).toLocaleString('en-US')}`, `Paid: ${num(v.paid).toLocaleString('en-US')}`, `Balance: ${(num(v.amount) - num(v.paid)).toLocaleString('en-US')}`, '', `Generated ${new Date().toISOString().slice(0, 10)}`]);

// ── KYC ───────────────────────────────────────────────────────────────────────────────
const KYC = {
  individual: [['national_id', 'National ID or passport'], ['proof_of_address', 'Proof of address']],
  company: [['rccm_certificate', 'RCCM certificate'], ['nif_certificate', 'NIF (tax) certificate'], ['company_statutes', 'Company statutes'], ['representative_id', 'Representative ID'], ['proof_of_address', 'Proof of address']],
};
const kycFor = (req) => KYC[(req.apiUser.account_type || req.apiUser.role) === 'company' ? 'company' : 'individual'];
const KYC_ALIAS = { id: 'national_id', national: 'national_id', nationalid: 'national_id', passport: 'national_id', national_id_or_passport: 'national_id', id_card: 'national_id', address: 'proof_of_address', proofofaddress: 'proof_of_address', utility_bill: 'proof_of_address', rccm: 'rccm_certificate', nif: 'nif_certificate', statutes: 'company_statutes', rep_id: 'representative_id' };
const kycType = (v) => { const s = str(v).toLowerCase().replace(/[\s-]+/g, '_'); return KYC_ALIAS[s] || s; };
const LABELS = Object.fromEntries([...KYC.individual, ...KYC.company]);
/** Mobile-friendly document shape: several aliases so the app never renders "null ()". */
const kycShape = (d) => d && { ...d, name: LABELS[d.doc_type] || d.doc_type, label: LABELS[d.doc_type] || d.doc_type, type: d.doc_type, file_name: d.original_name, filename: d.original_name, file_size: d.size, status: d.status };
async function kycStatus(req, c) {
  const docs = await q('SELECT id, doc_type, status, reject_reason, expires_on, original_name, uploaded_on FROM customer_documents WHERE customer_id=:c AND deleted_at IS NULL AND file_path IS NOT NULL', { c: c.id });
  return kycFor(req).map(([id, name]) => { const d = docs.find((x) => x.doc_type === id); return { id, name, required: true, document: d ? { id: d.id, status: d.status, reject_reason: d.reject_reason, expires_on: d.expires_on, file_name: d.original_name, uploaded_on: d.uploaded_on } : null }; });
}

const AVATAR_DIR = () => path.join(config.paths.storage, 'app', 'public', 'avatars');

module.exports = {
  /** Multipart profile photo upload (field `photo` or `file`; jpg/png/webp, max 5 MB). */
  uploadPhoto: wrap(async (req, res, c) => {
    const files = (Array.isArray(req.files) ? req.files : []).filter((f) => ['photo', 'file', 'image', 'avatar'].includes(f.fieldname));
    if (!files.length) throw E('photo', 'Choose a photo to upload (send multipart/form-data with a "photo" file).');
    const f = files[0]; const ext = EXT[path.extname(f.originalname || '').slice(1).toLowerCase()];
    if (!ext || !['jpg', 'png', 'webp'].includes(ext)) throw E('photo', 'Only jpg, png or webp images are accepted.');
    if (!f.size || !TYPES[ext][1](f.buffer)) throw E('photo', 'The file is not a valid image.');
    if (f.size > 5 * 1024 * 1024) throw E('photo', 'The image must be 5 MB or smaller.');
    const name = `${c.id}-${crypto.randomBytes(12).toString('hex')}.${ext}`;
    fs.mkdirSync(AVATAR_DIR(), { recursive: true }); fs.writeFileSync(path.join(AVATAR_DIR(), name), f.buffer);
    const url = `${req.protocol}://${req.get('host')}/api/v1/avatars/${name}`;
    const prev = await one("SELECT id, data FROM customer_records WHERE customer_id=:c AND kind='profile_photo' AND deleted_at IS NULL ORDER BY id DESC LIMIT 1", { c: c.id });
    const data = { ...parse(prev && prev.data), url, photo_url: url, photo: url }; const t = new Date();
    if (prev) await run('UPDATE customer_records SET data=:d, updated_at=:t WHERE id=:i', { d: JSON.stringify(data), t, i: prev.id });
    else await run("INSERT INTO customer_records (customer_id, kind, data, created_at, updated_at) VALUES (:c,'profile_photo',:d,:t,:t)", { c: c.id, d: JSON.stringify(data), t });
    ok(res, data, 'Photo saved.');
  }),

  avatar: async (req, res) => {
    const n = String(req.params.file || ''); if (!/^\d+-[a-f0-9]{24}\.(jpg|png|webp)$/.test(n)) throw new ApiError(404, 'Not found.');
    const p = path.join(AVATAR_DIR(), n); if (!fs.existsSync(p)) throw new ApiError(404, 'Not found.');
    res.type(path.extname(n).slice(1)).set('Cache-Control', 'public, max-age=86400').send(fs.readFileSync(p));
  },

  kycRequirements: wrap(async (req, res, c) => ok(res, { account_type: (req.apiUser.account_type || req.apiUser.role) === 'company' ? 'company' : 'individual', requirements: await kycStatus(req, c) })),

  kycDocuments: wrap(async (req, res, c) => {
    const docs = await q('SELECT id, doc_type, status, reject_reason, expires_on, original_name, size, uploaded_on, created_at, updated_at FROM customer_documents WHERE customer_id=:c AND deleted_at IS NULL AND file_path IS NOT NULL ORDER BY id DESC', { c: c.id });
    ok(res, docs.map(kycShape));
  }),

  uploadKyc: wrap(async (req, res, c) => {
    const type = kycType((req.body || {}).doc_type); if (!kycFor(req).some(([id]) => id === type)) throw E('doc_type', `The doc_type must be one of: ${kycFor(req).map(([id]) => id).join(', ')}.`);
    const exp = str(req.body.expires_on); if (exp && (!/^\d{4}-\d{2}-\d{2}$/.test(exp) || Number.isNaN(Date.parse(exp)) || exp <= today())) throw E('expires_on', 'The expiry date must be a valid future date (YYYY-MM-DD).');
    const [f] = takeFiles(req, ['pdf', 'jpg', 'png']);
    if (await one("SELECT id FROM customer_documents WHERE customer_id=:c AND doc_type=:t AND deleted_at IS NULL AND file_path IS NOT NULL AND status<>'Rejected'", { c: c.id, t: type })) throw conflict('A document of this type already exists; use replace.');
    const rel = store(`kyc/${c.id}`, f); const t = new Date();
    await run("INSERT INTO customer_documents (doc_type, customer_id, uploaded_on, expires_on, file_path, original_name, mime, size, status, created_at, updated_at) VALUES (:ty,:c,:u,:e,:p,:n,:m,:s,'Pending',:t,:t)", { ty: type, c: c.id, u: today(), e: exp || null, p: rel, n: f.name, m: f.mime, s: f.size, t });
    ok(res, kycShape(await one('SELECT id, doc_type, status, expires_on, original_name, size FROM customer_documents WHERE customer_id=:c ORDER BY id DESC LIMIT 1', { c: c.id })), 'Document uploaded.', 201);
  }),

  replaceKyc: wrap(async (req, res, c) => {
    const d = await one('SELECT * FROM customer_documents WHERE id=:i AND customer_id=:c AND deleted_at IS NULL AND file_path IS NOT NULL', { i: idOf(req), c: c.id }); if (!d) throw new ApiError(404, 'Document not found.');
    if (d.status === 'Verified') throw conflict('A verified document cannot be replaced; contact support.');
    const exp = str((req.body || {}).expires_on); if (exp && (!/^\d{4}-\d{2}-\d{2}$/.test(exp) || Number.isNaN(Date.parse(exp)) || exp <= today())) throw E('expires_on', 'The expiry date must be a valid future date (YYYY-MM-DD).');
    const [f] = takeFiles(req, ['pdf', 'jpg', 'png']); const rel = store(`kyc/${c.id}`, f); unlink(d.file_path);
    await run("UPDATE customer_documents SET file_path=:p, original_name=:n, mime=:m, size=:s, status='Pending', reject_reason=NULL, uploaded_on=:u, expires_on=:e, updated_at=:t WHERE id=:i", { p: rel, n: f.name, m: f.mime, s: f.size, u: today(), e: exp || d.expires_on || null, t: new Date(), i: d.id });
    await run("UPDATE customers SET kyc_status='Pending', updated_at=:t WHERE id=:i AND kyc_status='Rejected'", { t: new Date(), i: c.id });
    ok(res, kycShape(await one('SELECT id, doc_type, status, expires_on, original_name, size FROM customer_documents WHERE id=:i', { i: d.id })), 'Document replaced.');
  }),

  deleteKyc: wrap(async (req, res, c) => {
    const d = await one('SELECT * FROM customer_documents WHERE id=:i AND customer_id=:c AND deleted_at IS NULL AND file_path IS NOT NULL', { i: idOf(req), c: c.id }); if (!d) throw new ApiError(404, 'Document not found.');
    if (d.status === 'Verified') throw conflict('A verified document cannot be deleted; contact support.');
    unlink(d.file_path); await run('UPDATE customer_documents SET deleted_at=:t, file_path=NULL WHERE id=:i', { t: new Date(), i: d.id }); ok(res, {}, 'Document deleted.');
  }),

  verification: wrap(async (req, res, c) => {
    const items = await kycStatus(req, c); const missing = items.filter((i) => !i.document).map((i) => i.id); const rejected = items.filter((i) => i.document && i.document.status === 'Rejected').map((i) => i.id);
    const documents = (await q('SELECT id, doc_type, status, reject_reason, expires_on, original_name, size, uploaded_on FROM customer_documents WHERE customer_id=:c AND deleted_at IS NULL AND file_path IS NOT NULL ORDER BY id DESC', { c: c.id })).map(kycShape);
    ok(res, { kyc_status: c.kyc_status, documents, requirements: items, missing, rejected, can_resubmit: c.kyc_status === 'Rejected' || rejected.length > 0 });
  }),

  resubmit: wrap(async (req, res, c) => {
    const items = await kycStatus(req, c); const rejected = items.filter((i) => i.document && i.document.status === 'Rejected').map((i) => i.id); const missing = items.filter((i) => !i.document).map((i) => i.id);
    if (c.kyc_status !== 'Rejected' && !rejected.length) throw conflict('Nothing to resubmit: your verification has not been rejected.');
    if (rejected.length) throw new ApiError(422, 'Replace the rejected documents first.', { documents: rejected.map((r) => `Replace ${r}.`) });
    if (missing.length) throw new ApiError(422, 'Upload all required documents first.', { documents: missing.map((r) => `Upload ${r}.`) });
    await run("UPDATE customers SET kyc_status='Pending', updated_at=:t WHERE id=:i", { t: new Date(), i: c.id }); ok(res, { kyc_status: 'Pending' }, 'Documents resubmitted for review.');
  }),

  // ── draft files ──
  draftPhotos: wrap(async (req, res, c) => saveDraftFiles(req, res, c, 'photo')),
  draftDocuments: wrap(async (req, res, c) => saveDraftFiles(req, res, c, 'document')),
  draftComplianceDocuments: wrap(async (req, res, c) => saveDraftFiles(req, res, c, 'compliance')),

  // ── shipment documents / downloads ──
  shipmentDocuments: wrap(async (req, res, c) => {
    const s = await one('SELECT * FROM shipments WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idOf(req), c: c.id }); if (!s) throw new ApiError(404, 'Shipment not found.');
    // every item has the same keys (null when unknown): id, name, type, file_name, mime_type, size, created_at; the proof of delivery also carries who received it and when
    const item = (o) => ({ file_name: null, mime_type: null, size: null, created_at: null, ...o });
    const iso = (v) => { if (!v) return null; const d = new Date(v); return Number.isNaN(d.getTime()) ? null : d.toISOString(); };
    const docs = [];
    if (s.pod_path) {
      const f = await one("SELECT original_name, mime, size, created_at FROM shipment_documents WHERE shipment_id=:i AND doc_type='Proof of Delivery' ORDER BY id DESC", { i: s.id }).catch(() => null);
      const p = await one('SELECT receiver_name, receiver_phone, delivered_at FROM shipment_proof_of_deliveries WHERE shipment_id=:i ORDER BY id DESC', { i: s.id }).catch(() => null);
      docs.push(item({ id: `pod-${s.id}`, name: 'Proof of delivery', type: 'pod', file_name: f ? f.original_name : null, mime_type: f ? f.mime : (/\.pdf$/i.test(s.pod_path) ? 'application/pdf' : null), size: f && f.size != null ? Number(f.size) : null, created_at: iso(f ? f.created_at : s.delivered_at),
        receiver_name: s.receiver_name || (p && p.receiver_name) || null, receiver_phone: s.receiver_phone || (p && p.receiver_phone) || null, delivered_at: iso(s.delivered_at || (p && p.delivered_at)) }));
    }
    if (s.booking_id) { const b = await one('SELECT id, number, created_at FROM bookings WHERE id=:i', { i: s.booking_id }); if (b) docs.push(item({ id: `booking-${b.id}`, name: `Booking ${b.number}`, type: 'booking_pdf', mime_type: 'application/pdf', created_at: iso(b.created_at) })); }
    const inv = await one('SELECT id, number, created_at FROM invoices WHERE shipment_id=:i AND customer_id=:c AND deleted_at IS NULL', { i: s.id, c: c.id }); if (inv) docs.push(item({ id: `invoice-${inv.id}`, name: `Invoice ${inv.number}`, type: 'invoice_pdf', mime_type: 'application/pdf', created_at: iso(inv.created_at) }));
    if (s.booking_id) for (const f of await q('SELECT f.* FROM draft_files f JOIN booking_drafts d ON d.id=f.draft_id WHERE d.booking_id=:b', { b: s.booking_id })) docs.push(item({ id: `file-${f.id}`, name: f.original_name, type: f.doc_type || f.kind, file_name: f.original_name, mime_type: f.mime || f.mime_type || null, size: f.size != null ? Number(f.size) : null, created_at: iso(f.created_at) }));
    ok(res, docs);
  }),

  /** GET /customer/documents - every downloadable file for this customer (KYC uploads, POD, booking/invoice/quote PDFs). */
  documents: wrap(async (req, res, c) => {
    const kyc = await q('SELECT id, doc_type, original_name, created_at FROM customer_documents WHERE customer_id=:c AND deleted_at IS NULL AND file_path IS NOT NULL ORDER BY id DESC', { c: c.id }).catch(() => []);
    const pod = await q("SELECT id, number, delivered_at created_at FROM shipments WHERE customer_id=:c AND deleted_at IS NULL AND pod_path IS NOT NULL ORDER BY id DESC", { c: c.id });
    const bk = await q('SELECT id, number, created_at FROM bookings WHERE customer_id=:c AND deleted_at IS NULL ORDER BY id DESC LIMIT 50', { c: c.id });
    const inv = await q('SELECT id, number, created_at FROM invoices WHERE customer_id=:c AND deleted_at IS NULL ORDER BY id DESC LIMIT 50', { c: c.id });
    const qt = await q('SELECT id, number, created_at FROM quotations WHERE customer_id=:c AND deleted_at IS NULL ORDER BY id DESC LIMIT 50', { c: c.id });
    const row = (kind, r, name, type) => ({ id: `${kind}-${r.id}`, type, name, created_at: r.created_at });
    const items = [...kyc.map((r) => row('kyc', r, r.original_name || r.doc_type, 'kyc')), ...pod.map((r) => row('pod', r, `POD ${r.number}`, 'proof_of_delivery')), ...bk.map((r) => row('booking', r, `Booking ${r.number}`, 'booking')), ...inv.map((r) => row('invoice', r, `Invoice ${r.number}`, 'invoice')), ...qt.map((r) => row('quote', r, `Quote ${r.number}`, 'quote'))];
    ok(res, items.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))));
  }),

  bookingDownloadUrl: wrap(async (req, res, c) => { const b = await one('SELECT id FROM bookings WHERE id=:i AND customer_id=:c AND deleted_at IS NULL', { i: idOf(req), c: c.id }); if (!b) throw new ApiError(404, 'Booking not found.'); ok(res, { document_id: `booking-${b.id}`, ...link(req, `booking-${b.id}`) }); }),

  documentDownloadUrl: wrap(async (req, res, c) => { const d = await resolve(c, req.params.id); if (!d) throw new ApiError(404, 'Document not found.'); ok(res, { document_id: req.params.id, name: d.name, ...link(req, req.params.id) }); }),

  shareDocuments: wrap(async (req, res, c) => {
    const b = req.body || {}; const ids = Array.isArray(b.document_ids) ? [...new Set(b.document_ids.map(String))] : [];
    if (!ids.length || ids.length > 10) throw E('document_ids', 'Provide between 1 and 10 document ids.');
    const hours = b.expires_in_hours === undefined ? 72 : Number(b.expires_in_hours); if (!(hours >= 1 && hours <= 168)) throw E('expires_in_hours', 'The expiry must be between 1 and 168 hours.');
    const out = []; for (const id of ids) { const d = await resolve(c, id); if (!d) throw E('document_ids', `Document ${id} not found.`); out.push({ document_id: id, name: d.name, ...link(req, id, hours * 3600) }); }
    ok(res, { links: out }, 'Share links created.');
  }),

  /** Public (signed) download. */
  async download(req, res) {
    const [body, sig] = String(req.params.token).split('.');
    const bad = () => new ApiError(403, 'This link is invalid or has expired.', {}, 'FORBIDDEN');
    if (!body || !sig || sig.length !== sign(body).length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(sign(body)))) throw bad();
    const [docId, exp] = Buffer.from(body, 'base64url').toString().split('|'); if (!(Number(exp) > Date.now() / 1000)) throw bad();
    const [kind, raw] = docId.split('-'); let owner;
    if (kind === 'kyc') owner = await one('SELECT customer_id c FROM customer_documents WHERE id=:i', { i: raw });
    else if (kind === 'file') owner = await one('SELECT d.customer_id c FROM draft_files f JOIN booking_drafts d ON d.id=f.draft_id WHERE f.id=:i', { i: raw });
    else if (kind === 'pod') owner = await one('SELECT customer_id c FROM shipments WHERE id=:i', { i: raw });
    else if (kind === 'booking') owner = await one('SELECT customer_id c FROM bookings WHERE id=:i', { i: raw });
    else if (kind === 'quote') owner = await one('SELECT customer_id c FROM quotations WHERE id=:i', { i: raw });
    else if (kind === 'invoice') owner = await one('SELECT customer_id c FROM invoices WHERE id=:i', { i: raw });
    if (!owner) throw new ApiError(404, 'Document not found.');
    const cust = await one('SELECT * FROM customers WHERE id=:i', { i: owner.c }); const d = await resolve(cust, docId); if (!d) throw new ApiError(404, 'Document not found.');
    let buf; let mime = d.mime || 'application/octet-stream';
    if (d.pdf) buf = d.pdf();
    else { const abs = d.podPath ? path.join(config.paths.storage, 'app', 'private', d.podPath) : path.join(ROOT(), d.file); if (!fs.existsSync(abs)) throw new ApiError(404, 'The file is no longer available.'); buf = fs.readFileSync(abs); if (d.podPath) mime = { '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' }[path.extname(abs).toLowerCase()] || mime; }
    res.set({ 'Content-Type': mime, 'Content-Disposition': `attachment; filename="${String(d.name).replace(/[^\w.\-]/g, '_')}"`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' });
    res.send(buf);
  },
};

async function saveDraftFiles(req, res, c, kind) {
  const id = idOf(req); const d = await one('SELECT * FROM booking_drafts WHERE id=:i AND customer_id=:c', { i: id, c: c.id }); if (!d) throw new ApiError(404, 'Draft not found.');
  if (d.status !== 'Draft') throw conflict('This booking has already been submitted.');
  const data = parse(d.data); const svc = data.route && CATALOGUE.find((s) => s.id === data.route.service);
  let docType = null; const quoteOnly = !!(svc && ['project_heavy', 'specialized_hazardous', 'bulk'].includes(svc.id));
  const COMPLIANCE = quoteOnly ? require('./BookingFlowController').META['compliance-documents'].map((x) => x.id) : [];   // un_classification, msds, ... for the quote-only services
  if (kind === 'document' || kind === 'compliance') {
    docType = str((req.body || {}).doc_type); const allowed = kind === 'compliance' ? COMPLIANCE : [...R.documentsFor(svc ? svc.group : 'domestic').map((x) => x.id), ...COMPLIANCE];
    if (!allowed.length) throw conflict('Compliance documents apply to Project & Heavy, Specialised & Hazardous and Bulk bookings only.');
    if (!allowed.includes(docType)) throw E('doc_type', `The doc_type must be one of: ${allowed.join(', ')}.`);
  }
  if (kind === 'photo' && !(Array.isArray(req.files) && req.files.length)) {   // photos are optional: an empty upload is not an error, it just returns the current photos
    const cur = await q("SELECT id, kind, doc_type, original_name, mime, size FROM draft_files WHERE draft_id=:d AND kind='photo' ORDER BY id", { d: id });
    return ok(res, cur, 'No photos sent. Photos are optional.');
  }
  const files = takeFiles(req, kind === 'photo' ? ['jpg', 'png', 'webp'] : ['pdf', 'jpg', 'png'], kind === 'photo' ? 'photos' : 'file');
  if (kind === 'photo') { const [{ n }] = await q("SELECT COUNT(*) n FROM draft_files WHERE draft_id=:d AND kind='photo'", { d: id }); if (num(n) + files.length > 8) throw E('photos', 'A booking can have at most 8 photos.'); }
  const t = new Date(); const saved = [];
  for (const f of files) {
    const rel = store(`drafts/${id}`, f);
    await run('INSERT INTO draft_files (draft_id, kind, doc_type, path, original_name, mime, size, created_at, updated_at) VALUES (:d,:k,:dt,:p,:n,:m,:s,:t,:t)', { d: id, k: kind, dt: docType, p: rel, n: f.name, m: f.mime, s: f.size, t });
    saved.push(await one('SELECT id, kind, doc_type, original_name, mime, size FROM draft_files WHERE draft_id=:d ORDER BY id DESC LIMIT 1', { d: id }));
  }
  if (COMPLIANCE.includes(docType)) {   // an uploaded compliance document counts as confirmed in the draft's specialized / hazardous section
    const cur = parse((await one('SELECT data FROM booking_drafts WHERE id=:i', { i: id })).data);
    for (const key of ['specialized', 'hazardous']) { const sec = cur[key] || (key === 'specialized' && svc.id === 'specialized_hazardous' ? {} : null); if (sec) cur[key] = { ...sec, compliance_documents: [...new Set([...(sec.compliance_documents || []), docType])] }; }
    await run('UPDATE booking_drafts SET data=:j, updated_at=:t WHERE id=:i', { j: JSON.stringify(cur), t, i: id });
  }
  ok(res, saved, kind === 'photo' ? 'Photos uploaded.' : 'Document uploaded.', 201);
}
Object.assign(module.exports, { takeFiles, store, unlink, ROOT, resolveFile: (rel) => path.join(ROOT(), rel) });

module.exports.link = link;
