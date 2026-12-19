'use strict';
/** IAM: approve/reject/assign/import become enforceable for built-in roles. To keep every existing workflow working, each system role that can already `create` in a module is granted those four actions there (admins can then tighten them in the Permission Matrix). Additive only. */
module.exports = {
  async up({ context: qi }) {
    const sq = qi.sequelize; const now = new Date();
    await sq.query(`INSERT INTO iam_role_permissions (role_id, permission_id, created_at, updated_at)
      SELECT rp.role_id, p2.id, :now, :now FROM iam_role_permissions rp
      JOIN iam_permissions p1 ON p1.id = rp.permission_id AND p1.action = 'create'
      JOIN iam_roles r ON r.id = rp.role_id AND r.is_system = :t
      JOIN iam_permissions p2 ON p2.module = p1.module AND p2.action IN ('approve','reject','assign','import')
      WHERE NOT EXISTS (SELECT 1 FROM iam_role_permissions x WHERE x.role_id = rp.role_id AND x.permission_id = p2.id)`, { replacements: { now, t: true } });
  },
  async down() { /* non-destructive */ },
};
