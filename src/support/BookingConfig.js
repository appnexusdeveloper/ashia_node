'use strict';
/** Reference data and business rules for Bookings & Requests. Rules are configuration (edit here), not code paths. Regulatory requirements are
 *  configuration for the jurisdiction; they are never presented as a legal clearance. Extra per-country rules can be added in the `document_rules` table. */
const DOMESTIC_COUNTRY = 'Cameroon';
const GEO = {
  Cameroon: { Littoral: ['Douala', 'Edéa', 'Nkongsamba'], Centre: ['Yaoundé', 'Bafia', 'Mbalmayo'], West: ['Bafoussam', 'Dschang', 'Foumban'], 'North-West': ['Bamenda', 'Kumbo'], 'South-West': ['Limbe', 'Buea', 'Kumba'], South: ['Kribi', 'Ebolowa'], East: ['Bertoua', 'Batouri'], Adamawa: ['Ngaoundéré', 'Meiganga'], North: ['Garoua', 'Guider'], 'Far North': ['Maroua', 'Kousseri'] },
  India: { 'Uttar Pradesh': ['Noida', 'Lucknow', 'Ghaziabad', 'Kanpur', 'Agra'], Delhi: ['New Delhi', 'Delhi'], Haryana: ['Gurugram', 'Faridabad', 'Panipat', 'Ambala'], Chandigarh: ['Chandigarh'], Punjab: ['Ludhiana', 'Amritsar'], Rajasthan: ['Jaipur', 'Jodhpur'], Maharashtra: ['Mumbai', 'Pune'], Karnataka: ['Bengaluru'], 'Tamil Nadu': ['Chennai'], Gujarat: ['Ahmedabad', 'Surat'] },
  Gabon: { Estuaire: ['Libreville'], 'Ogooué-Maritime': ['Port-Gentil'], 'Haut-Ogooué': ['Franceville'] },
  'Central African Republic': { Bangui: ['Bangui'], Ombella: ['Bimbo'] },
  Chad: { "N'Djamena": ["N'Djamena"], Logone: ['Moundou'] },
  'Republic of the Congo': { Brazzaville: ['Brazzaville'], 'Pointe-Noire': ['Pointe-Noire'] },
  'Equatorial Guinea': { Litoral: ['Bata'], Bioko: ['Malabo'] },
  Nigeria: { Lagos: ['Lagos'], Rivers: ['Port Harcourt'], FCT: ['Abuja'] },
  France: { 'Île-de-France': ['Paris'], PACA: ['Marseille'] },
  China: { Guangdong: ['Guangzhou', 'Shenzhen'], Shanghai: ['Shanghai'] },
  'United Arab Emirates': { Dubai: ['Dubai'] },
  'United States': { Texas: ['Houston'], 'New York': ['New York'] },
};
const PORTS = {
  Cameroon: ['Douala Port', 'Kribi Deep Sea Port', 'Douala International Airport (DLA)', 'Yaoundé Nsimalen Airport (NSI)'], Gabon: ['Owendo Port', 'Libreville Airport (LBV)'], Nigeria: ['Apapa Port, Lagos', 'Lagos Airport (LOS)'],
  France: ['Marseille-Fos Port', 'Paris CDG Airport (CDG)'], China: ['Shenzhen Port', 'Guangzhou Port', 'Guangzhou Baiyun Airport (CAN)'], 'United Arab Emirates': ['Jebel Ali Port', 'Dubai Airport (DXB)'],
  'United States': ['Port of Houston', 'Houston Airport (IAH)'], Chad: ["N'Djamena Airport (NDJ)"], 'Central African Republic': ['Bangui M\'Poko Airport (BGF)'],
  'Republic of the Congo': ['Pointe-Noire Port', 'Brazzaville Airport (BZV)'], 'Equatorial Guinea': ['Malabo Port', 'Malabo Airport (SSG)'],
};
const BOOKING_TYPES = ['Domestic Freight', 'International Freight', 'Special Cargo', 'Heavy Transport'];
const STATUSES = ['Draft', 'Submitted', 'Under Review', 'Additional Information Required', 'Pending Approval', 'Approved', 'Rejected', 'Confirmed', 'Modification Requested', 'Modification Pending Approval', 'Cancellation Requested', 'Cancellation Pending Approval', 'Cancelled', 'Shipment Created', 'Closed'];
const APPROVAL_STATUSES = ['Not Submitted', 'Pending', 'Approved', 'Rejected', 'Information Required'];
const PAYMENT_STATUSES = ['Unpaid', 'Partially Paid', 'Paid', 'Refund Pending', 'Refunded'];
/** Valid lifecycle transitions (modification / cancellation requests park the booking in their own status and then return to prev_status). */
const NEXT = {
  Draft: ['Submitted', 'Cancelled'], Submitted: ['Under Review', 'Additional Information Required', 'Cancellation Requested'], 'Under Review': ['Pending Approval', 'Additional Information Required', 'Cancellation Requested'],
  'Additional Information Required': ['Under Review', 'Cancellation Requested'], 'Pending Approval': ['Approved', 'Rejected', 'Additional Information Required', 'Cancellation Requested'],
  Approved: ['Confirmed', 'Modification Requested', 'Cancellation Requested'], Confirmed: ['Shipment Created', 'Modification Requested', 'Cancellation Requested'],
  'Shipment Created': ['Modification Requested', 'Cancellation Requested', 'Closed'], Rejected: ['Closed'], 'Modification Requested': ['Modification Pending Approval'], 'Modification Pending Approval': [],
  'Cancellation Requested': ['Cancellation Pending Approval'], 'Cancellation Pending Approval': [], Cancelled: [], Closed: [],
};
const TRANSPORT_MODES = ['Road', 'Rail', 'Sea', 'Air'];
const PRIORITIES = ['Low', 'Normal', 'High', 'Urgent'];
const SERVICE_TYPES = ['Door to Door', 'Depot to Depot', 'Door to Depot', 'Depot to Door'];
const CARGO_CATEGORIES = ['General Cargo', 'Food & Beverages', 'Construction Materials', 'Electronics', 'Agricultural Produce', 'Fuel & Chemicals', 'Machinery', 'Textiles', 'Documents / Parcels', 'Other'];
const SPECIAL_CATEGORIES = ['Oversized Cargo', 'Heavy Machinery', 'Industrial Equipment', 'Construction Equipment', 'Agricultural Machinery', 'Fragile Cargo', 'Temperature-Controlled Cargo', 'Hazardous Cargo', 'Project Cargo'];
const VEHICLE_TYPES = ['Light', 'Medium', 'Heavy', 'Extra Heavy', 'Flatbed', 'Low-bed Trailer', 'Refrigerated', 'Tanker', 'Container Carrier'];
const VEHICLE_CLASS = { Light: 'light', Medium: 'medium', Heavy: 'heavy', 'Extra Heavy': 'extra_heavy' };
const PACKAGING = ['Pallet', 'Carton / Box', 'Crate', 'Bag', 'Drum', 'Loose / Bulk', 'Container', 'Other'];
const INCOTERMS = ['EXW', 'FCA', 'FAS', 'FOB', 'CFR', 'CIF', 'CPT', 'CIP', 'DAP', 'DPU', 'DDP'];
const CURRENCIES = ['XAF', 'INR', 'USD', 'EUR', 'GBP', 'NGN', 'CNY'];
const FREIGHT_TYPES = ['FCL', 'LCL', 'Air Freight', 'Cross-border Road'];
const CONTAINER_TYPES = ['20ft Standard', '40ft Standard', '40ft High Cube', '20ft Reefer', '40ft Reefer'];
const PAYMENT_TERMS = ['Prepaid', 'Cash on Delivery', 'Net 15', 'Net 30', 'Credit Account'];
const CUSTOMER_TYPES = ['Individual', 'Business'];
const DOC_TYPES = ['Commercial Invoice', 'Packing List', 'Cargo Documents', 'Supporting Documents', 'Other Attachments', 'Certificate of Origin', 'Customs Declaration', 'Export Documents', 'Import Documents', 'Bill of Lading', 'Air Waybill', 'Safety Data Sheet', 'Hazmat Permit', 'Route Permit', 'Insurance Certificate', 'Safety Inspection Report', 'Rejection Evidence', 'Cancellation Document'];
const DOC_STATUSES = ['Pending', 'Verified', 'Rejected'];
const REJECTION_CATEGORIES = ['Incomplete Information', 'Pricing Dispute', 'Route Not Serviceable', 'Capacity Unavailable', 'Compliance / Documentation', 'Customer Credit / Payment', 'Safety Concern', 'Duplicate Booking', 'Other'];
const CANCEL_REASONS = ['Customer Requested', 'Duplicate Booking', 'Incorrect Booking Information', 'Payment Issue', 'Transporter Unavailable', 'Operational Issue', 'Other'];
const MODIFIABLE = {
  pickup_address: 'Pickup address', delivery_address: 'Delivery address', pickup_date: 'Pickup date', expected_delivery_date: 'Delivery date', cargo_description: 'Cargo description', packages: 'Package quantity',
  weight: 'Cargo weight', vehicle_type: 'Vehicle requirement', transport_mode: 'Transport mode', special_instructions: 'Special instructions', consignee_name: 'Consignee name', consignee_phone: 'Consignee phone',
};
/** Documents required before a booking can be approved. `verified` = must be reviewed and Verified (permits / safety), otherwise upload is enough. */
const BASE_DOCS = { International: ['Commercial Invoice', 'Packing List'] };
const SPECIAL_DOCS = { 'Hazardous Cargo': ['Safety Data Sheet', 'Hazmat Permit'], 'Oversized Cargo': ['Route Permit'], 'Heavy Machinery': ['Route Permit'], 'Project Cargo': ['Route Permit'], 'Temperature-Controlled Cargo': [], 'Industrial Equipment': [], 'Construction Equipment': [], 'Agricultural Machinery': [], 'Fragile Cargo': [] };
const METHOD_DOCS = { Sea: ['Bill of Lading'], Air: ['Air Waybill'] };
/** Multi-level approval: level 2 (super admin only) when the booking is special/heavy or its total reaches the threshold. */
const APPROVAL = { level1_roles: ['super_admin', 'operations_manager'], level2_roles: ['super_admin'], level2_amount: 5000000, level2_types: ['Special Cargo', 'Heavy Transport'] };
/** Cancellation charge (% of the booking total) by how far the booking progressed. */
const CANCEL_RULES = { before_confirmation: 0, confirmed: 10, shipment_created: 20 };
const SHIPMENT_TYPE = { 'Domestic Freight': 'Domestic', 'International Freight': 'International', 'Special Cargo': 'Freight', 'Heavy Transport': 'Freight' };
const SHIPMENT_NO_MODIFY = ['Picked Up', 'Dispatched', 'In Transit', 'Arrived at Hub', 'Out for Delivery', 'Delivery Attempted', 'Delivered', 'Returned', 'Return Initiated', 'Failed'];

module.exports = { DOMESTIC_COUNTRY, GEO, PORTS, BOOKING_TYPES, STATUSES, APPROVAL_STATUSES, PAYMENT_STATUSES, NEXT, TRANSPORT_MODES, PRIORITIES, SERVICE_TYPES, CARGO_CATEGORIES, SPECIAL_CATEGORIES, VEHICLE_TYPES, VEHICLE_CLASS, PACKAGING, INCOTERMS, CURRENCIES, FREIGHT_TYPES, CONTAINER_TYPES, PAYMENT_TERMS, CUSTOMER_TYPES, DOC_TYPES, DOC_STATUSES, REJECTION_CATEGORIES, CANCEL_REASONS, MODIFIABLE, BASE_DOCS, SPECIAL_DOCS, METHOD_DOCS, APPROVAL, CANCEL_RULES, SHIPMENT_TYPE, SHIPMENT_NO_MODIFY };
