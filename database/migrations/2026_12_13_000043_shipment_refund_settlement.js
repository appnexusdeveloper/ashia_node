'use strict';
const schema = require('../schema');

/** Records the settlement of a refund that the payment gateway / finance team processed for a cancelled shipment. */
module.exports = {
  async up({ context: qi }) { const S = schema(qi); await S.addColumns('shipment_cancellations', { refund_reference: S.string(80).nullable(), refunded_at: S.timestamp().nullable(), refunded_by: S.fk('users', { nullOnDelete: true }).nullable() }); },
  async down({ context: qi }) { const S = schema(qi); await S.dropColumns('shipment_cancellations', ['refund_reference', 'refunded_at', 'refunded_by']); },
};
