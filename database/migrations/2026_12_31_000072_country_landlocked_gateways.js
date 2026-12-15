'use strict';
const schema = require('../schema');

/** Landlocked flag + gateway countries (comma-separated ISO2) so admins manage transit rules for sea freight (e.g. TD -> CM). */
module.exports = {
  async up({ context: qi }) { const S = schema(qi); await S.addColumns('countries', { landlocked: S.boolean().def(false), gateway_countries: S.string(120).nullable() }); },
  async down({ context: qi }) { const S = schema(qi); await S.dropColumns('countries', ['landlocked', 'gateway_countries']); },
};
