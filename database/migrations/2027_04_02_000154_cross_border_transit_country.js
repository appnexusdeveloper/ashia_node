'use strict';
const schema = require('../schema');
/** One transit filing per transit country; the other countries in the initial scope as reference records only (no corridors or rules). */
const COUNTRIES = [['CF', 'Central African Republic', 'XAF'], ['LY', 'Libya', 'LYD'], ['NE', 'Niger', 'XOF'], ['NG', 'Nigeria', 'NGN'], ['SD', 'Sudan', 'SDG']];
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('xb_customs_filings', { country: S.string(2).nullable() });
    for (const [code, name, currency] of COUNTRIES) {
      const [r] = await qi.sequelize.query('SELECT 1 FROM xb_countries WHERE code = :code', { replacements: { code } });
      if (!r.length) await qi.bulkInsert('xb_countries', [{ code, name, currency, status: 'Disabled', created_at: new Date(), updated_at: new Date() }]);
    }
  },
  async down({ context: qi }) { await schema(qi).dropColumns('xb_customs_filings', ['country']); },
};
