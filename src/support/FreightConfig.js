'use strict';
/** Single configurable source for freight booking: modes, trade categories and their required documents, ports, cargo types. */
const DOCS = {
  commercial_invoice: 'Commercial Invoice', packing_list: 'Packing List', bill_of_lading: 'Bill of Lading', air_waybill: 'Air Waybill',
  import_permit: 'Import Permit', export_permit: 'Export Permit', customs_declaration: 'Customs Declaration', phytosanitary: 'Phytosanitary Certificate',
  certificate_of_origin: 'Certificate of Origin', vehicle_title: 'Vehicle Title / Registration', conformity: 'Certificate of Conformity', other: 'Other',
};
const CATEGORIES = {
  fmcg: { label: 'FMCG products', docs: ['commercial_invoice', 'packing_list'] },
  electronics: { label: 'Electronics', docs: ['commercial_invoice', 'packing_list', 'conformity'] },
  cars: { label: 'Cars', docs: ['commercial_invoice', 'vehicle_title'] },
  heavy_machinery: { label: 'Heavy machinery', docs: ['commercial_invoice', 'packing_list', 'conformity'] },
  agricultural: { label: 'Agricultural commodities', docs: ['commercial_invoice', 'packing_list', 'phytosanitary', 'certificate_of_origin'] },
  general: { label: 'General merchandise', docs: ['commercial_invoice', 'packing_list'] },
};
const MODES = { air: { label: 'Air Freight', transport: 'air_waybill' }, sea: { label: 'Sea Freight', transport: 'bill_of_lading' } };
const AIRPORTS = [['DLA', 'Douala International'], ['NSI', 'Yaoundé Nsimalen'], ['LBV', 'Libreville Léon-Mba'], ['BGF', 'Bangui M\'Poko'], ['CDG', 'Paris Charles de Gaulle'], ['DXB', 'Dubai International'], ['PVG', 'Shanghai Pudong'], ['JFK', 'New York JFK']].map(([code, name]) => ({ code, name }));
const SEAPORTS = [['CMDLA', 'Douala'], ['CMKBI', 'Kribi'], ['GALBV', 'Libreville Owendo'], ['CNSHA', 'Shanghai'], ['AEJEA', 'Jebel Ali'], ['FRLEH', 'Le Havre'], ['BEANR', 'Antwerp']].map(([code, name]) => ({ code, name }));
const CONTAINERS = ['20GP', '40GP', '40HC', '20RF', '40RF'];

/** Required document ids for a booking: category docs + transport doc (international) + permits by trade type. */
function requiredDocs({ scope, mode, trade_type, category }) {
  const set = new Set((CATEGORIES[category] || CATEGORIES.general).docs);
  if (scope === 'international') { set.add(MODES[mode].transport); if (trade_type === 'import') set.add('import_permit'); if (trade_type === 'export') set.add('export_permit'); }
  return [...set];
}
/** Required request fields per scope/mode/trade_type; mirrors validateBooking so the app never has to hard-code them. */
function requiredFields({ scope, mode, trade_type }) {
  const f = ['scope', 'mode', 'trade_type', 'category', 'origin', 'destination', 'cargo_description', 'weight_kg', 'packages', 'pickup_date'];
  if (mode === 'sea') f.push('load_type', 'volume_cbm', 'port_of_loading', 'port_of_discharge');
  if (mode === 'air') f.push('origin_airport', 'destination_airport');
  if (scope === 'international' && trade_type && trade_type !== 'none') f.push('supplier_name', 'origin_country', 'destination_country');
  return f;
}
const OPTIONAL_FIELDS = ['hs_code', 'dimensions', 'special_handling', 'delivery_requirements', 'cargo_type', 'delivery_time_window'];
const requiredFieldMatrix = () => { const o = {}; for (const mode of ['air', 'sea']) for (const trade_type of ['import', 'export']) o[`international.${mode}.${trade_type}`] = requiredFields({ scope: 'international', mode, trade_type }); o['domestic.air.none'] = requiredFields({ scope: 'domestic', mode: 'air', trade_type: 'none' }); return o; };
module.exports = { requiredFields, requiredFieldMatrix, OPTIONAL_FIELDS, DOCS, CATEGORIES, MODES, AIRPORTS, SEAPORTS, CONTAINERS, requiredDocs, docList: (ids) => ids.map((id) => ({ id, label: DOCS[id] })) };
