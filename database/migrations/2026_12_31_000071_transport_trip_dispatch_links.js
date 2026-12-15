'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) { const S = schema(qi); await S.addColumns('transport_trips', { shipment_id: S.fk('shipments').nullable().index(), dispatch_id: S.fk('dispatches').nullable().index() }); },
  async down({ context: qi }) { const S = schema(qi); await S.dropColumns('transport_trips', ['shipment_id', 'dispatch_id']); },
};
