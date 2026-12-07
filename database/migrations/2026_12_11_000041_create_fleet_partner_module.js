'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    const tail = () => ({ ...S.timestamps(), ...S.softDeletes() });
    await S.addColumns('transporters', {
      transporter_type: S.string(20).def('Company'), company_name: S.string(255).nullable(), contact_person: S.string(160).nullable(),
      email: S.string(190).nullable().index(), phone: S.string(40).nullable().index(), alt_phone: S.string(40).nullable(), website: S.string(190).nullable(),
      address: S.text().nullable(), state: S.string(80).nullable(), city: S.string(80).nullable().index(), postal_code: S.string(20).nullable(),
      onboarding_status: S.string(20).def('Approved').index(), reg_step: S.integer().def(1), kyc_status: S.string(30).def('Not Submitted').index(),
      status_reason: S.string(255).nullable(), registered_on: S.date().nullable(),
    });
    await S.create('transporter_profiles', {
      id: S.id(), transporter_id: S.fk('transporters').unique(), business_reg_no: S.string(80).nullable().index(), business_type: S.string(60).nullable(),
      gst_no: S.string(40).nullable(), pan_no: S.string(40).nullable(), tax_id: S.string(60).nullable(),
      service_areas: S.text().nullable(), transport_categories: S.text().nullable(), vehicle_types: S.text().nullable(), fleet_size: S.integer().def(0),
      operating_locations: S.text().nullable(), years_experience: S.integer().def(0), capacity: S.string(60).nullable(),
      bank_holder: S.string(160).nullable(), bank_name: S.string(120).nullable(), bank_account: S.string(60).nullable(), bank_code: S.string(30).nullable(), bank_branch: S.string(120).nullable(),
      ...S.timestamps(),
    });
    await S.addColumns('vehicles', {
      category: S.string(60).nullable(), manufacturer: S.string(80).nullable(), model: S.string(80).nullable(), year: S.integer().nullable(), fuel_type: S.string(30).nullable(),
      dimensions: S.string(80).nullable(), engine_no: S.string(60).nullable(), chassis_no: S.string(60).nullable(), insurance_no: S.string(60).nullable(), insurance_expiry: S.date().nullable(),
      fitness_cert: S.string(80).nullable(), fitness_expiry: S.date().nullable(), permit_details: S.string(255).nullable(), pollution_cert: S.string(80).nullable(), pollution_expiry: S.date().nullable(),
      verification_status: S.string(20).def('Verified').index(), code: S.string(20).nullable().index(),
    });
    await S.addColumns('drivers', {
      email: S.string(190).nullable(), dob: S.date().nullable(), address: S.string(255).nullable(), licence_type: S.string(30).nullable(), licence_expiry: S.date().nullable(),
      experience: S.integer().def(0), emergency_contact: S.string(160).nullable(), vehicle_id: S.fk('vehicles').nullable().index(), verification_status: S.string(20).def('Verified').index(),
      transporter_id: S.fk('transporters').nullable().index(),
    });
    await S.create('partner_documents', {
      id: S.id(), owner_type: S.string(20).index(), owner_id: S.bigint().index(), doc_type: S.string(80), filename: S.string(255), mime: S.string(80), size: S.integer().def(0), path: S.string(255),
      status: S.string(30).def('Pending Verification').index(), expires_on: S.date().nullable(), reject_reason: S.string(255).nullable(), verified_by: S.fk('users').nullable(), verified_at: S.timestamp().nullable(), ...tail(),
    });
    await S.create('kyc_events', {
      id: S.id(), transporter_id: S.fk('transporters').index(), action: S.string(40), from_status: S.string(30).nullable(), to_status: S.string(30).nullable(), reason: S.string(255).nullable(), user_id: S.fk('users').nullable(), ...S.timestamps(),
    });
    await S.create('driver_vehicle_assignments', {
      id: S.id(), driver_id: S.fk('drivers').index(), vehicle_id: S.fk('vehicles').index(), assigned_at: S.timestamp().nullable(), released_at: S.timestamp().nullable(), assigned_by: S.fk('users').nullable(), ...S.timestamps(),
    });
    await S.create('transporter_contracts', {
      id: S.id(), number: S.string(24).unique(), transporter_id: S.fk('transporters').index(), start_date: S.date(), end_date: S.date(), contract_type: S.string(40).def('Standard'),
      service_categories: S.string(255).nullable(), operational_terms: S.text().nullable(), payment_terms: S.string(120).nullable(),
      commission_type: S.string(12).def('Percentage'), commission_pct: S.decimal(5, 2).def(0), fixed_amount: S.decimal(14, 2).def(0),
      status: S.string(20).def('Draft').index(), parent_id: S.bigint().nullable(), end_reason: S.string(255).nullable(), ...tail(),
    });
    await S.create('commission_configs', {
      id: S.id(), transporter_id: S.fk('transporters').index(), contract_id: S.bigint().nullable(), commission_type: S.string(12), commission_pct: S.decimal(5, 2).def(0), fixed_amount: S.decimal(14, 2).def(0),
      effective_from: S.date(), created_by: S.fk('users').nullable(), ...S.timestamps(),
    });
    await S.create('commission_transactions', {
      id: S.id(), number: S.string(24).unique(), transporter_id: S.fk('transporters').index(), contract_id: S.bigint().nullable(), shipment_id: S.fk('shipments').nullable().unique(),
      base_amount: S.decimal(14, 2).def(0), commission_amount: S.decimal(14, 2).def(0), basis: S.string(60).nullable(), status: S.string(12).def('Pending').index(), paid_on: S.date().nullable(), ...S.timestamps(),
    });
    await S.create('transporter_ratings', {
      id: S.id(), transporter_id: S.fk('transporters').index(), shipment_id: S.fk('shipments').nullable(), rating: S.integer(), review: S.string(500).nullable(), rated_by: S.fk('users').nullable(), ...S.timestamps(),
    });
    await S.create('fleet_audit_logs', {
      id: S.id(), user_id: S.fk('users').nullable(), entity: S.string(30).index(), entity_id: S.bigint().nullable().index(), action: S.string(40), detail: S.string(500).nullable(), ...S.timestamps(),
    });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.drop('fleet_audit_logs', 'transporter_ratings', 'commission_transactions', 'commission_configs', 'transporter_contracts', 'driver_vehicle_assignments', 'kyc_events', 'partner_documents', 'transporter_profiles');
  },
};
