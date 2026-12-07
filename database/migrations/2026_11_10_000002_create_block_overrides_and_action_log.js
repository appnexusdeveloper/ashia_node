'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    // Edited versions of profile / info cards (key = module/screen/title).
    await S.create('block_overrides', { id: S.id(), block_key: S.string().unique(), data: S.json(), ...S.timestamps() });
    // Every action button the admin clicks (approve, assign, send, ...).
    await S.create('action_log', {
      id: S.id(), user_id: S.bigint().nullable(), label: S.string(), page: S.string().nullable(), context: S.string().nullable(), ...S.timestamps(),
    });
  },
  async down({ context: qi }) { await schema(qi).drop('action_log', 'block_overrides'); },
};
