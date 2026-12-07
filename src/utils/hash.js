'use strict';
/** Illuminate Hash facade (bcrypt). Laravel `$2y$` hashes are compatible: prefix is normalised for bcryptjs. */
const bcrypt = require('bcryptjs');
const config = require('../config');

const norm = (h) => String(h).replace(/^\$2y\$/, '$2b$');

const Hash = {
  async make(value, rounds = config.app.bcrypt_rounds) { return bcrypt.hash(String(value), rounds); },
  async check(value, hashed) {
    if (!hashed || typeof hashed !== 'string' || !/^\$2[abxy]\$/.test(hashed)) return false;
    try { return await bcrypt.compare(String(value), norm(hashed)); } catch (_) { return false; }
  },
  isHashed(v) { return typeof v === 'string' && /^\$2[abxy]\$\d{2}\$/.test(v); },
};
module.exports = Hash;
