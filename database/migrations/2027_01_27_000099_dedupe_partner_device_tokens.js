'use strict';
/** Transporter devices: keep one row per (transporter, token) - the active/latest one - and mark the repeats 'removed'. */
module.exports = {
  async up({ context: qi }) {
    await qi.sequelize.query(`UPDATE partner_records SET status = 'removed' WHERE kind = 'device' AND status <> 'removed' AND ref IS NOT NULL AND id NOT IN (
      SELECT MAX(id) FROM partner_records WHERE kind = 'device' AND status <> 'removed' AND ref IS NOT NULL GROUP BY transporter_id, ref, CASE WHEN status = 'active' THEN 1 ELSE 0 END)
      AND EXISTS (SELECT 1 FROM partner_records z WHERE z.kind = 'device' AND z.transporter_id = partner_records.transporter_id AND z.ref = partner_records.ref AND z.status = 'active' AND z.id <> partner_records.id)`);
  },
  async down() {},
};
