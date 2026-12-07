'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    // Per-user, per-device app preferences (language, theme, notifications...) stored as JSON.
    await S.create('device_preferences', {
      id: S.id(), user_id: S.uint().nullable().index(), device_id: S.string(120).nullable(), preferences: S.json().nullable(), ...S.timestamps(),
    });
  },
  async down({ context: qi }) { await qi.dropTable('device_preferences'); },
};
