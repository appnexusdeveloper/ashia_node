'use strict';
const schema = require('../schema');
/** A cargo rule applies to import (as before), export, transit or any movement through its country. */
module.exports = {
  async up({ context: qi }) { const S = schema(qi); await S.addColumns('xb_cargo_rules', { direction: S.string(8).def('import') }); },
  async down({ context: qi }) { await schema(qi).dropColumns('xb_cargo_rules', ['direction']); },
};
