'use strict';
const schema = require('../schema');

/** Failed-shipment investigation: who investigates, the corrective action chosen and the investigator's findings.
 *  Additive only (nullable columns, skipped if they already exist); existing failure rows are untouched. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('shipment_failures', {
      investigator_id: S.fk('users', { nullOnDelete: true }).nullable(),
      next_action: S.string(60).nullable(),
      investigation_notes: S.text().nullable(),
    });
  },
  async down({ context: qi }) { await schema(qi).dropColumns('shipment_failures', ['investigator_id', 'next_action', 'investigation_notes']); },
};
