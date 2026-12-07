'use strict';
const schema = require('../schema');

/** Admin-editable document requirements per jurisdiction (country), layered over the defaults in support/OrderConfig.js. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('document_rules', {
      id: S.id(), jurisdiction: S.string(60).index(), direction: S.string(8).nullable(), category: S.string(24).nullable(), method: S.string(16).nullable(), doc_type: S.string(40),
      action: S.string(8).def('require'), note: S.string(255).nullable(), active: S.boolean().def(true), created_by: S.fk('users').nullable(), ...S.timestamps(),
    });
  },
  async down({ context: qi }) { await qi.dropTable('document_rules'); },
};
