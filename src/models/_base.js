'use strict';
/**
 * Shared base class for every model: Eloquent-flavoured helpers.
 *   Model.morphClass / instance.getMorphClass()   -> 'App\\Models\\<Name>' (value stored in *_type morph columns, same as Laravel)
 *   Model.withTrashed(options)                    -> findAll including soft-deleted rows
 *   Model.onlyTrashed(options)                    -> findAll of soft-deleted rows only
 *   Model.firstOrCreate(where, values = {}, options) / Model.updateOrCreate(where, values, options)
 *   instance.fresh() -> new instance re-read from DB (null if gone) ; instance.refresh() -> reload in place
 * Static helper `Base.floatAttr(name)` builds a get/set pair replicating the Eloquent `float` cast.
 */
const { Model, Op } = require('sequelize');

class Base extends Model {
  static get morphClass() { return 'App\\Models\\' + this.name; }
  getMorphClass() { return this.constructor.morphClass; }

  static withTrashed(options = {}) { return this.findAll({ ...options, paranoid: false }); }
  static onlyTrashed(options = {}) {
    return this.findAll({ ...options, paranoid: false, where: { [Op.and]: [options.where || {}, { deleted_at: { [Op.ne]: null } }] } });
  }

  static async firstOrCreate(where, values = {}, options = {}) {
    const found = await this.findOne({ ...options, where });
    return found || this.create({ ...where, ...values }, options);
  }

  static async updateOrCreate(where, values = {}, options = {}) {
    const found = await this.findOne({ ...options, where });
    if (found) { await found.update(values, options); return found; }
    return this.create({ ...where, ...values }, options);
  }

  async fresh(options = {}) { return this.constructor.findByPk(this.get(this.constructor.primaryKeyAttribute), { paranoid: false, ...options }); }
  async refresh(options = {}) { return this.reload(options); }

  static floatAttr(name) {
    return {
      get() { const v = this.getDataValue(name); return v === null || v === undefined ? v : parseFloat(v); },
      set(v) { this.setDataValue(name, v === undefined ? null : v); },
    };
  }
}

module.exports = Base;
