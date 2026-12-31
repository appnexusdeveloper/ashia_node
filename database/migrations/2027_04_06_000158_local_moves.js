'use strict';
const schema = require('../schema');

/** Local (intracity) moves: move type on bookings, local vehicle flags, Delhi NCR and Mumbai service zones. */
const ZONES = [
  ['DEL-NCR', 'Delhi NCR', [[28.90, 76.95], [28.88, 77.25], [28.80, 77.50], [28.68, 77.55], [28.45, 77.57], [28.30, 77.45], [28.25, 77.30], [28.35, 77.00], [28.42, 76.85], [28.65, 76.80]]],
  ['MUM', 'Mumbai, Navi Mumbai and Thane', [[18.88, 72.77], [19.05, 72.76], [19.30, 72.76], [19.32, 73.00], [19.25, 73.10], [19.05, 73.15], [18.95, 73.14], [18.88, 73.00]]],
];

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const sq = S.sequelize; const t = new Date();
    const q = (sql, r = {}) => sq.query(sql, { replacements: r, type: 'SELECT' });
    await S.addColumns('bookings', { move_type: S.string(12).nullable() });
    await S.addColumns('rp_vehicle_classes', { local_suitable: S.boolean().def(false), local_only: S.boolean().def(false) });
    await sq.query('UPDATE rp_vehicle_classes SET local_suitable = :y WHERE capacity_kg <= 4000', { replacements: { y: true } });
    // no rate card: local_only keeps it out of intercity lists and the automatic price estimate
    if (!(await q("SELECT id FROM rp_vehicle_classes WHERE code = '3wheeler'")).length) {
      await qi.bulkInsert('rp_vehicle_classes', [{ code: '3wheeler', name: '3-wheeler cargo', capacity_kg: 500, capacity_m3: 3, max_length_m: 1.8, toll_class: 'LCV', mileage_kmpl: 25, min_charge: 500, country: 'India', sort_order: 0, active: true, local_suitable: true, local_only: true, created_at: t, updated_at: t }]);
    }
    let added = 0;
    for (const [code, name, polygon] of ZONES) {
      if ((await q('SELECT id FROM service_zones WHERE code = :c', { c: code })).length) continue;
      await qi.bulkInsert('service_zones', [{ code, name, polygon: JSON.stringify(polygon), active: true, created_at: t, updated_at: t }]); added += 1;
    }
    if (added) await qi.bulkInsert('service_zone_versions', [{ snapshot: JSON.stringify(await q('SELECT id, code, name, polygon, active FROM service_zones ORDER BY id')), created_by: null, created_at: t, updated_at: t }]);
    const LM = require('../../src/services/LocalMoves');
    for (const b of await q('SELECT id FROM bookings WHERE deleted_at IS NULL')) await LM.setMoveType(b.id);
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.dropColumns('bookings', ['move_type']);
    await S.sequelize.query("DELETE FROM rp_vehicle_classes WHERE code = '3wheeler'");
    await S.dropColumns('rp_vehicle_classes', ['local_suitable', 'local_only']);
  },
};
