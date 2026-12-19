'use strict';
const schema = require('../schema');
/** Smart-alert: assigned vehicle/driver, payout hold reason, offer currency + validity. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('booking_offers', { vehicle_id: S.bigint().nullable(), driver_id: S.bigint().nullable(), hold_reason: S.string(255).nullable(), currency: S.string(3).def('XAF'), valid_until: S.timestamp().nullable() });
  },
  async down({ context: qi }) { await schema(qi).dropColumns('booking_offers', ['vehicle_id', 'driver_id', 'hold_reason', 'currency', 'valid_until']).catch(() => {}); },
};
