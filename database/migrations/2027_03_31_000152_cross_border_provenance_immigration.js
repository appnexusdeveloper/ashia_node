'use strict';
const schema = require('../schema');
/** Cross-border guide: rule provenance / effective dates, and immigration exit/entry records kept apart from customs. No passport or visa numbers are stored here. */
const PROVENANCE = (S) => ({ source: S.string(255).nullable(), authority: S.string(160).nullable(), effective_from: S.date().nullable(), effective_to: S.date().nullable(), last_verified_on: S.date().nullable(), verified_by: S.string(120).nullable() });
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    for (const t of ['xb_document_requirements', 'xb_cargo_rules']) await S.addColumns(t, PROVENANCE(S));
    await S.create('xb_immigration_records', { id: S.id(), shipment_id: S.bigint().index(), border_post_id: S.bigint().nullable(), country: S.string(2), direction: S.string(5), reference: S.string(80).nullable(), evidence: S.string(255).nullable(), event_time: S.timestamp(), status: S.string(16).def('reported').index(), reported_by: S.string(16), reviewed_by: S.bigint().nullable(), review_note: S.string(255).nullable(), idempotency_key: S.string(120).unique(), ...S.timestamps() });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await qi.dropTable('xb_immigration_records');
    for (const t of ['xb_document_requirements', 'xb_cargo_rules']) await S.dropColumns(t, Object.keys(PROVENANCE(S)));
  },
};
