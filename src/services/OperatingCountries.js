'use strict';
/**
 * Countries open for partner (transporter) registration. Source of truth: countries.operating_registration + status Active
 * (Admin > International Freight > Country Management). Falls back to the built-in defaults while the table is empty/unavailable.
 * The shared list in support/Locales.OPERATING is updated in place, so every reader sees the current set.
 */
const Locales = require('../support/Locales');
let loadedAt = 0;
const refresh = async (force = false) => {
  if (!force && Date.now() - loadedAt < 10000) return Locales.OPERATING;
  try {
    const { sequelize } = require('../models');
    const [{ n }] = await sequelize.query('SELECT COUNT(*) n FROM countries', { type: 'SELECT' });
    if (Number(n)) {
      const rows = await sequelize.query("SELECT iso2 FROM countries WHERE operating_registration = :on AND status = 'Active'", { type: 'SELECT', replacements: { on: true } });
      const on = new Set(rows.map((r) => String(r.iso2).toUpperCase()));
      Locales.setOperating([...Locales.DEFAULT_OPERATING.filter((c) => on.has(c)), ...[...on].filter((c) => !Locales.DEFAULT_OPERATING.includes(c)).sort()]);
    } else Locales.setOperating(Locales.DEFAULT_OPERATING);
  } catch (e) { console.warn('[operating-countries] refresh failed, keeping last list: ' + e.message); }
  loadedAt = Date.now(); return Locales.OPERATING;
};
module.exports = { refresh };
