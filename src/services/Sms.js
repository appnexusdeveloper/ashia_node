'use strict';
/**
 * SMS through any HTTP gateway: set SMS_GATEWAY_URL (and optionally SMS_GATEWAY_TOKEN). The gateway receives
 * POST { to, text } with `Authorization: Bearer <token>`; a 2xx answer counts as sent. Every attempt is recorded in
 * message_log (channel SMS). Without a configured gateway the attempt is recorded as Failed - nothing is faked.
 */
const OpsLog = require('./OpsLog');

const Sms = {
  async send(to, text, campaignId = null) {
    const url = process.env.SMS_GATEWAY_URL;
    if (!url) { await OpsLog.message('SMS', to, text, 'Failed', 'SMS gateway not configured'); return false; }
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(process.env.SMS_GATEWAY_TOKEN ? { authorization: 'Bearer ' + process.env.SMS_GATEWAY_TOKEN } : {}) }, body: JSON.stringify({ to, text }), signal: AbortSignal.timeout(8000) });
      await OpsLog.message('SMS', to, text, res.ok ? 'Sent' : 'Failed', res.ok ? null : `Gateway HTTP ${res.status}`);
      return res.ok;
    } catch (e) { await OpsLog.message('SMS', to, text, 'Failed', e.message); return false; }
  }
};
module.exports = Sms;
