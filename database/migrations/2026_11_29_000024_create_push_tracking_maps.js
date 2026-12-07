'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    // Registered app devices (push targets).
    await S.create('device_tokens', {
      id: S.id(), customer_id: S.fk('customers').index(), token: S.string(255).unique(), platform: S.string(12).nullable(), ...S.timestamps(),
    });
    // One row per campaign message sent; `code` is the tracking-link id (/t/<code>), clicked_at set on first visit.
    await S.create('campaign_recipients', {
      id: S.id(), campaign_id: S.fk('campaigns').index(), customer_id: S.fk('customers').index(), channel: S.string(12), code: S.string(32).unique(),
      sent_at: S.timestamp().nullable(), clicked_at: S.timestamp().nullable(), ...S.timestamps(),
    });
    // Outbound geocoding / routing calls.
    await S.create('maps_requests', {
      id: S.id(), service: S.string(12), query: S.string(190), status: S.uint(), duration_ms: S.uint(), created_at: S.timestamp().nullable().index(),
    });
  },
  async down({ context: qi }) { for (const t of ['maps_requests', 'campaign_recipients', 'device_tokens']) await qi.dropTable(t); },
};
