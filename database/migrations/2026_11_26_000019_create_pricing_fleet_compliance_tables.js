'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    const tail = () => ({ ...S.timestamps(), ...S.softDeletes() });
    await S.addColumns('branches', { deleted_at: S.timestamp().nullable() });

    // ── pricing
    await S.create('tariffs', {
      id: S.id(), route: S.string(120), distance_km: S.uint().def(0), vehicle_class: S.string(20), base_rate: S.decimal(14, 2), per_km: S.decimal(10, 2).def(0),
      valid_from: S.date(), status: S.string(20).def('Draft').index(), ...tail(),
    });
    await S.create('quotations', {
      id: S.id(), number: S.string(20).unique(), customer_id: S.fk('customers').index(), service: S.string(30), route: S.string(120),
      amount: S.decimal(14, 2), margin: S.decimal(5, 1).def(0), valid_until: S.date(), status: S.string(20).def('Pending').index(), decided_by: S.fk('users').nullable(), ...tail(),
    });
    await S.create('contract_rates', {
      id: S.id(), number: S.string(20).unique(), customer_id: S.fk('customers').index(), discount_pct: S.decimal(4, 1).def(0), volume_commit: S.string(60).nullable(),
      valid_until: S.date(), approved_by: S.fk('users').nullable(), status: S.string(20).def('Pending').index(), ...tail(),
    });

    // ── fleet
    await S.create('vehicle_insurance', {
      id: S.id(), vehicle_id: S.fk('vehicles').index(), policy_no: S.string(40).unique(), insurer: S.string(80), cover: S.string(40), premium: S.decimal(14, 2),
      expires_on: S.date(), ...tail(),
    });
    await S.create('maintenance_orders', {
      id: S.id(), number: S.string(20).unique(), vehicle_id: S.fk('vehicles').index(), service: S.string(120), workshop: S.string(120).nullable(), cost: S.decimal(14, 2).def(0),
      due_on: S.date(), status: S.string(20).def('Scheduled').index(), ...tail(),
    });
    await S.create('fuel_logs', {
      id: S.id(), logged_on: S.date(), vehicle_id: S.fk('vehicles').index(), driver_id: S.fk('drivers').nullable(), litres: S.decimal(8, 1), cost: S.decimal(14, 2),
      station: S.string(80).nullable(), odometer_km: S.uint().nullable(), ...tail(),
    });

    // ── compliance & credit
    await S.create('customer_documents', {
      id: S.id(), doc_type: S.string(60), customer_id: S.fk('customers').index(), uploaded_on: S.date(), expires_on: S.date().nullable(), verified_by: S.fk('users').nullable(), ...tail(),
    });
    await S.create('driver_documents', {
      id: S.id(), doc_type: S.string(60), driver_id: S.fk('drivers').index(), issued_on: S.date().nullable(), expires_on: S.date().nullable(), ...tail(),
    });
    await S.create('credit_accounts', {
      id: S.id(), customer_id: S.fk('customers').unique(), credit_limit: S.decimal(14, 2), payment_terms: S.string(20).def('Net 30'), last_review: S.date().nullable(),
      status: S.string(20).def('Active').index(), ...tail(),
    });

    // ── targets (one per branch per month; achieved figures are computed from invoices / shipments)
    await S.create('branch_targets', {
      id: S.id(), branch_id: S.fk('branches').index(), period: S.string(7).index(), revenue_target: S.decimal(14, 2), shipments_target: S.uint().def(0), ...tail(),
    });
    await S.index('branch_targets', ['branch_id', 'period'], { unique: true, name: 'uniq_branch_target_period' });
  },
  async down({ context: qi }) {
    for (const t of ['branch_targets', 'credit_accounts', 'driver_documents', 'customer_documents', 'fuel_logs', 'maintenance_orders', 'vehicle_insurance', 'contract_rates', 'quotations', 'tariffs']) await qi.dropTable(t);
    await schema(qi).dropColumns('branches', ['deleted_at']);
  },
};
