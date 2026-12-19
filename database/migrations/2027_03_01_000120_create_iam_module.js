'use strict';
/** Users, Roles & Permissions (IAM): additive only. Extends `users`, adds iam_* tables. Never drops/truncates. Roles/permissions are seeded from the existing static Access map so nothing changes for current users. */
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const ts = S.timestamps(); const n = (c) => c.nullable();
    await S.addColumns('users', {
      username: n(S.string(60)), designation: n(S.string(100)), department_id: n(S.bigint()), reporting_manager_id: n(S.bigint()),
      user_type: n(S.string(40)), account_status: S.string(20).def('active'), failed_logins: S.integer().def(0), locked_until: n(S.timestamp()),
      last_login_at: n(S.timestamp()), must_change_password: S.boolean().def(false), require_2fa: S.boolean().def(false),
      tfa_enabled: S.boolean().def(false), tfa_secret_enc: n(S.text()), tfa_pending_enc: n(S.text()), expires_at: n(S.timestamp()),
      access_scope: S.string(30).def('department'), scope_effective_from: n(S.timestamp()), scope_expires_at: n(S.timestamp()), password_changed_at: n(S.timestamp()),
      password_history: n(S.text()), invite_token_hash: n(S.string(100)), invite_expires_at: n(S.timestamp()), photo: n(S.string(255)), login_policy: n(S.string(255)),
    });
    await S.index('users', 'username', { unique: true }); await S.index('users', 'account_status'); await S.index('users', 'department_id');
    await S.create('iam_roles', { id: S.id(), code: S.string(60).unique(), name: S.string(120), category: S.string(40).def('Custom'), description: n(S.text()), status: S.string(20).def('Active'), is_system: S.boolean().def(false), is_privileged: S.boolean().def(false), department_scope: n(S.string(255)), branch_scope: n(S.string(255)), parent_id: n(S.bigint()), created_by: n(S.bigint()), ...ts });
    await S.create('iam_permissions', { id: S.id(), module: S.string(60).index(), action: S.string(30), label: n(S.string(120)), ...ts });
    await S.index('iam_permissions', ['module', 'action'], { unique: true });
    await S.create('iam_role_permissions', { id: S.id(), role_id: S.fk('iam_roles'), permission_id: S.fk('iam_permissions'), ...ts });
    await S.index('iam_role_permissions', ['role_id', 'permission_id'], { unique: true });
    await S.create('iam_user_branches', { id: S.id(), user_id: S.bigint().index(), branch_id: S.bigint().index(), is_primary: S.boolean().def(false), effective_from: n(S.timestamp()), expires_at: n(S.timestamp()), status: S.string(20).def('Active'), granted_by: n(S.bigint()), ...ts });
    await S.index('iam_user_branches', ['user_id', 'branch_id'], { unique: true });
    await S.create('iam_sessions', { id: S.id(), sid: S.string(128).unique(), user_id: S.bigint().index(), app: S.string(20).def('portal'), ip: n(S.string(45)), device: n(S.string(120)), browser: n(S.string(80)), os: n(S.string(80)), login_at: S.timestamp(), last_activity: S.timestamp(), expires_at: n(S.timestamp()), status: S.string(20).def('active').index(), revoked_by: n(S.bigint()), revoked_reason: n(S.string(120)), ...ts });
    await S.create('iam_login_history', { id: S.id(), user_id: n(S.bigint()).index(), username: n(S.string(190)), ip: n(S.string(45)), device: n(S.string(120)), browser: n(S.string(80)), os: n(S.string(80)), location: n(S.string(120)), status: S.string(20).index(), reason: n(S.string(160)), event_at: S.timestamp().index(), ...ts });
    await S.create('iam_audit_logs', { id: S.id(), actor_id: n(S.bigint()).index(), actor_name: n(S.string(120)), actor_role: n(S.string(60)), action: S.string(60).index(), module: S.string(40).index(), resource_type: n(S.string(60)), resource_id: n(S.string(60)), previous_value: n(S.text()), new_value: n(S.text()), result: S.string(20).def('success'), severity: S.string(10).def('info'), description: n(S.string(255)), ip: n(S.string(45)), device: n(S.string(160)), event_at: S.timestamp().index(), ...ts });
    await S.create('iam_policies', { id: S.id(), key: S.string(60).unique(), value: S.text(), updated_by: n(S.bigint()), ...ts });
    await S.create('iam_recovery_codes', { id: S.id(), user_id: S.bigint().index(), code_hash: S.string(100), used_at: n(S.timestamp()), ...ts });
    if (S.sequelize.getDialect() === 'postgres') { // append-only audit table at DB level
      const q = S.sequelize.query.bind(S.sequelize);
      await q(`CREATE OR REPLACE FUNCTION iam_audit_immutable() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'iam_audit_logs is append-only'; END; $$ LANGUAGE plpgsql`);
      await q('DROP TRIGGER IF EXISTS iam_audit_no_change ON iam_audit_logs');
      await q('CREATE TRIGGER iam_audit_no_change BEFORE UPDATE OR DELETE ON iam_audit_logs FOR EACH ROW EXECUTE FUNCTION iam_audit_immutable()');
    }
    // ---- seed from the existing static map (no behaviour change) ----
    const Access = require('../../src/support/Access'); const Portal = require('../../src/support/Portal'); const sq = S.sequelize; const now = new Date();
    const ACTIONS = ['view', 'create', 'edit', 'delete', 'approve', 'reject', 'assign', 'export', 'import', 'manage', 'configure', 'view_sensitive'];
    const mods = Object.keys(Portal.modules());
    const have = new Set((await sq.query('SELECT module||\':\'||action AS k FROM iam_permissions', { type: 'SELECT' })).map((r) => r.k));
    const rows = []; for (const m of mods) for (const a of ACTIONS) if (!have.has(`${m}:${a}`)) rows.push({ module: m, action: a, label: `${Portal.module(m).title || m} — ${a}`, created_at: now, updated_at: now });
    if (rows.length) await qi.bulkInsert('iam_permissions', rows);
    const perms = await sq.query('SELECT id, module, action FROM iam_permissions', { type: 'SELECT' });
    const existing = new Set((await sq.query('SELECT code FROM iam_roles', { type: 'SELECT' })).map((r) => r.code));
    const cat = (c) => (['super_admin'].includes(c) ? 'System' : ['transporter', 'shipper'].includes(c) ? 'External' : 'Operational');
    for (const [code, def] of Object.entries(Access.ROLES)) {
      if (existing.has(code)) continue;
      await qi.bulkInsert('iam_roles', [{ code, name: def.label, category: cat(code), description: `${def.label} (migrated from the built-in role map)`, status: 'Active', is_system: true, is_privileged: code === 'super_admin', created_at: now, updated_at: now }]);
      const [r] = await sq.query('SELECT id FROM iam_roles WHERE code = :c', { replacements: { c: code }, type: 'SELECT' });
      const ro = Access.READ_ONLY.includes(code); const list = def.modules === '*' ? mods : def.modules.filter((m) => mods.includes(m));
      const grant = perms.filter((p) => list.includes(p.module) && (code === 'super_admin' || (ro ? ['view', 'export'].includes(p.action) : !['manage', 'configure', 'approve', 'reject', 'import'].includes(p.action) || ['hr_manager', 'finance_manager', 'operations_manager', 'branch_manager', 'support_lead'].includes(code))));
      if (grant.length) await qi.bulkInsert('iam_role_permissions', grant.map((p) => ({ role_id: r.id, permission_id: p.id, created_at: now, updated_at: now })));
    }
    // existing users: mirror status/type/username without touching passwords
    await sq.query("UPDATE users SET account_status = CASE WHEN is_active THEN 'active' ELSE 'deactivated' END WHERE account_status IS NULL OR account_status = 'active'");
    await sq.query('UPDATE users SET user_type = role WHERE user_type IS NULL');
    const pol = { min_length: 10, require_upper: true, require_number: true, require_symbol: false, expiry_days: 0, reuse_blocked: 3, failed_threshold: 5, lockout_minutes: 15, session_timeout_min: 120, max_sessions: 5, login_notifications: false, suspicious_alerts: true, privileged_require_2fa: false, enforce_2fa_roles: [] };
    for (const [k, v] of Object.entries(pol)) await qi.bulkInsert('iam_policies', [{ key: k, value: JSON.stringify(v), created_at: now, updated_at: now }]);
  },
  async down({ context: qi }) { /* intentionally non-destructive: IAM data is never dropped automatically */ },
};
