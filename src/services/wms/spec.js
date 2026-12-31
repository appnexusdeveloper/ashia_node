'use strict';
/**
 * Smart WMS — single source of truth for tables, fields, enums and permission groups.
 * Column DSL: "name:type[!][=default]"  types: s string, t text, i int, d decimal(14,2), f double, b bool, dt datetime, da date, j json(text), @table FK.
 * `!` = required (validated by the API). Every table also gets id, created_at, updated_at, deleted_at (soft archive).
 * `wt` = warehouse types the field is relevant for (UI shows only those; others hidden).
 */
const WTYPES = {
  normal: 'Normal Storage Warehouse', bonded: 'Bonded Warehouse', container_yard: 'Container Yard', vehicle: 'Car & Heavy Machinery Storage',
  fmcg: 'FMCG & Pallet Storage', electronics: 'Electronics Storage', agri: 'Agricultural Commodity Storage', cold: 'Temperature-Controlled Storage',
};
const REG = ['Pending Approval', 'Approved', 'Active', 'Inactive', 'Suspended'];
const STOCK_STATUS = ['Available', 'Reserved', 'On Hold', 'Damaged', 'Quarantined', 'Expired', 'In Transit'];
const CONTAINER_STATUS = ['Expected', 'Arrived', 'In Yard', 'Loaded', 'Unloaded', 'Ready for Dispatch', 'Dispatched', 'Released'];
const RECEIPT_STAGES = ['ASN Received', 'Inbound Requested', 'Vehicle Arrived', 'Gate Entry', 'Documents Verified', 'Goods Unloaded', 'Quantity Verified', 'Quality Inspected', 'Scanned', 'Storage Allocated', 'Inventory Updated', 'GRN Issued', 'Completed'];
const DISPATCH_STAGES = ['Requested', 'Order Verified', 'Stock Checked', 'Reserved', 'Picking List Generated', 'Picked', 'Packed', 'Quality Verified', 'Dispatch Approved', 'Gate Pass Issued', 'Vehicle Assigned', 'Loaded', 'Dispatched', 'Delivered'];
const LEVELS = ['building', 'floor', 'zone', 'aisle', 'rack', 'shelf', 'bin'];

/** table → { cols, group (permission group), search cols, cust (column holding the customer id for tenant isolation) } */
const T = {
  warehouses: { ext: true, group: 'warehouse', search: ['name', 'code', 'city', 'owner_company'], cols: 'name:s!, code:s, wtype:s!, owner_company:s, contact_person:s, email:s, phone:s, country:s, state:s, address:t, lat:f, lng:f, area_sqm:f, available_capacity:i, floors:i, zones_count:i, facilities:t, operating_hours:s, security_details:t, temp_control:b, reg_status:s=Pending Approval, approved_by:i, details:j, image_url:s' },
  wms_customers: { group: 'warehouse', cols: 'warehouse_id:@warehouses!, customer_id:@customers!, status:s=Active', unique: ['warehouse_id', 'customer_id'], cust: 'customer_id' },
  wms_locations: { group: 'storage', search: ['code', 'level'], cols: 'warehouse_id:@warehouses!, parent_id:i, level:s!, code:s!, path:s, capacity:i=0, occupied:i=0, zone_class:s=normal, temp_min:f, temp_max:f, max_weight:f, restricted:b=0, status:s=Active', unique: ['warehouse_id', 'code'] },
  wms_products: { group: 'inventory', search: ['sku', 'name', 'barcode', 'category'], cust: 'customer_id', cols: 'sku:s!, name:s!, category:s, description:t, image_url:s, barcode:s, qr_code:s, unit:s=pcs, weight:f, length:f, width:f, height:f, customer_id:@customers, reorder_level:i=0, unit_cost:d=0, serial_tracked:b=0, imei_tracked:b=0, warranty_months:i, high_value:b=0, needs_cold:b=0, temp_min:f, temp_max:f, shelf_life_days:i, hazardous:b=0, rotation:s=FIFO', unique: ['sku'] },
  wms_stock: { group: 'inventory', search: ['batch_no', 'lot_no', 'serial_no', 'imei'], cust: 'customer_id', cols: 'product_id:@wms_products!, warehouse_id:@warehouses!, location_id:@wms_locations, customer_id:@customers, batch_no:s, lot_no:s, serial_no:s, imei:s, quantity:i=0, reserved_qty:i=0, status:s=Available, mfg_date:da, expiry_date:da, pallet_id:i, container_id:i, moisture_pct:f, quality_grade:s, condition:s, warranty_until:da, stored_at:dt, released_at:dt, receipt_id:i' },
  wms_movements: { group: 'inventory', search: ['type', 'ref_no'], cust: 'customer_id', cols: 'product_id:@wms_products, stock_id:i, warehouse_id:@warehouses, customer_id:i, type:s!, quantity:i=0, from_location:i, to_location:i, ref_type:s, ref_no:s, reason:s, user_id:i, balance_after:i' },
  wms_receipts: { group: 'receiving', search: ['ref_no', 'supplier', 'po_ref', 'grn_no'], cust: 'customer_id', cols: 'ref_no:s, warehouse_id:@warehouses!, customer_id:@customers, supplier:s!, po_ref:s, asn_ref:s, vehicle_no:s, driver_name:s, container_no:s, container_id:i, stage:s=ASN Received, status:s=Open, inspection:s=Pending, inspection_notes:t, documents_ok:b=0, grn_no:s, expected_at:dt, arrived_at:dt, received_at:dt, expected_total:i=0, received_total:i=0, damaged_total:i=0, booking_id:@bookings, shipment_id:@shipments, transporter_id:@transporters, vehicle_id:@vehicles, driver_id:@drivers, created_by:i' },
  wms_receipt_items: { group: 'receiving', cols: 'receipt_id:@wms_receipts!, product_id:@wms_products!, expected_qty:i!, received_qty:i=0, damaged_qty:i=0, batch_no:s, lot_no:s, serial_no:s, imei:s, mfg_date:da, expiry_date:da, moisture_pct:f, quality_grade:s, condition:s, location_id:i, scanned:b=0' },
  wms_dispatches: { group: 'dispatch', search: ['ref_no', 'order_ref', 'customer_name', 'gate_pass_no'], cust: 'customer_id', cols: 'ref_no:s, warehouse_id:@warehouses!, customer_id:@customers, customer_name:s, order_ref:s, stage:s=Requested, status:s=Open, vehicle_no:s, driver_name:s, driver_phone:s, gate_pass_no:s, dispatched_at:dt, delivery_status:s=Pending, delivered_at:dt, partial:b=0, shipment_id:i, booking_id:@bookings, transporter_id:@transporters, vehicle_id:@vehicles, driver_id:@drivers, created_by:i' },
  wms_dispatch_items: { group: 'dispatch', cols: 'dispatch_id:@wms_dispatches!, product_id:@wms_products!, requested_qty:i!, reserved_qty:i=0, picked_qty:i=0, packed_qty:i=0, dispatch_qty:i=0' },
  wms_reservations: { group: 'dispatch', cols: 'dispatch_item_id:i!, stock_id:i!, quantity:i!, status:s=Active' },
  wms_containers: { group: 'containers', search: ['container_no', 'booking_ref', 'seal_no', 'shipping_line'], cust: 'customer_id', cols: 'container_no:s!, size:s=20ft, ctype:s=Dry, shipping_line:s, booking_ref:s, seal_no:s, condition:s=Good, loaded:b=0, status:s=Expected, arrival_date:dt, departure_date:dt, warehouse_id:@warehouses, customer_id:@customers, yard_location_id:i, lat:f, lng:f, last_tracked_at:dt, release_authorised:b=0, released_by:i, storage_charges:d=0', unique: ['container_no'] },
  wms_container_moves: { group: 'containers', cols: 'container_id:@wms_containers!, event:s!, from_status:s, to_status:s, location_id:i, note:s, user_id:i' },
  wms_pallets: { group: 'pallets', search: ['pallet_code', 'barcode', 'batch_no'], cust: 'customer_id', cols: 'pallet_code:s, barcode:s, qr_code:s, ptype:s=Euro, length:f, width:f, height:f, weight:f, batch_no:s, warehouse_id:@warehouses!, customer_id:@customers, location_id:@wms_locations, status:s=Empty', unique: ['pallet_code'] },
  wms_pallet_items: { group: 'pallets', cols: 'pallet_id:@wms_pallets!, product_id:@wms_products!, stock_id:i, batch_no:s, quantity:i!' },
  wms_allocations: { group: 'storage', cols: 'warehouse_id:@warehouses, stock_id:i, product_id:@wms_products, location_id:@wms_locations, quantity:i, mode:s=auto, reason:s, override_by:i, rule:s' },
  wms_sensors: { group: 'monitoring', search: ['sensor_code', 'location_label'], cols: 'sensor_code:s!, warehouse_id:@warehouses!, location_id:i, location_label:s, device_id:i, temp_min:f, temp_max:f, hum_min:f, hum_max:f, current_temp:f, humidity:f, last_seen_at:dt, status:s=Awaiting Integration, provider:s=none, offline_after_min:i=30', unique: ['sensor_code'] },
  wms_readings: { group: 'monitoring', cols: 'sensor_id:@wms_sensors!, temperature:f, humidity:f, source:s=device, recorded_at:dt!' },
  wms_devices: { group: 'devices', search: ['device_code', 'dtype', 'serial_no'], cols: 'device_code:s!, dtype:s!, manufacturer:s, model:s, serial_no:s, warehouse_id:@warehouses, location_id:i, connectivity:s=Awaiting Integration, provider:s=none, last_seen_at:dt, health:s=Unknown, firmware:s, token_hash:s', unique: ['device_code'] },
  wms_device_logs: { group: 'devices', cols: 'device_id:@wms_devices!, level:s=info, message:s!, payload:t' },
  wms_alerts: { group: 'monitoring', search: ['kind', 'message'], cols: 'warehouse_id:@warehouses, kind:s!, severity:s=warning, ref_type:s, ref_id:i, message:s!, status:s=Open, acknowledged_by:i, acknowledged_at:dt, incident_id:i' },
  wms_access_logs: { group: 'security', search: ['person', 'vehicle_no', 'direction'], cols: 'warehouse_id:@warehouses!, person:s, vehicle_no:s, direction:s!, purpose:s, ref_type:s, ref_id:i, gate:s, authorised:b=1, user_id:i' },
  wms_visitors: { group: 'security', search: ['name', 'company', 'host'], cols: 'warehouse_id:@warehouses!, name:s!, company:s, id_number:s, host:s, purpose:s, badge_no:s, check_in:dt, check_out:dt, status:s=Expected' },
  wms_incidents: { group: 'security', search: ['title', 'category'], cols: 'warehouse_id:@warehouses!, title:s!, category:s=General, severity:s=medium, description:t, status:s=Open, reported_by:i, alert_id:i, resolved_at:dt' },
  wms_restricted_areas: { group: 'security', cols: 'warehouse_id:@warehouses!, location_id:i, name:s!, allowed_roles:s, status:s=Active' },
  wms_pricing: { group: 'billing', search: ['name', 'charge_type'], cust: 'customer_id', cols: 'name:s!, warehouse_id:@warehouses, customer_id:@customers, charge_type:s!, basis:s!, rate:d!, currency:s=XAF, tax_pct:f=0, discount_pct:f=0, min_charge:d=0, active:b=1' },
  wms_invoices: { group: 'billing', search: ['number', 'status'], cust: 'customer_id', cols: 'invoice_id:@invoices, number:s, warehouse_id:@warehouses, customer_id:@customers!, period_start:da, period_end:da, subtotal:d=0, discount:d=0, tax:d=0, total:d=0, paid:d=0, status:s=Unpaid, cycle:s=monthly' },
  wms_invoice_items: { group: 'billing', cols: 'wms_invoice_id:@wms_invoices!, description:s, charge_type:s, quantity:f, unit_price:d, amount:d' },
  wms_documents: { group: 'warehouse', search: ['title', 'doc_type'], cust: 'customer_id', cols: 'warehouse_id:@warehouses, customer_id:@customers, ref_type:s, ref_id:i, doc_type:s, title:s!, file_path:s, mime:s, size:i, uploaded_by:i' },
  wms_audit: { group: 'reports', search: ['action', 'entity'], cols: 'user_id:i, role:s, action:s!, entity:s, entity_id:i, detail:t' },
  wms_geofences: { group: 'monitoring', cols: 'warehouse_id:@warehouses, name:s!, lat:f!, lng:f!, radius_m:i=200, active:b=1' },
  wms_positions: { group: 'monitoring', cols: 'asset_type:s!, asset_id:i!, lat:f!, lng:f!, source:s=device, recorded_at:dt!, inside_fence:b' },
  wms_equipment: { group: 'monitoring', search: ['name', 'code'], cols: 'code:s!, name:s!, etype:s, warehouse_id:@warehouses, device_id:i, status:s=Idle, lat:f, lng:f, last_tracked_at:dt', unique: ['code'] },
  wms_requests: { group: 'warehouse', search: ['kind', 'subject'], cust: 'customer_id', cols: 'customer_id:@customers!, warehouse_id:@warehouses, kind:s!, subject:s!, details:t, status:s=Pending, handled_by:i' },
  wms_role_perms: { group: 'settings', cols: 'role:s!, grp:s!, level:s=r', unique: ['role', 'grp'] },
  wms_settings: { group: 'settings', cols: 'skey:s!, svalue:t', unique: ['skey'] },
};

/**
 * Workflow tables added after the first WMS release (storage bookings, release controls, claims, settlement).
 * `v2` keeps the original WMS migration from creating them; migration 000157 does.
 */
const V2 = {
  wms_bookings: { group: 'warehouse', search: ['ref_no', 'status', 'goods'], cust: 'customer_id', cols: 'ref_no:s, warehouse_id:@warehouses!, customer_id:@customers!, core_booking_id:@bookings, service_model:s!, goods:t!, quantity:i!, weight:f, declared_value:d, start_date:da!, end_date:da!, needs_cold:b=0, pickup_required:b=0, status:s=SUBMITTED, reasons:t, quote:j, quote_version:i=0, quote_total:d=0, currency:s=XAF, quote_expires_at:dt, hold_expires_at:dt, accepted_at:dt, payment_ref:s, payment_status:s, amount_paid:d=0, amount_applied:d=0, amount_refunded:d=0, confirmed_at:dt, closed_at:dt, created_by:i' },
  wms_booking_events: { group: 'warehouse', cols: 'booking_id:@wms_bookings!, from_status:s, to_status:s!, note:t, user_id:i' },
  wms_payments: { group: 'billing', search: ['gateway_ref', 'status'], cust: 'customer_id', cols: 'booking_id:@wms_bookings!, customer_id:@customers, gateway_ref:s!, amount:d!, currency:s=XAF, method:s, status:s=PENDING, source:s, verified_by:i', unique: ['gateway_ref'] },
  wms_collectors: { group: 'dispatch', search: ['name', 'id_number'], cust: 'customer_id', cols: 'customer_id:@customers!, name:s!, id_number:s!, phone:s, status:s=Pending, verified_by:i' },
  wms_discrepancies: { group: 'receiving', search: ['kind', 'status'], cust: 'customer_id', cols: 'receipt_id:@wms_receipts!, receipt_item_id:i, warehouse_id:@warehouses, customer_id:@customers, kind:s!, expected_qty:i, actual_qty:i, difference:i, status:s=Open, disposition:s, note:t, acknowledged_at:dt, resolved_by:i' },
  wms_adjustments: { group: 'inventory', search: ['reason', 'status'], cols: 'stock_id:i!, delta:i!, reason:s!, status:s=Pending, requested_by:i, decided_by:i, decided_at:dt' },
  wms_claims: { group: 'warehouse', search: ['kind', 'status'], cust: 'customer_id', cols: 'customer_id:@customers!, warehouse_id:@warehouses, booking_id:i, kind:s!, description:t!, amount:d=0, status:s=OPEN, resolution:t, handled_by:i' },
  wms_settlements: { group: 'billing', search: ['status'], cols: 'warehouse_id:@warehouses!, period_start:da!, period_end:da!, gross:d=0, margin_pct:f!, margin:d=0, payable:d=0, status:s=CALCULATED, calculated_by:i, approved_by:i, note:t' },
};
for (const t of Object.values(V2)) t.v2 = true;
Object.assign(T, V2);
/** Columns added to first-release tables by migration 000157. */
const ADDED = { wms_receipts: ['storage_booking_id:i'], wms_dispatches: ['collector_id:i', 'release_code_hash:s'], wms_stock: ['hold_reason:s'] };
/** Columns added by migration 000158. */
const ADDED2 = { wms_pricing: ['free_days:i=0', 'min_days:i=0'], wms_invoices: ['credited:d=0', 'dispute_status:s', 'dispute_reason:t'], wms_dispatches: ['delivered_to:s', 'delivery_note:t'] };
for (const set of [ADDED, ADDED2]) for (const [k, c] of Object.entries(set)) T[k].cols += ', ' + c.join(', ');

/** Warehouse-type specific registration/detail fields (shown only for that type; stored in warehouses.details JSON). */
const TYPE_FIELDS = {
  normal: [['storage_classes', 'Storage classes'], ['racking_type', 'Racking type']],
  bonded: [['customs_licence_no', 'Customs licence no.'], ['customs_office', 'Customs office'], ['duty_regime', 'Duty/tax regime'], ['release_authoriser', 'Goods-release authoriser'], ['bond_expiry', 'Bond licence expiry (YYYY-MM-DD)']],
  container_yard: [['yard_slots', 'Yard slots (TEU)'], ['reefer_plugs', 'Reefer plugs'], ['crane_equipment', 'Handling equipment']],
  vehicle: [['parking_bays', 'Parking bays'], ['heavy_bays', 'Heavy-machinery bays'], ['inspection_bay', 'Condition-inspection bay (yes/no)']],
  fmcg: [['rotation_policy', 'Rotation policy (FIFO/FEFO)'], ['pallet_positions', 'Pallet positions'], ['scanning', 'Barcode/QR scanning']],
  electronics: [['vault_zones', 'Secure/vault zones'], ['serial_tracking', 'Serial/IMEI tracking'], ['insurance_value', 'Insured value']],
  agri: [['silo_count', 'Silos/bays'], ['fumigation', 'Fumigation schedule'], ['moisture_limit_pct', 'Max moisture %']],
  cold: [['temp_range_min', 'Min °C'], ['temp_range_max', 'Max °C'], ['humidity_range', 'Humidity range %'], ['compliance_cert', 'Cold-chain certificate']],
};

/** Permission groups and default role matrix (r = read, w = read+write, a = all incl. delete). */
const GROUPS = ['warehouse', 'inventory', 'receiving', 'dispatch', 'containers', 'pallets', 'storage', 'monitoring', 'security', 'billing', 'devices', 'reports', 'settings'];
const ex = (lvl, over) => Object.fromEntries(GROUPS.map((g) => [g, over[g] || lvl]));
const ROLES = {
  super_admin: 'a*', warehouse_admin: 'a*', warehouse_manager: ex('w', { billing: 'r', settings: 'r', warehouse: 'a', security: 'w' }),
  inventory_manager: { inventory: 'a', storage: 'w', receiving: 'r', dispatch: 'r', pallets: 'w', containers: 'r', reports: 'r', warehouse: 'r' },
  warehouse_operator: { inventory: 'w', storage: 'w', pallets: 'w', containers: 'w', receiving: 'w', dispatch: 'w', warehouse: 'r', monitoring: 'r' },
  receiving_staff: { receiving: 'w', inventory: 'r', storage: 'r', pallets: 'w', containers: 'w', warehouse: 'r' },
  dispatch_staff: { dispatch: 'w', inventory: 'r', storage: 'r', pallets: 'r', containers: 'w', warehouse: 'r' },
  security_personnel: { security: 'a', monitoring: 'r', warehouse: 'r', devices: 'r' },
  finance_billing: { billing: 'a', reports: 'r', warehouse: 'r' },
  finance_manager: { billing: 'a', reports: 'r', warehouse: 'r' },
  operations_manager: ex('w', { billing: 'r', settings: 'r' }),
  viewer: 'r*', auditor: 'r*',
};

function parse(cols) {
  return cols.split(',').map((s) => s.trim()).filter(Boolean).map((c) => {
    const m = /^(\w+):(@?\w+)(!)?(?:=(.*))?$/.exec(c);
    if (!m) throw new Error('bad column spec ' + c);
    return { name: m[1], type: m[2], required: !!m[3], def: m[4] };
  });
}
for (const [k, t] of Object.entries(T)) { t.name = k; t.fields = parse(t.cols); }

module.exports = { ADDED2, ADDED, T, WTYPES, REG, STOCK_STATUS, CONTAINER_STATUS, RECEIPT_STAGES, DISPATCH_STAGES, LEVELS, TYPE_FIELDS, GROUPS, ROLES };
