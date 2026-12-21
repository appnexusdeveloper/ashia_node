'use strict';
const schema = require('../schema');
/** Cross-border app API (customer / transporter / driver apps): file refs on permits and travel documents, import-permit flag on corridors, and a small kind-keyed record table for checklists, customs release, handover plans and quote extras. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const T = () => S.timestamps();
    await S.create('xb_app_records', { id: S.id(), kind: S.string(30).index(), ref_type: S.string(20), ref_id: S.bigint().index(), data: S.text(), ...T() });
    await S.addColumns('xb_provider_permits', { file_ref: S.string(255).nullable() });
    await S.addColumns('xb_vehicle_permits', { file_ref: S.string(255).nullable() });
    await S.addColumns('xb_driver_docs', { file_ref: S.string(255).nullable(), issuing_country: S.string(2).nullable() });
    await S.addColumns('xb_corridors', { requires_import_permit: S.boolean().def(false) });
    await S.addColumns('xb_provider_quotes', { extras: S.text().nullable() });
    await S.addColumns('xb_leg_handovers', { window_start: S.timestamp().nullable(), window_end: S.timestamp().nullable(), partner_transporter: S.string(120).nullable() });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.dropColumns('xb_leg_handovers', ['window_start', 'window_end', 'partner_transporter']); await S.dropColumns('xb_provider_quotes', ['extras']); await S.dropColumns('xb_corridors', ['requires_import_permit']);
    await S.dropColumns('xb_driver_docs', ['file_ref', 'issuing_country']); await S.dropColumns('xb_vehicle_permits', ['file_ref']); await S.dropColumns('xb_provider_permits', ['file_ref']);
    await qi.dropTable('xb_app_records');
  },
};
