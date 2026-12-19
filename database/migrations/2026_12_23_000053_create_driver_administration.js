'use strict';
const schema = require('../schema');

/** Driver Administration: reuses the `drivers` master record; adds applications, employment, licences, documents, availability, safety, suspensions and audit. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    const tail = () => ({ ...S.timestamps(), ...S.softDeletes() });
    const drv = (n = true) => { const c = S.fk('drivers', { nullOnDelete: true }).nullable().index(); return n ? c : S.fk('drivers').index(); };
    const usr = () => S.fk('users', { nullOnDelete: true }).nullable();

    await S.addColumns('drivers', {
      first_name: S.string(80).nullable(), middle_name: S.string(80).nullable(), last_name: S.string(80).nullable(), gender: S.string(20).nullable(),
      nationality: S.string(80).nullable(), country: S.string(80).nullable().index(), photo_path: S.string(255).nullable(),
      application_id: S.bigint().nullable().index(), compliance_required: S.boolean().def(false),
      current_location: S.string(160).nullable(), next_available_on: S.date().nullable(), preferred_vehicle_type: S.string(60).nullable(), qualified_vehicle_types: S.string(255).nullable(), driving_restrictions: S.string(255).nullable(),
      restriction_note: S.string(255).nullable(), shift_name: S.string(40).nullable(),
    });

    await S.create('driver_applications', {
      id: S.id(), application_no: S.string(24).unique(), status: S.string(32).def('Submitted').index(), source: S.string(30).def('Web Portal'),
      first_name: S.string(80), middle_name: S.string(80).nullable(), last_name: S.string(80), dob: S.date().nullable(), gender: S.string(20).nullable(),
      phone: S.string(40).index(), email: S.string(190).nullable().index(), nationality: S.string(80).nullable(), country: S.string(80).nullable(), address: S.string(255).nullable(), photo_path: S.string(255).nullable(),
      experience_years: S.integer().def(0), previous_experience: S.text().nullable(), previous_employer: S.string(160).nullable(), previous_transporter: S.string(160).nullable(),
      preferred_vehicle_type: S.string(60).nullable(), preferred_employment_type: S.string(30).nullable(), preferred_location: S.string(120).nullable(),
      licence_no: S.string(60).index(), licence_type: S.string(30).nullable(), licence_category: S.string(30).nullable(), licence_authority: S.string(120).nullable(), licence_issue: S.date().nullable(), licence_expiry: S.date().nullable(),
      emergency_contact: S.string(160).nullable(), medical_fit: S.boolean().def(false), certificates: S.text().nullable(),
      transporter_id: S.fk('transporters', { nullOnDelete: true }).nullable().index(), submitted_by: S.bigint().nullable(), driver_id: drv(), reviewed_by: usr(), decided_at: S.timestamp().nullable(), decision_reason: S.string(500).nullable(), info_requested: S.string(500).nullable(), ...tail(),
    });
    await S.create('driver_application_reviews', {
      id: S.id(), application_id: S.fk('driver_applications').index(), action: S.string(40), from_status: S.string(32).nullable(), to_status: S.string(32).nullable(), remarks: S.string(500).nullable(), user_id: usr(), user_name: S.string(120).nullable(), ...S.timestamps(),
    });

    await S.create('driver_employment_records', {
      id: S.id(), driver_id: drv(false), employee_id: S.string(30).nullable().index(), transporter_id: S.fk('transporters', { nullOnDelete: true }).nullable().index(), employer_type: S.string(20).def('Transporter'),
      employment_type: S.string(30).def('Full-time'), joining_date: S.date().nullable(), status: S.string(24).def('Active').index(), department: S.string(80).nullable(), designation: S.string(80).nullable(),
      branch_id: S.fk('branches', { nullOnDelete: true }).nullable(), manager: S.string(120).nullable(), salary: S.decimal(14, 2).nullable(), currency: S.string(3).def('XAF'),
      contract_start: S.date().nullable(), contract_end: S.date().nullable(), contract_path: S.string(255).nullable(), is_current: S.boolean().def(true).index(), ended_on: S.date().nullable(), end_reason: S.string(255).nullable(), created_by: usr(), ...S.timestamps(),
    });

    await S.create('driver_licences', {
      id: S.id(), driver_id: drv(false), licence_no: S.string(60).index(), holder_name: S.string(160), licence_type: S.string(30).nullable(), category: S.string(30), country: S.string(80).nullable(), state: S.string(80).nullable(), authority: S.string(160).nullable(),
      issue_date: S.date().nullable(), expiry_date: S.date().index(), front_path: S.string(255).nullable(), back_path: S.string(255).nullable(),
      status: S.string(24).def('Pending').index(), remarks: S.string(500).nullable(), verified_by: usr(), verified_at: S.timestamp().nullable(), verification_source: S.string(60).nullable(), verification_ref: S.string(120).nullable(),
      is_current: S.boolean().def(true).index(), superseded_by: S.bigint().nullable(), created_by: usr(), ...tail(),
    });
    await S.create('driver_licence_verifications', {
      id: S.id(), licence_id: S.fk('driver_licences').index(), driver_id: drv(false), action: S.string(30), from_status: S.string(24).nullable(), to_status: S.string(24).nullable(), source: S.string(60).nullable(), reference: S.string(120).nullable(), remarks: S.string(500).nullable(), user_id: usr(), user_name: S.string(120).nullable(), ...S.timestamps(),
    });

    await S.create('driver_document_records', {
      id: S.id(), doc_no: S.string(24).unique(), driver_id: drv(), application_id: S.fk('driver_applications', { nullOnDelete: true }).nullable().index(), category: S.string(30).index(), doc_type: S.string(80).index(), doc_number: S.string(80).nullable(), authority: S.string(160).nullable(),
      issue_date: S.date().nullable(), expiry_date: S.date().nullable().index(), filename: S.string(255).nullable(), mime: S.string(80).nullable(), size: S.integer().def(0), path: S.string(255).nullable(),
      status: S.string(24).def('Pending Upload').index(), remarks: S.string(500).nullable(), verified_by: usr(), verified_at: S.timestamp().nullable(), version: S.integer().def(1), replaced_doc_id: S.bigint().nullable(), is_current: S.boolean().def(true).index(), uploaded_by: usr(), expiry_notified_at: S.timestamp().nullable(), ...tail(),
    });
    await S.create('driver_document_verifications', {
      id: S.id(), document_id: S.fk('driver_document_records').index(), driver_id: drv(), action: S.string(30), from_status: S.string(24).nullable(), to_status: S.string(24).nullable(), remarks: S.string(500).nullable(), user_id: usr(), user_name: S.string(120).nullable(), ...S.timestamps(),
    });

    await S.create('driver_shifts', {
      id: S.id(), driver_id: drv(false), shift_name: S.string(40), shift_date: S.date().index(), start_time: S.string(5), end_time: S.string(5), rest_hours: S.integer().def(8), note: S.string(255).nullable(), status: S.string(16).def('Scheduled'), created_by: usr(), ...S.timestamps(),
    });
    await S.create('driver_leaves', {
      id: S.id(), driver_id: drv(false), leave_type: S.string(30), start_date: S.date().index(), end_date: S.date(), reason: S.string(255).nullable(), status: S.string(16).def('Approved').index(), decided_by: usr(), created_by: usr(), ...S.timestamps(),
    });
    await S.create('driver_availability_log', {
      id: S.id(), driver_id: drv(false), from_status: S.string(24).nullable(), to_status: S.string(24), reason: S.string(255).nullable(), user_id: usr(), ...S.timestamps(),
    });
    await S.create('driver_assignment_events', {
      id: S.id(), driver_id: drv(false), job_id: S.bigint().nullable().index(), shipment_id: S.bigint().nullable(), vehicle_id: S.bigint().nullable(), event: S.string(30), detail: S.string(500).nullable(), user_id: usr(), ...S.timestamps(),
    });

    await S.create('driver_safety_incidents', {
      id: S.id(), incident_no: S.string(24).unique(), dedupe_key: S.string(120).unique(), driver_id: drv(false), vehicle_id: S.fk('vehicles', { nullOnDelete: true }).nullable(), shipment_id: S.bigint().nullable().index(), job_id: S.bigint().nullable(),
      incident_type: S.string(30).index(), severity: S.string(10).def('Low'), occurred_on: S.date().index(), location: S.string(160).nullable(), description: S.text().nullable(), status: S.string(20).def('Reported').index(),
      investigation: S.text().nullable(), resolution: S.text().nullable(), resolved_at: S.timestamp().nullable(), source: S.string(20).def('Manual'), reported_by: usr(), voided: S.boolean().def(false), ...tail(),
    });
    await S.create('driver_incident_history', {
      id: S.id(), incident_id: S.fk('driver_safety_incidents').index(), action: S.string(30), detail: S.string(500).nullable(), old_values: S.text().nullable(), new_values: S.text().nullable(), user_id: usr(), user_name: S.string(120).nullable(), ...S.timestamps(),
    });
    await S.create('driver_training', {
      id: S.id(), driver_id: drv(false), course: S.string(120), completed_on: S.date().nullable(), valid_until: S.date().nullable(), score: S.integer().nullable(), status: S.string(16).def('Completed'), created_by: usr(), ...S.timestamps(),
    });
    await S.create('driver_improvement_plans', {
      id: S.id(), driver_id: drv(false), title: S.string(160), actions: S.text().nullable(), due_date: S.date().nullable(), status: S.string(16).def('Open'), created_by: usr(), closed_at: S.timestamp().nullable(), ...S.timestamps(),
    });

    await S.create('driver_suspensions', {
      id: S.id(), number: S.string(24).unique(), driver_id: drv(false), action_type: S.string(16).def('Suspension').index(), category: S.string(40), reason: S.string(500), incident_ref: S.string(60).nullable(), incident_id: S.bigint().nullable(),
      start_date: S.date(), end_date: S.date().nullable(), status: S.string(24).def('Active').index(), prior_status: S.string(24).nullable(), suspended_by: usr(), evidence_path: S.string(255).nullable(), evidence_name: S.string(255).nullable(),
      investigation_status: S.string(20).def('Not Started'), investigation_outcome: S.text().nullable(), corrective_action: S.text().nullable(),
      reinstate_requested_by: usr(), reinstate_requested_at: S.timestamp().nullable(), reinstate_reason: S.string(500).nullable(), reinstated_by: usr(), reinstated_at: S.timestamp().nullable(), reinstate_note: S.string(500).nullable(), assignments_reviewed: S.text().nullable(), ...tail(),
    });
    await S.create('driver_disciplinary_records', {
      id: S.id(), suspension_id: S.fk('driver_suspensions', { nullOnDelete: true }).nullable().index(), driver_id: drv(false), entry_type: S.string(30), remarks: S.text().nullable(), user_id: usr(), user_name: S.string(120).nullable(), ...S.timestamps(),
    });
    await S.create('driver_settings', { key: S.string(60).pk(), value: S.text().nullable(), ...S.timestamps() });
    await S.create('driver_audit_logs', {
      id: S.id(), driver_id: drv(), entity: S.string(30).index(), entity_id: S.bigint().nullable(), action: S.string(40).index(), detail: S.string(500).nullable(), old_values: S.text().nullable(), new_values: S.text().nullable(), user_id: usr(), user_name: S.string(120).nullable(), ip_address: S.string(45).nullable(), ...S.timestamps(),
    });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.drop('driver_settings', 'driver_audit_logs', 'driver_disciplinary_records', 'driver_suspensions', 'driver_improvement_plans', 'driver_training', 'driver_incident_history', 'driver_safety_incidents', 'driver_assignment_events', 'driver_availability_log', 'driver_leaves', 'driver_shifts', 'driver_document_verifications', 'driver_document_records', 'driver_licence_verifications', 'driver_licences', 'driver_employment_records', 'driver_application_reviews', 'driver_applications');
    await S.dropColumns('drivers', ['first_name', 'middle_name', 'last_name', 'gender', 'nationality', 'country', 'photo_path', 'application_id', 'compliance_required', 'current_location', 'next_available_on', 'preferred_vehicle_type', 'qualified_vehicle_types', 'driving_restrictions', 'restriction_note', 'shift_name']);
  },
};
