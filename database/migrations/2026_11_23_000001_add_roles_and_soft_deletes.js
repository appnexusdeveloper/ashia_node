'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('users', { role: S.string(30).def('viewer'), is_active: S.boolean().def(true) });
    await S.addColumns('dataset_records', { ...S.softDeletes(), created_by: S.bigint().nullable(), updated_by: S.bigint().nullable() });
    await S.addColumns('action_log', { event: S.string(30).nullable() });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.dropColumns('action_log', ['event']);
    await S.dropColumns('dataset_records', ['deleted_at', 'created_by', 'updated_by']);
    await S.dropColumns('users', ['role', 'is_active']);
  },
};
