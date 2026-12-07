'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('tickets', {
      customer_id: S.fk('customers').nullable(), shipment_id: S.fk('shipments').nullable(),
      channel: S.string(20).nullable(), csat: S.decimal(2, 1).nullable(),
    });
  },
  async down({ context: qi }) { await schema(qi).dropColumns('tickets', ['customer_id', 'shipment_id', 'channel', 'csat']); },
};
