'use strict';
const schema = require('../schema');
/** Customer-selects-transporter flow: configurable commission, per-booking snapshot, double-entry marketplace ledger, withdrawals. Additive only. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('commission_settings', {
      id: S.id(), percent: S.decimal(6, 3), transporter_id: S.bigint().nullable().index(), booking_id: S.bigint().nullable().index(),
      effective_from: S.timestamp(), effective_to: S.timestamp().nullable(), note: S.string(255).nullable(), created_by: S.bigint().nullable(), ...S.timestamps(),
    });
    await S.create('booking_commissions', {
      id: S.id(), booking_id: S.bigint().index(), transporter_id: S.bigint().index(), quotation_id: S.bigint().nullable(), setting_id: S.bigint(), status: S.string(8).def('ACTIVE'),
      fare: S.decimal(16, 2), percent: S.decimal(6, 3), commission: S.decimal(16, 2), net: S.decimal(16, 2), currency: S.string(3), ...S.timestamps(),
    });
    await S.create('marketplace_ledger', {
      id: S.id(), txn_key: S.string(120), account: S.string(32).index(), transporter_id: S.bigint().nullable().index(), booking_id: S.bigint().nullable().index(),
      debit: S.decimal(16, 2).def(0), credit: S.decimal(16, 2).def(0), currency: S.string(3), memo: S.string(255).nullable(), created_by: S.bigint().nullable(), created_at: S.timestamp(),
    });
    await S.index('marketplace_ledger', ['txn_key', 'account'], { unique: true });
    await S.create('withdrawal_requests', {
      id: S.id(), transporter_id: S.bigint().index(), amount: S.decimal(16, 2), currency: S.string(3), account_id: S.bigint(), account_label: S.string(160).nullable(),
      status: S.string(12).def('PENDING').index(), idempotency_key: S.string(80), reference: S.string(80).nullable(), reason: S.string(255).nullable(),
      decided_by: S.bigint().nullable(), decided_at: S.timestamp().nullable(), ...S.timestamps(),
    });
    await S.index('withdrawal_requests', ['transporter_id', 'idempotency_key'], { unique: true });
    await S.addColumns('booking_offers', { partner_confirmed_at: S.timestamp().nullable() });
    await S.addColumns('smart_quotations', { loading_charges: S.decimal(14, 2).def(0), unloading_charges: S.decimal(14, 2).def(0) });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.dropColumns('smart_quotations', ['loading_charges', 'unloading_charges']);
    await S.dropColumns('booking_offers', ['partner_confirmed_at']);
    await S.drop('withdrawal_requests', 'marketplace_ledger', 'booking_commissions', 'commission_settings');
  },
};
