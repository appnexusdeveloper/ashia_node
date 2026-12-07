'use strict';
const schema = require('../schema');

// Transporter mobile app API: extra user columns + refresh tokens + OTP codes.
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('users', {
      phone: S.string(30).nullable().index(), partner_id: S.bigint().nullable(), partner_status: S.string(20).nullable(),
      locale: S.string(10).def('en'), account_type: S.string(30).nullable(),
    });
    await S.create('api_refresh_tokens', {
      id: S.id(), user_id: S.bigint().index(), token_hash: S.string(64).unique(), expires_at: S.timestamp(), revoked_at: S.timestamp().nullable(), ...S.timestamps(),
    });
    await S.create('api_otps', {
      id: S.id(), login: S.string(255).index(), purpose: S.string(20), code_hash: S.string(64), attempts: S.integer().def(0),
      expires_at: S.timestamp(), consumed_at: S.timestamp().nullable(), ...S.timestamps(),
    });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await qi.dropTable('api_otps'); await qi.dropTable('api_refresh_tokens');
    await S.dropColumns('users', ['phone', 'partner_id', 'partner_status', 'locale', 'account_type']);
  },
};
