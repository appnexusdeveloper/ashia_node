'use strict';
/** Air Freight (specification v1.1) constants and the default rule set. Editable rules live in af_rules (versioned); this is version 1. */

/** Section 2.6: the only legal moves (audited Admin override excepted). CANCELLED is reachable from every status before CLOSED. */
const NEXT = {
  DRAFT: ['SUBMITTED'],
  SUBMITTED: ['SOURCING', 'INFO_REQUIRED', 'REJECTED'],
  INFO_REQUIRED: ['SUBMITTED'],
  SOURCING: ['QUOTED'],
  QUOTED: ['CUSTOMER_ACCEPTED', 'SOURCING', 'EXPIRED', 'REJECTED'],
  CUSTOMER_ACCEPTED: ['AWAITING_PAYMENT', 'SOURCING'],
  AWAITING_PAYMENT: ['CONFIRMED', 'EXPIRED'],
  CONFIRMED: ['BOOKED'],
  BOOKED: ['PICKED_UP', 'AT_ORIGIN'],
  PICKED_UP: ['AT_ORIGIN'],
  AT_ORIGIN: ['READY_FOR_CARRIAGE', 'AWAITING_ADJUSTMENT'],
  AWAITING_ADJUSTMENT: ['READY_FOR_CARRIAGE'],
  READY_FOR_CARRIAGE: ['IN_TRANSIT'],
  IN_TRANSIT: ['ARRIVED'],
  ARRIVED: ['IMPORT_CLEARANCE', 'RELEASED'],
  IMPORT_CLEARANCE: ['RELEASED'],
  RELEASED: ['OUT_FOR_DELIVERY', 'AWAITING_COLLECTION'],
  OUT_FOR_DELIVERY: ['DELIVERED', 'PARTIALLY_DELIVERED', 'RELEASED'],
  AWAITING_COLLECTION: ['DELIVERED', 'PARTIALLY_DELIVERED'],
  PARTIALLY_DELIVERED: ['DELIVERED', 'CLOSED'],
  DELIVERED: ['CLOSED'],
  CLOSED: [], REJECTED: [], EXPIRED: [], CANCELLED: [],
};
const STATUSES = [...Object.keys(NEXT)];
const TERMINAL = ['CLOSED', 'REJECTED', 'EXPIRED', 'CANCELLED'];
const canMove = (from, to) => (to === 'CANCELLED' ? !['CLOSED', 'CANCELLED', 'REJECTED', 'EXPIRED'].includes(from) : (NEXT[from] || []).includes(to));

const SCOPES = ['door_to_door', 'door_to_airport', 'airport_to_door', 'airport_to_airport'];
const doorOrigin = (s) => s.startsWith('door_to');
const doorDestination = (s) => s.endsWith('to_door');
const INCOTERMS = ['EXW', 'FCA', 'CPT', 'CIP', 'DAP', 'DPU', 'DDP', 'FAS', 'FOB', 'CFR', 'CIF'];
const SPECIAL = {
  dangerous_goods: ['un_number', 'proper_shipping_name', 'dg_class', 'packing_group'],
  lithium_batteries: ['battery_type', 'configuration'],
  perishable: ['shelf_life', 'temperature_range', 'handling_deadline'],
  pharmaceutical: ['temperature_range', 'emergency_contact'],
  temperature_controlled: ['temperature_range'],
  live_animal: ['species', 'crate'],
  valuable: ['security_arrangement'],
  fragile: [], wet_cargo: ['containment'], human_remains: ['permit_ref'], oversized: ['handling_equipment'], dry_ice: ['dry_ice_kg'],
};
/** Specialist review needed before sourcing. */
const REVIEW_REQUIRED = ['dangerous_goods', 'lithium_batteries', 'live_animal', 'human_remains', 'pharmaceutical'];

const DEFAULT_RULES = {
  volumetric_divisor: 6000,
  weight_rounding_kg: 0.5,
  minimum_chargeable_kg: 45,
  weight_tolerance_pct: 2,
  quote_validity_hours: 72,
  provider_response_hours: 24,
  payment_window_hours: 48,
  info_due_hours: 72,
  prohibited_commodities: ['explosives', 'narcotics', 'weapons', 'counterfeit'],
  blocked_routes: [],            // [{origin_country, destination_country, category?, reason}]
  disabled_airports: [],
  // {doc_type, scope:'domestic'|'international'|'all', stage:'sourcing'|'carriage', origin_country?, destination_country?, special?, uploader}
  documents: [
    { doc_type: 'commercial_invoice', scope: 'international', stage: 'carriage', uploader: 'customer' },
    { doc_type: 'packing_list', scope: 'all', stage: 'carriage', uploader: 'customer' },
    { doc_type: 'dg_declaration', scope: 'all', stage: 'carriage', special: 'dangerous_goods', uploader: 'customer' },
    { doc_type: 'battery_declaration', scope: 'all', stage: 'carriage', special: 'lithium_batteries', uploader: 'customer' },
    { doc_type: 'health_certificate', scope: 'all', stage: 'carriage', special: 'live_animal', uploader: 'customer' },
    { doc_type: 'eway_bill', scope: 'all', stage: 'carriage', origin_country: 'IN', min_value_inr: 50000, road_only: true, uploader: 'transporter' },
    { doc_type: 'iec', scope: 'international', stage: 'carriage', origin_country: 'IN', uploader: 'customer' },
    { doc_type: 'shipping_bill', scope: 'international', stage: 'carriage', origin_country: 'IN', uploader: 'transporter' },
    { doc_type: 'let_export_order', scope: 'international', stage: 'carriage', origin_country: 'IN', uploader: 'transporter' },
    { doc_type: 'bill_of_entry', scope: 'international', stage: 'release', destination_country: 'IN', uploader: 'transporter' },
    { doc_type: 'gst_invoice', scope: 'all', stage: 'release', origin_country: 'IN', uploader: 'transporter' },
  ],
  cancellation_fee_pct: { before_booking: 0, after_booking: 25, after_origin: 60, after_departure: 100 },
  // Empty lists mean "no restriction"; fill them in to enforce.
  airlines: [],                  // {name, countries?:[], volumetric_divisor?, max_piece_kg?}
  airports: [],                  // {code, max_piece_kg?, handles?:[special], cutoff_hours?}
  provider_eligibility: [],      // {transporter_id, countries?:[], special?:[], licence_expiry?, insurance_expiry?}
  tax_rates: [],                 // {country (origin), pct}
  auto_approve_sourcing: false,  // send complete requests with no special cargo straight to sourcing
  adjustment_auto_approve_max: 0,
  sla_hours: { arrival_overdue: 6, collection_overdue: 48 },
  notification_overrides: [],    // {title (original), new_title?, body?, off?}
};

const QUEUES = {
  new_requests: ['New requests', "status IN ('SUBMITTED','INFO_REQUIRED')"],
  document_holds: ['Document holds', "id IN (SELECT shipment_id FROM af_documents WHERE status IN ('submitted','rejected','expired'))"],
  sourcing: ['Provider sourcing', "status = 'SOURCING'"],
  awaiting_provider: ['Awaiting provider confirmation', "status = 'CUSTOMER_ACCEPTED'"],
  payment_holds: ['Payment and adjustment holds', "status IN ('AWAITING_PAYMENT','AWAITING_ADJUSTMENT')"],
  booking_pending: ['Airline booking pending', "status = 'CONFIRMED'"],
  acceptance_pending: ['Cargo acceptance pending', "status IN ('BOOKED','PICKED_UP','AT_ORIGIN')"],
  in_transit: ['In transit', "status IN ('READY_FOR_CARRIAGE','IN_TRANSIT','ARRIVED')"],
  customs_holds: ['Customs holds', "id IN (SELECT shipment_id FROM af_customs WHERE status NOT IN ('released'))"],
  awaiting_collection: ['Awaiting consignee collection', "status = 'AWAITING_COLLECTION'"],
  delivery_pending: ['Delivery pending', "status IN ('RELEASED','OUT_FOR_DELIVERY','PARTIALLY_DELIVERED')"],
  exceptions: ['Exceptions and claims', "id IN (SELECT shipment_id FROM af_exceptions WHERE status = 'open' UNION SELECT shipment_id FROM af_claims WHERE status = 'open')"],
  finance: ['Finance and settlement', "status = 'DELIVERED' OR id IN (SELECT shipment_id FROM af_charges WHERE status = 'pending')"],
};

module.exports = { NEXT, STATUSES, TERMINAL, canMove, SCOPES, doorOrigin, doorDestination, INCOTERMS, SPECIAL, REVIEW_REQUIRED, DEFAULT_RULES, QUEUES };
