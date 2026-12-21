'use strict';
const schema = require('../schema');
/**
 * Cross-border road freight (SRS v2.0) Phases 1-2: master data, provider compliance, booking columns, corridor status log.
 * Tables are prefixed xb_ so they never clash with existing domestic tables. Pilot corridor: Chad <-> Cameroon (SRS 3.1).
 */
const j = (o) => JSON.stringify(o);
/** Insert seed rows only when the table is empty (migration is safe to re-run after a partial failure). */
const seed = async (qi, table, rows) => { const [r] = await qi.sequelize.query(`SELECT COUNT(*) AS n FROM ${table}`); if (Number(r[0].n) === 0) await qi.bulkInsert(table, rows); };
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const T = () => S.timestamps();
    await S.create('xb_countries', { id: S.id(), code: S.string(2).unique(), name: S.string(80), currency: S.string(3), customs_authority: S.string(120).nullable(), working_week: S.string(40).def('Mon-Fri'), public_holidays: S.text().nullable(), languages: S.string(60).def('fr'), status: S.string(10).def('Active'), ...T() });
    await S.create('xb_border_posts', { id: S.id(), code: S.string(30).unique(), name: S.string(120), country_a: S.string(2), country_b: S.string(2), opening_hours: S.string(40).def('24h'), allowed_commodities: S.text().nullable(), allowed_vehicle_types: S.text().nullable(), typical_dwell_hours: S.integer().def(12), geofence: S.text().nullable(), contacts: S.text().nullable(), status: S.string(12).def('open').index(), status_reason: S.string(255).nullable(), ...T() });
    await S.create('xb_corridors', { id: S.id(), code: S.string(30).unique(), name: S.string(120), origin_country: S.string(2).index(), destination_country: S.string(2).index(), transit_countries: S.string(40).nullable(), allowed_cargo: S.text().nullable(), typical_transit_days: S.integer().def(5), status: S.string(12).def('active').index(), status_reason: S.string(255).nullable(), ...T() });
    await S.create('xb_corridor_border_posts', { id: S.id(), corridor_id: S.fk('xb_corridors'), border_post_id: S.fk('xb_border_posts'), seq: S.integer().def(1), ...T() });
    await S.create('xb_transfer_yards', { id: S.id(), name: S.string(120), border_post_id: S.fk('xb_border_posts').nullable(), city: S.string(80).nullable(), operator: S.string(120).nullable(), security_rating: S.string(10).def('B'), relay_use: S.boolean().def(true), ...T() });
    await S.create('xb_brokers', { id: S.id(), name: S.string(120), country: S.string(2), border_posts: S.text().nullable(), services: S.text().nullable(), fee: S.decimal(14, 2).def(0), currency: S.string(3).def('XAF'), contact: S.string(120).nullable(), status: S.string(10).def('Active'), ...T() });
    await S.create('xb_permit_types', { id: S.id(), code: S.string(40).unique(), name: S.string(120), issuing_country: S.string(2).nullable(), applies_to: S.string(10).def('vehicle'), validity_rule: S.string(120).nullable(), ...T() });
    await S.create('xb_cargo_rules', { id: S.id(), country: S.string(2).index(), keyword: S.string(80), rule: S.string(12).def('prohibited'), licence_required: S.string(120).nullable(), handling: S.string(160).nullable(), ...T() });
    await S.create('xb_document_requirements', { id: S.id(), corridor_id: S.fk('xb_corridors').nullable(), cargo_category: S.string(40).def('*'), doc_code: S.string(40), name: S.string(120), provided_by: S.string(40), needed_before: S.string(40), reviewed_by: S.string(40), customer_visible: S.boolean().def(true), mandatory: S.boolean().def(true), ...T() });
    await S.create('xb_incoterms', { id: S.id(), code: S.string(5).unique(), name: S.string(80), duties_payer: S.string(20), ...T() });
    await S.create('xb_charge_types', { id: S.id(), code: S.string(30).unique(), name: S.string(80), pass_through: S.boolean().def(false), customer_billable: S.boolean().def(true), ...T() });
    await S.create('xb_provider_corridors', { id: S.id(), transporter_id: S.bigint().index(), corridor_id: S.fk('xb_corridors'), status: S.string(12).def('pending'), reviewed_by: S.bigint().nullable(), ...T() });
    await S.create('xb_provider_permits', { id: S.id(), transporter_id: S.bigint().index(), permit_type_id: S.fk('xb_permit_types'), number: S.string(60), issuing_country: S.string(2).nullable(), expires_on: S.date(), ...T() });
    await S.create('xb_status_log', { id: S.id(), entity: S.string(20), entity_id: S.bigint(), from_status: S.string(12).nullable(), to_status: S.string(12), reason: S.string(255), user_id: S.bigint().nullable(), flagged_bookings: S.integer().def(0), ...T() });
    await S.addColumns('bookings', { corridor_id: S.bigint().nullable(), incoterm: S.string(5).nullable(), customs_responsibility: S.string(20).nullable(), hs_code: S.string(12).nullable(), declared_value: S.decimal(14, 2).nullable(), declared_currency: S.string(3).nullable(), consignee_tax_id: S.string(40).nullable(), import_permit_ref: S.string(60).nullable(), xb_review_flag: S.string(255).nullable() });

    const now = new Date(); const w = (rows) => rows.map((r) => ({ ...r, created_at: now, updated_at: now }));
    await seed(qi, 'xb_countries', w([
      { code: 'TD', name: 'Chad', currency: 'XAF', customs_authority: 'Direction Générale des Douanes (Chad)', languages: 'fr,ar' },
      { code: 'CM', name: 'Cameroon', currency: 'XAF', customs_authority: 'Cameroon Customs (DGD)', languages: 'fr,en' },
    ]));
    await seed(qi, 'xb_border_posts', w([
      { code: 'NDJ-KOU', name: "N'Djamena – Kousseri (north)", country_a: 'TD', country_b: 'CM', opening_hours: '06:00-18:00', typical_dwell_hours: 18, allowed_commodities: j(['general', 'food', 'machinery']), allowed_vehicle_types: j(['Truck', 'Trailer']), status: 'open' },
      { code: 'MDU-SOUTH', name: 'Moundou southern crossing', country_a: 'TD', country_b: 'CM', opening_hours: '24h', typical_dwell_hours: 24, allowed_commodities: j(['general', 'food']), allowed_vehicle_types: j(['Truck', 'Trailer']), status: 'open' },
    ]));
    await seed(qi, 'xb_corridors', w([
      { code: 'TD-CM-N', name: "N'Djamena → Douala (north crossing)", origin_country: 'TD', destination_country: 'CM', typical_transit_days: 7, allowed_cargo: j(['general', 'food', 'machinery']) },
      { code: 'CM-TD-N', name: "Douala → N'Djamena (north crossing)", origin_country: 'CM', destination_country: 'TD', typical_transit_days: 7, allowed_cargo: j(['general', 'food', 'machinery']) },
      { code: 'TD-CM-S', name: 'Moundou → Douala (southern crossing)', origin_country: 'TD', destination_country: 'CM', typical_transit_days: 6, allowed_cargo: j(['general', 'food']) },
    ]));
    await seed(qi, 'xb_corridor_border_posts', w([{ corridor_id: 1, border_post_id: 1, seq: 1 }, { corridor_id: 2, border_post_id: 1, seq: 1 }, { corridor_id: 3, border_post_id: 2, seq: 1 }]));
    await seed(qi, 'xb_transfer_yards', w([{ name: 'Kousseri transfer yard', border_post_id: 1, city: 'Kousseri', operator: 'To confirm', security_rating: 'B' }]));
    await seed(qi, 'xb_permit_types', w([
      { code: 'CB_VEHICLE', name: 'Cross-border vehicle & trailer permit', issuing_country: null, applies_to: 'vehicle', validity_rule: 'Must cover the whole leg period' },
      { code: 'CB_INSURANCE', name: 'Cross-border insurance', issuing_country: null, applies_to: 'provider', validity_rule: 'Must cover every country on the route' },
      { code: 'DRV_PASSPORT', name: 'Driver passport', issuing_country: null, applies_to: 'driver', validity_rule: 'Valid 6 months beyond the leg' },
      { code: 'DRV_VISA', name: 'Driver visa (where needed)', issuing_country: null, applies_to: 'driver', validity_rule: 'Valid for the leg period' },
    ]));
    await seed(qi, 'xb_incoterms', w([
      { code: 'EXW', name: 'Ex Works', duties_payer: 'consignee' }, { code: 'FCA', name: 'Free Carrier', duties_payer: 'consignee' },
      { code: 'CPT', name: 'Carriage Paid To', duties_payer: 'consignee' }, { code: 'DAP', name: 'Delivered At Place', duties_payer: 'consignee' },
      { code: 'DDP', name: 'Delivered Duty Paid', duties_payer: 'shipper' },
    ]));
    await seed(qi, 'xb_charge_types', w([
      { code: 'FREIGHT', name: 'Freight', pass_through: false, customer_billable: true }, { code: 'BORDER_FEE', name: 'Border fee', pass_through: false, customer_billable: true }, { code: 'TRANSIT_FEE', name: 'Transit fee', pass_through: false, customer_billable: true }, { code: 'BROKERAGE', name: 'Brokerage', pass_through: false, customer_billable: true },
      { code: 'WAITING', name: 'Waiting beyond free time', pass_through: false, customer_billable: true }, { code: 'ESCORT', name: 'Escort', pass_through: false, customer_billable: true }, { code: 'FINE', name: 'Fine', pass_through: false, customer_billable: true },
      { code: 'DUTY', name: 'Duties & taxes', pass_through: true, customer_billable: true },
    ]));
    await seed(qi, 'xb_cargo_rules', w([
      { country: 'CM', keyword: 'weapons', rule: 'prohibited' }, { country: 'TD', keyword: 'weapons', rule: 'prohibited' },
      { country: 'CM', keyword: 'pharmaceuticals', rule: 'restricted', licence_required: 'Ministry of Health import licence' },
      { country: 'TD', keyword: 'pharmaceuticals', rule: 'restricted', licence_required: 'Ministry of Health import licence' },
    ]));
    const D = (doc_code, name, provided_by, needed_before, reviewed_by, customer_visible = true) => ({ corridor_id: null, cargo_category: '*', doc_code, name, provided_by, needed_before, reviewed_by, customer_visible, mandatory: true });
    await seed(qi, 'xb_document_requirements', w([
      D('COMMERCIAL_INVOICE', 'Commercial invoice', 'Shipper', 'Quote acceptance', 'Documentation officer'),
      D('PACKING_LIST', 'Packing list', 'Shipper', 'Pickup', 'Documentation officer'),
      D('CERT_ORIGIN', 'Certificate of origin', 'Shipper', 'Export clearance', 'Documentation officer'),
      D('CONSIGNMENT_NOTE', 'Consignment note (road waybill)', 'Transporter (generated by ASHIA)', 'Pickup', 'Booking operations'),
      D('EXPORT_DECLARATION', 'Export declaration', 'Exporter or broker', 'Border crossing', 'Documentation officer'),
      D('IMPORT_DECLARATION', 'Import declaration, licence or permit', 'Consignee or broker', 'Final delivery', 'Documentation officer'),
      D('CUSTOMS_RELEASE', 'Customs release receipt', 'Broker or driver', 'Final delivery', 'Documentation officer'),
    ]));
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.dropColumns('bookings', ['corridor_id', 'incoterm', 'customs_responsibility', 'hs_code', 'declared_value', 'declared_currency', 'consignee_tax_id', 'import_permit_ref', 'xb_review_flag']);
    for (const t of ['xb_status_log', 'xb_provider_permits', 'xb_provider_corridors', 'xb_charge_types', 'xb_incoterms', 'xb_document_requirements', 'xb_cargo_rules', 'xb_permit_types', 'xb_brokers', 'xb_transfer_yards', 'xb_corridor_border_posts', 'xb_corridors', 'xb_border_posts', 'xb_countries']) await qi.dropTable(t);
  },
};
