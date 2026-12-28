'use strict';
/** E.164 normalisation of stored phone numbers, and matching of a verified number against older stored formats. */
const { CC, countryOf } = require('../support/Phones');

const LENGTHS = { ...Object.fromEntries(Object.entries(CC).map(([code, v]) => [code, v])), 240: ['GQ', 9] };
const codeOfCountry = (iso) => Object.keys(LENGTHS).find((k) => LENGTHS[k][0] === iso) || null;
const defaultCountry = () => require('../support/CurrencyRule').defaultCountry();
const isoOf = (v) => (v ? require('../support/CurrencyRule').countryCode(v) : null);
const clean = (v) => String(v || '').trim().replace(/[\s\-().]/g, '');
/** National number of one country without a trunk 0, or null when the length does not fit. */
const national = (d, len) => (d.length === len ? d : d.length === len + 1 && d.startsWith('0') ? d.slice(1) : null);

/**
 * +<country code><number>, or null when the value cannot be converted without guessing.
 * `country` (name or ISO code) is only used for numbers stored without a country code.
 */
function toE164(value, country) {
  let s = clean(value); if (s.startsWith('00')) s = '+' + s.slice(2);
  const plus = s.startsWith('+'); const d = plus ? s.slice(1) : s;
  if (!/^\d{7,18}$/.test(d)) return null;
  for (const code of Object.keys(LENGTHS)) {
    if (!d.startsWith(code)) continue;
    const len = LENGTHS[code][1]; let rest = d.slice(code.length);
    if (rest.startsWith(code) && national(rest.slice(code.length), len)) rest = rest.slice(code.length);   // country code typed twice
    const n = national(rest, len); if (n) return `+${code}${n}`;
  }
  if (plus) return Object.keys(LENGTHS).some((k) => d.startsWith(k)) || d.length > 15 ? null : `+${d}`;
  const code = codeOfCountry(isoOf(country)); const n = code && national(d, LENGTHS[code][1]);
  return n ? `+${code}${n}` : null;
}
/** For new writes: E.164 when it can be worked out, otherwise the value as typed. */
const store = (value, country) => (value ? toE164(value, country) || value : value);

/** SQL expression that ignores the separators older records contain. */
const sqlClean = (col) => [' ', '-', '(', ')', '.'].reduce((x, ch) => `REPLACE(${x}, '${ch}', '')`, col);

/** Every older spelling of a verified E.164 number: with its country code, and without it. */
function variants(e164) {
  const d = e164.slice(1); const code = Object.keys(LENGTHS).find((k) => d.startsWith(k) && d.length - k.length === LENGTHS[k][1]);
  const full = [e164, d, `00${d}`]; const local = [];
  if (code) { const n = d.slice(code.length); full.push(`+${code}${code}${n}`, `${code}${code}${n}`, `+${code}0${n}`, `${code}0${n}`); local.push(n, `0${n}`); }
  return { full, local };
}

/**
 * Rows of `table` holding this verified number. `sure`: stored with the country code, or without it and the row's country agrees
 * (no country on the row counts only for the default country). `unsure`: same local digits but the country cannot be confirmed.
 */
async function match(table, e164, where = '1=1') {
  const { sequelize } = require('../models'); const { full, local } = variants(e164); const iso = countryOf(e164) || (e164.startsWith('+240') ? 'GQ' : null);
  const found = await sequelize.query(`SELECT * FROM ${table} WHERE ${where} AND ${sqlClean('phone')} IN (:all) ORDER BY id`, { replacements: { all: [...full, ...local] }, type: 'SELECT' });
  const sure = []; const unsure = [];
  for (const r of found) {
    if (full.includes(clean(r.phone))) { sure.push(r); continue; }
    const c = isoOf(r.country);
    if (c ? c === iso : iso === defaultCountry()) sure.push(r); else unsure.push(r);
  }
  sure.sort((a, b) => Number(b.phone === e164) - Number(a.phone === e164));
  return { sure, unsure };
}

module.exports = { toE164, store, variants, match, sqlClean, clean };
