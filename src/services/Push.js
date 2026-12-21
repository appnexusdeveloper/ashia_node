'use strict';
/**
 * Push notifications.
 *  - FCM HTTP v1 (preferred): FCM_SERVICE_ACCOUNT_JSON (raw JSON or base64) or FCM_SERVICE_ACCOUNT_FILE (path to the key), project from the key or FCM_PROJECT_ID.
 *    The key is server config only: never commit it. Messages carry a "notification" (title, body) and a string-only "data" payload.
 *  - Fallback: any HTTP relay via PUSH_GATEWAY_URL (+ PUSH_GATEWAY_TOKEN), POST { token, platform, title, body, url }.
 * Targets are `device_tokens` rows with status 'active'. A token FCM reports as UNREGISTERED / invalid is switched to 'inactive' automatically.
 * Every attempt is recorded in message_log (channel Push). Nothing here throws.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const OpsLog = require('./OpsLog');
const models = require('../models');

const q = (sql, r) => models.sequelize.query(sql, { replacements: r || {}, type: 'SELECT' });
const run = (sql, r) => models.sequelize.query(sql, { replacements: r || {} });
const b64u = (x) => Buffer.from(typeof x === 'string' ? x : JSON.stringify(x)).toString('base64url');
const parse = (v) => { if (!v) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return {}; } };

let key = null; let keyAt = 0; let access = null; let dbRaw = ''; let dbAt = 0;
/** Load the admin-saved key (push_settings) into memory; env vars still win. Call before sending; cached 30 s. */
async function loadSettings(force) {
  if (!force && Date.now() - dbAt < 30000) return; dbAt = Date.now();
  try { const [r] = await q("SELECT value FROM push_settings WHERE key = 'fcm_service_account'"); dbRaw = (r && r.value) || ''; } catch (e) { dbRaw = ''; }
  keyAt = 0; access = null;
}
function serviceAccount() {
  if (key && Date.now() - keyAt < 60000) return key;
  let raw = process.env.FCM_SERVICE_ACCOUNT_JSON || '';
  if (!raw && !process.env.FCM_SERVICE_ACCOUNT_FILE) raw = dbRaw;
  if (!raw && process.env.FCM_SERVICE_ACCOUNT_FILE) { try { raw = fs.readFileSync(process.env.FCM_SERVICE_ACCOUNT_FILE, 'utf8'); } catch (e) { raw = ''; } }
  raw = raw.trim(); if (raw && raw[0] !== '{') { try { raw = Buffer.from(raw, 'base64').toString('utf8'); } catch (e) { raw = ''; } }
  try { const k = raw ? JSON.parse(raw) : null; key = k && k.client_email && k.private_key ? k : null; } catch (e) { key = null; }
  keyAt = Date.now(); return key;
}
const fcmConfigured = () => !!serviceAccount();
const fcmSource = () => (process.env.FCM_SERVICE_ACCOUNT_JSON ? 'env FCM_SERVICE_ACCOUNT_JSON' : process.env.FCM_SERVICE_ACCOUNT_FILE ? 'env FCM_SERVICE_ACCOUNT_FILE' : dbRaw ? 'admin portal' : null);
async function accessToken() {
  if (access && access.exp - 60000 > Date.now()) return access.tok;
  const k = serviceAccount(); const now = Math.floor(Date.now() / 1000); const uri = k.token_uri || 'https://oauth2.googleapis.com/token';
  const head = b64u({ alg: 'RS256', typ: 'JWT' }); const claim = b64u({ iss: k.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: uri, iat: now, exp: now + 3600 });
  const sig = crypto.createSign('RSA-SHA256').update(`${head}.${claim}`).sign(k.private_key).toString('base64url');
  const res = await fetch(uri, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claim}.${sig}` }).toString() });
  const j = await res.json().catch(() => ({})); if (!res.ok || !j.access_token) throw new Error(`FCM auth failed (${res.status}) ${j.error || ''}`.trim());
  access = { tok: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 }; return access.tok;
}
const strData = (d) => { const o = {}; for (const [k, v] of Object.entries(d || {})) if (v !== undefined && v !== null) o[k] = typeof v === 'object' ? JSON.stringify(v) : String(v); return o; };

/** One FCM v1 send. Returns { ok, invalid, error }. */
async function sendFcm(token, title, body, data, opts) {
  opts = opts || {};
  try {
    const k = serviceAccount(); const project = process.env.FCM_PROJECT_ID || k.project_id || 'aashia-e279b';
    const base = process.env.FCM_API_BASE || 'https://fcm.googleapis.com';
    const res = await fetch(`${base}/v1/projects/${project}/messages:send`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${await accessToken()}` },
      body: JSON.stringify({ message: { token, ...(opts.dataOnly ? {} : { notification: { title: String(title).slice(0, 120), body: String(body || '').slice(0, 240) } }), data: strData(data), android: { priority: 'HIGH', ...(opts.dataOnly ? {} : { notification: { ...(opts.silent ? {} : { sound: opts.sound || 'default' }), ...(opts.channel_id ? { channel_id: opts.channel_id } : {}) } }) }, apns: opts.dataOnly ? { headers: { 'apns-push-type': 'background', 'apns-priority': '5' }, payload: { aps: { 'content-available': 1 } } } : { payload: { aps: { sound: 'default' } } } } }) });
    if (res.ok) return { ok: true };
    const j = await res.json().catch(() => ({})); const e = j.error || {}; const codes = (e.details || []).map((d) => d.errorCode).filter(Boolean);
    const invalid = codes.includes('UNREGISTERED') || e.status === 'NOT_FOUND' || (e.status === 'INVALID_ARGUMENT' && /registration token|not a valid FCM/i.test(e.message || ''));
    if (res.status === 401) access = null;
    return { ok: false, invalid, error: `${e.status || res.status}${codes.length ? ' ' + codes.join(',') : ''}: ${String(e.message || '').slice(0, 120)}` };
  } catch (e) { return { ok: false, invalid: false, error: e.message }; }
}

const RECENT = new Map();
/** SQL "column contains :t" that works on PostgreSQL, MySQL and SQLite (a LIKE would treat the "_" in FCM tokens as a wildcard). */
const hasTxt = (col) => { const d = models.sequelize.getDialect(); return d === 'postgres' ? `strpos(CAST(${col} AS TEXT), :t) > 0` : d === 'mysql' ? `LOCATE(:t, ${col}) > 0` : `instr(${col}, :t) > 0`; };
/** Partner (partner_records ref = token) and driver (driver_records data.fcm_token) devices: record the outcome of a send; an invalid token is deactivated in the table where it is stored. */
async function markToken(token, r) {
  const t = String(token || ''); if (!t) return; const n = new Date(); const stamp = { last_sent_at: n.toISOString(), last_error: r.ok ? null : String(r.error || 'failed').slice(0, 190) };
  try {
    for (const row of await q("SELECT id, data FROM partner_records WHERE kind = 'device' AND ref = :t AND status <> 'removed'", { t })) {
      await run('UPDATE partner_records SET status = :s, data = :d, updated_at = :n WHERE id = :i', { s: r.invalid ? 'inactive' : (row.status || 'active'), d: JSON.stringify({ ...parse(row.data), ...stamp, ...(r.invalid ? { last_error: 'UNREGISTERED' } : {}) }), n, i: row.id });
    }
    if (r.invalid) await run("UPDATE partner_records SET status = 'inactive', updated_at = :n WHERE kind = 'device' AND ref = :t AND status NOT IN ('inactive', 'removed')", { n, t });
    for (const row of await q(`SELECT id, data, status FROM driver_records WHERE kind = 'device' AND ${hasTxt('data')}`, { t })) {
      const x = parse(row.data); if (x.fcm_token !== t) continue;
      await run('UPDATE driver_records SET status = :s, data = :d, updated_at = :n WHERE id = :i', { s: r.invalid ? 'inactive' : row.status, d: JSON.stringify({ ...x, ...stamp, ...(r.invalid ? { fcm_token: null, dead_token: t.slice(0, 12), last_error: 'UNREGISTERED' } : {}) }), n, i: row.id });
    }
  } catch (e) { console.warn('[push] could not record token result:', e.message); }
}
/** FCM said NOT_FOUND / UNREGISTERED: stop using this token everywhere it is stored (customer, transporter and driver devices). */
async function deactivateToken(token) {
  const t = String(token || ''); if (!t) return;
  await run("UPDATE device_tokens SET status = 'inactive', last_error = 'UNREGISTERED', updated_at = :n WHERE token = :t", { n: new Date(), t }).catch(() => {});
  await markToken(t, { ok: false, invalid: true, error: 'UNREGISTERED' });
}
/** A device registered a new token: older tokens of the same device (same device_id) and the same token held by another row stop being used. */
async function retireOldTokens({ party, token, deviceId, keepId, ownerId }) {
  const n = new Date(); const t = String(token || ''); try {
    if (party === 'partner') {
      if (deviceId) for (const row of await q("SELECT id, data FROM partner_records WHERE kind = 'device' AND status = 'active' AND transporter_id = :o AND id <> :k", { o: ownerId, k: keepId })) {
        const x = parse(row.data); if (String(x.device_id || '') === String(deviceId)) await run("UPDATE partner_records SET status = 'inactive', data = :d, updated_at = :n WHERE id = :i", { d: JSON.stringify({ ...x, last_error: 'Replaced by a newer token' }), n, i: row.id });
      }
      await run("UPDATE partner_records SET status = 'inactive', updated_at = :n WHERE kind = 'device' AND status = 'active' AND ref = :t AND id <> :k AND (transporter_id IS NULL OR transporter_id <> :o)", { n, t, k: keepId, o: ownerId || 0 });   // same token registered under another account
      await run("UPDATE partner_records SET status = 'removed', updated_at = :n WHERE kind = 'device' AND ref = :t AND id <> :k AND transporter_id = :o AND status <> 'removed'", { n, t, k: keepId, o: ownerId || 0 });   // duplicate rows of the same token on this account
    } else {
      for (const row of await q(`SELECT id, data FROM driver_records WHERE kind = 'device' AND id <> :k AND ${hasTxt('data')}`, { k: keepId, t })) {
        const x = parse(row.data); if (x.fcm_token === t) await run("UPDATE driver_records SET status = 'inactive', data = :d, updated_at = :n WHERE id = :i", { d: JSON.stringify({ ...x, fcm_token: null, last_error: 'Replaced by a newer token' }), n, i: row.id });
      }
    }
  } catch (e) { console.warn('[push] retireOldTokens:', e.message); }
}

const Push = {
  deactivateToken, retireOldTokens, markToken,
  fcmConfigured, fcmSource, loadSettings,
  /** Status for the admin page (never exposes the private key). */
  async status() { await loadSettings(true); const k = serviceAccount(); return { configured: !!k, source: fcmSource(), project_id: k ? (process.env.FCM_PROJECT_ID || k.project_id) : (process.env.FCM_PROJECT_ID || null), client_email: k ? k.client_email : null, gateway: !!process.env.PUSH_GATEWAY_URL, notify_push: String(process.env.NOTIFY_PUSH || 'on').toLowerCase() !== 'off' }; },
  /** Save (or clear) the service-account key from the admin portal. Validates the JSON shape and that the key can sign. */
  async saveKey(raw) {
    const txt = String(raw || '').trim();
    if (!txt) { await run("DELETE FROM push_settings WHERE key = 'fcm_service_account'"); await loadSettings(true); return { cleared: true }; }
    let k; try { k = JSON.parse(txt); } catch (e) { throw Object.assign(new Error('That is not valid JSON. Paste the whole service-account file.'), { status: 422 }); }
    if (!k.client_email || !k.private_key || k.type !== 'service_account') throw Object.assign(new Error('Not a service-account key (needs type, client_email and private_key).'), { status: 422 });
    try { crypto.createSign('RSA-SHA256').update('x').sign(k.private_key); } catch (e) { throw Object.assign(new Error('The private_key in this file is not usable.'), { status: 422 }); }
    const now = new Date(); const [ex] = await q("SELECT key FROM push_settings WHERE key = 'fcm_service_account'");
    if (ex) await run("UPDATE push_settings SET value = :v, updated_at = :n WHERE key = 'fcm_service_account'", { v: JSON.stringify(k), n: now }); else await run("INSERT INTO push_settings (key, value, created_at, updated_at) VALUES ('fcm_service_account', :v, :n, :n)", { v: JSON.stringify(k), n: now });
    await loadSettings(true); return { project_id: k.project_id, client_email: k.client_email };
  },
  /** Upsert one device: same token never duplicates, a refreshed token (same customer + device_id) replaces the old one, and the row is (re)activated. */
  async register(customerId, token, platform = null, deviceId = null) {
    const t = String(token || '').trim();
    if (t.length < 8 || t.length > 255) throw Object.assign(new Error('Invalid device token.'), { status: 422 });
    const dev = deviceId ? String(deviceId).slice(0, 120) : null; const now = new Date();
    const [row] = await q('SELECT id FROM device_tokens WHERE token = :t', { t });
    if (row) await run("UPDATE device_tokens SET customer_id = :c, platform = :p, device_id = COALESCE(:d, device_id), status = 'active', last_error = NULL, updated_at = :n WHERE id = :i", { c: customerId, p: platform, d: dev, n: now, i: row.id });
    else await run("INSERT INTO device_tokens (customer_id, token, platform, device_id, status, created_at, updated_at) VALUES (:c, :t, :p, :d, 'active', :n, :n)", { c: customerId, t, p: platform, d: dev, n: now });
    if (dev) await run('DELETE FROM device_tokens WHERE customer_id = :c AND device_id = :d AND token <> :t', { c: customerId, d: dev, t });
    return !row;
  },
  /** Stop pushes to a device (logout): by token and/or device_id for this customer. */
  async deactivate(customerId, { token, deviceId } = {}) {
    if (!customerId || (!token && !deviceId)) return 0;
    const w = []; const r = { c: customerId, n: new Date() }; if (token) { w.push('token = :t'); r.t = String(token); } if (deviceId) { w.push('device_id = :d'); r.d = String(deviceId).slice(0, 120); }
    await run(`UPDATE device_tokens SET status = 'inactive', last_error = 'logged out', updated_at = :n WHERE customer_id = :c AND (${w.join(' OR ')})`, r); return 1;
  },

  /** Generic single-device send (campaigns, partner app). FCM when configured, else the HTTP relay. */
  async send(device, title, body, url = null, data = null, opts = null) {
    await loadSettings();
    { const k = `${device.token}|${title}|${body}`; const nowMs = Date.now(); for (const [kk, v] of RECENT) if (nowMs - v > 30000) RECENT.delete(kk); if (RECENT.has(k)) return true; RECENT.set(k, nowMs); }   // the same push to the same token within 30s is one push, whichever code path asked
    const label = `${device.platform || 'device'}:${String(device.token).slice(0, 12)}`;
    if (fcmConfigured()) {
      const r = await sendFcm(device.token, title, body, { ...(data || {}), ...(url ? { url } : {}) }, opts);
      if (r.invalid) await deactivateToken(device.token); else await markToken(device.token, r);
      await OpsLog.message('Push', label, title, r.ok ? 'Sent' : 'Failed', r.ok ? null : r.error, data && data.type).catch(() => {}); return r.ok;
    }
    const gw = process.env.PUSH_GATEWAY_URL;
    if (!gw) { await OpsLog.message('Push', label, title, 'Failed', 'Push not configured (set FCM_SERVICE_ACCOUNT_JSON/FILE or PUSH_GATEWAY_URL)', data && data.type).catch(() => {}); return false; }
    try {
      const res = await fetch(gw, { method: 'POST', headers: { 'content-type': 'application/json', ...(process.env.PUSH_GATEWAY_TOKEN ? { authorization: 'Bearer ' + process.env.PUSH_GATEWAY_TOKEN } : {}) }, body: JSON.stringify({ token: device.token, platform: device.platform || null, title, body, url, data }) });
      await OpsLog.message('Push', label, title, res.ok ? 'Sent' : 'Failed', res.ok ? null : `Gateway HTTP ${res.status}`, data && data.type).catch(() => {});
      return res.ok;
    } catch (e) { await OpsLog.message('Push', label, title, 'Failed', e.message, data && data.type).catch(() => {}); return false; }
  },

  /** Push to every active device of a transporter (partner_records kind 'device', ref = FCM token). Optional { channel_id, sound }. Never throws. */
  async sendToPartner(transporterId, title, body, data = {}, opts = null) {
    const out = [];
    try {
      const rows = await q("SELECT ref, data FROM partner_records WHERE kind = 'device' AND status = 'active' AND transporter_id = :t AND ref IS NOT NULL", { t: transporterId });
      const seen = new Set();
      for (const r of rows) { if (seen.has(r.ref)) continue; seen.add(r.ref); const d = parse(r.data); out.push({ token: String(r.ref).slice(0, 12), sent: await Push.send({ token: r.ref, platform: d.platform || 'android' }, title, body, null, data, opts) }); }
    } catch (e) { /* best effort */ }
    return out;
  },
  /** Push to every active device of a customer, honouring the push_enabled preference. Returns [{ device, platform, sent, skipped, error }]. */
  async sendToCustomer(customerId, title, body, data = {}) {
    const out = []; await loadSettings();
    try {
      const devices = await q("SELECT id, token, platform, device_id FROM device_tokens WHERE customer_id = :c AND status <> 'inactive'", { c: customerId });
      if (!devices.length) return out;
      const [cu] = await q('SELECT user_id FROM customers WHERE id = :c', { c: customerId });
      const prefs = await q('SELECT user_id, device_id, preferences FROM device_preferences WHERE (user_id = :u AND :u IS NOT NULL) OR device_id IN (SELECT device_id FROM device_tokens WHERE customer_id = :c AND device_id IS NOT NULL)', { u: cu ? cu.user_id : null, c: customerId }).catch(() => []);
      const off = (p) => parse(p.preferences).push_enabled === false;
      const userOff = prefs.some((p) => off(p) && !p.device_id);
      for (const d of devices) {
        const label = `${d.platform || 'device'}:${d.token.slice(0, 12)}`;
        if (userOff || prefs.some((p) => off(p) && p.device_id && p.device_id === d.device_id)) { out.push({ device: label, platform: d.platform, sent: false, skipped: 'push_enabled is off' }); continue; }
        if (!fcmConfigured() && !process.env.PUSH_GATEWAY_URL) { out.push({ device: label, platform: d.platform, sent: false, skipped: 'push not configured' }); continue; }
        if (fcmConfigured()) {
          const r = await sendFcm(d.token, title, body, data);
          await run("UPDATE device_tokens SET last_error = :e, last_sent_at = :n, status = CASE WHEN :inv THEN 'inactive' ELSE status END, updated_at = :n WHERE id = :i", { e: r.ok ? null : String(r.error).slice(0, 190), inv: !!r.invalid, n: new Date(), i: d.id }).catch(() => {});
          await OpsLog.message('Push', label, title, r.ok ? 'Sent' : 'Failed', r.ok ? null : r.error, data && data.type).catch(() => {});
          out.push({ device: label, platform: d.platform, sent: r.ok, error: r.ok ? null : r.error, token_removed: !!r.invalid });
        } else out.push({ device: label, platform: d.platform, sent: await Push.send(d, title, body, null, data) });
      }
    } catch (e) { /* best effort */ }
    return out;
  },
};
module.exports = Push;
