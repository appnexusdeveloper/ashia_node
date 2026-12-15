'use strict';
const schema = require('../schema');

/**
 * Support & Claims. One central set of records for customer / transporter / driver tickets, complaints, claims,
 * refund & compensation requests and escalations. Existing tables are extended (tickets, ticket_messages, complaints, claims),
 * never duplicated; people and shipments are always referenced by id (customers, transporters, drivers, bookings, shipments, invoices).
 */
const DEFAULT_SLA = [
  // name, priority, first response (min), resolution (min), business hours?
  ['Urgent – 24/7', 'Urgent', 15, 240, false],
  ['High', 'High', 60, 480, true],
  ['Medium', 'Medium', 240, 1440, true],
  ['Low', 'Low', 480, 4320, true],
];
const SETTINGS = {
  business_days: '1,2,3,4,5', business_start: '08:00', business_end: '18:00', utc_offset_hours: '1', holidays: '[]',
  warn_at_percent: '80',
  escalation_levels: JSON.stringify([
    { level: 1, name: 'Support Agent', roles: ['support_agent', 'support_lead', 'super_admin'] },
    { level: 2, name: 'Support Supervisor', roles: ['support_lead', 'super_admin'] },
    { level: 3, name: 'Department Manager', roles: ['operations_manager', 'finance_manager', 'super_admin'] },
    { level: 4, name: 'Senior Management', roles: ['super_admin'] },
  ]),
  refund_levels: JSON.stringify([{ up_to: 500000, roles: ['support_lead', 'finance_manager', 'super_admin'] }, { up_to: 5000000, roles: ['finance_manager', 'super_admin'] }, { up_to: null, roles: ['super_admin'] }]),
};

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const T = () => S.timestamps(); const pg = S.sequelize.getDialect() === 'postgres';

    // ── tickets: the one table behind customer / transporter / driver tickets
    for (const [t, c] of [['tickets', 'status'], ['claims', 'status'], ['complaints', 'status'], ['ticket_messages', 'sender']]) {
      if (pg) await S.sequelize.query(`ALTER TABLE ${t} ALTER COLUMN ${c} TYPE VARCHAR(40)`);
    }
    if (pg) await S.sequelize.query('ALTER TABLE tickets ALTER COLUMN number TYPE VARCHAR(30)');
    if (pg) await S.sequelize.query('ALTER TABLE claims ALTER COLUMN number TYPE VARCHAR(30)');
    if (pg) await S.sequelize.query('ALTER TABLE complaints ALTER COLUMN number TYPE VARCHAR(30)');
    await S.addColumns('tickets', {
      party_type: S.string(12).def('customer').index(), transporter_id: S.fk('transporters').nullable(), driver_id: S.fk('drivers').nullable(), vehicle_id: S.fk('vehicles').nullable(),
      booking_id: S.fk('bookings').nullable(), invoice_id: S.fk('invoices').nullable(), dispatch_id: S.fk('dispatches').nullable(), branch_id: S.fk('branches').nullable(),
      category: S.string(60).nullable().index(), subcategory: S.string(80).nullable(), description: S.text().nullable(), department: S.string(40).nullable(),
      contact_person: S.string(120).nullable(), requester_email: S.string(160).nullable(), requester_phone: S.string(40).nullable(), contact_method: S.string(20).nullable(), contract_ref: S.string(60).nullable(),
      incident_at: S.timestamp().nullable(), incident_location: S.string(200).nullable(), is_emergency: S.boolean().def(false),
      sla_policy_id: S.bigint().nullable(), first_response_due_at: S.timestamp().nullable(), due_at: S.timestamp().nullable().index(), resolved_at: S.timestamp().nullable(), closed_at: S.timestamp().nullable(),
      sla_state: S.string(10).def('ok').index(), sla_warned_at: S.timestamp().nullable(), sla_breached_at: S.timestamp().nullable(),
      escalation_level: S.integer().def(1), escalated_at: S.timestamp().nullable(), followup_at: S.timestamp().nullable(), reopened_count: S.integer().def(0),
      resolution_notes: S.text().nullable(), root_cause: S.string(255).nullable(), csat_comment: S.string(500).nullable(), created_by: S.bigint().nullable(), closed_by: S.bigint().nullable(),
      complaint_id: S.bigint().nullable().index(), claim_id: S.bigint().nullable().index(),
    });
    await S.index('tickets', ['party_type', 'customer_id']); await S.index('tickets', ['transporter_id']); await S.index('tickets', ['driver_id']); await S.index('tickets', ['status']); await S.index('tickets', ['assignee_id']);
    await S.addColumns('ticket_messages', { visibility: S.string(10).def('public'), user_id: S.bigint().nullable(), author_name: S.string(120).nullable() });
    await S.addColumns('ticket_messages', { party_type: S.string(12).nullable() });
    if (pg) await S.sequelize.query('ALTER TABLE ticket_messages ALTER COLUMN body TYPE TEXT');

    // ── shared history / audit trail and attachments for every support entity
    await S.create('support_activities', {
      id: S.id(), entity: S.string(14).index(), entity_id: S.bigint().index(), action: S.string(40).index(), from_status: S.string(40).nullable(), to_status: S.string(40).nullable(), detail: S.text().nullable(), meta: S.json().nullable(),
      visibility: S.string(10).def('internal'), actor_type: S.string(10).def('staff'), actor_id: S.bigint().nullable(), actor_name: S.string(120).nullable(), sensitive: S.boolean().def(false), ...T(),
    });
    await S.create('support_attachments', {
      id: S.id(), entity: S.string(14).index(), entity_id: S.bigint().index(), message_id: S.bigint().nullable(), kind: S.string(24).def('document'), filename: S.string(180), path: S.string(255), mime: S.string(80).nullable(), size: S.integer().def(0),
      visibility: S.string(10).def('public'), uploader_type: S.string(10).def('staff'), uploader_id: S.bigint().nullable(), ...T(),
    });
    await S.create('support_settings', { key: S.string(60).pk(), value: S.text(), ...T() });
    await S.create('support_sla_policies', {
      id: S.id(), name: S.string(80), party_type: S.string(12).nullable(), category: S.string(60).nullable(), priority: S.string(10).index(), branch_id: S.bigint().nullable(), first_response_minutes: S.integer(), resolution_minutes: S.integer(),
      business_hours: S.boolean().def(true), auto_escalate: S.boolean().def(true), active: S.boolean().def(true), ...T(),
    });

    // ── complaints / claims: extend
    await S.addColumns('complaints', {
      booking_id: S.fk('bookings').nullable(), ticket_id: S.bigint().nullable().index(), branch_id: S.bigint().nullable(), tracking_number: S.string(60).nullable(), service_type: S.string(60).nullable(), origin: S.string(160).nullable(), destination: S.string(160).nullable(),
      pickup_date: S.date().nullable(), expected_delivery: S.date().nullable(), actual_delivery: S.date().nullable(), description: S.text().nullable(), reported_by: S.string(120).nullable(), priority: S.string(10).def('Medium'), source: S.string(20).nullable(),
      investigation: S.text().nullable(), root_cause: S.string(255).nullable(), proposed_resolution: S.text().nullable(), resolution_notes: S.text().nullable(), info_request: S.text().nullable(), escalation_level: S.integer().def(1),
      resolved_at: S.timestamp().nullable(), closed_at: S.timestamp().nullable(), closed_by: S.bigint().nullable(), created_by: S.bigint().nullable(),
    });
    await S.addColumns('claims', {
      booking_id: S.fk('bookings').nullable(), transporter_id: S.fk('transporters').nullable(), driver_id: S.fk('drivers').nullable(), ticket_id: S.bigint().nullable().index(), complaint_id: S.bigint().nullable().index(), branch_id: S.bigint().nullable(),
      incident_date: S.date().nullable(), incident_location: S.string(200).nullable(), cargo_description: S.text().nullable(), cargo_value: S.decimal(14, 2).nullable(), declared_value: S.decimal(14, 2).nullable(), damaged_qty: S.integer().nullable(), missing_qty: S.integer().nullable(),
      estimated_damage: S.decimal(14, 2).nullable(), approved_amount: S.decimal(14, 2).nullable(), currency: S.string(3).def('XAF'), investigator_id: S.bigint().nullable(), inspection_notes: S.text().nullable(), assessment_notes: S.text().nullable(), root_cause: S.string(255).nullable(),
      info_request: S.text().nullable(), submitted_for_approval_at: S.timestamp().nullable(), submitted_by: S.bigint().nullable(), decision_note: S.text().nullable(), rejection_reason: S.string(500).nullable(), decided_at: S.timestamp().nullable(),
      verified_shipment: S.boolean().def(false), verified_cargo: S.boolean().def(false), allow_duplicate: S.boolean().def(false), settlement_status: S.string(16).def('None'), created_by: S.bigint().nullable(), source: S.string(20).nullable(),
    });

    // ── refund & compensation (approval is never payment: payment_status moves only on confirmed finance payment)
    await S.create('support_refund_requests', {
      id: S.id(), number: S.string(30).unique(), kind: S.string(12).def('Refund'), type: S.string(40).index(), claim_id: S.bigint().nullable().index(), complaint_id: S.bigint().nullable().index(), ticket_id: S.bigint().nullable().index(),
      customer_id: S.fk('customers').index(), invoice_id: S.fk('invoices').nullable(), booking_id: S.fk('bookings').nullable(), shipment_id: S.fk('shipments').nullable(), requested_amount: S.decimal(14, 2), approved_amount: S.decimal(14, 2).nullable(), currency: S.string(3).def('XAF'),
      reason: S.text(), evidence_notes: S.text().nullable(), requested_by: S.bigint().nullable(), reviewed_by: S.bigint().nullable(), verified_by: S.bigint().nullable(), verified_at: S.timestamp().nullable(), verification: S.json().nullable(),
      approval_level: S.integer().def(0), approved_by: S.bigint().nullable(), approved_at: S.timestamp().nullable(), rejection_reason: S.string(500).nullable(), payment_method: S.string(30).nullable(),
      settlement_ref: S.string(80).nullable().index(), payment_transaction_id: S.bigint().nullable(), payment_status: S.string(12).def('Unpaid').index(), paid_at: S.timestamp().nullable(), processed_by: S.bigint().nullable(), processing_at: S.timestamp().nullable(),
      status: S.string(20).def('Draft').index(), ...T(),
    });

    // ── escalations
    await S.create('support_escalations', {
      id: S.id(), number: S.string(30).unique(), ticket_id: S.bigint().nullable().index(), complaint_id: S.bigint().nullable().index(), claim_id: S.bigint().nullable().index(), level: S.integer().def(2), reason: S.string(500),
      from_user_id: S.bigint().nullable(), to_user_id: S.bigint().nullable().index(), department: S.string(40).nullable(), priority: S.string(10).def('High'), due_at: S.timestamp().nullable(), resolution_target_at: S.timestamp().nullable(),
      notes: S.text().nullable(), status: S.string(14).def('Open').index(), root_cause: S.string(255).nullable(), resolution: S.text().nullable(), info_request: S.text().nullable(), auto: S.boolean().def(false),
      sla_breached: S.boolean().def(false), created_by: S.bigint().nullable(), resolved_by: S.bigint().nullable(), resolved_at: S.timestamp().nullable(), closed_by: S.bigint().nullable(), closed_at: S.timestamp().nullable(), ...T(),
    });

    // ── seeds: SLA policies, settings
    const now = new Date();
    for (const [name, priority, fr, rs, bh] of DEFAULT_SLA) {
      await S.sequelize.query('INSERT INTO support_sla_policies (name, priority, first_response_minutes, resolution_minutes, business_hours, auto_escalate, active, created_at, updated_at) VALUES (:n,:p,:f,:r,:b,:a,:a,:t,:t)', { replacements: { n: name, p: priority, f: fr, r: rs, b: bh, a: true, t: now } });
    }
    for (const [k, v] of Object.entries(SETTINGS)) await S.sequelize.query('INSERT INTO support_settings (key, value, created_at, updated_at) VALUES (:k,:v,:t,:t)', { replacements: { k, v, t: now } });
    // legacy claims: the old "assessed" figure was the approved one; keep both in step, and map the old statuses to the new workflow
    await S.sequelize.query("UPDATE claims SET approved_amount = assessed WHERE status = 'Approved' AND approved_amount IS NULL");
    await S.sequelize.query("UPDATE claims SET status = 'Submitted' WHERE status = 'Pending'");
    await S.sequelize.query("UPDATE claims SET status = 'Under Investigation' WHERE status = 'Under Review'");
    await S.sequelize.query("UPDATE tickets SET party_type = 'customer' WHERE party_type IS NULL");
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.drop('support_escalations', 'support_refund_requests', 'support_sla_policies', 'support_settings', 'support_attachments', 'support_activities');
    await S.dropColumns('claims', ['booking_id', 'transporter_id', 'driver_id', 'ticket_id', 'complaint_id', 'branch_id', 'incident_date', 'incident_location', 'cargo_description', 'cargo_value', 'declared_value', 'damaged_qty', 'missing_qty', 'estimated_damage', 'approved_amount', 'currency', 'investigator_id', 'inspection_notes', 'assessment_notes', 'root_cause', 'info_request', 'submitted_for_approval_at', 'submitted_by', 'decision_note', 'rejection_reason', 'decided_at', 'verified_shipment', 'verified_cargo', 'allow_duplicate', 'settlement_status', 'created_by', 'source']);
    await S.dropColumns('complaints', ['booking_id', 'ticket_id', 'branch_id', 'tracking_number', 'service_type', 'origin', 'destination', 'pickup_date', 'expected_delivery', 'actual_delivery', 'description', 'reported_by', 'priority', 'source', 'investigation', 'root_cause', 'proposed_resolution', 'resolution_notes', 'info_request', 'escalation_level', 'resolved_at', 'closed_at', 'closed_by', 'created_by']);
    await S.dropColumns('ticket_messages', ['visibility', 'user_id', 'author_name', 'party_type']);
    await S.dropColumns('tickets', ['party_type', 'transporter_id', 'driver_id', 'vehicle_id', 'booking_id', 'invoice_id', 'dispatch_id', 'branch_id', 'category', 'subcategory', 'description', 'department', 'contact_person', 'requester_email', 'requester_phone', 'contact_method', 'contract_ref', 'incident_at', 'incident_location', 'is_emergency', 'sla_policy_id', 'first_response_due_at', 'due_at', 'resolved_at', 'closed_at', 'sla_state', 'sla_warned_at', 'sla_breached_at', 'escalation_level', 'escalated_at', 'followup_at', 'reopened_count', 'resolution_notes', 'root_cause', 'csat_comment', 'created_by', 'closed_by', 'complaint_id', 'claim_id']);
  },
};
