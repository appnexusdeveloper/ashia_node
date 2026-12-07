'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('marketplace_loads', {
      id: S.id(), number: S.string(20).unique(), customer_id: S.fk('customers'),
      cargo: S.string(255), origin: S.string(80), destination: S.string(80), weight_t: S.decimal(8, 2),
      budget: S.decimal(14, 2), closes_at: S.timestamp().nullable(),
      status: S.string(20).def('Open').index(), booking_id: S.fk('bookings').nullable(), shipment_id: S.fk('shipments').nullable(),
      awarded_bid_id: S.integer().nullable(), ...S.timestamps(),
    });
    await S.create('marketplace_bids', {
      id: S.id(), number: S.string(20).unique(), load_id: S.fk('marketplace_loads'), transporter_id: S.fk('transporters'),
      amount: S.decimal(14, 2), eta_days: S.integer().nullable(), note: S.string(255).nullable(),
      status: S.string(20).def('Submitted').index(), ...S.timestamps(),
    });
    await S.index('marketplace_bids', ['load_id', 'transporter_id'], { unique: true, name: 'mp_bid_one_per_transporter' });
  },
  async down({ context: qi }) { const q = qi; await q.dropTable('marketplace_bids'); await q.dropTable('marketplace_loads'); },
};
