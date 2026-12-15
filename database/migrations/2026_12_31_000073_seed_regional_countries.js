'use strict';

/**
 * Seeds the Branch form's country list (regional_countries) plus one default region per country, so every country
 * can be chosen when opening a branch. Idempotent: existing countries / regions are left untouched.
 * [name, iso2, currency, timezone, tax name, tax rate %]
 */
const C = [
  ['Cameroon', 'CM', 'XAF', 'Africa/Douala', 'VAT', 19.25], ['Central African Republic', 'CF', 'XAF', 'Africa/Bangui', 'VAT', 19], ['Gabon', 'GA', 'XAF', 'Africa/Libreville', 'VAT', 18],
  ['Chad', 'TD', 'XAF', 'Africa/Ndjamena', 'VAT', 18], ['Congo', 'CG', 'XAF', 'Africa/Brazzaville', 'VAT', 18], ['Equatorial Guinea', 'GQ', 'XAF', 'Africa/Malabo', 'VAT', 15],
  ['DR Congo', 'CD', 'CDF', 'Africa/Kinshasa', 'VAT', 16], ['Nigeria', 'NG', 'NGN', 'Africa/Lagos', 'VAT', 7.5], ['Ghana', 'GH', 'GHS', 'Africa/Accra', 'VAT', 15],
  ['Cote d\'Ivoire', 'CI', 'XOF', 'Africa/Abidjan', 'VAT', 18], ['Senegal', 'SN', 'XOF', 'Africa/Dakar', 'VAT', 18], ['Togo', 'TG', 'XOF', 'Africa/Lome', 'VAT', 18],
  ['Benin', 'BJ', 'XOF', 'Africa/Porto-Novo', 'VAT', 18], ['Niger', 'NE', 'XOF', 'Africa/Niamey', 'VAT', 19], ['Mali', 'ML', 'XOF', 'Africa/Bamako', 'VAT', 18],
  ['Burkina Faso', 'BF', 'XOF', 'Africa/Ouagadougou', 'VAT', 18], ['Angola', 'AO', 'AOA', 'Africa/Luanda', 'VAT', 14], ['Kenya', 'KE', 'KES', 'Africa/Nairobi', 'VAT', 16],
  ['Tanzania', 'TZ', 'TZS', 'Africa/Dar_es_Salaam', 'VAT', 18], ['Uganda', 'UG', 'UGX', 'Africa/Kampala', 'VAT', 18], ['Rwanda', 'RW', 'RWF', 'Africa/Kigali', 'VAT', 18],
  ['Burundi', 'BI', 'BIF', 'Africa/Bujumbura', 'VAT', 18], ['Ethiopia', 'ET', 'ETB', 'Africa/Addis_Ababa', 'VAT', 15], ['Sudan', 'SD', 'SDG', 'Africa/Khartoum', 'VAT', 17],
  ['South Sudan', 'SS', 'SSP', 'Africa/Juba', 'VAT', 0], ['Zambia', 'ZM', 'ZMW', 'Africa/Lusaka', 'VAT', 16], ['Zimbabwe', 'ZW', 'USD', 'Africa/Harare', 'VAT', 15],
  ['Mozambique', 'MZ', 'MZN', 'Africa/Maputo', 'VAT', 16], ['South Africa', 'ZA', 'ZAR', 'Africa/Johannesburg', 'VAT', 15], ['Namibia', 'NA', 'NAD', 'Africa/Windhoek', 'VAT', 15],
  ['Morocco', 'MA', 'MAD', 'Africa/Casablanca', 'VAT', 20], ['Algeria', 'DZ', 'DZD', 'Africa/Algiers', 'VAT', 19], ['Tunisia', 'TN', 'TND', 'Africa/Tunis', 'VAT', 19],
  ['Egypt', 'EG', 'EGP', 'Africa/Cairo', 'VAT', 14], ['Sao Tome and Principe', 'ST', 'STN', 'Africa/Sao_Tome', 'VAT', 15],
  ['France', 'FR', 'EUR', 'Europe/Paris', 'VAT', 20], ['Belgium', 'BE', 'EUR', 'Europe/Brussels', 'VAT', 21], ['Germany', 'DE', 'EUR', 'Europe/Berlin', 'VAT', 19],
  ['Netherlands', 'NL', 'EUR', 'Europe/Amsterdam', 'VAT', 21], ['Spain', 'ES', 'EUR', 'Europe/Madrid', 'VAT', 21], ['Italy', 'IT', 'EUR', 'Europe/Rome', 'VAT', 22],
  ['United Kingdom', 'GB', 'GBP', 'Europe/London', 'VAT', 20], ['Turkey', 'TR', 'TRY', 'Europe/Istanbul', 'VAT', 20],
  ['United Arab Emirates', 'AE', 'AED', 'Asia/Dubai', 'VAT', 5], ['Saudi Arabia', 'SA', 'SAR', 'Asia/Riyadh', 'VAT', 15], ['India', 'IN', 'INR', 'Asia/Kolkata', 'GST', 18],
  ['China', 'CN', 'CNY', 'Asia/Shanghai', 'VAT', 13], ['United States', 'US', 'USD', 'America/New_York', 'Sales tax', 0], ['Brazil', 'BR', 'BRL', 'America/Sao_Paulo', 'ICMS', 17],
];

module.exports = {
  async up({ context: qi }) {
    const q = qi.sequelize; const now = new Date();
    for (const [name, iso, cur, tz, tax, rate] of C) {
      const [have] = await q.query('SELECT id FROM regional_countries WHERE LOWER(name) = LOWER(:n)', { replacements: { n: name } });
      if (!have.length) await q.query("INSERT INTO regional_countries (name, iso2, currency, timezone, tax_name, tax_rate, status, created_at, updated_at) VALUES (:n,:i,:c,:z,:t,:r,'Active',:now,:now)", { replacements: { n: name, i: iso, c: cur, z: tz, t: tax, r: rate, now } });
      const [reg] = await q.query('SELECT id FROM regions WHERE country = :n AND deleted_at IS NULL', { replacements: { n: name } });
      if (!reg.length) {
        const code = iso + '-MAIN';
        const [dup] = await q.query('SELECT id FROM regions WHERE code = :c', { replacements: { c: code } });
        if (!dup.length) await q.query("INSERT INTO regions (ref, name, code, country, description, status, created_at, updated_at) VALUES (:ref,:n,:c,:co,:d,'Active',:now,:now)", { replacements: { ref: 'REG-' + code, n: name + ' Main Region', c: code, co: name, d: 'Default region', now } });
      }
    }
  },
  async down() {},
};
