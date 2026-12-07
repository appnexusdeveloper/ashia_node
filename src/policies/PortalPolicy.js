'use strict';
/**
 * Single place for every authorization decision in the portal (port of app/Policies/PortalPolicy.php).
 * Registered as Gate abilities in src/providers/AppServiceProvider.js (portal.* names).
 */
const Access = require('../support/Access');

class PortalPolicy {
  active(u) { return !!(u && u.is_active); }

  viewModule(u, module) { return Access.can(u, module); }

  /** Create / edit records. Read-only roles (viewer, auditor) never write. */
  write(u) { return Access.canWrite(u); }

  delete(u) { return this.active(u) && !!Access.canWrite(u) && PortalPolicy.DELETERS.includes(u.role); }

  /** Settings toggles and other administration. */
  admin(u) { return this.active(u) && u.role === 'super_admin'; }

  /** Approve / reject / pay expenses, payouts and claims. */
  decideFinance(u) { return this.active(u) && PortalPolicy.FINANCE.includes(u.role); }

  /** Clear a customs declaration. */
  clearCustoms(u) { return this.active(u) && PortalPolicy.CUSTOMS.includes(u.role); }
}
PortalPolicy.FINANCE = ['super_admin', 'finance_manager'];
/** Roles allowed to delete records; every other writer can create and edit only. */
PortalPolicy.DELETERS = ['super_admin', 'operations_manager', 'finance_manager'];
PortalPolicy.CUSTOMS = ['super_admin', 'operations_manager'];

module.exports = PortalPolicy;
