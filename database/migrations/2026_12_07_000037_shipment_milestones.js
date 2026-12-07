'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) { const S = schema(qi); await S.addColumns('shipments', { milestone: S.string(40).nullable(), container_no: S.string(20).nullable(), container_type: S.string(10).nullable() }); },
  async down({ context: qi }) { const S = schema(qi); await S.dropColumns('shipments', ['milestone', 'container_no', 'container_type']); },
};
