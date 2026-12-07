'use strict';
/**
 * Push notifications through any HTTP gateway (e.g. an FCM relay): set PUSH_GATEWAY_URL and optionally PUSH_GATEWAY_TOKEN.
 * The gateway receives POST { token, platform, title, body, url }; a 2xx answer counts as sent. Targets are the devices
 * registered in `device_tokens`. Every attempt is recorded in message_log (channel Push); with no gateway it is logged as Failed.
 */
const OpsLog = require('./OpsLog');
const models = require('../models');

const Push = {
  async register(customerId, token, platform = null) {
    const t = String(token || '').trim();
    if (t.length < 8 || t.length > 255) throw Object.assign(new Error('Invalid device token.'), { status: 422 });
    const [row] = await models.sequelize.query('SELECT id FROM device_tokens WHERE token = :t', { replacements: { t }, type: 'SELECT' });
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    if (row) await models.sequelize.query('UPDATE device_tokens SET customer_id = :c, platform = :p, updated_at = :n WHERE id = :i', { replacements: { c: customerId, p: platform, n: now, i: row.id } });
    else await models.sequelize.query('INSERT INTO device_tokens (customer_id, token, platform, created_at, updated_at) VALUES (:c, :t, :p, :n, :n)', { replacements: { c: customerId, t, p: platform, n: now } });
  },

  async send(device, title, body, url = null) {
    const gw = process.env.PUSH_GATEWAY_URL; const label = `${device.platform || 'device'}:${String(device.token).slice(0, 12)}`;
    if (!gw) { await OpsLog.message('Push', label, title, 'Failed', 'Push gateway not configured'); return false; }
    try {
      const res = await fetch(gw, { method: 'POST', headers: { 'content-type': 'application/json', ...(process.env.PUSH_GATEWAY_TOKEN ? { authorization: 'Bearer ' + process.env.PUSH_GATEWAY_TOKEN } : {}) }, body: JSON.stringify({ token: device.token, platform: device.platform, title, body, url }), signal: AbortSignal.timeout(8000) });
      await OpsLog.message('Push', label, title, res.ok ? 'Sent' : 'Failed', res.ok ? null : `Gateway HTTP ${res.status}`);
      return res.ok;
    } catch (e) { await OpsLog.message('Push', label, title, 'Failed', e.message); return false; }
  },
};
module.exports = Push;
