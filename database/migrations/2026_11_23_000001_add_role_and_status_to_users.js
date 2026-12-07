'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('users', { role: S.string(40).def('super_admin').index(), is_active: S.boolean().def(true) });
  },
  async down({ context: qi }) { await schema(qi).dropColumns('users', ['role', 'is_active']); },
};
