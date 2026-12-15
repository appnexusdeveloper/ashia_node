'use strict';
/**
 * Support & Claims shared kit: SQL helpers, permissions, settings + SLA calendar, activity/audit trail, party notifications (reusing the
 * existing Notifier for customers and the app notification records for drivers / transporters) and attachment storage.
 */
const fs = require('node:fs'); const path = require('node:path'); const crypto = require('node:crypto');
const U = require('../../finance/util');
const config = require('../../config');
const { sequelize } = require('../../models');

const { q, one, ex: x, ins, upd, tx } = U;
const err = (status, message, errors) => Object.assign(new Error(message), { status, errors });
const s = (v) => (v == null ? null : (String(v).trim() || null));
const num = (v) => { if (v === undefined || v === null || v === '') return null; const n = Number(String(v).replace(/,/g, '')); return Number.isFinite(n) ? n : NaN; };
const money = (v) => Math.round(Number(v || 0) * 100) / 100;
const today = () => new Date().toISOString().slice(0, 10);
const D = (v) => { if (!v) return null; const d = v instanceof Date ? v : new Date(String(v).replace(' ', 'T').replace(/ \+00:00$/, 'Z')); return Number.isNaN(d.getTime()) ? null : d; };
const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !Number.isNaN(Date.parse(v));
const pageOf = (qs, def = 25) => { const per = Math.min(5000, Math.max(1, parseInt(qs.per_page, 10) || def)); const p = Math.max(1, parseInt(qs.page, 10) || 1); return { per, p, off: (p - 1) * per }; };
const pick = (v, label, allowed, def) => { const t = s(v); if (t === null) { if (def !== undefined) return def; throw err(422, `${label} is required.`, { [label.toLowerCase()]: 'Required.' }); } const hit = allowed.find((a) => a.toLowerCase() === t.toLowerCase()); if (!hit) throw err(422, `${label} must be one of: ${allowed.join(', ')}.`, { [label.toLowerCase()]: 'Invalid.' }); return hit; };
const parse = (v) => { if (v == null || typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return null; } };

/* ── permissions (backend-enforced) ── */
const PERMS = ['view', 'dashboard', 'ticket_create', 'ticket_edit', 'ticket_assign', 'ticket_reply', 'ticket_close', 'complaint_manage', 'claim_manage', 'claim_investigate', 'claim_approve', 'refund_create', 'refund_verify', 'refund_approve', 'refund_process', 'escalation_manage', 'resolution_approve', 'export', 'settings'];
const ROLE = {
  super_admin: PERMS,
  support_lead: ['view', 'dashboard', 'ticket_create', 'ticket_edit', 'ticket_assign', 'ticket_reply', 'ticket_close', 'complaint_manage', 'claim_manage', 'claim_investigate', 'refund_create', 'escalation_manage', 'resolution_approve', 'export', 'settings'],
  support_agent: ['view', 'dashboard', 'ticket_create', 'ticket_edit', 'ticket_reply', 'complaint_manage', 'claim_manage', 'claim_investigate', 'refund_create', 'escalation_manage'],
  operations_manager: ['view', 'dashboard', 'ticket_edit', 'ticket_assign', 'ticket_reply', 'complaint_manage', 'claim_investigate', 'escalation_manage', 'resolution_approve', 'export'],
  finance_manager: ['view', 'dashboard', 'claim_approve', 'refund_verify', 'refund_approve', 'refund_process', 'export'],
  auditor: ['view', 'dashboard', 'export'],
};
const roleOf = (u) => (u && u.role !== undefined && u.role !== null ? u.role : 'super_admin');
const perms = (u) => (u && u.is_active !== false ? ROLE[roleOf(u)] || [] : []);
const can = (u, p) => perms(u).includes(p);
const need = (u, p) => { if (!can(u, p)) throw err(403, 'You do not have permission to do this.'); };
const A = (u) => ({ type: 'staff', id: u ? u.id : null, name: u ? (u.name || u.email) : 'System' });
const SYSTEM = { type: 'system', id: null, name: 'System' };
/** Staff bound to a branch (and not head office roles) only see their branch or their own cases. */
const scopeSql = (u, alias, ownerCols) => {
  if (!u || ['super_admin', 'finance_manager', 'auditor'].includes(roleOf(u)) || !u.branch_id) return { sql: '', r: {} };
  return { sql: ` AND (${alias}.branch_id = :sc_b OR ${ownerCols.map((c) => `${alias}.${c} = :sc_u`).join(' OR ')})`, r: { sc_b: u.branch_id, sc_u: u.id } };
};

/* ── settings + business calendar ── */
let cache = { at: 0, v: null };
async function settings(fresh) {
  if (!fresh && cache.v && Date.now() - cache.at < 15000) return cache.v;
  const rows = await q('SELECT key, value FROM support_settings'); const o = {}; for (const r of rows) o[r.key] = r.value;
  const hm = (v, d) => { const m = /^(\d{1,2}):(\d{2})$/.exec(v || ''); return m ? Number(m[1]) * 60 + Number(m[2]) : d; };
  const v = {
    days: String(o.business_days || '1,2,3,4,5').split(',').map(Number), start: hm(o.business_start, 480), end: hm(o.business_end, 1080), off: Number(o.utc_offset_hours || 0), holidays: parse(o.holidays) || [], warn: Number(o.warn_at_percent || 80) / 100,
    levels: parse(o.escalation_levels) || [], refundLevels: parse(o.refund_levels) || [], emergencyLevel: Number(o.emergency_level || 3), reopenDays: Number(o.reopen_window_days || 30), raw: o,
  };
  cache = { at: Date.now(), v }; return v;
}
const resetSettings = () => { cache = { at: 0, v: null }; };
/** Add working minutes on the configured business calendar (days, hours, holidays, UTC offset). */
function addBusiness(start, minutes, cfg) {
  const OFF = cfg.off * 3600000; let t = new Date(start.getTime() + OFF); let left = minutes;
  for (let guard = 0; guard < 800 && left > 0; guard++) {
    const ds = Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()); const ymd = new Date(ds).toISOString().slice(0, 10);
    const open = cfg.days.includes(new Date(ds).getUTCDay()) && !cfg.holidays.includes(ymd); const ws = ds + cfg.start * 60000; const we = ds + cfg.end * 60000;
    if (!open || t.getTime() >= we) { t = new Date(ds + 86400000 + cfg.start * 60000); continue; }
    if (t.getTime() < ws) t = new Date(ws);
    const avail = (we - t.getTime()) / 60000;
    if (left <= avail) { t = new Date(t.getTime() + left * 60000); left = 0; } else { left -= avail; t = new Date(ds + 86400000 + cfg.start * 60000); }
  }
  return new Date(t.getTime() - OFF);
}
async function policyFor({ party_type, category, priority, branch_id }, t) {
  const rows = (await q('SELECT * FROM support_sla_policies WHERE active = :a AND priority = :p', { a: true, p: priority }, t))
    .filter((r) => (!r.party_type || r.party_type === party_type) && (!r.category || r.category === category) && (!r.branch_id || Number(r.branch_id) === Number(branch_id)));
  rows.sort((a, b) => ((b.category ? 4 : 0) + (b.party_type ? 2 : 0) + (b.branch_id ? 1 : 0)) - ((a.category ? 4 : 0) + (a.party_type ? 2 : 0) + (a.branch_id ? 1 : 0)));
  return rows[0] || null;
}
/** SLA deadlines for a ticket created/re-prioritised at `from`. */
async function slaFor(t, from, tr) {
  const cfg = await settings(); const pol = await policyFor(t, tr);
  const fr = pol ? pol.first_response_minutes : 240; const rs = pol ? pol.resolution_minutes : 4320; const biz = pol ? !!Number(pol.business_hours) : true;
  const at = (m) => (biz ? addBusiness(from, m, cfg) : new Date(from.getTime() + m * 60000));
  return { policy: pol, first_response_due_at: at(fr), due_at: at(rs) };
}

/* ── history / audit ── */
async function log(entity, id, action, o = {}, t) {
  const a = o.actor || SYSTEM;
  await ins('support_activities', { entity, entity_id: id, action, from_status: o.from || null, to_status: o.to || null, detail: o.detail ? String(o.detail).slice(0, 4000) : null, meta: o.meta ? JSON.stringify(o.meta) : null,
    visibility: o.visibility || 'internal', actor_type: a.type, actor_id: a.id || null, actor_name: a.name || null, sensitive: !!o.sensitive }, t);
}
const activities = (entity, id, { internal = true } = {}) => q(`SELECT id, action, from_status, to_status, detail, actor_type, actor_id, actor_name, visibility, created_at FROM support_activities WHERE entity = :e AND entity_id = :i ${internal ? '' : "AND visibility = 'public'"} ORDER BY id`, { e: entity, i: id });

/* ── notify the party behind a record (customer app / driver app / transporter app). Never blocks the business action. ── */
async function notifyParty(rec, type, title, body, data = {}) {
  try {
    const d = { ...data };
    const party = rec.party_type || 'customer';
    if (party === 'customer' || (!rec.party_type && rec.customer_id)) { if (rec.customer_id) await require('../Notifier').notify(rec.customer_id, data.kind || 'ticket', title, body, d); return; }
    const payload = JSON.stringify({ type: 'support', title, body, event: type, ...d });
    if (party === 'driver' && rec.driver_id) await ins('driver_records', { driver_id: rec.driver_id, dispatch_id: null, kind: 'notification', status: 'unread', ref: null, data: payload });
    if (party === 'transporter' && rec.transporter_id) await ins('partner_records', { transporter_id: rec.transporter_id, scope: null, ref_id: null, kind: 'notification', status: 'unread', ref: null, data: payload });
  } catch (e) { /* notifications are best effort */ }
}

/* ── attachments ── */
const EXTS = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', mp4: 'video/mp4', mov: 'video/quicktime', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', csv: 'text/csv', txt: 'text/plain' };
const SIG = { pdf: (b) => b.slice(0, 4).toString() === '%PDF', png: (b) => b.slice(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])), jpg: (b) => b[0] === 0xff && b[1] === 0xd8, jpeg: (b) => b[0] === 0xff && b[1] === 0xd8, webp: (b) => b.slice(0, 4).toString() === 'RIFF', mp4: (b) => b.slice(4, 8).toString() === 'ftyp', mov: (b) => b.slice(4, 8).toString() === 'ftyp', docx: (b) => b.slice(0, 2).toString() === 'PK', xlsx: (b) => b.slice(0, 2).toString() === 'PK' };
const KINDS = ['photo', 'video', 'inspection_report', 'proof_of_value', 'document', 'evidence'];
const ROOT = () => path.join(config.paths.storage, 'app', 'private', 'support');
/** Validates and stores multipart files (req.files, multer memory) and records them against an entity. Returns the rows. */
async function saveFiles(files, { entity, id, kind = 'document', visibility = 'public', uploader, message_id = null, optional = false }, t) {
  const fl = (Array.isArray(files) ? files : []).filter((f) => f && f.buffer);
  if (!fl.length) { if (optional) return []; throw err(422, 'Attach at least one file (send multipart/form-data).', { file: 'Required.' }); }
  if (fl.length > 10) throw err(422, 'At most 10 files can be uploaded at once.', { file: 'Too many files.' });
  const out = [];
  for (const f of fl) {
    const ext = path.extname(f.originalname || '').slice(1).toLowerCase();
    if (!EXTS[ext]) throw err(422, `Files of type .${ext || '?'} are not accepted (allowed: ${Object.keys(EXTS).join(', ')}).`, { file: 'Unsupported type.' });
    if (!f.size || (SIG[ext] && !SIG[ext](f.buffer))) throw err(422, 'The file is empty or its content does not match its type.', { file: 'Invalid file.' });
    const k = KINDS.includes(f.fieldname) ? f.fieldname : (ext === 'mp4' || ext === 'mov' ? 'video' : (['png', 'jpg', 'jpeg', 'webp'].includes(ext) ? 'photo' : kind));
    const rel = path.join(entity, String(id), `${crypto.randomBytes(10).toString('hex')}.${ext}`); const abs = path.join(ROOT(), rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, f.buffer);
    const rid = await ins('support_attachments', { entity, entity_id: id, message_id, kind: kind === 'document' ? k : kind, filename: path.basename(f.originalname).slice(0, 180), path: rel.replace(/\\/g, '/'), mime: EXTS[ext], size: f.size, visibility, uploader_type: uploader.type, uploader_id: uploader.id || null }, t);
    out.push({ id: rid, filename: path.basename(f.originalname), kind: kind === 'document' ? k : kind, size: f.size });
  }
  return out;
}
const attachmentsOf = (entity, id, { internal = true } = {}) => q(`SELECT id, entity, entity_id, message_id, kind, filename, mime, size, visibility, uploader_type, uploader_id, created_at FROM support_attachments WHERE entity = :e AND entity_id = :i ${internal ? '' : "AND visibility = 'public'"} ORDER BY id`, { e: entity, i: id });
async function attachmentFile(id) {
  const a = await one('SELECT * FROM support_attachments WHERE id = :i', { i: id }); if (!a) throw err(404, 'File not found.');
  const abs = path.join(ROOT(), a.path); if (!abs.startsWith(ROOT()) || !fs.existsSync(abs)) throw err(404, 'File not found.');
  return { row: a, abs };
}

/** Customer-safe sequential number: PREFIX-YYMM-000123 (made unique by the row id). */
const numberFor = (prefix, id) => `${prefix}-${String(new Date().getUTCFullYear()).slice(2)}${String(new Date().getUTCMonth() + 1).padStart(2, '0')}-${String(id).padStart(6, '0')}`;
async function newRow(table, prefix, row, t) { const id = await ins(table, { ...row, number: 'TMP' + crypto.randomBytes(6).toString('hex') }, t); await upd(table, id, { number: numberFor(prefix, id) }, t); return id; }
const inList = (arr) => arr.map((a) => `'${String(a).replace(/'/g, "''")}'`).join(',');

module.exports = { U, q, x, one, ins, upd, tx, err, s, num, money, today, D, isDay, pageOf, pick, parse, PERMS, ROLE, roleOf, perms, can, need, A, SYSTEM, scopeSql, settings, resetSettings, addBusiness, policyFor, slaFor, log, activities, notifyParty, saveFiles, attachmentsOf, attachmentFile, numberFor, newRow, inList, sequelize, KINDS };
