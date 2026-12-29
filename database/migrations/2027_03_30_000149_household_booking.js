'use strict';
const schema = require('../schema');

/**
 * Furniture & household road booking. Additive only.
 * bookings.booking_type already holds Domestic / International, so goods | household is stored in bookings.load_kind.
 * Item weights and volumes are NOT seeded: Admin enters them (Pricing > Household Setup).
 */
const SEED = [
  ['bed', 'furniture', 'Bed', 'Lit', 'سرير'], ['mattress', 'furniture', 'Mattress', 'Matelas', 'مرتبة'], ['sofa', 'furniture', 'Sofa', 'Canapé', 'أريكة'],
  ['wardrobe', 'furniture', 'Wardrobe', 'Armoire', 'خزانة ملابس'], ['dining_table', 'furniture', 'Dining table', 'Table à manger', 'طاولة طعام'], ['chair', 'furniture', 'Chair', 'Chaise', 'كرسي'],
  ['fridge', 'appliances', 'Fridge', 'Réfrigérateur', 'ثلاجة'], ['washing_machine', 'appliances', 'Washing machine', 'Lave-linge', 'غسالة'], ['tv', 'appliances', 'TV', 'Téléviseur', 'تلفاز'],
  ['cooler_ac', 'appliances', 'Cooler / AC', 'Refroidisseur / climatiseur', 'مبرد / مكيف'], ['boxes', 'household', 'Boxes', 'Cartons', 'صناديق'], ['two_wheeler', 'household', 'Two-wheeler', 'Deux-roues', 'دراجة نارية'],
];

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('household_catalogue', {
      id: S.id(), code: S.string(60).unique(), category: S.string(20).index(), name_en: S.string(120), name_fr: S.string(120).nullable(), name_ar: S.string(120).nullable(),
      image: S.string(500).nullable(), active: S.boolean().def(true), sort_order: S.integer().def(0),
      weight_min_kg: S.decimal(10, 2).nullable(), weight_max_kg: S.decimal(10, 2).nullable(), volume_min_m3: S.decimal(10, 3).nullable(), volume_max_m3: S.decimal(10, 3).nullable(),
      oversized: S.boolean().def(false), fragile: S.boolean().def(false), ...S.timestamps(),
    });
    await S.create('booking_items', {
      id: S.id(), booking_id: S.bigint().index(), catalogue_item_id: S.bigint().nullable(), custom_name: S.string(160).nullable(), quantity: S.integer().def(1), ...S.timestamps(),
    });
    await S.create('service_zones', { id: S.id(), name: S.string(120), code: S.string(40).unique(), polygon: S.text(), active: S.boolean().def(true), ...S.timestamps() });
    await S.create('service_zone_versions', { id: S.id(), snapshot: S.text(), created_by: S.bigint().nullable(), ...S.timestamps() });
    await S.addColumns('bookings', {
      load_kind: S.string(12).def('goods'), needs_review: S.boolean().def(false), review_reasons: S.string(255).nullable(),
      service_type: S.string(12).nullable(), zone_version: S.integer().nullable(), household_details: S.text().nullable(),
    });
    const [{ n }] = await S.sequelize.query('SELECT COUNT(*) n FROM household_catalogue', { type: 'SELECT' });
    if (!Number(n)) {
      const t = new Date();
      await qi.bulkInsert('household_catalogue', SEED.map(([code, category, en, fr, ar], i) => ({ code, category, name_en: en, name_fr: fr, name_ar: ar, active: true, sort_order: i + 1, oversized: false, fragile: false, created_at: t, updated_at: t })));
    }
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.dropColumns('bookings', ['load_kind', 'needs_review', 'review_reasons', 'service_type', 'zone_version', 'household_details']);
    for (const t of ['booking_items', 'household_catalogue', 'service_zones', 'service_zone_versions']) await qi.dropTable(t).catch(() => {});
  },
};
