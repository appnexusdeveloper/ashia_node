'use strict';
const schema = require('../schema');

/** Each vehicle expense is mirrored as a Pending row in the company `expenses` ledger (Payments & Billing approval workflow). */
module.exports = {
  async up({ context: qi }) { await schema(qi).addColumns('vehicle_expenses', { ledger_expense_id: schema(qi).bigint().nullable().index() }); },
  async down({ context: qi }) { await schema(qi).dropColumns('vehicle_expenses', ['ledger_expense_id']); },
};
