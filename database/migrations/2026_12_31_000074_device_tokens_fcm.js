'use strict';
const schema = require('../schema');

/** device_tokens: per-device upsert (device_id), active/inactive state and the last FCM error, so logout / UNREGISTERED can switch a token off. */
module.exports = {
  async up({ context: qi }) { const S = schema(qi); await S.addColumns('device_tokens', { device_id: S.string(120).nullable(), status: S.string(12).def('active'), last_error: S.string(190).nullable(), last_sent_at: S.timestamp().nullable() }); },
  async down({ context: qi }) { const S = schema(qi); await S.dropColumns('device_tokens', ['device_id', 'status', 'last_error', 'last_sent_at']); },
};
