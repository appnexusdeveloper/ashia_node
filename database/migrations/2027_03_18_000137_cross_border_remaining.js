'use strict';
const schema = require('../schema');
/** Remaining SRS items: configurable milestone evidence, vehicle types, quote questions/rejection. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const T = () => S.timestamps();
    await S.create('xb_milestone_evidence', { id: S.id(), milestone: S.string(60).index(), evidence: S.string(30), corridor_id: S.bigint().nullable(), active: S.boolean().def(true), ...T() });
    await S.create('xb_vehicle_types', { id: S.id(), name: S.string(80), truck_class: S.string(40).nullable(), trailer_type: S.string(40).nullable(), axles: S.integer().nullable(), max_weight_kg: S.integer().nullable(), cross_border_eligible: S.boolean().def(true), active: S.boolean().def(true), ...T() });
    await S.create('xb_quote_questions', { id: S.id(), booking_id: S.bigint().index(), quote_id: S.bigint().nullable(), kind: S.string(20), body: S.text(), answer: S.text().nullable(), status: S.string(20).def('open'), answered_by: S.string(120).nullable(), ...T() });
    const [rows] = await qi.sequelize.query('SELECT COUNT(*) AS n FROM xb_milestone_evidence');
    if (!Number(rows[0].n)) {
      const d = [['EXPORT_CLEARED', 'receipt'], ['IMPORT_CLEARED', 'receipt'], ['FEE_PAID', 'receipt'], ['SEAL_CHECK', 'photo'], ['CLEARANCE_RECEIPT', 'receipt']].map(([milestone, evidence]) => ({ milestone, evidence, corridor_id: null, active: true, created_at: new Date(), updated_at: new Date() }));
      await qi.bulkInsert('xb_milestone_evidence', d);
    }
  },
  async down({ context: qi }) { for (const t of ['xb_quote_questions', 'xb_vehicle_types', 'xb_milestone_evidence']) await qi.dropTable(t); },
};
