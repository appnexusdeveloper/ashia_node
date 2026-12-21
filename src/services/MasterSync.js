'use strict';
/** Pushes Master Data into the legacy in-memory config arrays so older modules follow it:
 *  - Locales.LOCALES/SUPPORTED  <- active rows of `languages` (en/fr always kept)
 *  - BookingConfig.GEO          <- active custom states/cities of `geo_states`/`geo_cities`
 *  - GeoMaster country on/off   <- `geo_country_status` */
const { sequelize } = require('../models');
const q = (sql) => sequelize.query(sql, { type: 'SELECT' });

async function sync() {
  const Locales = require('../support/Locales'); const BC = require('../support/BookingConfig'); const L = require('./Locations'); const G = require('./GeoMaster');
  await G.refreshCountries();
  try {
    const rows = await q("SELECT code, name FROM languages WHERE status = 'Active' ORDER BY is_default DESC, name");
    const keep = Locales.LOCALES.filter((l) => ['en', 'fr'].includes(l.code));
    const extra = rows.filter((r) => !keep.some((k) => k.code === r.code)).map((r) => ({ code: r.code, name: r.name, native_name: r.name }));
    Locales.LOCALES.splice(0, Locales.LOCALES.length, ...keep, ...extra); Locales.SUPPORTED.splice(0, Locales.SUPPORTED.length, ...Locales.LOCALES.map((l) => l.code));
  } catch (e) { /* tables not migrated */ }
  try {
    const sts = await q("SELECT country_code, code, name FROM geo_states WHERE status = 'Active'");
    const cts = await q("SELECT country_code, state_code, name FROM geo_cities WHERE status = 'Active'");
    for (const s of sts) { const c = L.resolveCountry(s.country_code); if (!c) continue; BC.GEO[c.name] = BC.GEO[c.name] || {}; BC.GEO[c.name][s.name] = BC.GEO[c.name][s.name] || []; }
    for (const ct of cts) {
      const c = L.resolveCountry(ct.country_code); if (!c || !ct.state_code) continue;
      const st = sts.find((s) => s.country_code === ct.country_code && s.code === ct.state_code); if (!st || !BC.GEO[c.name]) continue;
      const arr = BC.GEO[c.name][st.name]; if (arr && !arr.includes(ct.name)) arr.push(ct.name);
    }
  } catch (e) { /* tables not migrated */ }
}
module.exports = { sync };
