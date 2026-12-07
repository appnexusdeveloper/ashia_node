'use strict';
const schema = require('../schema');

/** Targets are now per category + period; the legacy one-target-per-branch-per-month unique index is replaced by a plain index. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    if (await S.hasIndex('branch_targets', 'uniq_branch_target_period')) await qi.removeIndex('branch_targets', 'uniq_branch_target_period');
    await S.index('branch_targets', ['branch_id', 'period'], { name: 'branch_targets_branch_period_index' });
    await S.index('branch_targets', ['branch_id', 'category', 'period_type', 'start_date'], { name: 'branch_targets_metric_period_index' });
  },
  async down() {},
};
