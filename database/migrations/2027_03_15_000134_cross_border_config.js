'use strict';
const schema = require('../schema');
/** Admin-editable corridor commercial config (free days, waiting rate), relay signatures. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('xb_corridors', { free_days: S.integer().def(1), waiting_rate: S.decimal(14, 2).nullable(), waiting_currency: S.string(3).nullable(), languages: S.string(40).nullable() });
    await S.addColumns('xb_leg_handovers', { giver_signature: S.text().nullable(), receiver_signature: S.text().nullable() });
    await qi.sequelize.query("UPDATE xb_corridors SET waiting_currency = 'XAF' WHERE waiting_currency IS NULL");
  },
  async down({ context: qi }) { const S = schema(qi); await S.dropColumns('xb_corridors', ['free_days', 'waiting_rate', 'waiting_currency', 'languages']); await S.dropColumns('xb_leg_handovers', ['giver_signature', 'receiver_signature']); },
};
