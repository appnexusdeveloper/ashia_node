'use strict';
/**
 * International Freight: single source of truth for resources (tables, fields, statuses, status flows).
 * Used by the migration (tables), the service (CRUD/validation) and the UI (/meta -> dynamic forms).
 * Field: { k, l (label), t (text|textarea|number|int|date|datetime|select|ref|tags|bool), req, o (options), ref (resource key), uniq, ro, list }
 */
const F = (k, l, t = 'text', x = {}) => ({ k, l, t, ...x });
const MODES = ['Road Freight', 'Rail Freight', 'Sea Freight', 'Air Freight', 'Multimodal Freight'];
const ACTIVE = ['Active', 'Inactive'];

const R = {
  countries: {
    table: 'countries', prefix: 'CTRY', label: 'name', search: ['name', 'iso2', 'iso3', 'ref'], perm: 'countries', noDelete: true, statusField: 'status',
    fields: [F('name', 'Country Name', 'text', { req: 1, list: 1 }), F('iso2', 'ISO Alpha-2', 'text', { req: 1, uniq: 1, list: 1 }), F('iso3', 'ISO Alpha-3', 'text', { req: 1, uniq: 1 }),
      F('dial_code', 'Dialling Code'), F('currency', 'Currency'), F('currency_code', 'Currency Code'), F('languages', 'Official Languages'), F('timezone', 'Time Zone'),
      F('trade_region', 'Trade Region', 'select', { o: ['Central Africa (CEMAC)', 'Africa (other)', 'West Africa (ECOWAS)', 'East Africa (EAC)', 'Southern Africa (SADC)', 'North Africa', 'Europe', 'Asia', 'Middle East', 'North America', 'South America', 'Oceania'], list: 1 }),
      F('operating_registration', 'Operating for transporter registration', 'bool', { def: 0 }), F('landlocked', 'Landlocked (no seaport)', 'bool', { def: 0 }), F('gateway_countries', 'Gateway Countries for Sea Freight (ISO2, comma-separated, e.g. CM,NG)'),
      F('status', 'Status', 'select', { o: ACTIVE, def: 'Active', list: 1 }), F('customs_authority', 'Customs Authority Information', 'textarea'),
      F('import_requirements', 'Import Documentation Requirements', 'textarea'), F('export_requirements', 'Export Documentation Requirements', 'textarea'),
      F('restricted_goods', 'Restricted Goods Information', 'textarea'), F('compliance_notes', 'Special Compliance Requirements', 'textarea')],
  },
  requirements: {
    table: 'country_customs_requirements', prefix: 'CRQ', label: 'document_type', perm: 'countries', search: ['document_type', 'cargo_type'],
    fields: [F('country_id', 'Country', 'ref', { ref: 'countries', req: 1, list: 1 }), F('declaration_type', 'Declaration Type', 'select', { o: ['Import', 'Export', 'Transit'], req: 1, list: 1 }),
      F('cargo_type', 'Cargo Type (blank = all)'), F('document_type', 'Document', 'select', { o: ['Commercial Invoice', 'Packing List', 'Certificate of Origin', 'Bill of Lading', 'Air Waybill', 'Customs Declaration', 'Export Permit', 'Import Permit', 'Insurance Document', 'Supporting Document'], req: 1, list: 1 }),
      F('mandatory', 'Mandatory', 'bool', { def: 1 }), F('notes', 'Notes', 'textarea')],
  },
  ports: {
    table: 'sea_ports', prefix: 'PORT', label: 'name', perm: 'sea', search: ['name', 'port_code', 'city'],
    fields: [F('name', 'Port Name', 'text', { req: 1, list: 1 }), F('port_code', 'Port Code (UN/LOCODE)', 'text', { req: 1, uniq: 1, list: 1 }), F('country_id', 'Country', 'ref', { ref: 'countries', req: 1, list: 1 }), F('city', 'Port Location / City', 'text', { list: 1 }),
      F('port_type', 'Port Type', 'select', { o: ['Seaport', 'River Port', 'Dry Port', 'Container Terminal', 'Bulk Terminal'], def: 'Seaport' }), F('status', 'Operating Status', 'select', { o: ['Operational', 'Congested', 'Restricted', 'Closed'], def: 'Operational', list: 1 }),
      F('capabilities', 'Handling Capabilities', 'tags'), F('contact', 'Contact Information', 'textarea')],
  },
  airports: {
    table: 'airports', prefix: 'APT', label: 'name', perm: 'air', search: ['name', 'iata_code', 'icao_code', 'city'],
    fields: [F('name', 'Airport Name', 'text', { req: 1, list: 1 }), F('iata_code', 'IATA Code', 'text', { req: 1, uniq: 1, list: 1 }), F('icao_code', 'ICAO Code'), F('country_id', 'Country', 'ref', { ref: 'countries', req: 1, list: 1 }), F('city', 'City', 'text', { list: 1 }),
      F('cargo_capable', 'Cargo Capable', 'bool', { def: 1 }), F('status', 'Status', 'select', { o: ['Operational', 'Restricted', 'Closed'], def: 'Operational', list: 1 }), F('contact', 'Contact', 'textarea')],
  },
  routes: {
    table: 'international_routes', prefix: 'RTE', label: 'name', perm: 'routes', search: ['name', 'ref', 'origin_city', 'destination_city'], statusField: 'status', history: 1,
    fields: [F('name', 'Route Name', 'text', { req: 1, list: 1 }), F('origin_country_id', 'Origin Country', 'ref', { ref: 'countries', req: 1, list: 1 }), F('origin_city', 'Origin City', 'text', { req: 1 }), F('origin_location', 'Origin Location'),
      F('origin_port_id', 'Origin Port', 'ref', { ref: 'ports' }), F('origin_airport_id', 'Origin Airport', 'ref', { ref: 'airports' }),
      F('destination_country_id', 'Destination Country', 'ref', { ref: 'countries', req: 1, list: 1 }), F('destination_city', 'Destination City', 'text', { req: 1 }), F('destination_location', 'Destination Location'),
      F('destination_port_id', 'Destination Port', 'ref', { ref: 'ports' }), F('destination_airport_id', 'Destination Airport', 'ref', { ref: 'airports' }),
      F('mode', 'Transport Mode', 'select', { o: MODES, req: 1, list: 1 }), F('transit_countries', 'Transit Countries', 'multiref', { ref: 'countries', virtual: 1 }), F('border_points', 'Border Crossing Points', 'tags', { virtual: 1 }),
      F('permits', 'Required Permits', 'tags', { virtual: 1 }),
      F('distance_km', 'Estimated Distance (km)', 'number'), F('transit_days', 'Estimated Transit (days)', 'number', { list: 1 }),
      F('estimate_source', 'Estimate Source', 'select', { o: ['Manual estimate', 'Verified (routing provider)', 'Verified (carrier schedule)'], def: 'Manual estimate' }),
      F('route_type', 'Route Type', 'select', { o: ['Direct', 'Transit', 'Multimodal', 'Corridor'], def: 'Direct' }), F('restrictions', 'Route Restrictions', 'textarea'),
      F('status', 'Status', 'select', { o: ['Active', 'Inactive', 'Draft'], def: 'Draft', list: 1 }), F('remarks', 'Remarks', 'textarea')],
  },
  multi_routes: {
    table: 'international_multi_leg_routes', prefix: 'MLR', label: 'ref', perm: 'multileg', search: ['ref'], statusField: 'status',
    fields: [F('shipment_id', 'Shipment', 'ref', { ref: 'shipments', req: 1, list: 1 }), F('booking_id', 'Booking', 'ref', { ref: 'bookings', list: 1 }), F('route_id', 'Corridor (optional)', 'ref', { ref: 'routes' }),
      F('origin_country_id', 'Origin Country', 'ref', { ref: 'countries', req: 1, list: 1 }), F('destination_country_id', 'Destination Country', 'ref', { ref: 'countries', req: 1, list: 1 }),
      F('route_type', 'Route Type', 'select', { o: ['Multimodal', 'Road-Sea-Road', 'Road-Air-Road', 'Road Only', 'Custom'], def: 'Multimodal' }),
      F('status', 'Route Status', 'select', { o: ['Draft', 'Planned', 'In Progress', 'Completed', 'Cancelled'], def: 'Draft', list: 1 }),
      F('legs_count', 'Total Legs', 'int', { ro: 1, list: 1 }), F('total_hours', 'Total Est. Transit (h)', 'number', { ro: 1, list: 1 })],
  },
  borders: {
    table: 'international_border_crossings', prefix: 'BRD', label: 'ref', perm: 'borders', search: ['ref', 'checkpoint', 'vehicle_reg', 'permit_no'], statusField: 'status',
    flow: {
      'Upcoming': ['Approaching Border', 'Delayed', 'On Hold'], 'Approaching Border': ['Arrived at Border', 'Delayed', 'On Hold'], 'Arrived at Border': ['Inspection Pending', 'Documents Pending', 'Delayed', 'On Hold'],
      'Inspection Pending': ['Under Inspection', 'Delayed', 'On Hold'], 'Under Inspection': ['Cleared', 'Documents Pending', 'Rejected', 'On Hold', 'Delayed'], 'Documents Pending': ['Inspection Pending', 'Under Inspection', 'Rejected', 'On Hold'],
      'Cleared': ['Crossing Completed', 'On Hold'], 'Delayed': ['Approaching Border', 'Arrived at Border', 'Inspection Pending', 'Under Inspection', 'Cleared', 'On Hold'], 'On Hold': ['Approaching Border', 'Arrived at Border', 'Inspection Pending', 'Under Inspection', 'Rejected'],
      'Rejected': [], 'Crossing Completed': [],
    },
    fields: [F('shipment_id', 'Shipment', 'ref', { ref: 'shipments', req: 1, list: 1 }), F('route_id', 'Route', 'ref', { ref: 'routes' }), F('leg_id', 'Route Leg', 'ref', { ref: 'legs' }),
      F('origin_country_id', 'Origin Country', 'ref', { ref: 'countries' }), F('destination_country_id', 'Destination Country', 'ref', { ref: 'countries' }), F('transit_country_id', 'Border Country (crossing into)', 'ref', { ref: 'countries', req: 1, list: 1 }),
      F('checkpoint', 'Border Checkpoint', 'text', { req: 1, list: 1 }), F('entry_at', 'Entry Date/Time', 'datetime'), F('exit_at', 'Exit Date/Time', 'datetime'),
      F('transporter_id', 'Transporter', 'ref', { ref: 'transporters' }), F('vehicle_reg', 'Vehicle Registration'), F('driver_id', 'Driver', 'ref', { ref: 'drivers' }), F('permit_no', 'Crossing Permit Number'),
      F('inspection_status', 'Inspection Status', 'select', { o: ['Not Required', 'Pending', 'In Progress', 'Passed', 'Failed'], def: 'Pending' }),
      F('status', 'Crossing Status', 'select', { o: ['Upcoming', 'Approaching Border', 'Arrived at Border', 'Inspection Pending', 'Under Inspection', 'Documents Pending', 'Cleared', 'Crossing Completed', 'Delayed', 'Rejected', 'On Hold'], def: 'Upcoming', list: 1, ro: 1 }),
      F('delay_hours', 'Delay (h)', 'number'), F('remarks', 'Remarks', 'textarea')],
  },
  customs: {
    table: 'international_customs_declarations', prefix: 'CUS', label: 'ref', perm: 'customs', search: ['ref', 'customs_ref', 'hs_code', 'goods'], statusField: 'status',
    flow: {
      'Not Started': ['Documents Pending', 'Documents Submitted', 'On Hold'], 'Documents Pending': ['Documents Submitted', 'On Hold', 'Rejected'], 'Documents Submitted': ['Under Review', 'Documents Pending', 'On Hold'],
      'Under Review': ['Customs Inspection', 'Duty/Tax Pending', 'Additional Information Required', 'Cleared', 'Rejected', 'On Hold'], 'Customs Inspection': ['Duty/Tax Pending', 'Additional Information Required', 'Cleared', 'Rejected', 'On Hold'],
      'Duty/Tax Pending': ['Under Review', 'Cleared', 'On Hold', 'Rejected'], 'Additional Information Required': ['Documents Submitted', 'Under Review', 'Rejected', 'On Hold'],
      'On Hold': ['Documents Pending', 'Under Review', 'Customs Inspection', 'Rejected'], 'Cleared': [], 'Rejected': ['Documents Pending'],
    },
    fields: [F('shipment_id', 'Shipment', 'ref', { ref: 'shipments', req: 1, list: 1 }), F('booking_id', 'Booking', 'ref', { ref: 'bookings' }), F('declaration_type', 'Declaration Type', 'select', { o: ['Import', 'Export', 'Transit'], req: 1, list: 1 }),
      F('exporter', 'Exporter', 'text', { req: 1 }), F('importer', 'Importer', 'text', { req: 1 }), F('origin_country_id', 'Origin Country', 'ref', { ref: 'countries', req: 1 }), F('destination_country_id', 'Destination Country', 'ref', { ref: 'countries', req: 1 }),
      F('customs_office', 'Customs Office'), F('broker_id', 'Customs Broker', 'ref', { ref: 'partners' }), F('hs_code', 'HS Code', 'text', { req: 1, list: 1 }), F('goods', 'Cargo Description', 'textarea', { req: 1 }), F('country_of_origin_id', 'Country of Origin', 'ref', { ref: 'countries' }),
      F('declared_value', 'Declared Value', 'number', { req: 1 }), F('currency', 'Currency', 'text', { def: 'USD' }), F('duty_amount', 'Duty Amount', 'number', { fin: 1 }), F('tax_amount', 'Tax Amount', 'number', { fin: 1 }),
      F('declaration_date', 'Declaration Date', 'date'), F('inspection_date', 'Inspection Date', 'date'), F('clearance_date', 'Clearance Date', 'date', { ro: 1 }), F('customs_ref', 'Customs Reference Number'),
      F('status', 'Clearance Status', 'select', { o: ['Not Started', 'Documents Pending', 'Documents Submitted', 'Under Review', 'Customs Inspection', 'Duty/Tax Pending', 'Additional Information Required', 'Cleared', 'Rejected', 'On Hold'], def: 'Not Started', list: 1, ro: 1 })],
  },
  partners: {
    table: 'international_shipping_partners', prefix: 'PTN', label: 'company_name', perm: 'partners', search: ['company_name', 'reg_no', 'ref', 'contact_person'], statusField: 'status',
    fields: [F('company_name', 'Company Name', 'text', { req: 1, list: 1 }), F('partner_type', 'Partner Type', 'select', { o: ['Freight Forwarder', 'Shipping Agent', 'Customs Broker', 'Logistics Company', 'Ground Handling Agent', 'International Transport Operator', 'Port Handling Partner', 'Overseas Delivery Partner'], req: 1, list: 1 }),
      F('country_id', 'Country', 'ref', { ref: 'countries', req: 1, list: 1 }), F('reg_no', 'Business Registration Number', 'text', { req: 1 }), F('contact_person', 'Contact Person', 'text', { req: 1 }), F('email', 'Email', 'text', { req: 1 }), F('phone', 'Phone'),
      F('address', 'Office Address', 'textarea'), F('service_areas', 'Service Areas (countries / regions)', 'tags'), F('modes', 'Transport Modes', 'tags', { o: MODES }), F('ports_served', 'Ports Served', 'tags'), F('airports_served', 'Airports Served', 'tags'),
      F('certifications', 'Certifications', 'tags'), F('licence', 'Licence Details'), F('contract_start', 'Contract Start', 'date'), F('contract_end', 'Contract End', 'date'), F('contract_terms', 'Contract Details', 'textarea'), F('service_charges', 'Service Charges', 'textarea'),
      F('bank_details', 'Bank Details (restricted)', 'textarea', { fin: 1 }), F('status', 'Partner Status', 'select', { o: ['Pending', 'Approved', 'Rejected', 'Suspended'], def: 'Pending', list: 1, ro: 1 })],
  },
  air_carriers: {
    table: 'air_cargo_carriers', prefix: 'ACR', label: 'name', perm: 'air', search: ['name', 'airline_code'],
    fields: [F('name', 'Airline Name', 'text', { req: 1, list: 1 }), F('airline_code', 'Airline Code (IATA)', 'text', { req: 1, uniq: 1, list: 1 }), F('country_id', 'Country', 'ref', { ref: 'countries', req: 1, list: 1 }), F('contact', 'Contact Details', 'textarea'),
      F('service_types', 'Cargo Service Types', 'tags'), F('supported_airports', 'Supported Airports (IATA codes)', 'tags'), F('service_routes', 'Service Routes', 'tags'), F('contract_start', 'Contract Start', 'date'), F('contract_end', 'Contract End', 'date'), F('contract_info', 'Contract Information', 'textarea'),
      F('status', 'Operating Status', 'select', { o: ['Active', 'Inactive', 'Suspended'], def: 'Active', list: 1 })],
  },
  air_bookings: {
    table: 'air_freight_bookings', prefix: 'AIR', label: 'ref', perm: 'air', search: ['ref', 'awb_no', 'flight_no'], statusField: 'status',
    flow: { 'Booked': ['Accepted', 'Cancelled'], 'Accepted': ['At Airport Handling', 'Departed', 'Cancelled'], 'At Airport Handling': ['Departed', 'Cancelled'], 'Departed': ['Arrived', 'Cancelled'], 'Arrived': ['Handed Over'], 'Handed Over': [], 'Cancelled': [] },
    fields: [F('shipment_id', 'Shipment', 'ref', { ref: 'shipments', req: 1, list: 1 }), F('booking_id', 'Booking', 'ref', { ref: 'bookings' }), F('carrier_id', 'Carrier', 'ref', { ref: 'air_carriers', req: 1, list: 1 }),
      F('origin_airport_id', 'Origin Airport', 'ref', { ref: 'airports', req: 1, list: 1 }), F('destination_airport_id', 'Destination Airport', 'ref', { ref: 'airports', req: 1, list: 1 }), F('leg_id', 'Route Leg', 'ref', { ref: 'legs' }),
      F('flight_no', 'Flight Number', 'text', { list: 1 }), F('departure_at', 'Departure (scheduled/actual per status)', 'datetime'), F('arrival_at', 'Arrival (scheduled/actual per status)', 'datetime'),
      F('weight_kg', 'Cargo Weight (kg)', 'number', { req: 1 }), F('chargeable_kg', 'Chargeable Weight (kg)', 'number'), F('packages', 'Number of Packages', 'int'), F('dimensions', 'Cargo Dimensions'), F('awb_no', 'Air Waybill Number', 'text', { list: 1 }),
      F('freight_charges', 'Freight Charges', 'number', { fin: 1 }), F('handling_charges', 'Handling Charges', 'number', { fin: 1 }), F('currency', 'Currency', 'text', { def: 'USD' }),
      F('status', 'Cargo Status', 'select', { o: ['Booked', 'Accepted', 'At Airport Handling', 'Departed', 'Arrived', 'Handed Over', 'Cancelled'], def: 'Booked', list: 1, ro: 1 })],
  },
  shipping_lines: {
    table: 'shipping_lines', prefix: 'SLN', label: 'name', perm: 'sea', search: ['name'],
    fields: [F('name', 'Company Name', 'text', { req: 1, uniq: 1, list: 1 }), F('country_id', 'Country', 'ref', { ref: 'countries', req: 1, list: 1 }), F('service_routes', 'Service Routes', 'tags'), F('supported_ports', 'Supported Ports (codes)', 'tags'),
      F('contact', 'Contact Information', 'textarea'), F('contract_info', 'Contract Information', 'textarea'), F('status', 'Operating Status', 'select', { o: ['Active', 'Inactive', 'Suspended'], def: 'Active', list: 1 })],
  },
  vessels: {
    table: 'vessels', prefix: 'VSL', label: 'name', perm: 'sea', search: ['name', 'vessel_no'],
    fields: [F('name', 'Vessel Name', 'text', { req: 1, list: 1 }), F('vessel_no', 'Vessel Number (IMO)', 'text', { req: 1, uniq: 1, list: 1 }), F('line_id', 'Shipping Line', 'ref', { ref: 'shipping_lines', req: 1, list: 1 }),
      F('vessel_type', 'Vessel Type', 'select', { o: ['Container Ship', 'Bulk Carrier', 'General Cargo', 'Ro-Ro', 'Tanker', 'Reefer'], def: 'Container Ship' }), F('capacity_teu', 'Capacity (TEU)', 'int'), F('status', 'Operating Status', 'select', { o: ['In Service', 'Dry Dock', 'Out of Service'], def: 'In Service', list: 1 })],
  },
  sea_bookings: {
    table: 'sea_freight_bookings', prefix: 'SEA', label: 'ref', perm: 'sea', search: ['ref', 'bl_no', 'voyage_no', 'container_no'], statusField: 'status',
    flow: { 'Booked': ['Container Allocated', 'Cancelled'], 'Container Allocated': ['Loaded', 'Cancelled'], 'Loaded': ['Departed'], 'Departed': ['Arrived'], 'Arrived': ['Unloaded'], 'Unloaded': ['Released'], 'Released': [], 'Cancelled': [] },
    fields: [F('shipment_id', 'Shipment', 'ref', { ref: 'shipments', req: 1, list: 1 }), F('booking_id', 'Booking', 'ref', { ref: 'bookings' }), F('line_id', 'Shipping Line', 'ref', { ref: 'shipping_lines', req: 1, list: 1 }), F('vessel_id', 'Vessel', 'ref', { ref: 'vessels' }),
      F('voyage_no', 'Voyage Number'), F('origin_port_id', 'Origin Port', 'ref', { ref: 'ports', req: 1, list: 1 }), F('destination_port_id', 'Destination Port', 'ref', { ref: 'ports', req: 1, list: 1 }), F('leg_id', 'Route Leg', 'ref', { ref: 'legs' }),
      F('container_no', 'Container Number'), F('container_type', 'Container Type', 'select', { o: ['20GP', '40GP', '40HC', '20RF', '40RF', 'LCL'], def: '20GP' }), F('container_qty', 'Container Quantity', 'int', { def: 1 }), F('bl_no', 'Bill of Lading Number', 'text', { list: 1 }),
      F('booking_date', 'Booking Date', 'date'), F('etd', 'ETD', 'datetime'), F('eta', 'ETA', 'datetime'), F('actual_departure', 'Actual Departure', 'datetime', { ro: 1 }), F('actual_arrival', 'Actual Arrival', 'datetime', { ro: 1 }),
      F('freight_charges', 'Freight Charges', 'number', { fin: 1 }), F('port_charges', 'Port Charges', 'number', { fin: 1 }), F('handling_charges', 'Handling Charges', 'number', { fin: 1 }), F('demurrage_days', 'Demurrage Days', 'int'), F('demurrage_amount', 'Demurrage / Detention Amount', 'number', { fin: 1 }),
      F('currency', 'Currency', 'text', { def: 'USD' }), F('status', 'Container Status', 'select', { o: ['Booked', 'Container Allocated', 'Loaded', 'Departed', 'Arrived', 'Unloaded', 'Released', 'Cancelled'], def: 'Booked', list: 1, ro: 1 })],
  },
};
const LEG_FIELDS = [F('shipment_id', 'Shipment', 'ref', { ref: 'shipments', ro: 1 }), F('multi_route_id', 'Route Configuration', 'ref', { ref: 'multi_routes', req: 1 }), F('seq', 'Sequence', 'int'), F('origin_country_id', 'Origin Country', 'ref', { ref: 'countries', req: 1 }), F('origin_location', 'Origin Location', 'text', { req: 1 }),
  F('destination_country_id', 'Destination Country', 'ref', { ref: 'countries', req: 1 }), F('destination_location', 'Destination Location', 'text', { req: 1 }), F('mode', 'Transport Mode', 'select', { o: MODES.filter((m) => m !== 'Multimodal Freight'), req: 1 }),
  F('partner_id', 'Shipping Partner', 'ref', { ref: 'partners' }), F('carrier_id', 'Air Carrier', 'ref', { ref: 'air_carriers' }), F('line_id', 'Shipping Line', 'ref', { ref: 'shipping_lines' }), F('transporter_id', 'Transporter', 'ref', { ref: 'transporters' }), F('vehicle_id', 'Vehicle', 'ref', { ref: 'vehicles' }), F('driver_id', 'Driver', 'ref', { ref: 'drivers' }),
  F('container_ref', 'Vehicle / Container Reference'), F('est_departure', 'Est. Departure', 'datetime'), F('est_arrival', 'Est. Arrival', 'datetime'), F('act_departure', 'Actual Departure', 'datetime', { ro: 1 }), F('act_arrival', 'Actual Arrival', 'datetime', { ro: 1 }),
  F('handover_location', 'Handover Location'), F('handover_at', 'Handover Time', 'datetime', { ro: 1 }), F('status', 'Leg Status', 'select', { o: ['Planned', 'Departed', 'In Transit', 'Arrived', 'Handed Over', 'Cancelled'], def: 'Planned', ro: 1 }), F('instructions', 'Special Instructions', 'textarea')];
R.legs = { table: 'international_route_legs', prefix: 'LEG', label: 'ref', perm: 'multileg', fields: LEG_FIELDS, search: ['ref'], statusField: 'status' };

/** Non-CRUD tables created by the migration. */
const SYSTEM_TABLES = ['international_route_transit_points', 'international_route_permits', 'international_route_history', 'international_documents', 'international_customs_events', 'international_partner_contracts',
  'air_freight_tracking_events', 'sea_containers', 'sea_freight_tracking_events', 'international_shipment_events', 'international_freight_audit_logs'];
const REF_TABLES = { shipments: ['shipments', 'number'], bookings: ['bookings', 'number'], transporters: ['transporters', 'name'], vehicles: ['vehicles', 'plate'], drivers: ['drivers', 'name'], customers: ['customers', 'name'] };
const DOC_TYPES = ['Commercial Invoice', 'Packing List', 'Certificate of Origin', 'Bill of Lading', 'Air Waybill', 'Customs Declaration', 'Export Permit', 'Import Permit', 'Insurance Document', 'Clearance Certificate', 'Business Registration', 'Licence', 'Contract', 'Border Evidence', 'Supporting Document'];

module.exports = { R, MODES, SYSTEM_TABLES, REF_TABLES, DOC_TYPES };
