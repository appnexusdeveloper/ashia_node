'use strict';
/** Air Freight workflow tables (specification v1.1). Booking, invoice, payment and shipment records are the existing shared ones. */
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    const T = () => S.timestamps();
    const sid = () => S.bigint().index();
    const s = (n = 40) => S.string(n).nullable();
    const big = () => S.bigint().nullable();
    const money = () => S.decimal(16, 2).nullable();
    const kg = () => S.decimal(12, 2).nullable();
    const at = () => S.timestamp().nullable();
    const txt = () => S.text().nullable();   // JSON is stored as text so SQLite and PostgreSQL behave the same
    const bool = () => S.boolean().def(false);
    const make = (name, cols) => S.create(name, { id: S.id(), ...cols, ...T() });

    await make('af_shipments', {
      number: S.string(30).unique(), booking_id: S.bigint().index(), customer_id: S.bigint().index(), parent_id: big(), shipment_id: big(),
      status: S.string(30).index(), kind: S.string(20), service_level: S.string(20), scope: S.string(30),
      origin_country: s(2), destination_country: s(2), origin_airport: s(4), destination_airport: s(4), pickup_address: txt(), delivery_address: txt(),
      commodity: s(160), special: txt(), special_details: txt(), declared_value: money(), currency: s(3), ready_date: s(10), deadline: s(10),
      gross_kg: kg(), chargeable_kg: kg(), trade_terms: txt(), destination_handler: s(20), agent_name: s(160),
      transporter_id: big().index(), rules_version: S.integer(), rules: txt(), confirm_due_at: at(), payment_due_at: at(), info_reason: txt(), info_due_at: at(),
      credit_approved: bool(), review_cleared: bool(), screening: s(20), tender_accepted: bool(), released_at: at(), delivered_at: at(), customer_confirmed_at: at(),
    });
    await make('af_pieces', { shipment_id: sid(), piece_no: S.integer(), package_type: s(), length_cm: kg(), width_cm: kg(), height_cm: kg(), gross_kg: kg(), actual_length_cm: kg(), actual_width_cm: kg(), actual_height_cm: kg(), actual_kg: kg(), status: S.string(30).def('declared'), condition: s(190) });
    await make('af_parties', { shipment_id: sid(), role: S.string(20), name: s(160), company: s(160), phone: s(40), email: s(120), address: txt(), id_type: s(), id_number: s(80), kyc_status: S.string(20).def('pending'), kyc_note: s(190) });
    await make('af_invites', { shipment_id: sid(), transporter_id: S.bigint().index(), status: S.string(20), reason: s(255), respond_by: at() });
    await make('af_quotes', { shipment_id: sid(), side: S.string(10), version: S.integer(), transporter_id: big(), provider_quote_id: big(), status: S.string(20), currency: s(3), total: money(), payout: money(), tax: money(), rate_per_kg: money(), chargeable_kg: kg(), data: txt(), valid_until: at() });
    await make('af_airline_bookings', { shipment_id: sid(), version: S.integer(), airline: s(120), agent: s(120), reference: s(60), capacity_kg: kg(), cutoff_at: at(), handover_by: at(), status: S.string(20) });
    await make('af_waybills', { shipment_id: sid(), type: S.string(5), number: S.string(30).index(), master_number: s(30), issuer: s(120) });
    await make('af_flight_legs', { shipment_id: sid(), version: S.integer(), seq: S.integer(), airline: s(120), flight_no: s(12), from_airport: s(4), to_airport: s(4), sched_dep: at(), sched_arr: at(), actual_dep: at(), actual_arr: at(), status: S.string(20), source: s(40), evidence: s(190), active: S.boolean().def(true) });
    await make('af_road_legs', { shipment_id: sid(), type: S.string(10), transporter_id: big(), driver_id: big().index(), vehicle_id: big(), status: S.string(20), data: txt() });
    await make('af_documents', { shipment_id: sid(), doc_type: S.string(60), version: S.integer(), owner_role: s(20), owner_id: big(), file_ref: s(190), name: s(120), status: S.string(20), reason: s(255), expires_on: s(10), customer_visible: S.boolean().def(true), reviewer: s(120), waiver: txt() });
    await make('af_customs', { shipment_id: sid(), direction: S.string(10), status: S.string(30), broker: s(160), declaration_ref: s(80), release_ref: s(80), data: txt() });
    await make('af_handovers', { shipment_id: sid(), type: S.string(30), pieces: S.integer().nullable(), person: s(160), id_type: s(), id_number: s(80), evidence: s(190), refused: bool(), note: s(255) });
    await make('af_exceptions', { shipment_id: sid(), category: S.string(40), severity: S.string(10), description: txt(), piece_id: big(), leg_id: big(), owner: s(60), due_at: at(), status: S.string(10).index(), blocking: bool(), resolution: txt(), evidence: s(190) });
    await make('af_charges', { shipment_id: sid(), transporter_id: big(), kind: S.string(30), amount: money(), customer_amount: money(), currency: s(3), reason: txt(), evidence: s(190), status: S.string(20), disputed: bool() });
    await make('af_invoices', { shipment_id: sid(), invoice_id: S.bigint().index(), kind: S.string(20), ref_id: big() });
    await make('af_refunds', { shipment_id: sid(), amount: money(), currency: s(3), reason: txt(), status: S.string(20), reference: s(80) });
    await make('af_claims', { shipment_id: sid(), customer_id: big(), type: S.string(30), description: txt(), status: S.string(20), amount_claimed: money(), amount_approved: money(), resolution: txt(), evidence: s(190) });
    await make('af_settlements', { shipment_id: S.bigint().unique(), transporter_id: big(), payout: money(), extras: money(), deductions: money(), disputed: money(), paid: money(), currency: s(3), status: S.string(20), invoice_ref: s(80), payment_ref: s(80) });
    await make('af_events', { shipment_id: sid(), type: S.string(60), from_status: s(30), to_status: s(30), actor_role: s(20), actor_id: big(), actor_name: s(120), source: s(80), note: txt(), data: txt(), customer_visible: S.boolean().def(true), idempotency_key: S.string(190).nullable().unique() });
    await make('af_audit', { shipment_id: big().index(), actor_id: big(), actor_name: s(120), action: S.string(80), old_value: txt(), new_value: txt(), reason: txt() });
    await make('af_rules', { version: S.integer().unique(), data: S.text(), note: s(255), published_by: s(120) });
  },
  async down({ context: qi }) {
    for (const t of ['shipments', 'pieces', 'parties', 'invites', 'quotes', 'airline_bookings', 'waybills', 'flight_legs', 'road_legs', 'documents', 'customs', 'handovers', 'exceptions', 'charges', 'invoices', 'refunds', 'claims', 'settlements', 'events', 'audit', 'rules']) await qi.dropTable('af_' + t).catch(() => {});
  },
};
