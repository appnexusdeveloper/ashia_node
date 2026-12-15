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
const AIRPORT_ROWS = [
  ['DLA', 'Douala International', 'CM'], ['NSI', 'Yaoundé Nsimalen International', 'CM'], ['GOU', 'Garoua International', 'CM'],
  ['LBV', 'Libreville Léon-Mba International', 'GA'], ['POG', 'Port-Gentil International', 'GA'], ['NDJ', "N'Djamena Hassan Djamous International", 'TD'],
  ['BGF', "Bangui M'Poko International", 'CF'], ['BZV', 'Brazzaville Maya-Maya', 'CG'], ['PNR', 'Pointe-Noire Agostinho-Neto', 'CG'],
  ['SSG', 'Malabo International', 'GQ'], ['LOS', 'Lagos Murtala Muhammed International', 'NG'], ['ABV', 'Abuja Nnamdi Azikiwe International', 'NG'],
  ['ACC', 'Accra Kotoka International', 'GH'], ['ABJ', 'Abidjan Félix-Houphouët-Boigny', 'CI'], ['DSS', 'Dakar Blaise Diagne', 'SN'],
  ['ADD', 'Addis Ababa Bole International', 'ET'], ['NBO', 'Nairobi Jomo Kenyatta International', 'KE'], ['JNB', 'Johannesburg O.R. Tambo International', 'ZA'],
  ['CAI', 'Cairo International', 'EG'], ['CMN', 'Casablanca Mohammed V International', 'MA'], ['FIH', "Kinshasa N'djili International", 'CD'],
  ['CDG', 'Paris Charles de Gaulle', 'FR'], ['LHR', 'London Heathrow', 'GB'], ['AMS', 'Amsterdam Schiphol', 'NL'], ['FRA', 'Frankfurt am Main', 'DE'],
  ['BRU', 'Brussels', 'BE'], ['MAD', 'Madrid Barajas', 'ES'], ['FCO', 'Rome Fiumicino', 'IT'], ['IST', 'Istanbul', 'TR'],
  ['DXB', 'Dubai International', 'AE'], ['DOH', 'Doha Hamad International', 'QA'], ['PVG', 'Shanghai Pudong', 'CN'], ['CAN', 'Guangzhou Baiyun', 'CN'],
  ['HKG', 'Hong Kong International', 'HK'], ['BOM', 'Mumbai Chhatrapati Shivaji', 'IN'], ['SIN', 'Singapore Changi', 'SG'],
  ['JFK', 'New York John F. Kennedy', 'US'], ['ATL', 'Atlanta Hartsfield-Jackson', 'US'], ['YYZ', 'Toronto Pearson', 'CA'], ['GRU', 'São Paulo Guarulhos', 'BR'],
];
// Worldwide IATA airports (OurAirports, public domain): [iata, name, ISO country, city]. The curated rows above are kept first and override same-code entries.
const WORLD = require('./data/airports.json');
const curated = new Set(AIRPORT_ROWS.map((x) => x[0]));
const worldCity = new Map(WORLD.map((x) => [x[0], x[3]]));
const AIRPORTS = [...AIRPORT_ROWS.map(([code, name, country]) => ({ code, name, country, city: worldCity.get(code) || null, status: 'Active' })),
  ...WORLD.filter((x) => !curated.has(x[0])).map(([code, name, country, city]) => ({ code, name, country, city, status: 'Active' }))];
const SEAPORT_ROWS = [
  ['CMDLA', 'Douala'], ['CMKBI', 'Kribi'], ['GALBV', 'Libreville Owendo'], ['GAPOG', 'Port-Gentil'], ['CGPNR', 'Pointe-Noire'], ['GQSSG', 'Malabo'], ['AOLAD', 'Luanda'],
  ['NGAPP', 'Lagos Apapa'], ['GHTEM', 'Tema'], ['CIABJ', 'Abidjan'], ['SNDKR', 'Dakar'], ['TGLFW', 'Lomé'], ['BJCOO', 'Cotonou'], ['KEMBA', 'Mombasa'], ['TZDAR', 'Dar es Salaam'], ['DJJIB', 'Djibouti'], ['MZMPM', 'Maputo'],
  ['ZADUR', 'Durban'], ['EGALY', 'Alexandria'], ['MAPTM', 'Tanger Med'],
  ['CNSHA', 'Shanghai'], ['CNNGB', 'Ningbo'], ['CNSZX', 'Shenzhen'], ['CNCAN', 'Guangzhou'], ['CNQIN', 'Qingdao'], ['CNTSN', 'Tianjin'],
  ['INNSA', 'Nhava Sheva (JNPT)'], ['INMUN', 'Mundra'], ['INMAA', 'Chennai'], ['INCOK', 'Cochin'], ['INCCU', 'Kolkata'], ['INTUT', 'Tuticorin'], ['PKKHI', 'Karachi'], ['LKCMB', 'Colombo'], ['BDCGP', 'Chittagong'],
  ['AEJEA', 'Jebel Ali'], ['SAJED', 'Jeddah'], ['TRMER', 'Mersin'], ['SGSIN', 'Singapore'], ['HKHKG', 'Hong Kong'], ['KRPUS', 'Busan'], ['JPYOK', 'Yokohama'], ['MYPKG', 'Port Klang'], ['THLCH', 'Laem Chabang'], ['VNSGN', 'Ho Chi Minh City'],
  ['FRLEH', 'Le Havre'], ['FRMRS', 'Marseille'], ['BEANR', 'Antwerp'], ['NLRTM', 'Rotterdam'], ['DEHAM', 'Hamburg'], ['ESVLC', 'Valencia'], ['ITGOA', 'Genoa'], ['GBFXT', 'Felixstowe'],
  ['USNYC', 'New York'], ['USHOU', 'Houston'], ['BRSSZ', 'Santos'],
];
/** Landlocked countries -> gateway countries whose seaports serve them (discharge port may be in a gateway; final destination stays the landlocked country). */
const LANDLOCKED = { TD: ['CM', 'NG'], CF: ['CM', 'CG'], NE: ['BJ', 'TG', 'NG'], BF: ['CI', 'GH', 'TG'], ML: ['SN', 'CI'], ET: ['DJ'], UG: ['KE', 'TZ'], RW: ['TZ', 'KE'], BI: ['TZ'], SS: ['KE'], ZM: ['TZ', 'MZ', 'ZA'], ZW: ['MZ', 'ZA'], BW: ['ZA'] };
const SEAPORTS = SEAPORT_ROWS.map(([code, name]) => ({ code, name, country: code.slice(0, 2) }));
/** Merge admin-managed ports (sea_ports + countries tables) into SEAPORTS; cached 30 s. Call before validating or listing ports. */
let portsAt = 0;
async function loadPorts(force) {
  if (!force && Date.now() - portsAt < 30000) return SEAPORTS;
  try {
    const { sequelize } = require('../models');
    const rows = await sequelize.query("SELECT p.name, p.port_code, p.status, c.iso2 FROM sea_ports p JOIN countries c ON c.id = p.country_id", { type: 'SELECT' });
    const byCode = new Map(SEAPORTS.map((x) => [x.code, x]));
    const cs = await sequelize.query("SELECT iso2, landlocked, gateway_countries FROM countries WHERE landlocked IN (1, true) OR gateway_countries IS NOT NULL", { type: 'SELECT' }).catch(() => []);
    for (const c of cs) { const g = String(c.gateway_countries || '').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean); if (g.length) LANDLOCKED[String(c.iso2).toUpperCase()] = g; else if (!LANDLOCKED[String(c.iso2).toUpperCase()] && c.landlocked) LANDLOCKED[String(c.iso2).toUpperCase()] = []; }
    for (const r of rows) {
      const code = String(r.port_code || '').toUpperCase(); if (!code || !r.iso2) continue;
      const closed = r.status === 'Closed'; const cur = byCode.get(code);
      if (cur) { Object.assign(cur, { name: r.name, country: r.iso2, closed }); } else { const n = { code, name: r.name, country: r.iso2, closed }; SEAPORTS.push(n); byCode.set(code, n); }
    }
    portsAt = Date.now();
  } catch (e) { /* tables absent (very old DB): static list only */ }
  return SEAPORTS;
}
/** Resolve a seaport from a UN/LOCODE or name (case-insensitive; 'Douala' or 'CMDLA'). */
const portByInput = (v) => { const x = String(v || '').trim().toLowerCase(); return x ? SEAPORTS.find((p) => !p.closed && (p.code.toLowerCase() === x || p.name.toLowerCase() === x || p.name.toLowerCase().startsWith(x + ' '))) : undefined; };
const gatewaysFor = (country) => LANDLOCKED[String(country || '').toUpperCase()] || [];
/** Can a seaport in `portCountry` serve cargo whose origin/destination country is `country`? (same country, or a gateway of a landlocked one). */
const portServes = (portCountry, country) => portCountry === country || gatewaysFor(country).includes(portCountry);
const CONTAINERS = ['20GP', '40GP', '40HC', '20RF', '40RF'];

/** Required document ids for a booking: category docs + transport doc (international) + permits by trade type. */
function requiredDocs({ scope, mode, trade_type, category }) {
  const set = new Set((CATEGORIES[category] || CATEGORIES.general).docs);
  if (scope === 'international') { set.add(MODES[mode].transport); if (trade_type === 'import') set.add('import_permit'); if (trade_type === 'export') set.add('export_permit'); }
  return [...set];
}
/** Required request fields per scope/mode/trade_type; mirrors validateBooking so the app never has to hard-code them. */
function requiredFields({ scope, mode, trade_type, load_type }) {
  const f = ['scope', 'mode', 'trade_type', 'category', 'origin', 'destination', 'cargo_description', 'weight_kg', 'packages', 'pickup_date'];
  if (mode === 'sea') f.push('load_type', 'port_of_loading', 'port_of_discharge'); if (load_type === 'LCL') f.push('volume_cbm'); if (load_type === 'FCL') f.push('container_size');
  if (mode === 'air') f.push('origin_airport', 'destination_airport');
  if (scope === 'international' && trade_type && trade_type !== 'none') f.push('supplier_name', 'origin_country', 'destination_country');
  return f;
}
const OPTIONAL_FIELDS = ['volume_cbm (required for LCL only)', 'container_size (required for FCL only)', 'hs_code', 'dimensions', 'special_handling', 'delivery_requirements', 'cargo_type', 'delivery_time_window'];
const requiredFieldMatrix = () => { const o = {}; for (const mode of ['air', 'sea']) for (const trade_type of ['import', 'export']) o[`international.${mode}.${trade_type}`] = requiredFields({ scope: 'international', mode, trade_type }); o['domestic.air.none'] = requiredFields({ scope: 'domestic', mode: 'air', trade_type: 'none' }); return o; };
/** Machine-readable form schema: which fields the app must mark required for this combination, which are conditional, and the allowed values. */
function formSchema({ scope, mode, trade_type, load_type }) {
  const required = requiredFields({ scope, mode, trade_type, load_type });
  const conditional = mode === 'sea' ? { volume_cbm: { required_when: { load_type: 'LCL' } }, container_size: { required_when: { load_type: 'FCL' } } } : {};
  return { scope: scope || null, mode: mode || null, trade_type: trade_type || null, load_type: load_type || null, required, optional: OPTIONAL_FIELDS.map((x) => x.split(' ')[0]).filter((k) => !required.includes(k)), conditional,
    notes: { ports: 'Sea bookings require port_of_loading and port_of_discharge. For a landlocked destination_country (see landlocked_gateways) the discharge port may be in a gateway country.' }, landlocked_gateways: LANDLOCKED };
}
const AIRPORT_INDEX = new Map(AIRPORTS.map((a) => [a.code, a]));
const airportByCode = (c) => AIRPORT_INDEX.get(String(c || '').trim().toUpperCase());
module.exports = { formSchema, loadPorts, gatewaysFor, portServes, LANDLOCKED, portByInput, airportByCode, requiredFields, requiredFieldMatrix, OPTIONAL_FIELDS, DOCS, CATEGORIES, MODES, AIRPORTS, SEAPORTS, CONTAINERS, requiredDocs, docList: (ids) => ids.map((id) => ({ id, label: DOCS[id] })) };
