'use strict';
const schema = require('../schema');

/**
 * Branch attribution for bookings and shipments.
 * Bookings/shipments created from the customer app, quotes or imports had no branch_id, so every branch
 * showed 0 bookings / 0 shipments while the Executive Dashboard showed the real totals.
 *
 * 1. Backfill: a record belongs to the Active/Under Review branch whose city starts the origin text
 *    (same rule migration 000013 used); anything left over goes to the head-office branch.
 * 2. Trigger (PostgreSQL): the same rule is applied automatically on INSERT whenever branch_id is NULL,
 *    so every creation path (admin, customer app, partner app, imports) is attributed without code changes.
 *    A user-supplied branch_id is never overwritten.
 * 3. Existing branches without a manager: use the branch manager already linked through users.branch_id.
 */
const PICK = (alias) => `(SELECT b.id FROM branches b WHERE b.deleted_at IS NULL AND b.status IN ('Active','Under Review')
    AND ${alias}.origin IS NOT NULL AND LOWER(${alias}.origin) LIKE LOWER(b.city) || '%' ORDER BY b.is_hq DESC, b.id LIMIT 1)`;
const HQ = '(SELECT id FROM branches WHERE is_hq = TRUE AND deleted_at IS NULL ORDER BY id LIMIT 1)';

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const q = S.sequelize;
    if (q.getDialect() !== 'postgres') return; // tests run on SQLite; production is PostgreSQL

    for (const t of ['bookings', 'shipments']) {
      await q.query(`UPDATE ${t} x SET branch_id = COALESCE(${PICK('x')}, ${HQ}) WHERE x.branch_id IS NULL`);
      await q.query(`CREATE OR REPLACE FUNCTION ashia_assign_branch_${t}() RETURNS trigger AS $$
        BEGIN
          IF NEW.branch_id IS NULL THEN
            SELECT b.id INTO NEW.branch_id FROM branches b WHERE b.deleted_at IS NULL AND b.status IN ('Active','Under Review')
              AND NEW.origin IS NOT NULL AND LOWER(NEW.origin) LIKE LOWER(b.city) || '%' ORDER BY b.is_hq DESC, b.id LIMIT 1;
            IF NEW.branch_id IS NULL THEN
              SELECT id INTO NEW.branch_id FROM branches WHERE is_hq = TRUE AND deleted_at IS NULL ORDER BY id LIMIT 1;
            END IF;
          END IF;
          RETURN NEW;
        END; $$ LANGUAGE plpgsql`);
      await q.query(`DROP TRIGGER IF EXISTS trg_assign_branch ON ${t}`);
      await q.query(`CREATE TRIGGER trg_assign_branch BEFORE INSERT ON ${t} FOR EACH ROW EXECUTE FUNCTION ashia_assign_branch_${t}()`);
    }

    await q.query(`UPDATE branches b SET manager_user_id = (SELECT u.id FROM users u WHERE u.branch_id = b.id AND u.is_active = TRUE ORDER BY (u.role = 'branch_manager') DESC, u.id LIMIT 1)
      WHERE b.manager_user_id IS NULL AND b.deleted_at IS NULL AND EXISTS (SELECT 1 FROM users u WHERE u.branch_id = b.id AND u.is_active = TRUE)`);
  },
  async down({ context: qi }) {
    const S = schema(qi); const q = S.sequelize;
    if (q.getDialect() !== 'postgres') return;
    for (const t of ['bookings', 'shipments']) {
      await q.query(`DROP TRIGGER IF EXISTS trg_assign_branch ON ${t}`);
      await q.query(`DROP FUNCTION IF EXISTS ashia_assign_branch_${t}()`);
    }
  },
};
