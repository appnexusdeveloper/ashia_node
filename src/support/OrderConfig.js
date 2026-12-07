'use strict';
/** Configurable business rules for Import/Export (trade) orders and business transport orders. Add a category/stage here - no code elsewhere changes.
 *  Regulatory requirements (permits, documents) are configuration for the applicable jurisdiction, not a statement of legal compliance. */

const F = (n, l, t = 'text', extra = {}) => ({ n, l, t, ...extra });
const DOCS = {
  commercial_invoice: 'Commercial Invoice', packing_list: 'Packing List', bill_of_lading: 'Bill of Lading', air_waybill: 'Air Waybill', certificate_of_origin: 'Certificate of Origin',
  import_license: 'Import License', insurance_certificate: 'Insurance Certificate', customs_declaration: 'Customs Declaration', inspection_certificate: 'Inspection Certificate',
  export_declaration: 'Export Declaration', purchase_order: 'Purchase Order', shipping_instructions: 'Shipping Instructions', export_license: 'Export Licence', shipping_bill: 'Shipping Bill', ownership_document: 'Ownership / Title Document', agricultural_certificate: 'Agricultural / Phytosanitary Certificate', other: 'Other supporting document',
};
const DOC_STATUS = ['Pending', 'Submitted', 'Under Review', 'Approved', 'Rejected', 'Additional Information Required'];
const METHODS = { sea: 'Sea Freight', air: 'Air Freight', road: 'Road Transportation', warehousing: 'Warehousing', forwarding: 'Freight Forwarding' };

/** Customer / cargo categories: fields shown, documents required, transport methods allowed. Only the relevant fields are asked. */
const TRADE_CATEGORIES = {
  individual: { label: 'Individual importer / exporter', fields: [F('description', 'Goods description', 'text', { req: 1 }), F('item_count', 'Number of items', 'number')], docs: ['commercial_invoice', 'packing_list'], methods: ['sea', 'air', 'road', 'forwarding'] },
  fmcg: { label: 'FMCG', fields: [F('product_category', 'Product category', 'text', { req: 1 }), F('brand', 'Brand'), F('packaging', 'Packaging'), F('batch_info', 'Batch information')], docs: ['commercial_invoice', 'packing_list', 'certificate_of_origin'], methods: ['sea', 'air', 'road', 'warehousing', 'forwarding'] },
  electronics: { label: 'Electronics', fields: [F('product_category', 'Product category', 'text', { req: 1 }), F('description', 'Product description', 'text', { req: 1 }), F('country_of_origin', 'Country of origin', 'text', { req: 1 })], docs: ['commercial_invoice', 'packing_list'], methods: ['sea', 'air', 'forwarding', 'warehousing'], hsRequired: true },
  vehicle: { label: 'Cars', fields: [F('vehicle_type', 'Vehicle type', 'text', { req: 1 }), F('manufacturer', 'Manufacturer', 'text', { req: 1 }), F('model', 'Model', 'text', { req: 1 }), F('serial_no', 'VIN / serial number', 'text', { req: 1 }), F('dimensions', 'Dimensions (LxWxH)')], docs: ['commercial_invoice', 'ownership_document'], methods: ['sea', 'road', 'forwarding'] },
  machinery: { label: 'Heavy machinery', fields: [F('vehicle_type', 'Machinery type', 'text', { req: 1 }), F('manufacturer', 'Manufacturer', 'text', { req: 1 }), F('model', 'Model', 'text', { req: 1 }), F('serial_no', 'Serial number', 'text', { req: 1 }), F('dimensions', 'Dimensions (LxWxH)')], docs: ['commercial_invoice', 'packing_list', 'ownership_document'], methods: ['sea', 'road', 'forwarding'] },
  agricultural: { label: 'Agricultural commodity', fields: [F('commodity_type', 'Commodity type', 'text', { req: 1 }), F('packaging', 'Packaging type', 'text', { req: 1 })], docs: ['commercial_invoice', 'packing_list', 'agricultural_certificate', 'inspection_certificate'], methods: ['sea', 'air', 'road', 'warehousing', 'forwarding'] },
  general: { label: 'General import / export business', fields: [F('description', 'Goods description', 'text', { req: 1 })], docs: ['commercial_invoice', 'packing_list'], methods: ['sea', 'air', 'road', 'warehousing', 'forwarding'] },
  forwarding: { label: 'International freight forwarding customer', fields: [F('description', 'Cargo description', 'text', { req: 1 }), F('carrier_preference', 'Carrier preference')], docs: ['commercial_invoice', 'packing_list'], methods: ['sea', 'air', 'forwarding'] },
};
/** Extra documents by direction/method (added to the category's list). */
const EXTRA_DOCS = { import: { sea: ['bill_of_lading'], air: ['air_waybill'], all: ['import_license'] }, export: { sea: ['bill_of_lading'], air: ['air_waybill'], all: ['export_declaration'] } };
function requiredTradeDocs(direction, category, method) {
  const set = new Set((TRADE_CATEGORIES[category] || TRADE_CATEGORIES.general).docs); const x = EXTRA_DOCS[direction] || {};
  for (const d of [...(x[method] || []), ...(x.all || [])]) set.add(d); return [...set];
}

const IMPORT_STAGES = ['Import Order Created', 'Import Request Submitted', 'Document Verification', 'Import Order Approved', 'Freight Booking', 'Cargo Pickup', 'Origin Warehouse Receiving', 'Packaging and Container Handling', 'Export Country Customs Processing', 'Shipment Dispatched', 'International Transit', 'Destination Port Arrival', 'Import Customs Declaration', 'Customs Clearance', 'Destination Warehouse Receiving', 'Final Transportation', 'Delivered', 'Completed'];
const EXPORT_STAGES = ['Export Order Created', 'Export Request Submitted', 'Document Verification', 'Export Order Approved', 'Freight Quotation', 'Quotation Accepted', 'Cargo Pickup Scheduled', 'Cargo Collected', 'Warehouse Receiving', 'Cargo Inspection', 'Packaging Completed', 'Container Allocation', 'Cargo Loading', 'Export Customs Declaration', 'Customs Processing', 'Export Customs Cleared', 'Shipment Dispatched', 'International Transit', 'Destination Arrival', 'Import Customs Processing', 'Customs Clearance', 'Final Transportation', 'Delivered', 'Completed'];
/** Stage -> gate rule checked before entering it. */
const TRADE_GATES = {
  'Import Order Approved': 'docs_approved', 'Export Order Approved': 'docs_approved', 'Freight Booking': 'quote_accepted', 'Freight Quotation': 'quote_exists', 'Quotation Accepted': 'quote_accepted', 'Cargo Loading': 'container',
  'Shipment Dispatched': 'dispatch', 'Customs Clearance': 'customs_cleared:import', 'Export Customs Cleared': 'customs_cleared:export', Delivered: 'delivery', Completed: 'delivered',
};

/** Business transport categories on one engine: stages, gates and vehicle rules differ by configuration only. */
const TC = (label, stages, o = {}) => ({ label, stages, fields: [], gates: {}, ...o });
const TRANSPORT_CATEGORIES = {
  fuel_regional: TC('Regional fuel transportation', ['Customer Request', 'Order Approval', 'Fuel Quantity Confirmation', 'Tanker Allocation', 'Driver Assignment', 'Depot Loading', 'Dispatch', 'Transit', 'Delivery', 'Quantity Confirmation', 'Payment', 'Completed'], {
    fuel: true, fields: [F('fuel_type', 'Fuel type', 'select', { req: 1, opts: ['Diesel', 'Petrol', 'Kerosene', 'Jet A1', 'LPG'] }), F('loading_location', 'Loading depot', 'text', { req: 1 }), F('tanker_capacity', 'Tanker capacity needed (L)', 'number'), F('permits', 'Permit / document references')],
    gates: { 'Fuel Quantity Confirmation': 'quantity', 'Tanker Allocation': 'vehicle', 'Driver Assignment': 'driver', 'Depot Loading': 'loaded', Dispatch: 'trip_dispatched', Delivery: 'any_delivery', 'Quantity Confirmation': 'full_delivery', Payment: 'amount', Completed: 'paid_full' }, quantityRequired: true }),
  fuel_city: TC('In-city fuel transportation', ['Customer Request', 'Order Confirmation', 'Local Tanker Allocation', 'Driver Assignment', 'Loading', 'Dispatch', 'Local Delivery', 'Delivery Confirmation', 'Payment', 'Completed'], {
    fuel: true, fields: [F('fuel_type', 'Fuel type', 'select', { req: 1, opts: ['Diesel', 'Petrol', 'Kerosene', 'LPG'] }), F('loading_location', 'Pickup depot', 'text', { req: 1 })],
    gates: { 'Local Tanker Allocation': 'vehicle', 'Driver Assignment': 'driver', Loading: 'loaded', Dispatch: 'trip_dispatched', 'Local Delivery': 'any_delivery', 'Delivery Confirmation': 'full_delivery', Payment: 'amount', Completed: 'paid_full' }, quantityRequired: true }),
  commodity_regional: TC('Regional commodity transportation', ['Customer Request', 'Cargo Details', 'Quotation', 'Booking Approval', 'Vehicle/Container Allocation', 'Loading', 'Dispatch', 'Transit', 'Unloading', 'Delivery Confirmation', 'Payment', 'Completed'], {
    fields: [F('commodity_type', 'Commodity type', 'select', { req: 1, opts: ['Agricultural commodities', 'Food grains', 'Raw materials', 'Industrial commodities', 'General bulk cargo'] }), F('packaging', 'Packaging type'), F('vehicle_required', 'Vehicle / container required')],
    gates: { Quotation: 'amount', 'Vehicle/Container Allocation': 'vehicle', Loading: 'driver', Dispatch: 'trip_dispatched', Unloading: 'any_delivery', 'Delivery Confirmation': 'full_delivery', Payment: 'amount', Completed: 'paid_full' }, quantityRequired: true }),
  commodity_international: TC('International commodity transportation', ['Customer Request', 'Cargo Details', 'Quotation', 'Booking Approval', 'Vehicle/Container Allocation', 'Loading', 'Dispatch', 'Transit', 'Unloading', 'Delivery Confirmation', 'Payment', 'Completed'], {
    international: true, fields: [F('commodity_type', 'Commodity type', 'select', { req: 1, opts: ['Agricultural commodities', 'Food grains', 'Raw materials', 'Industrial commodities', 'General bulk cargo'] }), F('destination_country', 'Destination country', 'text', { req: 1 }), F('origin_country', 'Origin country', 'text', { req: 1 }), F('method', 'Transport method', 'select', { req: 1, opts: ['sea', 'air', 'road'] })],
    gates: { Quotation: 'amount', 'Vehicle/Container Allocation': 'trade_linked', Dispatch: 'trade_dispatched', Unloading: 'trade_delivered', 'Delivery Confirmation': 'trade_delivered', Payment: 'amount', Completed: 'paid_full' }, quantityRequired: true }),
  construction: TC('Construction material transportation', ['Customer Request', 'Material Confirmation', 'Quotation', 'Vehicle Allocation', 'Loading', 'Dispatch', 'Site Delivery', 'Quantity Confirmation', 'Partial or Full Delivery', 'Payment', 'Completed'], {
    fields: [F('material', 'Material category', 'select', { req: 1, opts: ['Cement', 'Sand', 'Bricks', 'Steel', 'Aggregates', 'Stone', 'Tiles', 'Pipes', 'Other'] }), F('vehicle_type', 'Vehicle type', 'select', { opts: ['Mini truck', 'Pickup truck', 'Light commercial vehicle', 'Heavy truck', 'Tipper', 'Trailer', 'Other'] }), F('unloading', 'Unloading requirements')],
    gates: { Quotation: 'amount', 'Vehicle Allocation': 'vehicle', Loading: 'driver', Dispatch: 'trip_dispatched', 'Site Delivery': 'any_delivery', 'Quantity Confirmation': 'any_delivery', 'Partial or Full Delivery': 'any_delivery', Payment: 'full_delivery', Completed: 'paid_full' }, quantityRequired: true, partial: true }),
  cash: TC('Individual cash transaction', ['Customer Request', 'Transportation Charges', 'Payment Recording', 'Vehicle Assignment', 'Pickup', 'Transit', 'Delivery', 'Receipt', 'Completed'], {
    fields: [F('cargo_description', 'Cargo description', 'text', { req: 1 })], gates: { 'Transportation Charges': 'amount', 'Payment Recording': 'some_payment', 'Vehicle Assignment': 'vehicle', Pickup: 'driver', Transit: 'trip_dispatched', Delivery: 'any_delivery', Receipt: 'receipt', Completed: 'paid_full' }, quantityRequired: false }),
};
const BUSINESS_TYPES = { fuel_company: 'Fuel company', fuel_distributor: 'Fuel distributor', fuel_retailer: 'Fuel retailer', commodity_business: 'Commodity business', commodity_trader: 'Commodity trader', construction_company: 'Construction company', building_supplier: 'Building material supplier', individual: 'Individual cash customer' };
/** Which business types may book which transport categories (configurable). */
const ALLOWED = { fuel_company: ['fuel_regional', 'fuel_city'], fuel_distributor: ['fuel_regional', 'fuel_city'], fuel_retailer: ['fuel_city', 'fuel_regional'], commodity_business: ['commodity_regional', 'commodity_international'], commodity_trader: ['commodity_regional', 'commodity_international'], construction_company: ['construction'], building_supplier: ['construction'], individual: ['cash'] };

module.exports = { DOCS, DOC_STATUS, METHODS, TRADE_CATEGORIES, requiredTradeDocs, IMPORT_STAGES, EXPORT_STAGES, TRADE_GATES, TRANSPORT_CATEGORIES, BUSINESS_TYPES, ALLOWED };
