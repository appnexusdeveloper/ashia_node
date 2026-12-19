'use strict';
/** Identity-number masking for Admin screens: ••••••4544 (last 4 shown). Full numbers are only for roles allowed to verify documents. */
const id = (v) => { const s = String(v == null ? '' : v).trim(); if (!s) return v == null ? v : ''; return s.length <= 4 ? '•'.repeat(s.length) : '••••••' + s.slice(-4); };
module.exports = { id };
