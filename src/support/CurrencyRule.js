'use strict';
/**
 * ONE currency rule for every app and the admin.
 *   domestic (origin country == destination country) -> that country's own currency (IN: INR, CM/TD/CF/GA/CG: XAF, NE: XOF, NG: NGN)
 *   international (different countries)             -> USD, EUR or CNY (customer's choice, USD when none is chosen)
 * Money fields always travel with their `currency`. INR/USD/EUR/CNY/NGN have 2 decimals (amount_minor = x100); XAF/XOF have none.
 */
const R = require('./MobileReference');
const { ApiError } = require('../utils/apiResponse');

const INTERNATIONAL = ['USD', 'EUR', 'CNY'];
const ZERO_DECIMAL = new Set(['XAF', 'XOF', 'JPY', 'KRW', 'RWF', 'UGX', 'GNF', 'DJF', 'KMF', 'PYG', 'VND']);
const decimals = (cur) => (ZERO_DECIMAL.has(String(cur || '').toUpperCase()) ? 0 : 2);
const round = (amount, cur) => { const f = 10 ** decimals(cur); return Math.round((Number(amount) + Number.EPSILON) * f) / f; };
const toMinor = (amount, cur) => Math.round(Number(amount || 0) * 10 ** decimals(cur));
/** {amount, currency, amount_minor} for any money value. */
const money = (amount, cur) => ({ amount: round(amount, cur), currency: String(cur || '').toUpperCase(), amount_minor: toMinor(amount, cur) });

// Cities that are not in the configured country list (the app is being tested first in India).
const EXTRA_CITIES = { IN: ['Mumbai', 'Delhi', 'New Delhi', 'Bengaluru', 'Bangalore', 'Chennai', 'Kolkata', 'Hyderabad', 'Pune', 'Ahmedabad', 'Jaipur', 'Surat', 'Lucknow', 'Kochi', 'Nagpur', 'Indore', 'Chandigarh', 'Gurugram', 'Noida'] };
const norm = (v) => String(v == null ? '' : v).normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();   // Yaoundé == Yaounde

const countryOf = (v) => { const s = norm(v); if (!s) return null; return R.COUNTRIES.find((c) => c.code.toLowerCase() === s || c.name.toLowerCase() === s) || null; };
const countryCode = (v) => (countryOf(v) || {}).code || null;
const currencyOfCountry = (v) => (countryOf(v) || {}).currency || null;
/** Country code of a free-text place ("Mumbai", "Douala, Cameroon", "IN"). */
function placeCountry(text) {
  const s = norm(text); if (!s) return null;
  const direct = countryCode(s); if (direct) return direct;
  for (const part of s.split(/[,–\-/→]/).map((x) => x.trim()).filter(Boolean)) {
    const c = countryCode(part); if (c) return c;
    const hit = R.COUNTRIES.find((x) => (x.cities || []).some((y) => norm(y) === part)); if (hit) return hit.code;
    for (const [code, list] of Object.entries(EXTRA_CITIES)) if (list.some((y) => norm(y) === part)) return code;
  }
  return null;
}
/** Country of a user: their stored ISO2, else the longest matching dial-code prefix of their phone. */
function userCountry(u) {
  const c = countryCode(u && u.country); if (c) return c; const ph = String((u && u.phone) || '').replace(/[^+\d]/g, ''); if (!ph.startsWith('+')) return null;
  let best = null; for (const x of R.COUNTRIES) { const d = String(x.dial_code || '').replace(/[^+\d]/g, ''); if (d.length > 1 && ph.startsWith(d) && (!best || d.length > best.d.length)) best = { d, code: x.code }; } return best ? best.code : null;
}
const defaultCountry = () => countryCode(process.env.DEFAULT_COUNTRY || 'CM') || 'CM';

const fail = (field, msg) => new ApiError(422, 'The given data was invalid.', { [field]: [msg] });

/**
 * Decide scope + currency of a job.
 * in:  { scope?, currency?, origin?, destination?, originCountry?, destinationCountry?, fallbackCountry? }
 * out: { scope, currency, country }   (country = the domestic country, null for international)
 * Throws ApiError 422 with field_errors.currency (or .scope) when the combination breaks the rule.
 */
function decide(i = {}) {
  const oc = countryCode(i.originCountry) || placeCountry(i.origin); const dc = countryCode(i.destinationCountry) || placeCountry(i.destination);
  const given = norm(i.scope); if (given && !['domestic', 'international'].includes(given)) throw fail('scope', 'scope must be domestic or international.');
  let scope = given || null;
  if (oc && dc) { const derived = oc === dc ? 'domestic' : 'international'; if (scope && scope !== derived) throw fail('scope', `The origin (${oc}) and destination (${dc}) make this a ${derived} job, not ${scope}.`); scope = derived; }
  if (!scope) scope = 'domestic';
  const cur = String(i.currency == null ? '' : i.currency).trim().toUpperCase();
  if (cur && !/^[A-Z]{3}$/.test(cur)) throw fail('currency', 'currency must be a 3-letter ISO code.');
  if (scope === 'international') {
    if (!cur) return { scope, currency: 'USD', country: null };
    if (!INTERNATIONAL.includes(cur)) throw fail('currency', `An international job must be priced in ${INTERNATIONAL.join(', ')} (not ${cur}).`);
    return { scope, currency: cur, country: null };
  }
  const country = oc || dc || countryCode(i.fallbackCountry) || defaultCountry(); const local = currencyOfCountry(country);
  if (!local) throw fail('currency', 'The country of this job has no configured currency.');
  if (!cur) return { scope, currency: local, country };
  // country of the job unknown (free text we cannot place): accept the currency of any operating country
  if (!oc && !dc) { const ok = R.COUNTRIES.some((c) => c.currency === cur); if (ok && cur !== local && !INTERNATIONAL.includes(cur)) return { scope, currency: cur, country: R.COUNTRIES.find((c) => c.currency === cur).code }; }
  if (cur !== local) throw fail('currency', `A domestic job in ${country} must be priced in ${local} (not ${cur}).`);
  return { scope, currency: cur, country };
}

/** Currency of an existing booking row for admin pricing: validates an entered currency, otherwise keeps the booking's (or the rule default). */
function forBooking(b, currency) {
  const parse = (v) => { if (!v) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return {}; } };
  const d = parse(b && b.details); const base = { scope: b && b.scope, origin: b && b.origin, destination: b && b.destination, originCountry: d.origin_country, destinationCountry: d.destination_country };
  const given = String(currency == null ? '' : currency).trim();
  if (given) return decide({ ...base, currency: given });
  if (b && b.currency) { try { return decide({ ...base, currency: b.currency }); } catch (e) { /* stored currency breaks the rule: fall through to the default */ } }
  return decide(base);
}

/** Bid / quote on a load: must equal the load's currency. */
function assertSameCurrency(sent, loadCurrency, field = 'currency') {
  const c = String(sent == null ? '' : sent).trim().toUpperCase(); const l = String(loadCurrency || '').toUpperCase();
  if (c && l && c !== l) throw fail(field, `This load is priced in ${l}; a quote in ${c} is not accepted.`);
  return l || c;
}

/** Allowed currencies for a driver's expense: country currency + USD / EUR / CNY. */
const expenseCurrencies = (country) => [...new Set([currencyOfCountry(country) || currencyOfCountry(defaultCountry()), ...INTERNATIONAL])];

module.exports = { INTERNATIONAL, decimals, round, toMinor, money, countryOf, countryCode, currencyOfCountry, placeCountry, userCountry, defaultCountry, decide, forBooking, assertSameCurrency, expenseCurrencies };
