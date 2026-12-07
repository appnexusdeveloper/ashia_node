'use strict';
/** Mobile device preferences (public, no auth): keyed by X-Device-Id header / device_id. A valid Bearer token is optional and, if sent, scopes the record to that user too. */
const models = require('../../models');
const T = require('../../services/ApiTokens');
const { sequelize } = require('../../models');
const { ApiError, ok } = require('../../utils/apiResponse');

const DEFAULTS = { language: 'en', theme: 'system', push_enabled: true, email_enabled: true, sms_enabled: false };
const parse = (v) => { if (!v) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return {}; } };
const devId = (req) => (req.get('X-Device-Id') || req.body.device_id || req.query.device_id || '').toString().slice(0, 120) || null;

async function userId(req) {
  const m = /^Bearer\s+(.+)$/i.exec(req.get('Authorization') || '');
  const claims = m && T.verifyAccess(m[1]);
  const u = claims && await models.User.findByPk(claims.sub);
  return u && u.is_active ? u.id : null;
}
async function load(uid, device) {
  const [row] = await sequelize.query('SELECT * FROM device_preferences WHERE user_id IS NOT DISTINCT FROM :u AND device_id IS NOT DISTINCT FROM :d LIMIT 1',
    { replacements: { u: uid, d: device }, type: 'SELECT' });
  return row;
}
const view = (row, device) => ({ device_id: device, preferences: { ...DEFAULTS, ...parse(row && row.preferences) } });

module.exports = {
  async get(req, res) { const d = devId(req); ok(res, view(await load(await userId(req), d), d)); },
  async save(req, res) {
    const d = devId(req); const uid = await userId(req);
    if (!d && !uid) throw new ApiError(422, 'The given data was invalid.', { device_id: ['X-Device-Id header or device_id is required.'] });
    const { device_id, ...patch } = req.body || {};
    if (!Object.keys(patch).length) throw new ApiError(422, 'The given data was invalid.', { preferences: ['No preferences supplied.'] });
    const row = await load(uid, d);
    const merged = { ...parse(row && row.preferences), ...(patch.preferences && typeof patch.preferences === 'object' ? patch.preferences : patch) };
    const n = new Date(); const json = JSON.stringify(merged);
    if (row) await sequelize.query('UPDATE device_preferences SET preferences=:p, updated_at=:n WHERE id=:i', { replacements: { p: json, n, i: row.id } });
    else await sequelize.query('INSERT INTO device_preferences (user_id, device_id, preferences, created_at, updated_at) VALUES (:u,:d,:p,:n,:n)', { replacements: { u: uid, d, p: json, n } });
    ok(res, { device_id: d, preferences: { ...DEFAULTS, ...merged } }, 'Preferences saved.');
  },
};
