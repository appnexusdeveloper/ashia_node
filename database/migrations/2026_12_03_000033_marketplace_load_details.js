'use strict';
const schema = require('../schema');

module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    // Fields the Transporter app shows on load details, plus per-job deductions (insurance premium, other) applied at settlement.
    await S.addColumns('marketplace_loads', {
      cargo_type: S.string(30).nullable(), volume_m3: S.decimal(8, 2).nullable(), packaging: S.string(120).nullable(),
      pickup_date: S.date().nullable(), delivery_date: S.date().nullable(), rate_min: S.decimal(14, 2).nullable(), rate_max: S.decimal(14, 2).nullable(),
      vehicle_type: S.string(60).nullable(), special_instructions: S.string(500).nullable(),
      insurance_premium: S.decimal(14, 2).def(0), other_deductions: S.decimal(14, 2).def(0),
    });
  },
  async down({ context: qi }) { await schema(qi).dropColumns('marketplace_loads', ['cargo_type', 'volume_m3', 'packaging', 'pickup_date', 'delivery_date', 'rate_min', 'rate_max', 'vehicle_type', 'special_instructions', 'insurance_premium', 'other_deductions']); },
};
