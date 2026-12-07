'use strict';
const schema = require('../schema');

/** Customer-app warehousing: a street address, the storage types a warehouse offers (JSON list) and its rate per m2 per month (XAF). */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('warehouses', { address: S.string(255).nullable(), storage_types: S.json().nullable(), rate_per_m2: S.decimal(12, 2).def(0) });
  },
  async down({ context: qi }) { await schema(qi).dropColumns('warehouses', ['address', 'storage_types', 'rate_per_m2']); },
};
