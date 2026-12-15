'use strict';
const schema = require('../schema');

/** users.phone_verified_at (phone OTP gate for partner onboarding/documents/KYC) + repair of kyc_events rows whose from_status skipped the previous event's to_status. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const sq = qi.sequelize;
    await S.addColumns('users', { phone_verified_at: S.timestamp().nullable() });
    // Accounts that already verified a code (email_verified_at is stamped by /auth/otp/verify) or were created by staff stay verified.
    await sq.query('UPDATE users SET phone_verified_at = email_verified_at WHERE email_verified_at IS NOT NULL');
    await sq.query("UPDATE users SET phone_verified_at = created_at WHERE phone_verified_at IS NULL AND role NOT IN ('transporter','fleet_owner','individual','company','driver')").catch(() => {});
    // e.g. approval row reading "Pending Verification -> Approved" although the previous event moved the case to "Under Review".
    const rows = await sq.query("SELECT e.id, (SELECT p.to_status FROM kyc_events p WHERE p.transporter_id = e.transporter_id AND p.id < e.id ORDER BY p.id DESC LIMIT 1) AS prev FROM kyc_events e WHERE e.from_status = 'Pending Verification'", { type: 'SELECT' }).catch(() => []);
    for (const r of rows) if (r.prev === 'Under Review') await sq.query("UPDATE kyc_events SET from_status = 'Under Review' WHERE id = :i", { replacements: { i: r.id } });
  },
  async down({ context: qi }) { const S = schema(qi); await S.dropColumns('users', ['phone_verified_at']); },
};
