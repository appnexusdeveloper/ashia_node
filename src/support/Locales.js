'use strict';
/** One source for app languages and operating countries, shared by the customer, driver and transporter APIs.
 *  Arabic is NOT offered: server texts / notifications only exist in English and French. Add 'ar' here only together with an ar text set. */
const LOCALES = [{ code: 'en', name: 'English', native_name: 'English' }, { code: 'fr', name: 'French', native_name: 'Français' }];
const SUPPORTED = LOCALES.map((l) => l.code);
/** Chad first, then the other operating countries. */
const DEFAULT_OPERATING = ['TD', 'CM', 'CF', 'GA', 'CG', 'NE', 'NG', 'IN'];
/** Current list (mutated in place by services/OperatingCountries from the Country Management toggle). */
const OPERATING = [...DEFAULT_OPERATING];
const setOperating = (codes) => { OPERATING.splice(0, OPERATING.length, ...codes); };
/** Adds operating:true and lists operating countries first (in OPERATING order); the rest keep their order. */
const orderCountries = (list) => {
  const rank = (c) => { const i = OPERATING.indexOf(String(c.code || c.iso2 || '').toUpperCase()); return i < 0 ? OPERATING.length : i; };
  return list.map((c, i) => ({ c: { ...c, operating: rank(c) < OPERATING.length }, i })).sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i).map((x) => x.c);
};
module.exports = { LOCALES, SUPPORTED, OPERATING, DEFAULT_OPERATING, setOperating, orderCountries };
