'use strict';
/** Writers for the operational logs (message_log, api_requests, webhook_deliveries, system_heartbeats). Logging never breaks a request. */
const dayjs = require('dayjs');
const models = require('../models');

const now = () => dayjs().format('YYYY-MM-DD HH:mm:ss');
async function insert(table, row) {
  try {
    const keys = Object.keys(row);
    await models.sequelize.query(`INSERT INTO "${table}" (${keys.map((k) => `"${k}"`).join(', ')}) VALUES (${keys.map((k) => ':' + k).join(', ')})`, { replacements: row, transaction: null });
  } catch (_) { /* logging must never break the caller */ }
}

const OpsLog = {
  message: (channel, recipient, subject, status, error = null, eventType = null) => insert('message_log', { ...(eventType ? { event_type: String(eventType).slice(0, 40) } : {}), channel, recipient: String(recipient).slice(0, 190), subject: subject ? String(subject).slice(0, 190) : null, status, error: error ? String(error).slice(0, 255) : null, created_at: now() }),
  api: (method, path, status, duration_ms, user_id) => insert('api_requests', { method, path: String(path).slice(0, 190), status, duration_ms: Math.max(0, Math.round(duration_ms)), user_id: user_id || null, created_at: now() }),
  webhook: (endpoint, event, status_code, ok, duration_ms, error = null) => insert('webhook_deliveries', { endpoint: String(endpoint).slice(0, 255), event, status_code: status_code || null, ok: !!ok, duration_ms: Math.round(duration_ms), error: error ? String(error).slice(0, 255) : null, created_at: now() }),
  action: (user_id, label, page, event, context) => insert('action_log', { user_id: user_id || null, label, page, event, context: context ? String(context).slice(0, 190) : null, created_at: now(), updated_at: now() }),
  async heartbeat() {
    await insert('system_heartbeats', { beat_at: now() });
    try {   // retention: keep 35 days of beats and API rows
      const cut = dayjs().subtract(35, 'day').format('YYYY-MM-DD HH:mm:ss');
      await models.sequelize.query('DELETE FROM system_heartbeats WHERE beat_at < :c', { replacements: { c: cut }, transaction: null });
      await models.sequelize.query('DELETE FROM api_requests WHERE created_at < :c', { replacements: { c: cut }, transaction: null });
    } catch (_) { /* ignore */ }
  },
};
module.exports = OpsLog;
