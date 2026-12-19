'use strict';
/** One-off: clears representative phones that fail per-country validation (e.g. TRN-20013 "+91901226191", 9 digits after +91) so the partner re-enters them in the app.
 *  Usage: node scripts/fix-invalid-partner-phones.js [--dry]   (prints every record it changes) */
require('dotenv').config();
const { sequelize } = require('../src/models');
const Ph = require('../src/support/Phones');
(async () => {
  const dry = process.argv.includes('--dry');
  const rows = await sequelize.query("SELECT id, transporter_id, data FROM partner_records WHERE kind='kyc_rep'", { type: 'SELECT' });
  for (const r of rows) {
    const d = typeof r.data === 'string' ? JSON.parse(r.data || '{}') : (r.data || {});
    if (d.phone && !Ph.valid(String(d.phone))) {
      console.log(`${dry ? '[dry] ' : ''}transporter ${r.transporter_id}: clearing invalid representative phone ${d.phone}`);
      if (!dry) await sequelize.query('UPDATE partner_records SET data=:d, updated_at=:n WHERE id=:i', { replacements: { d: JSON.stringify({ ...d, phone: null }), n: new Date().toISOString(), i: r.id } });
    }
  }
  await sequelize.close();
})().catch((e) => { console.error(e); process.exit(1); });
