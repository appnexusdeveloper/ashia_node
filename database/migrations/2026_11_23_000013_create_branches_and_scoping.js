'use strict';
const schema = require('../schema');

/**
 * Branch + country dimension for the Executive Overview filters.
 * A branch belongs to one country; bookings, shipments, vehicles and drivers point at a branch, and
 * "country" is always derived from the branch (single source of truth, no duplicated country text).
 */
// Reference data: the ASHIA branch network (cities already used throughout the portal).
const BRANCHES = [
  ['DLA', 'Douala (HQ)', 'Douala', 'Cameroon', true],
  ['YAO', 'Yaoundé', 'Yaoundé', 'Cameroon', false],
  ['BFM', 'Bafoussam', 'Bafoussam', 'Cameroon', false],
  ['GOU', 'Garoua', 'Garoua', 'Cameroon', false],
  ['NGE', 'Ngaoundéré', 'Ngaoundéré', 'Cameroon', false],
  ['KBI', 'Kribi', 'Kribi', 'Cameroon', false],
  ['LBV', 'Libreville', 'Libreville', 'Gabon', false],
  ['BGF', 'Bangui', 'Bangui', 'Central African Republic', false],
];

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    const q = S.sequelize;
    const created = await S.create('branches', {
      id: S.id(), code: S.string(10).unique(), name: S.string(80).unique(), city: S.string(80).index(), country: S.string(60).index(),
      is_hq: S.boolean().def(false), status: S.string(20).def('Active'), ...S.timestamps(),
    });
    if (created) {
      const now = new Date();
      await qi.bulkInsert('branches', BRANCHES.map(([code, name, city, country, hq]) => ({ code, name, city, country, is_hq: hq, status: 'Active', created_at: now, updated_at: now })));
    }

    for (const table of ['bookings', 'shipments', 'vehicles', 'drivers']) {
      await S.addColumns(table, { branch_id: S.fk('branches', { nullOnDelete: true }) });
    }
    // A branch manager is locked to their own branch on the dashboard.
    await S.addColumns('users', { branch_id: S.fk('branches', { nullOnDelete: true }) });

    // Date-range filters hit these columns.
    await S.index('bookings', 'created_at');
    await S.index('shipments', 'created_at');
    await S.index('invoices', 'issued_on');

    // Backfill existing rows: a record belongs to the branch of its origin / location city.
    const [branches] = await q.query('SELECT id, city FROM branches ORDER BY id');
    for (const b of branches) {
      for (const [table, col] of [['bookings', 'origin'], ['shipments', 'origin'], ['vehicles', 'location']]) {
        await q.query(`UPDATE ${table} SET branch_id = :id WHERE branch_id IS NULL AND LOWER(${col}) LIKE LOWER(:pat)`, { replacements: { id: b.id, pat: b.city + '%' } });
      }
    }
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.dropIndex('invoices', 'issued_on');
    await S.dropIndex('shipments', 'created_at');
    await S.dropIndex('bookings', 'created_at');
    for (const table of ['users', 'drivers', 'vehicles', 'shipments', 'bookings']) await S.dropColumns(table, ['branch_id']);
    await S.drop('branches');
  },
};
