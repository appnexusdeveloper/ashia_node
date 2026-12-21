'use strict';
const schema = require('../schema');
/** First-accept-wins: when and how the one awarded transporter was set on a booking offer (transporter | admin_quote | admin_override). */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('booking_offers', { transporter_accepted_at: S.timestamp().nullable(), acceptance_source: S.string(30).nullable(), acceptance_note: S.string(255).nullable() });
  },
  async down({ context: qi }) { await schema(qi).dropColumns('booking_offers', ['transporter_accepted_at', 'acceptance_source', 'acceptance_note']).catch(() => {}); },
};
