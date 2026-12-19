'use strict';
/**
 * Item 100: find legacy `dispatches` rows that have no matching Admin dispatch job (dispatch_jobs) - seed/test leftovers or stray inserts -
 * and, with --apply, remove them and release the vehicle/driver they marked "On Trip".
 *
 *   node scripts/cleanup-orphan-dispatches.js                 # dry run: lists what would change
 *   node scripts/cleanup-orphan-dispatches.js --apply         # delete + reset statuses
 *   node scripts/cleanup-orphan-dispatches.js --driver=43     # restrict to one driver (also: --shipment=SHP-TEST-0001)
 *
 * Business-transport trips (transport_trips.dispatch_id) are real and always kept.
 */
const { sequelize } = require('../src/config/database');

const arg = (n) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.split('=')[1] : null; };
const apply = process.argv.includes('--apply');

(async () => {
  const q = (sql, r) => sequelize.query(sql, { replacements: r || {}, type: 'SELECT' });
  const w = ["d.status IN ('Assigned','Dispatched','In Transit')", 'NOT EXISTS (SELECT 1 FROM dispatch_jobs j WHERE j.shipment_id = d.shipment_id)', 'NOT EXISTS (SELECT 1 FROM transport_trips t WHERE t.dispatch_id = d.id)'];
  const r = {};
  if (arg('driver')) { w.push('d.driver_id = :drv'); r.drv = Number(arg('driver')); }
  if (arg('shipment')) { w.push('s.number = :sn'); r.sn = arg('shipment'); }
  const rows = await q(`SELECT d.id, d.shipment_id, s.number shipment, d.driver_id, d.vehicle_id, d.status FROM dispatches d LEFT JOIN shipments s ON s.id = d.shipment_id WHERE ${w.join(' AND ')} ORDER BY d.id`, r);
  console.log(`${rows.length} legacy dispatch row(s) with no Admin dispatch job:`);
  rows.forEach((x) => console.log(`  dispatch #${x.id}  ${x.shipment || '(no shipment)'}  driver ${x.driver_id}  vehicle ${x.vehicle_id}  [${x.status}]`));
  if (!apply) { console.log('\nDry run only. Re-run with --apply to delete these rows and reset the driver/vehicle statuses.'); return; }
  for (const x of rows) {
    await sequelize.transaction(async (t) => {
      const run = (sql, rep) => sequelize.query(sql, { replacements: rep, transaction: t });
      await run('DELETE FROM dispatches WHERE id = :id', { id: x.id });
      // release only when nothing else still holds the resource
      if (x.driver_id) await run("UPDATE drivers SET status = 'Available' WHERE id = :id AND status = 'On Trip' AND NOT EXISTS (SELECT 1 FROM dispatches WHERE driver_id = :id AND status IN ('Assigned','Dispatched','In Transit')) AND NOT EXISTS (SELECT 1 FROM dispatch_jobs WHERE driver_id = :id AND completed_at IS NULL AND status NOT IN ('Cancelled','Completed','Delivered'))", { id: x.driver_id });
      if (x.vehicle_id) await run("UPDATE vehicles SET status = 'Available' WHERE id = :id AND status = 'On Trip' AND NOT EXISTS (SELECT 1 FROM dispatches WHERE vehicle_id = :id AND status IN ('Assigned','Dispatched','In Transit')) AND NOT EXISTS (SELECT 1 FROM dispatch_jobs WHERE vehicle_id = :id AND completed_at IS NULL AND status NOT IN ('Cancelled','Completed','Delivered'))", { id: x.vehicle_id });
    });
  }
  console.log(`\nRemoved ${rows.length} row(s); related drivers/vehicles set back to Available where nothing else holds them.`);
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => sequelize.close());
