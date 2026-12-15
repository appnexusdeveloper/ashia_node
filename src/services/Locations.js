'use strict';
// Central geographic data service (country-state-city dataset): countries -> states/regions -> cities. Cached in memory.
const { Country, State, City } = require('country-state-city');

const byName = (a, b) => a.name.localeCompare(b.name);
const cache = new Map();
const memo = (key, fn) => { if (!cache.has(key)) cache.set(key, fn()); return cache.get(key); };
const code = (v, max = 3) => String(v || '').trim().toUpperCase().slice(0, max);

function countries() {
  return memo('c', () => Country.getAllCountries().map((c) => ({ code: c.isoCode, name: c.name, flag: c.flag, phone_code: c.phonecode, currency: c.currency })).sort(byName));
}
function resolveCountry(v) {
  const s = String(v || '').trim().toLowerCase();
  if (!s) return null;
  return countries().find((c) => c.code.toLowerCase() === s || c.name.toLowerCase() === s) || null;
}
function states(countryCode) {
  const c = resolveCountry(countryCode);
  if (!c) return null;
  return memo('s:' + c.code, () => (State.getStatesOfCountry(c.code) || []).map((s) => ({ code: s.isoCode, name: s.name })).sort(byName));
}
// state omitted -> cities of the whole country (for countries with no listed subdivisions)
function cities(countryCode, stateCode) {
  const c = resolveCountry(countryCode);
  if (!c) return null;
  const sl = states(c.code);
  let st = null;
  if (stateCode) {
    const q = String(stateCode).trim().toLowerCase();
    st = sl.find((s) => s.code.toLowerCase() === q || s.name.toLowerCase() === q);
    if (!st) return undefined;
  } else if (sl.length) return [];   // never dump a whole country's cities when it has regions
  return memo(`t:${c.code}:${st ? st.code : ''}`, () => {
    const list = st ? City.getCitiesOfState(c.code, st.code) : City.getCitiesOfCountry(c.code);
    return [...new Set((list || []).map((x) => x.name))].sort((a, b) => a.localeCompare(b)).map((n) => ({ name: n }));
  });
}
module.exports = { countries, states, cities, resolveCountry, code };
