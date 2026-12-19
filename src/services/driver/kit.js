'use strict';
/** Shared helpers for Driver Administration: SQL access, validation, files, audit, permissions, settings, notifications. */
const fs = require('node:fs'); const path = require('node:path'); const crypto = require('node:crypto');
const { sequelize } = require('../../models');
const { HttpError } = require('../../utils/HttpError');

const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const nz = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim());
const ts = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (n, from) => new Date((from ? new Date(from) : new Date()).getTime() + n * 864e5).toISOString().slice(0, 10);
const ymd = (v) => (v ? (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10) : null);
const dateOk = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '') && !Number.isNaN(Date.parse(v));
const bad = (m, s = 422, errors) => { const e = new HttpError(s, m); if (errors) e.errors = errors; throw e; };
const invalid = (errors) => bad('Please correct the highlighted fields.', 422, errors);
const AGG = new Set(['n', 'total', 'c']);
const norm = (r) => { for (const k of Object.keys(r)) if (AGG.has(k) && typeof r[k] === 'string' && r[k] !== '' && !Number.isNaN(Number(r[k]))) r[k] = Number(r[k]); return r; };
const q = async (sql, r = {}, t) => (await sequelize.query(sql, { replacements: r, type: 'SELECT', transaction: t })).map(norm);
const one = async (sql, r, t) => (await q(sql, r, t))[0] || null;
const run = (sql, r = {}, t) => sequelize.query(sql, { replacements: r, transaction: t });
const insert = async (table, row, t) => {
  row = { created_at: ts(), updated_at: ts(), ...row }; const k = Object.keys(row); await run(`INSERT INTO ${table} (${k.join(',')}) VALUES (${k.map((x) => ':' + x).join(',')})`, row, t);
  return Number((await one(`SELECT MAX(id) AS n FROM ${table}`, {}, t)).n);
};
const update = (table, id, row, t) => { const k = Object.keys(row); return run(`UPDATE ${table} SET ${k.map((x) => `${x}=:${x}`).join(',')}, updated_at=:__ts WHERE id=:__id`, { ...row, __id: id, __ts: ts() }, t); };
const tx = (fn) => sequelize.transaction(fn);
const stamp = () => ({ created_at: ts(), updated_at: ts() });
const like = (s) => `%${String(s).toLowerCase().replace(/[%_\\]/g, '')}%`;
const paged = (qs, d = 10) => { const size = Math.min(200, Math.max(1, num(qs.size, d))); const page = Math.max(1, num(qs.page, 1)); return { size, page, off: (page - 1) * size }; };
const pageOf = (all, qs, d = 10) => { const { size, page, off } = paged(qs, d); return { rows: all.slice(off, off + size), total: all.length, page, size, pages: Math.max(1, Math.ceil(all.length / size)) }; };
const sortRows = (rows, qs, allowed, def) => { const key = allowed.includes(qs.sort) ? qs.sort : def; const dir = qs.dir === 'desc' ? -1 : 1; return rows.sort((a, b) => { const x = a[key] == null ? '' : a[key]; const y = b[key] == null ? '' : b[key]; return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true })) * dir; }); };

// ───────── audit
async function audit(user, driverId, entity, entityId, action, detail, o = {}, t) {
  await run('INSERT INTO driver_audit_logs (driver_id, entity, entity_id, action, detail, old_values, new_values, user_id, user_name, ip_address, created_at, updated_at) VALUES (:d,:e,:i,:a,:de,:o,:n,:u,:un,:ip,:at,:at)', {
    d: driverId || null, e: entity, i: entityId || null, a: action, de: detail ? String(detail).slice(0, 500) : null, o: o.old ? JSON.stringify(o.old) : null, n: o.new ? JSON.stringify(o.new) : null, u: user && user.id ? user.id : null, un: user ? user.name || null : 'System', ip: user && user.ip ? user.ip : null, at: ts(),
  }, t);
}
const diff = (old, now, keys) => { const o = {}; const n = {}; for (const k of keys) if (String(old[k] == null ? '' : old[k]) !== String(now[k] == null ? '' : now[k])) { o[k] = old[k]; n[k] = now[k]; } return { old: o, new: n, changed: Object.keys(n).length > 0 }; };
async function nextNo(prefix, table, col, t) { const n = Number((await one(`SELECT COUNT(*) AS n FROM ${table}`, {}, t)).n) + 1; let no; let i = n; do { no = `${prefix}-${new Date().getFullYear()}-${String(i).padStart(5, '0')}`; i++; } while (await one(`SELECT id FROM ${table} WHERE ${col} = :v`, { v: no }, t)); return no; }

// ───────── files (private storage; served only through permission-checked routes)
const MIME = { 'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png' };
const DIR = path.join(__dirname, '../../../storage/driver-files');
function saveFile(file, label) {
  if (!file) return null;
  const ext = MIME[file.mimetype]; if (!ext) bad(`${label || 'File'}: unsupported type. Allowed: PDF, JPG, PNG.`, 422, { file: 'Allowed types: PDF, JPG, PNG.' });
  if (file.size > 10 * 1024 * 1024) bad(`${label || 'File'} is larger than 10 MB.`);
  fs.mkdirSync(DIR, { recursive: true }); const name = crypto.randomBytes(16).toString('hex') + ext; fs.writeFileSync(path.join(DIR, name), file.buffer);
  return { path: name, filename: String(file.originalname || 'file').replace(/[^\w.\- ]/g, '_').slice(0, 200), mime: file.mimetype, size: file.size };
}
const filePath = (name) => { const f = path.join(DIR, path.basename(String(name || ''))); if (!name || !fs.existsSync(f)) bad('The file is missing from storage.', 404); return f; };
const pick = (files, name) => (files || []).find((f) => f.fieldname === name) || null;

// ───────── permissions (enforced on the backend for every API call)
const ALL = ['directory.view', 'driver.create', 'driver.edit', 'applications.review', 'applications.approve', 'applications.reject', 'employment.manage', 'compensation.view', 'licence.verify', 'documents.approve', 'documents.identity', 'availability.manage', 'assign', 'reassign', 'performance.view', 'safety.manage', 'suspend', 'reactivate', 'audit.view', 'settings.manage'];
const ROLE_PERMS = {
  super_admin: ALL,
  operations_manager: ALL.filter((p) => !['compensation.view', 'settings.manage'].includes(p)),
  dispatcher: ['directory.view', 'availability.manage', 'assign', 'reassign', 'performance.view'],
  hr_manager: ['directory.view', 'driver.create', 'driver.edit', 'applications.review', 'applications.approve', 'applications.reject', 'employment.manage', 'compensation.view', 'licence.verify', 'documents.approve', 'documents.identity', 'suspend', 'reactivate', 'performance.view', 'safety.manage', 'audit.view'],
  auditor: ['directory.view', 'performance.view', 'audit.view'],
  viewer: [],
};
const can = (u, p) => !!u && u.is_active !== false && (ROLE_PERMS[u.role || 'super_admin'] || []).includes(p);
const need = (u, p) => { if (!can(u, p)) bad('You do not have permission to do this.', 403); };

// ───────── settings (configurable scoring, alerts, rest rules)
const DEFAULTS = { licence_alert_days: 60, document_alert_days: 30, min_rest_hours: 4, max_daily_hours: 16, required_documents: ['Identity Proof', 'Medical Fitness Certificate'], score_weights: { safety: 40, on_time: 30, completion: 20, rating: 10 }, incident_penalty: { Low: 2, Medium: 5, High: 10, Critical: 20 }, score_window_days: 90 };
async function settings() { const r = await one("SELECT value FROM driver_settings WHERE key = 'config'"); let v = {}; try { v = JSON.parse((r && r.value) || '{}'); } catch (e) { v = {}; } return { ...DEFAULTS, ...v, score_weights: { ...DEFAULTS.score_weights, ...(v.score_weights || {}) }, incident_penalty: { ...DEFAULTS.incident_penalty, ...(v.incident_penalty || {}) } }; }
async function saveSettings(b, user) {
  const cur = await settings(); const n = { ...cur };
  for (const k of ['licence_alert_days', 'document_alert_days', 'min_rest_hours', 'max_daily_hours', 'score_window_days']) if (b[k] !== undefined) { const v = num(b[k], NaN); if (!Number.isFinite(v) || v < 0 || v > 3650) invalid({ [k]: 'Enter a number between 0 and 3650.' }); n[k] = v; }
  if (b.required_documents !== undefined) n.required_documents = (Array.isArray(b.required_documents) ? b.required_documents : String(b.required_documents).split(',')).map((x) => String(x).trim()).filter(Boolean);
  if (b.score_weights) { const w = {}; for (const k of Object.keys(DEFAULTS.score_weights)) { w[k] = num(b.score_weights[k], cur.score_weights[k]); if (w[k] < 0) invalid({ score_weights: 'Weights cannot be negative.' }); } n.score_weights = w; }
  if (b.incident_penalty) { const w = {}; for (const k of Object.keys(DEFAULTS.incident_penalty)) { w[k] = num(b.incident_penalty[k], cur.incident_penalty[k]); if (w[k] < 0) invalid({ incident_penalty: 'Penalties cannot be negative.' }); } n.incident_penalty = w; }
  await run("DELETE FROM driver_settings WHERE key = 'config'"); await run("INSERT INTO driver_settings (key, value, created_at, updated_at) VALUES ('config', :v, :t, :t)", { v: JSON.stringify(n), t: ts() });
  await audit(user, null, 'settings', null, 'settings_updated', 'Driver administration settings changed', { old: cur, new: n }); return n;
}

// ───────── notifications: driver-app notification record (existing infra) + email when the driver has one. Never throws.
async function notifyDriver(driverId, type, title, body, data, t) {
  try {
    const d = await one('SELECT id, email, user_id FROM drivers WHERE id = :id', { id: driverId }, t); if (!d) return;
    await run("INSERT INTO driver_records (driver_id, kind, status, ref, data, created_at, updated_at) VALUES (:d,'notification','unread',:r,:data,:at,:at)", { d: driverId, r: String(title).slice(0, 80), data: JSON.stringify({ type: type || 'trips', title, body, ...(data || {}) }), at: ts() }, t);
    if (d.email && String(process.env.NOTIFY_EMAIL || 'on').toLowerCase() !== 'off') require('../../utils/mailer').send({ to: d.email, subject: `ASHIA Logistics: ${title}`, text: `${title}\n\n${body}\n\n- ASHIA Logistics` }).catch(() => {});
    if (data && data.entity && data.entity_id != null) {   // entity notification (document, account...): push {type, entity, id, status}
      const dd = { type: String(data.event || type), entity: String(data.entity), entity_id: String(data.entity_id), entity_status: String(data.entity_status), id: String(data.entity_id), status: String(data.entity_status), scope: String(data.scope || data.entity), ref_id: String(data.ref_id || data.entity_id), ref: String(data.ref || `${data.entity}:${data.entity_id}`) }; const Push = require('../Push');
      for (const r of await q("SELECT data FROM driver_records WHERE driver_id = :d AND kind = 'device' AND status NOT IN ('revoked','inactive','removed')", { d: driverId }, t)) { let x = {}; try { x = typeof r.data === 'string' ? JSON.parse(r.data) : (r.data || {}); } catch (e) { x = {}; } if (x.fcm_token) Push.send({ token: x.fcm_token, platform: x.platform }, title, String(body), null, dd).catch(() => false); }
    } else if ((type || 'trips') === 'trips') {   // trip notifications also go out as a real push: data = { type, dispatch_id, assignment_id } (all strings)
      const kind = { 'New assignment': 'new_assignment', 'Assignment updated': 'assignment_updated', 'Assignment cancelled': 'assignment_cancelled' }[title] || 'trip_update';
      const dd = { type: kind, dispatch_id: data && data.dispatch_id != null ? String(data.dispatch_id) : '', assignment_id: data && data.assignment_id != null ? String(data.assignment_id) : '' };
      const Push = require('../Push');
      for (const r of await q("SELECT data FROM driver_records WHERE driver_id = :d AND kind = 'device' AND status NOT IN ('revoked','inactive','removed')", { d: driverId }, t)) { let x = {}; try { x = typeof r.data === 'string' ? JSON.parse(r.data) : (r.data || {}); } catch (e) { x = {}; } if (x.fcm_token) Push.send({ token: x.fcm_token, platform: x.platform }, title, String(body), null, dd).catch(() => false); }
    }
  } catch (e) { /* best effort */ }
}
const mailTo = (email, title, body) => { if (email && String(process.env.NOTIFY_EMAIL || 'on').toLowerCase() !== 'off') require('../../utils/mailer').send({ to: email, subject: `ASHIA Logistics: ${title}`, text: `${title}\n\n${body}\n\n- ASHIA Logistics` }).catch(() => {}); };

/** Admin decision about a driver (document, licence, activation, suspension...): in-app + push to the driver AND the transporter that owns the driver. Payload {type, entity, entity_id, entity_status} + ref/scope/ref_id. Best effort. */
async function driverEvent(driverId, entity, entityId, status, title, body, t) {
  try {
    const ref = `${entity}:${entityId}`;
    await notifyDriver(driverId, 'account', title, body, { event: 'driver', entity, entity_id: entityId, entity_status: status, scope: entity, ref_id: entityId, ref }, t);
    const d = await one('SELECT transporter_id, name FROM drivers WHERE id = :d', { d: driverId }, t);
    if (d && d.transporter_id) await require('../PartnerAppAdmin').pushEvent(d.transporter_id, { type: 'driver', entity, id: entityId, status }, title, `${d.name || 'Driver'}: ${body}`);
  } catch (e) { /* notifications must never fail the admin action */ }
}
module.exports = { driverEvent, sequelize, num, nz, ts, today, addDays, ymd, dateOk, bad, invalid, q, one, run, insert, update, tx, stamp, like, paged, pageOf, sortRows, audit, diff, nextNo, saveFile, filePath, pick, can, need, ROLE_PERMS, ALL, settings, saveSettings, DEFAULTS, notifyDriver, mailTo, MIME };
