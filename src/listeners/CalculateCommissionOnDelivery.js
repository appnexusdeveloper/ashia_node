'use strict';
const F = require('../services/FleetPartners');

/** A delivered shipment handled by a transporter gets its commission row from the contract in force (never blocks delivery). */
class CalculateCommissionOnDelivery {
  static async handle() {
    try { await F.calculateCommissions(null, null); } catch (e) { console.error('[fleet-partners] commission calc failed:', e.message); }
  }
}
module.exports = CalculateCommissionOnDelivery;
