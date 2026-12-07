'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) { const S = schema(qi); await S.addColumns('customs_declarations', { external_ref: S.string(60).nullable(), external_status: S.string(40).nullable(), submitted_externally_at: S.timestamp().nullable() }); },
  async down({ context: qi }) { const S = schema(qi); await S.dropColumns('customs_declarations', ['external_ref', 'external_status', 'submitted_externally_at']); },
};
