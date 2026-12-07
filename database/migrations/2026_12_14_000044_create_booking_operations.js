'use strict';
const { DataTypes: D } = require('sequelize');
const schema = require('../schema');

/** Bookings & Requests: lifecycle/approval/payment fields on `bookings` + child tables. Reuses customers, quotations, shipments, invoices, users. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    // lifecycle statuses are longer than the legacy 20 chars ("Additional Information Required")
    try { await qi.changeColumn('bookings', 'status', { type: D.STRING(40), allowNull: false, defaultValue: 'Submitted' }); } catch (e) { /* sqlite keeps the declared length loosely */ }
    await S.addColumns('bookings', {
      booking_type: S.string(30).nullable().index(), booking_date: S.date().nullable().index(), booking_reference: S.string(30).nullable(),
      approval_status: S.string(30).def('Not Submitted').index(), approval_level: S.integer().def(1), payment_status: S.string(20).def('Unpaid').index(),
      customer_type: S.string(20).nullable(), cargo_category: S.string(60).nullable(), transport_mode: S.string(20).nullable(), priority: S.string(20).def('Normal'),
      service_type: S.string(40).nullable(), expected_delivery_date: S.date().nullable(), special_instructions: S.text().nullable(), currency: S.string(3).def('XAF'),
      total_packages: S.integer().nullable(), quotation_id: S.fk('quotations', { nullOnDelete: true }).nullable().index(), prev_status: S.string(40).nullable(),
      created_by: S.fk('users', { nullOnDelete: true }).nullable(), source: S.string(20).nullable(),
    });
    await S.index('bookings', ['booking_reference'], { unique: true });
    const bid = () => S.fk('bookings').index();
    // pickup / delivery / exporter / importer parties
    await S.create('booking_addresses', {
      id: S.id(), booking_id: bid(), type: S.string(12), name: S.string(160).nullable(), company: S.string(160).nullable(), phone: S.string(40).nullable(), email: S.string(160).nullable(),
      country: S.string(60).nullable(), state: S.string(80).nullable(), city: S.string(80).nullable(), address: S.string(255).nullable(), postal_code: S.string(20).nullable(),
      scheduled_date: S.date().nullable(), scheduled_time: S.string(10).nullable(), instructions: S.string(500).nullable(), tax_id: S.string(60).nullable(),
      port: S.string(120).nullable(), warehouse_id: S.fk('warehouses', { nullOnDelete: true }).nullable(), ...S.timestamps(),
    });
    await S.index('booking_addresses', ['booking_id', 'type'], { unique: true });
    await S.create('booking_cargo_details', {
      id: S.id(), booking_id: S.fk('bookings').index().unique(), description: S.string(255).nullable(), category: S.string(60).nullable(), packages: S.integer().def(1),
      weight: S.decimal(12, 2).def(0), weight_unit: S.string(6).def('kg'), length: S.decimal(10, 2).nullable(), width: S.decimal(10, 2).nullable(), height: S.decimal(10, 2).nullable(),
      dim_unit: S.string(6).def('cm'), volume: S.decimal(12, 3).nullable(), packaging: S.string(60).nullable(), declared_value: S.decimal(14, 2).def(0), fragile: S.boolean().def(false),
      hazardous: S.boolean().def(false), hazard_class: S.string(60).nullable(), temperature: S.string(60).nullable(), loading_requirements: S.string(500).nullable(), unloading_requirements: S.string(500).nullable(),
      special_category: S.string(40).nullable(), permit_required: S.boolean().def(false), route_restrictions: S.string(500).nullable(), insurance_required: S.boolean().def(false),
      extra: S.json().nullable(), ...S.timestamps(),
    });
    await S.create('booking_transport_requirements', {
      id: S.id(), booking_id: S.fk('bookings').index().unique(), transport_mode: S.string(20).nullable(), vehicle_type: S.string(30).nullable(), load_capacity_tonnes: S.decimal(8, 2).nullable(),
      load_type: S.string(10).nullable(), preferred_route: S.string(255).nullable(), handling: S.string(500).nullable(), loading_equipment: S.string(120).nullable(), unloading_equipment: S.string(120).nullable(),
      incoterm: S.string(10).nullable(), freight_type: S.string(20).nullable(), container_type: S.string(30).nullable(), container_qty: S.integer().nullable(), origin_port: S.string(120).nullable(), destination_port: S.string(120).nullable(),
      transporter_id: S.fk('transporters', { nullOnDelete: true }).nullable(), vehicle_id: S.fk('vehicles', { nullOnDelete: true }).nullable(), driver_id: S.fk('drivers', { nullOnDelete: true }).nullable(),
      ...S.timestamps(),
    });
    // versioned pricing: exactly one current row per booking; approved pricing is locked and kept as history
    await S.create('booking_pricing', {
      id: S.id(), booking_id: bid(), version: S.integer().def(1), is_current: S.boolean().def(true), freight: S.decimal(14, 2).def(0), loading: S.decimal(14, 2).def(0), unloading: S.decimal(14, 2).def(0),
      handling: S.decimal(14, 2).def(0), insurance: S.decimal(14, 2).def(0), additional: S.decimal(14, 2).def(0), discount: S.decimal(14, 2).def(0), tax_rate: S.decimal(5, 2).def(0), tax: S.decimal(14, 2).def(0),
      total: S.decimal(14, 2).def(0), currency: S.string(3).def('XAF'), payment_terms: S.string(40).nullable(), source: S.string(20).def('manual'), tariff_id: S.bigint().nullable(), quotation_id: S.bigint().nullable(),
      locked: S.boolean().def(false), note: S.string(255).nullable(), created_by: S.fk('users', { nullOnDelete: true }).nullable(), ...S.timestamps(),
    });
    await S.create('booking_documents', {
      id: S.id(), booking_id: bid(), doc_type: S.string(40), original_name: S.string(255), path: S.string(255), mime: S.string(80), size: S.integer(), context: S.string(40).nullable(),
      status: S.string(20).def('Pending'), review_note: S.string(255).nullable(), reviewed_by: S.fk('users', { nullOnDelete: true }).nullable(), reviewed_at: S.timestamp().nullable(),
      uploaded_by: S.fk('users', { nullOnDelete: true }).nullable(), ...S.timestamps(),
    });
    await S.create('booking_status_history', {
      id: S.id(), booking_id: bid(), kind: S.string(20).def('status'), from_status: S.string(40).nullable(), to_status: S.string(40).nullable().index(), action: S.string(60), remarks: S.string(500).nullable(),
      old_values: S.json().nullable(), new_values: S.json().nullable(), performed_by: S.fk('users', { nullOnDelete: true }).nullable(), user_name: S.string(120).nullable(), user_role: S.string(40).nullable(),
      ip_address: S.string(45).nullable(), created_at: S.timestamp().nullable(),
    });
    // review notes, information requests, internal remarks
    await S.create('booking_reviews', {
      id: S.id(), booking_id: bid(), kind: S.string(20), message: S.text(), missing_fields: S.json().nullable(), status: S.string(20).def('Open'), created_by: S.fk('users', { nullOnDelete: true }).nullable(),
      resolved_at: S.timestamp().nullable(), ...S.timestamps(),
    });
    await S.create('booking_approvals', {
      id: S.id(), booking_id: bid(), level: S.integer().def(1), decision: S.string(20), remarks: S.text().nullable(), rejection_reason: S.string(255).nullable(), rejection_category: S.string(40).nullable(),
      decided_by: S.fk('users', { nullOnDelete: true }).nullable(), decided_by_name: S.string(120).nullable(), decided_at: S.timestamp().nullable(), ...S.timestamps(),
    });
    await S.create('booking_modifications', {
      id: S.id(), booking_id: bid(), request_no: S.string(24).unique(), status: S.string(20).def('Pending').index(), reason: S.string(500), old_values: S.json(), new_values: S.json(), price_before: S.decimal(14, 2).def(0), price_after: S.decimal(14, 2).def(0),
      price_note: S.string(255).nullable(), prev_booking_status: S.string(40).nullable(), requested_by: S.fk('users', { nullOnDelete: true }).nullable(), decided_by: S.fk('users', { nullOnDelete: true }).nullable(),
      decision_note: S.string(500).nullable(), decided_at: S.timestamp().nullable(), ...S.timestamps(),
    });
    await S.create('booking_cancellations', {
      id: S.id(), booking_id: bid(), request_no: S.string(24).unique(), status: S.string(20).def('Pending').index(), reason: S.string(60), description: S.string(1000).nullable(), prev_booking_status: S.string(40).nullable(),
      refund_eligible: S.boolean().def(false), charge_pct: S.decimal(5, 2).def(0), charge_amount: S.decimal(14, 2).def(0), paid_amount: S.decimal(14, 2).def(0), refund_amount: S.decimal(14, 2).def(0), refund_status: S.string(20).def('Not Applicable'),
      refund_reference: S.string(80).nullable(), shipment_id: S.fk('shipments', { nullOnDelete: true }).nullable(), requested_by: S.fk('users', { nullOnDelete: true }).nullable(), decided_by: S.fk('users', { nullOnDelete: true }).nullable(),
      decision_note: S.string(500).nullable(), decided_at: S.timestamp().nullable(), ...S.timestamps(),
    });
  },
  async down({ context: qi }) {
    for (const t of ['booking_cancellations', 'booking_modifications', 'booking_approvals', 'booking_reviews', 'booking_status_history', 'booking_documents', 'booking_pricing', 'booking_transport_requirements', 'booking_cargo_details', 'booking_addresses']) await qi.dropTable(t);
  },
};
