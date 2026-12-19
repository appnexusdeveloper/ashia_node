'use strict';
/** Safe admin recovery: node scripts/iam-unlock.js <email> [--reset-2fa]. Unlocks the account, re-activates it and clears failed-login state. Audited; never changes passwords. */
require('dotenv').config();
const models = require('../src/models'); const sq = models.sequelize;
(async () => {
  const email = String(process.argv[2] || '').toLowerCase(); if (!email) { console.error('usage: node scripts/iam-unlock.js <email> [--reset-2fa]'); process.exit(2); }
  const [[u]] = await sq.query('SELECT id, name, role FROM users WHERE lower(email) = :e', { replacements: { e: email } }); if (!u) { console.error('No such user'); process.exit(1); }
  await sq.query("UPDATE users SET locked_until = NULL, failed_logins = 0, account_status = 'active', is_active = :a WHERE id = :id", { replacements: { a: true, id: u.id } });
  if (process.argv.includes('--reset-2fa')) await sq.query('UPDATE users SET tfa_enabled = :f, tfa_secret_enc = NULL, tfa_pending_enc = NULL WHERE id = :id', { replacements: { f: false, id: u.id } });
  const t = new Date();
  await sq.query("INSERT INTO iam_audit_logs (actor_name, action, module, resource_type, resource_id, result, severity, description, event_at, created_at, updated_at) VALUES ('console', 'account_unlocked', 'users', 'user', :id, 'success', 'warning', 'Recovered via scripts/iam-unlock.js', :t, :t, :t)", { replacements: { id: String(u.id), t } });
  console.log(`Unlocked ${email}`); await sq.close();
})().catch((e) => { console.error(e.message); process.exit(1); });
