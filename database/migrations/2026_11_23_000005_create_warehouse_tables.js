'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('warehouses', {
      id: S.id(), name: S.string().unique(), city: S.string(80).nullable(), capacity: S.uint().def(0), manager: S.string(120).nullable(),
      type: S.string(20).def('Ambient'), status: S.string(20).def('Operational').index(), ...S.timestamps(), ...S.softDeletes(),
    });
    await S.create('inventory_items', {
      id: S.id(), sku: S.string(30).unique(), name: S.string(), customer_id: S.fk('customers'), warehouse_id: S.fk('warehouses'),
      location: S.string(30).nullable(), ...S.timestamps(), ...S.softDeletes(),
    });
    await S.create('stock_movements', {
      id: S.id(), number: S.string(20).unique(), type: S.string(3), // in | out
      inventory_item_id: S.fk('inventory_items'), quantity: S.uint(), planned_on: S.date(),
      party: S.string().nullable(),   // supplier (in) or carrier (out)
      dock: S.string(30).nullable(),  // dock (in)
      status: S.string(20).index(), ...S.timestamps(),
    });
  },
  async down({ context: qi }) { await schema(qi).drop('stock_movements', 'inventory_items', 'warehouses'); },
};
