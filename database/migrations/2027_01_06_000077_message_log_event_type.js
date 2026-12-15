'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) { const S = schema(qi); await S.addColumns('message_log', { event_type: S.string(40).nullable() }); },
  async down({ context: qi }) { const S = schema(qi); await S.dropColumns('message_log', ['event_type']); },
};
