'use strict';
const schema = require('../schema');
/** Cross-border workflow wiring: invoice links (advance/balance/extra/duty), notice de-duplication, data-access log, HS codes, border-post preference. */
/** Insert seed rows only when the table is empty (migration is safe to re-run after a partial failure). */
const seed = async (qi, table, rows) => { const [r] = await qi.sequelize.query(`SELECT COUNT(*) AS n FROM ${table}`); if (Number(r[0].n) === 0) await qi.bulkInsert(table, rows); };
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const T = () => S.timestamps();
    await S.create('xb_invoice_links', { id: S.id(), booking_id: S.bigint().index(), invoice_id: S.bigint().index(), kind: S.string(12), ref_id: S.bigint().nullable(), ...T() });
    await S.create('xb_notice_log', { id: S.id(), notice_key: S.string(120).unique(), ...T() });
    await S.create('xb_data_access_log', { id: S.id(), user_id: S.bigint().nullable(), user_name: S.string(120).nullable(), entity: S.string(30), entity_id: S.bigint(), action: S.string(20), ip: S.string(45).nullable(), ...T() });
    await S.create('xb_hs_codes', { id: S.id(), code: S.string(12).unique(), description: S.string(200), ...T() });
    await S.addColumns('bookings', { xb_border_post_pref: S.bigint().nullable() });
    const now = new Date(); const rows = [['1001', 'Wheat and meslin'], ['1005', 'Maize (corn)'], ['1006', 'Rice'], ['0901', 'Coffee'], ['1801', 'Cocoa beans'], ['0804', 'Dates, figs, pineapples, avocados, mangoes'], ['0713', 'Dried leguminous vegetables'], ['1511', 'Palm oil'], ['1701', 'Cane or beet sugar'], ['2523', 'Portland cement'], ['2710', 'Petroleum oils (not crude)'], ['3004', 'Medicaments, retail doses'], ['3402', 'Soap, washing preparations'], ['3923', 'Plastic packaging articles'], ['4407', 'Wood sawn or chipped lengthwise'], ['5201', 'Cotton, not carded or combed'], ['6109', 'T-shirts, knitted'], ['7213', 'Iron or steel bars, hot-rolled'], ['8418', 'Refrigerators, freezers'], ['8429', 'Bulldozers, graders, excavators'], ['8471', 'Computers and units thereof'], ['8501', 'Electric motors and generators'], ['8517', 'Telephone sets, smartphones'], ['8703', 'Motor cars for persons'], ['8704', 'Motor vehicles for goods'], ['8708', 'Parts of motor vehicles'], ['9403', 'Furniture, other'], ['1601', 'Sausages and similar products'], ['0201', 'Beef, fresh or chilled'], ['0303', 'Frozen fish']].map(([code, description]) => ({ code, description, created_at: now, updated_at: now }));
    await seed(qi, 'xb_hs_codes', rows);
  },
  async down({ context: qi }) { const S = schema(qi); await S.dropColumns('bookings', ['xb_border_post_pref']); for (const t of ['xb_hs_codes', 'xb_data_access_log', 'xb_notice_log', 'xb_invoice_links']) await qi.dropTable(t); },
};
