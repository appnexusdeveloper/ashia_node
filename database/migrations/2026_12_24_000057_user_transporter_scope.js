'use strict';
const schema = require('../schema');

/** An admin user tied to one transporter (users.scope_transporter_id) only sees and changes that transporter's drivers. NULL = whole portal. */
module.exports = {
  async up({ context: qi }) { const S = schema(qi); await S.addColumns('users', { scope_transporter_id: S.fk('transporters', { nullOnDelete: true }).nullable().index() }); },
  async down({ context: qi }) { await schema(qi).dropColumns('users', ['scope_transporter_id']); },
};
