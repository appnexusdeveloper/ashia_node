'use strict';
/**
 * Follow-up to 2027_01_23_000093_fix_freight_documents_owner_fk.js: that migration guessed the foreign-key
 * constraint name Postgres would have auto-generated for freight_documents.owner_id -> bookings.id
 * ("freight_documents_owner_id_fkey") and dropped it with DROP CONSTRAINT IF EXISTS. It ran without error,
 * but document uploads to Import/Export orders still fail with the same DB-level error, which means the
 * guessed name didn't match the real constraint name (IF EXISTS makes a non-matching DROP a silent no-op
 * instead of failing loudly) and the stale FK to `bookings` is still in place. This migration instead looks
 * up whatever foreign-key constraint actually exists on freight_documents.owner_id from Postgres's own
 * catalog and drops it by its real name, so it can't miss again regardless of what it's actually called.
 * See the longer explanation in 000093 for why owner_id must stay an unconstrained, polymorphic reference.
 */
module.exports = {
  async up({ context: qi }) {
    if (qi.sequelize.getDialect() !== 'postgres') return;
    await qi.sequelize.query(`
      DO $$
      DECLARE r RECORD;
      BEGIN
        FOR r IN
          SELECT tc.constraint_name
          FROM information_schema.table_constraints tc
          JOIN information_schema.key_column_usage kcu
            ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
          WHERE tc.table_name = 'freight_documents'
            AND tc.constraint_type = 'FOREIGN KEY'
            AND kcu.column_name = 'owner_id'
        LOOP
          EXECUTE format('ALTER TABLE freight_documents DROP CONSTRAINT %I', r.constraint_name);
        END LOOP;
      END $$;
    `);
  },
  async down() {
    // Intentionally not restored — see 000093's down() for why.
  },
};
