'use strict';
const schema = require('../schema');

/** users.firebase_verified_at: date the phone was last proven through Firebase phone OTP (shown on driver / partner / customer records). */
module.exports = {
  async up({ context: qi }) { const S = schema(qi); await S.addColumns('users', { firebase_verified_at: S.timestamp().nullable() }); },
  async down({ context: qi }) { const S = schema(qi); await S.dropColumns('users', ['firebase_verified_at']); },
};
