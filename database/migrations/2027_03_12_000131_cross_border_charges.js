'use strict';
const schema = require('../schema');
/** Extra charges (SRS 10.2) and pass-through duties/taxes. Evidence + reason + approval before billing; emergency safety costs may be approved afterwards. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const T = () => S.timestamps();
    await S.create('xb_extra_charges', { id: S.id(), shipment_id: S.bigint().index(), booking_id: S.bigint().nullable(), leg_id: S.bigint().nullable(), type: S.string(20), amount: S.decimal(18, 2), currency: S.string(3), reason: S.string(255), evidence: S.text().nullable(), emergency: S.boolean().def(false), status: S.string(16).def('requested').index(), customer_billable: S.boolean().def(false), bearer: S.string(12).nullable(), decision_reason: S.string(255).nullable(), approver_id: S.bigint().nullable(), customer_status: S.string(10).nullable(), customer_reason: S.string(255).nullable(), request_key: S.string(80).unique(), customer_key: S.string(80).nullable(), decided_at: S.timestamp().nullable(), ...T() });
    await S.create('xb_pass_through_charges', { id: S.id(), shipment_id: S.bigint().index(), booking_id: S.bigint().nullable(), kind: S.string(10).def('duty'), amount: S.decimal(18, 2), currency: S.string(3), payer: S.string(12).def('consignee'), status: S.string(12).def('recorded'), holds_delivery: S.boolean().def(false), reference: S.string(60).nullable(), settled_at: S.timestamp().nullable(), recorded_by: S.bigint().nullable(), ...T() });
  },
  async down({ context: qi }) { await qi.dropTable('xb_pass_through_charges'); await qi.dropTable('xb_extra_charges'); },
};
