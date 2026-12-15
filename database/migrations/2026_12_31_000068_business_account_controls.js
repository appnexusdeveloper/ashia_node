'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('business_profiles', {
      credit_limit: S.decimal(14, 2).def(0), credit_period_days: S.integer().def(0), approved_by: S.fk('users', { nullOnDelete: true }),
      approved_at: S.timestamp().nullable(), suspend_reason: S.string(255).nullable(), reg_key: S.string(40).nullable(),
    });
    await S.create('business_audit_logs', {
      id: S.id(), customer_id: S.fk('customers').index(), user_id: S.fk('users', { nullOnDelete: true }), action: S.string(40), detail: S.json().nullable(), ...S.timestamps(),
    });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await qi.dropTable('business_audit_logs');
    await S.dropColumns('business_profiles', ['credit_limit', 'credit_period_days', 'approved_by', 'approved_at', 'suspend_reason', 'reg_key']);
  },
};
