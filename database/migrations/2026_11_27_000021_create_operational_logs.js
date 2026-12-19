'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    // Every outbound message the system actually sends (currently e-mail through the mailer).
    await S.create('message_log', {
      id: S.id(), channel: S.string(12).index(), recipient: S.string(190), subject: S.string(190).nullable(), status: S.string(12).index(),
      error: S.string(255).nullable(), created_at: S.timestamp().nullable().index(),
    });
    // JSON/API-style requests handled by the portal (method, path, status, latency).
    await S.create('api_requests', {
      id: S.id(), method: S.string(8), path: S.string(190), status: S.uint().index(), duration_ms: S.uint(), user_id: S.bigint().nullable().index(), created_at: S.timestamp().nullable().index(),
    });
    // Outbound webhook attempts.
    await S.create('webhook_deliveries', {
      id: S.id(), endpoint: S.string(255), event: S.string(60), status_code: S.uint().nullable(), ok: S.boolean().def(false), duration_ms: S.uint().def(0),
      error: S.string(255).nullable(), created_at: S.timestamp().nullable().index(),
    });
    // One row per minute the application process is alive (uptime = beats / expected minutes).
    await S.create('system_heartbeats', { id: S.id(), beat_at: S.timestamp().index() });

    // Driver safety events (harsh braking, speeding, accidents ...). Scores are computed from these.
    await S.create('safety_events', {
      id: S.id(), driver_id: S.fk('drivers').index(), event_type: S.string(30).index(), severity: S.string(10).def('Low'), occurred_on: S.date().index(), note: S.string(255).nullable(),
      ...S.timestamps(), ...S.softDeletes(),
    });

    await S.addColumns('departments', { headcount: S.uint().def(0) });
  },
  async down({ context: qi }) {
    for (const t of ['safety_events', 'system_heartbeats', 'webhook_deliveries', 'api_requests', 'message_log']) await qi.dropTable(t);
    await schema(qi).dropColumns('departments', ['headcount']);
  },
};
