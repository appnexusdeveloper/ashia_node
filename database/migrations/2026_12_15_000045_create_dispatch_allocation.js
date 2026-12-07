'use strict';
const schema = require('../schema');

/** Dispatch & Allocation: jobs (a request is a job in Pending), assignment history, schedules, approvals, reassignments, cancellations, status history and audit. Reuses bookings/shipments/transporters/vehicles/drivers. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const u = () => S.fk('users', { nullOnDelete: true }).nullable();
    await S.create('dispatch_jobs', {
      id: S.id(), number: S.string(24).unique(), dispatch_reference: S.string(30).nullable().unique(),
      booking_id: S.fk('bookings').nullable().index(), shipment_id: S.fk('shipments').index(), customer_id: S.bigint().nullable().index(), warehouse_id: S.bigint().nullable(),
      status: S.string(24).def('Pending').index(), prev_status: S.string(24).nullable(), priority: S.string(12).def('Normal').index(),
      required_vehicle_type: S.string(60).nullable(), cargo_weight_kg: S.decimal(12, 2).nullable(), cargo_dimensions: S.string(80).nullable(), cargo_category: S.string(60).nullable(),
      transport_mode: S.string(12).def('Road'), pickup_location: S.string(255).nullable(), destination: S.string(255).nullable(), route: S.string(255).nullable(),
      pickup_date: S.date().nullable().index(), expected_delivery_date: S.date().nullable(),
      transporter_id: S.bigint().nullable().index(), vehicle_id: S.bigint().nullable().index(), driver_id: S.bigint().nullable().index(),
      plan_start_at: S.timestamp().nullable().index(), plan_end_at: S.timestamp().nullable(),
      remarks: S.text().nullable(), hold_reason: S.string(255).nullable(), reject_reason: S.string(255).nullable(),
      requested_at: S.timestamp().nullable(), released_at: S.timestamp().nullable(), released_by: u(), actual_departure_at: S.timestamp().nullable(), departed_by: S.string(160).nullable(), completed_at: S.timestamp().nullable(),
      created_by: u(), ...S.timestamps(),
    });
    // one live job per shipment (partial unique index works on PostgreSQL and SQLite)
    await qi.sequelize.query("CREATE UNIQUE INDEX IF NOT EXISTS dispatch_jobs_one_active_per_shipment ON dispatch_jobs (shipment_id) WHERE status NOT IN ('Cancelled','Completed')");
    await S.create('dispatch_assignments', {
      id: S.id(), job_id: S.fk('dispatch_jobs').index(), kind: S.string(12).index(), ref_id: S.bigint().index(), label: S.string(160).nullable(),
      start_at: S.timestamp().nullable(), end_at: S.timestamp().nullable(), remarks: S.string(500).nullable(), active: S.boolean().def(true).index(),
      assigned_by: u(), released_at: S.timestamp().nullable(), release_reason: S.string(255).nullable(), ...S.timestamps(),
    });
    await S.create('dispatch_schedules', {
      id: S.id(), job_id: S.fk('dispatch_jobs').index(), pickup_at: S.timestamp().nullable(), loading_start_at: S.timestamp().nullable(), loading_end_at: S.timestamp().nullable(),
      planned_dispatch_at: S.timestamp(), expected_arrival_at: S.timestamp(), delivery_deadline: S.timestamp().nullable(), route: S.string(255).nullable(), remarks: S.string(500).nullable(),
      active: S.boolean().def(true).index(), change_reason: S.string(255).nullable(), created_by: u(), ...S.timestamps(),
    });
    await S.create('dispatch_approvals', {
      id: S.id(), job_id: S.fk('dispatch_jobs').index(), decision: S.string(20).index(), remarks: S.string(500).nullable(), reason: S.string(120).nullable(), description: S.text().nullable(),
      checklist: S.text().nullable(), document_path: S.string(255).nullable(), decided_by: u(), decided_by_name: S.string(120).nullable(), ...S.timestamps(),
    });
    await S.create('dispatch_reassignments', {
      id: S.id(), job_id: S.fk('dispatch_jobs').index(), type: S.string(20), reason: S.string(40), details: S.text().nullable(), old_ref: S.string(160).nullable(), new_value: S.text().nullable(), new_label: S.string(160).nullable(),
      status: S.string(12).def('Pending').index(), requires_approval: S.boolean().def(false), requested_by: u(), decided_by: u(), decision_note: S.string(500).nullable(), decided_at: S.timestamp().nullable(), ...S.timestamps(),
    });
    await S.create('dispatch_cancellations', {
      id: S.id(), job_id: S.fk('dispatch_jobs').index(), cancellation_type: S.string(30), reason: S.string(40), description: S.text().nullable(), departed: S.boolean().def(false),
      status: S.string(24).def('Pending').index(), requested_by: u(), decided_by: u(), decision_note: S.string(500).nullable(), decided_at: S.timestamp().nullable(),
      recovery_action: S.string(160).nullable(), recovery_location: S.string(160).nullable(), document_path: S.string(255).nullable(), ...S.timestamps(),
    });
    await S.create('dispatch_status_history', { id: S.id(), job_id: S.fk('dispatch_jobs').index(), from_status: S.string(24).nullable(), to_status: S.string(24), note: S.string(500).nullable(), user_id: u(), ...S.timestamps() });
    await S.create('dispatch_audit_logs', {
      id: S.id(), job_id: S.bigint().nullable().index(), action: S.string(60).index(), detail: S.string(500).nullable(), old_values: S.text().nullable(), new_values: S.text().nullable(),
      user_id: u(), user_name: S.string(120).nullable(), user_role: S.string(40).nullable(), ip_address: S.string(60).nullable(), ...S.timestamps(),
    });
  },
  async down({ context: qi }) {
    await qi.sequelize.query('DROP INDEX IF EXISTS dispatch_jobs_one_active_per_shipment');
    await schema(qi).drop('dispatch_audit_logs', 'dispatch_status_history', 'dispatch_cancellations', 'dispatch_reassignments', 'dispatch_approvals', 'dispatch_schedules', 'dispatch_assignments', 'dispatch_jobs');
  },
};
