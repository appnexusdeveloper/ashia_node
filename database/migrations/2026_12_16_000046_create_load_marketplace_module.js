'use strict';
const schema = require('../schema');

/** Load Marketplace: extends marketplace_loads / marketplace_bids and adds the history, negotiation, award and audit tables. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    const tail = () => S.timestamps();
    await S.addColumns('marketplace_loads', {
      title: S.string(190).nullable(), load_type: S.string(30).nullable(), priority: S.string(20).def('Normal'), transport_mode: S.string(20).def('Road').index(),
      cargo_category: S.string(60).nullable().index(), booking_ref: S.string(30).nullable(), shipment_ref: S.string(30).nullable(),
      expiry_date: S.timestamp().nullable(), bidding_start: S.timestamp().nullable(), created_by: S.bigint().nullable(),
      published_at: S.timestamp().nullable(), version: S.integer().def(1),
    });
    await S.addColumns('marketplace_bids', {
      currency: S.string(3).def('XAF'), freight_amount: S.decimal(14, 2).nullable(), tax_amount: S.decimal(14, 2).def(0), additional_charges: S.decimal(14, 2).def(0),
      total_amount: S.decimal(14, 2).nullable(), vehicle_type: S.string(60).nullable(), vehicle_capacity: S.decimal(8, 2).nullable(), vehicle_id: S.bigint().nullable(),
      availability: S.string(60).nullable(), pickup_date: S.date().nullable(), delivery_date: S.date().nullable(), transit_duration: S.string(40).nullable(),
      payment_terms: S.string(120).nullable(), special_conditions: S.string(500).nullable(), remarks: S.string(500).nullable(), documents: S.json().nullable(),
      version: S.integer().def(1), submitted_by: S.bigint().nullable(), reject_reason: S.string(255).nullable(),
    });
    await S.create('marketplace_load_addresses', {
      id: S.id(), load_id: S.fk('marketplace_loads').index(), kind: S.string(12), contact_name: S.string(160).nullable(), contact_person: S.string(160).nullable(),
      phone: S.string(40).nullable(), email: S.string(190).nullable(), company: S.string(190).nullable(), shipper_type: S.string(20).nullable(),
      country: S.string(60).nullable(), state: S.string(80).nullable(), city: S.string(80).nullable(), address: S.string(500).nullable(), postal_code: S.string(20).nullable(),
      on_date: S.date().nullable(), at_time: S.string(10).nullable(), instructions: S.string(500).nullable(), ...tail(),
    });
    await S.index('marketplace_load_addresses', ['load_id', 'kind'], { unique: true, name: 'mp_addr_load_kind' });
    await S.create('marketplace_load_items', {
      id: S.id(), load_id: S.fk('marketplace_loads').index(), description: S.string(500), category: S.string(60).nullable(), package_count: S.integer().def(1),
      weight: S.decimal(12, 2).def(0), weight_unit: S.string(6).def('kg'), length: S.decimal(10, 2).nullable(), width: S.decimal(10, 2).nullable(), height: S.decimal(10, 2).nullable(),
      dim_unit: S.string(6).def('cm'), volume: S.decimal(12, 3).nullable(), packaging: S.string(60).nullable(), declared_value: S.decimal(14, 2).nullable(),
      fragile: S.boolean().def(false), hazardous: S.boolean().def(false), temperature: S.string(60).nullable(), handling: S.string(500).nullable(), ...tail(),
    });
    await S.create('marketplace_load_requirements', {
      id: S.id(), load_id: S.fk('marketplace_loads').unique(), vehicle_type: S.string(60).nullable(), capacity_t: S.decimal(8, 2).nullable(), ftl_ltl: S.string(4).def('FTL'),
      preferred_route: S.string(255).nullable(), loading_equipment: S.string(120).nullable(), unloading_equipment: S.string(120).nullable(), special_requirements: S.string(500).nullable(),
      route_restrictions: S.string(255).nullable(), pricing_type: S.string(24).def('Negotiable'), target_price: S.decimal(14, 2).nullable(), currency: S.string(3).def('XAF'),
      tax_info: S.string(120).nullable(), additional_charges: S.decimal(14, 2).def(0), insurance: S.string(120).nullable(), payment_terms: S.string(120).nullable(),
      bid_security: S.decimal(14, 2).nullable(), min_bid: S.decimal(14, 2).nullable(), eligible_categories: S.json().nullable(), service_areas: S.json().nullable(),
      min_rating: S.decimal(3, 1).nullable(), required_docs: S.json().nullable(), visibility: S.string(20).def('Public'), show_price: S.boolean().def(true), ...tail(),
    });
    await S.create('marketplace_load_documents', {
      id: S.id(), load_id: S.fk('marketplace_loads').index(), doc_type: S.string(40), original_name: S.string(255), stored_name: S.string(255), mime: S.string(80),
      size: S.integer().def(0), uploaded_by: S.bigint().nullable(), ...tail(),
    });
    await S.create('marketplace_bid_items', {
      id: S.id(), bid_id: S.fk('marketplace_bids').index(), kind: S.string(20), label: S.string(120), amount: S.decimal(14, 2).def(0), ...tail(),
    });
    await S.create('marketplace_bid_versions', {
      id: S.id(), bid_id: S.fk('marketplace_bids').index(), version: S.integer(), snapshot: S.json(), reason: S.string(120).nullable(), changed_by: S.bigint().nullable(), ...tail(),
    });
    await S.create('marketplace_negotiations', {
      id: S.id(), number: S.string(20).unique(), load_id: S.fk('marketplace_loads').index(), bid_id: S.fk('marketplace_bids').unique(), shipper_id: S.bigint().nullable(),
      transporter_id: S.fk('transporters').index(), status: S.string(24).def('Open').index(), original_amount: S.decimal(14, 2), current_amount: S.decimal(14, 2),
      agreed_amount: S.decimal(14, 2).nullable(), currency: S.string(3).def('XAF'), agreed_terms: S.json().nullable(), expires_at: S.timestamp().nullable(), ...tail(),
    });
    await S.create('marketplace_counteroffers', {
      id: S.id(), negotiation_id: S.fk('marketplace_negotiations').index(), bid_id: S.fk('marketplace_bids').index(), seq: S.integer(), by_party: S.string(12),
      submitted_by: S.bigint().nullable(), amount: S.decimal(14, 2), currency: S.string(3).def('XAF'), pickup_date: S.date().nullable(), delivery_date: S.date().nullable(),
      payment_terms: S.string(120).nullable(), additional_charges: S.decimal(14, 2).def(0), remarks: S.string(500).nullable(), documents: S.json().nullable(),
      status: S.string(16).def('Pending').index(), responded_by: S.bigint().nullable(), responded_at: S.timestamp().nullable(), response_note: S.string(255).nullable(), ...tail(),
    });
    await S.index('marketplace_counteroffers', ['negotiation_id', 'seq'], { unique: true, name: 'mp_counter_seq' });
    await S.create('marketplace_bid_comparisons', {
      id: S.id(), load_id: S.fk('marketplace_loads').index(), bid_id: S.fk('marketplace_bids').index(), decision: S.string(16).def('Reviewed'), preferred: S.boolean().def(false),
      reason: S.string(255).nullable(), decided_by: S.bigint().nullable(), snapshot: S.json().nullable(), ...tail(),
    });
    await S.create('marketplace_awards', {
      id: S.id(), number: S.string(20).unique(), load_id: S.fk('marketplace_loads').index(), bid_id: S.fk('marketplace_bids').index(), transporter_id: S.fk('transporters').index(),
      negotiation_id: S.bigint().nullable(), original_amount: S.decimal(14, 2), final_amount: S.decimal(14, 2), currency: S.string(3).def('XAF'), payment_terms: S.string(120).nullable(),
      pickup_date: S.date().nullable(), delivery_date: S.date().nullable(), status: S.string(20).def('Pending Approval').index(), active_flag: S.integer().nullable(),
      awarded_by: S.bigint().nullable(), awarded_at: S.timestamp().nullable(), approved_by: S.bigint().nullable(), approved_at: S.timestamp().nullable(), decision_note: S.string(255).nullable(),
      remarks: S.string(500).nullable(), booking_id: S.bigint().nullable(), shipment_id: S.bigint().nullable(), cancel_reason: S.string(255).nullable(), replaced_by: S.bigint().nullable(), ...tail(),
    });
    // Only one award per load may be active (Pending Approval / Approved / Confirmed): active_flag is 1 then, NULL once closed.
    await S.index('marketplace_awards', ['load_id', 'active_flag'], { unique: true, name: 'mp_one_active_award' });
    await S.create('marketplace_assignment_history', {
      id: S.id(), load_id: S.fk('marketplace_loads').index(), award_id: S.bigint().nullable().index(), event: S.string(40), from_transporter_id: S.bigint().nullable(), to_transporter_id: S.bigint().nullable(),
      amount: S.decimal(14, 2).nullable(), reason: S.string(255).nullable(), user_id: S.bigint().nullable(), detail: S.json().nullable(), ...tail(),
    });
    await S.create('marketplace_status_history', {
      id: S.id(), entity: S.string(16).index(), entity_id: S.bigint().index(), from_status: S.string(30).nullable(), to_status: S.string(30), note: S.string(255).nullable(), user_id: S.bigint().nullable(), ...tail(),
    });
    await S.create('marketplace_audit_logs', {
      id: S.id(), user_id: S.bigint().nullable(), action: S.string(60).index(), entity: S.string(24), entity_id: S.bigint().nullable(), detail: S.json().nullable(), ip: S.string(60).nullable(), ...tail(),
    });
    await S.create('marketplace_favourites', {
      id: S.id(), load_id: S.fk('marketplace_loads').index(), transporter_id: S.fk('transporters').index(), ...tail(),
    });
    await S.index('marketplace_favourites', ['load_id', 'transporter_id'], { unique: true, name: 'mp_fav_unique' });
    await S.index('marketplace_loads', ['status', 'closes_at'], { name: 'mp_loads_status_close' });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.drop('marketplace_favourites', 'marketplace_audit_logs', 'marketplace_status_history', 'marketplace_assignment_history', 'marketplace_awards', 'marketplace_bid_comparisons',
      'marketplace_counteroffers', 'marketplace_negotiations', 'marketplace_bid_versions', 'marketplace_bid_items', 'marketplace_load_documents', 'marketplace_load_requirements',
      'marketplace_load_items', 'marketplace_load_addresses');
  },
};
