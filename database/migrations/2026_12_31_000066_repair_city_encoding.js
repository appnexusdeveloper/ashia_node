'use strict';
/** Repairs city names saved with a broken character (U+FFFD) by a client that sent non-UTF-8 text, e.g. "Yaound?" -> "Yaoundé". */
const FIX = [['Yaound�', 'Yaoundé'], ['Ed�a', 'Edéa'], ['Ebolowa', 'Ebolowa']];
const COLS = { bookings: ['origin', 'destination', 'pickup_address', 'delivery_address'], shipments: ['origin', 'destination'], quotations: ['route'] };
module.exports = {
  async up({ context: qi }) {
    for (const [table, cols] of Object.entries(COLS)) {
      for (const col of cols) {
        for (const [bad, good] of FIX) {
          if (bad === good) continue;
          try { await qi.sequelize.query(`UPDATE ${table} SET ${col} = REPLACE(${col}, :bad, :good) WHERE ${col} LIKE :like`, { replacements: { bad, good, like: `%${bad}%` } }); } catch (e) { /* column missing on this install */ }
        }
      }
    }
  },
  async down() {},
};
