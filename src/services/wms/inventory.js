'use strict';
/** Row locks on Postgres/MySQL so concurrent reserve/dispatch/adjust cannot oversell (SQLite already serialises writers). */
const L = require('./links');
const LOCK = require('../../models').sequelize.getDialect() === 'sqlite' ? '' : ' FOR UPDATE';
/** Warehouses, storage hierarchy, allocation, stock, receiving and dispatch workflows. */
const C = require('./core');
const S = require('./spec');
const { q, one, val, run, tx, insert, update, ts, today, bad, conflict, notFound, audit } = C;

// ───────────── warehouse registration hooks / lifecycle
C.hooks.warehouses = {
  async before(data, cur, user, raw) {
    const wtype = data.wtype || cur?.wtype;
    if (data.wtype && !S.WTYPES[data.wtype]) throw bad('Unknown warehouse type.', { wtype: 'Invalid.' });
    if (data.reg_status && !cur) data.reg_status = 'Pending Approval';            // registration always starts pending
    if (data.reg_status && cur && data.reg_status !== cur.reg_status) throw bad('Change status through the status action.', { reg_status: 'Use status action.' });
    if (!cur) { data.name = data.name || raw.name; if (!data.name) throw bad('Validation failed.', { name: 'Required.' }); data.status = 'Pending'; }
    if (raw.name !== undefined) data.name = String(raw.name).trim();
    if (raw.capacity !== undefined) data.capacity = Math.max(0, parseInt(raw.capacity, 10) || 0);
    if (data.available_capacity != null && data.capacity != null && data.available_capacity > data.capacity) throw bad('Available capacity cannot exceed total capacity.', { available_capacity: 'Too high.' });
    if (data.name && Number(await val('SELECT COUNT(*) FROM warehouses WHERE LOWER(name)=LOWER(:n) AND id != :i', { n: data.name, i: cur?.id || 0 }))) throw conflict('A warehouse with this name already exists.');
    if (data.code && Number(await val('SELECT COUNT(*) FROM warehouses WHERE code=:c AND id != :i', { c: data.code, i: cur?.id || 0 }))) throw conflict('Warehouse code already in use.');
    if (data.details !== undefined || data.wtype) {          // keep only fields relevant to this type
      const allowed = new Set((S.TYPE_FIELDS[wtype] || []).map((f) => f[0]));
      const given = C.jget(data.details ?? raw.details ?? cur?.details, {}); const clean = {};
      for (const k of Object.keys(given)) if (allowed.has(k)) clean[k] = given[k];
      if (wtype === 'bonded' && !clean.customs_licence_no) throw bad('Customs licence number is required for a bonded warehouse.', { 'details.customs_licence_no': 'Required.' });
      if (wtype === 'cold' && (clean.temp_range_min === undefined || clean.temp_range_max === undefined)) throw bad('Temperature range is required for temperature-controlled storage.', { 'details.temp_range': 'Required.' });
      if (wtype === 'cold') data.temp_control = 1;
      data.details = JSON.stringify(clean);
    }
    if (data.wtype) data.type = S.WTYPES[data.wtype].slice(0, 20);
    return data;
  },
  async after(id, data) {
    if (!data.code) await run('UPDATE warehouses SET code = :c WHERE id = :i', { c: 'WH-' + String(id).padStart(4, '0'), i: id });
  },
  async beforeDelete(id) {
    if (Number(await val('SELECT COALESCE(SUM(quantity),0) FROM wms_stock WHERE warehouse_id=:i AND deleted_at IS NULL', { i: id }))) throw conflict('Cannot archive a warehouse that still holds stock.');
  },
};
const TRANSITIONS = { 'Pending Approval': ['Approved', 'Suspended'], Approved: ['Active', 'Suspended'], Active: ['Inactive', 'Suspended'], Inactive: ['Active', 'Suspended'], Suspended: ['Active', 'Inactive'] };
async function setWarehouseStatus(id, to, user) {
  const w = await C.get('warehouses', id);
  if (!S.REG.includes(to)) throw bad('Unknown status.');
  if (!(TRANSITIONS[w.reg_status] || []).includes(to)) throw conflict(`Cannot move a warehouse from ${w.reg_status} to ${to}.`);
  if (to === 'Inactive') await assertClosable(id);
  await update('warehouses', id, { reg_status: to, status: to === 'Active' ? 'Operational' : to, approved_by: to === 'Approved' ? user?.id : w.approved_by });
  await audit(user, 'status', 'warehouses', id, { from: w.reg_status, to });
  return C.get('warehouses', id);
}
/** Closure is blocked while stock, bookings, claims or money are outstanding (suspension for safety is always allowed). */
async function assertClosable(id) {
  const n = async (sql) => Number(await val(sql, { i: id })) || 0; const open = [];
  if (await n('SELECT COALESCE(SUM(quantity),0) FROM wms_stock WHERE warehouse_id=:i AND deleted_at IS NULL')) open.push('stock on hand');
  if (await n("SELECT COUNT(*) FROM wms_bookings WHERE warehouse_id=:i AND status IN ('AWAITING_PAYMENT','CONFIRMED','ACTIVE','CLOSING') AND deleted_at IS NULL")) open.push('open bookings');
  if (await n("SELECT COUNT(*) FROM wms_claims WHERE warehouse_id=:i AND status != 'RESOLVED' AND deleted_at IS NULL")) open.push('unresolved claims');
  if (await n("SELECT COUNT(*) FROM wms_invoices WHERE warehouse_id=:i AND status IN ('Unpaid','Partial') AND deleted_at IS NULL")) open.push('unpaid invoices');
  if (open.length) throw conflict(`The warehouse cannot be closed while it has ${open.join(', ')}.`);
}
async function activeWarehouse(id, t) {
  const w = await one('SELECT * FROM warehouses WHERE id=:i AND deleted_at IS NULL', { i: id }, t);
  if (!w) throw notFound('Warehouse not found.');
  if (w.reg_status !== 'Active') throw conflict(`Warehouse is ${w.reg_status}; it must be Active for stock operations.`);
  return w;
}

// ───────────── storage hierarchy
C.hooks.wms_locations = {
  async before(data, cur) {
    if (data.level && !S.LEVELS.includes(data.level)) throw bad('Invalid level.', { level: 'Invalid.' });
    const lvl = data.level || cur?.level; const wid = data.warehouse_id || cur?.warehouse_id;
    if (data.parent_id !== undefined || !cur) {
      const idx = S.LEVELS.indexOf(lvl);
      if (data.parent_id) {
        const p = await one('SELECT * FROM wms_locations WHERE id=:i AND deleted_at IS NULL', { i: data.parent_id });
        if (!p || p.warehouse_id !== wid) throw bad('Parent must exist in the same warehouse.', { parent_id: 'Invalid.' });
        if (S.LEVELS.indexOf(p.level) !== idx - 1) throw bad(`A ${lvl} must sit directly under a ${S.LEVELS[idx - 1]}.`, { parent_id: 'Wrong level.' });
      } else if (idx !== 0) throw bad(`A ${lvl} needs a parent ${S.LEVELS[idx - 1]}.`, { parent_id: 'Required.' });
    }
    if (data.capacity != null && cur && data.capacity < cur.occupied) throw conflict('Capacity cannot drop below what is already stored.');
    return data;
  },
  async after(id, data) {
    const p = data.parent_id ? await val('SELECT path FROM wms_locations WHERE id=:i', { i: data.parent_id }) : '/';
    await run('UPDATE wms_locations SET path=:p WHERE id=:i', { p: `${p}${id}/`, i: id });
  },
  async beforeDelete(id) {
    if (Number(await val('SELECT COUNT(*) FROM wms_locations WHERE parent_id=:i AND deleted_at IS NULL', { i: id }))) throw conflict('Remove child locations first.');
    if (Number(await val('SELECT COALESCE(SUM(occupied),0) FROM wms_locations WHERE id=:i', { i: id }))) throw conflict('Location still holds stock.');
  },
};

const LEAF = 'NOT EXISTS (SELECT 1 FROM wms_locations c WHERE c.parent_id = l.id AND c.deleted_at IS NULL)';

/** Auto allocation: returns [{location_id, quantity, code}] or throws if capacity would be exceeded. */
async function planAllocation({ warehouse_id, product, quantity, expiry_date }, t) {
  const w = await one('SELECT * FROM warehouses WHERE id=:i', { i: warehouse_id }, t);
  const cold = product.needs_cold || w.wtype === 'cold';
  const classes = product.hazardous ? ['hazard'] : cold ? ['cold'] : product.high_value ? ['secure', 'normal'] : ['normal'];
  const rows = await q(`SELECT l.id, l.code, l.capacity, l.occupied, l.max_weight, l.zone_class, l.temp_min, l.temp_max,
      (l.capacity - l.occupied - COALESCE((SELECT SUM(a.quantity) FROM wms_allocations a WHERE a.location_id = l.id AND a.stock_id IS NULL AND a.rule LIKE 'pending:%' AND a.deleted_at IS NULL),0)) AS free,
      (SELECT COUNT(*) FROM wms_stock s WHERE s.location_id = l.id AND s.product_id = :p AND s.quantity > 0 AND s.deleted_at IS NULL) AS same
    FROM wms_locations l WHERE l.warehouse_id=:w AND l.deleted_at IS NULL AND l.status='Active' AND CAST(l.restricted AS INTEGER)=0 AND ${LEAF}`, { w: warehouse_id, p: product.id }, t);
  let cand = rows.filter((l) => l.free > 0 && classes.includes(l.zone_class));
  if (cold && product.temp_min != null) cand = cand.filter((l) => (l.temp_min == null || l.temp_min <= product.temp_min) && (l.temp_max == null || l.temp_max >= product.temp_max));
  const unitW = Number(product.weight) || 0;
  const rank = (l) => classes.indexOf(l.zone_class);
  cand.sort((a, b) => rank(a) - rank(b) || (b.same > 0) - (a.same > 0) || (expiry_date ? a.code.localeCompare(b.code) : a.free - b.free) || a.code.localeCompare(b.code));
  const out = []; let left = quantity;
  for (const l of cand) {
    if (left <= 0) break;
    let n = Math.min(left, l.free);
    if (l.max_weight && unitW) n = Math.min(n, Math.floor(l.max_weight / unitW));
    if (n > 0) { out.push({ location_id: l.id, code: l.code, quantity: n }); left -= n; }
  }
  if (left > 0) throw conflict(`Not enough suitable free storage (${left} unit(s) cannot be placed). Over-allocation prevented — add capacity or choose another warehouse.`);
  return out;
}

async function bumpLocation(location_id, delta, t) {
  if (!location_id) return;
  const cur = await one('SELECT occupied, capacity FROM wms_locations WHERE id=:i', { i: location_id }, t);
  if (!cur) return;
  if (cur.occupied + delta < 0) throw conflict('Location occupancy cannot go negative.');
  if (cur.occupied + delta > cur.capacity) throw conflict('Location capacity exceeded.');
  await run('UPDATE wms_locations SET occupied = occupied + :d, updated_at=:n WHERE id=:i', { d: delta, n: ts(), i: location_id }, t);
}

async function manualOverride({ warehouse_id, stock_id, location_id, quantity, reason }, user) {
  await C.need(user, 'storage', 'w');
  if (!reason || String(reason).trim().length < 5) throw bad('An override reason is required.', { reason: 'Required (min 5 chars).' });
  return tx(async (t) => {
    const s = await one('SELECT * FROM wms_stock WHERE id=:i AND deleted_at IS NULL' + LOCK, { i: stock_id }, t);
    if (!s) throw notFound('Stock not found.');
    const qty = Number(quantity) || s.quantity; if (qty > s.quantity || qty < 1) throw bad('Invalid quantity.', { quantity: 'Invalid.' });
    const loc = await one('SELECT * FROM wms_locations WHERE id=:i AND deleted_at IS NULL', { i: location_id }, t);
    if (!loc || loc.warehouse_id !== s.warehouse_id) throw bad('Location must be in the same warehouse.', { location_id: 'Invalid.' });
    await bumpLocation(location_id, qty, t); await bumpLocation(s.location_id, -qty, t);
    await moveStockRow(s, qty, location_id, t);
    await insert('wms_allocations', { warehouse_id: s.warehouse_id, stock_id, product_id: s.product_id, location_id, quantity: qty, mode: 'manual', reason, override_by: user.id, rule: 'override' }, t);
    await insert('wms_movements', { product_id: s.product_id, stock_id, warehouse_id: s.warehouse_id, customer_id: s.customer_id, type: 'relocate', quantity: qty, from_location: s.location_id, to_location: location_id, ref_type: 'override', reason, user_id: user.id, balance_after: s.quantity }, t);
    await audit(user, 'allocation_override', 'wms_stock', stock_id, { location_id, quantity: qty, reason });
    return one('SELECT * FROM wms_stock WHERE id=:i', { i: stock_id }, t);
  });
}
/** Move qty of a stock row to a location (splits the row when partial). */
async function moveStockRow(s, qty, location_id, t) {
  if (qty >= s.quantity) { await update('wms_stock', s.id, { location_id }, t); return s.id; }
  if (qty > s.quantity - s.reserved_qty) throw conflict('Part of that stock is reserved and cannot be moved.');
  await run('UPDATE wms_stock SET quantity = quantity - :q, updated_at=:n WHERE id=:i', { q: qty, n: ts(), i: s.id }, t);
  const { id, created_at, updated_at, ...rest } = s; void id; void created_at; void updated_at;
  return insert('wms_stock', { ...rest, quantity: qty, reserved_qty: 0, location_id }, t);
}

// ───────────── stock
const syncStatus = async (id, t) => {
  const s = await one('SELECT * FROM wms_stock WHERE id=:i', { i: id }, t);
  if (!s || !['Available', 'Reserved'].includes(s.status)) return;
  const st = s.quantity > 0 && s.reserved_qty >= s.quantity ? 'Reserved' : 'Available';
  if (st !== s.status) await update('wms_stock', id, { status: st }, t);
};
async function expireStock() {
  await run(`UPDATE wms_stock SET status='Expired', updated_at=:n WHERE deleted_at IS NULL AND quantity>0 AND expiry_date IS NOT NULL AND expiry_date < :d AND status IN ('Available','Reserved') AND reserved_qty = 0`, { n: ts(), d: today() });
}
async function addStock(t, p) {
  const { movement, ref_type, ref_no, user_id, ...row } = p; void movement; void ref_type; void ref_no; void user_id;
  const id = await insert('wms_stock', { stored_at: ts(), status: 'Available', ...row, reserved_qty: 0 }, t);
  await bumpLocation(p.location_id, p.quantity, t);
  await insert('wms_movements', { product_id: p.product_id, stock_id: id, warehouse_id: p.warehouse_id, customer_id: p.customer_id, type: p.movement || 'receipt', quantity: p.quantity, to_location: p.location_id, ref_type: p.ref_type, ref_no: p.ref_no, user_id: p.user_id, balance_after: p.quantity }, t);
  return id;
}
C.hooks.wms_stock = { before() { throw bad('Stock is created through receiving and changed through adjustments, transfers and dispatch.'); } };
C.tbl('wms_stock').noCreate = true;

const HELD = ['On Hold', 'Quarantined', 'Damaged', 'Expired'];
/** Applies a validated quantity change as a ledger movement. */
async function applyDelta(t, id, d, reason, user) {
  const s = await one('SELECT * FROM wms_stock WHERE id=:i AND deleted_at IS NULL' + LOCK, { i: id }, t);
  if (!s) throw notFound();
  if (s.quantity + d < 0) throw conflict('Adjustment would make inventory negative.');
  if (s.quantity + d < s.reserved_qty) throw conflict('Adjustment would drop stock below reserved quantity.');
  await bumpLocation(s.location_id, d, t);
  await run('UPDATE wms_stock SET quantity = quantity + :d, updated_at=:n WHERE id=:i', { d, n: ts(), i: id }, t);
  await insert('wms_movements', { product_id: s.product_id, stock_id: id, warehouse_id: s.warehouse_id, customer_id: s.customer_id, type: 'adjust', quantity: d, reason, user_id: user.id, balance_after: s.quantity + d }, t);
  await syncStatus(id, t);
}
async function adjustStock(id, { delta, reason, status }, user) {
  await C.need(user, 'inventory', 'w');
  const threshold = await require('./bookings').setting('dual_approval_units');
  return tx(async (t) => {
    const s = await one('SELECT * FROM wms_stock WHERE id=:i AND deleted_at IS NULL' + LOCK, { i: id }, t);
    if (!s) throw notFound();
    const why = String(reason || '').trim();
    if (status && status !== s.status) {
      if (!S.STOCK_STATUS.includes(status)) throw bad('Invalid stock status.', { status: 'Invalid.' });
      if (s.reserved_qty > 0 && ['Damaged', 'Quarantined', 'Expired'].includes(status)) throw conflict('Release reservations before changing this stock to ' + status + '.');
      if (HELD.includes(s.status) && !HELD.includes(status)) {          // lifting a hold is a supervisor action
        await C.need(user, 'inventory', 'a');
        if (why.length < 3) throw bad('A reason is required to release held stock.', { reason: 'Required.' });
      }
      await update('wms_stock', id, { status, hold_reason: HELD.includes(status) ? why || null : null }, t);
    }
    const d = Number(delta || 0);
    if (!Number.isInteger(d)) throw bad('Delta must be a whole number.', { delta: 'Invalid.' });
    let pending = null;
    if (d !== 0) {
      if (why.length < 3) throw bad('A reason is required for stock adjustments.', { reason: 'Required.' });
      if (s.quantity + d < 0) throw conflict('Adjustment would make inventory negative.');
      if (s.quantity + d < s.reserved_qty) throw conflict('Adjustment would drop stock below reserved quantity.');
      if (threshold > 0 && Math.abs(d) >= threshold) pending = await insert('wms_adjustments', { stock_id: id, delta: d, reason: why, status: 'Pending', requested_by: user.id }, t);
      else await applyDelta(t, id, d, why, user);
    }
    await syncStatus(id, t); await audit(user, pending ? 'adjust_requested' : 'adjust', 'wms_stock', id, { delta: d, reason: why, status });
    const row = await one('SELECT * FROM wms_stock WHERE id=:i', { i: id }, t);
    return pending ? { ...row, pending_approval: true, adjustment_id: pending } : row;
  });
}
async function transferStock(id, { to_location, quantity }, user) {
  await C.need(user, 'inventory', 'w');
  return tx(async (t) => {
    const s = await one('SELECT * FROM wms_stock WHERE id=:i AND deleted_at IS NULL' + LOCK, { i: id }, t);
    if (!s) throw notFound();
    const qty = Number(quantity) || s.quantity;
    const loc = await one('SELECT * FROM wms_locations WHERE id=:i AND deleted_at IS NULL AND status=\'Active\'', { i: to_location }, t);
    if (!loc || loc.warehouse_id !== s.warehouse_id) throw bad('Target location must be an active location in the same warehouse.', { to_location: 'Invalid.' });
    if (loc.restricted) throw conflict('Target location is restricted.');
    if (qty < 1 || qty > s.quantity) throw bad('Invalid quantity.', { quantity: 'Invalid.' });
    await bumpLocation(to_location, qty, t); await bumpLocation(s.location_id, -qty, t);
    await moveStockRow(s, qty, to_location, t);
    await insert('wms_movements', { product_id: s.product_id, stock_id: id, warehouse_id: s.warehouse_id, customer_id: s.customer_id, type: 'transfer', quantity: qty, from_location: s.location_id, to_location, user_id: user.id, balance_after: s.quantity }, t);
    return one('SELECT * FROM wms_stock WHERE id=:i', { i: id }, t);
  });
}

// ───────────── receiving
const nextOf = (stages, cur) => stages[stages.indexOf(cur) + 1];
C.hooks.wms_receipts = { noop: true };
async function createReceipt(body, user) {
  await C.need(user, 'receiving', 'w');
  const head = C.coerce(S.T.wms_receipts, body); const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length) throw bad('At least one item is required.', { items: 'Required.' });
  return tx(async (t) => {
    const w = await activeWarehouse(head.warehouse_id, t);
    await require('./controls').assertBond(head.warehouse_id, t);
    if (head.customer_id && !(await one('SELECT id FROM customers WHERE id=:i', { i: head.customer_id }, t))) throw bad('Unknown customer.', { customer_id: 'Invalid.' });
    await L.resolveOrderLinks(head, t); await L.checkFleet(head, t);
    if (head.storage_booking_id) {                   // inbound against a storage booking
      const b = await one('SELECT * FROM wms_bookings WHERE id=:i AND deleted_at IS NULL', { i: head.storage_booking_id }, t);
      if (!b || !['CONFIRMED', 'ACTIVE'].includes(b.status)) throw conflict('Inbound needs a confirmed (paid or credit-approved) storage booking.');
      if (b.warehouse_id !== head.warehouse_id || (head.customer_id && b.customer_id !== head.customer_id)) throw bad('The booking is for a different warehouse or customer.', { storage_booking_id: 'Mismatch.' });
      head.customer_id = b.customer_id;
      const expected = items.reduce((n, i) => n + (Number(i.expected_qty) || 0), 0);
      const already = Number(await val("SELECT COALESCE(SUM(CASE WHEN status='Completed' THEN received_total ELSE expected_total END),0) FROM wms_receipts WHERE storage_booking_id=:i AND status != 'Rejected' AND deleted_at IS NULL", { i: b.id }, t));
      if (already + expected > b.quantity) throw conflict(`This exceeds the booked quantity (${b.quantity}; ${already} already inbound).`);
    }
    head.ref_no = await C.seqNo('RCV', 'wms_receipts'); head.stage = 'ASN Received'; head.status = 'Open'; head.created_by = user?.id;
    head.expected_total = 0;
    const id = await insert('wms_receipts', head, t);
    for (const it of items) {
      const d = C.coerce(S.T.wms_receipt_items, { ...it, receipt_id: id });
      const p = await one('SELECT * FROM wms_products WHERE id=:i AND deleted_at IS NULL', { i: d.product_id }, t);
      if (!p) throw bad('Unknown product.', { product_id: 'Invalid.' });
      if (d.expected_qty < 1) throw bad('Expected quantity must be at least 1.', { expected_qty: 'Invalid.' });
      if (head.customer_id && p.customer_id && p.customer_id !== head.customer_id) throw bad(`Product ${p.sku} belongs to another customer.`, { product_id: 'Wrong customer.' });
      head.expected_total += d.expected_qty;
      await insert('wms_receipt_items', { received_qty: 0, damaged_qty: 0, ...d, receipt_id: id }, t);
    }
    await update('wms_receipts', id, { expected_total: head.expected_total }, t);
    await audit(user, 'create', 'wms_receipts', id, { ref: head.ref_no, wh: w.code });
    return id;
  }).then((id) => receiptDetail(id));
}
async function receiptDetail(id, scope = {}) {
  const r = await C.get('wms_receipts', id, scope);
  r.items = await q('SELECT i.*, p.sku, p.name product_name, p.serial_tracked, p.imei_tracked, p.barcode, p.category FROM wms_receipt_items i JOIN wms_products p ON p.id = i.product_id WHERE i.receipt_id=:i AND i.deleted_at IS NULL ORDER BY i.id', { i: id });
  r.next_stage = r.status === 'Open' ? nextOf(S.RECEIPT_STAGES, r.stage) || null : null; r.stages = S.RECEIPT_STAGES;
  return r;
}
async function advanceReceipt(id, body, user) {
  await C.need(user, 'receiving', 'w');
  return tx(async (t) => {
    const r = await one('SELECT * FROM wms_receipts WHERE id=:i AND deleted_at IS NULL' + LOCK, { i: id }, t);
    if (!r) throw notFound();
    if (r.status !== 'Open') throw conflict(`Receipt is ${r.status}.`);
    const to = nextOf(S.RECEIPT_STAGES, r.stage);
    if (!to) throw conflict('Receipt already completed.');
    if (body.to && body.to !== to) throw conflict(`Next step must be "${to}" (not "${body.to}"). Steps cannot be skipped.`);
    const w = await activeWarehouse(r.warehouse_id, t);
    const items = await q('SELECT i.*, p.sku, p.barcode, p.serial_tracked, p.imei_tracked, p.category, p.needs_cold FROM wms_receipt_items i JOIN wms_products p ON p.id=i.product_id WHERE i.receipt_id=:i AND i.deleted_at IS NULL', { i: id }, t);
    const patch = { stage: to }; const given = Array.isArray(body.items) ? body.items : [];
    const by = (iid) => given.find((g) => Number(g.id) === iid) || {};
    switch (to) {
      case 'Vehicle Arrived':
        if (!r.vehicle_no && !r.container_no && !body.vehicle_no && !body.container_no) throw bad('Vehicle or container details are required.', { vehicle_no: 'Required.' });
        Object.assign(patch, { arrived_at: ts(), vehicle_no: r.vehicle_no || body.vehicle_no, container_no: r.container_no || body.container_no, driver_name: r.driver_name || body.driver_name });
        if (patch.container_no) { const c = await one('SELECT * FROM wms_containers WHERE container_no=:n AND deleted_at IS NULL', { n: patch.container_no }, t); if (c) { patch.container_id = c.id; await require('./assets').setContainerStatus(c.id, 'Arrived', user, t, { warehouse_id: r.warehouse_id, note: 'Inbound ' + r.ref_no }, true); } }
        break;
      case 'Gate Entry':
        await insert('wms_access_logs', { warehouse_id: r.warehouse_id, person: r.driver_name || body.driver_name, vehicle_no: r.vehicle_no, direction: 'in', purpose: 'Receiving ' + r.ref_no, ref_type: 'receipt', ref_id: id, gate: body.gate || 'Main', authorised: 1, user_id: user?.id }, t);
        break;
      case 'Documents Verified': {
        if (!body.documents_ok) throw bad('Confirm that the documents were verified.', { documents_ok: 'Required.' });
        if (w.wtype === 'bonded' && !Number(await val("SELECT COUNT(*) FROM wms_documents WHERE ref_type='receipt' AND ref_id=:i AND deleted_at IS NULL", { i: id }, t))) throw conflict('Bonded receipts need at least one uploaded customs document first.');
        patch.documents_ok = 1; break; }
      case 'Quantity Verified': {
        if (!given.length) throw bad('Enter received and damaged quantities for each line.', { items: 'Required.' });
        let rt = 0; let dt = 0;
        for (const it of items) {
          const g = by(it.id); const rec = g.received_qty === undefined ? it.expected_qty : Number(g.received_qty); const dmg = Number(g.damaged_qty || 0);
          if (![rec, dmg].every((n) => Number.isInteger(n) && n >= 0)) throw bad('Quantities must be whole numbers ≥ 0.', { items: 'Invalid.' });
          const upd = { received_qty: rec, damaged_qty: dmg };
          for (const k of ['batch_no', 'lot_no', 'mfg_date', 'expiry_date', 'moisture_pct', 'quality_grade', 'condition', 'serial_no', 'imei']) if (g[k] !== undefined && g[k] !== '') upd[k] = g[k];
          const merged = { ...it, ...upd };
          if (rec > 0) {                           // type-specific data requirements
            if (w.wtype === 'fmcg' && (!merged.batch_no || !merged.expiry_date)) throw bad(`Batch number and expiry date are required for ${it.sku}.`, { items: 'Batch/expiry required.' });
            if (w.wtype === 'agri' && (!merged.lot_no || merged.moisture_pct == null)) throw bad(`Lot number and moisture % are required for ${it.sku}.`, { items: 'Lot/moisture required.' });
            if (w.wtype === 'electronics' && !merged.serial_no && !merged.imei) throw bad(`Serial number or IMEI is required for ${it.sku} in an electronics warehouse.`, { items: 'Serial/IMEI required.' });
            if (w.wtype === 'vehicle') { const vins = String(merged.serial_no || '').split(',').map((x) => x.trim()).filter(Boolean); if (vins.length !== rec) throw bad(`${it.sku} needs ${rec} chassis/VIN number(s) (one per vehicle/machine, in Serial numbers).`, { items: 'VIN required.' }); }
            if (w.wtype === 'container_yard' && !r.container_no) throw bad('A container number on the receipt is required for a container yard.', { items: 'Container no. required.' });
            if (it.serial_tracked) { const n = String(merged.serial_no || '').split(',').map((x) => x.trim()).filter(Boolean); if (n.length !== rec || new Set(n).size !== n.length) throw bad(`${it.sku} needs ${rec} unique serial number(s) (comma-separated).`, { items: 'Serial numbers required.' }); upd.serial_no = n.join(','); }
          }
          await update('wms_receipt_items', it.id, upd, t); rt += rec; dt += dmg;
        }
        patch.received_total = rt; patch.damaged_total = dt;
        await require('./controls').recordDiscrepancies(t, r, await q('SELECT * FROM wms_receipt_items WHERE receipt_id=:i AND deleted_at IS NULL', { i: id }, t));
        break; }
      case 'Quality Inspected': {
        const res = body.result; if (!['Approved', 'Rejected'].includes(res)) throw bad('Inspection result must be Approved or Rejected.', { result: 'Required.' });
        patch.inspection = res; patch.inspection_notes = body.notes || null;
        if (res === 'Rejected') { patch.status = 'Rejected'; patch.stage = r.stage; await audit(user, 'reject', 'wms_receipts', id, { notes: body.notes }); }
        break; }
      case 'Scanned': {
        for (const it of items.filter((x) => x.received_qty > 0)) {
          const g = by(it.id); const ok = body.confirm_manual || [it.barcode, it.sku].filter(Boolean).includes(String(g.code || ''));
          if (!ok) throw bad(`Scan mismatch for ${it.sku}: expected barcode/SKU.`, { items: 'Scan mismatch.' });
          await update('wms_receipt_items', it.id, { scanned: 1 }, t);
        }
        break; }
      case 'Storage Allocated': {
        if (r.inspection !== 'Approved') throw conflict('Stock can only be allocated after the inspection is approved.');
        for (const it of items.filter((x) => x.received_qty > 0)) {
          const p = await one('SELECT * FROM wms_products WHERE id=:i', { i: it.product_id }, t);
          const man = by(it.id).location_id;
          let plan;
          if (man) {                                   // manual override with audit
            await C.need(user, 'storage', 'w'); if (!body.override_reason) throw bad('Override reason is required.', { override_reason: 'Required.' });
            const l = await one(`SELECT l.*, (l.capacity - l.occupied) free FROM wms_locations l WHERE id=:i AND warehouse_id=:w AND deleted_at IS NULL AND status='Active'`, { i: man, w: r.warehouse_id }, t);
            if (!l || l.free < it.received_qty) throw conflict(`Chosen location cannot hold ${it.received_qty} unit(s).`);
            plan = [{ location_id: l.id, quantity: it.received_qty, manual: true }];
          } else plan = await planAllocation({ warehouse_id: r.warehouse_id, product: p, quantity: it.received_qty, expiry_date: it.expiry_date }, t);
          for (const pl of plan) await insert('wms_allocations', { warehouse_id: r.warehouse_id, product_id: it.product_id, location_id: pl.location_id, quantity: pl.quantity, mode: pl.manual ? 'manual' : 'auto', reason: pl.manual ? body.override_reason : null, override_by: pl.manual ? user.id : null, rule: `pending:${it.id}` }, t);
          await update('wms_receipt_items', it.id, { location_id: plan[0].location_id }, t);
          if (plan[0].manual) await audit(user, 'allocation_override', 'wms_receipt_items', it.id, { location: man, reason: body.override_reason });
        }
        break; }
      case 'Inventory Updated': {
        if (r.inspection !== 'Approved') throw conflict('Inventory can only be updated after inspection approval.');
        for (const it of items) {
          const base = { product_id: it.product_id, warehouse_id: r.warehouse_id, customer_id: r.customer_id, batch_no: it.batch_no, lot_no: it.lot_no, mfg_date: it.mfg_date, expiry_date: it.expiry_date, moisture_pct: it.moisture_pct, quality_grade: it.quality_grade, condition: it.condition, container_id: r.container_id, receipt_id: id, ref_type: 'receipt', ref_no: r.ref_no, user_id: user?.id };
          const expired = it.expiry_date && it.expiry_date < today();
          const allocs = await q(`SELECT * FROM wms_allocations WHERE rule = :r AND deleted_at IS NULL AND stock_id IS NULL`, { r: `pending:${it.id}` }, t);
          const serials = it.serial_no ? it.serial_no.split(',') : null; const imeis = it.imei ? it.imei.split(',') : [];
          let k = 0; let goodLeft = it.expected_qty; const added = [];
          for (const a of allocs) {
            let sid;
            if (serials) { for (let n = 0; n < a.quantity; n++, k++) { sid = await addStock(t, { ...base, quantity: 1, location_id: a.location_id, serial_no: serials[k], imei: imeis[k] || null, status: expired ? 'Expired' : 'Available' }); added.push(sid); } }
            else { sid = await addStock(t, { ...base, quantity: a.quantity, location_id: a.location_id, status: expired ? 'Expired' : it.quality_grade === 'Quarantine' ? 'Quarantined' : 'Available' }); added.push(sid); }
            await run("UPDATE wms_allocations SET stock_id=:s, rule='done', updated_at=:n WHERE id=:i", { s: sid, n: ts(), i: a.id }, t);
          }
          await holdExcess(t, added, goodLeft, it.id);
          if (it.damaged_qty > 0) await addStock(t, { ...base, quantity: it.damaged_qty, location_id: null, status: 'Damaged', condition: 'Damaged' });
        }
        break; }
      case 'GRN Issued': {
        patch.grn_no = r.grn_no || await C.seqNo('GRN', 'wms_receipts');
        await insert('wms_documents', { warehouse_id: r.warehouse_id, customer_id: r.customer_id, ref_type: 'receipt', ref_id: id, doc_type: 'GRN', title: `Goods Received Note ${patch.grn_no}`, uploaded_by: user?.id }, t);
        if (r.customer_id) await notify(r.customer_id, 'GRN issued', `Goods received note ${patch.grn_no} for ${r.ref_no}.`, t);
        break; }
      case 'Completed': patch.status = 'Completed'; patch.received_at = ts();
        if (r.storage_booking_id) {
          const b = await one('SELECT * FROM wms_bookings WHERE id=:i', { i: r.storage_booking_id }, t);
          if (b && b.status === 'CONFIRMED') { await update('wms_bookings', b.id, { status: 'ACTIVE' }, t); await insert('wms_booking_events', { booking_id: b.id, from_status: b.status, to_status: 'ACTIVE', note: `Goods received (${r.ref_no})`, user_id: user?.id }, t); }
        } { const sy = await L.syncShipment(r.shipment_id, 'Arrived at Hub', `Received into warehouse ${r.ref_no} (GRN ${r.grn_no})`, user, t); if (sy) await audit(user, sy.skipped ? 'shipment_sync_skipped' : 'shipment_sync', 'wms_receipts', id, sy); } await L.raiseStockAlerts(r.warehouse_id, t); break;
      default: break;
    }
    await update('wms_receipts', id, patch, t);
    await audit(user, 'advance', 'wms_receipts', id, { to });
    return id;
  }).then((rid) => receiptDetail(rid));
}
/** Units beyond the expected quantity stay On Hold until the discrepancy is dispositioned. */
async function holdExcess(t, stockIds, expected, itemId) {
  let good = expected;
  for (const sid of stockIds) {
    const s = await one('SELECT * FROM wms_stock WHERE id=:i', { i: sid }, t);
    if (s.quantity <= good) { good -= s.quantity; continue; }
    const hold = { hold_reason: 'excess:' + itemId, status: 'On Hold' };
    if (good === 0) await update('wms_stock', sid, hold, t);
    else {
      await run('UPDATE wms_stock SET quantity=:q, updated_at=:n WHERE id=:i', { q: good, n: ts(), i: sid }, t);
      const { id, created_at, updated_at, ...rest } = s; void id; void created_at; void updated_at;
      await insert('wms_stock', { ...rest, ...hold, quantity: s.quantity - good }, t);
      good = 0;
    }
  }
}
async function notify(customer_id, title, body, t) {
  try { await run("INSERT INTO notifications (customer_id, type, title, body, created_at, updated_at) VALUES (:c,'warehouse',:t,:b,:n,:n)", { c: customer_id, t: title, b: String(body).slice(0, 255), n: ts() }, t); } catch (_) { /* notifications optional */ }
}

// ───────────── dispatch
async function createDispatch(body, user) {
  await C.need(user, 'dispatch', 'w');
  const head = C.coerce(S.T.wms_dispatches, body); const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length) throw bad('At least one item is required.', { items: 'Required.' });
  return tx(async (t) => {
    await activeWarehouse(head.warehouse_id, t);
    if (head.customer_id) { const c = await one('SELECT name FROM customers WHERE id=:i', { i: head.customer_id }, t); if (!c) throw bad('Unknown customer.', { customer_id: 'Invalid.' }); head.customer_name = head.customer_name || c.name; }
    await L.resolveOrderLinks(head, t); await L.checkFleet(head, t);
    delete head.release_code_hash;
    if (head.collector_id) await require('./controls').assertCollector(head.collector_id, head.customer_id, t);
    head.ref_no = await C.seqNo('DSP', 'wms_dispatches'); head.stage = 'Requested'; head.status = 'Open'; head.created_by = user?.id;
    const id = await insert('wms_dispatches', head, t);
    for (const it of items) {
      const d = C.coerce(S.T.wms_dispatch_items, { ...it, dispatch_id: id });
      if (d.requested_qty < 1) throw bad('Requested quantity must be at least 1.', { requested_qty: 'Invalid.' });
      const p = await one('SELECT * FROM wms_products WHERE id=:i AND deleted_at IS NULL', { i: d.product_id }, t);
      if (!p) throw bad('Unknown product.', { product_id: 'Invalid.' });
      if (head.customer_id && p.customer_id && p.customer_id !== head.customer_id) throw bad(`Product ${p.sku} belongs to another customer.`, { product_id: 'Wrong customer.' });
      await insert('wms_dispatch_items', { reserved_qty: 0, picked_qty: 0, packed_qty: 0, dispatch_qty: 0, ...d, dispatch_id: id }, t);
    }
    await audit(user, 'create', 'wms_dispatches', id, { ref: head.ref_no });
    return id;
  }).then((id) => dispatchDetail(id));
}
async function dispatchDetail(id, scope = {}) {
  const d = await C.get('wms_dispatches', id, scope);
  d.items = await q('SELECT i.*, p.sku, p.name product_name FROM wms_dispatch_items i JOIN wms_products p ON p.id=i.product_id WHERE i.dispatch_id=:i AND i.deleted_at IS NULL ORDER BY i.id', { i: id });
  d.next_stage = d.status === 'Open' ? nextOf(S.DISPATCH_STAGES, d.stage) || null : null; d.stages = S.DISPATCH_STAGES;
  return d;
}
/** Stock rows eligible for dispatch, FEFO first (expiry asc, then FIFO by receipt time). */
const eligible = (t, d, productId) => q(`SELECT * FROM wms_stock WHERE product_id=:p AND warehouse_id=:w AND deleted_at IS NULL AND status IN ('Available') AND quantity > reserved_qty
  AND (expiry_date IS NULL OR expiry_date >= :today)${d.customer_id ? ' AND (customer_id = :c OR customer_id IS NULL)' : ''}
  ORDER BY CASE WHEN expiry_date IS NULL THEN 1 ELSE 0 END, expiry_date, stored_at, id${LOCK}`, { p: productId, w: d.warehouse_id, today: today(), c: d.customer_id }, t);

async function releaseReservations(dispatchId, t) {
  const rs = await q(`SELECT r.* FROM wms_reservations r JOIN wms_dispatch_items i ON i.id = r.dispatch_item_id WHERE i.dispatch_id=:d AND r.status='Active' AND r.deleted_at IS NULL`, { d: dispatchId }, t);
  for (const r of rs) {
    await run('UPDATE wms_stock SET reserved_qty = reserved_qty - :q, updated_at=:n WHERE id=:i AND reserved_qty >= :q', { q: r.quantity, n: ts(), i: r.stock_id }, t);
    await syncStatus(r.stock_id, t); await update('wms_reservations', r.id, { status: 'Released' }, t);
  }
  await run('UPDATE wms_dispatch_items SET reserved_qty = 0, updated_at=:n WHERE dispatch_id=:d', { n: ts(), d: dispatchId }, t);
}
async function advanceDispatch(id, body, user) {
  await C.need(user, 'dispatch', 'w');
  return tx(async (t) => {
    const d = await one('SELECT * FROM wms_dispatches WHERE id=:i AND deleted_at IS NULL' + LOCK, { i: id }, t);
    if (!d) throw notFound();
    if (d.status !== 'Open') throw conflict(`Dispatch is ${d.status}.`);
    const to = nextOf(S.DISPATCH_STAGES, d.stage); if (!to) throw conflict('Dispatch already delivered.');
    if (body.to && body.to !== to) throw conflict(`Next step must be "${to}" (not "${body.to}").`);
    await activeWarehouse(d.warehouse_id, t); await expireStock();
    const items = await q('SELECT * FROM wms_dispatch_items WHERE dispatch_id=:i AND deleted_at IS NULL', { i: id }, t);
    const given = Array.isArray(body.items) ? body.items : []; const by = (iid) => given.find((g) => Number(g.id) === iid) || {};
    const patch = { stage: to };
    switch (to) {
      case 'Order Verified': if (!(d.customer_id || d.customer_name)) throw bad('Customer information is required.', { customer_id: 'Required.' }); break;
      case 'Stock Checked': {
        let any = 0; const short = [];
        for (const it of items) { const av = (await eligible(t, d, it.product_id)).reduce((a, s) => a + s.quantity - s.reserved_qty, 0); any += Math.min(av, it.requested_qty); if (av < it.requested_qty) short.push(`${it.product_id}: ${av}/${it.requested_qty}`); }
        if (!any) throw conflict('No dispatchable stock (unavailable, expired, quarantined or already reserved).');
        if (short.length && !body.allow_partial && !d.partial) throw conflict(`Insufficient dispatchable stock (${short.join(', ')}). Re-submit with allow_partial to dispatch what is available.`);
        if (short.length) patch.partial = 1; break; }
      case 'Reserved': {
        for (const it of items) {
          let need = it.requested_qty; let got = 0;
          for (const s of await eligible(t, d, it.product_id)) {
            if (need <= 0) break; const n = Math.min(need, s.quantity - s.reserved_qty);
            await run('UPDATE wms_stock SET reserved_qty = reserved_qty + :n, updated_at=:u WHERE id=:i', { n, u: ts(), i: s.id }, t);
            await insert('wms_reservations', { dispatch_item_id: it.id, stock_id: s.id, quantity: n }, t); await syncStatus(s.id, t); need -= n; got += n;
          }
          if (need > 0 && !d.partial && !patch.partial) throw conflict('Stock changed; insufficient quantity to reserve.');
          await update('wms_dispatch_items', it.id, { reserved_qty: got }, t);
        }
        break; }
      case 'Picking List Generated':
        await insert('wms_documents', { warehouse_id: d.warehouse_id, customer_id: d.customer_id, ref_type: 'dispatch', ref_id: id, doc_type: 'Picking List', title: `Picking list ${d.ref_no}`, uploaded_by: user?.id }, t); break;
      case 'Picked': for (const it of items) { const n = by(it.id).picked_qty === undefined ? it.reserved_qty : Number(by(it.id).picked_qty); if (!Number.isInteger(n) || n < 0 || n > it.reserved_qty) throw bad('Picked quantity must be between 0 and the reserved quantity.', { items: 'Invalid.' }); await update('wms_dispatch_items', it.id, { picked_qty: n }, t); } break;
      case 'Packed': for (const it of items) { const n = by(it.id).packed_qty === undefined ? it.picked_qty : Number(by(it.id).packed_qty); if (!Number.isInteger(n) || n < 0 || n > it.picked_qty) throw bad('Packed quantity must be between 0 and the picked quantity.', { items: 'Invalid.' }); await update('wms_dispatch_items', it.id, { packed_qty: n }, t); } break;
      case 'Quality Verified': if (!body.qc_passed) throw bad('Confirm the quality verification.', { qc_passed: 'Required.' }); break;
      case 'Dispatch Approved': { const checks = await require('./controls').releaseChecks(d, t); await audit(user, 'release_checks', 'wms_dispatches', id, { checks }); break; }
      case 'Gate Pass Issued': patch.gate_pass_no = await C.seqNo('GP', 'wms_dispatches');
        await insert('wms_documents', { warehouse_id: d.warehouse_id, customer_id: d.customer_id, ref_type: 'dispatch', ref_id: id, doc_type: 'Gate Pass', title: `Gate pass ${patch.gate_pass_no}`, uploaded_by: user?.id }, t); break;
      case 'Vehicle Assigned':
        { const f = { transporter_id: body.transporter_id || d.transporter_id, vehicle_id: body.vehicle_id || d.vehicle_id, driver_id: body.driver_id || d.driver_id, vehicle_no: d.vehicle_no || body.vehicle_no, driver_name: d.driver_name || body.driver_name, driver_phone: d.driver_phone || body.driver_phone };
          if (f.transporter_id || f.vehicle_id || f.driver_id) { await L.checkFleet(f, t); Object.assign(patch, { transporter_id: f.transporter_id || null, vehicle_id: f.vehicle_id || null, driver_id: f.driver_id || null }); Object.assign(body, { vehicle_no: f.vehicle_no, driver_name: f.driver_name, driver_phone: f.driver_phone }); } }
        if (!(d.vehicle_no || body.vehicle_no) || !(d.driver_name || body.driver_name)) throw bad('Vehicle and driver details are required.', { vehicle_no: 'Required.' });
        Object.assign(patch, { vehicle_no: d.vehicle_no || body.vehicle_no, driver_name: d.driver_name || body.driver_name, driver_phone: d.driver_phone || body.driver_phone }); break;
      case 'Loaded': break;
      case 'Dispatched': {
        await require('./controls').releaseChecks(d, t);             // holds or customs may have changed since approval
        require('./controls').assertReleaseCode(d, body.release_code);
        let total = 0;
        for (const it of items) {
          const qty = by(it.id).dispatch_qty === undefined ? it.packed_qty : Number(by(it.id).dispatch_qty);
          if (!Number.isInteger(qty) || qty < 0 || qty > it.packed_qty) throw bad('Dispatch quantity cannot exceed the packed quantity.', { items: 'Invalid.' });
          let left = qty;
          const rs = await q(`SELECT r.*, s.status sstatus, s.expiry_date, s.quantity sq FROM wms_reservations r JOIN wms_stock s ON s.id=r.stock_id WHERE r.dispatch_item_id=:i AND r.status='Active' AND r.deleted_at IS NULL ORDER BY r.id`, { i: it.id }, t);
          for (const r of rs) {
            if (left <= 0) break; const n = Math.min(left, r.quantity);
            if (['On Hold', 'Quarantined', 'Damaged', 'Expired'].includes(r.sstatus) || (r.expiry_date && r.expiry_date < today())) throw conflict('Reserved stock is no longer dispatchable (expired/quarantined/damaged).');
            if (r.sq < n) throw conflict('Inventory would go negative.');
            const s = await one('SELECT * FROM wms_stock WHERE id=:i', { i: r.stock_id }, t);
            await run('UPDATE wms_stock SET quantity = quantity - :n, reserved_qty = reserved_qty - :n, updated_at=:u WHERE id=:i', { n, u: ts(), i: r.stock_id }, t);
            await bumpLocation(s.location_id, -n, t);
            await insert('wms_movements', { product_id: s.product_id, stock_id: s.id, warehouse_id: s.warehouse_id, customer_id: s.customer_id, type: 'dispatch', quantity: -n, from_location: s.location_id, ref_type: 'dispatch', ref_no: d.ref_no, user_id: user?.id, balance_after: s.quantity - n }, t);
            if (s.quantity - n === 0) await run('UPDATE wms_stock SET released_at=:n WHERE id=:i', { n: ts(), i: s.id }, t);
            await syncStatus(s.id, t);
            await update('wms_reservations', r.id, { status: n === r.quantity ? 'Consumed' : 'Active', quantity: r.quantity - n }, t); left -= n;
          }
          await update('wms_dispatch_items', it.id, { dispatch_qty: qty }, t); total += qty;
        }
        if (!total) throw conflict('Nothing to dispatch (all packed quantities are 0).');
        await releaseReservations(id, t);              // unshipped remainder returns to available stock
        if (items.some((i) => (by(i.id).dispatch_qty ?? i.packed_qty) < i.requested_qty)) patch.partial = 1;
        patch.dispatched_at = ts(); patch.delivery_status = 'In Transit';
        await insert('wms_access_logs', { warehouse_id: d.warehouse_id, person: d.driver_name, vehicle_no: d.vehicle_no || body.vehicle_no, direction: 'out', purpose: 'Dispatch ' + d.ref_no, ref_type: 'dispatch', ref_id: id, authorised: 1, user_id: user?.id }, t);
        if (d.customer_id) await notify(d.customer_id, 'Goods dispatched', `${d.ref_no} dispatched (${total} units).`, t);
        { const sy = await L.syncShipment(d.shipment_id, 'In Transit', `Dispatched from warehouse ${d.ref_no} (${total} units)`, user, t, { transporter_id: d.transporter_id, vehicle_id: d.vehicle_id, driver_id: d.driver_id }); if (sy) await audit(user, sy.skipped ? 'shipment_sync_skipped' : 'shipment_sync', 'wms_dispatches', id, sy); }
        await L.raiseStockAlerts(d.warehouse_id, t);
        break; }
      case 'Delivered': patch.delivered_to = body.delivered_to ? String(body.delivered_to).slice(0, 200) : null; patch.delivery_note = body.delivery_note ? String(body.delivery_note).slice(0, 1000) : d.delivery_note; patch.delivery_status = 'Delivered'; patch.delivered_at = ts(); patch.status = 'Completed'; break;
      default: break;
    }
    await update('wms_dispatches', id, patch, t); await audit(user, 'advance', 'wms_dispatches', id, { to });
    return id;
  }).then((i) => dispatchDetail(i)).catch(async (e) => {
    if (e.releaseDenied) {                             // logged outside the rolled-back transaction
      const d = await C.get('wms_dispatches', id);
      await require('./assets').raise(undefined, { warehouse_id: d.warehouse_id, kind: 'unauthorized_access', severity: 'critical', ref_type: 'dispatch', ref_id: id, message: `Failed release code at gate-out for ${d.ref_no}` });
      await audit(user, 'release_denied', 'wms_dispatches', id, {});
    }
    throw e;
  });
}
async function cancelDispatch(id, reason, user) {
  await C.need(user, 'dispatch', 'w');
  return tx(async (t) => {
    const d = await one('SELECT * FROM wms_dispatches WHERE id=:i AND deleted_at IS NULL' + LOCK, { i: id }, t);
    if (!d) throw notFound(); if (d.status !== 'Open') throw conflict(`Dispatch is ${d.status}.`);
    if (S.DISPATCH_STAGES.indexOf(d.stage) >= S.DISPATCH_STAGES.indexOf('Dispatched')) throw conflict('A dispatched order cannot be cancelled.');
    await releaseReservations(id, t); await update('wms_dispatches', id, { status: 'Cancelled', delivery_status: 'Cancelled' }, t);
    await audit(user, 'cancel', 'wms_dispatches', id, { reason });
  }).then(() => dispatchDetail(id));
}
async function pickingList(id) {
  const d = await dispatchDetail(id);
  d.picks = await q(`SELECT r.id, r.quantity, p.sku, p.name, s.batch_no, s.expiry_date, l.code location FROM wms_reservations r JOIN wms_dispatch_items i ON i.id=r.dispatch_item_id JOIN wms_stock s ON s.id=r.stock_id JOIN wms_products p ON p.id=s.product_id LEFT JOIN wms_locations l ON l.id=s.location_id WHERE i.dispatch_id=:d AND r.status='Active' ORDER BY l.code`, { d: id });
  return d;
}
C.hooks.wms_receipts = { before() { throw bad('Use the receiving workflow endpoints.'); } }; C.tbl('wms_receipts').noCreate = true;
C.hooks.wms_dispatches = { before() { throw bad('Use the dispatch workflow endpoints.'); } }; C.tbl('wms_dispatches').noCreate = true;

module.exports = { applyDelta, setWarehouseStatus, activeWarehouse, planAllocation, manualOverride, bumpLocation, adjustStock, transferStock, createReceipt, receiptDetail, advanceReceipt, createDispatch, dispatchDetail, advanceDispatch, cancelDispatch, pickingList, expireStock, addStock, notify, syncStatus };
