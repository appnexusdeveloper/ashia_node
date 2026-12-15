'use strict';
const schema = require('../schema');

/** Server-side push settings editable from the admin portal (FCM service-account key). Environment variables take priority over this table. */
module.exports = {
  async up({ context: qi }) { const S = schema(qi); await S.create('push_settings', { key: S.string(60).pk(), value: S.text().nullable(), ...S.timestamps() }); },
  async down({ context: qi }) { await qi.dropTable('push_settings'); },
};
