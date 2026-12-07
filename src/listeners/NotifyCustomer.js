'use strict';
const models = require('../models');

const TEXT = {
  BookingApproved: (b) => ({ type: 'booking', title: 'Booking approved', body: `Your booking ${b.number} (${b.origin} → ${b.destination}) has been approved.`, data: { booking_id: b.id } }),
  ShipmentDispatched: (s) => ({ type: 'shipment', title: 'Shipment on the way', body: `Shipment ${s.number} (${s.origin} → ${s.destination}) has been dispatched.`, data: { shipment_id: s.id } }),
  ShipmentDelivered: (s) => ({ type: 'shipment', title: 'Shipment delivered', body: `Shipment ${s.number} has been delivered.`, data: { shipment_id: s.id } }),
};

/** Writes an in-app notification for the customer behind a booking / shipment event. Never throws into the business transaction. */
class NotifyCustomer {
  static async handle(e) {
    try {
      const name = e.constructor.name; const make = TEXT[name];
      let rec = e.shipment || e.booking;
      if (!rec && e.dispatch && e.dispatch.shipment_id) rec = await models.Shipment.findByPk(e.dispatch.shipment_id);   // ShipmentDispatched carries the dispatch row
      if (!rec || !make || !rec.customer_id) return;
      const n = make(rec); const t = new Date();
      await require('../services/Notifier').notify(rec.customer_id, n.type, n.title, n.body, n.data);
    } catch (_) { /* notifications are best-effort */ }
  }
}
module.exports = NotifyCustomer;
