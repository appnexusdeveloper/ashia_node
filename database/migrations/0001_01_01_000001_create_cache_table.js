'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.create('cache', { key: S.string().pk(), value: S.text(), expiration: S.integer().index() });
    await S.create('cache_locks', { key: S.string().pk(), owner: S.string(), expiration: S.integer().index() });
  },
  async down({ context: qi }) { await schema(qi).drop('cache', 'cache_locks'); },
};
