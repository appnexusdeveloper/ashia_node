'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    const tail = () => ({ ...S.timestamps(), ...S.softDeletes() });
    await S.addColumns('inventory_items', { reorder_level: S.uint().def(0), unit_cost: S.decimal(14, 2).def(0) });
    await S.addColumns('bookings', { load_type: S.string(3).nullable(), handling: S.string(24).nullable(), offer_code: S.string(30).nullable().index() });
    await S.addColumns('shipments', { containers: S.uint().def(0) });
    await S.create('expense_budgets', { id: S.id(), category: S.string(30).unique(), monthly_budget: S.decimal(14, 2), ...tail() });
    await S.create('finance_adjustments', { id: S.id(), kind: S.string(20).index(), booked_on: S.date(), amount: S.decimal(14, 2), note: S.string(190).nullable(), ...tail() });
    await S.create('booking_changes', {
      id: S.id(), booking_id: S.fk('bookings').index(), change_type: S.string(20), reason: S.string(190).nullable(), fee: S.decimal(14, 2).def(0), refund: S.decimal(14, 2).def(0),
      status: S.string(20).def('Requested').index(), ...tail(),
    });
  },
  async down({ context: qi }) {
    for (const t of ['booking_changes', 'finance_adjustments', 'expense_budgets']) await qi.dropTable(t);
    const S = schema(qi);
    await S.dropColumns('shipments', ['containers']);
    await S.dropColumns('bookings', ['load_type', 'handling', 'offer_code']);
    await S.dropColumns('inventory_items', ['reorder_level', 'unit_cost']);
  },
};
