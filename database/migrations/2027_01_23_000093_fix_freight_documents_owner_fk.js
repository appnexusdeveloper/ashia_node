'use strict';
/**
 * freight_documents.owner_id was created (2026_12_06_000036) with a hard foreign key to `bookings.id`,
 * back when the only owner of a freight document was a customer booking. The Import & Export module
 * (IeOps2.js's storeDoc, 2026_12_19_000049 onward) reuses this same table polymorphically for many owner
 * types — owner_type='trade' points at trade_orders.id, 'freight' at ie_freight_bookings.id, 'clearance'
 * at customs clearance records, 'transit' at transit records, etc. — none of which are booking ids. The FK
 * constraint was never removed when that polymorphic usage was added, so every document upload whose
 * owner_id doesn't happen to collide with a real bookings.id fails a foreign-key violation at the DB level,
 * which the route's generic error handler reports only as "Something went wrong. Please try again." —
 * in practice, documents could not be uploaded to Import/Export orders (or any other non-booking owner) at all.
 * owner_id must stay an unconstrained reference, validated at the application layer by owner_type instead.
 */
module.exports = {
  async up({ context: qi }) {
    if (qi.sequelize.getDialect() !== 'postgres') return; // SQLite (tests) never enforced this FK the same way
    await qi.sequelize.query('ALTER TABLE freight_documents DROP CONSTRAINT IF EXISTS freight_documents_owner_id_fkey;');
  },
  async down() {
    // Intentionally not restored: re-adding a FK to `bookings` would again break every non-booking owner_type
    // (trade orders, freight bookings, customs clearance, transit, etc.) that legitimately use this table.
  },
};
