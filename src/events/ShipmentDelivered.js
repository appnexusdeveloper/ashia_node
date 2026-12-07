'use strict';
/** Fired when a shipment is delivered. Payload: { shipment }. */
class ShipmentDelivered {
  constructor(shipment) { this.shipment = shipment; }
  static dispatch(...args) { return require('./dispatcher').dispatch(ShipmentDelivered.eventName, new ShipmentDelivered(...args)); }
}
ShipmentDelivered.eventName = 'ShipmentDelivered';
module.exports = ShipmentDelivered;
