'use strict';
/**
 * Fills branch_id on create from the record's origin / location, so every creation path feeds the dashboard filters.
 * Usage: ResolvesBranch(ModelClass) -> registers a beforeCreate hook (bootResolvesBranch).
 * Optional `branchSource()` instance method (async) may return the branch id (Shipment: its booking's branch).
 */
function bootResolvesBranch(Model) {
  Model.addHook('beforeCreate', 'resolvesBranch', async (m, options) => {
    const guard = { Booking: 'can_book', Shipment: 'can_ship' }[Model.name];
    if (m.branch_id) { if (guard) await require('../../services/BranchOps').assertOperational(m.branch_id, guard); return; }
    const Branch = m.sequelize.models.Branch;
    const tx = options && options.transaction ? { transaction: options.transaction } : {};
    let id = typeof m.branchSource === 'function' ? await m.branchSource(tx) : null;
    if (id === null || id === undefined) {
      const origin = m.get('origin');
      const location = m.get('location');
      const place = origin !== undefined && origin !== null ? origin : (location !== undefined ? location : null);
      id = await Branch.idForPlace(place, tx);
    }
    m.branch_id = id === undefined ? null : id;
    if (guard && m.branch_id) await require('../../services/BranchOps').assertOperational(m.branch_id, guard);
  });
}
module.exports = bootResolvesBranch;
module.exports.bootResolvesBranch = bootResolvesBranch;
