'use strict';
const schema = require('../schema');
/** Admin-managed states/regions and cities (Master Data -> Country, State & City). They extend the built-in country-state-city dataset; nothing there is deleted. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const T = () => S.timestamps();
    await S.create('geo_states', { id: S.id(), country_code: S.string(2).index(), code: S.string(12), name: S.string(120), status: S.string(10).def('Active'), ...T() });
    await qi.addIndex('geo_states', ['country_code', 'code'], { unique: true, name: 'geo_states_country_code_uq' });
    await S.create('geo_cities', { id: S.id(), country_code: S.string(2).index(), state_code: S.string(12).nullable(), name: S.string(120), postal_code: S.string(20).nullable(), status: S.string(10).def('Active'), ...T() });
    await qi.addIndex('geo_cities', ['country_code', 'state_code', 'name'], { unique: true, name: 'geo_cities_uq' });
  },
  async down({ context: qi }) { await qi.dropTable('geo_cities'); await qi.dropTable('geo_states'); },
};
