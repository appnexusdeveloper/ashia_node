'use strict';
const schema = require('../schema');

/** Import & Export Management: order line items, HS-aware jurisdiction requirements, evidence-gated clearance, international transit, audit trail.
 *  Reuses trade_orders, customs_declarations, freight_documents, shipments, bookings, status_histories - no duplicate masters. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('ie_order_items', {
      id: S.id(), order_id: S.fk('trade_orders').index(), product_id: S.string(40).nullable(), name: S.string(160), sku: S.string(60).nullable(), hs_code: S.string(12).nullable(),
      description: S.string(255).nullable(), origin_country: S.string(60).nullable(), quantity: S.decimal(14, 3), unit: S.string(16).nullable(), unit_price: S.decimal(16, 2),
      total_value: S.decimal(16, 2), packages: S.decimal(12, 0).nullable(), gross_weight: S.decimal(14, 3).nullable(), net_weight: S.decimal(14, 3).nullable(), dimensions: S.string(60).nullable(),
      ...S.timestamps(),
    });
    await S.addColumns('trade_orders', {
      order_ref: S.string(40).nullable().index(), approval_status: S.string(16).def('Draft'), party: S.json().nullable(), finance: S.json().nullable(), approved_by: S.fk('users').nullable(), approved_at: S.timestamp().nullable(),
    });
    await S.addColumns('document_rules', {
      origin_country: S.string(60).nullable(), destination_country: S.string(60).nullable(), hs_prefix: S.string(12).nullable(), product_category: S.string(40).nullable(),
      level: S.string(12).def('mandatory'), issuing_authority: S.string(120).nullable(), effective_from: S.date().nullable(), effective_until: S.date().nullable(), validity_days: S.decimal(6, 0).nullable(),
      verification_rules: S.string(255).nullable(), instructions: S.string(500).nullable(), source_ref: S.string(255).nullable(), req_status: S.string(12).def('Draft'), reviewed_by: S.fk('users').nullable(),
    });
    await S.create('ie_clearances', {
      id: S.id(), ref: S.string(24).unique(), declaration_id: S.fk('customs_declarations').unique(), order_id: S.fk('trade_orders').nullable().index(), shipment_id: S.fk('shipments').nullable().index(),
      authority: S.string(120).nullable(), customs_ref: S.string(60).nullable(), submitted_on: S.date().nullable(), doc_status: S.string(20).def('Pending'), inspection_status: S.string(20).def('Not Required'),
      duty: S.decimal(14, 2).def(0), tax: S.decimal(14, 2).def(0), currency: S.string(3).nullable(), payment_status: S.string(16).def('Unpaid'), payment_ref: S.string(60).nullable(),
      status: S.string(32).def('Not Started').index(), certificate_doc_id: S.fk('freight_documents').nullable(), cleared_on: S.date().nullable(), remarks: S.string(500).nullable(),
      created_by: S.fk('users').nullable(), ...S.timestamps(),
    });
    await S.create('ie_clearance_events', {
      id: S.id(), clearance_id: S.fk('ie_clearances').index(), event: S.string(40), from_status: S.string(32).nullable(), to_status: S.string(32).nullable(), note: S.string(500).nullable(), user_id: S.fk('users').nullable(), ...S.timestamps(),
    });
    await S.create('ie_transits', {
      id: S.id(), ref: S.string(24).unique(), order_id: S.fk('trade_orders').nullable().index(), shipment_id: S.fk('shipments').index(), declaration_id: S.fk('customs_declarations').nullable(),
      origin_country: S.string(60), transit_countries: S.json().nullable(), destination_country: S.string(60), route: S.string(255).nullable(), checkpoint: S.string(120).nullable(),
      start_date: S.date().nullable(), expected_exit: S.date().nullable(), entry_at: S.timestamp().nullable(), exit_at: S.timestamp().nullable(), permit_no: S.string(60).nullable(), bond_ref: S.string(60).nullable(),
      transporter_id: S.fk('transporters').nullable(), vehicle_id: S.fk('vehicles').nullable(), driver_id: S.fk('drivers').nullable(), status: S.string(28).def('Planned').index(), remarks: S.string(500).nullable(),
      created_by: S.fk('users').nullable(), ...S.timestamps(),
    });
    await S.create('ie_transit_events', {
      id: S.id(), transit_id: S.fk('ie_transits').index(), type: S.string(30), location: S.string(120).nullable(), note: S.string(500).nullable(), occurred_at: S.timestamp(), user_id: S.fk('users').nullable(), ...S.timestamps(),
    });
    await S.create('ie_audit_logs', {
      id: S.id(), entity: S.string(30).index(), entity_id: S.decimal(12, 0).index(), action: S.string(40), detail: S.json().nullable(), user_id: S.fk('users').nullable(), ...S.timestamps(),
    });
  },
  async down({ context: qi }) {
    const S = schema(qi); await S.drop('ie_audit_logs', 'ie_transit_events', 'ie_transits', 'ie_clearance_events', 'ie_clearances', 'ie_order_items');
    await S.dropColumns('document_rules', ['origin_country', 'destination_country', 'hs_prefix', 'product_category', 'level', 'issuing_authority', 'effective_from', 'effective_until', 'validity_days', 'verification_rules', 'instructions', 'source_ref', 'req_status', 'reviewed_by']);
    await S.dropColumns('trade_orders', ['order_ref', 'approval_status', 'party', 'finance', 'approved_by', 'approved_at']);
  },
};
