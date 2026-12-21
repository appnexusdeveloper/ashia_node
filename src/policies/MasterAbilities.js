'use strict';
/** Granular Master Data abilities (used by ensureAbility('master_x') and the controllers). Reads need only portal access; changes need the right role. */
const Gate = require('./gate'); const Access = require('../support/Access');
const on = (u) => !!u && u.is_active !== false;
const FIN = ['super_admin', 'finance_manager']; const OPS = ['super_admin', 'operations_manager'];
const defs = { master_finance: (u) => on(u) && FIN.includes(u.role), master_compliance: (u) => on(u) && OPS.includes(u.role), master_system: (u) => on(u) && u.role === 'super_admin' };
for (const [n, fn] of Object.entries(defs)) if (!Gate.has('portal.' + n)) Gate.define('portal.' + n, fn);
const SLUG_ABILITY = { 'tax-vat': 'master_finance', 'document-rules': 'master_compliance' };
/** Throws 403 when the user may not change this master data. */
function requireChange(user, slug) { const { HttpError } = require('../utils/HttpError'); const a = SLUG_ABILITY[slug]; if (!Access.canWrite(user) || (a && !Gate.forUser(user).allows('portal.' + a))) throw new HttpError(403, 'You do not have permission to change this configuration.'); }
module.exports = { requireChange };
