'use strict';
/** Fill missing map points on booking_addresses and customer_addresses by geocoding the stored text.
 *  Uses Google when GOOGLE_MAPS_API_KEY is set, otherwise the city-centre / port estimate (geo_source = city | port, shown as approximate).
 *  Never overwrites an existing point. Usage: node scripts/backfill-geo.js [--dry-run] [--limit=500]   (re-run until "filled" is 0) */
require('dotenv').config();
const { sequelize } = require('../src/models');
const GP = require('../src/services/GeoPoints');
(async () => {
  const dryRun = process.argv.includes('--dry-run'); const l = process.argv.find((a) => a.startsWith('--limit=')); const limit = l ? parseInt(l.slice(8), 10) || 500 : 500;
  const r = await GP.backfill({ limit, dryRun }); console.log(JSON.stringify({ dryRun, limit, ...r }, null, 2));
  await sequelize.close();
})().catch((e) => { console.error(e); process.exit(1); });
