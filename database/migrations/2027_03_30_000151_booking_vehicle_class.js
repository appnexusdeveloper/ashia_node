'use strict';
const schema = require('../schema');

/** Items 128-131: admin-set image per vehicle class, and the class the customer picked kept on the booking. Additive only. */
module.exports = {
  async up({ context: qi }) {
    const S = schema(qi);
    await S.addColumns('rp_vehicle_classes', { image_url: S.string(255).nullable() });
    await S.addColumns('booking_transport_requirements', { vehicle_class_code: S.string(24).nullable() });
  },
  async down({ context: qi }) {
    const S = schema(qi);
    await S.dropColumns('rp_vehicle_classes', ['image_url']);
    await S.dropColumns('booking_transport_requirements', ['vehicle_class_code']);
  },
};
