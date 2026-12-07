'use strict';
/** Reference lists served by the customer app (`GET /meta/:key`, `/countries/*`). Plain enumerations the app renders as pickers. */
const L = (...a) => a.map(([id, name, extra]) => ({ id, name, ...(extra || {}) }));

const COUNTRIES = [
  { code: 'CM', name: 'Cameroon', dial_code: '+237', currency: 'XAF', cities: ['Douala', 'Yaoundé', 'Bafoussam', 'Garoua', 'Kribi', 'Ngaoundéré', 'Bamenda'] },
  { code: 'GA', name: 'Gabon', dial_code: '+241', currency: 'XAF', cities: ['Libreville', 'Port-Gentil', 'Franceville', 'Oyem'] },
  { code: 'TD', name: 'Chad', dial_code: '+235', currency: 'XAF', cities: ["N'Djamena", 'Moundou', 'Sarh', 'Abéché'] },
  { code: 'CF', name: 'Central African Republic', dial_code: '+236', currency: 'XAF', cities: ['Bangui', 'Bouar', 'Bérbérati'] },
  { code: 'CG', name: 'Congo', dial_code: '+242', currency: 'XAF', cities: ['Brazzaville', 'Pointe-Noire', 'Dolisie'] },
  { code: 'GQ', name: 'Equatorial Guinea', dial_code: '+240', currency: 'XAF', cities: ['Malabo', 'Bata'] },
  { code: 'NG', name: 'Nigeria', dial_code: '+234', currency: 'NGN', cities: ['Lagos', 'Calabar', 'Abuja'] },
];
const configuredCountries = COUNTRIES.slice();
const { countries: COUNTRY_DATA, phoneCountryCodes, getFlagSvgUrl, getFlagPngUrl } = require('@sil/data');
const phoneByCode = new Map(phoneCountryCodes.map((x) => [x.code, x.phoneCode]));
// XN is a user-assigned code in @sil/data for Nagorno-Karabakh, not an ISO
// country code, and FlagCDN has no flag asset for it. Keep only flag-backed
// ISO countries plus Kosovo (XK), which has a usable FlagCDN image.
COUNTRIES.splice(0, COUNTRIES.length, ...COUNTRY_DATA.filter((x) => x.alpha2 !== 'XN').map((x) => {
  const old = configuredCountries.find((c) => c.code === x.alpha2) || {};
  const flagUrl = getFlagPngUrl(x.alpha2, 160);
  return { ...old, code: x.alpha2, name: x.name, dial_code: phoneByCode.get(x.alpha2) || x.phoneCode || '', currency: x.currency, flag: flagUrl, flag_url: flagUrl, flag_svg_url: getFlagSvgUrl(x.alpha2), flag_emoji: x.flag, cities: old.cities || [] };
}));
// Land corridors between countries (adjacent pairs); used to list transit countries for a route.
const CORRIDORS = { 'CM-TD': ['CM', 'TD'], 'CM-CF': ['CM', 'CF'], 'CM-GA': ['CM', 'GQ', 'GA'], 'CM-CG': ['CM', 'GA', 'CG'], 'CM-GQ': ['CM', 'GQ'], 'CM-NG': ['CM', 'NG'], 'GA-CG': ['GA', 'CG'] };

const META = {
  industries: L(['manufacturing', 'Manufacturing'], ['retail', 'Retail & wholesale'], ['agriculture', 'Agriculture'], ['construction', 'Construction'], ['oil_gas', 'Oil & gas'], ['mining', 'Mining'], ['food_beverage', 'Food & beverage'], ['health', 'Healthcare & pharma'], ['telecom', 'Telecom & IT']),
  'business-types': L(['sole_proprietor', 'Sole proprietorship'], ['partnership', 'Partnership'], ['company', 'Company'], ['ngo', 'NGO / association'], ['public', 'Public entity']),
  'legal-entities': L(['sarl', 'SARL'], ['sa', 'SA'], ['sas', 'SAS'], ['ets', 'Ã‰tablissement (ETS)'], ['gie', 'GIE']),
  airports: L(['DLA', 'Douala International Airport', { country: 'CM' }], ['NSI', 'Yaoundé Nsimalen International Airport', { country: 'CM' }], ['LBV', "Libreville LÃ©on-Mba International Airport", { country: 'GA' }], ['NDJ', "N'Djamena International Airport", { country: 'TD' }], ['BGF', "Bangui M'Poko International Airport", { country: 'CF' }], ['BZV', 'Brazzaville Maya-Maya Airport', { country: 'CG' }], ['SSG', 'Malabo International Airport', { country: 'GQ' }], ['LOS', 'Lagos Murtala Muhammed Airport', { country: 'NG' }], ['CDG', 'Paris Charles de Gaulle', { country: 'FR' }], ['DXB', 'Dubai International', { country: 'AE' }]),
  'air-service-types': L(['standard', 'Standard air cargo'], ['express', 'Express (next flight)'], ['consolidated', 'Consolidated / groupage'], ['charter', 'Charter']),
  ports: L(['CMDLA', 'Port of Douala', { country: 'CM' }], ['CMKBI', 'Kribi Deep Sea Port', { country: 'CM' }], ['GAOWE', 'Owendo Port (Libreville)', { country: 'GA' }], ['GAPOG', 'Port-Gentil', { country: 'GA' }], ['CGPNR', 'Port of Pointe-Noire', { country: 'CG' }], ['NGLOS', 'Apapa Port (Lagos)', { country: 'NG' }], ['FRLEH', 'Le Havre', { country: 'FR' }], ['BEANR', 'Antwerp', { country: 'BE' }]),
  'container-types': L(['20GP', "20' General purpose", { teu: 1 }], ['40GP', "40' General purpose", { teu: 2 }], ['40HC', "40' High cube", { teu: 2 }], ['20RF', "20' Reefer", { teu: 1 }], ['40RF', "40' Reefer", { teu: 2 }], ['20OT', "20' Open top", { teu: 1 }], ['40FR', "40' Flat rack", { teu: 2 }]),
  incoterms: L(['EXW', 'Ex Works'], ['FCA', 'Free Carrier'], ['CPT', 'Carriage Paid To'], ['CIP', 'Carriage and Insurance Paid To'], ['DAP', 'Delivered at Place'], ['DPU', 'Delivered at Place Unloaded'], ['DDP', 'Delivered Duty Paid'], ['FAS', 'Free Alongside Ship'], ['FOB', 'Free On Board'], ['CFR', 'Cost and Freight'], ['CIF', 'Cost, Insurance and Freight']),
  'hs-codes': L(['0901', 'Coffee'], ['1801', 'Cocoa beans'], ['4403', 'Wood in the rough'], ['4407', 'Sawn wood'], ['2709', 'Crude petroleum'], ['2710', 'Refined petroleum oils'], ['2523', 'Cement'], ['7213', 'Iron or steel bars and rods'], ['8703', 'Motor cars'], ['8704', 'Motor vehicles for goods transport'], ['8471', 'Computers'], ['8517', 'Telephones and communication apparatus'], ['3004', 'Medicaments'], ['1006', 'Rice'], ['1001', 'Wheat'], ['5201', 'Cotton'], ['0803', 'Bananas'], ['6109', 'T-shirts and knitted garments'], ['8708', 'Motor vehicle parts'], ['3923', 'Plastic packaging articles']),
  'parcel-service-levels': L(['economy', 'Economy (3-5 days)'], ['standard', 'Standard (2-3 days)'], ['express', 'Express (next day)'], ['same_day', 'Same day']),
  'storage-types': L(['ambient', 'Ambient'], ['cold', 'Cold storage'], ['bonded', 'Bonded'], ['open_yard', 'Open yard'], ['hazmat', 'Hazardous goods']),
  'storage-conditions': L(['dry', 'Dry'], ['chilled', 'Chilled (2-8Â°C)'], ['frozen', 'Frozen (below -18Â°C)'], ['ventilated', 'Ventilated'], ['secured', 'High security']),
  'lifting-requirements': L(['none', 'None'], ['forklift', 'Forklift'], ['crane', 'Mobile crane'], ['heavy_crane', 'Heavy-lift crane'], ['hydraulic_trailer', 'Hydraulic trailer']),
  'specialized-cargo-types': L(['project', 'Project cargo'], ['heavy_lift', 'Heavy lift'], ['oversized', 'Oversized / out-of-gauge'], ['vehicles', 'Vehicles & machinery'], ['dangerous', 'Dangerous goods'], ['livestock', 'Livestock']),
  'bulk-cargo-types': L(['grain', 'Grain & cereals'], ['cement', 'Cement'], ['fuel', 'Fuel / liquid bulk'], ['aggregates', 'Sand & aggregates'], ['timber', 'Timber & logs'], ['ore', 'Ore & minerals']),
};

// Documents a customer must supply, by service group (international shipments need customs paperwork).
const DOCS = {
  international: [['commercial_invoice', 'Commercial invoice', true], ['packing_list', 'Packing list', true], ['transport_doc', 'Bill of lading / airway bill / CMR', true], ['customs_declaration', 'Customs declaration', true], ['certificate_of_origin', 'Certificate of origin', false], ['insurance_certificate', 'Insurance certificate', false]],
  domestic: [['delivery_note', 'Delivery note', false], ['purchase_order', 'Purchase order', false]],
};
const documentsFor = (group) => (DOCS[group] || DOCS.domestic).map(([id, name, required]) => ({ id, name, required }));

module.exports = { META, COUNTRIES, CORRIDORS, documentsFor };
