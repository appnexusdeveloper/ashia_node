'use strict';
const schema = require('../schema');
/** Multi-currency cross-border quotes (SRS 7.2, 10): versioned quotes, per-item currency, FX snapshot, margin in base currency. Provider cost lives apart from the customer price. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const T = () => S.timestamps();
    await S.create('xb_quotes', { id: S.id(), booking_id: S.bigint().index(), version: S.integer().def(1), customer_currency: S.string(3), base_currency: S.string(3), customer_total: S.decimal(18, 2), duties_excluded: S.decimal(18, 2).def(0), provider_cost_base: S.decimal(18, 2), margin_base: S.decimal(18, 2), margin_pct: S.decimal(8, 2), fx_snapshot: S.text(), fx_valid_until: S.timestamp(), status: S.string(12).def('draft'), transporter_id: S.bigint().nullable(), pattern: S.string(10).def('end_to_end'), transit_days_min: S.integer().nullable(), transit_days_max: S.integer().nullable(), margin_override_reason: S.string(255).nullable(), change_order_reason: S.string(255).nullable(), accepted_key: S.string(80).nullable(), created_by: S.bigint().nullable(), ...T() });
    await qi.addIndex('xb_quotes', ['booking_id', 'version'], { unique: true, name: 'xb_quotes_booking_version_uq' });
    await S.create('xb_quote_items', { id: S.id(), quote_id: S.bigint().index(), side: S.string(10), kind: S.string(30), label: S.string(120).nullable(), amount: S.decimal(18, 2), currency: S.string(3), pass_through: S.boolean().def(false), ...T() });
  },
  async down({ context: qi }) { await qi.dropTable('xb_quote_items'); await qi.dropTable('xb_quotes'); },
};
