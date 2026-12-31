'use strict';
/** Smart Warehouse Management: extends `warehouses` and creates the wms_* tables from src/services/wms/spec.js. */
const schema = require('../schema');
const { T, ADDED, ADDED2 } = require('../../src/services/wms/spec');
// Later-release tables/columns belong to migration 000157.
const later = (t, f) => [...(ADDED[t] || []), ...(ADDED2[t] || [])].some((c) => c.split(':')[0] === f);

function col(S, f, known) {
  const t = f.type; let c;
  if (t.startsWith('@')) c = S.fk(t.slice(1)); // real FK constraint
  else c = ({ s: () => S.string(255), t: () => S.text(), i: () => S.integer(), d: () => S.decimal(14, 2), f: () => new (S.string(1).constructor)({ type: require('sequelize').DataTypes.DOUBLE }), b: () => S.boolean(), dt: () => S.timestamp(), da: () => S.date(), j: () => S.text() })[t]();
  c.nullable();
  if (f.def !== undefined) { const v = f.def; c.def(t === 'b' ? v === '1' : (['i', 'd', 'f'].includes(t) ? Number(v) : v)); }
  return c;
}

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    for (const t of Object.values(T).filter((x) => !x.v2)) {
      const cols = {};
      for (const f of t.fields.filter((x) => !later(t.name, x.name))) cols[f.name] = col(S, f);
      if (t.ext) { await S.addColumns(t.name, cols); await S.index('warehouses', 'reg_status'); await S.index('warehouses', 'wtype'); continue; }
      await S.create(t.name, { id: S.id(), ...cols, ...S.timestamps(), ...S.softDeletes() });
      for (const f of t.fields) if (!later(t.name, f.name)) if (f.type.startsWith('@') || ['status', 'stage', 'ref_no', 'recorded_at'].includes(f.name)) await S.index(t.name, f.name);
      if (t.unique) await S.index(t.name, t.unique, { unique: true });
    }
    await S.index('wms_stock', ['warehouse_id', 'product_id']);
    await S.index('wms_positions', ['asset_type', 'asset_id']);
    await S.index('wms_locations', 'path');
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.drop(...Object.values(T).filter((t) => !t.ext && !t.v2).map((t) => t.name).reverse());
    await S.dropColumns('warehouses', T.warehouses.fields.map((f) => f.name));
  },
};
