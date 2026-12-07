'use strict';
const P = require('./Presets');

/** Import & Export Management and Other Business Customers - screens are rendered by services/OpsScreens (real tables), not mock blocks. */
class PartTrade {
  static modules() {
    const s = (t, d) => P.s(t, [], d);
    return {
      trade: P.mod('Import & Export Management', 'globe', {
        'import-orders': s('Import Orders', 'Review, approve and move import orders through the 18-stage workflow'),
        'export-orders': s('Export Orders', 'Review, approve and move export orders through the 24-stage workflow'),
        'import-documentation': s('Import Documentation', 'Verify commercial invoices, packing lists, bills of lading, licences and certificates'),
        'export-documentation': s('Export Documentation', 'Verify export declarations, certificates, shipping bills and commercial documents'),
        'freight-bookings': s('Freight Bookings', 'Carrier, freight reference, container and warehouse allocation'),
        'customs-declaration': s('Customs Declaration', 'Export and import declarations opened for orders'),
        'customs-clearance': s('Customs Clearance', 'Clearance status, charges and missing documents'),
        'international-transit': s('International Transit', 'Orders in dispatch, transit and arrival stages with recorded locations'),
        'document-rules': s('Document Requirements by Jurisdiction', 'Country-specific required or waived documents, layered over the defaults - review with your customs / legal advisers'),
        'ie-shipments': s('Import/Export Shipments', 'Shipments created from approved import/export orders'),
      }, 'sky'),
      business: P.mod('Other Business Customers', 'briefcase', {
        'business-customers': s('Business Customers', 'Registered fuel, commodity, construction and individual cash customers'),
        'business-categories': s('Business Categories', 'Configured categories, workflows and compliance checks'),
        'transport-orders': s('Transportation Orders', 'All business transportation orders on the common order engine'),
        'fuel-regional': s('Regional Fuel Transportation', 'Tanker and driver allocation with fuel permit / inspection checks'),
        'fuel-city': s('In-City Fuel Transportation', 'Local fuel deliveries and delivered quantities'),
        'commodity': s('Commodity Transportation', 'Regional and international commodity orders'),
        'construction': s('Construction Material Transportation', 'Multi-trip orders with partial deliveries'),
        'fuel-compliance': s('Fuel Compliance (Tankers & Drivers)', 'Fuel approval, tanker capacity, permit and inspection expiry, driver fuel authorisation'),
        'cash-transactions': s('Individual Cash Transactions', 'Walk-in and individual customers: charges, cash received and receipts'),
      }, 'yellow'),
    };
  }
}
module.exports = PartTrade;
