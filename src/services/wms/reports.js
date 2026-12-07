'use strict';
/** Dashboard, occupancy, reports/exports and tenant-isolated customer views. All numbers come from the database. */
const C = require('./core');
const S = require('./spec');
const Inv = require('./inventory');
const A = require('./assets');
const B = require('./billing');
const { q, one, val, ts, today, bad, notFound } = C;

const n = async (sql, r) => Number(await val(sql, r)) || 0;
const wf = (w, col = 'warehouse_id') => (w ? ` AND ${col} = :w` : '');

async function occupancy(warehouse_id) {
  const w = warehouse_id || null; const leaf = 'NOT EXISTS (SELECT 1 FROM wms_locations c WHERE c.parent_id = l.id AND c.deleted_at IS NULL)';
  const whs = await q(`SELECT id, name, code, capacity FROM warehouses WHERE deleted_at IS NULL${w ? ' AND id=:w' : ''} ORDER BY name`, { w });
  const rows = [];
  for (const x of whs) {
    const used = await n('SELECT COALESCE(SUM(quantity),0) FROM wms_stock WHERE warehouse_id=:i AND deleted_at IS NULL', { i: x.id });
    const leafCap = await n(`SELECT COALESCE(SUM(capacity),0) FROM wms_locations l WHERE l.warehouse_id=:i AND l.deleted_at IS NULL AND ${leaf}`, { i: x.id });
    const cap = leafCap || x.capacity || 0;   // configured storage locations define capacity; registered capacity is the fallback
    rows.push({ ...x, capacity: cap, occupied: used, available: Math.max(0, cap - used), pct: cap ? Math.round((used / cap) * 1000) / 10 : 0,
      pallets: await n('SELECT COUNT(*) FROM wms_pallets WHERE warehouse_id=:i AND deleted_at IS NULL AND status != \'Dispatched\'', { i: x.id }),
      containers: await n("SELECT COUNT(*) FROM wms_containers WHERE warehouse_id=:i AND deleted_at IS NULL AND status IN ('Arrived','In Yard','Loaded','Unloaded','Ready for Dispatch')", { i: x.id }) });
  }
  const levelRows = async (level) => q(`SELECT z.id, z.code, z.warehouse_id, z.capacity zcap,
      COALESCE((SELECT SUM(l.capacity) FROM wms_locations l WHERE l.path LIKE z.path || '%' AND l.warehouse_id=z.warehouse_id AND l.deleted_at IS NULL AND ${leaf}),0) capacity,
      COALESCE((SELECT SUM(l.occupied) FROM wms_locations l WHERE l.path LIKE z.path || '%' AND l.warehouse_id=z.warehouse_id AND l.deleted_at IS NULL AND ${leaf}),0) occupied, z.zone_class
    FROM wms_locations z WHERE z.level=:lv AND z.deleted_at IS NULL${w ? ' AND z.warehouse_id=:w' : ''} ORDER BY z.code`, { lv: level, w });
  const pct = (r) => ({ ...r, pct: r.capacity ? Math.round((r.occupied / r.capacity) * 1000) / 10 : 0 });
  const bins = await q(`SELECT l.id, l.code, l.capacity, l.occupied, l.zone_class, l.warehouse_id FROM wms_locations l WHERE l.deleted_at IS NULL AND ${leaf}${w ? ' AND l.warehouse_id=:w' : ''} ORDER BY l.code LIMIT 500`, { w });
  const tot = rows.reduce((a, r) => ({ capacity: a.capacity + r.capacity, occupied: a.occupied + r.occupied }), { capacity: 0, occupied: 0 });
  return { totals: { ...tot, available: Math.max(0, tot.capacity - tot.occupied), pct: tot.capacity ? Math.round((tot.occupied / tot.capacity) * 1000) / 10 : 0 }, warehouses: rows,
    zones: (await levelRows('zone')).map(pct), racks: (await levelRows('rack')).map(pct), bins: bins.map(pct),
    pallets: await n(`SELECT COUNT(*) FROM wms_pallets WHERE deleted_at IS NULL AND status != 'Dispatched'${wf(w)}`, { w }),
    containers: rows.reduce((a, r) => a + r.containers, 0) };
}

async function dashboard(warehouse_id) {
  await Inv.expireStock(); await A.checkOffline();
  const w = warehouse_id || null; const r = { w }; const t0 = today() + ' 00:00:00';
  const occ = await occupancy(w);
  const stock = `FROM wms_stock WHERE deleted_at IS NULL${wf(w)}`;
  const kpi = {
    total_warehouses: await n('SELECT COUNT(*) FROM warehouses WHERE deleted_at IS NULL'),
    active_warehouses: await n("SELECT COUNT(*) FROM warehouses WHERE deleted_at IS NULL AND reg_status='Active'"),
    pending_registrations: await n("SELECT COUNT(*) FROM warehouses WHERE deleted_at IS NULL AND reg_status='Pending Approval'"),
    total_capacity: occ.totals.capacity, occupied_capacity: occ.totals.occupied, available_capacity: occ.totals.available, occupancy_pct: occ.totals.pct,
    inventory_items: await n(`SELECT COALESCE(SUM(quantity),0) ${stock}`, r),
    inventory_skus: await n(`SELECT COUNT(DISTINCT product_id) ${stock} AND quantity>0`, r),
    total_containers: await n(`SELECT COUNT(*) FROM wms_containers WHERE deleted_at IS NULL${wf(w)}`, r),
    total_pallets: await n(`SELECT COUNT(*) FROM wms_pallets WHERE deleted_at IS NULL${wf(w)}`, r),
    receiving_today: await n(`SELECT COALESCE(SUM(received_total),0) FROM wms_receipts WHERE deleted_at IS NULL AND status='Completed' AND received_at >= :t${wf(w)}`, { ...r, t: t0 }),
    dispatch_today: await n(`SELECT COALESCE(SUM(i.dispatch_qty),0) FROM wms_dispatch_items i JOIN wms_dispatches d ON d.id=i.dispatch_id WHERE d.dispatched_at >= :t${w ? ' AND d.warehouse_id=:w' : ''}`, { ...r, t: t0 }),
    pending_dispatches: await n(`SELECT COUNT(*) FROM wms_dispatches WHERE deleted_at IS NULL AND status='Open'${wf(w)}`, r),
    low_stock_alerts: await n(`SELECT COUNT(*) FROM wms_products p WHERE p.deleted_at IS NULL AND p.reorder_level > 0 AND COALESCE((SELECT SUM(s.quantity - s.reserved_qty) FROM wms_stock s WHERE s.product_id=p.id AND s.status='Available' AND s.deleted_at IS NULL${wf(w, 's.warehouse_id')}),0) <= p.reorder_level`, r),
    expired_products: await n(`SELECT COALESCE(SUM(quantity),0) ${stock} AND status='Expired'`, r),
    temperature_alerts: await n(`SELECT COUNT(*) FROM wms_alerts WHERE deleted_at IS NULL AND status='Open' AND kind IN ('temperature_high','temperature_low','humidity','sensor_offline')${wf(w)}`, r),
    security_alerts: await n(`SELECT COUNT(*) FROM wms_alerts WHERE deleted_at IS NULL AND status='Open' AND kind IN ('unauthorized_access','geofence_exit')${wf(w)}`, r),
    revenue_billed: await n(`SELECT COALESCE(SUM(total),0) FROM wms_invoices WHERE deleted_at IS NULL AND status != 'Void'${wf(w)}`, r),
    revenue_collected: await n(`SELECT COALESCE(SUM(paid),0) FROM wms_invoices WHERE deleted_at IS NULL AND status != 'Void'${wf(w)}`, r),
  };
  const from = ts(new Date(Date.now() - 13 * 864e5)).slice(0, 10) + ' 00:00:00';
  const flow = await q(`SELECT SUBSTR(CAST(created_at AS CHAR(30)),1,10) d, SUM(CASE WHEN quantity>0 AND type='receipt' THEN quantity ELSE 0 END) inbound, SUM(CASE WHEN type='dispatch' THEN -quantity ELSE 0 END) outbound FROM wms_movements WHERE created_at >= :f${wf(w)} GROUP BY SUBSTR(CAST(created_at AS CHAR(30)),1,10) ORDER BY 1`, { f: from, w });
  return {
    kpi, charts: {
      occupancy: occ.warehouses.map((x) => ({ label: x.name, value: x.pct, occupied: x.occupied, capacity: x.capacity })),
      inventory_by_status: await q(`SELECT status label, COALESCE(SUM(quantity),0) value ${stock} GROUP BY status`, r),
      inventory_by_category: await q(`SELECT COALESCE(p.category,'Uncategorised') label, COALESCE(SUM(s.quantity),0) value FROM wms_stock s JOIN wms_products p ON p.id=s.product_id WHERE s.deleted_at IS NULL${wf(w, 's.warehouse_id')} GROUP BY p.category`, r),
      stock_movement: flow,
      performance: await q(`SELECT wh.name label, (SELECT COUNT(*) FROM wms_receipts x WHERE x.warehouse_id=wh.id AND x.status='Completed' AND x.deleted_at IS NULL) receipts, (SELECT COUNT(*) FROM wms_dispatches x WHERE x.warehouse_id=wh.id AND x.delivery_status IN ('In Transit','Delivered') AND x.deleted_at IS NULL) dispatches FROM warehouses wh WHERE wh.deleted_at IS NULL${w ? ' AND wh.id=:w' : ''}`, { w }),
    },
    recent_activity: await q('SELECT action, entity, entity_id, role, created_at FROM wms_audit ORDER BY id DESC LIMIT 10'),
    recent_transactions: await q(`SELECT m.type, m.quantity, m.ref_no, m.created_at, p.sku FROM wms_movements m LEFT JOIN wms_products p ON p.id=m.product_id WHERE 1=1${wf(w, 'm.warehouse_id')} ORDER BY m.id DESC LIMIT 10`, r),
    alerts: await q(`SELECT id, kind, severity, message, created_at FROM wms_alerts WHERE deleted_at IS NULL AND status='Open'${wf(w)} ORDER BY id DESC LIMIT 10`, r),
    warehouses: await q('SELECT id, name FROM warehouses WHERE deleted_at IS NULL ORDER BY name'),
  };
}

// ───────────── reports
const REPORTS = {
  occupancy: { title: 'Warehouse Occupancy', run: async (f) => ({ cols: ['Warehouse', 'Capacity', 'Occupied', 'Available', 'Occupancy %', 'Pallets', 'Containers'], rows: (await occupancy(f.warehouse_id)).warehouses.map((x) => [x.name, x.capacity, x.occupied, x.available, x.pct, x.pallets, x.containers]) }) },
  valuation: { title: 'Inventory Valuation', run: async (f) => ({ cols: ['SKU', 'Product', 'Warehouse', 'Customer', 'On hand', 'Unit cost', 'Value'], rows: (await q(`SELECT p.sku, p.name, w.name wh, c.name cust, SUM(s.quantity) qty, p.unit_cost, SUM(s.quantity)*p.unit_cost val FROM wms_stock s JOIN wms_products p ON p.id=s.product_id JOIN warehouses w ON w.id=s.warehouse_id LEFT JOIN customers c ON c.id=s.customer_id WHERE s.deleted_at IS NULL AND s.status IN ('Available','Reserved')${wf(f.warehouse_id, 's.warehouse_id')}${wf(f.customer_id, 's.customer_id').replace(':w', ':c')} GROUP BY p.id, w.name, c.name, p.sku, p.name, p.unit_cost`, { w: f.warehouse_id, c: f.customer_id })).map((r) => [r.sku, r.name, r.wh, r.cust, r.qty, r.unit_cost, r.val]) }) },
  receiving: { title: 'Stock Receiving', run: async (f) => range(f, 'SELECT ref_no, supplier, po_ref, stage, status, expected_total, received_total, damaged_total, grn_no, created_at FROM wms_receipts', ['Ref', 'Supplier', 'PO', 'Stage', 'Status', 'Expected', 'Received', 'Damaged', 'GRN', 'Created']) },
  dispatch: { title: 'Stock Dispatch', run: async (f) => range(f, 'SELECT ref_no, customer_name, order_ref, stage, status, delivery_status, gate_pass_no, dispatched_at, created_at FROM wms_dispatches', ['Ref', 'Customer', 'Order', 'Stage', 'Status', 'Delivery', 'Gate pass', 'Dispatched', 'Created']) },
  movements: { title: 'Stock Movements', run: async (f) => range(f, 'SELECT created_at, type, quantity, ref_type, ref_no, reason, balance_after FROM wms_movements', ['Date', 'Type', 'Qty', 'Ref type', 'Ref', 'Reason', 'Balance']) },
  containers: { title: 'Container Movements', run: async (f) => ({ cols: ['Container', 'Event', 'From', 'To', 'Note', 'Date'], rows: (await q(`SELECT c.container_no, m.event, m.from_status, m.to_status, m.note, m.created_at FROM wms_container_moves m JOIN wms_containers c ON c.id=m.container_id WHERE 1=1${f.from ? ' AND m.created_at >= :from' : ''}${f.to ? ' AND m.created_at <= :to' : ''}${wf(f.warehouse_id, 'c.warehouse_id')} ORDER BY m.id DESC`, { from: f.from, to: f.to && f.to + ' 23:59:59', w: f.warehouse_id })).map(Object.values) }) },
  pallets: { title: 'Pallet Utilisation', run: async (f) => ({ cols: ['Pallet', 'Type', 'Status', 'Items', 'Units', 'Batch'], rows: (await q(`SELECT p.pallet_code, p.ptype, p.status, (SELECT COUNT(*) FROM wms_pallet_items i WHERE i.pallet_id=p.id AND i.deleted_at IS NULL) items, (SELECT COALESCE(SUM(quantity),0) FROM wms_pallet_items i WHERE i.pallet_id=p.id AND i.deleted_at IS NULL) units, p.batch_no FROM wms_pallets p WHERE p.deleted_at IS NULL${wf(f.warehouse_id, 'p.warehouse_id')}`, { w: f.warehouse_id })).map(Object.values) }) },
  expiry: { title: 'Expiry & Batch Tracking', run: async (f) => ({ cols: ['SKU', 'Batch', 'Lot', 'Expiry', 'Qty', 'Status', 'Warehouse'], rows: (await q(`SELECT p.sku, s.batch_no, s.lot_no, s.expiry_date, s.quantity, s.status, w.name FROM wms_stock s JOIN wms_products p ON p.id=s.product_id JOIN warehouses w ON w.id=s.warehouse_id WHERE s.deleted_at IS NULL AND s.quantity>0 AND (s.expiry_date IS NOT NULL OR s.batch_no IS NOT NULL)${wf(f.warehouse_id, 's.warehouse_id')} ORDER BY s.expiry_date`, { w: f.warehouse_id })).map(Object.values) }) },
  temperature: { title: 'Temperature History', run: async (f) => ({ cols: ['Sensor', 'Temp °C', 'Humidity %', 'Source', 'Recorded'], rows: (await q(`SELECT s.sensor_code, r.temperature, r.humidity, r.source, r.recorded_at FROM wms_readings r JOIN wms_sensors s ON s.id=r.sensor_id WHERE 1=1${f.from ? ' AND r.recorded_at >= :from' : ''}${f.to ? ' AND r.recorded_at <= :to' : ''}${wf(f.warehouse_id, 's.warehouse_id')} ORDER BY r.recorded_at DESC LIMIT 5000`, { from: f.from, to: f.to && f.to + ' 23:59:59', w: f.warehouse_id })).map(Object.values) }) },
  incidents: { title: 'Security Incidents', run: async (f) => range(f, 'SELECT title, category, severity, status, created_at, resolved_at FROM wms_incidents', ['Title', 'Category', 'Severity', 'Status', 'Reported', 'Resolved']) },
  customer_usage: { title: 'Customer Storage Usage', run: async (f) => ({ cols: ['Customer', 'Units stored', 'SKUs', 'Pallets', 'Containers'], rows: (await q(`SELECT c.name, COALESCE(SUM(s.quantity),0) u, COUNT(DISTINCT s.product_id) k, (SELECT COUNT(*) FROM wms_pallets p WHERE p.customer_id=c.id AND p.deleted_at IS NULL) pl, (SELECT COUNT(*) FROM wms_containers x WHERE x.customer_id=c.id AND x.deleted_at IS NULL) ct FROM customers c JOIN wms_stock s ON s.customer_id=c.id AND s.deleted_at IS NULL${wf(f.warehouse_id, 's.warehouse_id')}${f.customer_id ? ' WHERE c.id=:c' : ''} GROUP BY c.id, c.name`, { w: f.warehouse_id, c: f.customer_id })).map(Object.values) }) },
  revenue: { title: 'Warehouse Revenue', run: async (f) => ({ cols: ['Invoice', 'Customer', 'Period', 'Total', 'Paid', 'Status'], rows: (await q(`SELECT i.number, c.name, i.period_start || ' → ' || i.period_end, i.total, i.paid, i.status FROM wms_invoices i JOIN customers c ON c.id=i.customer_id WHERE i.deleted_at IS NULL AND i.status != 'Void'${f.from ? ' AND i.created_at >= :from' : ''}${f.to ? ' AND i.created_at <= :to' : ''}${wf(f.warehouse_id, 'i.warehouse_id')}${f.customer_id ? ' AND i.customer_id=:c' : ''}`, { from: f.from, to: f.to && f.to + ' 23:59:59', w: f.warehouse_id, c: f.customer_id })).map(Object.values) }) },
  outstanding: { title: 'Outstanding Invoices', run: async (f) => ({ cols: ['Invoice', 'Customer', 'Total', 'Paid', 'Outstanding', 'Status'], rows: (await q(`SELECT i.number, c.name, i.total, i.paid, i.total - i.paid, i.status FROM wms_invoices i JOIN customers c ON c.id=i.customer_id WHERE i.deleted_at IS NULL AND i.status IN ('Unpaid','Partial')${wf(f.warehouse_id, 'i.warehouse_id')}${f.customer_id ? ' AND i.customer_id=:c' : ''}`, { w: f.warehouse_id, c: f.customer_id })).map(Object.values) }) },
  performance: { title: 'Warehouse Performance', run: async (f) => ({ cols: ['Warehouse', 'Receipts completed', 'Dispatches shipped', 'Open alerts', 'Occupancy %'], rows: await Promise.all((await q(`SELECT id, name FROM warehouses WHERE deleted_at IS NULL${f.warehouse_id ? ' AND id=:w' : ''}`, { w: f.warehouse_id })).map(async (x) => [x.name, await n("SELECT COUNT(*) FROM wms_receipts WHERE warehouse_id=:i AND status='Completed'", { i: x.id }), await n("SELECT COUNT(*) FROM wms_dispatches WHERE warehouse_id=:i AND dispatched_at IS NOT NULL", { i: x.id }), await n("SELECT COUNT(*) FROM wms_alerts WHERE warehouse_id=:i AND status='Open'", { i: x.id }), (await occupancy(x.id)).totals.pct])) }) },
};
async function range(f, base, cols) {
  const where = ['deleted_at IS NULL']; const r = {};
  if (f.from) { where.push('created_at >= :from'); r.from = f.from; } if (f.to) { where.push('created_at <= :to'); r.to = f.to + ' 23:59:59'; }
  if (f.warehouse_id) { where.push('warehouse_id = :w'); r.w = f.warehouse_id; } if (f.customer_id && base.includes('customer_id')) { where.push('customer_id = :c'); r.c = f.customer_id; }
  return { cols, rows: (await q(`${base} WHERE ${where.join(' AND ')} ORDER BY 1 DESC LIMIT 5000`, r)).map(Object.values) };
}
async function report(name, f = {}) {
  const r = REPORTS[name]; if (!r) throw notFound('Unknown report.');
  return { name, title: r.title, filters: f, generated_at: ts(), ...(await r.run(f)) };
}
const esc = (v) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function render(rep, format) {
  if (format === 'csv') return { type: 'text/csv', ext: 'csv', body: [rep.cols, ...rep.rows].map((r) => r.map((v) => { const s = String(v ?? ''); return /^[=+\-@]/.test(s) ? `"'${s.replace(/"/g, '""')}"` : /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }).join(',')).join('\n') };
  const html = `<html><head><meta charset="utf-8"><title>${esc(rep.title)}</title><style>body{font-family:Arial;padding:20px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:4px 8px;font-size:12px}th{background:#EAF1FA}</style></head><body><h2>${esc(rep.title)}</h2><p>Generated ${esc(rep.generated_at)}</p><table><tr>${rep.cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr>${rep.rows.map((r) => `<tr>${r.map((v) => `<td>${esc(v)}</td>`).join('')}</tr>`).join('')}</table><script>if(location.search.includes('print'))print()</script></body></html>`;
  if (format === 'xlsx') return { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ext: 'xlsx', body: require('./xlsx').build(rep.title, rep.cols, rep.rows) };
  if (format === 'xls') return { type: 'application/vnd.ms-excel', ext: 'xls', body: html };
  if (format === 'pdf') return { type: 'application/pdf', ext: 'pdf', body: require('../../support/SimplePdf').render(rep.title, [`Generated ${rep.generated_at}`, '', rep.cols.join(' | '), ...rep.rows.map((r) => r.map((v) => String(v ?? '')).join(' | '))]) };
  if (format === 'html') return { type: 'text/html', ext: 'html', body: html };
  return null;
}

// ───────────── customer (tenant-isolated)
async function customerOf(user) {
  const c = await one('SELECT * FROM customers WHERE user_id=:u AND deleted_at IS NULL', { u: user.id });
  if (!c) throw new C.WmsError(403, 'No customer account is linked to this user.');
  return c;
}
const CUST = {
  async warehouses(c) {
    const rows = await q(`SELECT w.id, w.name, w.code, w.city, w.country, w.wtype, w.capacity, w.address, w.operating_hours FROM warehouses w JOIN wms_customers wc ON wc.warehouse_id=w.id AND wc.customer_id=:c AND wc.status='Active' AND wc.deleted_at IS NULL WHERE w.deleted_at IS NULL AND w.reg_status='Active'`, { c: c.id });
    for (const r of rows) { const o = await occupancy(r.id); r.available_capacity = o.totals.available; r.occupancy_pct = o.totals.pct; r.wtype_label = S.WTYPES[r.wtype]; }
    return rows;
  },
  inventory: (c, f) => q(`SELECT s.id, p.sku, p.name, s.quantity, s.reserved_qty, s.status, s.batch_no, s.expiry_date, w.name warehouse, l.code location FROM wms_stock s JOIN wms_products p ON p.id=s.product_id JOIN warehouses w ON w.id=s.warehouse_id LEFT JOIN wms_locations l ON l.id=s.location_id WHERE s.customer_id=:c AND s.deleted_at IS NULL AND s.quantity>0${f.warehouse_id ? ' AND s.warehouse_id=:w' : ''} ORDER BY p.sku`, { c: c.id, w: f.warehouse_id }),
  receipts: (c) => q('SELECT id, ref_no, supplier, po_ref, stage, status, expected_total, received_total, damaged_total, grn_no, received_at, created_at FROM wms_receipts WHERE customer_id=:c AND deleted_at IS NULL ORDER BY id DESC', { c: c.id }),
  dispatches: (c) => q('SELECT id, ref_no, order_ref, stage, status, delivery_status, gate_pass_no, dispatched_at, delivered_at, created_at FROM wms_dispatches WHERE customer_id=:c AND deleted_at IS NULL ORDER BY id DESC', { c: c.id }),
  containers: (c) => q('SELECT id, container_no, size, ctype, status, loaded, arrival_date, departure_date, storage_charges, lat, lng, last_tracked_at FROM wms_containers WHERE customer_id=:c AND deleted_at IS NULL ORDER BY id DESC', { c: c.id }),
  pallets: (c) => q('SELECT id, pallet_code, ptype, status, batch_no, location_id FROM wms_pallets WHERE customer_id=:c AND deleted_at IS NULL ORDER BY id DESC', { c: c.id }),
  allocations: (c) => q(`SELECT l.code location, l.zone_class, p.sku, s.quantity, w.name warehouse FROM wms_stock s JOIN wms_locations l ON l.id=s.location_id JOIN wms_products p ON p.id=s.product_id JOIN warehouses w ON w.id=s.warehouse_id WHERE s.customer_id=:c AND s.quantity>0 AND s.deleted_at IS NULL`, { c: c.id }),
  movements: (c) => q('SELECT m.created_at, m.type, m.quantity, m.ref_no, p.sku FROM wms_movements m LEFT JOIN wms_products p ON p.id=m.product_id WHERE m.customer_id=:c ORDER BY m.id DESC LIMIT 500', { c: c.id }),
  documents: (c) => q('SELECT id, doc_type, title, ref_type, ref_id, mime, created_at, (file_path IS NOT NULL) downloadable FROM wms_documents WHERE customer_id=:c AND deleted_at IS NULL ORDER BY id DESC', { c: c.id }),
  invoices: (c) => q('SELECT id, number, period_start, period_end, total, paid, total - paid outstanding, status FROM wms_invoices WHERE customer_id=:c AND deleted_at IS NULL ORDER BY id DESC', { c: c.id }),
  charges: (c) => q('SELECT ii.description, ii.charge_type, ii.quantity, ii.unit_price, ii.amount, i.number FROM wms_invoice_items ii JOIN wms_invoices i ON i.id=ii.wms_invoice_id WHERE i.customer_id=:c AND i.status != \'Void\' ORDER BY ii.id DESC', { c: c.id }),
  requests: (c) => q('SELECT id, kind, subject, details, status, created_at FROM wms_requests WHERE customer_id=:c AND deleted_at IS NULL ORDER BY id DESC', { c: c.id }),
};
async function customerRequest(c, body) {
  const d = C.coerce(S.T.wms_requests, { ...body, customer_id: c.id, status: 'Pending' });
  if (d.warehouse_id && !(await one("SELECT 1 x FROM wms_customers WHERE customer_id=:c AND warehouse_id=:w AND deleted_at IS NULL", { c: c.id, w: d.warehouse_id }))) throw bad('That warehouse is not assigned to you.', { warehouse_id: 'Invalid.' });
  const id = await C.insert('wms_requests', d); return one('SELECT * FROM wms_requests WHERE id=:i', { i: id });
}

module.exports = { occupancy, dashboard, report, render, REPORTS, customerOf, CUST, customerRequest, B };
