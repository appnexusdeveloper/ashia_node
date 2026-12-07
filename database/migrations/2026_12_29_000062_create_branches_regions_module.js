'use strict';
const schema = require('../schema');

/**
 * Branches & Regions: one Branch Master (branches) extended in place, plus jurisdictions, regions, states, zones,
 * departments, employee assignments, targets (extends branch_targets), history/audit and notifications.
 * Financial / operational tables get branch_id so every transaction is attributed to exactly one branch.
 */
const CURRENCY = { Cameroon: ['XAF', 'Africa/Douala', 'VAT', 19.25, 'CM'], Gabon: ['XAF', 'Africa/Libreville', 'VAT', 18, 'GA'], 'Central African Republic': ['XAF', 'Africa/Bangui', 'VAT', 19, 'CF'], Chad: ['XAF', 'Africa/Ndjamena', 'VAT', 18, 'TD'], Congo: ['XAF', 'Africa/Brazzaville', 'VAT', 18, 'CG'] };

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const q = S.sequelize;
    const T = () => S.timestamps();

    await S.create('regional_countries', { id: S.id(), name: S.string(80).unique(), iso2: S.string(3).nullable(), currency: S.string(8).def('XAF'), timezone: S.string(60).def('Africa/Douala'), tax_name: S.string(30).def('VAT'), tax_rate: S.decimal(6, 2).def(0), status: S.string(20).def('Active'), ...T() });
    await S.create('regions', { id: S.id(), ref: S.string(20).unique(), name: S.string(120), code: S.string(20).unique(), country: S.string(80).index(), manager_user_id: S.bigint().nullable().index(), description: S.text().nullable(), status: S.string(20).def('Active'), ...T(), ...S.softDeletes() });
    await S.create('region_states', { id: S.id(), name: S.string(120), code: S.string(20), region_id: S.fk('regions'), country: S.string(80), manager_user_id: S.bigint().nullable(), status: S.string(20).def('Active'), ...T() });
    await S.create('operational_zones', { id: S.id(), name: S.string(120), code: S.string(20), region_id: S.fk('regions'), state_id: S.bigint().nullable(), state: S.string(120).nullable(), city: S.string(80).nullable(), postal_coverage: S.string(255).nullable(), manager_user_id: S.bigint().nullable(), status: S.string(20).def('Active'), ...T() });
    await S.index('region_states', ['region_id', 'code'], { unique: true });
    await S.index('operational_zones', ['region_id', 'code'], { unique: true });

    await S.addColumns('branches', {
      ref: S.string(20).nullable().unique(), type: S.string(30).nullable(), parent_id: S.bigint().nullable(), description: S.text().nullable(), established_on: S.date().nullable(),
      region_id: S.fk('regions', { nullOnDelete: true }), zone_id: S.bigint().nullable(), state: S.string(120).nullable(), district: S.string(120).nullable(), postal_code: S.string(20).nullable(),
      timezone: S.string(60).nullable(), currency: S.string(8).nullable(), tax_jurisdiction: S.string(80).nullable(),
      address1: S.string(255).nullable(), address2: S.string(255).nullable(), landmark: S.string(255).nullable(), lat: S.decimal(10, 6).nullable(), lng: S.decimal(10, 6).nullable(),
      email: S.string(190).nullable(), phone: S.string(40).nullable(), alt_phone: S.string(40).nullable(), emergency_contact: S.string(80).nullable(), website: S.string(190).nullable(),
      manager_user_id: S.bigint().nullable().index(), regional_manager_user_id: S.bigint().nullable(), ops_manager_user_id: S.bigint().nullable(), admin_contact: S.string(120).nullable(),
      services: S.json().nullable(), operating_days: S.json().nullable(), holidays: S.json().nullable(), languages: S.json().nullable(), permissions: S.json().nullable(),
      opens_at: S.string(5).nullable(), closes_at: S.string(5).nullable(), capacity: S.integer().nullable(), max_daily_bookings: S.integer().nullable(), max_daily_shipments: S.integer().nullable(),
      rejection_reason: S.text().nullable(), submitted_at: S.timestamp().nullable(), approved_by: S.bigint().nullable(), approved_at: S.timestamp().nullable(), created_by: S.bigint().nullable(),
    });
    await S.index('branches', 'region_id'); await S.index('branches', 'status');

    await S.create('branch_region_history', { id: S.id(), branch_id: S.fk('branches'), from_region_id: S.bigint().nullable(), to_region_id: S.bigint().nullable(), changed_by: S.bigint().nullable(), reason: S.string(255).nullable(), ...T() });
    await S.create('branch_departments', { id: S.id(), branch_id: S.fk('branches'), name: S.string(120), head_user_id: S.bigint().nullable(), description: S.text().nullable(), status: S.string(20).def('Active'), ...T() });
    await S.index('branch_departments', ['branch_id', 'name'], { unique: true });
    await S.create('branch_employee_assignments', {
      id: S.id(), ref: S.string(20).nullable(), branch_id: S.fk('branches'), department_id: S.bigint().nullable().index(), user_id: S.bigint().nullable().index(), employee_id: S.bigint().nullable().index(),
      designation: S.string(80).nullable(), role: S.string(60).nullable(), reporting_manager_user_id: S.bigint().nullable(), employment_type: S.string(30).def('Full-time'),
      joined_on: S.date().nullable(), start_date: S.date(), end_date: S.date().nullable(), status: S.string(20).def('Active'), is_primary: S.boolean().def(true), end_reason: S.string(255).nullable(), created_by: S.bigint().nullable(), ...T(),
    });
    await S.create('branch_status_history', { id: S.id(), branch_id: S.fk('branches'), from_status: S.string(30).nullable(), to_status: S.string(30), reason: S.text().nullable(), changed_by: S.bigint().nullable(), ...T() });
    await S.create('branch_audit_logs', { id: S.id(), branch_id: S.bigint().nullable().index(), region_id: S.bigint().nullable(), user_id: S.bigint().nullable(), action: S.string(60), entity: S.string(40).nullable(), entity_id: S.bigint().nullable(), detail: S.json().nullable(), ...T() });
    await S.create('branch_documents', { id: S.id(), branch_id: S.fk('branches'), name: S.string(190), path: S.string(255), mime: S.string(100).nullable(), size: S.integer().nullable(), uploaded_by: S.bigint().nullable(), ...T() });
    await S.create('branch_notifications', { id: S.id(), type: S.string(40), severity: S.string(10).def('info'), title: S.string(190), body: S.string(500).nullable(), branch_id: S.bigint().nullable().index(), user_id: S.bigint().nullable(), read_at: S.timestamp().nullable(), ...T() });

    // Targets: extend the existing branch_targets (period 'YYYY-MM' + revenue/shipments targets stay valid for the metrics code).
    await S.addColumns('branch_targets', {
      ref: S.string(20).nullable(), region_id: S.bigint().nullable(), name: S.string(190).nullable(), category: S.string(40).nullable(), period_type: S.string(20).nullable(),
      start_date: S.date().nullable(), end_date: S.date().nullable(), target_value: S.decimal(16, 2).nullable(), unit: S.string(20).nullable(), department_id: S.bigint().nullable(),
      manager_user_id: S.bigint().nullable(), approval_status: S.string(20).def('Approved'), revision: S.integer().def(1), approved_by: S.bigint().nullable(), approved_at: S.timestamp().nullable(),
      allow_duplicate: S.boolean().def(false), created_by: S.bigint().nullable(), alerted: S.boolean().def(false),
    });
    await S.create('branch_target_history', { id: S.id(), target_id: S.fk('branch_targets'), revision: S.integer(), snapshot: S.json(), reason: S.string(255).nullable(), changed_by: S.bigint().nullable(), ...T() });

    // Branch attribution on every module.
    for (const t of ['invoices', 'payments', 'expenses', 'customers', 'transporters', 'warehouses', 'trade_orders']) await S.addColumns(t, { branch_id: S.fk('branches', { nullOnDelete: true }) });
    for (const t of ['invoices', 'payments', 'expenses']) await S.addColumns(t, { currency: S.string(8).nullable() });
    await S.addColumns('bookings', { responsible_branch_id: S.fk('branches', { nullOnDelete: true }) });
    await S.addColumns('shipments', { destination_branch_id: S.fk('branches', { nullOnDelete: true }) });
    for (const t of ['invoices', 'payments', 'expenses']) await S.index(t, 'branch_id');

    // ── backfill from real rows
    const [branches] = await q.query('SELECT id, city, country FROM branches ORDER BY id');
    const now = new Date();
    const countries = [...new Set(branches.map((b) => b.country).filter(Boolean))];
    for (const c of countries) {
      const d = CURRENCY[c] || ['XAF', 'Africa/Douala', 'VAT', 0, null];
      await q.query("INSERT INTO regional_countries (name, iso2, currency, timezone, tax_name, tax_rate, status, created_at, updated_at) VALUES (:n,:i,:c,:z,:t,:r,'Active',:now,:now)", { replacements: { n: c, i: d[4], c: d[0], z: d[1], t: d[2], r: d[3], now } });
      const code = (d[4] || c.slice(0, 2).toUpperCase()) + '-MAIN';
      await q.query("INSERT INTO regions (ref, name, code, country, description, status, created_at, updated_at) VALUES (:ref,:n,:c,:co,:d,'Active',:now,:now)", { replacements: { ref: 'REG-' + code, n: c + ' Main Region', c: code, co: c, d: 'Default region created from the existing branch network', now } });
    }
    for (const b of branches) {
      const d = CURRENCY[b.country] || ['XAF', 'Africa/Douala', 'VAT', 0];
      await q.query("UPDATE branches SET ref = :r, region_id = (SELECT id FROM regions WHERE country = :c), type = (CASE WHEN is_hq THEN 'Head Office' ELSE 'City Branch' END), currency = :cur, timezone = :tz, tax_jurisdiction = :tx, opens_at = '08:00', closes_at = '17:00', operating_days = :days WHERE id = :id", { replacements: { r: 'BR-' + String(b.id).padStart(6, '0'), c: b.country, cur: d[0], tz: d[1], tx: b.country + ' ' + d[2], days: JSON.stringify(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']), id: b.id } });
      await q.query("INSERT INTO branch_region_history (branch_id, to_region_id, reason, created_at, updated_at) SELECT id, region_id, 'Initial assignment', :now, :now FROM branches WHERE id = :id AND region_id IS NOT NULL", { replacements: { id: b.id, now } });
      await q.query("INSERT INTO branch_status_history (branch_id, to_status, reason, created_at, updated_at) VALUES (:id, 'Active', 'Existing branch imported', :now, :now)", { replacements: { id: b.id, now } });
      for (const t of ['customers', 'warehouses', 'transporters']) await q.query(`UPDATE ${t} SET branch_id = :id WHERE branch_id IS NULL AND LOWER(city) LIKE LOWER(:p)`, { replacements: { id: b.id, p: b.city + '%' } });
      await q.query('UPDATE expenses SET branch_id = :id WHERE branch_id IS NULL AND LOWER(branch) LIKE LOWER(:p)', { replacements: { id: b.id, p: b.city + '%' } });
    }
    await q.query('UPDATE bookings SET responsible_branch_id = branch_id WHERE responsible_branch_id IS NULL');
    await q.query('UPDATE invoices SET branch_id = COALESCE((SELECT branch_id FROM bookings WHERE bookings.id = invoices.booking_id), (SELECT branch_id FROM shipments WHERE shipments.id = invoices.shipment_id), (SELECT branch_id FROM customers WHERE customers.id = invoices.customer_id)) WHERE branch_id IS NULL');
    await q.query('UPDATE payments SET branch_id = (SELECT branch_id FROM invoices WHERE invoices.id = payments.invoice_id) WHERE branch_id IS NULL');
    for (const t of ['invoices', 'payments', 'expenses']) await q.query(`UPDATE ${t} SET currency = (SELECT currency FROM branches WHERE branches.id = ${t}.branch_id) WHERE currency IS NULL AND branch_id IS NOT NULL`);
  },
  async down() {},
};
