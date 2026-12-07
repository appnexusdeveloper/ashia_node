'use strict';
/**
 * Outbound webhooks. Endpoints are configured on the Integrations > Webhooks screen (dataset `webhooks`:
 * [Endpoint URL, Event, ..., Status]). Domain events are POSTed as JSON to every Active endpoint subscribed to that event
 * (or "*"); each attempt is recorded in webhook_deliveries. Delivery runs after the request's transaction, never blocking it.
 */
const OpsLog = require('./OpsLog');
const models = require('../models');

const EVENTS = { BookingApproved: 'booking.approved', ShipmentDispatched: 'shipment.dispatched', ShipmentDelivered: 'shipment.delivered' };

async function endpoints(event) {
  const recs = await models.DatasetRecord.findAll({ where: { dataset: 'webhooks' }, raw: true, transaction: null });
  return recs.map((r) => (typeof r.data === 'string' ? JSON.parse(r.data) : r.data)).filter((d) => Array.isArray(d)
    && /^https?:\/\//i.test(String(d[0] || '')) && String(d[5] || '').toLowerCase() === 'active'
    && ['*', event].includes(String(d[1] || '').trim().toLowerCase()));
}

const PRIVATE = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[?::1\]?$|\[?f[cd])/i;
async function deliver(url, event, payload) {
  const started = Date.now();
  try {
    if (PRIVATE.test(new URL(url).hostname) && !process.env.WEBHOOK_ALLOW_PRIVATE) throw new Error('private-network URL blocked');
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ashia-event': event }, body: JSON.stringify({ event, at: new Date().toISOString(), data: payload }), signal: AbortSignal.timeout(5000), redirect: 'manual' });
    await OpsLog.webhook(url, event, res.status, res.status >= 200 && res.status < 300, Date.now() - started, res.ok ? null : `HTTP ${res.status}`);
  } catch (e) {
    await OpsLog.webhook(url, event, null, false, Date.now() - started, e.message);
  }
}

const Webhooks = {
  EVENTS,
  /** Fire-and-forget after the current tick so an open transaction can finish first. */
  emit(eventClass, payload) {
    const event = EVENTS[eventClass]; if (!event) return;
    setTimeout(async () => {
      try { for (const d of await endpoints(event)) await deliver(String(d[0]).trim(), event, payload); } catch (e) { await OpsLog.webhook('(endpoint lookup)', event, null, false, 0, e.message); }
    }, 50).unref();
  },
};
module.exports = Webhooks;
