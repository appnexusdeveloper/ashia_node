'use strict';
const schema = require('../schema');

/** Fleet & Vehicles: extends the single `vehicles` master (never a second vehicle table) and the existing fuel_logs / maintenance_orders. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    const usr = () => S.fk('users', { nullOnDelete: true }).nullable();
    await S.addColumns('vehicles', {
      vehicle_name: S.string(120).nullable(), color: S.string(40).nullable(), country: S.string(80).nullable().index(), reg_authority: S.string(120).nullable(),
      engine_capacity: S.string(30).nullable(), gvw: S.decimal(10, 2).nullable(), nvw: S.decimal(10, 2).nullable(), payload_kg: S.decimal(10, 2).nullable(), max_load_kg: S.decimal(10, 2).nullable(),
      axles: S.integer().nullable(), wheels: S.integer().nullable(), transmission: S.string(30).nullable(), reg_date: S.date().nullable(), reg_expiry: S.date().nullable(),
      initial_odometer: S.integer().def(0), current_odometer: S.integer().def(0), photo_path: S.string(255).nullable(), reg_cert_path: S.string(255).nullable(), remarks: S.text().nullable(),
      ownership_type: S.string(30).nullable().index(), owner_name: S.string(160).nullable(), created_by: usr(),
    });
    // registration number unique per country (soft-deleted rows keep the number reserved)
    try { await qi.addIndex('vehicles', ['plate', 'country'], { unique: true, name: 'vehicles_plate_country_unique' }); } catch (e) { /* legacy duplicates: enforced in the service */ }

    await S.create('vehicle_ownership_records', {
      id: S.id(), vehicle_id: S.fk('vehicles').index(), ownership_type: S.string(30), owner_type: S.string(20).def('Company'), owner_name: S.string(160), owner_ref: S.string(60).nullable(),
      transporter_id: S.fk('transporters', { nullOnDelete: true }).nullable().index(), company_name: S.string(160).nullable(), start_date: S.date(), end_date: S.date().nullable(),
      document_path: S.string(255).nullable(), status: S.string(20).def('Active').index(), change_reason: S.string(255).nullable(), created_by: usr(), ...S.timestamps(),
    });
    await S.create('vehicle_assignments', {
      id: S.id(), number: S.string(24).unique(), vehicle_id: S.fk('vehicles').index(), kind: S.string(12).index(), assignment_type: S.string(30).def('Permanent Assignment'),
      transporter_id: S.fk('transporters', { nullOnDelete: true }).nullable().index(), branch_id: S.fk('branches', { nullOnDelete: true }).nullable().index(), driver_id: S.fk('drivers', { nullOnDelete: true }).nullable().index(),
      start_date: S.date(), end_date: S.date().nullable(), status: S.string(16).def('Active').index(), assigned_by: usr(), remarks: S.string(500).nullable(), end_reason: S.string(255).nullable(), ...S.timestamps(),
    });
    await S.create('vehicle_documents', {
      id: S.id(), number: S.string(24).unique(), vehicle_id: S.fk('vehicles').index(), category: S.string(20).index(), doc_type: S.string(60).index(), doc_number: S.string(80).nullable(), authority: S.string(120).nullable(),
      issue_date: S.date().nullable(), expiry_date: S.date().nullable().index(), provider: S.string(120).nullable(), policy_no: S.string(60).nullable(), coverage_amount: S.decimal(14, 2).nullable(), premium_amount: S.decimal(14, 2).nullable(),
      file_path: S.string(255).nullable(), file_name: S.string(200).nullable(), mime: S.string(80).nullable(), status: S.string(20).def('Pending').index(), verified_by: usr(), verified_at: S.timestamp().nullable(),
      reject_reason: S.string(255).nullable(), remarks: S.string(500).nullable(), supersedes_id: S.bigint().nullable(), is_current: S.boolean().def(true).index(), uploaded_by: usr(), ...S.timestamps(),
    });
    await S.create('vehicle_expenses', {
      id: S.id(), number: S.string(24).unique(), vehicle_id: S.fk('vehicles').index(), category: S.string(30).index(), expense_date: S.date().index(), amount: S.decimal(14, 2), currency: S.string(3).def('XAF'),
      reference: S.string(80).nullable(), description: S.string(255).nullable(), trip_ref: S.string(40).nullable(), driver_id: S.bigint().nullable(), source_type: S.string(20).nullable(), source_id: S.bigint().nullable(),
      invoice_id: S.bigint().nullable(), entered_by: usr(), ...S.timestamps(),
    });
    await S.create('vehicle_status_history', {
      id: S.id(), vehicle_id: S.fk('vehicles').index(), from_status: S.string(30).nullable(), to_status: S.string(30), reason: S.string(255).nullable(), user_id: usr(), ...S.timestamps(),
    });
    await S.addColumns('maintenance_orders', {
      category: S.string(40).nullable().index(), maintenance_type: S.string(30).nullable(), provider: S.string(120).nullable(), service_date: S.date().nullable(), odometer: S.integer().nullable(),
      next_service_date: S.date().nullable(), next_service_odometer: S.integer().nullable(), issue: S.text().nullable(), work_performed: S.text().nullable(), parts_replaced: S.text().nullable(),
      labour_cost: S.decimal(14, 2).def(0), parts_cost: S.decimal(14, 2).def(0), invoice_no: S.string(60).nullable().index(), invoice_path: S.string(255).nullable(), remarks: S.text().nullable(),
      critical: S.boolean().def(false), inspection_passed: S.boolean().nullable(), cleared_by: usr(), cleared_at: S.timestamp().nullable(), completed_at: S.timestamp().nullable(), created_by: usr(),
    });
    await S.addColumns('fuel_logs', {
      number: S.string(24).nullable().index(), fuel_type: S.string(24).nullable(), quantity: S.decimal(10, 2).nullable(), unit_price: S.decimal(12, 2).nullable(), payment_method: S.string(24).nullable(),
      trip_ref: S.string(40).nullable(), reference: S.string(60).nullable().index(), receipt_path: S.string(255).nullable(), receipt_hash: S.string(64).nullable().index(), entered_by: usr(),
    });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.dropColumns('fuel_logs', ['number', 'fuel_type', 'quantity', 'unit_price', 'payment_method', 'trip_ref', 'reference', 'receipt_path', 'receipt_hash', 'entered_by']);
    await S.dropColumns('maintenance_orders', ['category', 'maintenance_type', 'provider', 'service_date', 'odometer', 'next_service_date', 'next_service_odometer', 'issue', 'work_performed', 'parts_replaced', 'labour_cost', 'parts_cost', 'invoice_no', 'invoice_path', 'remarks', 'critical', 'inspection_passed', 'cleared_by', 'cleared_at', 'completed_at', 'created_by']);
    await S.drop('vehicle_status_history', 'vehicle_expenses', 'vehicle_documents', 'vehicle_assignments', 'vehicle_ownership_records');
  },
};
