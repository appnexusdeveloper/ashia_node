'use strict';
const Fleet = require('../services/Fleet');

/** Delivery closes the dispatch and frees the vehicle and driver. */
class ReleaseFleetOnDelivery {
  static async handle(e) {
    await Fleet.onShipmentDelivered(e.shipment, e.transaction || null);
  }
}
module.exports = ReleaseFleetOnDelivery;
