'use strict';
/** Structured system settings with defaults, validation and audit. Secrets/credentials are never stored here (they live in .env). */
const { sequelize } = require('../models');
const { HttpError } = require('../utils/HttpError');
const s = (key, label, category, type, def, o = {}) => ({ key, label, category, type, def, ...o });
const SPEC = [
  s('general.portal_name', 'Portal name', 'General Information', 'text', 'ASHIA Logistics Super Admin Portal'), s('company.legal_name', 'Legal company name', 'Company Information', 'text', 'ASHIA Logistics'),
  s('company.registration_no', 'Registration number', 'Company Information', 'text', ''), s('contact.support_email', 'Support email', 'Contact Information', 'email', ''), s('contact.support_phone', 'Support phone', 'Contact Information', 'text', ''), s('contact.support_whatsapp', 'Support WhatsApp number', 'Contact Information', 'text', ''), s('contact.support_hours', 'Support hours', 'Contact Information', 'text', ''), s('contact.ops_phone', 'Operations control room phone (apps)', 'Contact Information', 'text', ''), s('contact.tech_phone', 'Technical support phone (apps)', 'Contact Information', 'text', ''), s('contact.fleet_phone', 'Fleet manager phone (apps)', 'Contact Information', 'text', ''), s('contact.medical_phone', 'Medical assistance phone (apps)', 'Contact Information', 'text', ''),
  s('regional.default_country', 'Default country (ISO-2)', 'Regional Settings', 'country', 'CM'), s('regional.timezone', 'Time zone', 'Date and Time', 'text', 'Africa/Douala'),
  s('regional.date_format', 'Date format', 'Date and Time', 'select', 'YYYY-MM-DD', { options: ['YYYY-MM-DD', 'DD/MM/YYYY', 'MM/DD/YYYY'] }), s('regional.default_currency', 'Default currency', 'Default Currency', 'currency', 'XAF'),
  s('units.weight', 'Default weight unit', 'Measurement Units', 'select', 'kg', { options: ['kg', 't', 'lb'] }), s('units.distance', 'Default distance unit', 'Measurement Units', 'select', 'km', { options: ['km', 'mi'] }),
  s('booking.min_weight_kg', 'Minimum cargo weight per booking (kg, 0 = none)', 'Booking Rules', 'number', 0, { min: 0, enforced: true }), s('booking.max_advance_days', 'Max days ahead a pickup can be booked (0 = no limit)', 'Booking Rules', 'number', 0, { min: 0, int: true, enforced: true }),
  s('shipment.auto_assign_driver', 'Auto-assign nearest driver', 'Shipment Rules', 'bool', false), s('operations.require_pod', 'Require proof of delivery', 'Operational Rules', 'bool', true),
  s('validation.min_password_length', 'Minimum password length (customer app password change; never below 8)', 'Validation Rules', 'number', 8, { min: 8, max: 64, int: true, enforced: true }), s('finance.allow_partial_payments', 'Allow partial payments', 'Financial Rules', 'bool', true),
  s('security.session_minutes', 'Session timeout (minutes)', 'Security Settings', 'number', 120, { min: 5, max: 1440, int: true, sensitive: true }), s('preferences.rows_per_page', 'Default rows per page', 'Application Preferences', 'number', 20, { min: 5, max: 100, int: true }),
];
const BY = Object.fromEntries(SPEC.map((x) => [x.key, x]));
const q = (sql, r = {}) => sequelize.query(sql, { replacements: r, type: 'SELECT' });
const run = (sql, r = {}) => sequelize.query(sql, { replacements: r });
let cache = null; const ttl = () => { cache = null; };
function cast(sp, v) { if (sp.type === 'bool') return v === true || v === 'true' || v === '1' || v === 1; if (sp.type === 'number') return Number(v); return v == null ? '' : String(v); }
async function all() {
  if (cache) return cache; const out = {}; for (const sp of SPEC) out[sp.key] = sp.def;
  try { for (const r of await q('SELECT key, value FROM system_settings')) if (BY[r.key]) out[r.key] = cast(BY[r.key], r.value); } catch (e) { /* not migrated */ }
  cache = out; setTimeout(ttl, 30000).unref(); return out;
}
const get = async (key) => (await all())[key];
function check(sp, raw) {
  let v = raw;
  if (sp.type === 'bool') return raw === true || raw === 'true' || raw === 'on' || raw === '1';
  v = String(raw == null ? '' : raw).trim();
  if (sp.type === 'number') { const n = Number(v); if (v === '' || !Number.isFinite(n) || (sp.min != null && n < sp.min) || (sp.max != null && n > sp.max) || (sp.int && !Number.isInteger(n))) throw new HttpError(422, `${sp.label}: enter a valid number${sp.min != null ? ' ≥ ' + sp.min : ''}${sp.max != null ? ' ≤ ' + sp.max : ''}.`); return n; }
  if (sp.type === 'select' && !sp.options.includes(v)) throw new HttpError(422, `${sp.label}: invalid choice.`);
  if (sp.type === 'email' && v && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) throw new HttpError(422, `${sp.label}: invalid email.`);
  if (sp.type === 'country') { const c = require('./Locations').resolveCountry(v); if (!c) throw new HttpError(422, `${sp.label}: unknown country.`); return c.code; }
  if (sp.type === 'currency') return v.toUpperCase();
  if (v.length > 200) throw new HttpError(422, `${sp.label}: too long.`);
  return v;
}
async function view(canSensitive) { const cur = await all(); const cats = {}; for (const sp of SPEC) { if (sp.sensitive && !canSensitive) continue; (cats[sp.category] = cats[sp.category] || []).push({ ...sp, value: cur[sp.key] }); } return cats; }
async function save(values, user, canSensitive) {
  const changes = []; const cur = await all();
  for (const [key, raw] of Object.entries(values || {})) { const sp = BY[key]; if (!sp) continue; if (sp.sensitive && !canSensitive) throw new HttpError(403, 'You cannot change security settings.');
    const nv = check(sp, raw); if (sp.type === 'currency') { const [c] = await q("SELECT code FROM currencies WHERE code = :c AND status = 'Active'", { c: nv }); if (!c) throw new HttpError(422, `${sp.label}: not an active currency.`); }
    if (nv !== cur[key]) changes.push([key, cur[key], nv]); }
  // Unchecked checkboxes are not posted: callers send explicit 'false' for them (the form does).
  await sequelize.transaction(async (transaction) => { for (const [key, o, n] of changes) {
    const ex = await sequelize.query('SELECT id FROM system_settings WHERE key = :key', { replacements: { key }, type: 'SELECT', transaction }); const now = new Date();
    if (ex.length) await sequelize.query('UPDATE system_settings SET value = :v, updated_at = :now WHERE key = :key', { replacements: { v: String(n), now, key }, transaction });
    else await sequelize.query('INSERT INTO system_settings (key, value, created_at, updated_at) VALUES (:key,:v,:now,:now)', { replacements: { key, v: String(n), now }, transaction });
    await sequelize.query('INSERT INTO system_settings_audit (key, old_value, new_value, user_id, created_at, updated_at) VALUES (:key,:o,:n,:u,:now,:now)', { replacements: { key, o: String(o), n: String(n), u: user || null, now }, transaction }); } });
  ttl(); return { changed: changes.length };
}
async function reset(key, user) { const sp = BY[key]; if (!sp) throw new HttpError(404, 'Unknown setting.'); return save({ [key]: sp.def }, user, true); }
const history = () => q('SELECT key, old_value, new_value, user_id, created_at FROM system_settings_audit ORDER BY id DESC LIMIT 50');
module.exports = { SPEC, get, all, view, save, reset, history, ttl };
