'use strict';
const schema = require('../schema');
/** Transporter acceptance gate on dispatch jobs: NULL = legacy (treated as accepted), else awaiting_transporter_acceptance | accepted | rejected. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('dispatch_jobs', {
      acceptance_status: S.string(40).nullable(), offered_at: S.timestamp().nullable(), offer_expires_at: S.timestamp().nullable(),
      accepted_at: S.timestamp().nullable(), rejected_at: S.timestamp().nullable(), rejection_reason: S.text().nullable(),
    });
  },
  async down({ context: qi }) { const S = schema(qi); await S.dropColumns('dispatch_jobs', ['acceptance_status', 'offered_at', 'offer_expires_at', 'accepted_at', 'rejected_at', 'rejection_reason']); },
};
