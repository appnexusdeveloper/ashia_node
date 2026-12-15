'use strict';
/** Drivers created before driver_type existed: transporter drivers are "partner", the rest ASHIA-employed. Not locked, so admin / the transporter can still change them. */
module.exports = {
  async up({ context: qi }) {
    await qi.sequelize.query("UPDATE drivers SET driver_type = 'partner' WHERE driver_type IS NULL AND transporter_id IS NOT NULL");
    await qi.sequelize.query("UPDATE drivers SET driver_type = 'ashia_employed' WHERE driver_type IS NULL AND transporter_id IS NULL");
  },
  async down() {},
};
