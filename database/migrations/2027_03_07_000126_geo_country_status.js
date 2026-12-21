'use strict';
const schema = require('../schema');
/** Per-country activation switch (Master Data -> Country). Countries without a row are Active; nothing is deleted. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('geo_country_status', { id: S.id(), country_code: S.string(2), status: S.string(10).def('Active'), ...S.timestamps() });
    await qi.addIndex('geo_country_status', ['country_code'], { unique: true, name: 'geo_country_status_uq' });
  },
  async down({ context: qi }) { await qi.dropTable('geo_country_status'); },
};
