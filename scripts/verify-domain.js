'use strict';
// Smoke test: DB_DIALECT=sqlite DB_STORAGE=<scratch>.sqlite node src/database/migrate.js up && node scripts/verify-domain.js
const assert = require('assert');
const models = require('../src/models');
const Domain = require('../src/services/Domain');
const Relational = require('../src/services/Relational');
const Fleet = require('../src/services/Fleet');
const Stock = require('../src/services/Stock');
const Entities = require('../src/services/Entities');
const requestContext = require('../src/support/requestContext');

const msg = (e) => JSON.stringify(e.errors || {}) + e.message;

(async () => {
  assert(Domain.handles('customers') && Domain.handles('warehouses') && Domain.handles('vehicles') && Domain.handles('tickets'));

  // Relational
  const c = await Relational.save('customers', null, ['Verify Domain Co', '', '+237 600', 'Douala', '', '', 'Verified', 'Active']);
  assert(/^CUS-\d+$/.test(c.code));
  await assert.rejects(Relational.save('customers', null, ['', '', '', '', '', '', 'Verified', 'Active']), (e) => /Customer name is required\./.test(msg(e)));
  await assert.rejects(Relational.save('bookings', null, ['', 'Nobody', 'Road Freight', 'A -> B', '2026-12-01', 100, 'Pending']), (e) => /Please choose an existing customer\./.test(msg(e)));
  await assert.rejects(Relational.save('bookings', null, ['', 'Verify Domain Co', 'Road Freight', 'Douala', '2026-12-01', 100, 'Pending']), (e) => /Route must look like/.test(msg(e)));
  const b = await Relational.save('bookings', null, ['', 'Verify Domain Co', 'Road Freight', 'Douala -> Yaoundé', '2026-12-01', 1500, 'Pending']);
  assert(/^BKG-\d+$/.test(b.number));
  let t = await Relational.table('customers');
  assert(t.rows.length >= 1 && t.ids.length === t.rows.length);
  t = await Relational.table('bookings');
  assert.strictEqual(t.rows[0][3], 'Douala → Yaoundé');
  assert.strictEqual(t.rows[0][4], 'Dec 01, 2026');
  await assert.rejects(Relational.delete('customers', c.id), (e) => /has bookings or invoices/.test(msg(e)));

  // Window paging
  await requestContext.run(async () => {   // window()/total() live in the per-request context
    Domain.window([0, 1]);
    const paged = await Domain.table('bookings');
    assert.strictEqual(paged.rows.length, 1);
    assert(Domain.total() >= 1);
  });

  // Fleet
  const tr = await Fleet.save('transporters', null, ['Verify Haulage', '', 'Cameroon', '', '', 4.25, '', 'Active']);
  assert(/^TRN-\d+$/.test(tr.code));
  const v = await Fleet.save('vehicles', null, ['lt-100-vf', 'Truck', 'Verify Haulage', '', '10 t', 'Douala', '', 'Available']);
  assert.strictEqual(v.plate, 'LT-100-VF');
  await assert.rejects(Fleet.save('vehicles', null, ['LT-100-VF', 'Truck', 'Verify Haulage', '', '', '', '', 'Available']), (e) => /already exists/.test(msg(e)));
  await assert.rejects(Fleet.save('vehicles', null, ['LT-200-VF', 'Truck', 'Verify Haulage', '', '', '', '', 'On Trip']), (e) => /only through dispatch/.test(msg(e)));
  const d = await Fleet.save('drivers', null, ['Verify Driver', '', '+237 611', 'LIC-1', '', 4, '', 'Available']);
  assert(/^DRV-\d+$/.test(d.code));
  assert((await Fleet.table('vehicles')).rows.length >= 1);
  assert((await Fleet.table('transporters')).rows[0][3] === 1);
  assert((await Fleet.table('drivers')).rows.length >= 1);
  assert.deepStrictEqual((await Fleet.options('vehicles'))[7], ['Available', 'On Trip', 'Maintenance']);
  await assert.rejects(Fleet.delete('transporters', tr.id), (e) => /still has vehicles/.test(msg(e)));

  // Stock
  const w = await Stock.save('warehouses', null, ['Verify WH', 'Douala', 1000, '', 'Mgr', 'Ambient', 'Operational']);
  const item = await Stock.save('inventory', null, ['sku-vf-1', 'Widget', 'Verify Domain Co', 'Verify WH', 'A-1', '', '', '']);
  assert.strictEqual(item.sku, 'SKU-VF-1');
  const grn = await Stock.save('inbound', null, ['', 'Supplier X', 'SKU-VF-1', '', 50, '2026-12-01', 'D1', 'Completed']);
  assert(/^GRN-\d+$/.test(grn.number));
  await assert.rejects(Stock.save('outbound', null, ['', 'Verify Domain Co', 'SKU-VF-1', '', 80, '2026-12-02', 'DHL', 'Pending']), (e) => /Only 50 units of SKU-VF-1 are available \(on hand 50, reserved 0\)\./.test(msg(e)));
  const dn = await Stock.save('outbound', null, ['', 'Verify Domain Co', 'SKU-VF-1', '', 20, '2026-12-02', 'DHL', 'Pending']);
  assert(/^DN-\d+$/.test(dn.number));
  const inv = await Stock.table('inventory');
  assert.deepStrictEqual(inv.rows[0].slice(5), [50, 20, 'In Storage']);
  const wh = await Stock.table('warehouses');
  assert.strictEqual(wh.rows[0][3], 5);
  await assert.rejects(Stock.delete('inbound', grn.id), (e) => /final/.test(msg(e)));
  assert.strictEqual(w.name, 'Verify WH');

  // Entities
  const nowIso = new Date().toISOString().slice(0, 10);
  const ag = await Entities.save('agents', null, ['Verify Agent', '', 'Cameroon', 3, '12.5%', 4.5, nowIso, 'Active']);
  assert(ag.id);
  await assert.rejects(Entities.save('agents', null, ['Verify Agent', '', 'Cameroon', 3, '12.5%', 4.5, nowIso, 'Active']), (e) => /already exists/.test(msg(e)));
  await assert.rejects(Entities.save('agents', null, ['', '', '', '', '', '', '', 'Active']), (e) => /Name is required\./.test(msg(e)));
  const at = await Entities.table('agents');
  assert.strictEqual(at.rows[0][4], '12.5%');
  assert.strictEqual(at.rows[0][1].startsWith('AGT-'), true);
  await assert.rejects(Entities.save('leads', null, ['L', '', 'Website', 0, '', '', 'Won']), (e) => /New records start as New\./.test(msg(e)));
  const lead = await Entities.save('leads', null, ['Verify Lead', '', 'Website', 100, '', '', 'New']);
  await Entities.save('leads', lead.id, ['Verify Lead', '', 'Website', 100, '', '', 'Contacted']);
  await assert.rejects(Entities.save('leads', lead.id, ['Verify Lead', '', 'Website', 100, '', '', 'Won']), (e) => /Status cannot move from Contacted to Won\./.test(msg(e)));
  await assert.rejects(Entities.delete('leads', lead.id), (e) => /not been worked on/.test(msg(e)));
  await Entities.delete('agents', ag.id);
  assert.strictEqual((await Entities.table('agents')).rows.length, 0);
  assert.deepStrictEqual(Entities.readonly('tickets').sort(), [0, 5]);
  const opts = await Entities.options('employees');
  assert(Array.isArray(opts[2]));

  console.log('verify-domain OK');
  await models.sequelize.close();
})().catch((e) => { console.error(e); process.exit(1); });
