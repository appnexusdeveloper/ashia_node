'use strict';
/** Smart Warehouse Management navigation + per-screen panel configuration (rendered by public/wms/wms.js against /admin/wms/api). */
const T = (res, title, cols, o = {}) => ({ t: 'table', res, title, cols, ...o });

const SCREENS = {
  'warehouse-dashboard': ['Warehouse Dashboard', 'Live capacity, stock flow, alerts and revenue from the database', [{ t: 'dashboard' }]],
  // 'city', 'capacity' and 'manager' were listed here but none of them are real columns on `warehouses`
  // (the table has country/state/address, area_sqm/available_capacity, and no manager/assignee column at
  // all) — every warehouse showed a permanent "—" in those columns no matter what was entered at
  // registration. Swapped for columns that actually exist and carry the same intent: 'country' for a
  // location at a glance, 'area_sqm' for the capacity figure actually captured, and 'contact_person' as the
  // closest real equivalent of a "manager" to show.
  'warehouse-registration': ['Warehouse Registration', 'Register a warehouse (type-specific fields) and approve pending registrations', [{ t: 'wh-form' },
    T('warehouses', 'Pending approval', ['code', 'name', 'wtype', 'country', 'owner_company', 'reg_status'], { filter: { reg_status: 'Pending Approval' }, noCreate: true, status: true })]],
  'warehouse-management': ['Warehouse Management', 'View, edit, archive, filter and change status', [
    T('warehouses', 'Warehouses', ['code', 'name', 'wtype', 'country', 'area_sqm', 'available_capacity', 'contact_person', 'reg_status'], { filters: ['reg_status', 'wtype'], status: true, docs: true, edit: true, del: true })]],
  'warehouse-types': ['Warehouse Types', 'The eight supported warehouse categories and their specific fields', [{ t: 'types' }]],
  'storage-bookings': ['Storage Bookings', 'Request → validation → quote → capacity hold → verified payment → active → closed', [
    T('wms_bookings', 'Storage bookings', ['ref_no', 'customer_id', 'warehouse_id', 'service_model', 'quantity', 'start_date', 'end_date', 'quote_total', 'status'], { noCreate: true, flow: 'booking', filters: ['warehouse_id'] }),
    { t: 'bookingForm' },
    T('wms_claims', 'Claims', ['created_at', 'customer_id', 'kind', 'amount', 'status', 'resolution'], { flow: 'claim' })]],
  'inventory-management': ['Inventory Management', 'Products, SKUs, stock, adjustments, transfers and movement history', [
    T('wms_products', 'Products / SKUs', ['sku', 'name', 'category', 'unit', 'barcode', 'customer_id', 'reorder_level', 'unit_cost'], { edit: true, del: true, history: 'products', image: true }),
    T('wms_stock', 'Stock on hand', ['product_id', 'warehouse_id', 'location_id', 'batch_no', 'serial_no', 'quantity', 'reserved_qty', 'status', 'expiry_date'], { filters: ['status', 'warehouse_id'], noCreate: true, stockOps: true }),
    T('wms_movements', 'Stock movement history', ['created_at', 'type', 'product_id', 'quantity', 'ref_no', 'reason', 'balance_after'], { filters: ['type'], noCreate: true, readOnly: true }),
    T('wms_adjustments', 'Adjustments awaiting second approval', ['created_at', 'stock_id', 'delta', 'reason', 'requested_by', 'status'], { noCreate: true, flow: 'adjustment' }),
    { t: 'lookup' }]],
  'stock-receiving': ['Stock Receiving', 'ASN → gate → inspection → GRN → inventory (13-step workflow)', [{ t: 'workflow', kind: 'receipts' },
    T('wms_discrepancies', 'Receiving discrepancies', ['created_at', 'receipt_id', 'customer_id', 'kind', 'difference', 'status', 'disposition', 'acknowledged_at'], { noCreate: true, flow: 'discrepancy' })]],
  'stock-dispatch': ['Stock Dispatch', 'Reservation → picking → gate pass → dispatch → inventory deduction', [{ t: 'workflow', kind: 'dispatches' },
    T('wms_collectors', 'Authorised collectors', ['name', 'id_number', 'phone', 'customer_id', 'status'], { edit: true, del: true, flow: 'collector' })]],
  'container-management': ['Container Management', 'Registration, yard location, status flow, movement history and storage charges', [
    T('wms_containers', 'Containers', ['container_no', 'size', 'ctype', 'shipping_line', 'status', 'loaded', 'warehouse_id', 'arrival_date', 'storage_charges'], { filters: ['status', 'warehouse_id'], edit: true, del: true, container: true })]],
  'pallet-management': ['Pallet Management', 'Pallet registration, contents, location and history', [
    T('wms_pallets', 'Pallets', ['pallet_code', 'ptype', 'status', 'batch_no', 'warehouse_id', 'location_id', 'customer_id'], { filters: ['status', 'warehouse_id'], edit: true, del: true, pallet: true })]],
  'storage-allocation': ['Storage Allocation', 'Building → Floor → Zone → Aisle → Rack → Shelf → Bin, auto allocation and audited overrides', [
    T('wms_locations', 'Storage hierarchy', ['warehouse_id', 'level', 'code', 'parent_id', 'capacity', 'occupied', 'zone_class', 'restricted', 'status'], { filters: ['warehouse_id', 'level'], edit: true, del: true }),
    { t: 'allocation' },
    T('wms_allocations', 'Allocation history', ['created_at', 'mode', 'product_id', 'location_id', 'quantity', 'reason', 'override_by'], { noCreate: true, readOnly: true })]],
  'warehouse-occupancy': ['Warehouse Occupancy', 'Zone, rack, bin, pallet and container occupancy', [{ t: 'occupancy' }]],
  'temperature-monitoring': ['Temperature Monitoring', 'Sensors, thresholds, history and alerts (device-fed; no simulated data)', [
    T('wms_sensors', 'Sensors', ['sensor_code', 'warehouse_id', 'location_label', 'temp_min', 'temp_max', 'current_temp', 'humidity', 'last_seen_at', 'status'], { edit: true, del: true, sensor: true }),
    T('wms_alerts', 'Alerts', ['created_at', 'kind', 'severity', 'message', 'status'], { filters: ['status', 'kind'], noCreate: true, alertActions: true })]],
  'security-monitoring': ['Security & Monitoring', 'Gate logs, visitors, incidents, restricted areas and unauthorised-access alerts', [
    { t: 'gatePass' },
    T('wms_access_logs', 'Gate entry / exit logs', ['created_at', 'warehouse_id', 'person', 'vehicle_no', 'direction', 'purpose', 'authorised'], { filters: ['direction', 'warehouse_id'] }),
    T('wms_visitors', 'Visitors', ['name', 'company', 'host', 'purpose', 'status', 'check_in', 'check_out'], { edit: true, visitor: true }),
    T('wms_incidents', 'Security incidents', ['created_at', 'title', 'category', 'severity', 'status'], { edit: true, filters: ['status'] }),
    T('wms_restricted_areas', 'Restricted areas', ['name', 'warehouse_id', 'allowed_roles', 'status'], { edit: true, del: true }),
    T('wms_alerts', 'Security alerts', ['created_at', 'kind', 'severity', 'message', 'status'], { filter: { kind: 'unauthorized_access' }, noCreate: true, alertActions: true }),
    { t: 'note', text: 'CCTV: integration-ready only. No camera is connected until WMS_CCTV_URL is configured and a VMS adapter is added.' }]],
  'customer-warehouse-access': ['Customer Warehouse Access', 'Assign customers to warehouses, handle their requests and documents', [
    T('wms_customers', 'Customer ↔ warehouse assignments', ['warehouse_id', 'customer_id', 'status'], { edit: true, del: true }),
    T('wms_requests', 'Customer warehouse requests', ['created_at', 'customer_id', 'kind', 'subject', 'status'], { edit: true, filters: ['status'], noCreate: true }),
    T('wms_documents', 'Warehouse documents', ['created_at', 'doc_type', 'title', 'customer_id', 'ref_type'], { docDownload: true, del: true })]],
  'warehouse-billing': ['Warehouse Billing', 'Pricing rules, charge calculation, invoices (posted to Finance) and payments', [{ t: 'billing' },
    T('wms_pricing', 'Pricing rules', ['name', 'warehouse_id', 'customer_id', 'charge_type', 'basis', 'rate', 'tax_pct', 'discount_pct', 'active'], { edit: true, del: true }),
    T('wms_invoices', 'Invoices', ['number', 'customer_id', 'warehouse_id', 'period_start', 'period_end', 'total', 'paid', 'status'], { noCreate: true, invoice: true, filters: ['status'] }),
    { t: 'settle' },
    T('wms_settlements', 'Partner settlements', ['warehouse_id', 'period_start', 'period_end', 'gross', 'margin', 'payable', 'status'], { noCreate: true, flow: 'settlement' })]],
  'iot-device-management': ['IoT & Device Management', 'Device registry, health, logs and provider integration status', [{ t: 'integrations' },
    T('wms_devices', 'Devices', ['device_code', 'dtype', 'manufacturer', 'model', 'warehouse_id', 'connectivity', 'health', 'last_seen_at'], { edit: true, del: true, device: true, filters: ['dtype', 'connectivity'], deviceReg: true })]],
  'gps-equipment-tracking': ['GPS & Equipment Tracking', 'Containers, vehicles and equipment with geofences (requires a connected GPS provider for live data)', [{ t: 'tracking' },
    T('wms_equipment', 'Equipment', ['code', 'name', 'etype', 'warehouse_id', 'status', 'last_tracked_at'], { edit: true, del: true }),
    T('wms_geofences', 'Geofences', ['name', 'warehouse_id', 'lat', 'lng', 'radius_m', 'active'], { edit: true, del: true })]],
  'reports-analytics': ['Reports & Analytics', 'Filter, print and export (CSV / Excel / PDF)', [{ t: 'reports' }]],
  'warehouse-settings': ['Warehouse Settings', 'Role permissions per module group, audit trail and options', [{ t: 'roles' }, { t: 'fieldperms' },
    { t: 'note', text: 'Workflow policy keys (add under Settings): booking_hold_hours (24), quote_valid_days (7), deposit_pct (100), dual_approval_units (100), block_release_on_overdue (0 = off), restricted_goods (comma-separated words).' },
    T('wms_settings', 'Settings', ['skey', 'svalue'], { edit: true, del: true }),
    T('wms_audit', 'Audit log', ['created_at', 'role', 'action', 'entity', 'entity_id', 'detail'], { noCreate: true, readOnly: true })]],
};

const ICONS = { 'warehouse-dashboard': 'layout-dashboard', 'warehouse-registration': 'file-plus', 'warehouse-management': 'warehouse', 'storage-bookings': 'calendar-check', 'warehouse-types': 'layers', 'inventory-management': 'boxes', 'stock-receiving': 'arrow-down-to-line', 'stock-dispatch': 'arrow-up-from-line', 'container-management': 'container', 'pallet-management': 'package', 'storage-allocation': 'grid-3x3', 'warehouse-occupancy': 'gauge', 'temperature-monitoring': 'thermometer', 'security-monitoring': 'shield', 'customer-warehouse-access': 'users', 'warehouse-billing': 'receipt', 'iot-device-management': 'cpu', 'gps-equipment-tracking': 'map-pin', 'reports-analytics': 'bar-chart-3', 'warehouse-settings': 'settings' };
void ICONS;

const GROUP = { 'warehouse-dashboard': 'warehouse', 'warehouse-registration': 'warehouse', 'warehouse-management': 'warehouse', 'storage-bookings': 'warehouse', 'warehouse-types': 'warehouse', 'inventory-management': 'inventory', 'stock-receiving': 'receiving', 'stock-dispatch': 'dispatch', 'container-management': 'containers', 'pallet-management': 'pallets', 'storage-allocation': 'storage', 'warehouse-occupancy': 'storage', 'temperature-monitoring': 'monitoring', 'security-monitoring': 'security', 'customer-warehouse-access': 'warehouse', 'warehouse-billing': 'billing', 'iot-device-management': 'devices', 'gps-equipment-tracking': 'monitoring', 'reports-analytics': 'reports', 'warehouse-settings': 'settings' };
module.exports = {
  group: (slug) => GROUP[slug],
  module() {
    const screens = {};
    for (const [k, [title, desc]] of Object.entries(SCREENS)) screens[k] = { title, desc, blocks: [], actions: [] };
    return { title: 'Smart Warehouse Management', icon: 'warehouse', screens, color: 'blue' };
  },
  panels(slug) { return SCREENS[slug] ? SCREENS[slug][2] : []; },
};
