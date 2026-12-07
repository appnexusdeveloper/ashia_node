'use strict';
/** After a financial row is created, attribute it to its branch (and reporting currency) via the shared idempotent routine. */
module.exports = function AttributesBranch(Model) {
  Model.addHook('afterCreate', 'attributesBranch', async (m, options) => {
    try { await require('../../services/BranchOps').attribute(options && options.transaction); } catch (e) { /* attribution is retried by every report */ }
  });
};
