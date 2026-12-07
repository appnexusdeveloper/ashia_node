'use strict';
const requestContext = require('../support/requestContext');

/**
 * Routes a dataset key to the service that backs it with real tables (if any).
 * Services are required lazily (they require each other circularly via Domain).
 *
 * rows() query forms (the Eloquent/query-builder `$q` of the PHP version):
 *   Domain.rows(Model, findAllOptions)        - Sequelize model + find options (where/order/include/paranoid...)
 *   Domain.rows({ sql, replacements })        - raw SELECT (portable SQL, no trailing LIMIT)
 */
class Domain {
  /** [offset, limit] for the next list query (database-level paging); consumed by the first rows() call. */
  static window(w) {
    requestContext.set('domain.win', w || null);
    requestContext.set('domain.total', null);
  }

  static total() {
    const t = requestContext.get('domain.total', null);
    return t === undefined ? null : t;
  }

  /** Run a list query. With a window set: COUNT for the total, then LIMIT/OFFSET - otherwise everything. */
  static async rows(q, options = {}) {
    const win = requestContext.get('domain.win', null);
    let offset = null; let limit = null;
    if (win && win.length) {
      [offset, limit] = win;
      requestContext.set('domain.win', null);
    }
    const hasWin = offset !== null;

    // raw SELECT
    if (q && typeof q.sql === 'string' && !q.findAll) {
      const { sequelize } = require('../models');
      const { QueryTypes } = require('sequelize');
      let sql = q.sql;
      const replacements = q.replacements || {};
      if (hasWin) {
        const c = await sequelize.query(`SELECT COUNT(*) AS c FROM (${sql}) AS t_count`, { type: QueryTypes.SELECT, replacements });
        requestContext.set('domain.total', parseInt(c[0].c, 10) || 0);
        sql += ` LIMIT ${parseInt(limit, 10)} OFFSET ${parseInt(offset, 10)}`;
      }
      return sequelize.query(sql, { type: QueryTypes.SELECT, replacements });
    }

    // Sequelize model
    const opts = { ...options };
    if (hasWin) {
      const co = {};
      if (opts.where !== undefined) co.where = opts.where;
      if (opts.paranoid !== undefined) co.paranoid = opts.paranoid;
      requestContext.set('domain.total', await q.count(co));
      opts.offset = offset;
      opts.limit = limit;
    }
    return q.findAll(opts);
  }

  static svc(ds) {
    const Relational = require('./Relational');
    if (Relational.handles(ds)) return Relational;
    const Fleet = require('./Fleet');
    if (Fleet.handles(ds)) return Fleet;
    const Billing = require('./Billing');
    if (Billing.handles(ds)) return Billing;
    const Stock = require('./Stock');
    if (Stock.handles(ds)) return Stock;
    const Expenses = require('./Expenses');
    if (Expenses.handles(ds)) return Expenses;
    const Payouts = require('./Payouts');
    if (Payouts.handles(ds)) return Payouts;
    const Support = require('./Support');
    if (Support.handles(ds)) return Support;
    const Safety = require('./Safety');
    if (Safety.handles(ds)) return Safety;
    const Marketplace = require('./Marketplace');
    if (Marketplace.handles(ds)) return Marketplace;
    const Customs = require('./Customs');
    if (Customs.handles(ds)) return Customs;
    const DriverPayouts = require('./DriverPayouts');
    if (DriverPayouts.handles(ds)) return DriverPayouts;
    const Entities = require('./Entities');
    if (Entities.handles(ds)) return Entities;
    return null;
  }

  static handles(ds) { return Domain.svc(ds) !== null; }
  static table(ds) { return Domain.svc(ds).table(ds); }
  static readonly(ds) { return Domain.svc(ds).readonly(ds); }
  static options(ds) { return Domain.svc(ds).options(ds); }
  static save(ds, id, f) { return Domain.svc(ds).save(ds, id, f); }
  static delete(ds, id) { return Domain.svc(ds).delete(ds, id); }
}

module.exports = Domain;
