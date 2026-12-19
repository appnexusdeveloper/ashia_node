'use strict';
/**
 * Item 104: prove dead-token cleanup for a Transporter-app device.
 *   node scripts/test-dead-token.js [transporterId=13]
 * 1) registers a fake FCM token as an active device of the transporter, 2) sends a push to the transporter,
 * 3) prints the device row (it should flip to 'inactive' with the FCM error recorded), 4) pushes again and shows the row is skipped.
 * The fake device row is left inactive (visible under "Transporter and driver devices" on /admin/master/push-notifications).
 */
const { sequelize } = require('../src/config/database');

(async () => {
  const tid = Number(process.argv[2] || 13);
  const token = 'DEADTOKEN_' + Date.now().toString(36) + 'x'.repeat(130);
  const n = new Date();
  await sequelize.query("INSERT INTO partner_records (transporter_id, kind, status, ref, data, created_at, updated_at) VALUES (:t,'device','active',:r,:d,:n,:n)", { replacements: { t: tid, r: token, d: JSON.stringify({ platform: 'android', device_id: 'qa-dead-token' }), n } });
  const row = async () => (await sequelize.query("SELECT id, status, data FROM partner_records WHERE kind='device' AND ref = :r", { replacements: { r: token }, type: 'SELECT' }))[0];
  console.log('registered fake device:', (await row()).id, 'status:', (await row()).status);
  const PA = require('../src/services/PartnerAppAdmin');
  await PA.pushEvent(tid, { type: 'test', entity: 'test', id: 1, status: 'qa' }, 'Dead token test #1', 'Sent to a fake token.');
  await new Promise((r) => setTimeout(r, 1500));
  let r1 = await row(); console.log('after push #1 ->', r1.status, String(r1.data).slice(0, 300));
  await PA.pushEvent(tid, { type: 'test', entity: 'test', id: 2, status: 'qa' }, 'Dead token test #2', 'Should skip the dead device.');
  await new Promise((r) => setTimeout(r, 1500));
  const r2 = await row(); console.log('after push #2 ->', r2.status, '(same last_error/attempt count as above = it was skipped)');
  console.log(r1.status === 'inactive' ? 'PASS: dead token deactivated.' : 'NOT DEACTIVATED: check FCM credentials (FIREBASE_*), without them no real send happens.');
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => sequelize.close());
