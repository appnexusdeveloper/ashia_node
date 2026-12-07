'use strict';
const schema = require('../schema');

/** Import & Export phase 2: freight bookings (mode-specific), declaration items + versions, document metadata/versioning. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('ie_freight_bookings', {
      id: S.id(), ref: S.string(24).unique(), order_id: S.fk('trade_orders').nullable().index(), shipment_id: S.fk('shipments').nullable().index(), mode: S.string(8), forwarder: S.string(120).nullable(), carrier: S.string(120).nullable(),
      shipping_line: S.string(120).nullable(), vessel: S.string(80).nullable(), voyage: S.string(40).nullable(), port_loading: S.string(80).nullable(), port_discharge: S.string(80).nullable(),
      airline: S.string(80).nullable(), flight_no: S.string(20).nullable(), awb_no: S.string(30).nullable(), airport_departure: S.string(80).nullable(), airport_arrival: S.string(80).nullable(),
      container_type: S.string(12).nullable(), container_qty: S.decimal(6, 0).nullable(), container_nos: S.json().nullable(), rail_operator: S.string(80).nullable(), rail_terminal: S.string(80).nullable(),
      transporter_id: S.fk('transporters').nullable(), vehicle_id: S.fk('vehicles').nullable(), driver_id: S.fk('drivers').nullable(), route: S.string(255).nullable(),
      origin_country: S.string(60).nullable(), destination_country: S.string(60).nullable(), pickup_location: S.string(255).nullable(), delivery_location: S.string(255).nullable(),
      cargo_weight: S.decimal(14, 2).nullable(), cargo_volume: S.decimal(12, 2).nullable(), pickup_date: S.date().nullable(), expected_arrival: S.date().nullable(), freight_charges: S.decimal(14, 2).nullable(),
      currency: S.string(3).nullable(), payment_terms: S.string(30).nullable(), marketplace_load_id: S.fk('marketplace_loads').nullable(), status: S.string(16).def('Draft').index(), remarks: S.string(500).nullable(),
      created_by: S.fk('users').nullable(), ...S.timestamps(),
    });
    await S.create('ie_declaration_items', {
      id: S.id(), declaration_id: S.fk('customs_declarations').index(), version: S.decimal(4, 0).def(1), hs_code: S.string(12), description: S.string(255), origin_country: S.string(60).nullable(),
      quantity: S.decimal(14, 3), declared_value: S.decimal(16, 2), duty: S.decimal(14, 2).def(0), tax: S.decimal(14, 2).def(0), ...S.timestamps(),
    });
    await S.create('ie_declaration_versions', {
      id: S.id(), declaration_id: S.fk('customs_declarations').index(), version: S.decimal(4, 0), snapshot: S.json(), user_id: S.fk('users').nullable(), ...S.timestamps(),
    });
    await S.addColumns('customs_declarations', { reference_no: S.string(60).nullable(), customs_office: S.string(120).nullable(), valuation: S.string(500).nullable(), version: S.decimal(4, 0).def(1), declared_total: S.decimal(16, 2).nullable() });
    await S.addColumns('freight_documents', { doc_number: S.string(60).nullable(), authority: S.string(120).nullable(), issue_date: S.date().nullable(), expiry_date: S.date().nullable(), version: S.decimal(4, 0).def(1), supersedes_id: S.decimal(12, 0).nullable(), remarks: S.string(255).nullable(), generated: S.boolean().def(false) });
    // rules created through the legacy form are active admin rules: show them as Active with an explicit legacy source note
    await qi.sequelize.query("UPDATE document_rules SET req_status='Active', source_ref=COALESCE(source_ref, 'Legacy administrator rule (no source recorded)') WHERE active = TRUE AND req_status='Draft'");
  },
  async down({ context: qi }) {
    const S = schema(qi); await S.drop('ie_declaration_versions', 'ie_declaration_items', 'ie_freight_bookings');
    await S.dropColumns('customs_declarations', ['reference_no', 'customs_office', 'valuation', 'version', 'declared_total']);
    await S.dropColumns('freight_documents', ['doc_number', 'authority', 'issue_date', 'expiry_date', 'version', 'supersedes_id', 'remarks', 'generated']);
  },
};
