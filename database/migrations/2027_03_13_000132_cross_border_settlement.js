'use strict';
const schema = require('../schema');
/** Per-leg provider payables and append-only FX difference entries (SRS 7.5, 10.3). */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const T = () => S.timestamps();
    await S.create('xb_provider_payables', { id: S.id(), leg_id: S.bigint().unique(), shipment_id: S.bigint().index(), transporter_id: S.bigint().nullable(), amount: S.decimal(18, 2), currency: S.string(3), reimbursements: S.decimal(18, 2).def(0), provider_invoice_ref: S.string(60).nullable(), status: S.string(10).def('held'), released_at: S.timestamp().nullable(), released_by: S.bigint().nullable(), payout_rate_to_usd: S.string(24).nullable(), ...T() });
    await S.create('xb_fx_entries', { id: S.id(), booking_id: S.bigint().index(), shipment_id: S.bigint().nullable(), leg_id: S.bigint().nullable(), kind: S.string(12), currency: S.string(3), base_currency: S.string(3), amount_base: S.decimal(18, 2), quote_rate: S.string(24).nullable(), actual_rate: S.string(24).nullable(), reverses_id: S.bigint().nullable(), note: S.string(255).nullable(), ...T() });
  },
  async down({ context: qi }) { await qi.dropTable('xb_fx_entries'); await qi.dropTable('xb_provider_payables'); },
};
