'use strict';
/**
 * Users, Roles & Permissions (IAM). One service behind routes/iam.js and the auth hooks.
 * Reuses `users` (staff) and `app_accounts` (customer/driver/transporter) - no parallel identity store.
 * Permission model: iam_roles x iam_permissions(module, action) via iam_role_permissions (+ optional parent role inheritance).
 * Access.can() consults the cache kept here; static Access.ROLES stays as fallback so nothing existing breaks.
 */
const crypto = require('node:crypto');
const models = require('../models');
const Hash = require('../utils/hash');
const Portal = require('../support/Portal');
const sq = models.sequelize;

const ACTIONS = ['view', 'create', 'edit', 'delete', 'approve', 'reject', 'assign', 'export', 'import', 'manage', 'configure', 'view_sensitive'];
const USER_TYPES = ['Super Admin', 'System Administrator', 'Admin', 'HR', 'Finance', 'Operations', 'Support', 'Branch Manager', 'Employee', 'Customer', 'Driver', 'Transporter', 'Other'];
const SCOPES = ['own', 'assigned', 'department', 'branch', 'branches', 'all'];
const STATUSES = ['active', 'deactivated', 'suspended', 'locked', 'pending'];
const err = (status, message, errors) => Object.assign(new Error(message), { status, errors });
const q = (sql, r = {}) => sq.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}, t) => sq.query(sql, { replacements: r, transaction: t });
const now = () => new Date();
const like = (s) => `%${String(s).toLowerCase().replace(/%/g, '')}%`;
const SECRET_KEYS = /pass|token|secret|otp|recovery|code_hash|tfa_/i;

/* ---------------- cache (sync lookups for Access.can) ---------------- */
const cache = { roles: new Map(), modules: new Set(), branches: new Map(), loaded: false, at: 0 };
async function refresh() {
  const roles = await q('SELECT id, code, status, parent_id, is_system FROM iam_roles');
  const grants = await q('SELECT rp.role_id, p.module, p.action FROM iam_role_permissions rp JOIN iam_permissions p ON p.id = rp.permission_id');
  const mods = await q('SELECT DISTINCT module FROM iam_permissions');
  const direct = new Map(); roles.forEach((r) => direct.set(Number(r.id), new Set()));
  grants.forEach((g) => direct.get(Number(g.role_id)) && direct.get(Number(g.role_id)).add(`${g.module}:${g.action}`));
  const byId = new Map(roles.map((r) => [Number(r.id), r])); const next = new Map();
  for (const r of roles) {
    const set = new Set(); let cur = r; const seen = new Set();
    while (cur && !seen.has(Number(cur.id))) { seen.add(Number(cur.id)); direct.get(Number(cur.id)).forEach((x) => set.add(x)); cur = cur.parent_id ? byId.get(Number(cur.parent_id)) : null; }
    next.set(r.code, { active: String(r.status) === 'Active', system: r.is_system === true || r.is_system === 1, perms: set });
  }
  const bm = new Map(); const t0 = now();
  for (const u of await q('SELECT id, access_scope, scope_expires_at, scope_effective_from FROM users')) bm.set(Number(u.id), { scope: u.access_scope || 'department', ids: [], off: !!(u.scope_expires_at && new Date(u.scope_expires_at) < t0) || !!(u.scope_effective_from && new Date(u.scope_effective_from) > t0) });
  for (const b of await q("SELECT user_id, branch_id, effective_from, expires_at FROM iam_user_branches WHERE status = 'Active'")) { const e = bm.get(Number(b.user_id)); if (e && !(b.expires_at && new Date(b.expires_at) < t0) && !(b.effective_from && new Date(b.effective_from) > t0)) e.ids.push(Number(b.branch_id)); }
  cache.branches = bm;
  cache.roles = next; cache.modules = new Set(mods.map((m) => m.module)); cache.loaded = true; cache.at = Date.now();
}
const hasPerm = (role, module, action) => { const r = cache.roles.get(role); return !!(r && r.active && r.perms.has(`${module}:${action}`)); };
/** true/false when the DB knows this role+module, null to let the static map decide. */
function moduleAllowed(role, module) {
  if (!cache.loaded || !cache.roles.has(role) || !cache.modules.has(module)) return null;
  return hasPerm(role, module, 'view');
}
function canWriteRole(role) { const r = cache.loaded && cache.roles.get(role); if (!r) return null; return r.active && [...r.perms].some((p) => /:(create|edit|delete)$/.test(p)); }
const can = (u, module, action = 'view') => !!(u && u.is_active && (u.role === 'super_admin' || hasPerm(u.role, module, action)));
const effectivePerms = (role) => { const r = cache.roles.get(role); return r ? [...r.perms].sort() : []; };
function need(u, action, module = 'users') { if (!can(u, module, action)) throw err(403, `You do not have permission (${module}:${action}).`); }

/* ---------------- audit ---------------- */
const scrub = (v) => { if (v == null) return null; try { return JSON.stringify(v, (k, x) => (SECRET_KEYS.test(k) ? '[redacted]' : x)); } catch (_) { return null; } };
const ua = (s) => { s = String(s || ''); const b = /Edg\//.test(s) ? 'Edge' : /Chrome\//.test(s) ? 'Chrome' : /Firefox\//.test(s) ? 'Firefox' : /Safari\//.test(s) ? 'Safari' : /curl|node|undici/i.test(s) ? 'API client' : 'Unknown'; const o = /Windows/.test(s) ? 'Windows' : /Android/.test(s) ? 'Android' : /iPhone|iPad|iOS/.test(s) ? 'iOS' : /Mac OS/.test(s) ? 'macOS' : /Linux/.test(s) ? 'Linux' : 'Unknown'; return { browser: b, os: o, device: /Mobile|Android|iPhone/.test(s) ? 'Mobile' : 'Desktop' }; };
const ctx = (req) => (req ? { ip: String(req.ip || '').slice(0, 45), ua: req.get ? req.get('user-agent') : (req.headers && req.headers['user-agent']) } : {});
async function audit(actor, req, e) {
  try {
    const c = ctx(req); const d = ua(c.ua); const t = now();
    await run(`INSERT INTO iam_audit_logs (actor_id, actor_name, actor_role, action, module, resource_type, resource_id, previous_value, new_value, result, severity, description, ip, device, event_at, created_at, updated_at)
      VALUES (:aid,:an,:ar,:action,:module,:rt,:rid,:pv,:nv,:res,:sev,:desc,:ip,:dev,:t,:t,:t)`, {
      aid: actor ? actor.id : null, an: actor ? actor.name : null, ar: actor ? actor.role : null, action: e.action, module: e.module || 'users', rt: e.type || null, rid: e.id != null ? String(e.id) : null,
      pv: scrub(e.prev), nv: scrub(e.next), res: e.result || 'success', sev: e.severity || 'info', desc: e.desc ? String(e.desc).slice(0, 255) : null, ip: c.ip || null, dev: `${d.device} · ${d.browser} · ${d.os}`, t,
    });
  } catch (x) { console.error('[iam] audit failed:', x.message); }
}

/* ---------------- policies ---------------- */
const POLICY_RULES = { min_length: [8, 64], failed_threshold: [3, 20], lockout_minutes: [1, 1440], session_timeout_min: [5, 1440], max_sessions: [1, 50], expiry_days: [0, 730], reuse_blocked: [0, 12] };
const POLICY_BOOLS = ['require_upper', 'require_number', 'require_symbol', 'login_notifications', 'suspicious_alerts', 'privileged_require_2fa'];
async function policies() { const o = {}; (await q('SELECT key, value FROM iam_policies')).forEach((r) => { try { o[r.key] = JSON.parse(r.value); } catch (_) { o[r.key] = r.value; } }); return o; }
async function setPolicies(body, actor, req) {
  need(actor, 'configure');
  const cur = await policies(); const next = {}; const errors = {};
  for (const [k, [lo, hi]] of Object.entries(POLICY_RULES)) if (body[k] !== undefined) { const v = Number(body[k]); if (!Number.isInteger(v) || v < lo || v > hi) errors[k] = `Must be a whole number between ${lo} and ${hi}.`; else next[k] = v; }
  for (const k of POLICY_BOOLS) if (body[k] !== undefined) next[k] = body[k] === true || body[k] === 'true' || body[k] === 1 || body[k] === '1';
  if (body.enforce_2fa_roles !== undefined) {
    const codes = new Set((await q('SELECT code FROM iam_roles')).map((r) => r.code)); const list = [].concat(body.enforce_2fa_roles || []).filter(Boolean);
    if (list.some((c) => !codes.has(c))) errors.enforce_2fa_roles = 'Unknown role.'; else next.enforce_2fa_roles = list;
  }
  if (Object.keys(errors).length) throw err(422, 'Validation failed.', errors);
  const [me] = await q('SELECT tfa_enabled FROM users WHERE id = :id', { id: actor.id });
  if ((next.privileged_require_2fa || (next.enforce_2fa_roles || []).includes(actor.role)) && !(me && me.tfa_enabled)) throw err(422, 'Enrol your own authenticator (2FA) before enforcing 2FA for privileged accounts, so you cannot lock yourself out.', { privileged_require_2fa: 'Enable your own 2FA first.' });
  const t = now(); const prev = {}; const changed = {};
  for (const [k, v] of Object.entries(next)) {
    if (JSON.stringify(cur[k]) === JSON.stringify(v)) continue; prev[k] = cur[k]; changed[k] = v;
    if (cur[k] === undefined) await run('INSERT INTO iam_policies (key, value, updated_by, created_at, updated_at) VALUES (:k,:v,:u,:t,:t)', { k, v: JSON.stringify(v), u: actor.id, t });
    else await run('UPDATE iam_policies SET value = :v, updated_by = :u, updated_at = :t WHERE key = :k', { v: JSON.stringify(v), u: actor.id, t, k });
  }
  if (Object.keys(changed).length) await audit(actor, req, { action: 'security_policy_changed', module: 'users', type: 'security_policy', id: 'global', prev, next: changed, severity: 'warning', desc: 'Security policy updated' });
  return policies();
}
async function checkPassword(pw, user) {
  const p = await policies(); const e = [];
  pw = String(pw || '');
  if (pw.length < (p.min_length || 10)) e.push(`at least ${p.min_length || 10} characters`);
  if (p.require_upper !== false && !(/[A-Z]/.test(pw) && /[a-z]/.test(pw))) e.push('upper and lower case letters');
  if (p.require_number !== false && !/\d/.test(pw)) e.push('a number');
  if (p.require_symbol && !/[^A-Za-z0-9]/.test(pw)) e.push('a symbol');
  if (user && user.password_history && p.reuse_blocked) { let h = []; try { h = JSON.parse(user.password_history); } catch (_) { /* */ } for (const x of h.slice(-p.reuse_blocked)) if (await Hash.check(pw, x)) { e.push('a password you have not used recently'); break; } }
  if (e.length) throw err(422, 'Password must contain ' + e.join(', ') + '.', { password: 'Password does not meet the security policy.' });
}

/* ---------------- 2FA primitives (RFC 6238 TOTP, AES-256-GCM secret storage) ---------------- */
const KEY = crypto.createHash('sha256').update('iam-2fa|' + (process.env.APP_KEY || process.env.SESSION_SECRET || 'ashia-dev-key')).digest();
const enc = (s) => { const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', KEY, iv); const b = Buffer.concat([c.update(s, 'utf8'), c.final()]); return [iv, c.getAuthTag(), b].map((x) => x.toString('base64')).join('.'); };
const dec = (s) => { const [iv, tag, b] = String(s).split('.').map((x) => Buffer.from(x, 'base64')); const d = crypto.createDecipheriv('aes-256-gcm', KEY, iv); d.setAuthTag(tag); return Buffer.concat([d.update(b), d.final()]).toString('utf8'); };
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const b32enc = (buf) => { let bits = ''; for (const x of buf) bits += x.toString(2).padStart(8, '0'); let o = ''; for (let i = 0; i < bits.length; i += 5) o += B32[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)]; return o; };
const b32dec = (s) => { let bits = ''; for (const c of s.replace(/=+$/, '')) bits += B32.indexOf(c).toString(2).padStart(5, '0'); const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); };
function totp(secret, at = Date.now(), step = 30) { const ctr = Buffer.alloc(8); ctr.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / step))); const h = crypto.createHmac('sha1', b32dec(secret)).update(ctr).digest(); const o = h[h.length - 1] & 15; return String(((h.readUInt32BE(o) & 0x7fffffff) % 1000000)).padStart(6, '0'); }
const totpOk = (secret, code) => { code = String(code || '').replace(/\s/g, ''); if (!/^\d{6}$/.test(code)) return false; return [-1, 0, 1].some((d) => crypto.timingSafeEqual(Buffer.from(totp(secret, Date.now() + d * 30000)), Buffer.from(code))); };
const rcode = () => { const h = crypto.randomBytes(5).toString('hex'); return `${h.slice(0, 5)}-${h.slice(5)}`; };

async function tfaEnroll(user, req) {
  const secret = b32enc(crypto.randomBytes(20));
  await run('UPDATE users SET tfa_pending_enc = :s WHERE id = :id', { s: enc(secret), id: user.id });
  await audit(user, req, { action: '2fa_enrollment_started', module: 'users', type: 'user', id: user.id });
  const label = encodeURIComponent('ASHIA:' + user.email);
  return { secret, otpauth: `otpauth://totp/${label}?secret=${secret}&issuer=ASHIA%20Logistics&digits=6&period=30` };
}
async function newRecoveryCodes(uid) {
  await run('DELETE FROM iam_recovery_codes WHERE user_id = :u', { u: uid }); const codes = [];
  for (let i = 0; i < 10; i++) { const c = rcode(); codes.push(c); await run('INSERT INTO iam_recovery_codes (user_id, code_hash, created_at, updated_at) VALUES (:u,:h,:t,:t)', { u: uid, h: await Hash.make(c.replace('-', ''), 8), t: now() }); }
  return codes;
}
async function tfaVerifyEnroll(user, code, req) {
  const [u] = await q('SELECT tfa_pending_enc FROM users WHERE id = :id', { id: user.id });
  if (!u || !u.tfa_pending_enc) throw err(409, 'Start enrolment first.');
  if (!totpOk(dec(u.tfa_pending_enc), code)) { await audit(user, req, { action: '2fa_verify_failed', module: 'users', type: 'user', id: user.id, result: 'failure', severity: 'warning' }); throw err(422, 'Invalid verification code.', { code: 'Invalid code.' }); }
  await run('UPDATE users SET tfa_secret_enc = tfa_pending_enc, tfa_pending_enc = NULL, tfa_enabled = :t WHERE id = :id', { t: true, id: user.id });
  const codes = await newRecoveryCodes(user.id);
  await audit(user, req, { action: '2fa_enabled', module: 'users', type: 'user', id: user.id, severity: 'warning' });
  return { enabled: true, recovery_codes: codes };
}
async function tfaCheckLogin(user, input, req) { // TOTP or a one-time recovery code
  const [u] = await q('SELECT tfa_secret_enc FROM users WHERE id = :id', { id: user.id }); const v = String(input || '').trim();
  if (u && u.tfa_secret_enc && totpOk(dec(u.tfa_secret_enc), v)) { await audit(user, req, { action: '2fa_verified', module: 'users', type: 'user', id: user.id }); return true; }
  const norm = v.toLowerCase().replace('-', '');
  if (/^[0-9a-f]{10}$/.test(norm)) for (const r of await q('SELECT id, code_hash FROM iam_recovery_codes WHERE user_id = :u AND used_at IS NULL', { u: user.id })) if (await Hash.check(norm, r.code_hash)) { await run('UPDATE iam_recovery_codes SET used_at = :t WHERE id = :id', { t: now(), id: r.id }); await audit(user, req, { action: '2fa_recovery_code_used', module: 'users', type: 'user', id: user.id, severity: 'warning' }); return true; }
  await audit(user, req, { action: '2fa_verify_failed', module: 'users', type: 'user', id: user.id, result: 'failure', severity: 'warning' });
  return false;
}
async function tfaStatus(userId) {
  const [u] = await q('SELECT tfa_enabled, require_2fa, role, tfa_pending_enc FROM users WHERE id = :id', { id: userId }); const p = await policies();
  const [c] = await q('SELECT COUNT(*) AS n FROM iam_recovery_codes WHERE user_id = :u AND used_at IS NULL', { u: userId });
  return { enabled: !!u.tfa_enabled, pending: !!u.tfa_pending_enc, required: !!u.require_2fa || (p.enforce_2fa_roles || []).includes(u.role) || (!!p.privileged_require_2fa && u.role === 'super_admin'), recovery_codes_left: Number(c.n), methods: ['totp', 'recovery_code', 'email_otp'] };
}
async function tfaDisable(user, body, req) {
  const [u] = await q('SELECT password, tfa_secret_enc FROM users WHERE id = :id', { id: user.id }); const st = await tfaStatus(user.id);
  if (st.required) throw err(409, '2FA is required for your account by policy and cannot be disabled.');
  if (!(await Hash.check(body.password || '', u.password))) throw err(422, 'Password is incorrect.', { password: 'Incorrect password.' });
  if (u.tfa_secret_enc && !totpOk(dec(u.tfa_secret_enc), body.code)) throw err(422, 'Invalid verification code.', { code: 'Invalid code.' });
  await run('UPDATE users SET tfa_enabled = :f, tfa_secret_enc = NULL, tfa_pending_enc = NULL WHERE id = :id', { f: false, id: user.id }); await run('DELETE FROM iam_recovery_codes WHERE user_id = :u', { u: user.id });
  await audit(user, req, { action: '2fa_disabled', module: 'users', type: 'user', id: user.id, severity: 'warning' }); return { enabled: false };
}
async function tfaRegen(user, body, req) {
  const [u] = await q('SELECT tfa_secret_enc, tfa_enabled FROM users WHERE id = :id', { id: user.id });
  if (!u.tfa_enabled || !totpOk(dec(u.tfa_secret_enc), body.code)) throw err(422, 'A valid authenticator code is required.', { code: 'Invalid code.' });
  const codes = await newRecoveryCodes(user.id); await audit(user, req, { action: '2fa_recovery_codes_regenerated', module: 'users', type: 'user', id: user.id, severity: 'warning' }); return { recovery_codes: codes };
}
async function tfaAdminReset(id, actor, req) {
  need(actor, 'manage'); const [t] = await q('SELECT id, name, role FROM users WHERE id = :id', { id }); if (!t) throw err(404, 'User not found.');
  if (t.role === 'super_admin' && actor.role !== 'super_admin') throw err(403, 'Only a Super Admin can reset 2FA for a Super Admin.');
  await run('UPDATE users SET tfa_enabled = :f, tfa_secret_enc = NULL, tfa_pending_enc = NULL WHERE id = :id', { f: false, id }); await run('DELETE FROM iam_recovery_codes WHERE user_id = :u', { u: id });
  await audit(actor, req, { action: '2fa_reset_by_admin', module: 'users', type: 'user', id, severity: 'warning', desc: `2FA reset for ${t.name}` }); return { reset: true };
}

/* ---------------- sessions & login history ---------------- */
async function recordLogin(req, { userId = null, username, status, reason = null }) {
  try { const c = ctx(req); const d = ua(c.ua); const t = now(); await run('INSERT INTO iam_login_history (user_id, username, ip, device, browser, os, status, reason, event_at, created_at, updated_at) VALUES (:u,:n,:ip,:d,:b,:o,:s,:r,:t,:t,:t)', { u: userId, n: String(username || '').slice(0, 190), ip: c.ip, d: d.device, b: d.browser, o: d.os, s: status, r: reason, t }); } catch (x) { console.error('[iam] login history failed:', x.message); }
}
async function openSession(req, user, app = 'portal') {
  const p = await policies(); const c = ctx(req); const d = ua(c.ua); const t = now(); const exp = new Date(t.getTime() + (p.session_timeout_min || 120) * 60000);
  await run('INSERT INTO iam_sessions (sid, user_id, app, ip, device, browser, os, login_at, last_activity, expires_at, status, created_at, updated_at) VALUES (:sid,:u,:app,:ip,:d,:b,:o,:t,:t,:e,:s,:t,:t)', { sid: req.sessionID, u: user.id, app, ip: c.ip, d: d.device, b: d.browser, o: d.os, t, e: exp, s: 'active' });
  const active = await q("SELECT id FROM iam_sessions WHERE user_id = :u AND status = 'active' ORDER BY login_at ASC, id ASC", { u: user.id });
  for (const s of active.slice(0, Math.max(0, active.length - (p.max_sessions || 5)))) await run("UPDATE iam_sessions SET status = 'revoked', revoked_reason = 'max concurrent sessions', updated_at = :t WHERE id = :id", { t, id: s.id });
  await run('UPDATE users SET last_login_at = :t, failed_logins = 0, locked_until = NULL WHERE id = :id', { t, id: user.id });
}
/** Called on every authenticated request: false => session is dead (revoked/expired/idle). Last-activity writes are throttled to 1/min. */
const touched = new Map();
async function sessionAlive(req) {
  const sid = req.sessionID; if (!sid) return true;
  const [s] = await q('SELECT id, status, expires_at, last_activity FROM iam_sessions WHERE sid = :sid', { sid });
  if (!s) return true; // sessions that pre-date IAM keep working
  if (s.status !== 'active') return false;
  const p = await policies(); const t = now(); const idle = (p.session_timeout_min || 120) * 60000;
  if (t - new Date(s.last_activity) > idle) { await run("UPDATE iam_sessions SET status = 'expired', updated_at = :t WHERE id = :id", { t, id: s.id }); return false; }
  if (!touched.get(sid) || t - touched.get(sid) > 60000) { touched.set(sid, t); await run('UPDATE iam_sessions SET last_activity = :t, expires_at = :e WHERE id = :id', { t, e: new Date(t.getTime() + idle), id: s.id }); }
  return true;
}
async function endSession(req, reason = 'logout') { if (req.sessionID) await run("UPDATE iam_sessions SET status = 'ended', revoked_reason = :r, updated_at = :t WHERE sid = :sid AND status = 'active'", { r: reason, t: now(), sid: req.sessionID }); }
function loginPrecheck(user) { // returns a failure reason or null
  if (!user) return 'unknown account';
  const st = user.account_status || (user.is_active ? 'active' : 'deactivated');
  if (st === 'suspended') return 'account suspended'; if (st === 'deactivated' || (!user.is_active && st !== 'pending')) return 'account deactivated'; if (st === 'pending') return 'account setup not completed';
  if (user.expires_at && new Date(user.expires_at) < now()) return 'account expired';
  if (user.locked_until && new Date(user.locked_until) > now()) return 'account locked';
  return null;
}
async function loginFailed(user, req, username, reason) {
  await recordLogin(req, { userId: user && user.id, username, status: 'failed', reason });
  await audit(user || null, req, { action: 'failed_login', module: 'users', type: 'user', id: user && user.id, result: 'failure', severity: 'warning', desc: `${username}: ${reason}` });
  if (user && reason === 'invalid credentials') {
    const p = await policies(); const [u] = await q('SELECT failed_logins FROM users WHERE id = :id', { id: user.id }); const n = Number(u.failed_logins || 0) + 1;
    if (n >= (p.failed_threshold || 5)) { await run('UPDATE users SET failed_logins = 0, locked_until = :l WHERE id = :id', { l: new Date(Date.now() + (p.lockout_minutes || 15) * 60000), id: user.id }); await audit(user, req, { action: 'account_locked', module: 'users', type: 'user', id: user.id, severity: 'warning', desc: 'Too many failed logins' }); }
    else await run('UPDATE users SET failed_logins = :n WHERE id = :id', { n, id: user.id });
  }
}
async function listSessions(f, viewer) {
  need(viewer, 'view'); const w = ['1=1']; const r = {}; const sc = await scopeUserIds(viewer);
  if (f.status) { w.push('s.status = :st'); r.st = f.status; } else if (f.all !== '1') w.push("s.status = 'active'");
  if (f.user_id) { w.push('s.user_id = :uid'); r.uid = Number(f.user_id) || 0; }
  if (f.q) { w.push('(lower(u.name) LIKE :q OR lower(s.ip) LIKE :q)'); r.q = like(f.q); }
  if (sc) w.push(`s.user_id IN (${sc.length ? sc.join(',') : 'NULL'})`);
  return page(`FROM iam_sessions s LEFT JOIN users u ON u.id = s.user_id WHERE ${w.join(' AND ')}`, 's.id, s.user_id, u.name AS user_name, s.app, s.device, s.browser, s.os, s.ip, s.login_at, s.last_activity, s.expires_at, s.status, s.revoked_reason', 's.last_activity DESC', f, r, ['s.last_activity', 's.login_at', 's.status']);
}
async function getSession(id, viewer) { need(viewer, 'view'); const [s] = await q('SELECT s.id, s.user_id, u.name AS user_name, s.app, s.device, s.browser, s.os, s.ip, s.login_at, s.last_activity, s.expires_at, s.status, s.revoked_reason FROM iam_sessions s LEFT JOIN users u ON u.id = s.user_id WHERE s.id = :id', { id }); if (!s) throw err(404, 'Session not found.'); return s; }
async function revokeSession(id, actor, req, reason = 'revoked by administrator') {
  need(actor, 'manage'); const [s] = await q('SELECT id, user_id, sid, status FROM iam_sessions WHERE id = :id', { id }); if (!s) throw err(404, 'Session not found.');
  await run("UPDATE iam_sessions SET status = 'revoked', revoked_by = :a, revoked_reason = :r, updated_at = :t WHERE id = :id", { a: actor.id, r: reason, t: now(), id });
  await audit(actor, req, { action: 'session_revoked', module: 'users', type: 'session', id, prev: { status: s.status }, next: { status: 'revoked', user_id: s.user_id }, severity: 'warning' }); return { revoked: true };
}
async function revokeUserSessions(uid, actor, req, exceptSid = null, reason = 'force logout') {
  need(actor, 'manage'); const t = now();
  const [n] = await q("SELECT COUNT(*) AS n FROM iam_sessions WHERE user_id = :u AND status = 'active' AND sid <> :x", { u: uid, x: exceptSid || '' });
  await run("UPDATE iam_sessions SET status = 'revoked', revoked_by = :a, revoked_reason = :r, updated_at = :t WHERE user_id = :u AND status = 'active' AND sid <> :x", { a: actor.id, r: reason, t, u: uid, x: exceptSid || '' });
  await audit(actor, req, { action: 'session_revoked', module: 'users', type: 'user', id: uid, next: { sessions: Number(n.n), reason }, severity: 'warning' }); return { revoked: Number(n.n) };
}
const listLogins = (f, viewer) => {
  need(viewer, 'view'); const w = ['1=1']; const r = {};
  if (f.user_id) { w.push('h.user_id = :uid'); r.uid = Number(f.user_id) || 0; } if (f.status) { w.push('h.status = :st'); r.st = f.status; }
  if (f.from) { w.push('h.event_at >= :f'); r.f = new Date(f.from); } if (f.to) { w.push('h.event_at <= :t'); r.t = new Date(f.to + (String(f.to).length <= 10 ? 'T23:59:59Z' : '')); }
  if (f.q) { w.push('(lower(h.username) LIKE :q OR lower(h.ip) LIKE :q)'); r.q = like(f.q); }
  return page(`FROM iam_login_history h WHERE ${w.join(' AND ')}`, 'h.id, h.user_id, h.username, h.event_at, h.ip, h.device, h.browser, h.os, h.location, h.status, h.reason', 'h.event_at DESC, h.id DESC', f, r, ['h.event_at', 'h.status', 'h.username']);
};
async function loginsCsv(f, viewer) { need(viewer, 'export'); const d = await listLogins({ ...f, page: 1, per_page: 100 }, viewer); return csv(d.rows, ['id', 'username', 'event_at', 'ip', 'device', 'browser', 'os', 'status', 'reason']); }

/* ---------------- audit queries ---------------- */
function listAudit(f, viewer, securityOnly) {
  need(viewer, 'view'); const w = ['1=1']; const r = {};
  if (securityOnly) w.push("(a.severity <> 'info' OR a.result <> 'success')");
  const eq = { actor: 'a.actor_id', module: 'a.module', action: 'a.action', result: 'a.result', severity: 'a.severity', role: 'a.actor_role' };
  for (const [k, col] of Object.entries(eq)) if (f[k]) { w.push(`${col} = :${k}`); r[k] = f[k]; }
  if (f.resource_type) { w.push('a.resource_type = :rt'); r.rt = f.resource_type; } if (f.resource_id) { w.push('a.resource_id = :rid'); r.rid = String(f.resource_id); }
  if (f.from) { w.push('a.event_at >= :f'); r.f = new Date(f.from); } if (f.to) { w.push('a.event_at <= :t'); r.t = new Date(f.to + (String(f.to).length <= 10 ? 'T23:59:59Z' : '')); }
  if (f.q) { w.push('(lower(a.description) LIKE :q OR lower(a.actor_name) LIKE :q OR lower(a.action) LIKE :q)'); r.q = like(f.q); }
  return page(`FROM iam_audit_logs a WHERE ${w.join(' AND ')}`, 'a.id, a.actor_id, a.actor_name, a.actor_role, a.action, a.module, a.resource_type, a.resource_id, a.result, a.severity, a.description, a.ip, a.device, a.event_at', 'a.event_at DESC, a.id DESC', f, r, ['a.event_at', 'a.action', 'a.module', 'a.result']);
}
async function auditCsv(f, viewer, sec) { need(viewer, 'export'); const d = await listAudit({ ...f, page: 1, per_page: 100 }, viewer, sec); await audit(viewer, null, { action: 'audit_log_exported', module: 'users', desc: `${d.total} rows` }); return csv(d.rows, ['id', 'event_at', 'actor_name', 'actor_role', 'action', 'module', 'resource_type', 'resource_id', 'result', 'severity', 'description', 'ip', 'device']); }
async function auditGet(id, viewer) { need(viewer, 'view'); const [a] = await q('SELECT * FROM iam_audit_logs WHERE id = :id', { id }); if (!a) throw err(404, 'Event not found.'); for (const k of ['previous_value', 'new_value']) { try { a[k] = a[k] ? JSON.parse(a[k]) : null; } catch (_) { /* keep */ } } return a; }

async function page(from, cols, order, f, r, sortable) {
  const per = Math.min(100, Math.max(1, Number(f.per_page) || 20)); const pg = Math.max(1, Number(f.page) || 1);
  let ord = order; if (f.sort && sortable.includes(f.sort)) ord = `${f.sort} ${String(f.dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC'}`;
  const [{ n }] = await q(`SELECT COUNT(*) AS n ${from}`, r);
  const rows = await q(`SELECT ${cols} ${from} ORDER BY ${ord} LIMIT ${per} OFFSET ${(pg - 1) * per}`, r);
  return { rows, total: Number(n), page: pg, per_page: per, pages: Math.max(1, Math.ceil(Number(n) / per)) };
}
const csv = (rows, cols) => [cols.join(','), ...rows.map((r) => cols.map((c) => { let v = r[c] == null ? '' : String(r[c]); if (/^[=+\-@]/.test(v)) v = "'" + v; return `"${v.replace(/"/g, '""')}"`; }).join(','))].join('\n');

/* ---------------- scope ---------------- */
async function branchIds(uid) { const t = now(); const rows = await q("SELECT branch_id FROM iam_user_branches WHERE user_id = :u AND status = 'Active' AND (effective_from IS NULL OR effective_from <= :t) AND (expires_at IS NULL OR expires_at > :t)", { u: uid, t }); return rows.map((r) => Number(r.branch_id)); }
/** null = unrestricted. Otherwise the staff user ids visible to a branch/department/own scoped administrator. */
async function scopeUserIds(viewer) {
  if (!viewer || viewer.role === 'super_admin') return null;
  const [u] = await q('SELECT access_scope, department_id FROM users WHERE id = :id', { id: viewer.id }); const sc = (u && u.access_scope) || 'department';
  if (sc === 'all') return null;
  if (sc === 'own' || sc === 'assigned') return [viewer.id];
  if (sc === 'department') { if (!u.department_id) return [viewer.id]; return (await q('SELECT id FROM users WHERE department_id = :d', { d: u.department_id })).map((x) => Number(x.id)); }
  const bs = await branchIds(viewer.id); if (!bs.length) return [viewer.id];
  const rows = await q(`SELECT DISTINCT user_id AS id FROM iam_user_branches WHERE branch_id IN (${bs.join(',')}) AND status = 'Active' UNION SELECT id FROM users WHERE branch_id IN (${bs.join(',')})`);
  return rows.map((x) => Number(x.id)).concat([viewer.id]);
}
/** Sync (cached) branch scope for other modules' list queries: null = unrestricted, else the authorised branch ids. */
function branchScopeIds(u, fallbackId) {
  if (!u || u.role === 'super_admin') return null;
  const e = cache.branches.get(Number(u.id)); const ids = new Set(e ? e.ids : []); if (fallbackId) ids.add(Number(fallbackId));
  if (e && e.scope === 'all' && !e.off) return null;
  return ids.size ? [...ids] : undefined;   // undefined = no IAM data (caller falls back to the legacy single-branch rule)
}
/** Express middleware: per-action (view/create/edit/delete/export) enforcement for portal module routes, driven by the permission matrix. */
function actionGuard(req, res, next) {
  const u = req.user; if (!u || u.role === 'super_admin' || !cache.loaded) return next();
  const m = /^\/admin\/([a-z0-9-]+?)(?:-api)?(?:\/|$|\?)/.exec(req.path); if (!m) return next();
  const mod = m[1]; if (mod === 'users' || mod === 'dashboard' || mod === 'iam' || !cache.modules.has(mod) || !cache.roles.has(u.role)) return next();
  const kw = req.method !== 'GET' ? /(^|[\/-])(approve|reject|assign|import)(\/|$|-)/.exec(req.path) : null;   // every role is governed on every action (built-in roles were granted these where they could already create)
  const action = kw ? kw[2] : /(^|\/)export(\/|$)/.test(req.path) ? 'export' : { GET: 'view', HEAD: 'view', POST: 'create', PUT: 'edit', PATCH: 'edit', DELETE: 'delete' }[req.method];
  if (!action || action === 'view' || hasPerm(u.role, mod, action)) return next();
  audit(u, req, { action: 'unauthorized_access', module: mod, result: 'denied', severity: 'warning', desc: `${req.method} ${req.originalUrl}: missing ${mod}:${action}` });
  return req.expectsJson && req.expectsJson() ? res.status(403).json({ success: false, message: `You do not have permission (${mod}:${action}).` }) : res.status(403).render('auth/denied', { code: 403 });
}
/** Branch ids a user may see in data queries (null = all). Services apply this in WHERE clauses. */
async function allowedBranches(u) { if (!u || u.role === 'super_admin') return null; const [x] = await q('SELECT access_scope, scope_expires_at FROM users WHERE id = :id', { id: u.id }); if (x && x.access_scope === 'all' && !(x.scope_expires_at && new Date(x.scope_expires_at) < now())) return null; return branchIds(u.id); }

/* ---------------- users directory ---------------- */
const SELF = 'u.id, u.name, u.username, u.email, u.phone, u.user_type, u.role, u.designation, u.account_status, u.is_active, u.tfa_enabled, u.require_2fa, u.last_login_at, u.created_at, u.locked_until, u.access_scope, d.name AS department, b.name AS branch';
async function listUsers(f, viewer) {
  need(viewer, 'view'); const r = { tt: true, tf: false }; const apps = f.source === 'app'; const staffOnly = f.source === 'staff';
  const sc = await scopeUserIds(viewer);
  let sqlStaff = `SELECT 'U-' || u.id AS uid, 'staff' AS source, ${SELF} FROM users u LEFT JOIN departments d ON d.id = u.department_id LEFT JOIN branches b ON b.id = u.branch_id WHERE 1=1`;
  if (sc) sqlStaff += ` AND u.id IN (${sc.length ? sc.join(',') : 'NULL'})`;
  const flt = (col, k) => { if (f[k]) { sqlStaff += ` AND ${col} = :${k}`; r[k] = f[k]; } };
  flt('u.user_type', 'user_type'); flt('u.role', 'role'); flt('u.account_status', 'status'); flt('u.department_id', 'department_id'); flt('u.branch_id', 'branch_id');
  if (f.tfa === 'enabled') sqlStaff += ' AND u.tfa_enabled = :tt'; if (f.tfa === 'disabled') sqlStaff += ' AND (u.tfa_enabled = :tf OR u.tfa_enabled IS NULL)';
  if (f.q) { sqlStaff += ' AND (lower(u.name) LIKE :q OR lower(u.email) LIKE :q OR lower(u.username) LIKE :q OR lower(u.phone) LIKE :q)'; r.q = like(f.q); }
  let sqlApp = `SELECT 'A-' || a.id AS uid, 'app' AS source, a.id, a.name, NULL AS username, a.email, a.phone, COALESCE(a.account_type, a.role) AS user_type, a.role, NULL AS designation, CASE WHEN a.is_active THEN 'active' ELSE 'deactivated' END AS account_status, a.is_active, NULL AS tfa_enabled, NULL AS require_2fa, NULL AS last_login_at, a.created_at, NULL AS locked_until, NULL AS access_scope, NULL AS department, NULL AS branch FROM app_accounts a WHERE 1=1`;
  if (f.user_type) sqlApp += ' AND lower(COALESCE(a.account_type, a.role)) = lower(:user_type)'; if (f.role) sqlApp += ' AND a.role = :role';
  if (f.status) sqlApp += ` AND ${f.status === 'active' ? 'a.is_active = :tt' : f.status === 'deactivated' ? 'a.is_active = :tf' : '1=0'}`;
  if (f.department_id || f.branch_id || f.tfa) sqlApp += ' AND 1=0';
  if (f.q) sqlApp += ' AND (lower(a.name) LIKE :q OR lower(a.email) LIKE :q OR lower(a.phone) LIKE :q)';
  if (sc) sqlApp += ' AND 1=0'; // scoped administrators never see app accounts
  const from = apps ? sqlApp : (staffOnly ? sqlStaff : `${sqlStaff} UNION ALL ${sqlApp}`);
  const per = Math.min(100, Math.max(1, Number(f.per_page) || 20)); const pg = Math.max(1, Number(f.page) || 1);
  const cols = { name: 'name', email: 'email', status: 'account_status', last_login: 'last_login_at', created: 'created_at', type: 'user_type' }; const ord = `${cols[f.sort] || 'created_at'} ${String(f.dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC'}, uid`;
  const [{ n }] = await q(`SELECT COUNT(*) AS n FROM (${from}) x`, r);
  const rows = await q(`SELECT * FROM (${from}) x ORDER BY ${ord} LIMIT ${per} OFFSET ${(pg - 1) * per}`, r);
  return { rows, total: Number(n), page: pg, per_page: per, pages: Math.max(1, Math.ceil(Number(n) / per)) };
}
async function usersCsv(f, viewer) { need(viewer, 'export'); const d = await listUsers({ ...f, page: 1, per_page: 100 }, viewer); await audit(viewer, null, { action: 'user_directory_exported', module: 'users', desc: `${d.total} rows` }); return csv(d.rows, ['uid', 'name', 'username', 'email', 'phone', 'user_type', 'role', 'department', 'designation', 'branch', 'account_status', 'tfa_enabled', 'last_login_at', 'created_at']); }
async function summary(viewer) {
  need(viewer, 'view'); const one = async (s, r) => Number((await q(s, r))[0].n); const d1 = new Date(Date.now() - 864e5); const t = now();
  return { staff: await one('SELECT COUNT(*) AS n FROM users'), app_accounts: await one('SELECT COUNT(*) AS n FROM app_accounts'), suspended: await one("SELECT COUNT(*) AS n FROM users WHERE account_status = 'suspended'"), tfa: await one('SELECT COUNT(*) AS n FROM users WHERE tfa_enabled = :t', { t: true }), active_sessions: await one("SELECT COUNT(*) AS n FROM iam_sessions WHERE status = 'active'"), failed_24h: await one("SELECT COUNT(*) AS n FROM iam_login_history WHERE status = 'failed' AND event_at > :d", { d: d1 }), logins_24h: await one("SELECT COUNT(*) AS n FROM iam_login_history WHERE status = 'success' AND event_at > :d", { d: d1 }), events_24h: await one('SELECT COUNT(*) AS n FROM iam_audit_logs WHERE event_at > :d', { d: d1 }), roles: await one('SELECT COUNT(*) AS n FROM iam_roles'), locked: await one('SELECT COUNT(*) AS n FROM users WHERE locked_until > :t', { t }) };
}
async function reference(viewer) {
  need(viewer, 'view');
  return { roles: await q('SELECT id, code, name, category, status, is_privileged FROM iam_roles ORDER BY name'), departments: await q('SELECT id, name FROM departments ORDER BY name'), branches: await q('SELECT id, code, name FROM branches ORDER BY name'),
    managers: await q("SELECT id, name FROM users WHERE account_status = 'active' ORDER BY name"), user_types: USER_TYPES, scopes: SCOPES, statuses: STATUSES, actions: ACTIONS,
    modules: Object.entries(Portal.modules()).map(([k, m]) => ({ key: k, title: m.title || k, screens: Object.entries(m.screens || {}).map(([s, v]) => ({ slug: s, title: v.title || s })) })),
    me: { id: viewer.id, name: viewer.name, role: viewer.role, perms: viewer.role === 'super_admin' ? ['*'] : effectivePerms(viewer.role).filter((p) => p.startsWith('users:')) }, policies: await policies() };
}
async function getUser(uid, viewer) {
  need(viewer, 'view'); const m = /^([UA])-?(\d+)$/.exec(String(uid)); if (!m) throw err(404, 'User not found.'); const id = Number(m[2]);
  if (m[1] === 'A') { const [a] = await q('SELECT id, name, email, phone, role, account_type, is_active, country, created_at FROM app_accounts WHERE id = :id', { id }); if (!a) throw err(404, 'User not found.'); const sc0 = await scopeUserIds(viewer); if (sc0) throw err(403, 'Outside your access scope.'); return { source: 'app', user: a, permissions: [], sessions: [], logins: [] }; }
  const sc = await scopeUserIds(viewer); if (sc && !sc.includes(id)) throw err(403, 'This user is outside your access scope.');
  const [u] = await q(`SELECT ${SELF}, u.department_id, u.branch_id, u.reporting_manager_id, u.expires_at, u.must_change_password, u.scope_effective_from, u.scope_expires_at, u.failed_logins, u.login_policy FROM users u LEFT JOIN departments d ON d.id = u.department_id LEFT JOIN branches b ON b.id = u.branch_id WHERE u.id = :id`, { id }); if (!u) throw err(404, 'User not found.');
  const [role] = await q('SELECT id, code, name FROM iam_roles WHERE code = :c', { c: u.role });
  return { source: 'staff', user: u, roles: role ? [role] : [], permissions: effectivePerms(u.role), branches: await q('SELECT ub.branch_id, br.name, ub.is_primary, ub.effective_from, ub.expires_at, ub.status FROM iam_user_branches ub JOIN branches br ON br.id = ub.branch_id WHERE ub.user_id = :u ORDER BY ub.is_primary DESC', { u: id }),
    sessions: (await listSessions({ user_id: id, per_page: 20, all: '1' }, viewer)).rows, logins: (await listLogins({ user_id: id, per_page: 20 }, viewer)).rows, history: (await listAudit({ resource_type: 'user', resource_id: id, per_page: 30 }, viewer)).rows, tfa: await tfaStatus(id) };
}
async function userPerms(uid, viewer) { const d = await getUser(uid, viewer); return { role: d.user.role, permissions: d.permissions }; }

/* ---------------- create / edit ---------------- */
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/; const UNAME = /^[a-z0-9._-]{3,40}$/i;
async function assertCanGrantRole(actor, roleCode) {
  const [r] = await q('SELECT code, status, is_privileged FROM iam_roles WHERE code = :c', { c: roleCode }); if (!r) throw err(422, 'Unknown role.', { role: 'Unknown role.' });
  if (r.status !== 'Active') throw err(422, 'Role is inactive.', { role: 'Role is inactive.' });
  if (actor.role === 'super_admin') return r;
  if (r.is_privileged) throw err(403, 'Only a Super Admin can assign a privileged role.');
  const mine = new Set(effectivePerms(actor.role)); const missing = effectivePerms(roleCode).filter((p) => !mine.has(p));
  if (missing.length) throw err(403, 'Privilege escalation blocked: that role holds permissions you do not have (' + missing.slice(0, 3).join(', ') + (missing.length > 3 ? '…' : '') + ').');
  return r;
}
async function validateUser(b, id) {
  const e = {}; const v = (k, m) => { e[k] = m; };
  if (!String(b.name || '').trim()) v('name', 'Full name is required.');
  if (!EMAIL.test(String(b.email || ''))) v('email', 'A valid email is required.');
  const username = String(b.username || String(b.email || '').split('@')[0] || '').toLowerCase(); if (!UNAME.test(username)) v('username', 'Username: 3-40 letters, numbers, . _ -');
  if (!b.role) v('role', 'Role is required.'); if (b.user_type && !USER_TYPES.includes(b.user_type)) v('user_type', 'Invalid user type.');
  if (b.phone && !/^\+?[0-9 ()-]{6,20}$/.test(b.phone)) v('phone', 'Invalid phone number.');
  if (b.expires_at && Number.isNaN(Date.parse(b.expires_at))) v('expires_at', 'Invalid date.');
  if (b.department_id && !(await q('SELECT id FROM departments WHERE id = :i', { i: b.department_id })).length) v('department_id', 'Unknown department.');
  for (const bid of [b.branch_id, ...(b.extra_branches || [])].filter(Boolean)) if (!(await q('SELECT id FROM branches WHERE id = :i', { i: bid })).length) v('branch_id', 'Unknown branch.');
  if (b.reporting_manager_id && Number(b.reporting_manager_id) === Number(id)) v('reporting_manager_id', 'A user cannot report to themselves.');
  if (Object.keys(e).length) throw err(422, 'Validation failed.', e);
  const x = { em: String(b.email).toLowerCase(), un: username, id: id || 0 };
  if ((await q('SELECT id FROM users WHERE lower(email) = :em AND id <> :id', x)).length || (await q('SELECT id FROM app_accounts WHERE lower(email) = :em', x)).length) throw err(409, 'That email is already registered.', { email: 'Email already in use.' });
  if ((await q('SELECT id FROM users WHERE lower(username) = :un AND id <> :id', x)).length) throw err(409, 'That username is already taken.', { username: 'Username already taken.' });
  return username;
}
async function createUser(b, actor, req) {
  need(actor, 'create'); const username = await validateUser(b, null); const role = await assertCanGrantRole(actor, b.role);
  const type = b.user_type || (role.code === 'super_admin' ? 'Super Admin' : 'Admin');
  if ((type === 'Super Admin' || role.code === 'super_admin') && actor.role !== 'super_admin') throw err(403, 'Only a Super Admin can create Super Admins.');
  const invite = crypto.randomBytes(32).toString('hex'); const t = now(); const p = await policies();
  const needTfa = b.require_2fa === true || b.require_2fa === 'true' || (p.enforce_2fa_roles || []).includes(role.code);
  const email = String(b.email).toLowerCase();
  const id = await sq.transaction(async (tx) => {
    const pw = await Hash.make(crypto.randomBytes(24).toString('hex'), 8);
    await run(`INSERT INTO users (name, email, username, phone, role, user_type, designation, department_id, branch_id, reporting_manager_id, password, is_active, account_status, require_2fa, must_change_password, expires_at, invite_token_hash, invite_expires_at, login_policy, access_scope, created_at, updated_at)
      VALUES (:name,:email,:un,:phone,:role,:type,:desig,:dept,:branch,:mgr,:pw,:active,:st,:tfa,:mcp,:exp,:ih,:ie,:lp,:scope,:t,:t)`, {
      name: String(b.name).trim(), email, un: username, phone: b.phone || null, role: role.code, type, desig: b.designation || null, dept: b.department_id || null, branch: b.branch_id || null, mgr: b.reporting_manager_id || null, pw,
      active: false, st: 'pending', tfa: !!needTfa, mcp: b.must_change_password !== false, exp: b.expires_at ? new Date(b.expires_at) : null, ih: crypto.createHash('sha256').update(invite).digest('hex'), ie: new Date(t.getTime() + 72 * 3600000), lp: b.login_policy || null, scope: SCOPES.includes(b.access_scope) ? b.access_scope : 'department', t }, tx);
    const [row] = await sq.query('SELECT id FROM users WHERE lower(email) = :e', { replacements: { e: email }, type: 'SELECT', transaction: tx });
    const branches = [...new Set([b.branch_id, ...(b.extra_branches || [])].filter(Boolean).map(Number))];
    for (const bid of branches) await run('INSERT INTO iam_user_branches (user_id, branch_id, is_primary, status, granted_by, created_at, updated_at) VALUES (:u,:b,:p,:s,:g,:t,:t)', { u: row.id, b: bid, p: Number(bid) === Number(b.branch_id), s: 'Active', g: actor.id, t }, tx);
    return row.id;
  });
  await audit(actor, req, { action: 'user_created', module: 'users', type: 'user', id, next: { name: b.name, email, role: role.code, user_type: type, department_id: b.department_id, branch_id: b.branch_id }, desc: `User ${email} created (invitation issued)` });
  const link = `/setup-account?token=${invite}&email=${encodeURIComponent(email)}`;
  try { await require('../utils/mailer').raw(`You have been invited to the ASHIA Logistics admin portal. Set your password (valid 72 hours): ${(process.env.APP_URL || '')}${link}`, { to: email, subject: 'Your ASHIA account invitation' }); } catch (_) { /* mail optional */ }
  return { id, uid: 'U-' + id, status: 'pending', invitation_link: link, invitation_expires_hours: 72 };
}
async function completeSetup(email, token, password, req) {
  const [u] = await q('SELECT * FROM users WHERE lower(email) = :e', { e: String(email || '').toLowerCase() });
  const h = crypto.createHash('sha256').update(String(token || '')).digest('hex');
  if (!u || !u.invite_token_hash || u.invite_token_hash !== h || new Date(u.invite_expires_at) < now()) throw err(400, 'This invitation link is invalid or has expired.');
  await checkPassword(password, u); const t = now(); let hist = []; try { hist = JSON.parse(u.password_history || '[]'); } catch (_) { /* */ }
  const hash = await Hash.make(password); hist.push(hash);
  const st = u.account_status === 'pending' ? 'active' : u.account_status; // a password reset never re-activates a suspended account
  await run('UPDATE users SET password = :p, password_history = :h, password_changed_at = :t, invite_token_hash = NULL, invite_expires_at = NULL, is_active = :a, account_status = :st, must_change_password = :m, failed_logins = 0, locked_until = NULL, updated_at = :t WHERE id = :id', { p: hash, h: JSON.stringify(hist.slice(-12)), t, a: st === 'active', st, m: false, id: u.id });
  await audit({ id: u.id, name: u.name, role: u.role }, req, { action: 'password_changed', module: 'users', type: 'user', id: u.id, desc: 'Password set via secure invitation/reset link' }); return { ok: true };
}
async function updateUser(uid, b, actor, req) {
  need(actor, 'edit'); const id = Number(String(uid).replace(/^U-/, '')); const [cur] = await q('SELECT * FROM users WHERE id = :id', { id }); if (!cur) throw err(404, 'User not found.');
  const sc = await scopeUserIds(actor); if (sc && !sc.includes(id)) throw err(403, 'This user is outside your access scope.');
  if (cur.role === 'super_admin' && actor.role !== 'super_admin') throw err(403, 'Only a Super Admin can modify a Super Admin.');
  const merged = { ...cur, ...b, role: b.role || cur.role, email: b.email || cur.email, name: b.name || cur.name, username: b.username || cur.username || String(cur.email).split('@')[0] };
  const username = await validateUser({ ...merged, extra_branches: [] }, id);
  if (merged.role !== cur.role) { if (id === actor.id) throw err(403, 'You cannot change your own role.'); await assertCanGrantRole(actor, merged.role); if (cur.role === 'super_admin') await assertNotLastSuperAdmin(id); }
  const t = now(); const set = { name: merged.name, email: String(merged.email).toLowerCase(), username, phone: merged.phone || null, role: merged.role, user_type: merged.user_type || cur.user_type, designation: merged.designation ?? cur.designation, department_id: merged.department_id || null, reporting_manager_id: merged.reporting_manager_id || null, require_2fa: b.require_2fa === undefined ? !!cur.require_2fa : (b.require_2fa === true || b.require_2fa === 'true'), must_change_password: b.must_change_password === undefined ? !!cur.must_change_password : !!b.must_change_password, expires_at: b.expires_at !== undefined ? (b.expires_at ? new Date(b.expires_at) : null) : cur.expires_at, login_policy: b.login_policy ?? cur.login_policy };
  if (b.branch_id !== undefined) set.branch_id = b.branch_id || null;
  await run(`UPDATE users SET ${Object.keys(set).map((k) => `${k} = :${k}`).join(', ')}, updated_at = :t WHERE id = :id`, { ...set, t, id });
  if (b.branch_id) await setPrimaryBranch(id, Number(b.branch_id), actor);
  const diff = (o) => Object.fromEntries(Object.keys(set).filter((k) => String(cur[k] ?? '') !== String(set[k] ?? '')).map((k) => [k, o[k] ?? null]));
  await audit(actor, req, { action: merged.role !== cur.role ? 'user_role_changed' : 'user_updated', module: 'users', type: 'user', id, prev: diff(cur), next: diff(set), desc: `User ${cur.email} updated` });
  if (merged.role !== cur.role) await revokeUserSessions(id, actor, req, null, 'role changed');
  return { id, updated: true };
}
async function assertNotLastSuperAdmin(id) { const n = Number((await q("SELECT COUNT(*) AS n FROM users WHERE role = 'super_admin' AND is_active = :a AND id <> :id", { a: true, id }))[0].n); if (n < 1) throw err(409, 'The last active Super Admin cannot be removed, demoted or deactivated.'); }
async function setStatus(uid, action, body, actor, req) {
  need(actor, 'manage'); const m = /^([UA])-?(\d+)$/.exec(String(uid)); if (!m) throw err(404, 'User not found.'); const id = Number(m[2]);
  const target = { activate: 'active', deactivate: 'deactivated', suspend: 'suspended', unlock: 'active' }[action]; if (!target) throw err(400, 'Unknown action.');
  if (m[1] === 'A') {
    const [a] = await q('SELECT id, is_active FROM app_accounts WHERE id = :id', { id }); if (!a) throw err(404, 'User not found.');
    const sc0 = await scopeUserIds(actor); if (sc0) throw err(403, 'Outside your access scope.');
    await run('UPDATE app_accounts SET is_active = :a, updated_at = :t WHERE id = :id', { a: target === 'active', t: now(), id });
    if (target !== 'active') await run('UPDATE api_refresh_tokens SET revoked_at = :t WHERE user_id = :u AND revoked_at IS NULL', { t: now(), u: id }).catch(() => {});
    await audit(actor, req, { action: `app_account_${action}`, module: 'users', type: 'app_account', id, prev: { is_active: a.is_active }, next: { is_active: target === 'active' }, severity: 'warning' }); return { status: target };
  }
  const [u] = await q('SELECT * FROM users WHERE id = :id', { id }); if (!u) throw err(404, 'User not found.');
  const sc = await scopeUserIds(actor); if (sc && !sc.includes(id)) throw err(403, 'This user is outside your access scope.');
  if (u.role === 'super_admin' && actor.role !== 'super_admin') throw err(403, 'Only a Super Admin can change a Super Admin account.');
  if (target !== 'active') { if (id === actor.id) throw err(409, 'You cannot deactivate or suspend your own account.'); if (u.role === 'super_admin') await assertNotLastSuperAdmin(id); }
  if (action === 'activate' && u.account_status === 'pending') throw err(409, 'Account has not completed invitation setup.');
  const reason = body && body.reason ? String(body.reason).slice(0, 200) : null;
  await run('UPDATE users SET account_status = :s, is_active = :a, failed_logins = 0, locked_until = NULL, updated_at = :t WHERE id = :id', { s: target, a: target === 'active', t: now(), id });
  if (target !== 'active') await revokeUserSessions(id, actor, req, null, `account ${target}`);
  await audit(actor, req, { action: action === 'unlock' ? 'account_unlocked' : action === 'suspend' ? 'user_suspended' : `user_${action}d`, module: 'users', type: 'user', id, prev: { status: u.account_status, locked: !!u.locked_until }, next: { status: target, reason }, severity: 'warning' });
  return { status: target };
}
async function passwordReset(uid, actor, req, force) {
  need(actor, 'manage'); const id = Number(String(uid).replace(/^U-/, '')); const [u] = await q('SELECT id, email, name, role FROM users WHERE id = :id', { id }); if (!u) throw err(404, 'User not found.');
  const sc = await scopeUserIds(actor); if (sc && !sc.includes(id)) throw err(403, 'This user is outside your access scope.');
  if (u.role === 'super_admin' && actor.role !== 'super_admin') throw err(403, 'Only a Super Admin can reset a Super Admin password.');
  const invite = crypto.randomBytes(32).toString('hex'); await run('UPDATE users SET invite_token_hash = :h, invite_expires_at = :e, must_change_password = :m WHERE id = :id', { h: crypto.createHash('sha256').update(invite).digest('hex'), e: new Date(Date.now() + 24 * 3600000), m: true, id });
  if (force) await revokeUserSessions(id, actor, req, null, 'forced password reset');
  await audit(actor, req, { action: force ? 'password_reset_forced' : 'password_reset_initiated', module: 'users', type: 'user', id, severity: 'warning' });
  const link = `/setup-account?token=${invite}&email=${encodeURIComponent(u.email)}`;
  try { await require('../utils/mailer').raw(`An administrator started a password reset for your ASHIA account. Set a new password (valid 24 hours): ${(process.env.APP_URL || '')}${link}`, { to: u.email, subject: 'Password reset' }); } catch (_) { /* optional */ }
  return { reset_link: link, expires_hours: 24 };
}

/* ---------------- roles ---------------- */
async function listRoles(f, viewer) {
  need(viewer, 'view'); const w = ['1=1']; const r = {}; if (f.q) { w.push('(lower(r.name) LIKE :q OR lower(r.code) LIKE :q)'); r.q = like(f.q); } if (f.status) { w.push('r.status = :s'); r.s = f.status; } if (f.category) { w.push('r.category = :c'); r.c = f.category; }
  return page(`FROM iam_roles r WHERE ${w.join(' AND ')}`, 'r.id, r.code, r.name, r.category, r.description, r.status, r.is_system, r.is_privileged, r.parent_id, r.created_at, (SELECT COUNT(*) FROM users u WHERE u.role = r.code) AS members, (SELECT COUNT(*) FROM iam_role_permissions rp WHERE rp.role_id = r.id) AS permission_count', 'r.created_at DESC, r.id DESC', f, r, ['r.name', 'r.status', 'r.category', 'r.created_at']);
}
async function getRole(id, viewer) { need(viewer, 'view'); const [r] = await q('SELECT * FROM iam_roles WHERE id = :id', { id }); if (!r) throw err(404, 'Role not found.'); return { ...r, permissions: effectivePerms(r.code), members: Number((await q('SELECT COUNT(*) AS n FROM users WHERE role = :c', { c: r.code }))[0].n), history: (await listAudit({ resource_type: 'role', resource_id: id, per_page: 30 }, viewer)).rows }; }
async function roleMembers(id, viewer) { need(viewer, 'view'); const [r] = await q('SELECT code FROM iam_roles WHERE id = :id', { id }); if (!r) throw err(404, 'Role not found.'); return q('SELECT u.id, u.name, u.email, u.account_status, u.designation FROM users u WHERE u.role = :c ORDER BY u.name', { c: r.code }); }
async function cycle(id, parentId) { let cur = parentId; const seen = new Set(); while (cur) { if (Number(cur) === Number(id)) return true; if (seen.has(Number(cur))) return true; seen.add(Number(cur)); const [p] = await q('SELECT parent_id FROM iam_roles WHERE id = :i', { i: cur }); cur = p && p.parent_id; } return false; }
async function saveRole(b, id, actor, req) {
  need(actor, 'manage'); const e = {}; const cur = id ? (await q('SELECT * FROM iam_roles WHERE id = :id', { id }))[0] : null; if (id && !cur) throw err(404, 'Role not found.');
  const name = String(b.name ?? (cur && cur.name) ?? '').trim(); const code = String(b.code ?? (cur && cur.code) ?? name).toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  if (!name) e.name = 'Role name is required.'; if (!/^[a-z][a-z0-9_]{1,58}$/.test(code)) e.code = 'Role code: lowercase letters, numbers, underscore.';
  if (b.status && !['Active', 'Inactive'].includes(b.status)) e.status = 'Invalid status.';
  if (Object.keys(e).length) throw err(422, 'Validation failed.', e);
  if ((await q('SELECT id FROM iam_roles WHERE (lower(code) = :c OR lower(name) = :n) AND id <> :id', { c: code, n: name.toLowerCase(), id: id || 0 })).length) throw err(409, 'A role with that name or code already exists.', { name: 'Duplicate role.' });
  if (cur && cur.is_system && code !== cur.code) throw err(409, 'System role codes cannot be changed (they are referenced by existing users).');
  if (cur && cur.is_privileged && actor.role !== 'super_admin') throw err(403, 'Only a Super Admin can modify a privileged role.');
  if (b.parent_id) { if (!(await q('SELECT id FROM iam_roles WHERE id = :i', { i: b.parent_id })).length) throw err(422, 'Unknown parent role.', { parent_id: 'Unknown role.' }); if (id && await cycle(id, b.parent_id)) throw err(422, 'Circular role inheritance is not allowed.', { parent_id: 'Would create a cycle.' }); }
  const t = now(); const status = b.status || (cur && cur.status) || 'Active';
  if (cur && status === 'Inactive' && cur.status === 'Active') { if (cur.is_privileged) throw err(409, 'A privileged system role cannot be deactivated.'); if (Number((await q('SELECT COUNT(*) AS n FROM users WHERE role = :c AND is_active = :a', { c: cur.code, a: true }))[0].n)) throw err(409, 'Reassign the active members of this role before deactivating it.'); }
  const vals = { name, code, category: b.category || (cur && cur.category) || 'Custom', description: b.description ?? (cur && cur.description) ?? null, status, dept: b.department_scope ?? (cur && cur.department_scope) ?? null, br: b.branch_scope ?? (cur && cur.branch_scope) ?? null, parent: b.parent_id !== undefined ? (b.parent_id || null) : (cur && cur.parent_id) || null, t };
  let rid = id;
  await sq.transaction(async (tx) => {
    if (cur) await run('UPDATE iam_roles SET name=:name, code=:code, category=:category, description=:description, status=:status, department_scope=:dept, branch_scope=:br, parent_id=:parent, updated_at=:t WHERE id=:id', { ...vals, id }, tx);
    else { await run('INSERT INTO iam_roles (code, name, category, description, status, is_system, is_privileged, department_scope, branch_scope, parent_id, created_by, created_at, updated_at) VALUES (:code,:name,:category,:description,:status,:sys,:priv,:dept,:br,:parent,:by,:t,:t)', { ...vals, sys: false, priv: false, by: actor.id }, tx); rid = (await sq.query('SELECT id FROM iam_roles WHERE code = :c', { replacements: { c: code }, type: 'SELECT', transaction: tx }))[0].id; }
    if (Array.isArray(b.permissions)) await writePerms(rid, b.permissions, actor, tx, cur ? cur.code : null);
  });
  await refresh();
  await audit(actor, req, { action: cur ? 'role_updated' : 'role_created', module: 'users', type: 'role', id: rid, prev: cur ? { name: cur.name, status: cur.status, category: cur.category, parent_id: cur.parent_id } : null, next: { name, code, status, category: vals.category, parent_id: vals.parent }, severity: 'warning' });
  return { id: rid, code };
}
async function writePerms(roleId, keys, actor, tx, roleCode) {
  const valid = new Map((await q('SELECT id, module, action FROM iam_permissions')).map((p) => [`${p.module}:${p.action}`, p.id])); const want = [...new Set(keys.map(String))];
  const bad = want.filter((k) => !valid.has(k)); if (bad.length) throw err(422, 'Unknown permission: ' + bad[0], { permissions: 'Unknown permission.' });
  if (roleCode === 'super_admin') throw err(409, 'The Super Admin role is protected and always holds every permission.');
  if (actor.role !== 'super_admin') { const mine = new Set(effectivePerms(actor.role)); const esc = want.filter((k) => !mine.has(k)); if (esc.length) throw err(403, 'Privilege escalation blocked: you cannot grant permissions you do not hold (' + esc[0] + ').'); }
  await run('DELETE FROM iam_role_permissions WHERE role_id = :r', { r: roleId }, tx);
  for (const k of want) await run('INSERT INTO iam_role_permissions (role_id, permission_id, created_at, updated_at) VALUES (:r,:p,:t,:t)', { r: roleId, p: valid.get(k), t: now() }, tx);
}
async function duplicateRole(id, b, actor, req) { need(actor, 'manage'); const [r] = await q('SELECT * FROM iam_roles WHERE id = :id', { id }); if (!r) throw err(404, 'Role not found.'); if (r.is_privileged && actor.role !== 'super_admin') throw err(403, 'Only a Super Admin can duplicate a privileged role.'); return saveRole({ name: b.name || `${r.name} (copy)`, code: b.code, category: 'Custom', description: r.description, permissions: effectivePerms(r.code) }, null, actor, req); }
async function assignRole(id, userId, actor, req, remove) {
  need(actor, 'assign'); const [r] = await q('SELECT * FROM iam_roles WHERE id = :id', { id }); if (!r) throw err(404, 'Role not found.'); const [u] = await q('SELECT id, role, name FROM users WHERE id = :u', { u: userId }); if (!u) throw err(404, 'User not found.');
  const sc = await scopeUserIds(actor); if (sc && !sc.includes(Number(userId))) throw err(403, 'This user is outside your access scope.');
  if (u.role === 'super_admin' && actor.role !== 'super_admin') throw err(403, 'Only a Super Admin can change a Super Admin.');
  if (Number(userId) === actor.id) throw err(403, 'You cannot change your own role.');
  if (remove) { if (u.role !== r.code) throw err(409, 'User does not hold that role.'); if (r.code === 'super_admin') await assertNotLastSuperAdmin(u.id); await run("UPDATE users SET role = 'viewer', updated_at = :t WHERE id = :id", { t: now(), id: u.id }); }
  else { await assertCanGrantRole(actor, r.code); if (u.role === 'super_admin') await assertNotLastSuperAdmin(u.id); await run('UPDATE users SET role = :r, updated_at = :t WHERE id = :id', { r: r.code, t: now(), id: u.id }); }
  await revokeUserSessions(u.id, actor, req, null, 'role changed');
  await audit(actor, req, { action: remove ? 'role_member_removed' : 'role_member_assigned', module: 'users', type: 'role', id, prev: { role: u.role }, next: { role: remove ? 'viewer' : r.code, user_id: u.id }, severity: 'warning' }); return { ok: true };
}
async function compareRoles(a, b, viewer) { need(viewer, 'view'); const ra = (await q('SELECT code, name FROM iam_roles WHERE id = :i', { i: a }))[0]; const rb = (await q('SELECT code, name FROM iam_roles WHERE id = :i', { i: b }))[0]; if (!ra || !rb) throw err(404, 'Role not found.'); const pa = new Set(effectivePerms(ra.code)); const pb = new Set(effectivePerms(rb.code)); return { a: ra, b: rb, only_a: [...pa].filter((x) => !pb.has(x)), only_b: [...pb].filter((x) => !pa.has(x)), common: [...pa].filter((x) => pb.has(x)).length }; }

/* ---------------- permission matrix ---------------- */
async function matrix(roleId, viewer) {
  need(viewer, 'view'); const [r] = await q('SELECT id, code, name, is_privileged, status FROM iam_roles WHERE id = :id', { id: roleId }); if (!r) throw err(404, 'Role not found.');
  const direct = new Set((await q('SELECT p.module, p.action FROM iam_role_permissions rp JOIN iam_permissions p ON p.id = rp.permission_id WHERE rp.role_id = :r', { r: roleId })).map((x) => `${x.module}:${x.action}`));
  const mods = Object.entries(Portal.modules()).map(([k, m]) => ({ key: k, title: m.title || k, screens: Object.entries(m.screens || {}).map(([s, v]) => ({ slug: s, title: v.title || s })), granted: ACTIONS.filter((a) => direct.has(`${k}:${a}`)) }));
  return { role: r, actions: ACTIONS, modules: mods, protected: r.code === 'super_admin', effective: effectivePerms(r.code) };
}
async function saveMatrix(roleId, b, actor, req) {
  need(actor, 'configure'); const [r] = await q('SELECT * FROM iam_roles WHERE id = :id', { id: roleId }); if (!r) throw err(404, 'Role not found.');
  if (r.is_privileged && actor.role !== 'super_admin') throw err(403, 'Only a Super Admin can change a privileged role.');
  let keys = b.permissions; if (b.copy_from) { const [s] = await q('SELECT code FROM iam_roles WHERE id = :i', { i: b.copy_from }); if (!s) throw err(404, 'Source role not found.'); keys = effectivePerms(s.code); }
  if (!Array.isArray(keys)) throw err(422, 'permissions must be a list of "module:action".', { permissions: 'Required.' });
  const before = (await matrix(roleId, actor)).modules.flatMap((m) => m.granted.map((a) => `${m.key}:${a}`));
  await sq.transaction((tx) => writePerms(roleId, keys, actor, tx, r.code)); await refresh();
  const after = new Set(keys); const prev = new Set(before);
  await audit(actor, req, { action: 'permission_changed', module: 'users', type: 'permission_matrix', id: roleId, prev: { removed: before.filter((x) => !after.has(x)) }, next: { added: keys.filter((x) => !prev.has(x)), role: r.code }, severity: 'warning', desc: `Permissions of role ${r.name} changed` });
  // Active sessions pick up the new rights on their next request (cache is shared); force_relogin additionally ends their sessions.
  if (b.force_relogin) for (const u of await q('SELECT id FROM users WHERE role = :c AND id <> :me', { c: r.code, me: actor.id })) await revokeUserSessions(u.id, actor, req, null, 'permissions changed');
  return matrix(roleId, actor);
}
const matrixHistory = (roleId, viewer) => listAudit({ resource_type: 'permission_matrix', resource_id: roleId, per_page: 50 }, viewer);

/* ---------------- department & branch access ---------------- */
async function setPrimaryBranch(uid, bid, actor) {
  const t = now(); await run('UPDATE iam_user_branches SET is_primary = :f WHERE user_id = :u', { f: false, u: uid }); const ex = await q('SELECT id FROM iam_user_branches WHERE user_id = :u AND branch_id = :b', { u: uid, b: bid });
  if (ex.length) await run("UPDATE iam_user_branches SET is_primary = :p, status = 'Active', updated_at = :t WHERE id = :id", { p: true, t, id: ex[0].id }); else await run('INSERT INTO iam_user_branches (user_id, branch_id, is_primary, status, granted_by, created_at, updated_at) VALUES (:u,:b,:p,:s,:g,:t,:t)', { u: uid, b: bid, p: true, s: 'Active', g: actor.id, t });
  await run('UPDATE users SET branch_id = :b WHERE id = :u', { b: bid, u: uid });
}
async function getScope(uid, viewer) { const d = await getUser('U-' + uid, viewer); const u = d.user; return { user_id: u.id, name: u.name, role: u.role, department_id: u.department_id, department: u.department, designation: u.designation, primary_branch_id: u.branch_id, branches: d.branches, access_scope: u.access_scope || 'department', reporting_manager_id: u.reporting_manager_id, effective_from: u.scope_effective_from, expires_at: u.scope_expires_at, status: u.account_status, history: (await listAudit({ resource_type: 'access_scope', resource_id: uid, per_page: 30 }, viewer)).rows }; }
async function putScope(uid, b, actor, req) {
  need(actor, 'manage'); const [u] = await q('SELECT * FROM users WHERE id = :id', { id: uid }); if (!u) throw err(404, 'User not found.'); const sc = await scopeUserIds(actor); if (sc && !sc.includes(Number(uid))) throw err(403, 'This user is outside your access scope.');
  if (u.role === 'super_admin' && actor.role !== 'super_admin') throw err(403, 'Only a Super Admin can change a Super Admin.');
  if (sc && Number(uid) === actor.id) throw err(403, 'You cannot widen your own access scope.');
  const e = {}; if (b.access_scope && !SCOPES.includes(b.access_scope)) e.access_scope = 'Invalid scope.'; if (b.department_id && !(await q('SELECT id FROM departments WHERE id = :i', { i: b.department_id })).length) e.department_id = 'Unknown department.';
  for (const k of ['effective_from', 'expires_at']) if (b[k] && Number.isNaN(Date.parse(b[k]))) e[k] = 'Invalid date.'; if (b.effective_from && b.expires_at && new Date(b.expires_at) <= new Date(b.effective_from)) e.expires_at = 'Expiry must be after the effective date.';
  if (b.reporting_manager_id && Number(b.reporting_manager_id) === Number(uid)) e.reporting_manager_id = 'Cannot report to self.';
  const extra = (b.branch_ids || []).map(Number); for (const bid of [b.primary_branch_id, ...extra].filter(Boolean)) if (!(await q('SELECT id FROM branches WHERE id = :i', { i: bid })).length) e.branch_ids = 'Unknown branch.';
  if (Object.keys(e).length) throw err(422, 'Validation failed.', e);
  const prev = await getScope(uid, actor); const t = now();
  await sq.transaction(async (tx) => {
    await run('UPDATE users SET department_id = :d, designation = :ds, access_scope = :s, reporting_manager_id = :m, scope_effective_from = :f, scope_expires_at = :x, updated_at = :t WHERE id = :id', { d: b.department_id ?? u.department_id, ds: b.designation ?? u.designation, s: b.access_scope || u.access_scope || 'department', m: b.reporting_manager_id ?? u.reporting_manager_id, f: b.effective_from !== undefined ? (b.effective_from ? new Date(b.effective_from) : null) : u.scope_effective_from, x: b.expires_at !== undefined ? (b.expires_at ? new Date(b.expires_at) : null) : u.scope_expires_at, t, id: uid }, tx);
    if (Array.isArray(b.branch_ids)) {
      const keep = new Set([...extra, b.primary_branch_id ? Number(b.primary_branch_id) : null].filter(Boolean));
      await run("UPDATE iam_user_branches SET status = 'Revoked', is_primary = :f, updated_at = :t WHERE user_id = :u AND branch_id NOT IN (" + ([...keep].join(',') || '0') + ')', { f: false, t, u: uid }, tx);
      for (const bid of keep) { const ex = await sq.query('SELECT id FROM iam_user_branches WHERE user_id = :u AND branch_id = :b', { replacements: { u: uid, b: bid }, type: 'SELECT', transaction: tx }); if (ex.length) await run("UPDATE iam_user_branches SET status = 'Active', updated_at = :t WHERE id = :id", { t, id: ex[0].id }, tx); else await run('INSERT INTO iam_user_branches (user_id, branch_id, is_primary, status, granted_by, created_at, updated_at) VALUES (:u,:b,:p,:s,:g,:t,:t)', { u: uid, b: bid, p: false, s: 'Active', g: actor.id, t }, tx); }
    }
  });
  if (b.primary_branch_id) await setPrimaryBranch(uid, Number(b.primary_branch_id), actor);
  await refresh(); const next = await getScope(uid, actor); const act = (s) => s.branches.filter((x) => x.status === 'Active').map((x) => Number(x.branch_id));
  await audit(actor, req, { action: prev.department_id !== next.department_id && JSON.stringify(act(prev)) === JSON.stringify(act(next)) ? 'department_access_changed' : 'branch_access_changed', module: 'users', type: 'access_scope', id: uid, prev: { scope: prev.access_scope, department_id: prev.department_id, branches: act(prev) }, next: { scope: next.access_scope, department_id: next.department_id, branches: act(next) }, severity: 'warning' });
  return next;
}
async function addBranch(uid, b, actor, req) { need(actor, 'manage'); if (!b.branch_id || !(await q('SELECT id FROM branches WHERE id = :i', { i: b.branch_id })).length) throw err(422, 'Unknown branch.', { branch_id: 'Unknown branch.' }); const cur = await getScope(uid, actor); const ids = cur.branches.filter((x) => x.status === 'Active').map((x) => Number(x.branch_id)); if (!ids.includes(Number(b.branch_id))) ids.push(Number(b.branch_id)); return putScope(uid, { branch_ids: ids, primary_branch_id: cur.primary_branch_id }, actor, req); }
async function removeBranch(uid, bid, actor, req) { need(actor, 'manage'); const cur = await getScope(uid, actor); if (Number(cur.primary_branch_id) === Number(bid)) throw err(409, 'Change the primary branch before removing it.'); const ids = cur.branches.filter((x) => x.status === 'Active' && Number(x.branch_id) !== Number(bid)).map((x) => Number(x.branch_id)); return putScope(uid, { branch_ids: ids, primary_branch_id: cur.primary_branch_id }, actor, req); }
async function revokeAccess(uid, actor, req) { need(actor, 'manage'); const sc = await scopeUserIds(actor); if (sc && !sc.includes(Number(uid))) throw err(403, 'This user is outside your access scope.'); await run("UPDATE iam_user_branches SET status = 'Revoked', is_primary = :f, updated_at = :t WHERE user_id = :u", { f: false, t: now(), u: uid }); await run("UPDATE users SET access_scope = 'own', branch_id = NULL WHERE id = :u", { u: uid }); await refresh(); await audit(actor, req, { action: 'branch_access_changed', module: 'users', type: 'access_scope', id: uid, next: { revoked: true }, severity: 'warning', desc: 'All branch access revoked' }); return getScope(uid, actor); }
async function accessList(f, viewer) {
  need(viewer, 'view'); const sc = await scopeUserIds(viewer); const r = {}; let w = '1=1'; if (sc) w += ` AND u.id IN (${sc.length ? sc.join(',') : 'NULL'})`; if (f.q) { w += ' AND (lower(u.name) LIKE :q OR lower(u.email) LIKE :q)'; r.q = like(f.q); } if (f.department_id) { w += ' AND u.department_id = :d'; r.d = f.department_id; } if (f.access_scope) { w += ' AND u.access_scope = :s'; r.s = f.access_scope; }
  return page(`FROM users u LEFT JOIN departments d ON d.id = u.department_id LEFT JOIN branches b ON b.id = u.branch_id WHERE ${w}`, "u.id, u.name, u.role, u.designation, d.name AS department, b.name AS primary_branch, u.access_scope, u.scope_effective_from, u.scope_expires_at, u.account_status, (SELECT COUNT(*) FROM iam_user_branches x WHERE x.user_id = u.id AND x.status = 'Active') AS branch_count", 'u.name ASC', f, r, ['u.name', 'u.role']);
}

module.exports = { branchScopeIds, actionGuard, ACTIONS, USER_TYPES, SCOPES, err, q, run, refresh, cache, moduleAllowed, canWriteRole, can, need, hasPerm, effectivePerms, audit, ua, ctx, policies, setPolicies, checkPassword,
  totp, totpOk, tfaEnroll, tfaVerifyEnroll, tfaCheckLogin, tfaStatus, tfaDisable, tfaRegen, tfaAdminReset,
  recordLogin, openSession, sessionAlive, endSession, loginPrecheck, loginFailed, listSessions, getSession, revokeSession, revokeUserSessions, listLogins, loginsCsv, listAudit, auditCsv, auditGet, csv,
  scopeUserIds, allowedBranches, branchIds, listUsers, usersCsv, summary, reference, getUser, userPerms, createUser, completeSetup, updateUser, setStatus, passwordReset,
  listRoles, getRole, roleMembers, saveRole, duplicateRole, assignRole, compareRoles, matrix, saveMatrix, matrixHistory, getScope, putScope, addBranch, removeBranch, revokeAccess, accessList };
