'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('tickets', { first_response_at: S.timestamp().nullable() });
    await S.addColumns('employees', { left_on: S.date().nullable() });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.dropColumns('tickets', ['first_response_at']);
    await S.dropColumns('employees', ['left_on']);
  },
};
