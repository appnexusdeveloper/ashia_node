'use strict';
const Webhooks = require('../services/Webhooks');

/** Forwards booking / shipment events to configured webhook endpoints. Never throws into the business transaction. */
class SendWebhooks {
  static async handle(e) {
    try {
      const name = e.constructor.name;
      const s = e.shipment || null; const b = e.booking || null; const d = e.dispatch || null;
      if (s) Webhooks.emit(name, { shipment: s.number, status: s.status, id: s.id });
      else if (b) Webhooks.emit(name, { booking: b.number, status: b.status, id: b.id });
      else if (d) Webhooks.emit(name, { dispatch: d.id, shipment_id: d.shipment_id, vehicle_id: d.vehicle_id, driver_id: d.driver_id, status: d.status });
    } catch (_) { /* webhooks are best-effort */ }
  }
}
module.exports = SendWebhooks;
