'use strict';
const schema = require('../schema');

/** Wallets (customer + partner) with an append-only ledger, and the "on credit" flag that lets finance release an unpaid booking. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('wallets', {
      id: S.id(), owner_type: S.string(12).index(), owner_id: S.bigint().index(), currency: S.string(3).def('XAF'), balance: S.decimal(16, 2).def(0), ...S.timestamps(),
    });
    await S.create('wallet_transactions', {
      id: S.id(), wallet_id: S.bigint().index(), type: S.string(8), amount: S.decimal(16, 2), balance_after: S.decimal(16, 2), currency: S.string(3).def('XAF'),
      reference: S.string(80).nullable(), booking_id: S.bigint().nullable().index(), job_id: S.bigint().nullable(), source: S.string(24).def('manual'),
      actor_id: S.bigint().nullable(), actor_name: S.string(120).nullable(), actor_role: S.string(30).nullable(), note: S.string(255).nullable(), mode: S.string(8).def('test'), created_at: S.timestamp().nullable(),
    });
    await S.addColumns('bookings', { on_credit: S.boolean().def(false), on_credit_by: S.bigint().nullable(), on_credit_at: S.timestamp().nullable() });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.dropColumns('bookings', ['on_credit', 'on_credit_by', 'on_credit_at']);
    await qi.dropTable('wallet_transactions'); await qi.dropTable('wallets');
  },
};
