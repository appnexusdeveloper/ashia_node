'use strict';
/**
 * Smart WMS REST API. One router, mounted twice:
 *   web    /admin/wms/api/...        (session + CSRF)   -> used by the portal screens
 *   mobile /api/v1/warehouse/...     (Bearer token)      -> used by the existing mobile apps
 * Permissions are enforced here/in the services (src/services/wms/core.js#can) — never only in the UI.
 */
const express = require('express');
const { ok, fail } = require('../utils/apiResponse');
const C = require('../services/wms/core');
const S = require('../services/wms/spec');
const Inv = require('../services/wms/inventory');
const A = require('../services/wms/assets');
const B = require('../services/wms/billing');
const R = require('../services/wms/reports');
const Integrations = require('../integrations/wms');
const L = require('../services/wms/links');
const Bk = require('../services/wms/bookings');
const Ctl = require('../services/wms/controls');

const h = (fn) => async (req, res, next) => {
  try { await fn(req, res, req.wmsUser); } catch (e) {
    if (e instanceof C.WmsError) return fail(req, res, e.status, e.message, e.fields);
    if (e && e.status && e.message && e.constructor.name === 'ApiError') return fail(req, res, e.status, e.message, e.fieldErrors);
    if (e && (e.name === 'SequelizeUniqueConstraintError' || /UNIQUE|unique constraint|Duplicate/i.test(e.message || ''))) return fail(req, res, 409, 'A record with the same unique value already exists.');
    if (e && (e.name === 'SequelizeForeignKeyConstraintError' || /FOREIGN KEY|violates foreign key/i.test(e.message || ''))) return fail(req, res, 422, 'A referenced record does not exist.');
    return next(e);
  }
};
const id = (req) => { const n = Number(req.params.id); if (!Number.isInteger(n) || n < 1) throw new C.WmsError(404, 'Not found.'); return n; };
const body = (req) => req.body || {};
const flt = (req) => ({ from: req.query.from, to: req.query.to, warehouse_id: req.query.warehouse_id ? Number(req.query.warehouse_id) : null, customer_id: req.query.customer_id ? Number(req.query.customer_id) : null });

/** @param attach middleware that authenticates and sets req.wmsUser; @param opts.upload multer-any middleware for documents */
function build(attach) {
  const r = express.Router();
  const staff = (group, level) => async (req, res, next) => { try { await C.need(req.wmsUser, group, level); next(); } catch (e) { fail(req, res, e.status || 403, e.message); } };
  r.use(attach);
  r.use(Ctl.idempotency);

  // ── meta
  r.get('/meta', h(async (req, res, u) => {
    const perms = {}; for (const g of S.GROUPS) perms[g] = (await C.can(u, g, 'a')) ? 'a' : (await C.can(u, g, 'w')) ? 'w' : (await C.can(u, g, 'r')) ? 'r' : null;
    ok(res, { wtypes: S.WTYPES, type_fields: S.TYPE_FIELDS, reg_status: S.REG, stock_status: S.STOCK_STATUS, container_status: S.CONTAINER_STATUS, receipt_stages: S.RECEIPT_STAGES, dispatch_stages: S.DISPATCH_STAGES, levels: S.LEVELS, device_types: A.DEVICE_TYPES, billing_bases: B.BASES, charge_types: B.TYPES, permissions: perms, role: u.role,
      resources: Object.fromEntries(Object.values(S.T).map((t) => [t.name, { group: t.group, noCreate: !!t.noCreate, fields: t.fields.map((f) => ({ name: f.name, type: f.type, required: f.required, def: f.def })) }])) });
  }));
  r.get('/dashboard', staff('warehouse', 'r'), h(async (req, res) => ok(res, await R.dashboard(req.query.warehouse_id ? Number(req.query.warehouse_id) : null))));
  r.get('/occupancy', staff('storage', 'r'), h(async (req, res) => ok(res, await R.occupancy(req.query.warehouse_id ? Number(req.query.warehouse_id) : null))));
  r.get('/lookup', h(async (req, res, u) => {                          // barcode/QR/SKU/pallet/container/location lookup (mobile scanning)
    await C.need(u, 'inventory', 'r'); const code = String(req.query.code || '').trim(); if (!code) throw C.bad('code is required.', { code: 'Required.' });
    const out = {};
    out.products = await C.q('SELECT * FROM wms_products WHERE deleted_at IS NULL AND (sku=:c OR barcode=:c OR qr_code=:c)', { c: code });
    out.stock = await C.q(`SELECT s.*, p.sku, l.code location_code FROM wms_stock s JOIN wms_products p ON p.id=s.product_id LEFT JOIN wms_locations l ON l.id=s.location_id WHERE s.deleted_at IS NULL AND (p.sku=:c OR p.barcode=:c OR s.serial_no=:c OR s.imei=:c OR s.batch_no=:c)`, { c: code });
    out.pallets = await C.q('SELECT * FROM wms_pallets WHERE deleted_at IS NULL AND (pallet_code=:c OR barcode=:c OR qr_code=:c)', { c: code });
    out.containers = await C.q('SELECT * FROM wms_containers WHERE deleted_at IS NULL AND container_no=:c', { c: code.toUpperCase() });
    out.locations = await C.q('SELECT * FROM wms_locations WHERE deleted_at IS NULL AND code=:c', { c: code });
    ok(res, out);
  }));

  // ── warehouses
  r.post('/warehouses/:id/status', staff('warehouse', 'w'), h(async (req, res, u) => ok(res, await Inv.setWarehouseStatus(id(req), body(req).status, u), 'Status updated.')));
  r.get('/warehouses/:id/type-fields', h(async (req, res) => { const w = await C.get('warehouses', id(req)); ok(res, { wtype: w.wtype, fields: S.TYPE_FIELDS[w.wtype] || [], details: w.details || {} }); }));

  // ── storage
  r.post('/storage/plan', staff('storage', 'r'), h(async (req, res) => {
    const b = body(req); const p = await C.get('wms_products', Number(b.product_id));
    ok(res, await Inv.planAllocation({ warehouse_id: Number(b.warehouse_id), product: p, quantity: Number(b.quantity), expiry_date: b.expiry_date }));
  }));
  r.post('/storage/override', h(async (req, res, u) => ok(res, await Inv.manualOverride(body(req), u), 'Allocation overridden (audited).')));

  // ── inventory
  r.post('/inventory/:id/adjust', h(async (req, res, u) => { const s = await Inv.adjustStock(id(req), body(req), u); ok(res, s, s.pending_approval ? 'Large adjustment submitted for second approval.' : 'Stock adjusted.'); }));
  r.post('/inventory/:id/transfer', h(async (req, res, u) => ok(res, await Inv.transferStock(id(req), body(req), u), 'Stock transferred.')));
  r.get('/inventory/:id/history', staff('inventory', 'r'), h(async (req, res) => ok(res, await C.q('SELECT * FROM wms_movements WHERE stock_id=:i ORDER BY id DESC', { i: id(req) }))));
  r.get('/products/:id/history', staff('inventory', 'r'), h(async (req, res) => ok(res, await C.q('SELECT * FROM wms_movements WHERE product_id=:i ORDER BY id DESC LIMIT 500', { i: id(req) }))));

  // ── receiving
  r.post('/receipts', h(async (req, res, u) => ok(res, await Inv.createReceipt(body(req), u), 'Receipt created.', 201)));
  r.get('/receipts/:id', staff('receiving', 'r'), h(async (req, res) => ok(res, await Inv.receiptDetail(id(req)))));
  r.post('/receipts/:id/advance', h(async (req, res, u) => ok(res, await Inv.advanceReceipt(id(req), body(req), u), 'Receiving step completed.')));

  // ── dispatch
  r.post('/dispatches', h(async (req, res, u) => ok(res, await Inv.createDispatch(body(req), u), 'Dispatch created.', 201)));
  r.get('/dispatches/:id', staff('dispatch', 'r'), h(async (req, res) => ok(res, await Inv.dispatchDetail(id(req)))));
  r.get('/dispatches/:id/picking-list', staff('dispatch', 'r'), h(async (req, res) => ok(res, await Inv.pickingList(id(req)))));
  r.post('/dispatches/:id/advance', h(async (req, res, u) => ok(res, await Inv.advanceDispatch(id(req), body(req), u), 'Dispatch step completed.')));
  r.post('/dispatches/:id/cancel', h(async (req, res, u) => ok(res, await Inv.cancelDispatch(id(req), body(req).reason, u), 'Dispatch cancelled.')));

  // ── containers / pallets
  r.get('/containers/:id', staff('containers', 'r'), h(async (req, res) => ok(res, await A.containerDetail(id(req)))));
  r.post('/containers/:id/status', staff('containers', 'w'), h(async (req, res, u) => { await A.setContainerStatus(id(req), body(req).status, u, null, body(req)); ok(res, await A.containerDetail(id(req)), 'Container updated.'); }));
  r.post('/containers/:id/authorise-release', h(async (req, res, u) => ok(res, await A.authoriseRelease(id(req), u), 'Release authorised.')));
  r.get('/pallets/:id', staff('pallets', 'r'), h(async (req, res) => ok(res, await A.palletDetail(id(req)))));
  r.post('/pallets/:id/items', h(async (req, res, u) => ok(res, await A.addPalletItem(id(req), body(req), u), 'Item added to pallet.')));
  r.post('/pallets/:id/move', h(async (req, res, u) => ok(res, await A.movePallet(id(req), Number(body(req).location_id), u), 'Pallet moved.')));

  // ── monitoring / alerts / devices / GPS
  r.get('/sensors/:id', staff('monitoring', 'r'), h(async (req, res) => ok(res, await A.sensorDetail(id(req), Number(req.query.hours) || 24))));
  r.post('/sensors/:id/manual-reading', staff('monitoring', 'w'), h(async (req, res, u) => { await A.recordReading(id(req), body(req), 'manual', u); ok(res, await A.sensorDetail(id(req)), 'Manual reading recorded (not live data).'); }));
  r.post('/monitoring/check-offline', staff('monitoring', 'w'), h(async (req, res) => ok(res, await A.checkOffline())));
  r.post('/alerts/:id/acknowledge', h(async (req, res, u) => ok(res, await A.ackAlert(id(req), u, body(req).note), 'Alert acknowledged.')));
  r.post('/alerts/:id/incident', h(async (req, res, u) => ok(res, await A.incidentFromAlert(id(req), body(req), u), 'Incident created.', 201)));
  r.post('/devices/register', h(async (req, res, u) => ok(res, await A.registerDevice(body(req), u), 'Device registered.', 201)));
  r.post('/devices/:id/rotate-token', h(async (req, res, u) => ok(res, await A.rotateToken(id(req), u))));
  r.get('/devices/:id/logs', staff('devices', 'r'), h(async (req, res) => ok(res, await C.q('SELECT * FROM wms_device_logs WHERE device_id=:i ORDER BY id DESC LIMIT 200', { i: id(req) }))));
  r.get('/integrations/status', staff('devices', 'r'), h(async (req, res) => ok(res, Integrations.status())));
  r.get('/integrations/cctv', staff('devices', 'r'), h(async (req, res) => ok(res, await Integrations.cctvHealth())));
  r.post('/integrations/poll', staff('devices', 'w'), h(async (req, res) => ok(res, await Integrations.pollProvider())));
  r.get('/tracking', staff('monitoring', 'r'), h(async (req, res) => ok(res, await A.trackingOverview())));
  r.post('/tracking/position', staff('monitoring', 'w'), h(async (req, res) => ok(res, await A.recordPosition(body(req).asset_type, Number(body(req).asset_id), body(req), 'manual'), 'Position recorded (manual).')));

  // ── storage bookings (staff)
  r.post('/bookings', staff('warehouse', 'w'), h(async (req, res, u) => ok(res, await Bk.create(body(req), u), 'Booking submitted.', 201)));
  r.get('/bookings/:id', staff('warehouse', 'r'), h(async (req, res) => ok(res, await Bk.detail(id(req)))));
  r.post('/bookings/:id/quote', staff('warehouse', 'w'), h(async (req, res, u) => { const b = await Bk.quote(id(req), body(req), u); ok(res, b, b.status === 'REJECTED' ? 'Rejected: ' + b.reasons : 'Quote issued.'); }));
  r.post('/bookings/:id/accept', staff('warehouse', 'w'), h(async (req, res, u) => ok(res, await Bk.accept(id(req), body(req), u), 'Capacity held; awaiting payment.')));
  r.post('/bookings/:id/payments', staff('billing', 'w'), h(async (req, res, u) => ok(res, await Bk.submitPayment(id(req), body(req), u), 'Payment recorded; verify it to confirm.')));
  r.post('/payments/:id/verify', h(async (req, res, u) => ok(res, await Bk.verifyPayment(id(req), body(req), u), 'Payment updated.')));
  r.post('/bookings/:id/credit', h(async (req, res, u) => ok(res, await Bk.approveCredit(id(req), body(req), u), 'Booking confirmed on credit.')));
  r.post('/bookings/:id/cancel', staff('warehouse', 'w'), h(async (req, res, u) => ok(res, await Bk.cancel(id(req), body(req), u), 'Booking cancelled.')));
  r.post('/bookings/:id/refund', h(async (req, res, u) => ok(res, await Bk.refund(id(req), body(req), u), 'Refund recorded.')));
  r.post('/bookings/:id/close', h(async (req, res, u) => ok(res, await Bk.close(id(req), u), 'Booking closed.')));

  // ── release controls, exceptions, settlement
  r.post('/collectors/:id/status', h(async (req, res, u) => ok(res, await Ctl.setCollectorStatus(id(req), body(req).status, u), 'Collector updated.')));
  r.post('/discrepancies/:id/resolve', h(async (req, res, u) => ok(res, await Ctl.resolveDiscrepancy(id(req), body(req), u), 'Discrepancy resolved.')));
  r.post('/adjustments/:id/decide', h(async (req, res, u) => ok(res, await Ctl.decideAdjustment(id(req), body(req), u), 'Adjustment decided.')));
  r.post('/claims/:id/status', h(async (req, res, u) => ok(res, await Ctl.claimStatus(id(req), body(req), u), 'Claim updated.')));
  r.post('/settlements', h(async (req, res, u) => ok(res, await Ctl.calculateSettlement(body(req), u), 'Settlement calculated.', 201)));
  r.post('/settlements/:id/status', h(async (req, res, u) => ok(res, await Ctl.settlementStatus(id(req), body(req), u), 'Settlement updated.')));

  // ── counts, recall, gate pass, returns, billing exceptions, device revocation
  r.post('/inventory/recall', h(async (req, res, u) => ok(res, await Ctl.recallBatch(body(req), u), 'Batch placed on hold.')));
  r.post('/inventory/:id/count', h(async (req, res, u) => { const x = await Ctl.countStock(id(req), body(req), u); ok(res, x, x.variance ? 'Variance recorded; awaiting second approval.' : 'Count matches.'); }));
  r.get('/gate-pass/:no', h(async (req, res, u) => ok(res, await Ctl.verifyGatePass(req.params.no, u))));
  r.post('/dispatches/:id/delivery-exception', h(async (req, res, u) => ok(res, await Ctl.deliveryException(id(req), body(req), u), 'Delivery exception recorded.')));
  r.post('/dispatches/:id/return', h(async (req, res, u) => ok(res, await Ctl.createReturn(id(req), body(req), u), 'Return receipt created.', 201)));
  r.post('/billing/invoices/:id/credit', h(async (req, res, u) => ok(res, await B.creditNote(id(req), body(req), u), 'Credit note applied.')));
  r.post('/billing/invoices/:id/dispute', staff('billing', 'w'), h(async (req, res, u) => ok(res, await B.dispute(id(req), body(req), u), 'Dispute updated.')));
  r.post('/bookings/from-app/:id', staff('warehouse', 'w'), h(async (req, res, u) => ok(res, await Bk.fromApp(id(req), body(req), u), 'Booking imported.', 201)));
  r.post('/devices/:id/revoke', h(async (req, res, u) => ok(res, await A.revokeDevice(id(req), u), 'Device credentials revoked.')));

  // ── security
  r.post('/visitors/:id/:action', h(async (req, res, u) => ok(res, await A.visitorAction(id(req), req.params.action, u))));
  r.post('/restricted-areas/:id/enter', staff('security', 'r'), h(async (req, res, u) => ok(res, await A.restrictedAccess(id(req), u))));

  // ── billing
  r.post('/billing/preview', staff('billing', 'r'), h(async (req, res) => ok(res, await B.compute(body(req)))));
  r.post('/billing/generate', h(async (req, res, u) => ok(res, await B.generate(body(req), u), 'Invoice generated.', 201)));
  r.get('/billing/invoices/:id', staff('billing', 'r'), h(async (req, res) => ok(res, await B.invoiceDetail(id(req)))));
  r.post('/billing/invoices/:id/payments', h(async (req, res, u) => ok(res, await B.recordPayment(id(req), body(req), u), 'Payment recorded.')));
  r.post('/billing/invoices/:id/void', h(async (req, res, u) => ok(res, await B.voidInvoice(id(req), u), 'Invoice voided.')));

  // ── product images (private storage; served through an authenticated route)
  r.post('/products/:id/image', h(async (req, res, u) => ok(res, await A.uploadProductImage(id(req), (req.files || [])[0], u), 'Image uploaded.')));
  r.get('/products/:id/image', staff('inventory', 'r'), h(async (req, res) => { const f = A.readProductImage(await C.get('wms_products', id(req))); if (!f) throw C.notFound('No image.'); res.type(f.mime).sendFile(f.full); }));

  // ── scheduled billing + per-field permissions
  r.post('/billing/run-scheduled', staff('billing', 'w'), h(async (req, res, u) => ok(res, await B.runScheduled(u, body(req).as_of), 'Scheduled billing run complete.')));
  r.get('/settings/field-perms', staff('settings', 'r'), h(async (req, res) => ok(res, { resources: Object.fromEntries(Object.values(S.T).map((t) => [t.name, t.fields.map((f) => f.name)])), rules: await C.q("SELECT skey, svalue FROM wms_settings WHERE skey LIKE 'fieldperm:%' AND deleted_at IS NULL") })));
  r.put('/settings/field-perms', staff('settings', 'a'), h(async (req, res, u) => {
    const { role, resource, hidden = [], readonly = [] } = body(req); const T = C.tbl(resource); const names = new Set(T.fields.map((f) => f.name));
    if (!role || role === 'super_admin') throw C.bad('A non-super-admin role is required.');
    const clean = (a) => [...new Set((Array.isArray(a) ? a : []).filter((k) => names.has(k)))]; const key = 'fieldperm:' + role + ':' + resource;
    await C.run('DELETE FROM wms_settings WHERE skey=:k', { k: key });
    if (clean(hidden).length || clean(readonly).length) await C.insert('wms_settings', { skey: key, svalue: JSON.stringify({ hidden: clean(hidden), readonly: clean(readonly) }) });
    await C.audit(u, 'field_perm_change', 'wms_settings', null, { role, resource, hidden, readonly }); ok(res, { key }, 'Field permissions saved.');
  }));

  // ── documents
  r.post('/documents/upload', h(async (req, res, u) => { const f = (req.files || [])[0]; ok(res, await A.uploadDocument(f, body(req), u), 'Document uploaded.', 201); }));
  r.get('/documents/:id/download', staff('warehouse', 'r'), h(async (req, res) => { const d = await C.get('wms_documents', id(req)); const f = A.readDocument(d); if (!f) throw C.notFound('No file attached to this document.'); res.type(f.mime).attachment(f.name).sendFile(f.full); }));

  // ── reports
  r.get('/reports', staff('reports', 'r'), h(async (req, res) => ok(res, Object.entries(R.REPORTS).map(([k, v]) => ({ key: k, title: v.title })))));
  r.get('/reports/:name', staff('reports', 'r'), h(async (req, res) => {
    const rep = await R.report(req.params.name, flt(req)); const fmt = req.query.format;
    if (!fmt || fmt === 'json') return ok(res, rep);
    const out = R.render(rep, fmt); if (!out) throw C.bad('Unsupported format (csv, xls, pdf, html).');
    res.type(out.type); if (fmt !== 'html') res.attachment(`${rep.name}.${out.ext}`); res.send(out.body);
  }));

  // ── settings / permissions
  r.get('/settings/roles', staff('settings', 'r'), h(async (req, res) => ok(res, { groups: S.GROUPS, matrix: await C.perms() })));
  r.put('/settings/roles', staff('settings', 'a'), h(async (req, res, u) => {
    const { role, grp, level } = body(req); if (!role || !S.GROUPS.includes(grp) || !['r', 'w', 'a', null, ''].includes(level ?? null)) throw C.bad('role, grp and level (r|w|a|none) are required.');
    if (role === 'super_admin') throw C.conflict('Super Admin permissions are fixed.');
    await C.run('DELETE FROM wms_role_perms WHERE role=:r AND grp=:g', { r: role, g: grp });
    if (level) await C.insert('wms_role_perms', { role, grp, level });
    C.resetPerms(); await C.audit(u, 'perm_change', 'wms_role_perms', null, { role, grp, level }); ok(res, { matrix: await C.perms() }, 'Permissions updated.');
  }));
  r.get('/settings/values', staff('settings', 'r'), h(async (req, res) => ok(res, await C.q('SELECT skey, svalue FROM wms_settings WHERE deleted_at IS NULL'))));

  // ── customer access (tenant isolated: every query is bound to the caller's customer record)
  const cust = (fn) => h(async (req, res, u) => { const c = await R.customerOf(u); ok(res, await fn(c, req)); });
  for (const k of ['warehouses', 'inventory', 'receipts', 'dispatches', 'containers', 'pallets', 'allocations', 'movements', 'documents', 'invoices', 'charges', 'requests']) r.get('/customer/' + k, cust((c, req) => R.CUST[k](c, req.query)));
  r.get('/customer/capacity', cust(async (c) => (await R.CUST.warehouses(c)).map((w) => ({ id: w.id, name: w.name, capacity: w.capacity, available_capacity: w.available_capacity, occupancy_pct: w.occupancy_pct }))));
  r.get('/customer/receipts/:id', cust((c, req) => Inv.receiptDetail(Number(req.params.id), { customerId: c.id })));
  r.get('/customer/dispatches/:id', cust((c, req) => Inv.dispatchDetail(Number(req.params.id), { customerId: c.id })));
  r.get('/customer/containers/:id', cust((c, req) => A.containerDetail(Number(req.params.id), { customerId: c.id })));
  r.get('/customer/pallets/:id', cust((c, req) => A.palletDetail(Number(req.params.id), { customerId: c.id })));
  r.get('/customer/invoices/:id', cust((c, req) => B.invoiceDetail(Number(req.params.id), { customerId: c.id })));
  r.post('/customer/requests', h(async (req, res, u) => { const c = await R.customerOf(u); ok(res, await R.customerRequest(c, body(req)), 'Request submitted.', 201); }));
  r.get('/customer/documents/:id/download', h(async (req, res, u) => { const c = await R.customerOf(u); const d = await C.get('wms_documents', id(req), { customerId: c.id }); const f = A.readDocument(d); if (!f) throw C.notFound('No file attached to this document.'); res.type(f.mime).attachment(f.name).sendFile(f.full); }));

  // customer self-service: every call is bound to the caller's own customer record
  const own = (fn) => h(async (req, res, u) => { const c = await R.customerOf(u); await fn(c, req, res, u, { customerId: c.id }); });
  r.get('/customer/bookings', own(async (c, req, res) => { await C.tx((t) => Bk.expireHolds(t)); ok(res, (await C.list('wms_bookings', req.query, { customerId: c.id })).rows); }));
  r.get('/customer/bookings/:id', own(async (c, req, res, u, scope) => ok(res, await Bk.detail(id(req), scope))));
  r.post('/customer/bookings', own(async (c, req, res, u, scope) => ok(res, await Bk.create(body(req), u, scope), 'Booking submitted.', 201)));
  r.post('/customer/bookings/:id/quote', own(async (c, req, res, u, scope) => ok(res, await Bk.quote(id(req), body(req), u, scope), 'Quote updated.')));
  r.post('/customer/bookings/:id/accept', own(async (c, req, res, u, scope) => ok(res, await Bk.accept(id(req), body(req), u, scope), 'Capacity held; awaiting payment.')));
  r.post('/customer/bookings/:id/payments', own(async (c, req, res, u, scope) => ok(res, await Bk.submitPayment(id(req), body(req), u, scope), 'Payment submitted for verification.')));
  r.post('/customer/bookings/:id/cancel', own(async (c, req, res, u, scope) => ok(res, await Bk.cancel(id(req), body(req), u, scope), 'Booking cancelled.')));
  r.get('/customer/collectors', own(async (c, req, res) => ok(res, (await C.list('wms_collectors', req.query, { customerId: c.id })).rows)));
  r.post('/customer/collectors', own(async (c, req, res, u) => ok(res, await C.create('wms_collectors', { ...body(req), customer_id: c.id }, u), 'Collector added; awaiting verification.', 201)));
  r.put('/customer/collectors/:id', own(async (c, req, res, u, scope) => { await C.get('wms_collectors', id(req), scope); const b = body(req); ok(res, await C.edit('wms_collectors', id(req), { name: b.name, id_number: b.id_number, phone: b.phone }, u), 'Saved; awaiting re-verification.'); }));
  r.delete('/customer/collectors/:id', own(async (c, req, res, u, scope) => { await C.get('wms_collectors', id(req), scope); ok(res, await C.archive('wms_collectors', id(req), u), 'Removed.'); }));
  r.post('/customer/dispatches/:id/release-code', own(async (c, req, res) => ok(res, await Ctl.issueReleaseCode(id(req), c.id), 'Give this code to your collector.')));
  r.get('/customer/discrepancies', own(async (c, req, res) => ok(res, (await C.list('wms_discrepancies', req.query, { customerId: c.id })).rows)));
  r.post('/customer/discrepancies/:id/acknowledge', own(async (c, req, res, u, scope) => { await C.get('wms_discrepancies', id(req), scope); await C.update('wms_discrepancies', id(req), { acknowledged_at: C.ts(), note: body(req).note ? String(body(req).note).slice(0, 500) : undefined }); ok(res, await C.get('wms_discrepancies', id(req), scope), 'Acknowledged.'); }));
  r.post('/customer/invoices/:id/dispute', own(async (c, req, res, u, scope) => ok(res, await B.dispute(id(req), { reason: body(req).reason }, u, scope), 'Dispute opened.')));
  r.get('/customer/claims', own(async (c, req, res) => ok(res, (await C.list('wms_claims', req.query, { customerId: c.id })).rows)));
  r.post('/customer/claims', own(async (c, req, res, u) => {
    const b = body(req);
    if (b.booking_id) await C.get('wms_bookings', Number(b.booking_id), { customerId: c.id });
    const wh = b.booking_id ? (await C.get('wms_bookings', Number(b.booking_id))).warehouse_id : b.warehouse_id;
    ok(res, await C.create('wms_claims', { kind: b.kind, description: b.description, amount: b.amount, booking_id: b.booking_id, warehouse_id: wh, customer_id: c.id }, u), 'Claim opened.', 201);
  }));

  // ── dropdown options for forms (id + label), any signed-in staff member with some warehouse permission
  const OPT = { warehouses: ['name', ''], customers: ['name', 'code'], wms_products: ['sku', 'name'], wms_locations: ['code', 'level'], wms_containers: ['container_no', ''], wms_pallets: ['pallet_code', ''], wms_sensors: ['sensor_code', ''], wms_devices: ['device_code', 'dtype'], wms_equipment: ['code', 'name'], wms_bookings: ['ref_no', 'status'], wms_collectors: ['name', 'id_number'], wms_receipts: ['ref_no', 'status'], wms_visitors: ['name', ''], bookings: ['number', 'status'], shipments: ['number', 'status'], transporters: ['name', 'code'], vehicles: ['plate', 'type'], drivers: ['name', 'code'] };
  const EXT = ['warehouses', 'customers', 'wms_products', 'wms_collectors', 'bookings', 'shipments', 'transporters', 'vehicles', 'drivers'];
  // Bookings / shipments / transporters / vehicles / drivers from their own modules (read-only pick lists for the receiving & dispatch forms)
  r.get('/links/:kind', h(async (req, res, u) => { await C.need(u, 'warehouse', 'r'); ok(res, await L.sources(req.params.kind, { customer_id: Number(req.query.customer_id) || null, transporter_id: Number(req.query.transporter_id) || null })); }));
  r.get('/options/:name', h(async (req, res, u) => {
    const o = OPT[req.params.name]; if (!o) throw C.notFound(); const m = await C.perms();
    if (u.role !== 'super_admin' && !Object.keys(m[u.role] || {}).length) throw C.forbid();
    const extra = (req.query.warehouse_id && !EXT.includes(req.params.name) ? ' AND warehouse_id = :w' : '') + (req.query.transporter_id && ['vehicles', 'drivers'].includes(req.params.name) ? ' AND transporter_id = :tr' : '') + (req.query.customer_id && ['bookings', 'shipments'].includes(req.params.name) ? ' AND customer_id = :cu' : '');
    const rows = await C.q(`SELECT id, ${o[0]} a${o[1] ? `, ${o[1]} b` : ''} FROM ${req.params.name} WHERE deleted_at IS NULL${extra} ORDER BY ${o[0]} LIMIT 500`, { w: req.query.warehouse_id, tr: req.query.transporter_id, cu: req.query.customer_id });
    ok(res, rows.map((x) => ({ id: x.id, label: [x.a, x.b].filter(Boolean).join(' · ') })));
  }));

  // ── generic CRUD (registered last so explicit routes win)
  const crud = (level) => async (req, res, next) => { try { await C.need(req.wmsUser, C.tbl(req.params.res).group, level); next(); } catch (e) { fail(req, res, e.status || 403, e.message, e.fields); } };
  r.get('/crud/:res', crud('r'), h(async (req, res, u) => ok(res, await C.stripHidden(u, req.params.res, await C.list(req.params.res, req.query)))));
  r.get('/crud/:res/:id', crud('r'), h(async (req, res, u) => ok(res, await C.stripHidden(u, req.params.res, await C.get(req.params.res, id(req))))));
  r.post('/crud/:res', crud('w'), h(async (req, res, u) => { await C.guardWrite(u, req.params.res, body(req)); ok(res, await C.stripHidden(u, req.params.res, await C.create(req.params.res, body(req), u)), 'Saved.', 201); }));
  r.put('/crud/:res/:id', crud('w'), h(async (req, res, u) => { await C.guardWrite(u, req.params.res, body(req)); ok(res, await C.stripHidden(u, req.params.res, await C.edit(req.params.res, id(req), body(req), u)), 'Saved.'); }));
  r.patch('/crud/:res/:id', crud('w'), h(async (req, res, u) => { await C.guardWrite(u, req.params.res, body(req)); ok(res, await C.stripHidden(u, req.params.res, await C.edit(req.params.res, id(req), body(req), u)), 'Saved.'); }));
  r.delete('/crud/:res/:id', crud('a'), h(async (req, res, u) => ok(res, await C.archive(req.params.res, id(req), u), 'Archived.')));
  return r;
}

/** Device webhooks (no user session): authenticated by X-Device-Token. Mounted on the mobile/API router only. */
function ingestRouter() {
  const r = express.Router();
  for (const kind of ['sensor', 'gps']) r.post('/ingest/' + kind, h(async (req, res) => ok(res, await A.ingest(kind, req.get('X-Device-Token'), req.body || {}), 'Accepted.', 202)));
  r.post('/payments/webhook', h(async (req, res) => ok(res, await Bk.gatewayCallback(req.get('X-Signature'), req.rawBody, req.body || {}), 'Accepted.', 202)));
  return r;
}
module.exports = { build, ingestRouter };
