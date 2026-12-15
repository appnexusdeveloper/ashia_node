'use strict';
const schema = require('../schema');

/**
 * Pricing, Tariffs & Quotations.
 *  - pricing_tariffs: ONE versioned table for domestic / international / ftl / ltl / air / sea / specialized tariffs (rate details live in `config`).
 *  - pricing_contracts + pricing_contract_rates: customer-specific negotiated rates and discounts.
 *  - pricing_calculations: every engine calculation (input + full breakdown) so approved quotes keep their snapshot.
 *  - pricing_history: audit trail / versions for tariffs, contracts and quotations (snapshot per change).
 *  - pricing_exchange_rates: currency -> XAF.
 *  - quotations (existing table, used by the Customer App) is extended with the approval workflow columns.
 */
/** Existing road tariffs (the table the customer app prices domestic bookings from) become managed domestic tariffs, linked both ways. Newest rule per route + vehicle stays Active. */
async function importLegacyTariffs(qi, S) {
  try {
    if (!(await S.hasTable('tariffs'))) return;
    const rows = await qi.sequelize.query('SELECT * FROM tariffs WHERE deleted_at IS NULL ORDER BY valid_from DESC, id DESC', { type: 'SELECT' }); const seen = new Set(); const t = new Date();
    for (const r of rows) {
      const [o, d] = String(r.route || '').split(/\s*(?:→|->)\s*/); if (!o || !d) continue; const key = `${o}|${d}|${r.vehicle_class}`.toLowerCase(); const first = !seen.has(key); seen.add(key);
      const status = r.status === 'Active' && first ? 'Active' : (r.status === 'Draft' ? 'Draft' : 'Inactive');
      await qi.bulkInsert('pricing_tariffs', [{ tariff_no: `DOM-L${r.id}`, kind: 'domestic', name: `${o} → ${d} (${r.vehicle_class})`.slice(0, 160), scope: 'Domestic', origin_city: o.slice(0, 80), dest_city: d.slice(0, 80), vehicle_type: r.vehicle_class, currency: 'XAF', tax_pct: 0, config: JSON.stringify({ distance_km: Number(r.distance_km) || 0, rate_per_km: Number(r.per_km) || 0, base_charge: Number(r.base_rate) || 0 }), effective_from: r.valid_from, status, version: 1, legacy_tariff_id: r.id, created_at: t, updated_at: t }]);
    }
  } catch (e) { /* nothing to import */ }
}

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('pricing_tariffs', {
      id: S.id(), tariff_no: S.string(24).unique(), kind: S.string(16).index(), name: S.string(160), scope: S.string(14).def('Domestic').index(), mode: S.string(20).nullable(), service_type: S.string(60).nullable(),
      origin_country: S.string(60).nullable(), origin_state: S.string(80).nullable(), origin_city: S.string(80).nullable(), origin_postal: S.string(20).nullable(), origin_point: S.string(120).nullable(),
      dest_country: S.string(60).nullable(), dest_state: S.string(80).nullable(), dest_city: S.string(80).nullable(), dest_postal: S.string(20).nullable(), dest_point: S.string(120).nullable(),
      direction: S.string(10).nullable(), vehicle_type: S.string(60).nullable(), cargo_category: S.string(80).nullable(), carrier: S.string(120).nullable(), currency: S.string(3).def('XAF'),
      min_weight: S.decimal(14, 2).nullable(), max_weight: S.decimal(14, 2).nullable(), tax_pct: S.decimal(6, 3).def(0), config: S.json().nullable(),
      effective_from: S.date(), effective_until: S.date().nullable(), status: S.string(20).def('Draft').index(), version: S.integer().def(1),
      branch_id: S.bigint().nullable().index(), legacy_tariff_id: S.bigint().nullable(), created_by: S.bigint().nullable(), updated_by: S.bigint().nullable(), ...S.timestamps(), ...S.softDeletes(),
    });
    await S.create('pricing_contracts', {
      id: S.id(), contract_no: S.string(24).unique(), customer_id: S.fk('customers').index(), company_name: S.string(160).nullable(), contract_type: S.string(40).def('Standard'),
      services: S.json().nullable(), scope: S.string(14).def('Both'), origin_city: S.string(80).nullable(), dest_city: S.string(80).nullable(), tariff_id: S.bigint().nullable(),
      discount_type: S.string(30).def('Percentage Discount'), discount_pct: S.decimal(6, 3).def(0), fixed_discount: S.decimal(16, 2).def(0), stack_discount: S.boolean().def(false),
      min_monthly_volume: S.integer().def(0), min_contract_value: S.decimal(16, 2).def(0), currency: S.string(3).def('XAF'), payment_terms: S.string(60).nullable(), credit_days: S.integer().def(0),
      start_date: S.date(), end_date: S.date(), renewal_date: S.date().nullable(), document_path: S.string(255).nullable(), document_name: S.string(180).nullable(),
      status: S.string(20).def('Draft').index(), version: S.integer().def(1), parent_id: S.bigint().nullable(), approved_by: S.bigint().nullable(), approved_at: S.timestamp().nullable(),
      created_by: S.bigint().nullable(), notes: S.text().nullable(), ...S.timestamps(), ...S.softDeletes(),
    });
    await S.create('pricing_contract_rates', {
      id: S.id(), contract_id: S.fk('pricing_contracts').index(), kind: S.string(16), tariff_id: S.bigint().nullable(), origin_city: S.string(80).nullable(), dest_city: S.string(80).nullable(),
      vehicle_type: S.string(60).nullable(), rate_type: S.string(12).def('flat'), special_rate: S.decimal(16, 4), currency: S.string(3).def('XAF'), status: S.string(12).def('Active'), ...S.timestamps(),
    });
    await S.create('pricing_calculations', {
      id: S.id(), reference: S.string(32).unique(), kind: S.string(16).index(), customer_id: S.bigint().nullable().index(), tariff_id: S.bigint().nullable(), tariff_version: S.integer().nullable(),
      contract_id: S.bigint().nullable(), currency: S.string(3), subtotal: S.decimal(16, 2).def(0), discount_total: S.decimal(16, 2).def(0), tax_total: S.decimal(16, 2).def(0), total: S.decimal(16, 2).def(0),
      input: S.json().nullable(), breakdown: S.json().nullable(), calculated_by: S.bigint().nullable(), quotation_id: S.bigint().nullable().index(), source: S.string(20).def('admin'), created_at: S.timestamp().nullable(),
    });
    await S.create('pricing_history', {
      id: S.id(), entity_type: S.string(12), entity_id: S.bigint(), version: S.integer().def(1), action: S.string(40), from_status: S.string(30).nullable(), to_status: S.string(30).nullable(),
      note: S.string(500).nullable(), snapshot: S.json().nullable(), actor_id: S.bigint().nullable(), actor_name: S.string(120).nullable(), created_at: S.timestamp().nullable(),
    });
    await S.index('pricing_history', ['entity_type', 'entity_id']);
    await S.create('pricing_exchange_rates', {
      id: S.id(), currency: S.string(3).unique(), rate_to_xaf: S.decimal(18, 6), source: S.string(120).nullable(), effective_from: S.date(), updated_by: S.bigint().nullable(), ...S.timestamps(),
    });
    await S.addColumns('quotations', {
      workflow: S.string(30).nullable().index(), revision: S.integer().def(1), parent_id: S.bigint().nullable(), tariff_id: S.bigint().nullable(), contract_id: S.bigint().nullable(), calculation_id: S.bigint().nullable(),
      scope: S.string(14).nullable(), kind: S.string(16).nullable(), snapshot: S.json().nullable(), prepared_by: S.bigint().nullable(), approved_by: S.bigint().nullable(), approved_at: S.timestamp().nullable(),
      sent_at: S.timestamp().nullable(), responded_at: S.timestamp().nullable(), review_required: S.boolean().def(false), transport_order_ref: S.string(40).nullable(),
    });
    await importLegacyTariffs(qi, S);
    const t = new Date();
    await qi.bulkInsert('pricing_exchange_rates', [['XAF', 1], ['XOF', 1], ['EUR', 655.957], ['USD', 600], ['GBP', 760], ['CNY', 83], ['AED', 163]].map(([currency, rate]) => ({ currency, rate_to_xaf: rate, source: currency === 'EUR' ? 'CFA peg' : 'Initial configured rate (update under Pricing)', effective_from: t.toISOString().slice(0, 10), created_at: t, updated_at: t })));
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.dropColumns('quotations', ['workflow', 'revision', 'parent_id', 'tariff_id', 'contract_id', 'calculation_id', 'scope', 'kind', 'snapshot', 'prepared_by', 'approved_by', 'approved_at', 'sent_at', 'responded_at', 'review_required', 'transport_order_ref']);
    for (const x of ['pricing_exchange_rates', 'pricing_history', 'pricing_calculations', 'pricing_contract_rates', 'pricing_contracts', 'pricing_tariffs']) await qi.dropTable(x);
  },
};
