'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('jobs', {
      id: S.id(), queue: S.string().index(), payload: S.text(), attempts: S.tinyint(),
      reserved_at: S.uint().nullable(), available_at: S.uint(), created_at: S.uint(),
    });
    await S.create('job_batches', {
      id: S.string().pk(), name: S.string(), total_jobs: S.integer(), pending_jobs: S.integer(), failed_jobs: S.integer(),
      failed_job_ids: S.text(), options: S.text().nullable(), cancelled_at: S.integer().nullable(),
      created_at: S.integer(), finished_at: S.integer().nullable(),
    });
    await S.create('failed_jobs', {
      id: S.id(), uuid: S.string().unique(), connection: S.text(), queue: S.text(), payload: S.text(),
      exception: S.text(), failed_at: S.timestamp().def(S.CURRENT_TIMESTAMP),
    });
  },
  async down({ context: qi }) { await schema(qi).drop('jobs', 'job_batches', 'failed_jobs'); },
};
