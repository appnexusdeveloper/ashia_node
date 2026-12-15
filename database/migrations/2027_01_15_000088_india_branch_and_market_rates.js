'use strict';
const schema = require('../schema');

/**
 * 1) Replaces the placeholder exchange rates from the currency master seed with market reference rates (USD per 1 unit).
 *    XAF/XOF are derived from the EUR peg (655.957) so they always agree with EUR. Rates stay editable from Master -> Currencies
 *    and every change is kept in currency_rate_history.
 * 2) Seeds the India branch (New Delhi, INR, +91) so India can be used as a branch/tariff country.
 */
const EUR = 1.16;
const RATES = {
  EUR: [EUR, 'Market reference (ECB)'],
  GBP: [1.31, 'Market reference (BoE)'],
  CNY: [0.1405, 'Market reference (PBoC)'],
  INR: [0.0113, 'Market reference (RBI)'],
  NGN: [0.00068, 'Market reference (CBN)'],
  AOA: [0.0011, 'Market reference (BNA)'],
  XAF: [Number((EUR / 655.957).toFixed(10)), 'BEAC - EUR peg 655.957'],
  XOF: [Number((EUR / 655.957).toFixed(10)), 'BCEAO - EUR peg 655.957'],
};

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi); const q = qi.sequelize; const now = new Date(); const day = now.toISOString().slice(0, 10);
    for (const [code, [rate, source]] of Object.entries(RATES)) {
      const cur = (await q.query('SELECT rate_to_usd, source FROM currencies WHERE code = :c', { replacements: { c: code }, type: 'SELECT' }))[0];
      if (!cur || Number(cur.rate_to_usd) === rate) continue;
      await q.query('UPDATE currencies SET rate_to_usd = :r, rate_date = :d, source = :s, updated_at = :t WHERE code = :c', { replacements: { r: rate, d: day, s: source, t: now, c: code } });
      await q.query('INSERT INTO currency_rate_history (code, rate_to_usd, rate_date, source, created_at, updated_at) VALUES (:c, :r, :d, :s, :t, :t)', { replacements: { c: code, r: rate, d: day, s: source, t: now } });
    }
    if (!(await S.hasTable('branches'))) return;
    const have = (await q.query("SELECT id FROM branches WHERE code = 'DEL' OR LOWER(name) = 'new delhi branch'", { type: 'SELECT' }))[0];
    if (have) return;
    // India region (one default region per operating country, like the rest of the network)
    let region = (await q.query("SELECT id FROM regions WHERE country = 'India' ORDER BY id LIMIT 1", { type: 'SELECT' }))[0];
    if (!region) {
      await q.query("INSERT INTO regions (ref, name, code, country, description, status, created_at, updated_at) VALUES ('REG-IN-MAIN', 'India Main Region', 'IN-MAIN', 'India', 'Default region for the India branch', 'Active', :n, :n)", { replacements: { n: now } });
      region = (await q.query("SELECT id FROM regions WHERE code = 'IN-MAIN'", { type: 'SELECT' }))[0];
    }
    await qi.bulkInsert('branches', [{ code: 'DEL', name: 'New Delhi Branch', city: 'New Delhi', country: 'India', is_hq: false, status: 'Active', type: 'City Branch', region_id: region.id, currency: 'INR', timezone: 'Asia/Kolkata', tax_jurisdiction: 'India GST', state: 'Delhi', phone: '+91 11 4000 0000', opens_at: '08:00', closes_at: '17:00', operating_days: JSON.stringify(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']), created_at: now, updated_at: now }]);
    const br = (await q.query("SELECT id FROM branches WHERE code = 'DEL'", { type: 'SELECT' }))[0];
    await q.query("UPDATE branches SET ref = :r WHERE id = :i", { replacements: { r: 'BR-' + String(br.id).padStart(6, '0'), i: br.id } });
    await q.query("INSERT INTO branch_region_history (branch_id, to_region_id, reason, created_at, updated_at) VALUES (:i, :g, 'Initial assignment', :n, :n)", { replacements: { i: br.id, g: region.id, n: now } });
    await q.query("INSERT INTO branch_status_history (branch_id, to_status, reason, created_at, updated_at) VALUES (:i, 'Active', 'India branch seeded', :n, :n)", { replacements: { i: br.id, n: now } });
  },
  async down() { /* rates and the branch are data; nothing to undo */ },
};
