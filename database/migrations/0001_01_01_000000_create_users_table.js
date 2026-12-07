'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('users', {
      id: S.id(), name: S.string(), email: S.string().unique(), email_verified_at: S.timestamp().nullable(),
      password: S.string(), remember_token: S.string(100).nullable(), ...S.timestamps(),
    });
    await S.create('password_reset_tokens', { email: S.string().pk(), token: S.string(), created_at: S.timestamp().nullable() });
    await S.create('sessions', {
      id: S.string().pk(), user_id: S.bigint().nullable().index(), ip_address: S.string(45).nullable(),
      user_agent: S.text().nullable(), payload: S.text(), last_activity: S.integer().index(),
    });
  },
  async down({ context: qi }) { await schema(qi).drop('users', 'password_reset_tokens', 'sessions'); },
};
