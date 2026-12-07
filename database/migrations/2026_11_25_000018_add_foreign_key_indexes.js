'use strict';
const schema = require('../schema');

// Foreign-key / lookup columns used by joins and list filters (PostgreSQL does not index FKs automatically).
const INDEXES = {
  shipments: ['customer_id', 'branch_id', 'status'], bookings: ['customer_id', 'branch_id', 'status'], invoices: ['customer_id', 'status'],
  payments: ['invoice_id', 'customer_id'], dispatches: ['shipment_id', 'vehicle_id', 'driver_id', 'transporter_id'],
  vehicles: ['transporter_id', 'status'], drivers: ['status'], inventory_items: ['customer_id', 'warehouse_id'],
  stock_movements: ['inventory_item_id'], complaints: ['shipment_id', 'customer_id'], claims: ['shipment_id', 'customer_id'],
  tickets: ['customer_id', 'shipment_id', 'assignee_id'], customs_declarations: ['shipment_id'],
  marketplace_loads: ['customer_id'], marketplace_bids: ['transporter_id'],
};

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    for (const [table, cols] of Object.entries(INDEXES)) {
      if (!(await S.hasTable(table))) continue;
      const have = await S.columns(table);
      for (const c of cols) if (have[c]) await S.index(table, [c], { name: `idx_${table}_${c}` });
    }
  },
  async down({ context: qi }) {
    const S = schema(qi);
    for (const [table, cols] of Object.entries(INDEXES)) {
      if (!(await S.hasTable(table))) continue;
      for (const c of cols) await S.dropIndex(table, [c], { name: `idx_${table}_${c}` });
    }
  },
};
