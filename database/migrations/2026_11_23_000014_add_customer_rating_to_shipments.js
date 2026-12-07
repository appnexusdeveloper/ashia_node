'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    // 1-5 satisfaction score captured when delivery is confirmed; feeds the dashboard's Customer Satisfaction metric.
    const S = schema(qi);
    await S.addColumns('shipments', { customer_rating: S.tinyint().nullable() });
  },
  async down({ context: qi }) { await schema(qi).dropColumns('shipments', ['customer_rating']); },
};
