'use strict';
/** Static reference data for the transporter (partner) app. Operational data lives in the database. */
const D = require('./DriverReference');
const o = (...p) => p.map(([code, name]) => ({ code, name }));

module.exports = {
    partnerTypes: [{ code: 'transport_company', name: 'Transport Company', description: 'Registered business with company documents, multiple vehicles and drivers' }, { code: 'individual_fleet_owner', name: 'Individual Fleet Owner', description: 'Single owner operator with one or more vehicles' }],
  businessTypes: o(['sole_proprietor', 'Sole proprietorship'], ['sarl', 'SARL / LLC'], ['sa', 'SA / Corporation'], ['partnership', 'Partnership'], ['cooperative', 'Cooperative']),
    serviceTypes: o(['general_cargo', 'General Cargo'], ['container', 'Container Transport'], ['bulk_liquid', 'Bulk & Liquid Transport'], ['cold_chain', 'Cold Chain (Reefer)'], ['heavy_project', 'Heavy & Project Cargo'], ['express_parcel', 'Express & Parcel']),
  operatingCoverage: o(['domestic', 'Domestic (within your country)'], ['regional', 'Regional (own country + neighbouring countries)'], ['international', 'International (multiple countries)']),
  regions: { CM: ['Littoral', 'Centre', 'West', 'North-West', 'South-West', 'Adamawa', 'North', 'Far North', 'East', 'South'], GA: ['Estuaire', 'Haut-Ogooué', 'Ogooué-Maritime'], CF: ['Bangui', 'Ombella-M\'Poko', 'Lobaye'], TD: ['N\'Djamena', 'Logone Occidental'], CG: ['Brazzaville', 'Pointe-Noire'], GQ: ['Bioko Norte', 'Litoral'], NG: ['Lagos', 'Cross River', 'Rivers'] },
  cities: { CM: ['Douala', 'Yaoundé', 'Bafoussam', 'Garoua', 'Bamenda', 'Kribi', 'Ngaoundéré', 'Maroua', 'Bertoua', 'Limbe'], GA: ['Libreville', 'Port-Gentil', 'Franceville'], CF: ['Bangui', 'Berbérati'], TD: ['N\'Djamena', 'Moundou'], CG: ['Brazzaville', 'Pointe-Noire'], GQ: ['Malabo', 'Bata'], NG: ['Lagos', 'Calabar', 'Port Harcourt'] },
  documentTypes: [{ code: 'business_registration', name: 'Business registration (RCCM)', required: true }, { code: 'tax_certificate', name: 'Tax identification (NIU)', required: true }, { code: 'transport_licence', name: 'Transport operator licence', required: true }, { code: 'insurance', name: 'Fleet / goods-in-transit insurance', required: true }, { code: 'id_representative', name: 'Representative ID', required: true }, { code: 'proof_of_address', name: 'Proof of address', required: false }, { code: 'other', name: 'Other', required: false }],
  banks: o(['cbc', 'Commercial Bank of Chad (CBC)'], ['afriland', 'Afriland First Bank'], ['bicec', 'BICEC'], ['sgc', 'Société Générale Cameroun'], ['uba', 'UBA'], ['ecobank', 'Ecobank'], ['cca', 'CCA Bank']),
    mobileMoney: o(['mtn_momo', 'MTN Mobile Money'], ['airtel_money', 'Airtel Money'], ['moov_money', 'Moov Money'], ['orange_money', 'Orange Money']),
  currencies: [{ code: 'XAF', name: 'Central African CFA franc' }, { code: 'USD', name: 'US dollar' }, { code: 'EUR', name: 'Euro' }],
  vehicleTypes: { types: D.vehicleTypes, body_types: o(['flatbed', 'Flatbed'], ['box', 'Box body'], ['tipper', 'Tipper'], ['tanker', 'Tanker'], ['reefer', 'Refrigerated'], ['container', 'Container chassis']), fuel_types: o(['diesel', 'Diesel'], ['petrol', 'Petrol'], ['gas', 'Gas']) },
  vehicleDocTypes: ['registration', 'insurance', 'roadworthiness', 'fitness', 'permit', 'other'],
  cargoTypes: o(['general', 'General cargo'], ['container', 'Container'], ['bulk', 'Bulk'], ['liquid', 'Liquid / fuel'], ['perishable', 'Perishable'], ['hazardous', 'Hazardous'], ['vehicles', 'Vehicles / machinery']),
  delayReasons: o(['traffic', 'Traffic / road works'], ['weather', 'Weather'], ['breakdown', 'Vehicle breakdown'], ['border_queue', 'Border / customs queue'], ['loading_wait', 'Waiting to load'], ['unloading_wait', 'Waiting to unload'], ['security', 'Security stop'], ['other', 'Other']),
  incidentCategories: [...D.incidentCategories, { code: 'cargo_damage', name: 'Cargo damage' }, { code: 'delay', name: 'Delay' }], incidentSeverities: ['minor', 'major', 'critical'], ticketCategories: D.ticketCategories,
  preTripChecklist: D.inspectionTemplate,
  emergencyContacts: D.emergencyContacts,
  roles: [{ code: 'owner', name: 'Owner', permissions: ['*'] }, { code: 'fleet_manager', name: 'Fleet manager', permissions: ['vehicles', 'drivers', 'jobs', 'trips'] }, { code: 'dispatcher', name: 'Dispatcher', permissions: ['jobs', 'trips', 'quotes'] }, { code: 'finance', name: 'Finance', permissions: ['earnings', 'settlements', 'invoices'] }, { code: 'viewer', name: 'Viewer', permissions: ['read'] }],
  commissionPolicy: { rate_percent: Number(process.env.PARTNER_COMMISSION_RATE || 5), description: 'ASHIA retains a percentage of the awarded job value; the remainder is available for settlement after delivery.', settlement_after: 'Delivery confirmed and proof of delivery accepted' },
  knowledgeBase: [{ id: 1, title: 'How do I submit a bid?', body: 'Open a load, check the requirements, choose an eligible vehicle and submit your quotation.' }, { id: 2, title: 'How are settlements calculated?', body: 'Delivered jobs less ASHIA commission are available for settlement.' }, { id: 3, title: 'What documents are required?', body: 'Business registration, tax certificate, operator licence, insurance and representative ID.' }],
  announcements: [{ id: 'p1', title: 'Rainy season operations', body: 'Plan extra transit time on unpaved corridors.', type: 'operations' }],
  defaultPrefs: { language: 'en', currency: 'XAF', date_format: 'DD/MM/YYYY', time_format: '24h', distance_unit: 'km' },
  defaultNotifPrefs: { new_loads: true, bid_updates: true, job_updates: true, payments: true, compliance: true, push: true, email: true, sms: false },
  legalVersion: '1.0',
  legal: {
    terms: { title: 'Partner Terms of Service', body: 'Transporters must keep documents valid, perform awarded jobs safely and report incidents promptly.\n\n(DRAFT text - replace with approved wording.)' },
    privacy: { title: 'Privacy Policy', body: 'ASHIA processes company, fleet, driver and trip data to run the marketplace.\n\n(DRAFT text - replace with approved wording.)' },
    conduct: { title: 'Code of Conduct', body: 'No collusion on bids, no unsafe operations, no falsified documents.\n\n(DRAFT text - replace with approved wording.)' },
  },
  supportContact: { phone: process.env.SUPPORT_PHONE || null, email: process.env.SUPPORT_EMAIL || null, hours: 'Mon-Sat 07:00-19:00' },
  quotationStatuses: ['Submitted', 'Negotiating', 'Accepted', 'Rejected', 'Withdrawn'],
  reportTypes: ['trips', 'vehicle-utilisation', 'driver-performance', 'earnings'],
};
