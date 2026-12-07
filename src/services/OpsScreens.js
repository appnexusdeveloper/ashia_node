'use strict';
/** Data for the Import/Export and Other Business Customers admin screens: real rows, KPIs from the same engine, per-row actions (rendered as modals). */
const X = require('./OrderEngine');
const Access = require('../support/Access');

const { C, q, str, num } = X;
const API = '/admin/orders-api';
const sel = (n, l, opts, extra = {}) => ({ n, l, t: 'select', opts, ...extra });
const inp = (n, l, t = 'text', extra = {}) => ({ n, l, t, ...extra });
const pill = (v) => v;

async function lookups() {
  const vehicles = (await q("SELECT id, plate, type FROM vehicles WHERE deleted_at IS NULL AND status='Available' ORDER BY plate LIMIT 200")).map((v) => [v.id, `${v.plate} (${v.type})`]);
  const drivers = (await q("SELECT id, name FROM drivers WHERE deleted_at IS NULL AND status='Available' ORDER BY name LIMIT 200")).map((d) => [d.id, d.name]);
  const transporters = (await q("SELECT id, name FROM transporters WHERE deleted_at IS NULL AND status='Active' ORDER BY name LIMIT 200")).map((t) => [t.id, t.name]);
  const warehouses = (await q('SELECT id, name FROM warehouses WHERE deleted_at IS NULL ORDER BY name LIMIT 200')).map((w) => [w.id, w.name]);
  return { vehicles, drivers, transporters, warehouses };
}
const opt = (list, blank = '- select -') => [['', blank], ...list];

function filterSql(query, o = {}) {
  const w = ['o.deleted_at IS NULL']; const r = {};
  if (str(query.q)) { w.push('o.ref LIKE :q'); r.q = `%${str(query.q)}%`; }
  if (str(query.stage)) { w.push('o.stage=:st'); r.st = str(query.stage); }
  if (str(query.category)) { w.push('o.category=:cat'); r.cat = str(query.category); }
  if (str(query.customer_id)) { w.push('o.customer_id=:cu'); r.cu = parseInt(query.customer_id, 10) || 0; }
  if (str(query.from)) { w.push('o.created_at >= :f'); r.f = str(query.from); } if (str(query.to)) { w.push('o.created_at <= :t'); r.t = `${str(query.to)} 23:59:59`; }
  return { w, r };
}

async function tradeOrders(slug, query, user, L) {
  const direction = slug === 'import-orders' ? 'import' : slug === 'export-orders' ? 'export' : str(query.direction);
  const { w, r } = filterSql(query); if (direction) { w.push('o.direction=:dir'); r.dir = direction; }
  const extra = { 'freight-bookings': "AND o.stage NOT IN ('Rejected') AND o.transport_method IN ('sea','air','forwarding')", 'international-transit': "AND o.stage IN ('Shipment Dispatched','International Transit','Destination Port Arrival','Destination Arrival','Import Customs Declaration','Import Customs Processing','Customs Clearance','Final Transportation')", 'ie-shipments': 'AND k.id IS NOT NULL AND s.id IS NOT NULL' }[slug] || '';
  const rows = await q(`SELECT o.*, c.name customer, k.number booking_no, s.number shipment_no, s.status ship_status, s.current_location FROM trade_orders o JOIN customers c ON c.id=o.customer_id LEFT JOIN bookings k ON k.id=o.booking_id LEFT JOIN shipments s ON s.booking_id=o.booking_id AND s.deleted_at IS NULL WHERE ${w.join(' AND ')} ${extra} ORDER BY o.id DESC LIMIT 100`, r);
  const cols = slug === 'freight-bookings' ? ['Order', 'Customer', 'Method', 'Carrier / Freight ref', 'Container', 'Stage'] : slug === 'international-transit' ? ['Order', 'Customer', 'Route', 'Shipment', 'Location', 'Stage'] : slug === 'ie-shipments' ? ['Order', 'Customer', 'Shipment', 'Shipment status', 'Location', 'Stage'] : ['Order', 'Customer', 'Category / Method', 'Route', 'Value', 'Stage'];
  const out = [];
  for (const o of rows) {
    const st = X.stagesOf(o.direction); const next = st[st.indexOf(o.stage) + 1]; const approved = st.indexOf(o.stage) >= st.findIndex((s) => /Order Approved$/.test(s)); const bid = o.booking_id;
    const cells = slug === 'freight-bookings' ? [o.ref, o.customer, C.METHODS[o.transport_method], `${o.carrier || '-'} / ${o.freight_ref || '-'}`, o.container_no || '-', o.stage]
      : slug === 'international-transit' ? [o.ref, o.customer, `${o.origin_country} → ${o.destination_country}`, o.shipment_no || '-', o.current_location || 'Not recorded', o.stage]
      : slug === 'ie-shipments' ? [o.ref, o.customer, o.shipment_no, o.ship_status, o.current_location || 'Not recorded', o.stage]
      : [`${o.ref} (${o.booking_no || ''})`, o.customer, `${C.TRADE_CATEGORIES[o.category] ? C.TRADE_CATEGORIES[o.category].label : o.category} / ${C.METHODS[o.transport_method]}`, `${o.origin_country} → ${o.destination_country}`, `${num(o.cargo_value).toLocaleString()} ${o.currency}`, o.stage];
    const actions = [{ label: 'Details', href: '/admin/trade/order/' + o.id }];
    if (user.canWrite && next) {
      const f = [sel('stage', 'Move to stage', [[next, next]]), inp('note', 'Note (optional)')];
      if (next === 'Shipment Dispatched') f.push(sel('transporter_id', 'Transporter', opt(L.transporters)), sel('vehicle_id', 'Vehicle', opt(L.vehicles)), sel('driver_id', 'Driver', opt(L.drivers)));
      if (next === 'Delivered') f.push(inp('receiver_name', 'Receiver name'), inp('receiver_phone', 'Receiver phone'));
      actions.push({ label: `Next: ${next}`, url: `${API}/trade/${o.id}/stage`, title: `${o.ref} → ${next}`, fields: f });
    }
    if (user.canWrite && !approved && o.stage !== 'Rejected') actions.push({ label: 'Reject', url: `${API}/trade/${o.id}/reject`, title: `Reject ${o.ref}`, fields: [inp('reason', 'Reason (shown to the customer)', 'textarea', { req: 1 })], danger: 1 });
    if (user.canWrite && approved && bid) actions.push({ label: 'Quote', url: `/admin/workflow/bookings/${bid}/quotation`, title: `Quotation for ${o.ref}`, fields: ['freight', 'pickup', 'packaging', 'handling', 'customs', 'insurance', 'additional', 'taxes'].map((k) => inp(`lines.${k}`, `${k[0].toUpperCase()}${k.slice(1)} charges`, 'number', { val: 0 })).concat([inp('currency', 'Currency', 'text', { val: 'XAF' }), inp('valid_until', 'Valid until', 'date', { req: 1 }), inp('terms', 'Terms', 'textarea')]) });
    if (user.canWrite && approved && o.transport_method === 'sea') actions.push({ label: 'Container', url: `${API}/trade/${o.id}/container`, title: `Container for ${o.ref}`, fields: [inp('container_no', 'Container number (ABCD1234567)', 'text', { req: 1, val: o.container_no || '' }), sel('container_size', 'Size', [['20', '20 ft'], ['40', '40 ft'], ['45', '45 ft']]), inp('container_type', 'Type (GP, HC, RF...)', 'text', { val: 'GP' }), inp('seal_no', 'Seal number'), sel('warehouse_id', 'Warehouse', opt(L.warehouses))] });
    if (user.canWrite && approved) actions.push({ label: 'Freight', url: `${API}/trade/${o.id}/freight`, title: `Freight booking ${o.ref}`, fields: [inp('carrier', 'Carrier', 'text', { val: o.carrier || '' }), inp('freight_ref', 'Freight / AWB / BL reference', 'text', { val: o.freight_ref || '' }), sel('warehouse_id', 'Warehouse', opt(L.warehouses))] });
    if (user.canWrite && approved) actions.push({ label: 'Customs decl.', url: `${API}/trade/${o.id}/customs`, title: `Customs declaration ${o.ref}`, fields: [sel('kind', 'Declaration type', [['import', 'Import'], ['export', 'Export']], { val: o.direction }), inp('border', 'Border / port'), inp('broker', 'Broker')] });
    out.push({ cells, status: o.stage, actions, link: `${API}/trade/${o.id}` });
  }
  const cust = (await q('SELECT id, name FROM customers WHERE deleted_at IS NULL ORDER BY name LIMIT 300')).map((c) => [c.id, c.name]);
  const create = user.canWrite && ['import-orders', 'export-orders'].includes(slug) ? { label: 'New ' + direction + ' order', url: '/admin/ie-api/orders', title: 'New ' + direction + ' order', fields: [inp('direction', 'Direction', 'hidden', { val: direction }), sel('customer_id', direction === 'import' ? 'Importer (customer)' : 'Exporter (customer)', opt(cust)), sel('category', 'Category', Object.entries(C.TRADE_CATEGORIES).map(([k, v]) => [k, v.label])), sel('transport_method', 'Transport mode', Object.entries(C.METHODS)), sel('load_type', 'Load type (sea)', [['', '-'], ['FCL', 'FCL'], ['LCL', 'LCL']]), inp('order_ref', direction === 'import' ? 'Purchase order no.' : 'Sales order no.'), inp('origin_country', 'Origin country', 'text', { req: 1 }), inp('destination_country', 'Destination country', 'text', { req: 1 }), inp('port_loading', 'Port / airport of loading'), inp('port_discharge', 'Port / airport of discharge'), inp('counterparty', direction === 'import' ? 'Supplier company' : 'Consignee', 'text', { req: 1 }), inp('hs_code', 'HS code'), inp('quantity', 'Quantity', 'number', { req: 1 }), inp('weight_kg', 'Weight (kg)', 'number', { req: 1 }), inp('volume_cbm', 'Volume (cbm)', 'number'), inp('cargo_value', 'Cargo value', 'number', { req: 1 }), inp('currency', 'Currency', 'text', { val: 'USD' }), inp('expected_date', 'Expected date', 'date', { req: 1 }), inp(direction === 'import' ? 'destination_address' : 'pickup_address', direction === 'import' ? 'Delivery address' : 'Pickup address', 'text', { req: 1 }), inp('description', 'Goods description')] } : undefined;
  return { cols, rows: out, filters: ['q', 'category', 'stage', 'from', 'to'], kind: 'trade', create };
}
async function documents(slug, query, user) {
  const dir = slug === 'import-documentation' ? 'import' : 'export'; const r = { d: dir }; let extra = '';
  if (str(query.status)) { extra += ' AND f.status=:s'; r.s = str(query.status); }
  const rows = await q(`SELECT f.*, o.ref, o.direction, c.name customer FROM freight_documents f JOIN trade_orders o ON o.id=f.owner_id JOIN customers c ON c.id=f.customer_id WHERE f.owner_type='trade' AND f.deleted_at IS NULL AND o.direction=:d ${extra} ORDER BY f.id DESC LIMIT 100`, r);
  return { cols: ['Order', 'Customer', 'Document', 'File', 'Status', 'Reviewer note'], rows: rows.map((d) => ({ cells: [d.ref, d.customer, C.DOCS[d.doc_type] || d.doc_type, d.original_name, d.status, d.reviewer_note || '-'], status: d.status,
    actions: [{ label: 'View', href: `${API}/documents/${d.id}/file` }, ...(user.canWrite ? [{ label: 'Verify', url: `${API}/documents/${d.id}/verify`, title: `Verify ${C.DOCS[d.doc_type] || d.doc_type}`, fields: [sel('status', 'Decision', C.DOC_STATUS.filter((s) => s !== 'Pending').map((s) => [s, s]), { val: 'Under Review' }), inp('note', 'Note (required to reject / request information)', 'textarea')] }] : [])] })), filters: ['status'], statuses: C.DOC_STATUS, kind: 'docs' };
}
async function customs(slug, query, user) {
  const rows = await q("SELECT d.*, o.ref, c.name customer FROM customs_declarations d LEFT JOIN trade_orders o ON o.booking_id=d.booking_id LEFT JOIN customers c ON c.id=d.customer_id WHERE d.deleted_at IS NULL AND d.booking_id IS NOT NULL ORDER BY d.id DESC LIMIT 100");
  return { cols: ['Declaration', 'Order', 'Customer', 'Type', 'Border / port', 'Charges', 'Status', 'Missing documents', 'External'], rows: rows.map((d) => ({ cells: [d.number, d.ref || '-', d.customer || '-', d.kind, d.border || '-', d.charges == null ? '-' : `${num(d.charges).toLocaleString()} ${d.currency || ''}`, d.status, d.missing_docs || '-', d.external_ref ? `Gateway ref ${d.external_ref}` : '-'], status: d.status,
    actions: user.canWrite ? [...(require('./CustomsGateway').configured() && !d.external_ref && !['Cleared', 'Rejected'].includes(d.status) ? [{ label: 'Submit to customs gateway', url: `${API}/customs/${d.id}/submit`, title: `Submit ${d.number} to the customs gateway`, fields: [] }] : []), { label: 'Update', url: `/admin/workflow/customs/${d.id}`, title: `Update ${d.number}`, fields: [sel('status', 'Status', [['', '- keep -'], ['Documents Pending', 'Documents Pending'], ['In Progress', 'In Progress'], ['Cleared', 'Cleared'], ['Rejected', 'Rejected']]), inp('charges', 'Customs charges', 'number'), inp('currency', 'Currency', 'text', { val: d.currency || 'XAF' }), inp('missing_docs', 'Missing documents (comma separated)'), inp('notes', 'Note for the customer', 'textarea')] }] : [] })), filters: [], kind: 'customs' };
}
async function rulesScreen() {
  const rows = await q('SELECT * FROM document_rules ORDER BY id DESC LIMIT 200'); const on = (r) => r.active === 1 || r.active === true || r.active === '1';
  return { cols: ['Jurisdiction', 'Applies to', 'Document', 'Action', 'Note', 'Active'], kind: 'rules', filters: [], rows: rows.map((r) => ({ cells: [r.jurisdiction, [r.direction || 'any direction', r.category || 'any category', r.method || 'any method'].join(' / '), C.DOCS[r.doc_type] || r.doc_type, r.action, r.note || '-', on(r) ? 'Yes' : 'No'], actions: [{ label: on(r) ? 'Disable' : 'Enable', url: `${API}/rules/${r.id}/toggle`, title: `${on(r) ? 'Disable' : 'Enable'} rule`, fields: [] }] })),
    create: { label: 'Add requirement rule', url: `${API}/rules`, title: 'Document requirement rule', fields: [inp('jurisdiction', 'Country (or * for all)', 'text', { req: 1, val: '*' }), sel('direction', 'Direction', [['', 'Any'], ['import', 'Import'], ['export', 'Export']]), sel('category', 'Category', [['', 'Any'], ...Object.entries(C.TRADE_CATEGORIES).map(([k, v]) => [k, v.label])]), sel('method', 'Transport method', [['', 'Any'], ...Object.entries(C.METHODS)]), sel('doc_type', 'Document', Object.entries(C.DOCS)), sel('action', 'Action', [['require', 'Require'], ['waive', 'Waive (not needed)']]), inp('note', 'Legal / regulatory reference', 'textarea')] } };
}
async function profiles() {
  const rows = await q('SELECT p.*, c.code, (SELECT COUNT(*) FROM transport_orders t WHERE t.customer_id=p.customer_id AND t.deleted_at IS NULL) orders FROM business_profiles p JOIN customers c ON c.id=p.customer_id WHERE p.deleted_at IS NULL ORDER BY p.id DESC LIMIT 100');
  return { cols: ['Code', 'Business', 'Category', 'Reg. no.', 'Tax ID', 'City', 'Payment terms', 'Orders', 'Status'], rows: rows.map((p) => ({ cells: [p.code, p.business_name, C.BUSINESS_TYPES[p.category], p.reg_no || '-', p.tax_id || '-', p.city || '-', p.payment_terms, p.orders, p.status], status: p.status, actions: [] })), filters: [], kind: 'profiles',
    create: { label: 'Add business customer', url: `${API}/business/customers`, title: 'Register business customer', fields: [sel('category', 'Category', Object.entries(C.BUSINESS_TYPES)), inp('business_name', 'Business name', 'text', { req: 1 }), inp('reg_no', 'Registration number'), inp('tax_id', 'Tax ID'), inp('city', 'City'), inp('phone', 'Phone'), inp('email', 'Email'), inp('contact_person', 'Contact person'), sel('payment_terms', 'Payment terms', ['Prepaid', 'Net 7', 'Net 15', 'Net 30'].map((x) => [x, x]))] } };
}
function categories() {
  return { cols: ['Category', 'Stages', 'Safety / compliance checks', 'Allowed business types'], kind: 'categories', filters: [], rows: Object.entries(C.TRANSPORT_CATEGORIES).map(([id, c]) => ({ cells: [c.label, c.stages.join(' → '), c.fuel ? 'Fuel-approved tanker, valid permit & inspection, fuel-authorised driver, capacity check' : c.international ? 'Linked import/export order must reach dispatch / delivery' : 'Vehicle & driver availability', Object.entries(C.ALLOWED).filter(([, v]) => v.includes(id)).map(([k]) => C.BUSINESS_TYPES[k]).join(', ')], actions: [] })) };
}
const TCATS = { 'fuel-regional': ['fuel_regional'], 'fuel-city': ['fuel_city'], commodity: ['commodity_regional', 'commodity_international'], construction: ['construction'], 'cash-transactions': ['cash'] };
async function compliance() {
  const td = new Date().toISOString().slice(0, 10); const d10 = (x) => (x ? String(x).slice(0, 10) : '');
  const vs = await q("SELECT * FROM vehicles WHERE deleted_at IS NULL ORDER BY plate LIMIT 200"); const ds = await q('SELECT * FROM drivers WHERE deleted_at IS NULL ORDER BY name LIMIT 200');
  const rows = vs.map((v) => { const bad = []; if (!v.fuel_approved) bad.push('not approved'); if (!v.tanker_capacity) bad.push('no capacity'); if (!v.fuel_permit_expiry || d10(v.fuel_permit_expiry) < td) bad.push('permit'); if (!v.inspection_expiry || d10(v.inspection_expiry) < td) bad.push('inspection');
    return { cells: ['Tanker / vehicle', v.plate, v.type, v.tanker_capacity ? `${v.tanker_capacity} L` : '-', d10(v.fuel_permit_expiry) || '-', d10(v.inspection_expiry) || '-', bad.length ? `Not eligible: ${bad.join(', ')}` : 'Eligible'], actions: [{ label: 'Edit', url: `${API}/compliance/vehicle/${v.id}`, title: `Fuel compliance - ${v.plate}`, fields: [sel('fuel_approved', 'Approved for fuel transport', [['0', 'No'], ['1', 'Yes']], { val: v.fuel_approved ? '1' : '0' }), inp('tanker_capacity', 'Tanker capacity (litres)', 'number', { val: v.tanker_capacity || '' }), inp('fuel_permit_expiry', 'Fuel permit expiry', 'date', { val: d10(v.fuel_permit_expiry) }), inp('inspection_expiry', 'Inspection expiry', 'date', { val: d10(v.inspection_expiry) })] }] }; })
    .concat(ds.map((d) => ({ cells: ['Driver', d.name, d.code, '-', '-', '-', d.fuel_authorized ? 'Fuel-authorised' : 'Not authorised'], actions: [{ label: 'Edit', url: `${API}/compliance/driver/${d.id}`, title: `Fuel authorisation - ${d.name}`, fields: [sel('fuel_authorized', 'Authorised for fuel transport', [['0', 'No'], ['1', 'Yes']], { val: d.fuel_authorized ? '1' : '0' })] }] })));
  return { cols: ['Kind', 'Name / plate', 'Type / code', 'Capacity', 'Permit expiry', 'Inspection expiry', 'Eligibility'], rows, filters: [], kind: 'compliance' };
}
async function transport(slug, query, user, L) {
  const { w, r } = filterSql(query); const cats = TCATS[slug]; if (cats) w.push(`o.category IN (${cats.map((c) => `'${c}'`).join(',')})`);
  const rows = await q(`SELECT o.*, c.name customer FROM transport_orders o JOIN customers c ON c.id=o.customer_id WHERE ${w.join(' AND ')} ORDER BY o.id DESC LIMIT 100`, r); const out = [];
  for (const o of rows) {
    const v = await X.transportView(o); const cat = C.TRANSPORT_CATEGORIES[o.category]; const next = cat.stages[cat.stages.indexOf(o.stage) + 1]; const f = [sel('stage', 'Move to stage', [[next, next]]), inp('note', 'Note (optional)')];
    const gate = next && cat.gates[next];
    if (gate === 'vehicle') f.push(sel('vehicle_id', cat.fuel ? 'Tanker (approved only)' : 'Vehicle', opt(L.vehicles))); if (gate === 'driver') f.push(sel('driver_id', 'Driver', opt(L.drivers)));
    const actions = []; if (user.canWrite && next) actions.push({ label: `Next: ${next}`, url: `${API}/transport/${o.id}/stage`, title: `${o.ref} → ${next}`, fields: f });
    if (user.canWrite && cat.stages.indexOf(o.stage) <= 1 && o.stage !== 'Rejected') actions.push({ label: 'Reject', url: `${API}/transport/${o.id}/reject`, title: `Reject ${o.ref}`, fields: [inp('reason', 'Reason', 'textarea', { req: 1 })], danger: 1 });
    if (user.canWrite && !['Rejected', 'Completed'].includes(o.stage)) {
      actions.push({ label: 'Add trip', url: `${API}/transport/${o.id}/trips`, title: `Load a trip for ${o.ref}`, fields: [inp('qty_loaded', `Quantity loaded (${o.unit || ''})`, 'number', { req: 1 }), sel('vehicle_id', 'Vehicle', opt(L.vehicles)), sel('driver_id', 'Driver', opt(L.drivers))] });
      for (const t of v.trips.filter((x) => x.status !== 'Delivered')) { const nx = t.status === 'Loaded' ? 'Dispatched' : t.status === 'Dispatched' ? 'In Transit' : 'Delivered'; actions.push({ label: `Trip #${t.id}: ${nx}`, url: `${API}/transport/${o.id}/trips/${t.id}/status`, title: `Trip #${t.id} → ${nx}`, fields: [sel('status', 'Status', t.status === 'Dispatched' ? [['In Transit', 'In Transit'], ['Delivered', 'Delivered']] : [[nx, nx]]), inp('qty_delivered', `Delivered quantity (${o.unit || ''}, for Delivered)`, 'number')] }); }
      actions.push({ label: 'Charges', url: `${API}/transport/${o.id}/charges`, title: `Charges for ${o.ref}`, fields: [inp('amount', 'Amount', 'number', { req: 1, val: o.amount || '' }), inp('currency', 'Currency', 'text', { val: o.currency })] });
      if (user.canPay && num(o.amount) > 0 && o.pay_status !== 'Paid') actions.push({ label: 'Record payment', url: `${API}/transport/${o.id}/payments`, title: `Record payment for ${o.ref} (balance ${v.balance})`, fields: [inp('amount', 'Amount received', 'number', { req: 1 }), sel('method', 'Method', [['cash', 'Cash'], ['mobile_money', 'Mobile money'], ['bank_transfer', 'Bank transfer'], ['card', 'Card']]), inp('note', 'Note')] });
    }
    out.push({ cells: [o.ref, o.walk_in_name || o.customer, cat.label, `${o.pickup} → ${o.dropoff}`, o.quantity == null ? '-' : `${v.delivered_qty}/${v.quantity} ${o.unit || ''}`, `${num(o.paid_amount).toLocaleString()} / ${num(o.amount).toLocaleString()} ${o.currency} (${o.pay_status})`, o.stage], status: o.stage, actions });
  }
  return { cols: ['Order', 'Customer', 'Category', 'Route', 'Delivered', 'Paid / Charges', 'Stage'], rows: out, filters: ['q', 'stage', 'from', 'to'], kind: 'transport',
    create: user.canWrite && slug === 'cash-transactions' ? { label: 'New cash transaction', url: `${API}/transport`, title: 'Individual cash transaction', fields: [inp('category', 'Category', 'hidden', { val: 'cash' }), inp('walk_in_name', 'Customer name', 'text', { req: 1 }), inp('walk_in_phone', 'Phone'), inp('cargo_description', 'Cargo description', 'text', { req: 1 }), inp('pickup', 'Pickup location', 'text', { req: 1 }), inp('dropoff', 'Delivery location', 'text', { req: 1 }), inp('quantity', 'Quantity', 'number'), inp('unit', 'Unit', 'text', { val: 'items' }), inp('scheduled_date', 'Date', 'date', { req: 1 })] } : null };
}

async function build(module, slug, query, authUser) {
  const user = { canWrite: true, canPay: await Access.can(authUser, 'finance') };
  const L = await lookups(); let data;
  if (module === 'trade') data = slug === 'document-rules' ? await rulesScreen() : ['import-documentation', 'export-documentation'].includes(slug) ? await documents(slug, query, user) : ['customs-declaration', 'customs-clearance'].includes(slug) ? await customs(slug, query, user) : await tradeOrders(slug, query, user, L);
  else data = slug === 'business-customers' ? await profiles() : slug === 'business-categories' ? categories() : slug === 'fuel-compliance' ? await compliance() : await transport(slug, query, user, L);
  const f = { from: str(query.from) || undefined, to: str(query.to) || undefined };
  const dash = module === 'trade' ? await X.tradeDashboard(f) : await X.businessDashboard(f);
  const LBL = { total_import: 'Import orders', total_export: 'Export orders', pending: 'Pending', approved: 'Approved', in_transit: 'In transit', customs_pending: 'Customs pending', delivered: 'Delivered', freight_revenue: 'Freight revenue (quoted)', business_customers: 'Business customers', total_orders: 'Transport orders', regional_fuel: 'Regional fuel', city_fuel: 'In-city fuel', commodity: 'Commodity', construction: 'Construction', completed_deliveries: 'Completed', pending_deliveries: 'Pending deliveries', cash_transactions: 'Cash transactions', outstanding_payments: 'Outstanding payments' };
  return { ...data, kpis: Object.entries(dash).map(([k, v]) => [LBL[k] || k, Number(v).toLocaleString()]), stagesList: module === 'trade' ? [...new Set([...C.IMPORT_STAGES, ...C.EXPORT_STAGES])] : [...new Set(Object.values(C.TRANSPORT_CATEGORIES).flatMap((c) => c.stages))], categoriesList: module === 'trade' ? Object.entries(C.TRADE_CATEGORIES).map(([k, v]) => [k, v.label]) : [], pill };
}
module.exports = { build };
