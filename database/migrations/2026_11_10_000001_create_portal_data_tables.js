'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    // One generic table backs every list/table screen in the portal.
    await S.create('dataset_records', { id: S.id(), dataset: S.string().index(), position: S.integer().def(0), data: S.json(), ...S.timestamps() });
    await S.create('dataset_meta', { dataset: S.string().pk(), seeded_at: S.timestamp().nullable() });
    await S.create('form_entries', { id: S.id(), module: S.string(), screen: S.string(), title: S.string().nullable(), data: S.json(), ...S.timestamps() });
    await S.create('portal_settings', { key: S.string().pk(), value: S.boolean().def(false), ...S.timestamps() });
  },
  async down({ context: qi }) { await schema(qi).drop('portal_settings', 'form_entries', 'dataset_meta', 'dataset_records'); },
};
