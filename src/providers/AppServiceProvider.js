'use strict';
/** Port of app/Providers/AppServiceProvider.php: registers the portal.* Gate abilities (idempotent). */
const Gate = require('../policies/gate');
const PortalPolicy = require('../policies/PortalPolicy');

let booted = false;
function boot() {
  if (booted) return;
  booted = true;
  const abilities = [['write', 'write'], ['delete', 'delete'], ['admin', 'admin'], ['viewModule', 'view-module'], ['decideFinance', 'decide-finance'], ['clearCustoms', 'clear-customs']];
  for (const [method, name] of abilities) Gate.define('portal.' + name, [PortalPolicy, method]);
  // URL::forceScheme('https') in production is handled by routes/registry.js root().
}

module.exports = { boot };
