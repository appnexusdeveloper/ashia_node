'use strict';
/**
 * Spec-driven tables for pricing, fleet, compliance, credit and branch targets (see Entities for the spec format).
 * Derived figures (insurance status, credit used, target achievement) are always computed from live records -
 * nothing here is typed in twice.
 */
const dayjs = require('dayjs');
const k = require('../utils/serviceKit');
const { sequelize, QueryTypes } = require('../models');

const q = async (sql, replacements = {}, transaction = null) => sequelize.query(sql, { type: QueryTypes.SELECT, replacements, transaction });
const one = async (sql, r, t) => (await q(sql, r, t))[0] || {};
const today = () => dayjs().format('YYYY-MM-DD');
const ymd = (v) => (v ? k.ymd(v) : null);
const num = (v) => Number(v) || 0;

/** Valid / Expiring (<= 30 days) / Expired from an expiry date. */
function expiryStatus(v) {
  if (!v) return 'Valid';
  const d = dayjs(ymd(v)).startOf('day'); const t = dayjs().startOf('day');
  if (d.isBefore(t)) return 'Expired';
  return d.diff(t, 'day') <= 30 ? 'Expiring' : 'Valid';
}

const outstanding = async (customerId, t = null) => num((await one('SELECT COALESCE(SUM(amount - paid), 0) AS v FROM invoices WHERE customer_id = :c AND deleted_at IS NULL AND paid < amount', { c: customerId }, t)).v);

/** Month window ('YYYY-MM') -> [from, to) for achievement queries. */
const win = (period) => [period + '-01', dayjs(period + '-01').add(1, 'month').format('YYYY-MM-DD')];
async function achieved(r) {
  const [a, b] = win(r.period);
  const rev = num((await one(`SELECT COALESCE(SUM(i.amount), 0) AS v FROM invoices i JOIN shipments s ON s.id = i.shipment_id
    WHERE s.branch_id = :b AND i.issued_on >= :a AND i.issued_on < :z AND i.deleted_at IS NULL`, { b: r.branch_id, a, z: b })).v);
  const sh = num((await one('SELECT COUNT(*) AS v FROM shipments WHERE branch_id = :b AND created_at >= :a AND created_at < :z AND deleted_at IS NULL', { b: r.branch_id, a, z: b })).v);
  return { rev, sh };
}
function targetStatus(r, a) {
  if (num(r.revenue_target) > 0 && a.rev >= num(r.revenue_target)) return 'Completed';
  const [from, to] = win(r.period); const total = dayjs(to).diff(dayjs(from), 'day');
  const elapsed = Math.min(total, Math.max(0, dayjs().diff(dayjs(from), 'day') + 1));
  const pace = num(r.revenue_target) * (elapsed / total);
  return a.rev + 1e-9 >= pace * 0.85 ? 'On Track' : 'At Risk';
}

module.exports = function extraSpecs(Entities) {
  const FIN = Entities.FINANCE;
  const SERVICES = require('./Relational').SERVICES;
  const pct = (v) => (v === null || v === undefined ? '' : Number(v).toFixed(1).replace(/\.0$/, '') + '%');

  return {
    // ───────────────────────── pricing
    tariffs: {
      table: 'tariffs', status: 6, initial: 'Draft', flow: { Draft: ['Active'], Active: ['Expired'] }, final: ['Expired'], delete_status: ['Draft'],
      cols: { 0: ['route', 'str', true, 120], 1: ['distance_km', 'int', false], 2: ['vehicle_class', 'enum', true, ['Light', 'Medium', 'Heavy', 'Extra Heavy']],
        3: ['base_rate', 'money', true], 4: ['per_km', 'money', false], 5: ['valid_from', 'date', true], 6: ['status', 'enum', true, ['Draft', 'Active', 'Expired']] },
      lock: ['Active'],
      // Blank distance + a "From → To" route: look the distance up (best effort; never blocks the save).
      before: async (d) => {
        if (d.distance_km) return;
        const [a, b] = String(d.route || '').split(/\s*(?:→|->)\s*/);
        if (a && b) { const km = await require('./Maps').distanceKm(a, b); if (km) d.distance_km = km; }
      },
    },
    quotations: {
      table: 'quotations', code: [0, 'number', 'QT-', 60480, true], status: 7, initial: 'Pending',
      flow: { Pending: ['Approved', 'Rejected'], 'Under Review': ['Approved', 'Rejected'], Approved: ['Rejected'] }, final: ['Rejected', 'Accepted', 'Declined'], restricted: ['Approved', 'Rejected'], roles: FIN, delete_status: ['Pending'],
      cols: { 1: ['customer_id', 'ref', true, ['customers', 'name', { status: 'Active' }]], 2: ['service', 'enum', true, SERVICES], 3: ['route', 'str', true, 120],
        4: ['amount', 'money', true], 5: ['margin', 'pct', false], 6: ['valid_until', 'date', true], 7: ['status', 'enum', true, ['Pending', 'Under Review', 'Approved', 'Accepted', 'Declined', 'Rejected']] },   // Under Review / Accepted / Declined come from the customer app
      display: { 5: async (r) => pct(r.margin) },
    },
    contract_rates: {
      table: 'contract_rates', code: [1, 'number', 'CTR-', 50100], status: 6, initial: 'Pending',
      flow: { Pending: ['Active'], Active: ['Expired'] }, final: ['Expired'], restricted: ['Active'], roles: FIN, delete_status: ['Pending'],
      cols: { 0: ['customer_id', 'ref', true, ['customers', 'name', { status: 'Active' }]], 2: ['discount_pct', 'pct', true], 3: ['volume_commit', 'str', false, 60],
        4: ['valid_until', 'date', true], 5: ['approved_by', 'user', false], 6: ['status', 'enum', true, ['Pending', 'Active', 'Expired']] },
      display: { 2: async (r) => pct(r.discount_pct) },
    },

    // ───────────────────────── other price lists (one shared table, scoped by kind)
    intl_pricing: {
      table: 'rate_cards', scope: { kind: 'intl' },
      cols: { 0: ['lane', 'str', true, 120], 1: ['label', 'enum', true, ['Road', 'Air', 'Sea']], 2: ['transit_days', 'int', false], 3: ['rate1', 'money', true],
        4: ['note', 'str', false, 40], 5: ['valid_until', 'date', false], 6: ['status', 'enum', true, ['Draft', 'Pending', 'Active']] },
    },
    air_pricing: {
      table: 'rate_cards', scope: { kind: 'air' },
      cols: { 0: ['lane', 'str', true, 120], 1: ['label', 'str', true, 60], 2: ['rate1', 'money', true], 3: ['rate2', 'money', false], 4: ['note', 'str', false, 40],
        5: ['valid_until', 'date', false], 6: ['status', 'enum', true, ['Draft', 'Active']] },
    },
    sea_pricing: {
      table: 'rate_cards', scope: { kind: 'sea' },
      cols: { 0: ['lane', 'str', true, 120], 1: ['label', 'enum', true, ['20 ft', '40 ft', '40 ft HC', 'Reefer 40']], 2: ['rate1', 'money', true], 3: ['rate2', 'money', false],
        4: ['transit_days', 'int', false], 5: ['valid_until', 'date', false], 6: ['status', 'enum', true, ['Pending', 'Active']] },
    },
    heavy_pricing: {
      table: 'rate_cards', scope: { kind: 'heavy' },
      cols: { 0: ['lane', 'str', true, 120], 1: ['label', 'enum', true, ['Required', 'Not required', 'Police + Pilot']], 2: ['rate1', 'money', true], 3: ['rate2', 'money', false],
        4: ['rate3', 'money', false], 5: ['status', 'enum', true, ['Pending', 'Active']] },
    },
    ftl_ltl: {
      table: 'rate_cards', scope: { kind: 'ftl' },
      cols: { 0: ['lane', 'str', true, 120], 1: ['rate1', 'money', true], 2: ['rate2', 'money', false], 3: ['min_load', 'int', false], 4: ['transit_days', 'int', false],
        5: ['status', 'enum', true, ['Draft', 'Active']] },
    },

    // ───────────────────────── fleet
    insurance: {
      table: 'vehicle_insurance', unique: 'policy_no',
      cols: { 0: ['vehicle_id', 'ref', true, ['vehicles', 'plate', {}]], 1: ['policy_no', 'str', true, 40], 2: ['insurer', 'str', true, 80],
        3: ['cover', 'enum', true, ['Comprehensive', 'Third-party', 'Cargo + Liability']], 4: ['premium', 'money', true], 5: ['expires_on', 'date', true] },
      computed: { 6: async (r) => expiryStatus(r.expires_on) },
    },
    maintenance: {
      table: 'maintenance_orders', code: [0, 'number', 'WO-', 30120, true], status: 6, initial: 'Scheduled',
      flow: { Scheduled: ['In Progress', 'Completed'], 'In Progress': ['Completed'] }, final: ['Completed'], delete_status: ['Scheduled'],
      cols: { 1: ['vehicle_id', 'ref', true, ['vehicles', 'plate', {}]], 2: ['service', 'str', true, 120], 3: ['workshop', 'str', false, 120], 4: ['cost', 'money', false],
        5: ['due_on', 'date', true], 6: ['status', 'enum', true, ['Scheduled', 'In Progress', 'Completed']] },
      display: { 6: async (r) => (r.status !== 'Completed' && ymd(r.due_on) < today() ? 'Overdue' : r.status) },
      // Fleet integration: a vehicle in the workshop cannot be dispatched; it returns to service on completion.
      before: async (d, old, status, t) => {
        if (status === 'In Progress' && old !== 'In Progress') {
          const v = await one('SELECT status, plate FROM vehicles WHERE id = :id', { id: d.vehicle_id }, t);
          if (v.status === 'On Trip') k.fail(`Vehicle ${v.plate} is on a trip and cannot enter the workshop yet.`);
        }
      },
      after: async (d, old, status, t) => {
        if (status === 'In Progress' && old !== 'In Progress') await sequelize.query("UPDATE vehicles SET status = 'Maintenance' WHERE id = :id AND status = 'Available'", { replacements: { id: d.vehicle_id }, transaction: t });
        if (status === 'Completed' && old !== 'Completed') {
          const open = await one("SELECT COUNT(*) AS c FROM maintenance_orders WHERE vehicle_id = :id AND status = 'In Progress' AND deleted_at IS NULL", { id: d.vehicle_id }, t);
          if (!num(open.c)) await sequelize.query("UPDATE vehicles SET status = 'Available' WHERE id = :id AND status = 'Maintenance'", { replacements: { id: d.vehicle_id }, transaction: t });
        }
      },
    },
    fuel: {
      table: 'fuel_logs',
      cols: { 0: ['logged_on', 'date', true], 1: ['vehicle_id', 'ref', true, ['vehicles', 'plate', {}]], 2: ['driver_id', 'ref', false, ['drivers', 'name', {}]],
        3: ['litres', 'int', true], 4: ['cost', 'money', true], 5: ['station', 'str', false, 80], 6: ['odometer_km', 'int', false] },
    },

    // ───────────────────────── compliance & credit
    cust_documents: {
      table: 'customer_documents',
      cols: { 0: ['doc_type', 'enum', true, ['Trade Licence (RCCM)', 'Tax Certificate', 'Customs Importer Card', 'ID Card', 'Insurance Certificate', 'Bank Reference']],
        1: ['customer_id', 'ref', true, ['customers', 'name', {}]], 2: ['uploaded_on', 'date', true], 3: ['expires_on', 'date', false], 4: ['verified_by', 'user', false] },
      computed: { 5: async (r) => (r.verified_by ? expiryStatus(r.expires_on) : 'Pending') },
    },
    /** Customer KYC uploads from the mobile app (customer_documents rows with a file). Approve / reject here; the customer's kyc_status follows. */
    cust_kyc: {
      table: 'customer_documents', status: 6, initial: 'Pending',
      flow: { Pending: ['Verified', 'Rejected'], Rejected: ['Pending', 'Verified'], Verified: ['Rejected'] }, delete_status: ['Pending', 'Rejected'],
      cols: { 0: ['customer_id', 'ref', true, ['customers', 'name', {}]], 1: ['doc_type', 'enum', true, ['national_id', 'proof_of_address', 'rccm_certificate', 'nif_certificate', 'company_statutes', 'representative_id']],
        2: ['uploaded_on', 'date', false], 3: ['expires_on', 'date', false], 4: ['reject_reason', 'str', false, 190], 6: ['status', 'enum', true, ['Pending', 'Verified', 'Rejected']] },
      computed: { 5: async (r) => r.original_name || '—' },
      before: async (d, old, status) => { if (status === 'Rejected' && !String(d.reject_reason || '').trim()) k.fail('Enter a rejection reason so the customer knows what to fix.'); if (status !== 'Rejected') d.reject_reason = null; },
      after: async (d, old, status, t) => {
        if (status === old) return;
        const c = await one("SELECT SUM(CASE WHEN status = 'Rejected' THEN 1 ELSE 0 END) AS rej, SUM(CASE WHEN status = 'Pending' THEN 1 ELSE 0 END) AS pen, SUM(CASE WHEN status = 'Verified' THEN 1 ELSE 0 END) AS ok FROM customer_documents WHERE customer_id = :c AND deleted_at IS NULL AND file_path IS NOT NULL", { c: d.customer_id }, t);
        const next = num(c.rej) ? 'Rejected' : (num(c.pen) || num(c.ok) < 2 ? 'Pending' : 'Verified');
        await sequelize.query('UPDATE customers SET kyc_status = :s, updated_at = :t WHERE id = :i', { replacements: { s: next, t: new Date(), i: d.customer_id }, transaction: t });
      },
    },
    driver_docs: {
      table: 'driver_documents',
      cols: { 0: ['doc_type', 'enum', true, ['Medical Certificate', 'Defensive Driving', 'Hazmat (ADR)', 'Police Record', 'Cross-border Permit', 'Driving Licence']],
        1: ['driver_id', 'ref', true, ['drivers', 'name', {}]], 2: ['issued_on', 'date', false], 3: ['expires_on', 'date', false] },
      computed: { 4: async (r) => (r.issued_on ? expiryStatus(r.expires_on) : 'Pending') },
    },
    credit: {
      table: 'credit_accounts', unique: 'customer_id', status: 6, initial: 'Active',
      flow: { Active: ['Under Review', 'On Hold'], 'Under Review': ['Active', 'On Hold'], 'On Hold': ['Active', 'Under Review'] },
      cols: { 0: ['customer_id', 'ref', true, ['customers', 'name', { status: 'Active' }]], 1: ['credit_limit', 'money', true],
        4: ['payment_terms', 'enum', true, ['Net 15', 'Net 30', 'Net 45', 'Prepaid']], 5: ['last_review', 'date', false], 6: ['status', 'enum', true, ['Active', 'Under Review', 'On Hold']] },
      computed: {
        2: async (r) => outstanding(r.customer_id),
        3: async (r) => (num(r.credit_limit) > 0 ? pct((await outstanding(r.customer_id)) / num(r.credit_limit) * 100) : '—'),
      },
    },

    safety_events: {
      table: 'safety_events',
      cols: { 0: ['occurred_on', 'date', true], 1: ['driver_id', 'ref', true, ['drivers', 'name', {}]],
        2: ['event_type', 'enum', true, ['Harsh braking', 'Speeding', 'Accident', 'Near miss', 'Violation']], 3: ['severity', 'enum', true, ['Low', 'Medium', 'High']], 4: ['note', 'str', false, 255] },
      before: async (d) => { if (ymd(d.occurred_on) > today()) k.fail('The event date cannot be in the future.'); },
    },
    booking_changes: {
      table: 'booking_changes', status: 5, initial: 'Requested',
      flow: { Requested: ['Approved', 'Rejected'], Approved: ['Refunded'] }, final: ['Rejected', 'Refunded'], delete_status: ['Requested'],
      cols: { 0: ['booking_id', 'ref', true, ['bookings', 'number', {}]], 1: ['change_type', 'enum', true, ['Modification', 'Cancellation']], 2: ['reason', 'str', false, 190],
        3: ['fee', 'money', false], 4: ['refund', 'money', false], 5: ['status', 'enum', true, ['Requested', 'Approved', 'Rejected', 'Refunded']] },
      before: async (d, old, status, t) => {
        if (d.change_type === 'Cancellation' && status === 'Approved') {
          const s = await one("SELECT COUNT(*) AS c FROM shipments WHERE booking_id = :b AND deleted_at IS NULL AND status NOT IN ('Pending', 'Cancelled')", { b: d.booking_id }, t);
          if (num(s.c)) k.fail('A booking whose shipment is already moving cannot be cancelled.');
        }
      },
      after: async (d, old, status, t) => {
        if (d.change_type === 'Cancellation' && status === 'Approved' && old !== 'Approved') {
          await sequelize.query("UPDATE bookings SET status = 'Cancelled' WHERE id = :b", { replacements: { b: d.booking_id }, transaction: t });
          await sequelize.query("UPDATE shipments SET status = 'Cancelled' WHERE booking_id = :b AND status = 'Pending'", { replacements: { b: d.booking_id }, transaction: t });
        }
      },
    },
    expense_budgets: {
      table: 'expense_budgets', unique: 'category',
      cols: { 0: ['category', 'enum', true, require('./Expenses').CATEGORIES], 1: ['monthly_budget', 'money', true] },
    },
    finance_adjustments: {
      table: 'finance_adjustments',
      cols: { 0: ['booked_on', 'date', true], 1: ['kind', 'enum', true, ['Depreciation', 'Interest', 'Tax']], 2: ['amount', 'money', true], 3: ['note', 'str', false, 190] },
    },
    // ───────────────────────── branch targets
    targets: {
      table: 'branch_targets',
      cols: { 0: ['branch_id', 'ref', true, ['branches', 'name', {}]], 1: ['revenue_target', 'money', true], 4: ['shipments_target', 'int', false] },
      defaults: () => ({ period: dayjs().format('YYYY-MM') }),
      before: async (d, old, status, t, id) => {
        const period = d.period || dayjs().format('YYYY-MM');
        const dup = await one('SELECT COUNT(*) AS c FROM branch_targets WHERE branch_id = :b AND period = :p AND deleted_at IS NULL AND id != :id', { b: d.branch_id, p: period, id: id || 0 }, t);
        if (num(dup.c)) k.fail('This branch already has a target for ' + period + '.');
      },
      computed: {
        2: async (r) => (await achieved(r)).rev,
        3: async (r) => { const a = await achieved(r); return num(r.revenue_target) > 0 ? pct(a.rev / num(r.revenue_target) * 100) : '—'; },
        5: async (r) => (await achieved(r)).sh,
        6: async (r) => targetStatus(r, await achieved(r)),
      },
    },
  };
};
module.exports.helpers = { expiryStatus, achieved, targetStatus, outstanding, win };
