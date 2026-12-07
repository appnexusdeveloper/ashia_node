'use strict';
/**
 * Event -> listeners, in the order Laravel's auto-discovery registers them (listener files scanned
 * alphabetically; each handle() type-hints the event it listens to). BookingApproved and
 * ShipmentDispatched have no listeners. Each listener exports a static async handle(event).
 * Lazy getters keep requires out of module load order problems.
 */
module.exports = {
  get BookingApproved() { return [require('../listeners/SendWebhooks'), require('../listeners/NotifyCustomer')]; },
  get ShipmentDispatched() { return [require('../listeners/SendWebhooks'), require('../listeners/NotifyCustomer')]; },
  get ShipmentDelivered() {
    return [require('../listeners/GenerateInvoiceOnDelivery'), require('../listeners/ReleaseFleetOnDelivery'), require('../listeners/CalculateCommissionOnDelivery'), require('../listeners/SendWebhooks'), require('../listeners/NotifyCustomer')];
  },
};
