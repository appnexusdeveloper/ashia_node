'use strict';
/** Warehouse: free/minimum days on rate cards, invoice credit notes and disputes, delivery proof. */
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('wms_pricing', { free_days: S.integer().nullable().def(0), min_days: S.integer().nullable().def(0) });
    await S.addColumns('wms_invoices', { credited: S.decimal(14, 2).nullable().def(0), dispute_status: S.string(255).nullable(), dispute_reason: S.text().nullable() });
    await S.addColumns('wms_dispatches', { delivered_to: S.string(255).nullable(), delivery_note: S.text().nullable() });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.dropColumns('wms_pricing', ['free_days', 'min_days']);
    await S.dropColumns('wms_invoices', ['credited', 'dispute_status', 'dispute_reason']);
    await S.dropColumns('wms_dispatches', ['delivered_to', 'delivery_note']);
  },
};
