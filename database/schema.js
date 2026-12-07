'use strict';
/**
 * Tiny Laravel-Blueprint-like helper over Sequelize's queryInterface. Every operation is idempotent.
 *   const S = schema(qi);
 *   await S.create('t', { id: S.id(), name: S.string(80).unique(), x: S.fk('users').nullable(), ...S.timestamps() });
 *   await S.addColumns('t', { col: S.string().nullable() });   await S.dropColumns('t', ['col']);
 * Column types follow Laravel's PostgreSQL grammar: id=bigserial, timestamp=timestamp(0) without tz, json=json, etc.
 */
const { DataTypes: D } = require('sequelize');

class Col {
  constructor(spec) { this.spec = { allowNull: false, ...spec }; this.isUnique = false; this.isIndex = false; }
  nullable() { this.spec.allowNull = true; return this; }
  def(v) { this.spec.defaultValue = v; return this; }
  pk() { this.spec.primaryKey = true; return this; }
  unique() { this.isUnique = true; return this; }
  index() { this.isIndex = true; return this; }
  onDelete(a) { this.spec.onDelete = a; return this; }
}

function schema(qi) {
  const sequelize = qi.sequelize;
  const pg = sequelize.getDialect() === 'postgres';
  const S = {
    qi, sequelize,
    id: () => new Col({ type: D.BIGINT, primaryKey: true, autoIncrement: true }),
    string: (n = 255) => new Col({ type: D.STRING(n) }),
    text: () => new Col({ type: D.TEXT }),
    integer: () => new Col({ type: D.INTEGER }),
    uint: () => new Col({ type: D.INTEGER }),
    bigint: () => new Col({ type: D.BIGINT }),
    tinyint: () => new Col({ type: pg ? 'SMALLINT' : D.INTEGER }),
    decimal: (p, s) => new Col({ type: D.DECIMAL(p, s) }),
    boolean: () => new Col({ type: D.BOOLEAN }),
    date: () => new Col({ type: D.DATEONLY }),
    timestamp: () => new Col({ type: pg ? 'TIMESTAMP(0) WITHOUT TIME ZONE' : D.DATE }),
    json: () => new Col({ type: D.JSON }),
    fk: (table, o = {}) => { const c = new Col({ type: D.BIGINT, references: { model: table, key: 'id' } }); if (o.nullOnDelete) c.nullable().onDelete('SET NULL'); return c; },
    timestamps: () => ({ created_at: S.timestamp().nullable(), updated_at: S.timestamp().nullable() }),
    softDeletes: () => ({ deleted_at: S.timestamp().nullable() }),
    CURRENT_TIMESTAMP: sequelize.literal('CURRENT_TIMESTAMP'),

    async hasTable(name) {
      const t = await qi.showAllTables();
      return t.map((x) => (typeof x === 'string' ? x : x.tableName || x.name)).includes(name);
    },
    async columns(table) { return qi.describeTable(table); },
    async hasColumn(table, col) { try { return !!(await qi.describeTable(table))[col]; } catch (e) { return false; } },
    async hasIndex(table, name) { try { return (await qi.showIndex(table)).some((i) => i.name === name); } catch (e) { return false; } },

    async index(table, cols, { unique = false, name } = {}) {
      cols = [].concat(cols);
      name = name || `${table}_${cols.join('_')}_${unique ? 'unique' : 'index'}`;
      if (await S.hasIndex(table, name)) return;
      await qi.addIndex(table, cols, { unique, name });
    },
    async dropIndex(table, cols, { unique = false, name } = {}) {
      cols = [].concat(cols);
      name = name || `${table}_${cols.join('_')}_${unique ? 'unique' : 'index'}`;
      if (!(await S.hasIndex(table, name))) return;
      await qi.removeIndex(table, name);
    },

    async create(table, cols) {
      if (await S.hasTable(table)) return false;
      const spec = {};
      for (const [k, c] of Object.entries(cols)) spec[k] = c.spec;
      await qi.createTable(table, spec);
      for (const [k, c] of Object.entries(cols)) {
        if (c.isUnique) await S.index(table, k, { unique: true });
        if (c.isIndex) await S.index(table, k);
      }
      return true;
    },
    async addColumns(table, cols) {
      for (const [k, c] of Object.entries(cols)) {
        if (await S.hasColumn(table, k)) continue;
        await qi.addColumn(table, k, c.spec);
        if (c.isUnique) await S.index(table, k, { unique: true });
        if (c.isIndex) await S.index(table, k);
      }
    },
    async dropColumns(table, names) {
      for (const k of names) {
        if (!(await S.hasColumn(table, k))) continue;
        for (const ix of await qi.showIndex(table).catch(() => [])) {
          if (!ix.primary && (ix.fields || []).some((f) => f.attribute === k || f.name === k)) await qi.removeIndex(table, ix.name).catch(() => {});
        }
        // sqlite rebuilds the table to drop a column; FK enforcement must be off meanwhile.
        if (sequelize.getDialect() === 'sqlite') await sequelize.query('PRAGMA foreign_keys = OFF');
        try { await qi.removeColumn(table, k); } finally {
          if (sequelize.getDialect() === 'sqlite') await sequelize.query('PRAGMA foreign_keys = ON');
        }
      }
    },
    async drop(...tables) {
      for (const t of tables) if (await S.hasTable(t)) await qi.dropTable(t);
    },
  };
  return S;
}

module.exports = schema;
module.exports.Col = Col;
