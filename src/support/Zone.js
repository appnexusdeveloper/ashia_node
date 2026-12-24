'use strict';
/**
 * Business time zone by booking currency / country. The server runs in UTC; a customer's "end of the validity day" and a naive "2026-12-25 08:00"
 * pickup time belong to the zone of the booking's market, not to the zone of whoever wrote the code.
 */
const BY_CURRENCY = { INR: '+05:30', XAF: '+01:00', XOF: '+00:00', NGN: '+01:00', KES: '+03:00', USD: '+01:00', EUR: '+01:00' };
const BY_COUNTRY = { IN: '+05:30', INDIA: '+05:30', CM: '+01:00', CAMEROON: '+01:00', TD: '+01:00', GA: '+01:00', CF: '+01:00' };
/** '+05:30' for an Indian booking, '+01:00' (WAT) otherwise. */
function offsetFor(currency, country) {
  const c = String(country || '').trim().toUpperCase(); if (BY_COUNTRY[c]) return BY_COUNTRY[c];
  return BY_CURRENCY[String(currency || '').trim().toUpperCase()] || '+01:00';
}
const minutes = (off) => { const m = /^([+-])(\d\d):(\d\d)$/.exec(off); return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0; };
/** End of a calendar day in the market's zone: '2026-12-31T23:59:59+05:30'. */
function endOfDay(dateLike, currency, country) {
  const d = dateLike instanceof Date ? dateLike.toISOString().slice(0, 10) : String(dateLike || '').slice(0, 10); return d ? `${d}T23:59:59${offsetFor(currency, country)}` : null;
}
/** A date-time from an app / form: a value WITH a zone is kept as is; a naive 'YYYY-MM-DD HH:mm' is read in the market's zone. null when invalid. */
function parseLocal(v, currency, country) {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v; if (v == null || v === '') return null; const s = String(v).trim();
  if (/(Z|[+-]\d\d:?\d\d)$/i.test(s)) { const d = new Date(s); return Number.isNaN(d.getTime()) ? null : d; }
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:[ T](\d\d):(\d\d)(?::(\d\d))?)?/.exec(s); if (!m) { const d = new Date(s); return Number.isNaN(d.getTime()) ? null : d; }
  const utc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0)); const d = new Date(utc - minutes(offsetFor(currency, country)) * 60000); return Number.isNaN(d.getTime()) ? null : d;
}
module.exports = { offsetFor, endOfDay, parseLocal, minutes };
