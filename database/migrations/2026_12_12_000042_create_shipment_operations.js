'use strict';
const schema = require('../schema');

/** Shipment operations: lifecycle columns on `shipments` + child tables (items, addresses, assignments, documents, history, tracking, attempts, cancellations, failures, returns, audit, POD). */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const q = (sql) => S.sequelize.query(sql);
    await S.addColumns('shipments', {
      shipment_date: S.date().nullable().index(), shipment_type: S.string(30).nullable(), category: S.string(40).nullable(), priority: S.string(20).def('Normal'),
      shipper_name: S.string(160).nullable(), consignee_name: S.string(160).nullable(), cargo_description: S.string(255).nullable(),
      transporter_id: S.fk('transporters', { nullOnDelete: true }).nullable().index(), vehicle_id: S.fk('vehicles', { nullOnDelete: true }).nullable().index(), driver_id: S.fk('drivers', { nullOnDelete: true }).nullable().index(),
      transport_mode: S.string(30).nullable(), route: S.string(160).nullable(), est_transit_hours: S.integer().nullable(),
      expected_pickup_date: S.date().nullable(), expected_delivery_date: S.date().nullable().index(),
      current_location: S.string(160).nullable(), last_tracked_at: S.timestamp().nullable(), picked_up_at: S.timestamp().nullable(), pickup_confirmed_by: S.string(160).nullable(),
      hold_from_status: S.string(20).nullable(), created_by: S.fk('users', { nullOnDelete: true }).nullable(),
    });
    // Existing rows get a shipment date from their creation time so date filters work for them too.
    const rows = await S.sequelize.query('SELECT id, created_at FROM shipments WHERE shipment_date IS NULL', { type: 'SELECT' });
    for (const r of rows) {
      const d = r.created_at ? new Date(r.created_at) : new Date();
      await S.sequelize.query('UPDATE shipments SET shipment_date = :d WHERE id = :id', { replacements: { d: (isNaN(d) ? new Date() : d).toISOString().slice(0, 10), id: r.id } });
    }

    const sid = () => S.fk('shipments').index();
    await S.create('shipment_items', {
      id: S.id(), shipment_id: sid(), description: S.string(255), category: S.string(60).nullable(), packages: S.integer().def(1), weight: S.decimal(12, 2).def(0), weight_unit: S.string(10).def('kg'),
      length: S.decimal(10, 2).nullable(), width: S.decimal(10, 2).nullable(), height: S.decimal(10, 2).nullable(), dim_unit: S.string(10).def('cm'), volume: S.decimal(12, 3).nullable(), packaging: S.string(60).nullable(),
      declared_value: S.decimal(14, 2).def(0), handling: S.string(255).nullable(), fragile: S.boolean().def(false), hazardous: S.boolean().def(false), temperature: S.string(60).nullable(), ...S.timestamps(),
    });
    await S.create('shipment_addresses', {
      id: S.id(), shipment_id: sid(), type: S.string(12), party_type: S.string(30).nullable(), name: S.string(160), company: S.string(160).nullable(), phone: S.string(40).nullable(), email: S.string(190).nullable(),
      country: S.string(60).nullable(), state: S.string(80).nullable(), city: S.string(80).nullable(), address: S.string(255).nullable(), postal_code: S.string(20).nullable(), ...S.timestamps(),
    });
    await S.index('shipment_addresses', ['shipment_id', 'type'], { unique: true });
    await S.create('shipment_assignments', { id: S.id(), shipment_id: sid(), kind: S.string(12), ref_id: S.bigint(), label: S.string(160), active: S.boolean().def(true), assigned_by: S.fk('users', { nullOnDelete: true }).nullable(), released_at: S.timestamp().nullable(), ...S.timestamps() });
    await S.create('shipment_documents', { id: S.id(), shipment_id: sid(), doc_type: S.string(40), original_name: S.string(255), path: S.string(255), mime: S.string(80), size: S.integer(), context: S.string(40).nullable(), uploaded_by: S.fk('users', { nullOnDelete: true }).nullable(), ...S.timestamps() });
    await S.create('shipment_status_history', { id: S.id(), shipment_id: sid(), from_status: S.string(20).nullable(), to_status: S.string(20).index(), status_at: S.timestamp(), location: S.string(160).nullable(), remarks: S.string(500).nullable(), updated_by: S.fk('users', { nullOnDelete: true }).nullable(), evidence_doc_id: S.fk('shipment_documents', { nullOnDelete: true }).nullable(), created_at: S.timestamp().nullable() });
    await S.create('shipment_tracking_events', { id: S.id(), shipment_id: sid(), event_type: S.string(40), location: S.string(160).nullable(), latitude: S.decimal(10, 6).nullable(), longitude: S.decimal(10, 6).nullable(), description: S.string(500).nullable(), source: S.string(12).def('Manual'), occurred_at: S.timestamp(), recorded_by: S.fk('users', { nullOnDelete: true }).nullable(), created_at: S.timestamp().nullable() });
    await S.create('shipment_delivery_attempts', { id: S.id(), shipment_id: sid(), attempt_no: S.integer(), attempted_at: S.timestamp(), outcome: S.string(20).def('Failed'), reason: S.string(60), notes: S.string(500).nullable(), reschedule_date: S.date().nullable(), recorded_by: S.fk('users', { nullOnDelete: true }).nullable(), created_at: S.timestamp().nullable() });
    await S.create('shipment_cancellations', {
      id: S.id(), shipment_id: sid(), reason: S.string(60), notes: S.string(500).nullable(), status: S.string(12).def('Pending').index(), requested_by: S.fk('users', { nullOnDelete: true }).nullable(), decided_by: S.fk('users', { nullOnDelete: true }).nullable(), decided_at: S.timestamp().nullable(),
      invoice_id: S.fk('invoices', { nullOnDelete: true }).nullable(), refund_status: S.string(30).def('Not Applicable'), refund_amount: S.decimal(12, 2).def(0), ...S.timestamps(),
    });
    await S.create('shipment_failures', { id: S.id(), shipment_id: sid(), failure_type: S.string(60), notes: S.string(500).nullable(), reported_by: S.fk('users', { nullOnDelete: true }).nullable(), resolution_status: S.string(24).def('Open').index(), resolved_at: S.timestamp().nullable(), ...S.timestamps() });
    await S.create('shipment_returns', { id: S.id(), shipment_id: sid(), failure_id: S.fk('shipment_failures', { nullOnDelete: true }).nullable(), reason: S.string(255), return_address: S.string(255).nullable(), status: S.string(20).def('Initiated'), initiated_by: S.fk('users', { nullOnDelete: true }).nullable(), completed_at: S.timestamp().nullable(), ...S.timestamps() });
    await S.create('shipment_audit_logs', {
      id: S.id(), shipment_id: sid(), activity_type: S.string(40).index(), previous_status: S.string(20).nullable(), new_status: S.string(20).nullable(), description: S.string(500), old_values: S.text().nullable(), new_values: S.text().nullable(),
      performed_by: S.fk('users', { nullOnDelete: true }).nullable().index(), user_name: S.string(120).nullable(), user_role: S.string(40).nullable(), location: S.string(160).nullable(), ip_address: S.string(60).nullable(), document_id: S.fk('shipment_documents', { nullOnDelete: true }).nullable(), created_at: S.timestamp().index(),
    });
    await S.create('shipment_proof_of_deliveries', { id: S.id(), shipment_id: S.fk('shipments').unique(), receiver_name: S.string(160), receiver_phone: S.string(40).nullable(), receiver_id_no: S.string(60).nullable(), delivered_at: S.timestamp(), document_id: S.fk('shipment_documents', { nullOnDelete: true }).nullable(), notes: S.string(500).nullable(), recorded_by: S.fk('users', { nullOnDelete: true }).nullable(), ...S.timestamps() });

    // The audit trail is append-only: the database itself refuses UPDATE and DELETE.
    if (S.sequelize.getDialect() === 'postgres') {
      await q("CREATE OR REPLACE FUNCTION shipment_audit_immutable() RETURNS trigger AS $fn$ BEGIN RAISE EXCEPTION 'shipment_audit_logs is append-only'; END; $fn$ LANGUAGE plpgsql");
      await q('DROP TRIGGER IF EXISTS shipment_audit_ro ON shipment_audit_logs');
      await q('CREATE TRIGGER shipment_audit_ro BEFORE UPDATE OR DELETE ON shipment_audit_logs FOR EACH ROW EXECUTE FUNCTION shipment_audit_immutable()');
    } else {
      await q("CREATE TRIGGER IF NOT EXISTS shipment_audit_no_update BEFORE UPDATE ON shipment_audit_logs BEGIN SELECT RAISE(ABORT, 'shipment_audit_logs is append-only'); END");
      await q("CREATE TRIGGER IF NOT EXISTS shipment_audit_no_delete BEFORE DELETE ON shipment_audit_logs BEGIN SELECT RAISE(ABORT, 'shipment_audit_logs is append-only'); END");
    }
  },
  async down({ context: qi }) {
    const S = schema(qi);
    if (S.sequelize.getDialect() === 'postgres') await S.sequelize.query('DROP TRIGGER IF EXISTS shipment_audit_ro ON shipment_audit_logs');
    else { await S.sequelize.query('DROP TRIGGER IF EXISTS shipment_audit_no_update'); await S.sequelize.query('DROP TRIGGER IF EXISTS shipment_audit_no_delete'); }
    await S.drop('shipment_proof_of_deliveries', 'shipment_audit_logs', 'shipment_returns', 'shipment_failures', 'shipment_cancellations', 'shipment_delivery_attempts', 'shipment_tracking_events', 'shipment_status_history', 'shipment_documents', 'shipment_assignments', 'shipment_addresses', 'shipment_items');
    await S.dropColumns('shipments', ['shipment_date', 'shipment_type', 'category', 'priority', 'shipper_name', 'consignee_name', 'cargo_description', 'transporter_id', 'vehicle_id', 'driver_id', 'transport_mode', 'route', 'est_transit_hours', 'expected_pickup_date', 'expected_delivery_date', 'current_location', 'last_tracked_at', 'picked_up_at', 'pickup_confirmed_by', 'hold_from_status', 'created_by']);
  },
};
