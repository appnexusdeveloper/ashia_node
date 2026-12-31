'use strict';
/** Warehouse workflow controls: storage bookings, payments, holds, collectors, discrepancies, approvals, claims, settlement. */
const { DataTypes } = require('sequelize');
const schema = require('../schema');
const { T, ADDED } = require('../../src/services/wms/spec');

function col(S, f) {
  const t = f.type; let c;
  if (t.startsWith('@')) c = S.fk(t.slice(1));
  else c = ({ s: () => S.string(255), t: () => S.text(), i: () => S.integer(), d: () => S.decimal(14, 2), f: () => new (S.string(1).constructor)({ type: DataTypes.DOUBLE }), b: () => S.boolean(), dt: () => S.timestamp(), da: () => S.date(), j: () => S.text() })[t]();
  c.nullable();
  if (f.def !== undefined) c.def(t === 'b' ? f.def === '1' : (['i', 'd', 'f'].includes(t) ? Number(f.def) : f.def));
  return c;
}
const added = (table) => ADDED[table].map((c) => c.split(':')[0]);

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    for (const t of Object.values(T).filter((x) => x.v2)) {
      const cols = {}; for (const f of t.fields) cols[f.name] = col(S, f);
      await S.create(t.name, { id: S.id(), ...cols, ...S.timestamps(), ...S.softDeletes() });
      for (const f of t.fields) if (f.type.startsWith('@') || ['status', 'ref_no', 'payment_ref'].includes(f.name)) await S.index(t.name, f.name);
      if (t.unique) await S.index(t.name, t.unique, { unique: true });
    }
    for (const table of Object.keys(ADDED)) {
      const cols = {}; for (const f of T[table].fields.filter((x) => added(table).includes(x.name))) cols[f.name] = col(S, f);
      await S.addColumns(table, cols);
    }
    await S.create('wms_idempotency', { id: S.id(), skey: S.string(255), code: S.integer().nullable(), response: S.text().nullable(), ...S.timestamps() });
    await S.index('wms_idempotency', 'skey', { unique: true });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.drop('wms_idempotency', ...Object.values(T).filter((x) => x.v2).map((t) => t.name).reverse());
    for (const table of Object.keys(ADDED)) await S.dropColumns(table, added(table));
  },
};
