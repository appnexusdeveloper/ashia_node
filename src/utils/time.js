'use strict';
/** Every timeline / history timestamp leaves the API as UTC ISO-8601 with "Z" (zone-less DB strings are UTC). */
const utcIso = (v) => {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  const s = String(v).trim(); const hasZone = /(Z|[+-]\d\d:?\d\d)$/i.test(s);
  const d = new Date(hasZone ? s : s.replace(' ', 'T') + 'Z'); return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
const byTime = (key = 'at') => (a, b) => String(a[key] || '').localeCompare(String(b[key] || ''));
module.exports = { utcIso, byTime };
