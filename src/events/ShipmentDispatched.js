'use strict';
/** Fired when a shipment is dispatched. Payload: { dispatch }. (No listeners are registered in Laravel.) */
class ShipmentDispatched {
  constructor(dispatch) { this.dispatch = dispatch; }
  static dispatch(...args) { return require('./dispatcher').dispatch(ShipmentDispatched.eventName, new ShipmentDispatched(...args)); }
}
ShipmentDispatched.eventName = 'ShipmentDispatched';
module.exports = ShipmentDispatched;
