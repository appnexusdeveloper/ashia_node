'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    // One table for the international / air / sea / heavy-cargo / FTL-LTL price lists (scoped by `kind`).
    await S.create('rate_cards', {
      id: S.id(), kind: S.string(12).index(), lane: S.string(120), label: S.string(60).nullable(), rate1: S.decimal(14, 2).def(0), rate2: S.decimal(14, 2).def(0),
      rate3: S.decimal(14, 2).def(0), transit_days: S.uint().nullable(), min_load: S.uint().nullable(), note: S.string(40).nullable(), valid_until: S.date().nullable(),
      status: S.string(20).def('Draft').index(), ...S.timestamps(), ...S.softDeletes(),
    });
  },
  async down({ context: qi }) { await qi.dropTable('rate_cards'); },
};
