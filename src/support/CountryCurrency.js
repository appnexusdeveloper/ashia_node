'use strict';
/** Resolve a country (ISO2 code or name) from MobileReference and its currency. */
const R = require('./MobileReference');
const find = (v) => { const s = String(v || '').trim().toLowerCase(); if (!s) return null; return R.COUNTRIES.find((c) => c.code.toLowerCase() === s || c.name.toLowerCase() === s) || null; };
module.exports = { find, iso2: (v) => (find(v) || {}).code || null, currency: (v) => (find(v) || {}).currency || null };
