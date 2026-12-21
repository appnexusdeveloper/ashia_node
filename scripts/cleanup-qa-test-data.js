'use strict';
/**
 * One-off cleanup of the QA test records left by the booking 76 trip run (TRP-78036). Run it on the machine whose database the apps use:
 *     node scripts/cleanup-qa-test-data.js            (dry run: only lists what it would change)
 *     node scripts/cleanup-qa-test-data.js --apply    (does it)
 * Each step matches the exact test marker and is safe to repeat.
 *   1. booking_inspections of booking 76 whose notes start with "TEST DATA" (+ its photo files)
 *   2. geofence_events of booking 76 whose note starts with "TEST exception" (+ their exception_actions)
 *   3. shipment SHP-TEST-0001, stuck "Out for Delivery" on vehicle DL01TST0001: set to Cancelled (with a status-history row)
 *   4. the stray border_arrival event on dispatch 24 (booking 76, a domestic trip) and the duplicate in_transit state it wrote in the same second
 *   5. archive (soft delete) the old QA vehicles QA-DISPATCH-9, QA-DISPATCH-10 and DL-01-QA-1001
 *   6. duplicate "Delivery arrival override" history rows on booking 76 (written by rejected calls before the fix): keeps the earliest
 */
require('dotenv').config();
const fs = require('fs'); const path = require('path');
const config = require('../src/config'); const { sequelize: s } = require('../src/models');
const APPLY = process.argv.includes('--apply');
const q = (sql, r) => s.query(sql, { type: 'SELECT', replacements: r || {} });

(async () => {
  console.log(APPLY ? 'APPLY mode' : 'DRY RUN (add --apply to change anything)');
  const ins = await q("SELECT id, photos FROM booking_inspections WHERE booking_id = 76 AND notes LIKE 'TEST DATA%'").catch(() => []);
  console.log(`inspections to delete: ${ins.length}`);
  if (APPLY) for (const i of ins) {
    const root = path.join(config.paths.storage, 'app', 'private', 'inspections');
    try { for (const p of JSON.parse(i.photos || '[]')) { try { fs.unlinkSync(path.join(root, p.path)); } catch (e) { /* already gone */ } } } catch (e) { /* no photos */ }
    await s.query('DELETE FROM booking_inspections WHERE id = :i', { replacements: { i: i.id } });
  }
  const ev = await q("SELECT id FROM geofence_events WHERE booking_id = 76 AND note LIKE 'TEST exception%'");
  console.log(`test exceptions to delete: ${ev.length}`);
  if (APPLY) for (const e of ev) {
    await s.query('DELETE FROM exception_actions WHERE event_id = :i', { replacements: { i: e.id } }).catch(() => {});
    await s.query('DELETE FROM geofence_events WHERE id = :i', { replacements: { i: e.id } });
  }
  const sh = await q("SELECT id, status FROM shipments WHERE number = 'SHP-TEST-0001' AND status NOT IN ('Cancelled','Delivered','Returned','Failed')");
  console.log(`stale shipments to cancel: ${sh.length}`);
  if (APPLY) for (const x of sh) {
    const n = new Date();
    await s.query("UPDATE shipments SET status = 'Cancelled', updated_at = :n WHERE id = :i", { replacements: { n, i: x.id } });
    await s.query("INSERT INTO shipment_status_history (shipment_id, from_status, to_status, status_at, remarks, created_at) VALUES (:i, :f, 'Cancelled', :n, 'Stale QA test shipment closed so it no longer blocks its vehicle and driver', :n)", { replacements: { i: x.id, f: x.status, n } });
  }
  // 4. stray border_arrival on a domestic trip + the duplicate in_transit state record written by the same call
  const bo = await q("SELECT id, created_at FROM driver_records WHERE dispatch_id = 24 AND kind = 'border_arrival' AND status = 'arrived'");
  const dup = []; for (const b of bo) dup.push(...await q("SELECT id FROM driver_records WHERE dispatch_id = 24 AND kind = 'state' AND status = 'in_transit' AND created_at = :t AND id < :i", { t: b.created_at, i: b.id }));
  console.log(`stray border_arrival records: ${bo.length}, duplicate state records: ${dup.length}`);
  if (APPLY) for (const x of [...dup, ...bo]) await s.query('DELETE FROM driver_records WHERE id = :i', { replacements: { i: x.id } });
  // 5. old QA vehicles (offline, stale positions) clutter the live map
  const vs = await q("SELECT id, plate FROM vehicles WHERE plate IN ('QA-DISPATCH-9','QA-DISPATCH-10','DL-01-QA-1001') AND deleted_at IS NULL");
  console.log(`QA vehicles to archive: ${vs.length}`);
  if (APPLY) for (const v of vs) await s.query('UPDATE vehicles SET deleted_at = :n, updated_at = :n WHERE id = :i', { replacements: { n: new Date(), i: v.id } });
  // 6. duplicate delivery-override history rows (the later ones came from calls the server rejected)
  const ov = await q("SELECT id FROM booking_status_history WHERE booking_id = 76 AND action = 'Delivery arrival override' ORDER BY id");
  console.log(`duplicate override history rows: ${Math.max(0, ov.length - 1)}`);
  if (APPLY) for (const x of ov.slice(1)) await s.query('DELETE FROM booking_status_history WHERE id = :i', { replacements: { i: x.id } });
  console.log(APPLY ? 'Done.' : 'Nothing changed.');
  await s.close();
})().catch((e) => { console.error('Failed:', e.message); process.exit(1); });
